/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SessionService,
  upsertSessionPr,
  writeSessionPrs,
} from '@qwen-code/qwen-code-core';
import {
  makeBridge,
  makeChannel,
} from '@qwen-code/acp-bridge/internal/testUtils';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { createServeApp } from '../server.js';
import type { ServeOptions } from '../types.js';

const PORT = 43991;

let runtimeDir: string;
let workspaceCwd: string;
let prevRuntimeDirEnv: string | undefined;
let bridge: AcpSessionBridge | undefined;

beforeEach(async () => {
  prevRuntimeDirEnv = process.env['QWEN_RUNTIME_DIR'];
  runtimeDir = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-pr-status-freshness-'),
  );
  process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
  workspaceCwd = await fsp.realpath(
    await fsp.mkdtemp(path.join(runtimeDir, 'ws-')),
  );
});

afterEach(async () => {
  if (bridge) {
    await bridge.shutdown();
    bridge = undefined;
  }
  if (prevRuntimeDirEnv !== undefined) {
    process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDirEnv;
  } else {
    delete process.env['QWEN_RUNTIME_DIR'];
  }
  await fsp.rm(runtimeDir, { recursive: true, force: true });
});

function createAppWithRealBridge(activeBridge: AcpSessionBridge) {
  const opts: ServeOptions = {
    hostname: '127.0.0.1',
    port: PORT,
    mode: 'http-bridge',
    workspace: workspaceCwd,
  };
  return createServeApp(opts, undefined, { bridge: activeBridge });
}

