/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  resolveDaemonMemoryBudget,
  type DaemonMemoryBudget,
} from '@qwen-code/acp-bridge/daemonMemoryBudget';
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
import {
  createHostMemoryMonitor,
  readDaemonTreeRssBytes,
  type HostMemoryMonitor,
  type HostMemorySnapshot,
} from '../host-memory-monitor.js';
import {
  createHostResourceLimitsMonitor,
  type HostResourceLimitsMonitor,
  type HostResourceLimitsSnapshot,
} from '../host-resource-limits.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

export interface ServeHealthMonitorDeps {
  createLoadAdmissionMonitor?: () => LoadAdmissionMonitor;
  createDiskSpaceMonitor?: () => DiskSpaceMonitor;
  createHostMemoryMonitor?: () => HostMemoryMonitor;
  createHostResourceLimitsMonitor?: () => HostResourceLimitsMonitor;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  getHostMemorySnapshot?: () => HostMemorySnapshot;
  getHostResourceLimitsSnapshot?: () => HostResourceLimitsSnapshot;
}

export interface ServeHealthMonitors {
  readonly loadAdmission?: LoadAdmissionMonitor;
  readonly diskSpace?: DiskSpaceMonitor;
  readonly hostMemory?: HostMemoryMonitor;
  readonly hostResources?: HostResourceLimitsMonitor;
  readonly getLoadAdmissionSnapshot: () => LoadAdmissionSnapshot;
  readonly getDiskSpaceSnapshot?: () => DiskSpaceSnapshot;
  readonly getHostMemorySnapshot?: () => HostMemorySnapshot;
  readonly getHostResourceLimitsSnapshot?: () => HostResourceLimitsSnapshot;
  readonly recordAcpControlRpcOutcome: (outcome: {
    readonly timedOut: boolean;
  }) => void;
  readonly dispose: () => void;
}

export function createServeHealthMonitors(
  shouldCreateDefaultMonitors: boolean,
  loadAdmissionEnabled: boolean,
  deps: ServeHealthMonitorDeps,
  appLocals: Record<string, unknown>,
  boundWorkspace: string,
  daemonMemoryBudget?: DaemonMemoryBudget,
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
  const hostMemory =
    shouldCreateDefaultMonitors && !deps.getHostMemorySnapshot
      ? (
          deps.createHostMemoryMonitor ??
          (() => {
            const budget = daemonMemoryBudget ?? resolveDaemonMemoryBudget();
            return createHostMemoryMonitor({
              getDaemonTreeRssBytes: () =>
                readDaemonTreeRssBytes(() =>
                  (
                    appLocals as { workspaceRegistry?: WorkspaceRegistry }
                  ).workspaceRegistry?.listAll(),
                ),
              getBudgetTotalBytes: () => budget.availableMemoryMb * 1024 * 1024,
            });
          })
        )()
      : undefined;
  const hostResources =
    shouldCreateDefaultMonitors && !deps.getHostResourceLimitsSnapshot
      ? (
          deps.createHostResourceLimitsMonitor ??
          (() => createHostResourceLimitsMonitor({ autoStart: true }))
        )()
      : undefined;

  return {
    loadAdmission,
    diskSpace,
    hostMemory,
    hostResources,
    getLoadAdmissionSnapshot:
      deps.getLoadAdmissionSnapshot ??
      (() => loadAdmission?.snapshot() ?? DISABLED_LOAD_ADMISSION_SNAPSHOT),
    getDiskSpaceSnapshot:
      deps.getDiskSpaceSnapshot ??
      (diskSpace ? () => diskSpace.snapshot() : undefined),
    getHostMemorySnapshot:
      deps.getHostMemorySnapshot ??
      (hostMemory ? () => hostMemory.snapshot() : undefined),
    getHostResourceLimitsSnapshot:
      deps.getHostResourceLimitsSnapshot ??
      (hostResources ? () => hostResources.snapshot() : undefined),
    recordAcpControlRpcOutcome: (outcome) => {
      hostResources?.recordAcpControlRpcOutcome(outcome);
    },
    dispose() {
      loadAdmission?.dispose();
      diskSpace?.dispose();
      hostMemory?.dispose();
      hostResources?.stop();
    },
  };
}
