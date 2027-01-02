/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { writeCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { ConversationRuntimeActivityGate } from './conversations/conversation-runtime-activity.js';
import {
  rehydrateScheduledTaskSessions,
  startScheduledTaskKeepalive,
} from './scheduled-task-keepalive.js';
import { DaemonDrainingError } from './server/session-archive.js';
import { startDaemonScheduledTaskScheduler } from './scheduled-task-scheduler.js';
import { createScheduledTaskToolHandlersFactory } from './scheduled-task-tool-handlers.js';
import { createKeepaliveStopTracker } from './scheduled-task-workspace-manager.js';
import { createServeApp } from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import { makeBridge } from './server-default-bridge-wiring.test-helpers.js';

vi.mock('./scheduled-task-keepalive.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./scheduled-task-keepalive.js')>();
  return {
    ...actual,
    rehydrateScheduledTaskSessions: vi.fn(async () => ({
      loaded: [],
      failed: [],
    })),
    startScheduledTaskKeepalive: vi.fn(() => ({
      activeWork: false,
      stop: vi.fn(),
      tick: vi.fn(async () => {}),
    })),
  };
});

vi.mock('./scheduled-task-scheduler.js', () => ({
  startDaemonScheduledTaskScheduler: vi.fn(() => ({
    activeWork: false,
    ready: Promise.resolve(),
    scheduler: {},
    stop: vi.fn(),
    stopAndRelease: vi.fn(async () => {}),
  })),
}));

vi.mock('./agent-host-connections.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./agent-host-connections.js')>();
  return {
    ...actual,
    restoreAgentHostConnections: vi.fn(async () => {}),
  };
});

const createdApps: Array<ReturnType<typeof createServeApp>> = [];

afterEach(async () => {
  while (createdApps.length > 0) {
    const app = createdApps.pop()!;
    await getServeAppLifecycle(app)?.close();
  }
  vi.clearAllMocks();
});

