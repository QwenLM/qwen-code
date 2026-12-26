/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISK_SPACE_SAMPLE_MS } from './disk-space-monitor.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';
import type { DaemonLogger } from './daemon-logger.js';
import type { RegisterDaemonControlRoutesOptions } from './daemon-maintenance.js';

const mocks = vi.hoisted(() => {
  const notifyDiskPressure = vi.fn();
  const start = vi.fn();
  const stop = vi.fn(async () => {});
  const getStatus = vi.fn(() => ({
    enabled: true,
    running: false,
    intervalMs: 1,
    lastRun: null,
  }));
  const createDaemonCleanupController = vi.fn(() => ({
    notifyDiskPressure,
    start,
    stop,
    getStatus,
    runCleanup: vi.fn(),
  }));
  const release = vi.fn(async () => {});
  const ensureManagedNpmVersionLease = vi.fn(async () => ({ release }));
  const registerDaemonCleanupRoutes = vi.fn();
  const registerDaemonLogsRoutes = vi.fn();
  const registerDaemonStatusRoutes = vi.fn();
  const registerDaemonStorageInventoryRoute = vi.fn();
  const registerDaemonUpdateRoutes = vi.fn();
  return {
    notifyDiskPressure,
    start,
    stop,
    getStatus,
    createDaemonCleanupController,
    release,
    ensureManagedNpmVersionLease,
    registerDaemonCleanupRoutes,
    registerDaemonLogsRoutes,
    registerDaemonStatusRoutes,
    registerDaemonStorageInventoryRoute,
    registerDaemonUpdateRoutes,
  };
});

vi.mock('./daemon-cleanup.js', () => ({
  createDaemonCleanupController: mocks.createDaemonCleanupController,
}));
vi.mock('./routes/daemon-cleanup.js', () => ({
  registerDaemonCleanupRoutes: mocks.registerDaemonCleanupRoutes,
}));
vi.mock('./routes/daemon-logs.js', () => ({
  registerDaemonLogsRoutes: mocks.registerDaemonLogsRoutes,
}));
vi.mock('./routes/daemon-status.js', () => ({
  registerDaemonStatusRoutes: mocks.registerDaemonStatusRoutes,
}));
vi.mock('./routes/daemon-storage-inventory.js', () => ({
  registerDaemonStorageInventoryRoute:
    mocks.registerDaemonStorageInventoryRoute,
}));
vi.mock('./routes/daemon-update.js', () => ({
  registerDaemonUpdateRoutes: mocks.registerDaemonUpdateRoutes,
}));

import { registerDaemonControlRoutes } from './daemon-maintenance.js';
import {
  resetServeHost,
  setServeHost,
  type ServeSelfUpdateHost,
} from './host.js';

const warnSnapshot: DiskSpaceSnapshot = {
  enabled: true,
  level: 'warning',
  sampledAtMs: 1_700_000_000_000,
  mounts: [],
};

function makeOptions(
  overrides: Partial<RegisterDaemonControlRoutesOptions> = {},
): RegisterDaemonControlRoutesOptions {
  const addAppDrain = vi.fn();
  return {
    hostedHarness: false,
    isPrimaryWorkspaceTrusted: () => true,
    mutate: () => (_req: Request, _res: Response, next: NextFunction) => next(),
    serveAppLifecycle: { addAppDrain },
    boundWorkspace: '/ws',
    workspaceRegistry: { list: () => [], listAll: () => [] },
    daemonLog: undefined,
    qwenCodeVersion: '0.0.0-test',
    opts: { token: undefined },
    getDiskSpaceSnapshot: () => warnSnapshot,
    ...overrides,
  } as unknown as RegisterDaemonControlRoutesOptions;
}