describe('GET /session/:id/status PR freshness reconciliation', () => {
  it('returns the fresher sidecar PR snapshot when the live bridge holds a stale snapshot', async () => {
    const fixedSessionId = '11111111-1111-4111-8111-111111111111';
    bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      channelFactory: async () =>
        makeChannel({
          newSessionImpl: () => ({ sessionId: fixedSessionId }),
        }).channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd });
    const sidecarPath = new SessionService(
      workspaceCwd,
    ).getPrSessionPathForArchiveState(session.sessionId, 'active');

    await writeSessionPrs(sidecarPath, [
      {
        number: 20427,
        url: 'https://github.com/QwenLM/qwen-code/pull/20427',
        createdAt: '2026-12-14T00:00:00.000Z',
        state: 'open',
        source: 'create',
        activity: {
          observedAt: '2026-12-14T00:00:00.000Z',
          commentsObservedAt: '2026-12-14T00:00:00.000Z',
          headSha: '1'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / unit'],
          unresolvedReviewThreads: 4,
        },
      },
    ]);

    const app = createAppWithRealBridge(bridge);
    const initial = await request(app)
      .get(`/session/${session.sessionId}/status`)
      .set('Host', `127.0.0.1:${PORT}`);
    expect(initial.status).toBe(200);
    expect(initial.body.prs?.[0]?.activity).toMatchObject({
      observedAt: '2026-12-14T00:00:00.000Z',
      headSha: '1'.repeat(40),
      checks: 'failing',
      unresolvedReviewThreads: 4,
    });

    // Simulate the daemon's periodic PR refresh writing a 3.5-hour fresher snapshot to disk.
    await writeSessionPrs(sidecarPath, [
      {
        number: 20427,
        url: 'https://github.com/QwenLM/qwen-code/pull/20427',
        createdAt: '2026-12-14T00:00:00.000Z',
        state: 'open',
        source: 'create',
        headRefName: 'feat/ops',
        baseRefName: 'main',
        activity: {
          observedAt: '2026-12-14T03:30:00.000Z',
          commentsObservedAt: '2026-12-14T03:30:00.000Z',
          headSha: '2'.repeat(40),
          checks: 'passing',
        },
      },
    ]);

    const refreshed = await request(app)
      .get(`/session/${session.sessionId}/status`)
      .set('Host', `127.0.0.1:${PORT}`);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.prs?.[0]).toMatchObject({
      number: 20427,
      state: 'open',
      headRefName: 'feat/ops',
      baseRefName: 'main',
      activity: {
        observedAt: '2026-12-14T03:30:00.000Z',
        commentsObservedAt: '2026-12-14T03:30:00.000Z',
        headSha: '2'.repeat(40),
        checks: 'passing',
      },
    });
    expect(
      refreshed.body.prs?.[0]?.activity?.unresolvedReviewThreads,
    ).toBeUndefined();

    // Older sidecar rewrite must not regress the fresher in-memory snapshot.
    await writeSessionPrs(sidecarPath, [
      {
        number: 20427,
        url: 'https://github.com/QwenLM/qwen-code/pull/20427',
        createdAt: '2026-12-14T00:00:00.000Z',
        state: 'open',
        source: 'create',
        activity: {
          observedAt: '2026-12-14T01:00:00.000Z',
          headSha: '0'.repeat(40),
          checks: 'failing',
          unresolvedReviewThreads: 9,
        },
      },
    ]);
    const nonRegressed = await request(app)
      .get(`/session/${session.sessionId}/status`)
      .set('Host', `127.0.0.1:${PORT}`);
    expect(nonRegressed.status).toBe(200);
    expect(nonRegressed.body.prs?.[0]?.activity?.headSha).toBe('2'.repeat(40));
    expect(nonRegressed.body.prs?.[0]?.activity?.checks).toBe('passing');

    // Advancing state to merged clears stale open-era activity.
    await writeSessionPrs(sidecarPath, [
      {
        number: 20427,
        url: 'https://github.com/QwenLM/qwen-code/pull/20427',
        createdAt: '2026-12-14T00:00:00.000Z',
        state: 'merged',
        source: 'create',
      },
    ]);
    const merged = await request(app)
      .get(`/session/${session.sessionId}/status`)
      .set('Host', `127.0.0.1:${PORT}`);
    expect(merged.status).toBe(200);
    expect(merged.body.prs?.[0]?.state).toBe('merged');
    expect(merged.body.prs?.[0]?.activity).toBeUndefined();
  });

  it('honors explicit empty tombstones after persistence while preserving unpersisted metadata writes and surviving corrupt sidecars', async () => {
    const fixedSessionId = '22222222-2222-4222-8222-222222222222';
    bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      channelFactory: async () =>
        makeChannel({
          newSessionImpl: () => ({ sessionId: fixedSessionId }),
        }).channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd });
    const sidecarPath = new SessionService(
      workspaceCwd,
    ).getPrSessionPathForArchiveState(session.sessionId, 'active');
    const app = createAppWithRealBridge(bridge);

    // Unpersisted live bind (e.g. PATCH /metadata before sidecar write completes)
    // must survive an empty tombstone on disk.
    await writeSessionPrs(sidecarPath, []);
    bridge.updateSessionMetadata(session.sessionId, {
      pr: {
        number: 300,
        url: 'https://github.com/QwenLM/qwen-code/pull/300',
        state: 'open',
      },
    });
    const inFlightRes = await request(app)
      .get(`/session/${session.sessionId}/status`)
      .set('Host', `127.0.0.1:${PORT}`);
    expect(inFlightRes.status).toBe(200);
    expect(inFlightRes.body.prs).toMatchObject([{ number: 300 }]);

    // Once persisted and synced to the bridge, an explicit empty tombstone clears it.
    await upsertSessionPr(sidecarPath, {
      number: 300,
      url: 'https://github.com/QwenLM/qwen-code/pull/300',
      state: 'open',
    });
    bridge.setSessionPrs?.(session.sessionId, [
      {
        number: 300,
        url: 'https://github.com/QwenLM/qwen-code/pull/300',
        state: 'open',
      },
    ]);
    await writeSessionPrs(sidecarPath, []);
    const unboundRes = await request(app)
      .get(`/session/${session.sessionId}/status`)
      .set('Host', `127.0.0.1:${PORT}`);
    expect(unboundRes.status).toBe(200);
    expect(unboundRes.body.prs).toBeUndefined();
    expect(unboundRes.body.prsUnreadable).toBeUndefined();

    // Corrupt sidecar with no live bindings reports prsUnreadable: true.
    await fsp.writeFile(sidecarPath, '{corrupt json', 'utf8');
    const corruptRes = await request(app)
      .get(`/session/${session.sessionId}/status`)
      .set('Host', `127.0.0.1:${PORT}`);
    expect(corruptRes.status).toBe(200);
    expect(corruptRes.body.prs).toBeUndefined();
    expect(corruptRes.body.prsUnreadable).toBe(true);
  });

  it('does not resurrect an unpersisted unbind when a concurrent status read reconciles the stale sidecar', async () => {
    const fixedSessionId = '33333333-3333-4333-8333-333333333333';
    bridge = makeBridge({
      boundWorkspace: workspaceCwd,
      channelFactory: async () =>
        makeChannel({
          newSessionImpl: () => ({ sessionId: fixedSessionId }),
        }).channel,
    });
    const session = await bridge.spawnOrAttach({ workspaceCwd });
    const sidecarPath = new SessionService(
      workspaceCwd,
    ).getPrSessionPathForArchiveState(session.sessionId, 'active');
    const prA = {
      number: 20427,
      url: 'https://github.com/QwenLM/qwen-code/pull/20427',
      createdAt: '2026-12-14T00:00:00.000Z',
      state: 'open' as const,
      source: 'create' as const,
    };
    const prB = {
      number: 20428,
      url: 'https://github.com/QwenLM/qwen-code/pull/20428',
      createdAt: '2026-12-14T00:00:00.000Z',
      state: 'open' as const,
      source: 'create' as const,
    };
    await writeSessionPrs(sidecarPath, [prA, prB]);
    const app = createAppWithRealBridge(bridge);
    const initial = await request(app)
      .get(`/session/${session.sessionId}/status`)
      .set('Host', `127.0.0.1:${PORT}`);
    expect(initial.status).toBe(200);
    expect(
      initial.body.prs?.map((pr: { number: number }) => pr.number),
    ).toEqual([prA.number, prB.number]);

    // Window between the synchronous live unbind and the awaited sidecar write:
    // the disk still lists both PRs while the live entry holds only prB.
    bridge.updateSessionMetadata(session.sessionId, {
      unbindPr: { number: prA.number },
    });
    const during = await request(app)
      .get(`/session/${session.sessionId}/status`)
      .set('Host', `127.0.0.1:${PORT}`);
    expect(during.status).toBe(200);
    expect(during.body.prs?.map((pr: { number: number }) => pr.number)).toEqual(
      [prB.number],
    );
  });
});
