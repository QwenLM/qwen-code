/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionLimitExceededError } from '../bridgeErrors.js';
import {
  createBridgeSessionReaperController,
  type SharedSessionReaper,
} from './shared-session-reaper.js';
import type {
  BridgeFreshSessionAdmissionContext,
  BridgeFreshSessionReservation,
} from '../bridgeOptions.js';

export const DEFAULT_IDLE_EVICTION_MIN_IDLE_MS = 60_000;
const DEFAULT_SESSION_REAP_INTERVAL_MS = 60_000;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS = 0;

function resolvePositiveFiniteMs(
  raw: number | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  // Clamp to 2^31-1: Node.js treats setInterval delays larger than
  // this as 1ms, which would cause a tight CPU-burning loop.
  return raw > 0 && Number.isFinite(raw) ? Math.min(raw, 2_147_483_647) : 0;
}

export function resolveIdleSessionTimingOptions(opts: {
  readonly sessionReapIntervalMs?: number;
  readonly sessionIdleTimeoutMs?: number;
  readonly sessionPromptSettledCloseGraceMs?: number;
}): {
  readonly sessionReapIntervalMs: number;
  readonly sessionIdleTimeoutMs: number;
  readonly sessionPromptSettledCloseGraceMs: number;
} {
  return {
    sessionReapIntervalMs: resolvePositiveFiniteMs(
      opts.sessionReapIntervalMs,
      DEFAULT_SESSION_REAP_INTERVAL_MS,
    ),
    sessionIdleTimeoutMs: resolvePositiveFiniteMs(
      opts.sessionIdleTimeoutMs,
      DEFAULT_SESSION_IDLE_TIMEOUT_MS,
    ),
    sessionPromptSettledCloseGraceMs: resolvePositiveFiniteMs(
      opts.sessionPromptSettledCloseGraceMs,
      DEFAULT_SESSION_PROMPT_SETTLED_CLOSE_GRACE_MS,
    ),
  };
}

export interface IdleEvictionLocalState {
  readonly sessionId: string;
  readonly promptActive: boolean;
  readonly branchSourceCapacityHoldCount?: number;
  readonly deferredRestoreAskUserQuestionPrompts?: {
    readonly size: number;
  };
  readonly goalTurnActive?: boolean;
  readonly hasRunningBackgroundTasks?: boolean;
  readonly pendingPermissionIds: { readonly size: number };
  readonly pendingInteractions: { readonly size: number };
  readonly midTurnMessageQueue: { readonly length: number };
  readonly attachments: { hasInFlightWork(): boolean };
}

/**
 * Whether the session has prompt work in flight, counting a parked deferred
 * restore prompt (`deferredRestoreAskUserQuestionPrompts`) as active. The
 * parked prompt owns no promptActive/goalTurnActive flag and no
 * pendingInteractions entry, so without this term a session with a deferred
 * restore question reads quiescent to `getSessionSummary` consumers
 * (quiescence preconditions, the Channel busy probe), to the coalesced-restore
 * waiter response, and to the daemon status snapshot's per-session table.
 *
 * Deliberately NOT used for the restore RESPONSE's `hasActivePrompt`
 * (computed as `restorePromptAdmitted || promptActive || goalTurnActive`):
 * the restore route reads that value to decide between relocating the
 * restored session and re-firing the deferred prompt, and counting the
 * parked prompt there would push a working deferred restore into the
 * fail-closed active-session branch.
 */
export function hasInFlightPromptActivity(
  entry: Pick<
    IdleEvictionLocalState,
    'promptActive' | 'goalTurnActive' | 'deferredRestoreAskUserQuestionPrompts'
  > & { readonly backgroundTurn?: unknown },
): boolean {
  return (
    entry.promptActive ||
    entry.goalTurnActive === true ||
    !!entry.backgroundTurn ||
    (entry.deferredRestoreAskUserQuestionPrompts?.size ?? 0) > 0
  );
}

