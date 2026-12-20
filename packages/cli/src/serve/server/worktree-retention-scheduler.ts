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
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { safeLogValue } from './request-helpers.js';
import {
  computeCoordinatedSharedRoots,
  type RetentionScopeDescriptor,
  type SharedRootCoordinationOptions,
} from './worktree-retention-shared-root.js';

export interface RetentionController {
  stop: () => Promise<void>;
  readonly activeWork: boolean;
}

export interface RetentionRegistration<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
> {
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
    coordination?: SharedRootCoordinationOptions,
  ) => Promise<{
    skipped: string[];
    issues: string[];
    prunedSnapshots: boolean;
  }>;
}

export interface SharedSchedulerHooks<TScope extends RetentionScopeDescriptor> {
  discoverScopes: (
    registry: WorkspaceRegistry,
    options?: { fresh?: boolean },
  ) => Promise<{ scopes: TScope[]; logSignature: string }>;
  snapshotPruneIntervalMs: number;
}

export interface RegisterWorkspaceRetentionOptions {
  /**
   * Optional startup backoff before the scheduler's first sweep cycle.
   * Defaults to `0` (immediate initial cycle).
   */
  initialDelayMs?: number;
}

interface SharedRetentionScheduler<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
> {
  readonly registry: WorkspaceRegistry;
  readonly registrations: Set<RetentionRegistration<TScope, TBackoff>>;
  readonly notBeforeByReg: WeakMap<
    RetentionRegistration<TScope, TBackoff>,
    number
  >;
  readonly startupSweptRegs: Set<RetentionRegistration<TScope, TBackoff>>;
  readonly discoveringRegs: Set<RetentionRegistration<TScope, TBackoff>>;
  discoverPromise: Promise<void> | undefined;
  readonly hooks: SharedSchedulerHooks<TScope>;
  timer: ReturnType<typeof setInterval> | undefined;
  initialDelayTimer: ReturnType<typeof setTimeout> | undefined;
  initialDelayTimerAt?: number;
  effectiveIntervalMs: number;
  inFlightCycle: Promise<void> | undefined;
  initialMicrotaskQueued: boolean;
  rerunRequested: boolean;
  freshDiscoveryRequested: boolean;
  lastScopeLogSignature: string | undefined;
}

// WeakMap ensures discarded registries in tests/restarts are garbage-collected
// automatically without leaking scheduler state.
const schedulersByRegistry = new WeakMap<
  WorkspaceRegistry,
  SharedRetentionScheduler<RetentionScopeDescriptor, unknown>
>();

const registriesByCoordinator = new WeakMap<
  SessionArchiveCoordinator,
  Set<WorkspaceRegistry>
>();

function attachCoordinatorRegistry(
  coordinator: SessionArchiveCoordinator,
  registry: WorkspaceRegistry,
): void {
  let set = registriesByCoordinator.get(coordinator);
  if (!set) {
    set = new Set();
    registriesByCoordinator.set(coordinator, set);
  }
  set.add(registry);
}

function detachCoordinatorRegistryIfUnused<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
>(
  scheduler: SharedRetentionScheduler<TScope, TBackoff>,
  coordinator: SessionArchiveCoordinator,
): void {
  for (const reg of scheduler.registrations) {
    if (reg.coordinator === coordinator) return;
  }
  const set = registriesByCoordinator.get(coordinator);
  if (!set) return;
  set.delete(scheduler.registry);
  if (set.size === 0) {
    registriesByCoordinator.delete(coordinator);
  }
}

function clearInitialDelayTimer<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
>(scheduler: SharedRetentionScheduler<TScope, TBackoff>): void {
  scheduler.initialDelayTimerAt = undefined;
  if (scheduler.initialDelayTimer !== undefined) {
    clearTimeout(scheduler.initialDelayTimer);
    scheduler.initialDelayTimer = undefined;
  }
}

