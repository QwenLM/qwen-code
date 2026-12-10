/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { Application, RequestHandler } from 'express';
import {
  createDaemonDiskPressureMonitor,
  sampleDaemonDiskPressure,
  type DaemonDiskPressureSnapshot,
  type DaemonDiskTarget,
} from './daemon-disk-pressure.js';
import {
  createDaemonHousekeepingController,
  resolveDaemonCleanupSettings,
  type DaemonHousekeepingSnapshot,
} from './daemon-housekeeping.js';
import {
  summarizeDaemonDiskPressure,
  type DaemonStatusIssue,
} from './daemon-status.js';
import { registerDaemonCleanupRoutes } from './routes/daemon-cleanup.js';
import { registerDaemonStatusRoutes } from './routes/daemon-status.js';
import { registerDaemonUpdateRoutes } from './routes/daemon-update.js';
import type { ServeAppLifecycleController } from './serve-app-lifecycle.js';

export interface DaemonMaintenanceHandle {
  getDiskPressureSnapshot: () => DaemonDiskPressureSnapshot | undefined;
  getHousekeepingSnapshot: () => DaemonHousekeepingSnapshot | undefined;
  stop: () => Promise<void>;
}

export interface RegisterDaemonControlRoutesOptions
  extends Omit<
    Parameters<typeof registerDaemonStatusRoutes>[1],
    'getDiskPressureSnapshot' | 'getHousekeepingSnapshot'
  > {
  hostedHarness: boolean;
  isPrimaryWorkspaceTrusted: () => boolean;
  restartForUpdate?: (launcher: string) => Promise<void>;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  serveAppLifecycle: ServeAppLifecycleController;
}

/**
 * Samples disk pressure for the cold bootstrap `/daemon/status` response so
 * both status response builders stay aligned even if the runtime fails to boot
 * due to a full disk.
 */
export async function sampleBootstrapDaemonDiskPressure(
  boundWorkspace: string,
  hostedHarness: boolean,
): Promise<
  { disk: DaemonDiskPressureSnapshot; issue?: DaemonStatusIssue } | undefined
> {
  if (hostedHarness) return undefined;
  try {
    const thresholds =
      resolveDaemonCleanupSettings(boundWorkspace).diskPressure;
    const snapshot = await sampleDaemonDiskPressure(
      [
        { path: Storage.getGlobalQwenDir(), label: 'qwenHome' },
        { path: boundWorkspace, label: 'workspace' },
      ],
      thresholds,
    );
    return summarizeDaemonDiskPressure(snapshot);
  } catch {
    return undefined;
  }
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
    return {
      getDiskPressureSnapshot: () => undefined,
      getHousekeepingSnapshot: () => undefined,
      stop: async () => {},
    };
  }

  const diskMonitorRef: {
    current?: ReturnType<typeof createDaemonDiskPressureMonitor>;
  } = {};
  const housekeeping = createDaemonHousekeepingController({
    primaryWorkspace: statusDeps.boundWorkspace,
    workspaceRegistry: statusDeps.workspaceRegistry,
    isPrimaryWorkspaceTrusted,
    daemonLog: statusDeps.daemonLog,
    onCleanupFinished: (report) => {
      if (report.totalRemoved > 0) {
        void diskMonitorRef.current?.sampleNow().catch(() => {});
      }
    },
  });

  const diskMonitor = createDaemonDiskPressureMonitor({
    getTargets: (): DaemonDiskTarget[] => {
      const targets: DaemonDiskTarget[] = [
        { path: Storage.getGlobalQwenDir(), label: 'qwenHome' },
        { path: statusDeps.boundWorkspace, label: 'workspace' },
      ];
      for (const runtime of statusDeps.workspaceRegistry.list()) {
        targets.push({ path: runtime.workspaceCwd, label: 'workspace' });
      }
      return targets;
    },
    getThresholds: () => housekeeping.getSettings().diskPressure,
    onSample: (snapshot) => {
      housekeeping.notifyDiskPressure(snapshot);
    },
  });
  diskMonitorRef.current = diskMonitor;

  registerDaemonCleanupRoutes(app, {
    housekeeping,
    diskMonitor,
    runtimeToken: statusDeps.opts.token,
    mutate,
  });

  const handle: DaemonMaintenanceHandle = {
    getDiskPressureSnapshot: () => diskMonitor.snapshot(),
    getHousekeepingSnapshot: () => housekeeping.getStatus(),
    stop: (() => {
      let pending: Promise<void> | undefined;
      return (): Promise<void> => {
        if (!pending) {
          pending = Promise.all([diskMonitor.stop(), housekeeping.stop()]).then(
            () => undefined,
          );
        }
        return pending;
      };
    })(),
  };

  registerDaemonStatusRoutes(app, {
    ...statusDeps,
    getDiskPressureSnapshot: handle.getDiskPressureSnapshot,
    getHousekeepingSnapshot: handle.getHousekeepingSnapshot,
  });

  app.locals['cleanupDaemonMaintenance'] = handle.stop;
  serveAppLifecycle.addAppDrain(handle.stop);

  diskMonitor.start();
  housekeeping.start();

  return handle;
}
