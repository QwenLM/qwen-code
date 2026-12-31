/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getServeHost, type ServeManagedNpmVersionLease } from './host.js';
import {
  createDaemonCleanupController,
  type DaemonCleanupSnapshot,
} from './daemon-cleanup.js';
import { collectDaemonStorageInventory } from './daemon-storage-inventory.js';
import { DISK_SPACE_SAMPLE_MS } from './disk-space-monitor.js';
import { registerDaemonCleanupRoutes } from './routes/daemon-cleanup.js';
import { registerDaemonLogsRoutes } from './routes/daemon-logs.js';
import { registerDaemonStatusRoutes } from './routes/daemon-status.js';
import { registerDaemonStorageInventoryRoute } from './routes/daemon-storage-inventory.js';
import { registerDaemonUpdateRoutes } from './routes/daemon-update.js';
import type { ServeAppLifecycleController } from './serve-app-lifecycle.js';

export interface DaemonMaintenanceHandle {
  getCleanupSnapshot: () => DaemonCleanupSnapshot | undefined;
  stop: () => Promise<void>;
}

export interface RegisterDaemonControlRoutesOptions
  extends Omit<
    Parameters<typeof registerDaemonStatusRoutes>[1],
    'getCleanupSnapshot'
  > {
  hostedHarness: boolean;
  isPrimaryWorkspaceTrusted: () => boolean;
  restartForUpdate?: (
    launcher: string,
    recoveryStamp?: string,
  ) => Promise<void>;
  managedUpdate?: import('./managed-local-update.js').ManagedUpdate;
  daemonUpdateManualOnlyInstructions?: (
    latestVersion: string,
  ) => readonly string[];
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  serveAppLifecycle: ServeAppLifecycleController;
}

// A host without self-update runs no managed npm version: no lease to hold.
function ensureManagedNpmVersionLease(): Promise<ServeManagedNpmVersionLease | null> {
  return (
    getServeHost().selfUpdate?.ensureManagedNpmVersionLease() ??
    Promise.resolve(null)
  );
}

export function registerDaemonControlRoutes(
  app: Application,
  options: RegisterDaemonControlRoutesOptions,
): DaemonMaintenanceHandle {
  const {
    hostedHarness,
    isPrimaryWorkspaceTrusted,
    restartForUpdate,
    daemonUpdateManualOnlyInstructions,
    managedUpdate,
    mutate,
    serveAppLifecycle,
    ...statusDeps
  } = options;
  registerDaemonUpdateRoutes(app, {
    currentVersion: statusDeps.qwenCodeVersion,
    runtimeToken: statusDeps.opts.token,
    restartForUpdate,
    managedUpdate,
    manualOnlyInstructions: daemonUpdateManualOnlyInstructions,
    mutate,
  });
  registerDaemonLogsRoutes(app, {
    daemonLog: statusDeps.daemonLog,
    runtimeToken: statusDeps.opts.token,
  });

  if (hostedHarness) {
    registerDaemonStatusRoutes(app, statusDeps);
    // This profile runs no cleanup of its own, but the process may still
    // run an older managed release: hold the version lease so another daemon's
    // pruner cannot delete it mid-run, and release it on graceful app drain.
    // The process-wide entry point shares one lease with the CLI bootstrap.
    const versionLeasePromise = ensureManagedNpmVersionLease();
    const hostedHandle: DaemonMaintenanceHandle = {
      getCleanupSnapshot: () => undefined,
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

  const cleanupController = createDaemonCleanupController({
    primaryWorkspace: statusDeps.boundWorkspace,
    workspaceRegistry: statusDeps.workspaceRegistry,
    isPrimaryWorkspaceTrusted,
    daemonLog: statusDeps.daemonLog,
  });

  // The shipped disk-space monitor is the single statfs sampler and the
  // operator-facing disk indicator. Poll its latest snapshot to drive the
  // cleanup pressure trigger rather than running a second sampler with a
  // competing threshold ladder.
  const getDiskSpaceSnapshot = statusDeps.getDiskSpaceSnapshot;
  const pressurePollTimer = setInterval(() => {
    const snapshot = getDiskSpaceSnapshot?.();
    if (snapshot) {
      cleanupController.notifyDiskPressure(snapshot);
    }
  }, DISK_SPACE_SAMPLE_MS);
  pressurePollTimer.unref?.();

  registerDaemonCleanupRoutes(app, {
    cleanup: cleanupController,
    runtimeToken: statusDeps.opts.token,
    mutate,
  });

  registerDaemonStorageInventoryRoute(app, {
    runtimeToken: statusDeps.opts.token,
    collectInventory: (request) =>
      collectDaemonStorageInventory({
        ...request,
        qwenHome: Storage.getGlobalQwenDir(),
        workspaces: statusDeps.workspaceRegistry.listAll().map((runtime) => {
          const activeSessionCwds: string[] = [];
          const liveSessions = runtime.bridge?.listWorkspaceSessions?.(
            runtime.workspaceCwd,
          );
          if (Array.isArray(liveSessions)) {
            for (const session of liveSessions) {
              if (session.worktree?.path) {
                activeSessionCwds.push(session.worktree.path);
              } else if (session.workspaceCwd) {
                activeSessionCwds.push(session.workspaceCwd);
              }
            }
          }
          return {
            workspaceCwd: runtime.workspaceCwd,
            sessionRuntimeBaseDir: runtime.sessionRuntimeBaseDir,
            activeSessionCwds,
          };
        }),
      }),
  });

  // Shares the process-wide lease the CLI bootstrap publishes, so a daemon
  // holds exactly one lease file for its running version.
  const versionLeasePromise = ensureManagedNpmVersionLease();

  const handle: DaemonMaintenanceHandle = {
    getCleanupSnapshot: () => cleanupController.getStatus(),
    stop: (() => {
      let pending: Promise<void> | undefined;
      return (): Promise<void> => {
        if (!pending) {
          clearInterval(pressurePollTimer);
          pending = Promise.all([
            cleanupController.stop(),
            versionLeasePromise.then((lease) => lease?.release()),
          ]).then(() => undefined);
        }
        return pending;
      };
    })(),
  };

  registerDaemonStatusRoutes(app, {
    ...statusDeps,
    getCleanupSnapshot: handle.getCleanupSnapshot,
    serveAppLifecycle,
  });

  serveAppLifecycle.addAppDrain(handle.stop);

  cleanupController.start();

  return handle;
}
