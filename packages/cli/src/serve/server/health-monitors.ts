/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createLoadAdmissionMonitor,
  DISABLED_LOAD_ADMISSION_SNAPSHOT,
  type LoadAdmissionMonitor,
  type LoadAdmissionSnapshot,
} from '../load-admission.js';
import {
  createDaemonDiskSpaceMonitor,
  type DiskSpaceMonitor,
  type DiskSpaceSnapshot,
} from '../disk-space-monitor.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

export interface ServeHealthMonitorDeps {
  createLoadAdmissionMonitor?: () => LoadAdmissionMonitor;
  createDiskSpaceMonitor?: () => DiskSpaceMonitor;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
}

export interface ServeHealthMonitors {
  readonly loadAdmission?: LoadAdmissionMonitor;
  readonly diskSpace?: DiskSpaceMonitor;
  readonly getLoadAdmissionSnapshot: () => LoadAdmissionSnapshot;
  readonly getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  readonly dispose: () => void;
}

export function createServeHealthMonitors(
  shouldCreateDefaultMonitors: boolean,
  loadAdmissionEnabled: boolean,
  deps: ServeHealthMonitorDeps,
  appLocals: Record<string, unknown>,
  boundWorkspace: string,
): ServeHealthMonitors {
  const loadAdmission =
    shouldCreateDefaultMonitors && loadAdmissionEnabled
      ? (deps.createLoadAdmissionMonitor ?? createLoadAdmissionMonitor)()
      : undefined;
  const diskSpace =
    shouldCreateDefaultMonitors && !deps.getDiskSpaceSnapshot
      ? (
          deps.createDiskSpaceMonitor ??
          (() =>
            createDaemonDiskSpaceMonitor({
              fallbackWorkspaceCwd: boundWorkspace,
              getWorkspaceRegistry: () =>
                (appLocals as { workspaceRegistry?: WorkspaceRegistry })
                  .workspaceRegistry,
            }))
        )()
      : undefined;

  return {
    loadAdmission,
    diskSpace,
    getLoadAdmissionSnapshot:
      deps.getLoadAdmissionSnapshot ??
      (() => loadAdmission?.snapshot() ?? DISABLED_LOAD_ADMISSION_SNAPSHOT),
    getDiskSpaceSnapshot:
      deps.getDiskSpaceSnapshot ??
      (diskSpace ? () => diskSpace.snapshot() : undefined),
    dispose() {
      loadAdmission?.dispose();
      diskSpace?.dispose();
    },
  };
}