function syncInitialDelayTimer<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
>(
  scheduler: SharedRetentionScheduler<TScope, TBackoff>,
  referenceNow = Date.now(),
): void {
  const now = Date.now();
  let earliestFuture: number | undefined;
  for (const reg of scheduler.registrations) {
    const notBefore = scheduler.notBeforeByReg.get(reg) ?? 0;
    if (notBefore > referenceNow) {
      if (earliestFuture === undefined || notBefore < earliestFuture) {
        earliestFuture = notBefore;
      }
    }
  }
  if (earliestFuture === undefined) {
    clearInitialDelayTimer(scheduler);
    return;
  }
  if (
    scheduler.initialDelayTimer === undefined ||
    (scheduler.initialDelayTimerAt !== undefined &&
      earliestFuture < scheduler.initialDelayTimerAt)
  ) {
    clearInitialDelayTimer(scheduler);
    const targetScheduler = scheduler;
    targetScheduler.initialDelayTimerAt = earliestFuture;
    targetScheduler.initialDelayTimer = setTimeout(
      () => {
        targetScheduler.initialDelayTimerAt = undefined;
        targetScheduler.initialDelayTimer = undefined;
        const now = Date.now();
        let elapsedDelayedRegistration = false;
        for (const reg of targetScheduler.registrations) {
          const notBefore = targetScheduler.notBeforeByReg.get(reg);
          if (notBefore !== undefined && notBefore <= now) {
            elapsedDelayedRegistration = true;
            break;
          }
        }
        reconcileSchedulerTimer(targetScheduler, {
          restartInterval: elapsedDelayedRegistration,
        });
        scheduleSchedulerCycle(targetScheduler, {
          coalesceIfBusy: true,
          scheduledAt: now,
        });
        syncInitialDelayTimer(targetScheduler, now);
      },
      Math.max(0, earliestFuture - now),
    );
    targetScheduler.initialDelayTimer.unref();
  }
}

function reconcileSchedulerTimer<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
>(
  scheduler: SharedRetentionScheduler<TScope, TBackoff>,
  options: { restartInterval?: boolean } = {},
): void {
  if (scheduler.registrations.size === 0) {
    clearInitialDelayTimer(scheduler);
    scheduler.startupSweptRegs.clear();
    if (scheduler.timer !== undefined) {
      clearInterval(scheduler.timer);
      scheduler.timer = undefined;
    }
    scheduler.effectiveIntervalMs = 0;
    schedulersByRegistry.delete(scheduler.registry);
    return;
  }
  const now = Date.now();
  let minInterval = Infinity;
  for (const reg of scheduler.registrations) {
    const notBefore = scheduler.notBeforeByReg.get(reg) ?? 0;
    if (notBefore > now) continue;
    if (reg.intervalMs < minInterval) {
      minInterval = reg.intervalMs;
    }
  }
  if (!Number.isFinite(minInterval) || minInterval <= 0) {
    if (scheduler.timer !== undefined) {
      clearInterval(scheduler.timer);
      scheduler.timer = undefined;
      scheduler.effectiveIntervalMs = 0;
    }
    return;
  }
  if (
    scheduler.timer === undefined ||
    minInterval !== scheduler.effectiveIntervalMs ||
    options.restartInterval === true
  ) {
    if (scheduler.timer !== undefined) {
      clearInterval(scheduler.timer);
    }
    scheduler.effectiveIntervalMs = minInterval;
    scheduler.timer = setInterval(() => {
      if (scheduler.inFlightCycle === undefined) {
        scheduler.startupSweptRegs.clear();
      }
      scheduleSchedulerCycle(scheduler, { coalesceIfBusy: false });
    }, minInterval);
    scheduler.timer.unref();
  }
}

function scheduleSchedulerCycle<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
>(
  scheduler: SharedRetentionScheduler<TScope, TBackoff>,
  options: {
    coalesceIfBusy: boolean;
    freshDiscovery?: boolean;
    scheduledAt?: number;
  },
): void {
  if (scheduler.registrations.size === 0) return;
  if (options.freshDiscovery) {
    scheduler.freshDiscoveryRequested = true;
  }
  if (scheduler.inFlightCycle !== undefined) {
    if (options.coalesceIfBusy) {
      scheduler.rerunRequested = true;
    }
    return;
  }
  const freshDiscovery = scheduler.freshDiscoveryRequested;
  scheduler.freshDiscoveryRequested = false;
  scheduler.inFlightCycle = runSchedulerCycle(scheduler, {
    freshDiscovery,
    cycleNow: options.scheduledAt,
  }).finally(() => {
    scheduler.inFlightCycle = undefined;
    if (scheduler.rerunRequested && scheduler.registrations.size > 0) {
      scheduler.rerunRequested = false;
      scheduleSchedulerCycle(scheduler, { coalesceIfBusy: false });
    }
  });
}