/**
 * `ignoreParkedDeferredRestore` is for the idle-TTL reaper only. A parked
 * deferred-restore question is cleared exclusively by an explicit
 * fire/discard call and claims no detached retention without a detach, so
 * counting it here would make a crashed client's session immortal and pin
 * its `maxSessions` slot for the process lifetime. Capacity/LRU eviction
 * keeps the term: it must not destroy a session a restore is still working on.
 *
 * `ignoreRunningBackgroundTasks` is only enabled for orphaned unattached
 * sub-sessions on active-work channels, where `entryIsAutoCloseCandidate` and
 * `confirmChildUnheld(..., allowShellOnlyHolds: true)` still block any non-shell
 * hold while letting shell-only children honor the idle-TTL backstop.
 */
export function hasLocalIdleEvictionBlocker(
  entry: IdleEvictionLocalState,
  retiringSessions: ReadonlyMap<string, unknown>,
  opts?: {
    readonly ignoreParkedDeferredRestore?: boolean;
    readonly ignoreRunningBackgroundTasks?: boolean;
  },
): boolean {
  return (
    (entry.branchSourceCapacityHoldCount ?? 0) > 0 ||
    (opts?.ignoreParkedDeferredRestore !== true &&
      (entry.deferredRestoreAskUserQuestionPrompts?.size ?? 0) > 0) ||
    entry.promptActive ||
    entry.goalTurnActive === true ||
    (opts?.ignoreRunningBackgroundTasks !== true &&
      entry.hasRunningBackgroundTasks === true) ||
    entry.pendingPermissionIds.size > 0 ||
    entry.pendingInteractions.size > 0 ||
    entry.midTurnMessageQueue.length > 0 ||
    entry.attachments.hasInFlightWork() ||
    retiringSessions.has(entry.sessionId)
  );
}

export function parseMaxSessions(
  value: number | undefined,
  defaultMaxSessions: number,
): number {
  if (value === undefined) return defaultMaxSessions;
  if (Number.isNaN(value)) {
    throw new TypeError(
      `Invalid maxSessions: NaN. Must be a number >= 0 ` +
        `(0 / Infinity = unlimited).`,
    );
  }
  if (value < 0) {
    throw new TypeError(
      `Invalid maxSessions: ${value}. Must be >= 0 (0 / Infinity = unlimited).`,
    );
  }
  if (value === 0 || value === Infinity) return Infinity;
  if (!Number.isInteger(value)) {
    throw new TypeError(
      `Invalid maxSessions: ${value}. Must be an integer >= 0 ` +
        `(0 / Infinity = unlimited).`,
    );
  }
  return value;
}

export interface IdleSessionReaperDeps<
  T extends IdleEvictionCandidateSnapshot,
> {
  readonly sessionReapIntervalMs: number;
  readonly sessionIdleTimeoutMs: number;
  readonly isStopped: () => boolean;
  readonly getEntries: () => Iterable<[string, T]>;
  readonly isAutoCloseCandidate: (entry: T) => boolean;
  readonly onReap: (entry: T) => void;
  readonly writeLog: (line: string) => void;
  readonly sharedSessionReaper?: SharedSessionReaper;
}

export function createIdleSessionReaper<
  T extends IdleEvictionCandidateSnapshot,
