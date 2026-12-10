/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { safeLogValue } from './request-helpers.js';

export interface RetentionController {
  stop: () => Promise<void>;
  readonly activeWork: boolean;
}

export interface RetentionRegistration<TScope, TBackoff> {
  readonly runtime: WorkspaceRuntime;
  readonly coordinator: SessionArchiveCoordinator;
  readonly intervalMs: number;
  readonly failureBackoff: Map<string, TBackoff>;
  stopped: boolean;
  activePromise: Promise<void> | undefined;
  lastSnapshotPruneAt: number;
  readonly isEnabled: () => boolean;
  readonly runSweep: (
    preloadedScopes: TScope[] | undefined,
    canContinue: () => boolean,
    failureBackoff: Map<string, TBackoff>,
    shouldPruneSnapshots: boolean,
  ) => Promise<{
    skipped: string[];
    issues: string[];
    prunedSnapshots: boolean;
  }>;
}

export interface SharedSchedulerHooks<TScope> {
  discoverScopes: (
    registry: WorkspaceRegistry,
  ) => Promise<{ scopes: TScope[]; logSignature: string }>;
  snapshotPruneIntervalMs: number;
}

interface SharedRetentionScheduler<TScope, TBackoff> {
  readonly registry: WorkspaceRegistry;
  readonly registrations: Set<RetentionRegistration<TScope, TBackoff>>;
  readonly discoveringRegs: Set<RetentionRegistration<TScope, TBackoff>>;
  discoverPromise: Promise<void> | undefined;
  readonly hooks: SharedSchedulerHooks<TScope>;
  timer: ReturnType<typeof setInterval> | undefined;
  effectiveIntervalMs: number;
  inFlightCycle: Promise<void> | undefined;
  initialMicrotaskQueued: boolean;
  rerunRequested: boolean;
  lastScopeLogSignature: string | undefined;
}

// WeakMap ensures discarded registries in tests/restarts are garbage-collected
// automatically without leaking scheduler state.
const schedulersByRegistry = new WeakMap<
  WorkspaceRegistry,
  SharedRetentionScheduler<unknown, unknown>
>();

function reconcileSchedulerTimer<TScope, TBackoff>(
  scheduler: SharedRetentionScheduler<TScope, TBackoff>,
): void {
  if (scheduler.registrations.size === 0) {
    if (scheduler.timer !== undefined) {
      clearInterval(scheduler.timer);
      scheduler.timer = undefined;
    }
    scheduler.effectiveIntervalMs = 0;
    schedulersByRegistry.delete(scheduler.registry);
    return;
  }
  let minInterval = Infinity;
  for (const reg of scheduler.registrations) {
    if (reg.intervalMs < minInterval) {
      minInterval = reg.intervalMs;
    }
  }
  if (!Number.isFinite(minInterval) || minInterval <= 0) return;
  if (
    scheduler.timer === undefined ||
    minInterval !== scheduler.effectiveIntervalMs
  ) {
    if (scheduler.timer !== undefined) {
      clearInterval(scheduler.timer);
    }
    scheduler.effectiveIntervalMs = minInterval;
    scheduler.timer = setInterval(() => {
      scheduleSchedulerCycle(scheduler, { coalesceIfBusy: false });
    }, minInterval);
    scheduler.timer.unref();
  }
}

function scheduleSchedulerCycle<TScope, TBackoff>(
  scheduler: SharedRetentionScheduler<TScope, TBackoff>,
  options: { coalesceIfBusy: boolean },
): void {
  if (scheduler.registrations.size === 0) return;
  if (scheduler.inFlightCycle !== undefined) {
    if (options.coalesceIfBusy) {
      scheduler.rerunRequested = true;
    }
    return;
  }
  scheduler.inFlightCycle = runSchedulerCycle(scheduler).finally(() => {
    scheduler.inFlightCycle = undefined;
    if (scheduler.rerunRequested && scheduler.registrations.size > 0) {
      scheduler.rerunRequested = false;
      scheduleSchedulerCycle(scheduler, { coalesceIfBusy: false });
    }
  });
}