function orderTargetsByRepoTop<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
>(
  targets: ReadonlyArray<RetentionRegistration<TScope, TBackoff>>,
  scopes: readonly TScope[] | undefined,
): Array<RetentionRegistration<TScope, TBackoff>> {
  if (!scopes || scopes.length === 0 || targets.length <= 1) {
    return [...targets];
  }
  const repoTopByRuntime = new Map<WorkspaceRuntime, string | undefined>();
  for (const scope of scopes) {
    repoTopByRuntime.set(scope.runtime, scope.repoTop);
  }
  const groups = new Map<
    string,
    Array<RetentionRegistration<TScope, TBackoff>>
  >();
  const groupOrder: string[] = [];
  const ungrouped: Array<RetentionRegistration<TScope, TBackoff>> = [];
  for (const reg of targets) {
    const repoTop = repoTopByRuntime.get(reg.runtime);
    if (repoTop === undefined) {
      ungrouped.push(reg);
      continue;
    }
    let group = groups.get(repoTop);
    if (!group) {
      group = [];
      groups.set(repoTop, group);
      groupOrder.push(repoTop);
    }
    group.push(reg);
  }
  const ordered: Array<RetentionRegistration<TScope, TBackoff>> = [];
  for (const repoTop of groupOrder) {
    const group = groups.get(repoTop)!;
    group.sort((left, right) => {
      if (left.runtime.workspaceCwd !== right.runtime.workspaceCwd) {
        return left.runtime.workspaceCwd < right.runtime.workspaceCwd ? -1 : 1;
      }
      return left.runtime.workspaceId < right.runtime.workspaceId
        ? -1
        : left.runtime.workspaceId > right.runtime.workspaceId
          ? 1
          : 0;
    });
    ordered.push(...group);
  }
  ordered.push(...ungrouped);
  return ordered;
}

