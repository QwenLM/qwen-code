/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  CancelSentinelCollisionError,
  PermissionForbiddenError,
  PermissionPolicyNotImplementedError,
  WorkspaceDrainingError,
} from './acp-session-bridge.js';

describe('sendPermissionVoteError branches', () => {
  it('403 permission_forbidden when bridge throws PermissionForbiddenError', async () => {
    const bridge = fakeBridge({
      respondImpl: () => {
        throw new PermissionForbiddenError(
          'req-1',
          'session-A',
          'designated_mismatch',
        );
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .post('/permission/req-1')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ outcome: { outcome: 'selected', optionId: 'opt-1' } });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      code: 'permission_forbidden',
      requestId: 'req-1',
      sessionId: 'session-A',
      reason: 'designated_mismatch',
    });
  });

  it('501 permission_policy_not_implemented when bridge throws PermissionPolicyNotImplementedError', async () => {
    const bridge = fakeBridge({
      respondImpl: () => {
        throw new PermissionPolicyNotImplementedError('consensus');
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .post('/permission/req-1')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ outcome: { outcome: 'selected', optionId: 'opt-1' } });
    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({
      code: 'permission_policy_not_implemented',
      policy: 'consensus',
    });
  });

  it('500 cancel_sentinel_collision when bridge throws CancelSentinelCollisionError', async () => {
    const bridge = fakeBridge({
      respondImpl: () => {
        throw new CancelSentinelCollisionError('req-1', '__cancel__');
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .post('/permission/req-1')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ outcome: { outcome: 'selected', optionId: 'opt-1' } });
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      code: 'cancel_sentinel_collision',
      requestId: 'req-1',
      sentinel: '__cancel__',
    });
  });
});

describe('GET /capabilities — policy.permission', () => {
  it('includes policy.permission in capabilities response', async () => {
    const app = createServeApp(baseOpts);
    const res = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('policy');
    expect(res.body.policy).toHaveProperty('permission');
  });
});

describe('T2.9 serve-side errorKind taxonomy (issue #4514)', () => {
  it('publishes the new error kinds in SERVE_ERROR_KINDS', async () => {
    // Lock the serve-side taxonomy contains both T2.9 kinds. The
    // mirrored SDK assertion lives in
    // `packages/sdk-typescript/test/unit/daemon-public-surface.test.ts`
    // (different package, no cross-package import). Together they
    // guarantee a PR adding a kind on one side without the other
    // fails CI.
    const { SERVE_ERROR_KINDS } = await import('@qwen-code/acp-bridge/status');
    expect(SERVE_ERROR_KINDS).toContain('prompt_deadline_exceeded');
    expect(SERVE_ERROR_KINDS).toContain('writer_idle_timeout');
  });
});

describe('sendBridgeError daemonLog routing', () => {
  it('maps workspace drain admission failures to 503', async () => {
    const bridge = fakeBridge({
      spawnImpl: async () => {
        throw new WorkspaceDrainingError('/work/a');
      },
    });
    const app = createServeApp(baseOpts, undefined, { bridge });

    const res = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ cwd: '/work/a' });

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toMatchObject({
      code: 'workspace_draining',
      workspaceCwd: '/work/a',
    });
  });

  it('routes 5xx errors through daemonLog when provided', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'daemon-log-'));
    const stderrLines: string[] = [];
    const { initDaemonLogger } = await import('./daemon-logger.js');
    const daemonLog = await initDaemonLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (line: string) => stderrLines.push(line),
    });
    try {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new Error('daemon-log-test-boom');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('daemon-log-test-boom');
      await daemonLog.flush();
      // Verify the daemon log file contains the structured error
      const logPath = daemonLog.getLogPath();
      const logContent = await fsp.readFile(logPath, 'utf8');
      expect(logContent).toContain('[ERROR]');
      expect(logContent).toContain('[DAEMON]');
      expect(logContent).toContain('daemon-log-test-boom');
      expect(logContent).toContain('route=POST /session');
      // Verify stderr also received the line (tee behavior)
      expect(stderrLines.some((l) => l.includes('daemon-log-test-boom'))).toBe(
        true,
      );
    } finally {
      await daemonLog.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('falls back to writeStderrLine when daemonLog is not provided', async () => {
    const bridge = fakeBridge({
      spawnImpl: async () => {
        throw new Error('legacy-stderr-test-boom');
      },
    });
    // No daemonLog in deps → legacy path
    const app = createServeApp(baseOpts, undefined, { bridge });
    const res = await request(app)
      .post('/session')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ cwd: '/work/a' });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('legacy-stderr-test-boom');
  });
});