async function runSchedulerCycle<TScope, TBackoff>(
  scheduler: SharedRetentionScheduler<TScope, TBackoff>,
): Promise<void> {
  const initialRegs = [...scheduler.registrations].filter((r) => !r.stopped);
  if (initialRegs.length === 0) return;

  let anyEnabled = false;
  for (const reg of initialRegs) {
    try {
      if (reg.isEnabled()) {
        anyEnabled = true;
        break;
      }
    } catch {
      // Invalid settings still need the workspace sweep so its preserved-state
      // diagnostic is emitted for that workspace.
      anyEnabled = true;
      break;
    }
  }
  if (!anyEnabled) {
    scheduler.lastScopeLogSignature = undefined;
    return;
  }

  let preloadedScopes: TScope[] | undefined;
  for (const reg of initialRegs) scheduler.discoveringRegs.add(reg);
  let discoverFailed = false;
  const discoverTask = (async () => {
    try {
      const discovered = await scheduler.hooks.discoverScopes(
        scheduler.registry,
      );
      preloadedScopes = discovered.scopes;
      if (discovered.logSignature !== scheduler.lastScopeLogSignature) {
        scheduler.lastScopeLogSignature = discovered.logSignature;
        writeStderrLine(
          `qwen serve: retention scopes=${discovered.logSignature}`,
        );
      }
    } catch (error: unknown) {
      discoverFailed = true;
      writeStderrLine(
        `qwen serve: worktree retention paused reason=${safeLogValue(error instanceof Error ? error.message : String(error))}`,
      );
    } finally {
      scheduler.discoveringRegs.clear();
      scheduler.discoverPromise = undefined;
    }
  })();
  scheduler.discoverPromise = discoverTask;
  await discoverTask;
  if (discoverFailed) return;

  // Sweep only registrations captured in `initialRegs` so workspaces added
  // mid-discovery receive a fresh `discoverScopes` pass via `rerunRequested`.
  for (const reg of initialRegs) {
    if (reg.stopped) continue;
    const now = Date.now();
    const shouldPruneSnapshots =
      now - reg.lastSnapshotPruneAt >= scheduler.hooks.snapshotPruneIntervalMs;
    const sweepPromise = reg
      .runSweep(
        preloadedScopes,
        () => !reg.stopped,
        reg.failureBackoff,
        shouldPruneSnapshots,
      )
      .then((result) => {
        if (result.prunedSnapshots) {
          reg.lastSnapshotPruneAt = Date.now();
        }
        for (const reason of [...result.skipped, ...result.issues]) {
          writeStderrLine(
            `qwen serve: worktree retention preserved state workspace=${safeLogValue(reg.runtime.workspaceCwd)} reason=${safeLogValue(reason)}`,
          );
        }
      })
      .catch((error: unknown) => {
        writeStderrLine(
          `qwen serve: worktree retention paused workspace=${safeLogValue(reg.runtime.workspaceCwd)} reason=${safeLogValue(error instanceof Error ? error.message : String(error))}`,
        );
      })
      .finally(() => {
        reg.activePromise = undefined;
      });
    reg.activePromise = sweepPromise;
    await sweepPromise;
  }
}

export function registerWorkspaceRetention<TScope, TBackoff>(
  registry: WorkspaceRegistry,
  registration: RetentionRegistration<TScope, TBackoff>,
  hooks: SharedSchedulerHooks<TScope>,
): RetentionController {
  let scheduler = schedulersByRegistry.get(registry) as
    | SharedRetentionScheduler<TScope, TBackoff>
    | undefined;
  if (!scheduler) {
    scheduler = {
      registry,
      registrations: new Set(),
      discoveringRegs: new Set(),
      discoverPromise: undefined,
      hooks,
      timer: undefined,
      effectiveIntervalMs: 0,
      inFlightCycle: undefined,
      initialMicrotaskQueued: false,
      rerunRequested: false,
      lastScopeLogSignature: undefined,
    };
    schedulersByRegistry.set(
      registry,
      scheduler as SharedRetentionScheduler<unknown, unknown>,
    );
  }
  scheduler.registrations.add(registration);
  reconcileSchedulerTimer(scheduler);
  // Coalesce synchronous startup registrations on the same tick into a single
  // `discoverScopes` pass while guaranteeing mid-cycle additions re-run fresh.
  if (!scheduler.initialMicrotaskQueued) {
    scheduler.initialMicrotaskQueued = true;
    queueMicrotask(() => {
      scheduler.initialMicrotaskQueued = false;
      scheduleSchedulerCycle(scheduler, { coalesceIfBusy: true });
    });
  }

  return {
    get activeWork() {
      return (
        registration.activePromise !== undefined ||
        (!registration.stopped && scheduler.discoveringRegs.has(registration))
      );
    },
    stop: async () => {
      const pendingDiscovery = scheduler.discoveringRegs.has(registration)
        ? scheduler.discoverPromise
        : undefined;
      registration.stopped = true;
      scheduler.registrations.delete(registration);
      scheduler.discoveringRegs.delete(registration);
      reconcileSchedulerTimer(scheduler);
      await registration.activePromise;
      await pendingDiscovery;
    },
  };
}

/**
 * Test helper exposing the active shared timer count for a registry (`0` or `1`).
 */
export function getActiveRetentionSchedulerCountForTesting(
  registry: WorkspaceRegistry,
): number {
  const scheduler = schedulersByRegistry.get(registry);
  return scheduler && scheduler.timer !== undefined ? 1 : 0;
}