async function runSchedulerCycle<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
>(
  scheduler: SharedRetentionScheduler<TScope, TBackoff>,
  options: { freshDiscovery: boolean; cycleNow?: number },
): Promise<void> {
  const cycleNow = options.cycleNow ?? Date.now();
  const initialRegs = [...scheduler.registrations].filter(
    (r) =>
      !r.stopped &&
      (scheduler.notBeforeByReg.get(r) ?? 0) <= cycleNow &&
      !scheduler.startupSweptRegs.has(r),
  );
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
        options.freshDiscovery ? { fresh: true } : undefined,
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

  const isRegisteredActiveRuntime = (runtime: WorkspaceRuntime): boolean => {
    for (const reg of scheduler.registrations) {
      if (!reg.stopped && reg.runtime === runtime) return true;
    }
    return false;
  };
  const coordinatedRoots = computeCoordinatedSharedRoots(
    preloadedScopes ?? [],
    isRegisteredActiveRuntime,
  );
  const coordination: SharedRootCoordinationOptions = {
    coordinatedRoots,
    isCoordinatedHoldersRegistered: (_root, holders) =>
      holders.length > 1 &&
      holders.every((holder) => isRegisteredActiveRuntime(holder.runtime)),
  };

  // Sweep only registrations captured in `initialRegs` that resolved to a
  // retention scope (skipping plain non-Git workspaces) so workspaces added
  // mid-discovery receive a fresh `discoverScopes` pass via `rerunRequested`,
  // and group siblings sharing a repository to run contiguously in serial.
  const scopedRuntimes = new Set(
    (preloadedScopes ?? []).map((scope) => scope.runtime),
  );
  const targets = orderTargetsByRepoTop(
    initialRegs.filter((reg) => scopedRuntimes.has(reg.runtime)),
    preloadedScopes,
  );
  for (const reg of targets) {
    if (reg.stopped) continue;
    if (!scheduler.freshDiscoveryRequested) {
      scheduler.startupSweptRegs.add(reg);
    }
    const now = Date.now();
    const shouldPruneSnapshots =
      now - reg.lastSnapshotPruneAt >= scheduler.hooks.snapshotPruneIntervalMs;
    const sweepPromise = reg
      .runSweep(
        preloadedScopes,
        () => !reg.stopped,
        reg.failureBackoff,
        shouldPruneSnapshots,
        coordination,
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

export function registerWorkspaceRetention<
  TScope extends RetentionScopeDescriptor,
  TBackoff,
>(
  registry: WorkspaceRegistry,
  registration: RetentionRegistration<TScope, TBackoff>,
  hooks: SharedSchedulerHooks<TScope>,
  options: RegisterWorkspaceRetentionOptions = {},
): RetentionController {
  const rawInitialDelayMs = options.initialDelayMs ?? 0;
  const initialDelayMs =
    Number.isFinite(rawInitialDelayMs) && rawInitialDelayMs > 0
      ? Math.min(rawInitialDelayMs, 2_147_483_647)
      : 0;
  let scheduler = schedulersByRegistry.get(registry) as
    | SharedRetentionScheduler<TScope, TBackoff>
    | undefined;
  if (!scheduler) {
    scheduler = {
      registry,
      registrations: new Set(),
      notBeforeByReg: new WeakMap(),
      startupSweptRegs: new Set(),
      discoveringRegs: new Set(),
      discoverPromise: undefined,
      hooks,
      timer: undefined,
      initialDelayTimer: undefined,
      effectiveIntervalMs: 0,
      inFlightCycle: undefined,
      initialMicrotaskQueued: false,
      rerunRequested: false,
      freshDiscoveryRequested: false,
      lastScopeLogSignature: undefined,
    };
    schedulersByRegistry.set(
      registry,
      scheduler as unknown as SharedRetentionScheduler<
        RetentionScopeDescriptor,
        unknown
      >,
    );
  }
  scheduler.registrations.add(registration);
  if (initialDelayMs > 0) {
    scheduler.notBeforeByReg.set(registration, Date.now() + initialDelayMs);
  }
  attachCoordinatorRegistry(registration.coordinator, registry);

  if (initialDelayMs > 0) {
    syncInitialDelayTimer(scheduler);
  } else {
    reconcileSchedulerTimer(scheduler);
    // Coalesce synchronous startup registrations on the same tick into a single
    // `discoverScopes` pass while guaranteeing mid-cycle additions re-run fresh.
    if (!scheduler.initialMicrotaskQueued) {
      scheduler.initialMicrotaskQueued = true;
      const targetScheduler = scheduler;
      queueMicrotask(() => {
        targetScheduler.initialMicrotaskQueued = false;
        scheduleSchedulerCycle(targetScheduler, { coalesceIfBusy: true });
      });
    }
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
      scheduler.notBeforeByReg.delete(registration);
      scheduler.startupSweptRegs.delete(registration);
      scheduler.discoveringRegs.delete(registration);
      detachCoordinatorRegistryIfUnused(scheduler, registration.coordinator);
      reconcileSchedulerTimer(scheduler);
      syncInitialDelayTimer(scheduler);
      await registration.activePromise;
      await pendingDiscovery;
    },
  };
}

/**
 * Asynchronously triggers a cycle on the shared retention scheduler bound to
 * `registry`. Coalesces into an immediate follow-up cycle if one is already
 * in flight; returns `false` when no scheduler is active for `registry`.
 */
export function triggerWorktreeRetentionSweep(
  registry: WorkspaceRegistry,
): boolean {
  const scheduler = schedulersByRegistry.get(registry);
  if (!scheduler || scheduler.registrations.size === 0) {
    return false;
  }
  for (const reg of scheduler.registrations) {
    scheduler.notBeforeByReg.delete(reg);
  }
  scheduler.startupSweptRegs.clear();
  if (scheduler.initialDelayTimer !== undefined) {
    clearInitialDelayTimer(scheduler);
  }
  reconcileSchedulerTimer(scheduler);
  scheduleSchedulerCycle(scheduler, {
    coalesceIfBusy: true,
    freshDiscovery: true,
  });
  return true;
}

/**
 * Triggers the shared retention scheduler(s) associated with `coordinator`,
 * letting archive flows nudge retention without requiring callers to thread
 * `WorkspaceRegistry` through every route.
 */
export function triggerWorktreeRetentionSweepForCoordinator(
  coordinator: SessionArchiveCoordinator,
): boolean {
  const registries = registriesByCoordinator.get(coordinator);
  if (!registries || registries.size === 0) {
    return false;
  }
  let triggered = false;
  for (const registry of [...registries]) {
    if (triggerWorktreeRetentionSweep(registry)) {
      triggered = true;
    }
  }
  return triggered;
}

/**
 * Test helper exposing the active shared timer count for a registry (`0` or `1`).
 */
export function getActiveRetentionSchedulerCountForTesting(
  registry: WorkspaceRegistry,
): number {
  const scheduler = schedulersByRegistry.get(registry);
  return scheduler &&
    (scheduler.timer !== undefined || scheduler.initialDelayTimer !== undefined)
    ? 1
    : 0;
}
