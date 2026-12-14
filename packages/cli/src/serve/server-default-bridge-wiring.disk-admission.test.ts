/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { isSlowTestHost } from '@qwen-code/serve/support/test-utils/slow-test-host.js';
import type {
  BridgeFreshSessionAdmission,
  BridgeOptions,
} from './acp-session-bridge.js';
import {
  WS_BOUND,
  makeBridge,
} from './server-default-bridge-wiring.test-helpers.js';

const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

describe('createServeApp disk pressure stays advisory', () => {
  it('never refuses POST /session because the disk monitor reports critical', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440042';
    const bridge = makeBridge();
    const spawnOrAttach = vi.mocked(bridge.spawnOrAttach);
    const workspace = mkdtempSync(path.join(tmpdir(), 'qwen-disk-admission-'));
    spawnOrAttach.mockResolvedValue({
      sessionId,
      workspaceCwd: workspace,
      attached: false,
    });
    // Shared by both assertions, so the premise cannot silently go missing:
    // this snapshot must be visible on /daemon/status before the POST matters.
    const diskSnapshot = {
      enabled: true,
      level: 'critical' as const,
      sampledAtMs: 1_700_000_000_000,
      mounts: [],
    };
    let closeApp: (() => Promise<void>) | undefined;
    try {
      const { createServeApp } = await import('./server.js');
      const app = createServeApp(
        {
          port: 0,
          hostname: '127.0.0.1',
          workspace,
        } as Parameters<typeof createServeApp>[0],
        () => 0,
        {
          bridge,
          getDiskSpaceSnapshot: () => diskSnapshot,
          // An injected bridge bypasses total admission (createServeApp only
          // builds it for the internally-created bridge), so this arm pins the
          // route's disk-only behaviour. The admission predicate itself is
          // exercised under the same disk pressure in the next arm.
          getLoadAdmissionSnapshot: () => ({
            enabled: true,
            overloaded: false,
            reason: null,
            loadRatio: 0.2,
            eventLoopLagP99Ms: 12,
            sampledAtMs: 1_700_000_000_000,
          }),
        },
      );
      const { getServeAppLifecycle } = await import('./serve-app-lifecycle.js');
      const lifecycle = getServeAppLifecycle(app);
      closeApp = () => lifecycle.close();

      const status = await request(app)
        .get('/daemon/status?detail=summary')
        .set('Host', '127.0.0.1:0');
      expect(status.body.runtime.diskSpace.level).toBe('critical');
      expect(status.body.runtime.loadAdmission.enabled).toBe(true);
      expect(status.body.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'daemon_disk_critical' }),
        ]),
      );

      const created = await request(app)
        .post('/session')
        .set('Host', '127.0.0.1:0')
        .send({});
      // The critical snapshot reaches the status monitor, but admission is a
      // separate load-only concern: disk pressure must stay advisory at the
      // producer too, not only in the sidebar's enabled New Session button.
      expect(created.body.code).not.toBe('system_overloaded');
      expect(created.body.code).not.toBe('daemon_disk_critical');
      expect(created.status).toBe(200);
      expect(created.body.sessionId).toBe(sessionId);
      expect(spawnOrAttach).toHaveBeenCalledTimes(1);
    } finally {
      await closeApp?.();
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('admits a fresh session through the real admission predicate while disk is critical', async () => {
    // The internally-created bridge is the only path that wires total admission,
    // so capture the predicate createServeApp installs and run it under the same
    // critical disk snapshot with load admission enabled and healthy.
    let admission: BridgeFreshSessionAdmission | undefined;
    const bridge = makeBridge();
    vi.mocked(bridge.spawnOrAttach).mockResolvedValue({
      sessionId: '550e8400-e29b-41d4-a716-446655440043',
      workspaceCwd: WS_BOUND,
      attached: false,
    });
    // This describe has no module-resetting hook, and the previous arm already
    // imported server.js: without a reset the mock below would never be seen.
    vi.resetModules();
    vi.doMock('./acp-session-bridge.js', async () => {
      const actual = await vi.importActual<
        typeof import('./acp-session-bridge.js')
      >('./acp-session-bridge.js');
      return {
        ...actual,
        createAcpSessionBridge: vi.fn((opts: BridgeOptions) => {
          admission = opts.freshSessionAdmission;
          return bridge;
        }),
      };
    });

    const { createServeApp } = await import('./server.js');
    const app = createServeApp(
      {
        port: 0,
        hostname: '127.0.0.1',
        workspace: WS_BOUND,
      } as Parameters<typeof createServeApp>[0],
      () => 0,
      {
        getDiskSpaceSnapshot: () => ({
          enabled: true,
          level: 'critical' as const,
          sampledAtMs: 1_700_000_000_000,
          mounts: [],
        }),
        getLoadAdmissionSnapshot: () => ({
          enabled: true,
          overloaded: false,
          reason: null,
          loadRatio: 0.2,
          eventLoopLagP99Ms: 12,
          sampledAtMs: 1_700_000_000_000,
        }),
      },
    );
    const { getServeAppLifecycle } = await import('./serve-app-lifecycle.js');
    try {
      const status = await request(app)
        .get('/daemon/status?detail=summary')
        .set('Host', '127.0.0.1:0');
      expect(status.body.runtime.diskSpace.level).toBe('critical');
      expect(status.body.runtime.loadAdmission.enabled).toBe(true);

      expect(admission).toBeDefined();
      // Runs the real load-only predicate: disk pressure must not make it throw.
      expect(() =>
        admission!({ operation: 'spawn', workspaceCwd: WS_BOUND }),
      ).not.toThrow();

      const created = await request(app)
        .post('/session')
        .set('Host', '127.0.0.1:0')
        .send({});
      expect(created.status).toBe(200);
      expect(bridge.spawnOrAttach).toHaveBeenCalledTimes(1);
    } finally {
      await getServeAppLifecycle(app).close();
      vi.doUnmock('./acp-session-bridge.js');
      vi.resetModules();
    }
  });
});
