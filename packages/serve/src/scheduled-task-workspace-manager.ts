/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  readCronTasks,
  taskHasLegacyCondition,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import {
  startScheduledTaskKeepalive,
  type KeepaliveSessionResumeRequest,
} from './scheduled-task-keepalive.js';
import {
  startDaemonScheduledTaskScheduler,
  type DaemonScheduledTaskScheduler,
} from './scheduled-task-scheduler.js';
import type { WorkspaceRuntime } from './workspace-registry.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function resolveRuntimeRecurringMaxAgeMs(
  runtime: Pick<WorkspaceRuntime, 'workspaceCwd' | 'trusted'> & {
    env?: WorkspaceRuntime['env'];
  },
): number | undefined {
  try {
    const settings = readSettingsSnapshot(runtime.workspaceCwd, {
      environment: runtime.env?.effectiveEnv ?? {},
      workspaceTrusted: runtime.trusted,
    });
    const days: unknown = settings.merged.experimental?.cronRecurringMaxAgeDays;
    if (typeof days === 'number' && Number.isFinite(days) && days >= 0) {
      return days * DAY_MS;
    }
  } catch {
    // Fall back to env / default when workspace settings cannot be read.
  }
  return undefined;
}

export interface StartWorkspaceScheduledTaskManagerOptions {
  runtime: WorkspaceRuntime;
  intervalMs: number;
  reviveTimeoutMs: number;
  isStopping: () => boolean;
  runWithRuntimeStorage: <T>(fn: () => T) => T;
  restoreSession: (request: KeepaliveSessionResumeRequest) => Promise<unknown>;
  getWorktreeRoot: () => string | undefined;
  cleanupSession: (sessionId: string) => Promise<unknown>;
  rehydrateWorkspace: () => void;
  onTasksRead: (tasks: readonly DurableCronTask[]) => void | Promise<void>;
}

export interface WorkspaceScheduledTaskManager {
  readonly activeWork: boolean;
  stop(): Promise<void> | undefined;
}

export interface KeepaliveStopTracker {
  has(workspaceCwd: string): boolean;
  set(workspaceCwd: string, stop: () => Promise<void> | void): void;
  stopWorkspace(workspaceCwd: string): Promise<void> | undefined;
  stopAll(): Promise<void> | undefined;
}

/**
 * Tracks per-workspace keepalive/scheduler stop callbacks and retains in-flight
 * async releases so repeated drain/cleanup calls share and await the same
 * Promise rather than losing track after the first call.
 */
export function createKeepaliveStopTracker(): KeepaliveStopTracker {
  const stops = new Map<string, () => Promise<void> | void>();
  const inFlight = new Map<string, Promise<void>>();

  const stopWorkspace = (workspaceCwd: string): Promise<void> | undefined => {
    const existing = inFlight.get(workspaceCwd);
    const stop = stops.get(workspaceCwd);
    stops.delete(workspaceCwd);
    if (!stop) return existing;
    const result = stop();
    if (!result) return existing;
    const tracked = (
      existing
        ? Promise.allSettled([existing, result]).then(() => undefined)
        : result
    ).finally(() => {
      if (inFlight.get(workspaceCwd) === tracked) {
        inFlight.delete(workspaceCwd);
      }
    });
    inFlight.set(workspaceCwd, tracked);
    return tracked;
  };

  return {
    has: (workspaceCwd) => stops.has(workspaceCwd),
    set: (workspaceCwd, stop) => {
      stops.set(workspaceCwd, stop);
    },
    stopWorkspace,
    stopAll() {
      const pending: Array<Promise<void>> = [];
      for (const workspaceCwd of [...stops.keys()]) {
        const result = stopWorkspace(workspaceCwd);
        if (result) pending.push(result);
      }
      for (const active of inFlight.values()) {
        if (!pending.includes(active)) pending.push(active);
      }
      return pending.length > 0
        ? Promise.allSettled(pending).then(() => undefined)
        : undefined;
    },
  };
}

