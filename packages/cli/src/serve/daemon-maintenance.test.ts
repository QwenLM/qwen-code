/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, NextFunction, Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISK_SPACE_SAMPLE_MS } from './disk-space-monitor.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';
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
  const createDaemonHousekeepingController = vi.fn(() => ({
    notifyDiskPressure,
    start,
    stop,
    getStatus,
    runCleanup: vi.fn(),
    getSettings: vi.fn(),
  }));
  const release = vi.fn(async () => {});
  const acquireManagedNpmVersionLease = vi.fn(async () => ({ release }));
  const registerDaemonCleanupRoutes = vi.fn();
  const registerDaemonStatusRoutes = vi.fn();
  const registerDaemonUpdateRoutes = vi.fn();
  return {
    notifyDiskPressure,
    start,
    stop,
    getStatus,
    createDaemonHousekeepingController,
    release,
    acquireManagedNpmVersionLease,
    registerDaemonCleanupRoutes,
    registerDaemonStatusRoutes,
    registerDaemonUpdateRoutes,
  };
});

vi.mock('./daemon-housekeeping.js', () => ({
  createDaemonHousekeepingController: mocks.createDaemonHousekeepingController,
}));
vi.mock('../utils/managed-npm-update.js', () => ({
  acquireManagedNpmVersionLease: mocks.acquireManagedNpmVersionLease,
}));
vi.mock('./routes/daemon-cleanup.js', () => ({
  registerDaemonCleanupRoutes: mocks.registerDaemonCleanupRoutes,
}));
vi.mock('./routes/daemon-status.js', () => ({
  registerDaemonStatusRoutes: mocks.registerDaemonStatusRoutes,
}));
vi.mock('./routes/daemon-update.js', () => ({
  registerDaemonUpdateRoutes: mocks.registerDaemonUpdateRoutes,
}));

import { registerDaemonControlRoutes } from './daemon-maintenance.js';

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
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns early for hosted-harness without constructing the controller or cleanup routes', () => {
    const handle = registerDaemonControlRoutes(
      {} as Application,
      makeOptions({ hostedHarness: true }),
    );
    expect(mocks.createDaemonHousekeepingController).not.toHaveBeenCalled();
    expect(mocks.registerDaemonCleanupRoutes).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(handle.getHousekeepingSnapshot()).toBeUndefined();
    expect(mocks.registerDaemonStatusRoutes).toHaveBeenCalledTimes(1);
  });

  it('polls the shared disk-space snapshot into notifyDiskPressure', () => {
    vi.useFakeTimers();
    registerDaemonControlRoutes({} as Application, makeOptions());
    expect(mocks.notifyDiskPressure).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DISK_SPACE_SAMPLE_MS);
    expect(mocks.notifyDiskPressure).toHaveBeenCalledTimes(1);
    expect(mocks.notifyDiskPressure).toHaveBeenCalledWith(warnSnapshot);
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

  it('wires the housekeeping controller into the cleanup routes and /daemon/status', () => {
    const handle = registerDaemonControlRoutes(
      {} as Application,
      makeOptions(),
    );
    expect(mocks.createDaemonHousekeepingController).toHaveBeenCalledTimes(1);
    const controller =
      mocks.createDaemonHousekeepingController.mock.results[0]!.value;
    expect(mocks.registerDaemonCleanupRoutes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ housekeeping: controller }),
    );
    expect(mocks.registerDaemonStatusRoutes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        getHousekeepingSnapshot: expect.any(Function),
      }),
    );
    expect(handle.getHousekeepingSnapshot()).toEqual({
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
    expect(mocks.acquireManagedNpmVersionLease).toHaveBeenCalledTimes(1);
    expect(addAppDrain).toHaveBeenCalledWith(handle.stop);
    await handle.stop();
    await handle.stop();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });
});