describe('registerDaemonControlRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setServeHost({
      getVersion: async () => '1.0.0',
      selfUpdate: {
        ensureManagedNpmVersionLease: mocks.ensureManagedNpmVersionLease,
      } as unknown as ServeSelfUpdateHost,
    });
  });

  afterEach(() => {
    resetServeHost();
    vi.useRealTimers();
  });

  it('forwards the runtime token and logger to daemon logs routes', () => {
    const app = {} as Application;
    const daemonLog = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as DaemonLogger;
    registerDaemonControlRoutes(
      app,
      makeOptions({
        daemonLog,
        opts: {
          token: 'logs-runtime-token',
        } as unknown as RegisterDaemonControlRoutesOptions['opts'],
      }),
    );
    expect(mocks.registerDaemonLogsRoutes).toHaveBeenCalledWith(app, {
      daemonLog,
      runtimeToken: 'logs-runtime-token',
    });
  });

  it('returns early for hosted-harness without constructing the controller or cleanup routes', () => {
    const handle = registerDaemonControlRoutes(
      {} as Application,
      makeOptions({ hostedHarness: true }),
    );
    expect(mocks.createDaemonCleanupController).not.toHaveBeenCalled();
    expect(mocks.registerDaemonCleanupRoutes).not.toHaveBeenCalled();
    expect(mocks.registerDaemonStorageInventoryRoute).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(handle.getCleanupSnapshot()).toBeUndefined();
    expect(mocks.registerDaemonLogsRoutes).toHaveBeenCalledTimes(1);
    expect(mocks.registerDaemonStatusRoutes).toHaveBeenCalledTimes(1);
  });

  it('forwards manual-only update instructions to the daemon update routes', () => {
    const manualOnlyInstructions = (latest: string) => [`manual ${latest}`];
    registerDaemonControlRoutes(
      {} as Application,
      makeOptions({
        daemonUpdateManualOnlyInstructions: manualOnlyInstructions,
      }),
    );
    expect(mocks.registerDaemonUpdateRoutes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ manualOnlyInstructions }),
    );
  });

  it('polls the shared disk-space snapshot into notifyDiskPressure', () => {
    vi.useFakeTimers();
    // Each tick must re-read the shared sampler: a snapshot captured once at
    // registration would keep delivering the first level forever.
    const levels: Array<DiskSpaceSnapshot['level']> = [
      'warning',
      'critical',
      'ok',
    ];
    let tick = 0;
    registerDaemonControlRoutes(
      {} as Application,
      makeOptions({
        getDiskSpaceSnapshot: () =>
          ({
            ...warnSnapshot,
            level: levels[Math.min(tick, levels.length - 1)],
            sampledAtMs: warnSnapshot.sampledAtMs + tick * DISK_SPACE_SAMPLE_MS,
          }) as DiskSpaceSnapshot,
      }),
    );
    expect(mocks.notifyDiskPressure).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DISK_SPACE_SAMPLE_MS);
    expect(mocks.notifyDiskPressure).toHaveBeenCalledTimes(1);
    expect(mocks.notifyDiskPressure).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: 'warning' }),
    );
    tick = 1;
    vi.advanceTimersByTime(DISK_SPACE_SAMPLE_MS);
    expect(mocks.notifyDiskPressure).toHaveBeenCalledTimes(2);
    expect(mocks.notifyDiskPressure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        level: 'critical',
        sampledAtMs: warnSnapshot.sampledAtMs + DISK_SPACE_SAMPLE_MS,
      }),
    );
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it('does not notify when the shared snapshot is unavailable', () => {
    vi.useFakeTimers();
    registerDaemonControlRoutes(
      {} as Application,
      makeOptions({
        getDiskSpaceSnapshot: (() =>
          undefined) as unknown as () => DiskSpaceSnapshot,
      }),
    );
    vi.advanceTimersByTime(DISK_SPACE_SAMPLE_MS * 3);
    expect(mocks.notifyDiskPressure).not.toHaveBeenCalled();
  });

  it('registers stop as an app drain and stop clears the poll and releases the lease', async () => {
    vi.useFakeTimers();
    const addAppDrain = vi.fn();
    const options = makeOptions({
      serveAppLifecycle: { addAppDrain } as never,
    });
    const handle = registerDaemonControlRoutes({} as Application, options);
    expect(addAppDrain).toHaveBeenCalledWith(handle.stop);

    vi.advanceTimersByTime(DISK_SPACE_SAMPLE_MS);
    expect(mocks.notifyDiskPressure).toHaveBeenCalledTimes(1);

    await handle.stop();
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);

    // The poll is cleared: further ticks must not notify.
    vi.advanceTimersByTime(DISK_SPACE_SAMPLE_MS * 3);
    expect(mocks.notifyDiskPressure).toHaveBeenCalledTimes(1);
  });

  it('wires the cleanup controller into the cleanup routes and /daemon/status', () => {
    const handle = registerDaemonControlRoutes(
      {} as Application,
      makeOptions({ opts: { token: 'runtime-token' } } as never),
    );
    expect(mocks.createDaemonCleanupController).toHaveBeenCalledTimes(1);
    const controller =
      mocks.createDaemonCleanupController.mock.results[0]!.value;
    expect(mocks.registerDaemonCleanupRoutes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cleanup: controller }),
    );
    expect(mocks.registerDaemonStorageInventoryRoute).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        collectInventory: expect.any(Function),
        runtimeToken: 'runtime-token',
      }),
    );
    expect(mocks.registerDaemonStatusRoutes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        getCleanupSnapshot: expect.any(Function),
      }),
    );
    expect(handle.getCleanupSnapshot()).toEqual({
      enabled: true,
      running: false,
      intervalMs: 1,
      lastRun: null,
    });
  });

  it('acquires and registers drain release for the version lease even for hosted-harness', async () => {
    const addAppDrain = vi.fn();
    const handle = registerDaemonControlRoutes(
      {} as Application,
      makeOptions({
        hostedHarness: true,
        serveAppLifecycle: { addAppDrain } as never,
      }),
    );
    expect(mocks.ensureManagedNpmVersionLease).toHaveBeenCalledTimes(1);
    expect(addAppDrain).toHaveBeenCalledWith(handle.stop);
    await handle.stop();
    await handle.stop();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });
});