export function startWorkspaceScheduledTaskManager(
  opts: StartWorkspaceScheduledTaskManagerOptions,
): WorkspaceScheduledTaskManager {
  const { runtime } = opts;
  const sharedBinding = new Map<string, Promise<string | undefined>>();
  const probeAbort = new AbortController();
  let workspaceStopped = false;
  let rehydratedForLegacy = false;
  let probingCapabilities = false;
  let daemonScheduler: DaemonScheduledTaskScheduler | undefined;
  const hasCapabilityNegotiation =
    typeof runtime.bridge.supportsDaemonScheduledTasks === 'function';

  const readDaemonSchedulingMode = (): boolean | undefined =>
    hasCapabilityNegotiation
      ? runtime.bridge.supportsDaemonScheduledTasks?.()
      : false;

  const reconcileSchedulingMode = () => {
    if (workspaceStopped || opts.isStopping()) return;
    const mode = readDaemonSchedulingMode();
    if (mode === true) {
      if (!daemonScheduler) {
        daemonScheduler = startDaemonScheduledTaskScheduler({
          workspaceCwd: runtime.workspaceCwd,
          runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          bridge: runtime.bridge,
          restoreSession: opts.restoreSession,
          getWorktreeRoot: opts.getWorktreeRoot,
          cleanupSession: opts.cleanupSession,
          runtimeEnv: runtime.env?.effectiveEnv,
          recurringMaxAgeMs: resolveRuntimeRecurringMaxAgeMs(runtime),
          ...(runtime.generationGuard
            ? {
                assertGenerationOpen: () =>
                  runtime.generationGuard?.assertOpen(),
              }
            : {}),
          sharedBinding,
        });
      }
      return;
    }
    if (mode === false) {
      const startLegacy = () => {
        if (
          workspaceStopped ||
          opts.isStopping() ||
          readDaemonSchedulingMode() !== false ||
          rehydratedForLegacy
        ) {
          return;
        }
        rehydratedForLegacy = true;
        opts.rehydrateWorkspace();
      };
      if (daemonScheduler) {
        const active = daemonScheduler;
        daemonScheduler = undefined;
        void active.stopAndRelease().finally(startLegacy);
      } else {
        startLegacy();
      }
    }
  };

  const probeCapabilityIfNeeded = (tasks: readonly DurableCronTask[]) => {
    if (
      workspaceStopped ||
      opts.isStopping() ||
      !hasCapabilityNegotiation ||
      probingCapabilities ||
      readDaemonSchedulingMode() !== undefined
    ) {
      return;
    }
    const hasRunnableTasks = tasks.some(
      (task) => task.enabled !== false && !taskHasLegacyCondition(task),
    );
    if (!hasRunnableTasks) return;
    if (typeof runtime.bridge.preheat !== 'function') {
      if (!rehydratedForLegacy) {
        rehydratedForLegacy = true;
        opts.rehydrateWorkspace();
      }
      return;
    }
    probingCapabilities = true;
    void opts
      .runWithRuntimeStorage(() =>
        runtime.bridge.preheat({ signal: probeAbort.signal }),
      )
      .then(() => {
        reconcileSchedulingMode();
      })
      .catch((err) => {
        if (workspaceStopped || opts.isStopping()) return;
        process.stderr.write(
          `qwen serve: scheduled-task capability probe failed for ${runtime.workspaceCwd}: ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        );
        if (!rehydratedForLegacy && readDaemonSchedulingMode() === undefined) {
          rehydratedForLegacy = true;
          opts.rehydrateWorkspace();
        }
      })
      .finally(() => {
        probingCapabilities = false;
      });
  };

  const unsubCapabilities = runtime.bridge.onChannelCapabilities?.(() => {
    reconcileSchedulingMode();
  });

  const keepalive = startScheduledTaskKeepalive({
    bridge: runtime.bridge,
    restoreSession: opts.restoreSession,
    boundWorkspace: runtime.workspaceCwd,
    intervalMs: opts.intervalMs,
    reviveTimeoutMs: opts.reviveTimeoutMs,
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
    getWorktreeRoot: opts.getWorktreeRoot,
    cleanupSession: opts.cleanupSession,
    shouldPinBoundSessions: () => readDaemonSchedulingMode() !== true,
    sharedBinding,
    onTasksRead: (tasks) => {
      probeCapabilityIfNeeded(tasks);
      return opts.onTasksRead(tasks);
    },
  });

  reconcileSchedulingMode();
  if (readDaemonSchedulingMode() === undefined) {
    void opts
      .runWithRuntimeStorage(() => readCronTasks(runtime.workspaceCwd))
      .then((tasks) => {
        if (workspaceStopped || opts.isStopping()) return;
        probeCapabilityIfNeeded(tasks);
        return opts.runWithRuntimeStorage(() => opts.onTasksRead(tasks));
      })
      .catch(() => {});
  }

  return {
    get activeWork() {
      return keepalive.activeWork || daemonScheduler?.activeWork === true;
    },
    stop() {
      workspaceStopped = true;
      probeAbort.abort();
      unsubCapabilities?.();
      keepalive.stop();
      const activeScheduler = daemonScheduler;
      daemonScheduler = undefined;
      return activeScheduler?.stopAndRelease();
    },
  };
}
