/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  authed,
  bindCwd,
  createTempDirTracker,
  makeStandbyServeApp,
  runtimeFactory,
} from '../routes/__tests__/standby-control-fixture.js';

const keepaliveMocks = vi.hoisted(() => ({
  startScheduledTaskKeepalive: vi.fn(() => ({
    stop: vi.fn(),
    activeWork: false,
  })),
  rehydrateScheduledTaskSessions: vi.fn(async () => ({
    loaded: [],
    failed: [],
  })),
  startWorktreeRetention: vi.fn(() => ({
    stop: vi.fn(async () => {}),
    activeWork: false,
  })),
}));

vi.mock('../scheduled-task-keepalive.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../scheduled-task-keepalive.js')>();
  return {
    ...actual,
    startScheduledTaskKeepalive: keepaliveMocks.startScheduledTaskKeepalive,
    rehydrateScheduledTaskSessions:
      keepaliveMocks.rehydrateScheduledTaskSessions,
  };
});

vi.mock('../server/worktree-retention.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../server/worktree-retention.js')>();
  return {
    ...actual,
    startWorktreeRetention: keepaliveMocks.startWorktreeRetention,
  };
});

describe('standby-only primary scheduled-task keepalive & worktree retention', () => {
  const { makeDir, cleanup } = createTempDirTracker();
  const apps: Application[] = [];

  afterEach(() => {
    for (const app of apps.splice(0)) {
      (
        app.locals as { stopScheduledTaskKeepalive?: () => void }
      ).stopScheduledTaskKeepalive?.();
    }
    keepaliveMocks.startScheduledTaskKeepalive.mockClear();
    keepaliveMocks.rehydrateScheduledTaskSessions.mockClear();
    keepaliveMocks.startWorktreeRetention.mockClear();
    cleanup();
  });

  const makeKeepaliveApp = (primaryDir: string) => {
    const built = makeStandbyServeApp(primaryDir, {
      manageScheduledTaskSessions: true,
      worktreeRetentionInitialDelayMs: 321,
      createWorkspaceRuntime: runtimeFactory(undefined, 8888),
    });
    apps.push(built.app);
    return built;
  };

  it('skips primary keepalive at boot and on secondary bind, and arms it when primary binds via standby/bind', async () => {
    const [primaryDir, secDir, primaryDir2] = [
      makeDir('kp-'),
      makeDir('ks-'),
      makeDir('kp2-'),
    ];

    const secApp = makeKeepaliveApp(primaryDir);
    expect(keepaliveMocks.startScheduledTaskKeepalive).not.toHaveBeenCalled();
    expect(keepaliveMocks.startWorktreeRetention).not.toHaveBeenCalled();

    expect((await bindCwd(secApp.app, secDir)).status).toBe(200);
    expect(keepaliveMocks.startScheduledTaskKeepalive).not.toHaveBeenCalled();
    expect(keepaliveMocks.startWorktreeRetention).not.toHaveBeenCalled();

    const priApp = makeKeepaliveApp(primaryDir2);
    expect(keepaliveMocks.startScheduledTaskKeepalive).not.toHaveBeenCalled();
    expect(keepaliveMocks.startWorktreeRetention).not.toHaveBeenCalled();

    expect((await bindCwd(priApp.app, primaryDir2)).status).toBe(200);
    expect(keepaliveMocks.startScheduledTaskKeepalive).toHaveBeenCalledTimes(1);
    expect(keepaliveMocks.startScheduledTaskKeepalive).toHaveBeenCalledWith(
      expect.objectContaining({ boundWorkspace: primaryDir2 }),
    );
    expect(keepaliveMocks.startWorktreeRetention).toHaveBeenCalledTimes(1);
    expect(keepaliveMocks.startWorktreeRetention).toHaveBeenCalledWith(
      priApp.primary,
      priApp.registry,
      expect.anything(),
      { initialDelayMs: 321 },
    );

    // Idempotent repeat bind must not re-arm keepalive or retention.
    expect((await bindCwd(priApp.app, primaryDir2)).status).toBe(200);
    expect(keepaliveMocks.startScheduledTaskKeepalive).toHaveBeenCalledTimes(1);
    expect(keepaliveMocks.startWorktreeRetention).toHaveBeenCalledTimes(1);
  });

  it('arms primary keepalive and retention on lazy primary bind and primary spawn latch commit', async () => {
    const [lazyDir, latchDir] = [makeDir('kl-'), makeDir('kc-')];

    const lazyApp = makeKeepaliveApp(lazyDir);
    expect(keepaliveMocks.startScheduledTaskKeepalive).not.toHaveBeenCalled();
    const reload = await authed(
      lazyApp.app,
      'post',
      `/workspaces/${encodeURIComponent(lazyDir)}/reload`,
      {},
    );
    expect(reload.status).toBe(200);
    expect(keepaliveMocks.startScheduledTaskKeepalive).toHaveBeenCalledTimes(1);
    expect(keepaliveMocks.startScheduledTaskKeepalive).toHaveBeenCalledWith(
      expect.objectContaining({ boundWorkspace: lazyDir }),
    );
    expect(keepaliveMocks.startWorktreeRetention).toHaveBeenCalledTimes(1);

    keepaliveMocks.startScheduledTaskKeepalive.mockClear();
    keepaliveMocks.startWorktreeRetention.mockClear();

    const latchApp = makeKeepaliveApp(latchDir);
    expect(keepaliveMocks.startScheduledTaskKeepalive).not.toHaveBeenCalled();
    const latch = latchApp.bindState!.beginPrimarySpawnLatch(
      latchDir,
      () => latchApp.primary,
    )!;
    latch.commit(7654);
    expect(keepaliveMocks.startScheduledTaskKeepalive).toHaveBeenCalledTimes(1);
    expect(keepaliveMocks.startScheduledTaskKeepalive).toHaveBeenCalledWith(
      expect.objectContaining({ boundWorkspace: latchDir }),
    );
    expect(keepaliveMocks.startWorktreeRetention).toHaveBeenCalledTimes(1);
    expect(keepaliveMocks.startWorktreeRetention).toHaveBeenCalledWith(
      latchApp.primary,
      latchApp.registry,
      expect.anything(),
      { initialDelayMs: 321 },
    );
  });
});