describe('createServeApp scheduled-task mode gating', () => {
  it('does not start serve scheduler for legacy child (supportsDaemonScheduledTasks=false)', () => {
    const bridge = {
      ...makeBridge(),
      supportsDaemonScheduledTasks: vi.fn(() => false),
      onChannelCapabilities: vi.fn(() => () => {}),
    };
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        workspace: '/tmp/legacy-ws',
      },
      undefined,
      {
        bridge,
        manageScheduledTaskSessions: true,
        primaryWorkspaceTrusted: true,
      },
    );
    createdApps.push(app);

    expect(startDaemonScheduledTaskScheduler).not.toHaveBeenCalled();
    expect(rehydrateScheduledTaskSessions).toHaveBeenCalledTimes(1);
    const keepaliveOpts = vi.mocked(startScheduledTaskKeepalive).mock
      .calls[0]![0];
    expect(keepaliveOpts.shouldPinBoundSessions?.()).toBe(true);
  });

  it('starts serve scheduler and disables session pinning when child negotiates daemonScheduledTasks=true', async () => {
    let capabilityListener:
      | ((caps: { daemonScheduledTasks: boolean }) => void)
      | undefined;
    let negotiated: boolean | undefined = undefined;
    const preheat = vi.fn(async () => {
      negotiated = true;
      capabilityListener?.({ daemonScheduledTasks: true });
    });
    const bridge = {
      ...makeBridge(),
      preheat,
      supportsDaemonScheduledTasks: vi.fn(() => negotiated),
      onChannelCapabilities: vi.fn(
        (fn: (caps: { daemonScheduledTasks: boolean }) => void) => {
          capabilityListener = fn;
          return () => {
            capabilityListener = undefined;
          };
        },
      ),
    };

    const tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-mode-')),
    );
    const ws = path.join(tmpRoot, 'project');
    const runtimeDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
    try {
      await Storage.runWithResolvedRuntimeBaseDir(runtimeDir, () =>
        writeCronTasks(ws, [
          {
            id: 'boot0001',
            cron: '* * * * *',
            prompt: 'Survive restart',
            recurring: true,
            createdAt: Date.now() - 60_000,
            lastFiredAt: Date.now() - 60_000,
            enabled: true,
            sessionId: 'sess-boot',
          },
        ]),
      );

      const app = await Storage.runWithResolvedRuntimeBaseDir(runtimeDir, () =>
        createServeApp(
          {
            hostname: '127.0.0.1',
            port: 0,
            mode: 'http-bridge',
            workspace: ws,
          },
          undefined,
          {
            bridge,
            manageScheduledTaskSessions: true,
            primaryWorkspaceTrusted: true,
          },
        ),
      );
      createdApps.push(app);

      await vi.waitFor(() => {
        expect(preheat).toHaveBeenCalledTimes(1);
        expect(startDaemonScheduledTaskScheduler).toHaveBeenCalledTimes(1);
      });
      expect(rehydrateScheduledTaskSessions).not.toHaveBeenCalled();

      const keepaliveOpts = vi.mocked(startScheduledTaskKeepalive).mock
        .calls[0]![0];
      expect(keepaliveOpts.shouldPinBoundSessions?.()).toBe(false);

      const stopForWs = app.locals['stopScheduledTaskKeepaliveForWorkspace'] as
        | ((cwd: string) => Promise<void> | undefined)
        | undefined;
      await stopForWs?.(ws);
      const createdScheduler = vi.mocked(startDaemonScheduledTaskScheduler).mock
        .results[0]!.value as { stopAndRelease: ReturnType<typeof vi.fn> };
      expect(createdScheduler.stopAndRelease).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('shares in-flight keepalive/scheduler stop promise across repeated workspace drains and stopAll', async () => {
    let release!: () => void;
    const stopPromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tracker = createKeepaliveStopTracker();
    tracker.set('/tmp/ws-drain', () => stopPromise);

    const first = tracker.stopWorkspace('/tmp/ws-drain');
    const second = tracker.stopWorkspace('/tmp/ws-drain');
    const all = tracker.stopAll();
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(all).toBeDefined();

    let settled = false;
    void Promise.all([first, second, all]).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);

    release();
    await Promise.all([first, second, all]);
    expect(settled).toBe(true);
  });

  it('rejects untrusted workspaces and live-conversation unbound creates in scheduled-task tool handlers', async () => {
    const mockRoutes = {
      createUnboundScheduledTaskFromTool: vi.fn(),
      listScheduledTasksForTool: vi.fn(async () => []),
      deleteScheduledTaskFromTool: vi.fn(async () => ({ deleted: true })),
    };
    const makeRegistry = (runtime: { trusted: boolean; provenance?: string }) =>
      ({
        getManagedEntryByWorkspaceCwd: () => ({
          state: 'active',
          current: { runtime },
        }),
        resolveLiveSessionOwner: () => ({ kind: 'unavailable' as const }),
      }) as never;

    const untrustedHandlers = createScheduledTaskToolHandlersFactory(
      mockRoutes,
      () => makeRegistry({ trusted: false }),
      {} as never,
    )(
      '/tmp/untrusted',
      '/tmp/rt',
      () => undefined,
      () => {},
    );
    await expect(
      untrustedHandlers.list({ callerSessionId: 's1' }),
    ).rejects.toMatchObject({ code: 'untrusted_workspace', status: 403 });
    await expect(
      untrustedHandlers.delete({ callerSessionId: 's1', id: 't1' }),
    ).rejects.toMatchObject({ code: 'untrusted_workspace', status: 403 });
    await expect(
      untrustedHandlers.create({
        callerSessionId: 's1',
        promptId: 'p1',
        cron: '* * * * *',
        prompt: 'hi',
        recurring: true,
        assertCallerPromptActive: () => {},
      }),
    ).rejects.toMatchObject({ code: 'untrusted_workspace', status: 403 });

    const liveConvWithoutGate = createScheduledTaskToolHandlersFactory(
      mockRoutes,
      () => makeRegistry({ trusted: true, provenance: 'live-conversation' }),
      {} as never,
    )(
      '/tmp/live-conv',
      '/tmp/rt',
      () => undefined,
      () => {},
    );
    await expect(
      liveConvWithoutGate.list({ callerSessionId: 's1' }),
    ).rejects.toMatchObject({
      code: 'workspace_runtime_unavailable',
      status: 503,
    });
    await expect(
      liveConvWithoutGate.delete({ callerSessionId: 's1', id: 't1' }),
    ).rejects.toMatchObject({
      code: 'workspace_runtime_unavailable',
      status: 503,
    });

    const activityGate = new ConversationRuntimeActivityGate();
    const liveConvHandlers = createScheduledTaskToolHandlersFactory(
      mockRoutes,
      () => makeRegistry({ trusted: true, provenance: 'live-conversation' }),
      {} as never,
      () => activityGate,
    )(
      '/tmp/live-conv',
      '/tmp/rt',
      () => undefined,
      () => {},
    );
    await expect(
      liveConvHandlers.create({
        callerSessionId: 's1',
        promptId: 'p1',
        cron: '* * * * *',
        prompt: 'hi',
        recurring: true,
        assertCallerPromptActive: () => {},
      }),
    ).rejects.toMatchObject({
      code: 'live_session_creation_reserved',
      status: 400,
    });
    await expect(
      liveConvHandlers.list({ callerSessionId: 's1' }),
    ).resolves.toEqual({ tasks: [] });
    await expect(
      liveConvHandlers.delete({ callerSessionId: 's1', id: 't1' }),
    ).resolves.toEqual({ deleted: true });

    await activityGate.sealAndWait();
    await expect(
      liveConvHandlers.list({ callerSessionId: 's1' }),
    ).rejects.toBeInstanceOf(DaemonDrainingError);
    await expect(
      liveConvHandlers.delete({ callerSessionId: 's1', id: 't1' }),
    ).rejects.toBeInstanceOf(DaemonDrainingError);
    expect(
      mockRoutes.createUnboundScheduledTaskFromTool,
    ).not.toHaveBeenCalled();
  });

  it('keeps legacy pinning and falls back to rehydrate when capability preheat fails', async () => {
    const preheat = vi.fn(async () => {
      throw new Error('child capacity exhausted');
    });
    const bridge = {
      ...makeBridge(),
      supportsDaemonScheduledTasks: vi.fn(() => undefined),
      preheat,
      onChannelCapabilities: vi.fn(() => () => {}),
    };

    const tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'serve-mode-fail-')),
    );
    const ws = path.join(tmpRoot, 'project');
    const runtimeDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await Storage.runWithResolvedRuntimeBaseDir(runtimeDir, () =>
        writeCronTasks(ws, [
          {
            id: 'leg00001',
            cron: '* * * * *',
            prompt: 'Legacy fallback on probe failure',
            recurring: true,
            createdAt: Date.now() - 60_000,
            lastFiredAt: Date.now() - 60_000,
            enabled: true,
            sessionId: 'sess-leg',
          },
        ]),
      );

      const app = await Storage.runWithResolvedRuntimeBaseDir(runtimeDir, () =>
        createServeApp(
          {
            hostname: '127.0.0.1',
            port: 0,
            mode: 'http-bridge',
            workspace: ws,
          },
          undefined,
          {
            bridge,
            manageScheduledTaskSessions: true,
            primaryWorkspaceTrusted: true,
          },
        ),
      );
      createdApps.push(app);

      await vi.waitFor(() => {
        expect(preheat).toHaveBeenCalledTimes(1);
        expect(rehydrateScheduledTaskSessions).toHaveBeenCalledTimes(1);
      });
      expect(startDaemonScheduledTaskScheduler).not.toHaveBeenCalled();

      const keepaliveOpts = vi.mocked(startScheduledTaskKeepalive).mock
        .calls[0]![0];
      expect(keepaliveOpts.shouldPinBoundSessions?.()).toBe(true);
    } finally {
      stderrSpy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