>(deps: IdleSessionReaperDeps<T>): { start(): void; stop(): void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  const reapIdleSessions = (): void => {
    if (deps.isStopped()) return;
    const now = Date.now();
    for (const [id, entry] of deps.getEntries()) {
      if (deps.sessionIdleTimeoutMs <= 0) break;
      if (!deps.isAutoCloseCandidate(entry)) continue;
      const lastActive = getIdleEvictionLastActiveAt(entry);
      if (lastActive === undefined) continue;
      const idle = now - lastActive;
      if (idle < deps.sessionIdleTimeoutMs) continue;
      deps.writeLog(
        `qwen serve: reaping idle session ${JSON.stringify(id)} ` +
          `(idle for ${Math.round(idle / 1000)}s, ` +
          `threshold ${Math.round(deps.sessionIdleTimeoutMs / 1000)}s)`,
      );
      deps.onReap(entry);
    }
  };

  if (deps.sharedSessionReaper) {
    const controller = createBridgeSessionReaperController({
      intervalMs: deps.sessionReapIntervalMs,
      idleTimeoutMs: deps.sessionIdleTimeoutMs,
      sharedReaper: deps.sharedSessionReaper,
      hasSessions: () =>
        deps.getEntries()[Symbol.iterator]().next().done === false,
      reap: reapIdleSessions,
    });
    return { start: controller.sync, stop: controller.stop };
  }

  return {
    start() {
      if (stopped || timer !== undefined || deps.sessionReapIntervalMs <= 0) {
        return;
      }
      deps.writeLog(
        `qwen serve: session reaper started ` +
          `(interval ${deps.sessionReapIntervalMs}ms, ` +
          `idle threshold ${deps.sessionIdleTimeoutMs}ms)`,
      );
      timer = setInterval(reapIdleSessions, deps.sessionReapIntervalMs);
      timer.unref();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}

export function resolveEffectiveIdleEvictionMinIdleMs(
  sessionIdleTimeoutMs: number,
): number {
  if (
    Number.isFinite(sessionIdleTimeoutMs) &&
    sessionIdleTimeoutMs > 0 &&
    sessionIdleTimeoutMs < DEFAULT_IDLE_EVICTION_MIN_IDLE_MS
  ) {
    return sessionIdleTimeoutMs;
  }
  return DEFAULT_IDLE_EVICTION_MIN_IDLE_MS;
}

export interface IdleEvictionCandidateSnapshot {
  readonly sessionId: string;
  readonly createdAt: string;
  readonly sessionLastSeenAt?: number;
  readonly lastSubscriberLeftAt?: number;
  readonly lastTurnEndedAtMs?: number;
  readonly lastClientAttachedAt?: number;
}

export function getIdleEvictionLastActiveAt(
  candidate: IdleEvictionCandidateSnapshot,
): number | undefined {
  const createdMs = Date.parse(candidate.createdAt);
  if (!Number.isFinite(createdMs)) return undefined;
  let lastActive =
    candidate.sessionLastSeenAt !== undefined &&
    Number.isFinite(candidate.sessionLastSeenAt)
      ? Math.max(createdMs, candidate.sessionLastSeenAt)
      : createdMs;
  if (
    candidate.lastSubscriberLeftAt !== undefined &&
    Number.isFinite(candidate.lastSubscriberLeftAt) &&
    candidate.lastSubscriberLeftAt > lastActive
  ) {
    lastActive = candidate.lastSubscriberLeftAt;
  }
  if (
    candidate.lastTurnEndedAtMs !== undefined &&
    Number.isFinite(candidate.lastTurnEndedAtMs) &&
    candidate.lastTurnEndedAtMs > lastActive
  ) {
    lastActive = candidate.lastTurnEndedAtMs;
  }
  if (
    candidate.lastClientAttachedAt !== undefined &&
    Number.isFinite(candidate.lastClientAttachedAt) &&
    candidate.lastClientAttachedAt > lastActive
  ) {
    lastActive = candidate.lastClientAttachedAt;
  }
  return lastActive;
}

export function selectOldestIdleEvictionCandidate<
  T extends IdleEvictionCandidateSnapshot,
>(
  candidates: Iterable<T>,
  options: {
    readonly now: number;
    readonly minIdleMs: number;
    readonly isEligible: (candidate: T) => boolean;
    readonly excludeSessionId?: string;
    readonly attemptedIds?: ReadonlySet<string>;
  },
): T | undefined {
  let best: T | undefined;
  let bestLastActive = Infinity;
  let bestCreatedMs = Infinity;

  for (const candidate of candidates) {
    if (
      candidate.sessionId === options.excludeSessionId ||
      options.attemptedIds?.has(candidate.sessionId)
    ) {
      continue;
    }
    if (!options.isEligible(candidate)) {
      continue;
    }
    const lastActive = getIdleEvictionLastActiveAt(candidate);
    if (lastActive === undefined) continue;
    if (options.now - lastActive < options.minIdleMs) continue;

    const createdMs = Date.parse(candidate.createdAt);
    if (
      !best ||
      lastActive < bestLastActive ||
      (lastActive === bestLastActive &&
        (createdMs < bestCreatedMs ||
          (createdMs === bestCreatedMs &&
            candidate.sessionId < best.sessionId)))
    ) {
      best = candidate;
      bestLastActive = lastActive;
      bestCreatedMs = createdMs;
    }
  }

  return best;
}

export interface CapacityEvictionDeps<T extends IdleEvictionCandidateSnapshot> {
  readonly maxSessions: number;
  readonly getUsedSlots: () => number;
  readonly getCandidates: () => Iterable<T>;
  readonly isEligible: (candidate: T) => boolean;
  /** Attempts to close `candidate`; returns true iff `candidate` was actually closed. */
  readonly evictCandidate: (candidate: T) => Promise<boolean>;
  /** Reclaims detached-retained sessions before generic LRU eviction. */
  readonly reclaimDetachedForCapacity?: (
    excludeSessionId?: string,
    shouldStop?: () => boolean,
    beforeFirstClose?: () => void,
  ) => Promise<boolean>;
  readonly minIdleMs: number;
}

export interface AcquireCapacityOptions {
  readonly excludeSessionId?: string;
  readonly beforeCheck?: () => void;
  readonly beforeEvict?: () => void;
  readonly shouldBypass?: () => boolean;
  readonly holdMutexUntilRelease: boolean;
}

export interface AcquiredCapacitySlot {
  readonly bypassed: boolean;
  readonly release: () => void;
}

export interface CapacityEvictionController {
  readonly reservedSlots: number;
  tryReserveSlotSync(): (() => void) | null;
  acquireSlotWithEviction(
    opts: AcquireCapacityOptions,
  ): Promise<AcquiredCapacitySlot>;
}

export function countActiveSessionSlots(counts: {
  readonly byId: ReadonlyMap<string, unknown>;
  readonly inFlightSpawns: ReadonlyMap<string, unknown>;
  readonly registeredInFlightSpawns: ReadonlySet<string>;
  readonly inFlightRestores: ReadonlyMap<string, unknown>;
  readonly abandonedNewSessionSettlements: ReadonlySet<unknown>;
}): number {
  let unregisteredRestores = 0;
  for (const id of counts.inFlightRestores.keys()) {
    if (!counts.byId.has(id)) unregisteredRestores++;
  }
  let unregisteredSpawns = 0;
  for (const tracker of counts.inFlightSpawns.keys()) {
    if (!counts.registeredInFlightSpawns.has(tracker)) unregisteredSpawns++;
  }
  return (
    counts.byId.size +
    unregisteredSpawns +
    unregisteredRestores +
    counts.abandonedNewSessionSettlements.size
  );
}

export function createLazyAdmissionReservation<T>(
  reserve: () => T | undefined,
  release: (reservation: T | undefined) => void,
  skip = false,
): { ensure: () => void; releaseOnce: () => void } {
  let reservation: T | undefined;
  let acquired = skip;
  let released = false;
  return {
    ensure: () => {
      if (acquired) return;
      reservation = reserve();
      acquired = true;
    },
    releaseOnce: () => {
      if (released) return;
      released = true;
      release(reservation);
    },
  };
}

export function createFreshSessionAdmissionReserver(deps: {
  readonly assertOpen: () => void;
  readonly reserve: (
    context: BridgeFreshSessionAdmissionContext,
  ) => BridgeFreshSessionReservation | undefined;
  readonly onReleaseError: (message: string) => void;
}): (
  context: BridgeFreshSessionAdmissionContext,
  skip?: boolean,
) => { ensure: () => void; releaseOnce: () => void } {
  const release = (
    reservation: BridgeFreshSessionReservation | undefined,
  ): void => {
    if (!reservation) return;
    try {
      reservation.release();
    } catch (err) {
      deps.onReleaseError(
        `qwen serve: fresh session admission release failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };
  return (context, skip = false) =>
    createLazyAdmissionReservation(
      () => {
        deps.assertOpen();
        return deps.reserve(context);
      },
      release,
      skip,
    );
}

export function createCapacityEvictionController<
  T extends IdleEvictionCandidateSnapshot,
>(deps: CapacityEvictionDeps<T>): CapacityEvictionController {
  let pendingReservations = 0;
  let queueDepth = 0;
  let mutexTail: Promise<void> = Promise.resolve();

  const makeSlotRelease = (onRelease?: () => void): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      pendingReservations = Math.max(0, pendingReservations - 1);
      onRelease?.();
    };
  };

  const tryReserveSlotSync = (): (() => void) | null => {
    if (queueDepth > 0) return null;
    if (deps.getUsedSlots() >= deps.maxSessions) return null;
    pendingReservations++;
    return makeSlotRelease();
  };

  const acquireSlotWithEviction = async (
    opts: AcquireCapacityOptions,
  ): Promise<AcquiredCapacitySlot> => {
    queueDepth++;
    const previous = mutexTail;
    let unlockMutex!: () => void;
    let mutexUnlocked = false;
    const unlockOnce = () => {
      if (mutexUnlocked) return;
      mutexUnlocked = true;
      queueDepth = Math.max(0, queueDepth - 1);
      unlockMutex();
    };
    mutexTail = new Promise<void>((resolve) => {
      unlockMutex = resolve;
    });

    await previous;

    let handedOff = false;
    try {
      opts.beforeCheck?.();
      if (opts.shouldBypass?.()) {
        return { bypassed: true, release: () => {} };
      }
      if (deps.reclaimDetachedForCapacity) {
        await deps.reclaimDetachedForCapacity(
          opts.excludeSessionId,
          () => deps.getUsedSlots() < deps.maxSessions,
          // Admission precedes the first destructive close, so an overload,
          // drain, or total-limit rejection leaves detached-retained sessions
          // alive. Hooking the close (not the reclaim call) keeps admission
          // unreserved when there is nothing to close. Idempotent per caller.
          opts.beforeEvict,
        );
        opts.beforeCheck?.();
        if (opts.shouldBypass?.()) {
          return { bypassed: true, release: () => {} };
        }
      }

      const attemptedIds = new Set<string>();
      while (deps.getUsedSlots() >= deps.maxSessions) {
        if (deps.getUsedSlots() - 1 >= deps.maxSessions) {
          throw new SessionLimitExceededError(deps.maxSessions);
        }
        const candidate = selectOldestIdleEvictionCandidate(
          deps.getCandidates(),
          {
            now: Date.now(),
            minIdleMs: deps.minIdleMs,
            isEligible: deps.isEligible,
            excludeSessionId: opts.excludeSessionId,
            attemptedIds,
          },
        );
        if (!candidate) {
          throw new SessionLimitExceededError(deps.maxSessions);
        }
        opts.beforeEvict?.();
        attemptedIds.add(candidate.sessionId);
        const closed = await deps.evictCandidate(candidate);

        opts.beforeCheck?.();
        if (opts.shouldBypass?.()) {
          return { bypassed: true, release: () => {} };
        }
        // Evict at most one live session per admission; only continue to a
        // subsequent candidate when the chosen session refused to close.
        if (closed && deps.getUsedSlots() >= deps.maxSessions) {
          throw new SessionLimitExceededError(deps.maxSessions);
        }
      }

      pendingReservations++;
      if (opts.holdMutexUntilRelease) {
        handedOff = true;
        return {
          bypassed: false,
          release: makeSlotRelease(unlockOnce),
        };
      }
      return {
        bypassed: false,
        release: makeSlotRelease(),
      };
    } finally {
      if (!handedOff) {
        unlockOnce();
      }
    }
  };

  return {
    get reservedSlots(): number {
      return pendingReservations;
    },
    tryReserveSlotSync,
    acquireSlotWithEviction,
  };
}

/**
 * Compose the idle-TTL reaper and the capacity-eviction controller from one
 * set of session primitives. Both share the same candidacy, local-blocker and
 * conditional-close gates, so the wiring lives here rather than twice in the
 * control plane.
 */
export function createSessionIdleControls<
  T extends IdleEvictionCandidateSnapshot,
>(deps: {
  readonly maxSessions: number;
  readonly sessionReapIntervalMs: number;
  readonly sessionIdleTimeoutMs: number;
  readonly isStopped: () => boolean;
  readonly getEntries: () => Map<string, T>;
  readonly getUsedSlots: () => number;
  readonly isAutoCloseCandidate: (
    entry: T,
    channelSubscribers: 'all' | 'worker-only',
  ) => boolean;
  readonly hasLocalBlocker: (
    entry: T,
    ignoreParkedDeferredRestore?: boolean,
  ) => boolean;
  readonly closeForReason: (
    entry: T,
    reason: string,
    options?: { recheckCapacitySubscribers?: boolean },
  ) => Promise<void>;
  readonly reclaimDetachedForCapacity: (
    excludeSessionId?: string,
    shouldStop?: () => boolean,
    additionalCanClose?: (entry: T) => boolean,
    beforeFirstClose?: () => void,
  ) => Promise<boolean>;
  readonly writeLog: (line: string) => void;
  readonly sharedSessionReaper?: SharedSessionReaper;
}): {
  sessionReaper: { start(): void; stop(): void };
  capacityEviction: CapacityEvictionController;
} {
  const sessionReaper = createIdleSessionReaper<T>({
    sessionReapIntervalMs: deps.sessionReapIntervalMs,
    sessionIdleTimeoutMs: deps.sessionIdleTimeoutMs,
    isStopped: deps.isStopped,
    getEntries: deps.getEntries,
    isAutoCloseCandidate: (entry) =>
      deps.isAutoCloseCandidate(entry, 'all') &&
      !deps.hasLocalBlocker(entry, true),
    onReap: (entry) => void deps.closeForReason(entry, 'idle_timeout'),
    writeLog: deps.writeLog,
    sharedSessionReaper: deps.sharedSessionReaper,
  });
  const capacityEviction: CapacityEvictionController =
    createCapacityEvictionController<T>({
      maxSessions: deps.maxSessions,
      getUsedSlots: () => deps.getUsedSlots() + capacityEviction.reservedSlots,
      reclaimDetachedForCapacity: (
        excludeSessionId,
        shouldStop,
        beforeFirstClose,
      ) =>
        deps.reclaimDetachedForCapacity(
          excludeSessionId,
          shouldStop,
          (entry) => !deps.hasLocalBlocker(entry),
          beforeFirstClose,
        ),
      getCandidates: () => deps.getEntries().values(),
      isEligible: (entry) =>
        deps.isAutoCloseCandidate(entry, 'worker-only') &&
        !deps.hasLocalBlocker(entry),
      evictCandidate: async (entry) => {
        await deps.closeForReason(entry, 'max_sessions_eviction', {
          recheckCapacitySubscribers: true,
        });
        return deps.getEntries().get(entry.sessionId) !== entry;
      },
      minIdleMs: resolveEffectiveIdleEvictionMinIdleMs(
        deps.sessionIdleTimeoutMs,
      ),
    });
  return { sessionReaper, capacityEviction };
}
