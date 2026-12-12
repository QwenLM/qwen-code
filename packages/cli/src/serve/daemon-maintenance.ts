/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import { acquireManagedNpmVersionLease } from '../utils/managed-npm-update.js';
import {
  createDaemonHousekeepingController,
  type DaemonHousekeepingSnapshot,
} from './daemon-housekeeping.js';
import { DISK_SPACE_SAMPLE_MS } from './disk-space-monitor.js';
import { registerDaemonCleanupRoutes } from './routes/daemon-cleanup.js';
import { registerDaemonStatusRoutes } from './routes/daemon-status.js';
import { registerDaemonUpdateRoutes } from './routes/daemon-update.js';
import type { ServeAppLifecycleController } from './serve-app-lifecycle.js';

export interface DaemonMaintenanceHandle {
  getHousekeepingSnapshot: () => DaemonHousekeepingSnapshot | undefined;
  stop: () => Promise<void>;
}

export interface RegisterDaemonControlRoutesOptions
  extends Omit<
    Parameters<typeof registerDaemonStatusRoutes>[1],
    'getHousekeepingSnapshot'
  > {
  hostedHarness: boolean;
  isPrimaryWorkspaceTrusted: () => boolean;
  restartForUpdate?: (launcher: string) => Promise<void>;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  serveAppLifecycle: ServeAppLifecycleController;
}

export function registerDaemonControlRoutes(
  app: Application,
  options: RegisterDaemonControlRoutesOptions,
): DaemonMaintenanceHandle {
  const {
    hostedHarness,
    isPrimaryWorkspaceTrusted,
    restartForUpdate,
    mutate,
    serveAppLifecycle,
    ...statusDeps
  } = options;
  registerDaemonUpdateRoutes(app, {
    currentVersion: statusDeps.qwenCodeVersion,
    runtimeToken: statusDeps.opts.token,
    restartForUpdate,
    mutate,
  });

  if (hostedHarness) {
    registerDaemonStatusRoutes(app, statusDeps);
    // This profile runs no housekeeping of its own, but the process may still
    // run an older managed release: hold the version lease so another daemon's
    // pruner cannot delete it mid-run, and release it on graceful app drain.
    const versionLeasePromise = acquireManagedNpmVersionLease().catch(
      () => null,
    );
    const hostedHandle: DaemonMaintenanceHandle = {
      getHousekeepingSnapshot: () => undefined,
      stop: (() => {
        let pending: Promise<void> | undefined;
        return (): Promise<void> => {
          if (!pending) {
            pending = versionLeasePromise
              .then((lease) => lease?.release())
              .then(() => undefined);
          }
          return pending;
        };
      })(),
    };
    serveAppLifecycle.addAppDrain(hostedHandle.stop);
    return hostedHandle;
  }

  const housekeeping = createDaemonHousekeepingController({
    primaryWorkspace: statusDeps.boundWorkspace,
    workspaceRegistry: statusDeps.workspaceRegistry,
    isPrimaryWorkspaceTrusted,
    daemonLog: statusDeps.daemonLog,
  });

  // The shipped disk-space monitor is the single statfs sampler and the
  // operator-facing disk indicator. Poll its latest snapshot to drive the
  // housekeeping pressure trigger rather than running a second sampler with a
  // competing threshold ladder.
  const getDiskSpaceSnapshot = statusDeps.getDiskSpaceSnapshot;
  const pressurePollTimer = setInterval(() => {
    const snapshot = getDiskSpaceSnapshot?.();
    if (snapshot) {
      housekeeping.notifyDiskPressure(snapshot);
    }
  }, DISK_SPACE_SAMPLE_MS);
  pressurePollTimer.unref?.();

  registerDaemonCleanupRoutes(app, {
    housekeeping,
    runtimeToken: statusDeps.opts.token,
    mutate,
  });

  const versionLeasePromise = acquireManagedNpmVersionLease().catch(() => null);

  const handle: DaemonMaintenanceHandle = {
    getHousekeepingSnapshot: () => housekeeping.getStatus(),
    stop: (() => {
      let pending: Promise<void> | undefined;
      return (): Promise<void> => {
        if (!pending) {
          clearInterval(pressurePollTimer);
          pending = Promise.all([
            housekeeping.stop(),
            versionLeasePromise.then((lease) => lease?.release()),
          ]).then(() => undefined);
        }
        return pending;
      };
    })(),
  };

  registerDaemonStatusRoutes(app, {
    ...statusDeps,
    getHousekeepingSnapshot: handle.getHousekeepingSnapshot,
  });

  serveAppLifecycle.addAppDrain(handle.stop);

  housekeeping.start();

  return handle;
}
