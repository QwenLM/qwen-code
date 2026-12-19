/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SESSION_PROMPT_RECONCILIATION_META_KEY,
  isSessionPromptReconciliationResult,
  matchesSessionPromptReconciliationTarget,
  type SessionPromptReconciliationResult,
  type SessionPromptReconciliationTarget,
} from '@qwen-code/qwen-code-core/services/session-prompt-reconciliation.js';

export const MAX_DETACHED_RETAINED_SESSIONS = 4;
export const MIN_ADAPTIVE_DETACHED_RETAINED_SESSIONS =
  MAX_DETACHED_RETAINED_SESSIONS;
export const MAX_ADAPTIVE_DETACHED_RETAINED_SESSIONS = 16;

/**
 * Derives an adaptive detached-retention ceiling from the configured
 * `maxSessions` budget: `clamp(Math.floor(maxSessions / 4), 4, 16)`.
 * Non-finite (`Infinity`) or `0` (unlimited sentinel) resolves to the upper
 * adaptive ceiling (`16`).
 */
export function deriveAdaptiveMaxDetachedRetainedSessions(
  maxSessions: number,
): number {
  if (maxSessions === Number.POSITIVE_INFINITY || maxSessions === 0) {
    return MAX_ADAPTIVE_DETACHED_RETAINED_SESSIONS;
  }
  if (!Number.isFinite(maxSessions)) {
    return MIN_ADAPTIVE_DETACHED_RETAINED_SESSIONS;
  }
  const quarter = Math.floor(maxSessions / 4);
  return Math.min(
    MAX_ADAPTIVE_DETACHED_RETAINED_SESSIONS,
    Math.max(MIN_ADAPTIVE_DETACHED_RETAINED_SESSIONS, quarter),
  );
}

/**
 * Resolves the effective detached-retention session cap.
 *
 * - An explicit non-negative integer (including `0` to disable detached
 *   retention) or `Infinity` is validated and returned verbatim; any other
 *   explicit value throws `TypeError` (fail-closed).
 * - When omitted (`undefined`), callers that passed an explicit `maxSessions`
 *   budget or opt into `adaptiveWhenUnset` (such as `qwen serve`) derive
 *   `clamp(Math.floor(maxSessions / 4), 4, 16)`. Bare bridge embedders that
 *   omit both retain the legacy default of `4`.
 */
export function resolveMaxDetachedRetainedSessions(
  explicit: number | undefined,
  options?: {
    maxSessions?: number;
    configuredMaxSessions?: number;
    adaptiveWhenUnset?: boolean;
  },
): number {
  if (explicit !== undefined) {
    if (explicit === Number.POSITIVE_INFINITY) {
      return Number.POSITIVE_INFINITY;
    }
    if (!Number.isInteger(explicit) || explicit < 0) {
      throw new TypeError(
        `Invalid maxDetachedRetainedSessions: ${explicit}. Must be a non-negative integer or Infinity.`,
      );
    }
    return explicit;
  }
  if (
    options?.adaptiveWhenUnset === true ||
    options?.configuredMaxSessions !== undefined
  ) {
    const basis = options.maxSessions ?? options.configuredMaxSessions ?? 0;
    return deriveAdaptiveMaxDetachedRetainedSessions(basis);
  }
  return MAX_DETACHED_RETAINED_SESSIONS;
}

export interface PromptSettledCloseEntry {
  readonly sessionId: string;
  promptSettledAt: number | null;
  promptSettledCloseTimer: ReturnType<typeof setTimeout> | undefined;
  detachedRetention?: true;
}

export interface PromptSettledCloseController<
  TEntry extends PromptSettledCloseEntry,
> {
  isWithinGrace(entry: TEntry, ignoreCloseGrace?: boolean): boolean;
  schedule(entry: TEntry): void;
  clear(entry: TEntry): void;
  cancelTimer(entry: TEntry): void;
  rearm(entry: TEntry): void;
  clearDetachedOnAttach(entry: TEntry): void;
  claimDetachedRetention(input: {
    entry: TEntry;
    entries: Iterable<TEntry>;
    sessionCount: number;
    maxSessions: number;
    lastDetached: boolean;
    isAutoCloseCandidate: (entry: TEntry) => boolean;
  }): boolean;
  finishIdleDetach(
    entry: TEntry,
    reason: string,
    lastDetached: boolean,
  ): Promise<void>;
  reclaimForPressure(): Promise<boolean>;
  reclaimForCapacity(
    excludeSessionId?: string,
    shouldStop?: () => boolean,
    additionalCanClose?: (entry: TEntry) => boolean,
    beforeFirstClose?: () => void,
  ): Promise<boolean>;
}

export function createPromptSettledCloseController<
  TEntry extends PromptSettledCloseEntry & {
    clientIds: { readonly size: number };
  },
>(deps: {
  graceMs: number;
  maxSessions: number;
  maxDetachedRetainedSessions?: number;
  getEntries: () => Iterable<TEntry>;
  getActiveSlots: () => number;
  isResetPending: (sessionId: string) => boolean;
  isShuttingDown: () => boolean;
  isClosingOrAuthorizingClose: (entry: TEntry) => boolean;
  isOwnerCondemned: (entry: TEntry) => boolean;
  isAutoCloseCandidate: (entry: TEntry) => boolean;
  maybeCloseIdle: (
    entry: TEntry,
    reason: string,
    opts?: { ignoreCloseGrace?: boolean },
  ) => Promise<void>;
  closeForTrigger: (
    entry: TEntry,
    trigger: 'memory_pressure' | 'session_limit',
  ) => Promise<void>;
  onExpire: (entry: TEntry) => void;
}): PromptSettledCloseController<TEntry> {
  const {
    graceMs,
    maxSessions,
    getEntries,
    getActiveSlots,
    isResetPending,
    isShuttingDown,
    isClosingOrAuthorizingClose,
    isOwnerCondemned,
    isAutoCloseCandidate,
    maybeCloseIdle,
    closeForTrigger,
    onExpire,
  } = deps;
  const maxDetachedRetainedSessions = resolveMaxDetachedRetainedSessions(
    deps.maxDetachedRetainedSessions,
  );

  const cancelTimer = (entry: TEntry): void => {
    if (entry.promptSettledCloseTimer !== undefined) {
      clearTimeout(entry.promptSettledCloseTimer);
      entry.promptSettledCloseTimer = undefined;
    }
  };

  const clear = (entry: TEntry): void => {
    cancelTimer(entry);
    entry.promptSettledAt = null;
    entry.detachedRetention = undefined;
  };

  const schedule = (entry: TEntry): void => {
    cancelTimer(entry);
    entry.promptSettledAt = Date.now();
    if (graceMs <= 0) {
      entry.promptSettledAt = null;
      entry.detachedRetention = undefined;
      onExpire(entry);
      return;
    }
    entry.promptSettledCloseTimer = setTimeout(() => {
      entry.promptSettledCloseTimer = undefined;
      entry.promptSettledAt = null;
      entry.detachedRetention = undefined;
      onExpire(entry);
    }, graceMs);
    entry.promptSettledCloseTimer.unref?.();
  };

  const rearm = (entry: TEntry): void => {
    if (isResetPending(entry.sessionId)) return;
    if (isShuttingDown() || isClosingOrAuthorizingClose(entry)) return;
    if (entry.promptSettledAt === null) return;
    if (entry.promptSettledCloseTimer !== undefined) return;
    const elapsed = Date.now() - entry.promptSettledAt;
    const remaining = graceMs - elapsed;
    if (remaining <= 0) {
      entry.promptSettledAt = null;
      entry.detachedRetention = undefined;
      onExpire(entry);
      return;
    }
    entry.promptSettledCloseTimer = setTimeout(() => {
      entry.promptSettledCloseTimer = undefined;
      entry.promptSettledAt = null;
      entry.detachedRetention = undefined;
      onExpire(entry);
    }, remaining);
    entry.promptSettledCloseTimer.unref?.();
  };

  const isWithinGrace = (entry: TEntry, ignoreCloseGrace?: boolean): boolean =>
    ignoreCloseGrace !== true &&
    !isResetPending(entry.sessionId) &&
    entry.promptSettledAt !== null &&
    graceMs > 0 &&
    Date.now() - entry.promptSettledAt < graceMs;

  const clearDetachedOnAttach = (entry: TEntry): void => {
    if (entry.detachedRetention) {
      clear(entry);
      entry.detachedRetention = undefined;
    }
  };

  const claimDetachedRetention = (input: {
    entry: TEntry;
    entries: Iterable<TEntry>;
    sessionCount: number;
    maxSessions: number;
    lastDetached: boolean;
    isAutoCloseCandidate: (entry: TEntry) => boolean;
  }): boolean => {
    const {
      entry,
      entries,
      sessionCount,
      maxSessions,
      lastDetached,
      isAutoCloseCandidate,
    } = input;
    if (
      !lastDetached ||
      graceMs <= 0 ||
      isResetPending(entry.sessionId) ||
      !isAutoCloseCandidate(entry)
    ) {
      return false;
    }
    let retainedCount = 0;
    for (const candidate of entries) {
      if (candidate !== entry && candidate.detachedRetention === true) {
        retainedCount++;
      }
    }
    const retainDetached =
      maxDetachedRetainedSessions > 0 &&
      sessionCount < maxSessions &&
      (entry.detachedRetention === true ||
        retainedCount < maxDetachedRetainedSessions);
    if (retainDetached && entry.detachedRetention !== true) {
      cancelTimer(entry);
      entry.promptSettledAt = Date.now();
      entry.detachedRetention = true;
    }
    return retainDetached;
  };

  const finishIdleDetach = async (
    entry: TEntry,
    reason: string,
    lastDetached: boolean,
  ): Promise<void> => {
    const ownerCondemned = isOwnerCondemned(entry);
    const retainDetached = claimDetachedRetention({
      entry,
      entries: getEntries(),
      sessionCount: getActiveSlots(),
      maxSessions,
      lastDetached,
      isAutoCloseCandidate: (candidate) =>
        !ownerCondemned && isAutoCloseCandidate(candidate),
    });
    await maybeCloseIdle(
      entry,
      reason,
      lastDetached && !retainDetached ? { ignoreCloseGrace: true } : undefined,
    );
    if (!lastDetached || retainDetached) {
      rearm(entry);
    }
  };

  const reclaimForPressure = (): Promise<boolean> =>
    reclaimDetachedRetainedSessions({
      entries: getEntries(),
      canClose: isAutoCloseCandidate,
      closeEntry: (entry) => closeForTrigger(entry, 'memory_pressure'),
    });

  const reclaimForCapacity = (
    excludeSessionId?: string,
    shouldStop?: () => boolean,
    additionalCanClose?: (entry: TEntry) => boolean,
    beforeFirstClose?: () => void,
  ): Promise<boolean> =>
    reclaimDetachedRetainedSessions({
      ...(excludeSessionId ? { excludeSessionId } : {}),
      entries: getEntries(),
      shouldStop: shouldStop ?? (() => getActiveSlots() < maxSessions),
      canClose: (entry) =>
        isAutoCloseCandidate(entry) && (additionalCanClose?.(entry) ?? true),
      closeEntry: (entry) => closeForTrigger(entry, 'session_limit'),
      ...(beforeFirstClose ? { beforeFirstClose } : {}),
    });

  return {
    isWithinGrace,
    schedule,
    clear,
    cancelTimer,
    rearm,
    clearDetachedOnAttach,
    claimDetachedRetention,
    finishIdleDetach,
    reclaimForPressure,
    reclaimForCapacity,
  };
}

export function orderDetachedRetainedSessions<
  TEntry extends PromptSettledCloseEntry,
>(entries: Iterable<TEntry>): TEntry[] {
  return [...entries]
    .filter((entry) => entry.detachedRetention === true)
    .sort(
      (left, right) =>
        (left.promptSettledAt ?? 0) - (right.promptSettledAt ?? 0),
    );
}

export async function reclaimDetachedRetainedSessions<
  TEntry extends PromptSettledCloseEntry & {
    clientIds: { readonly size: number };
  },
>(opts: {
  entries: Iterable<TEntry>;
  excludeSessionId?: string;
  shouldStop?: () => boolean;
  canClose: (entry: TEntry) => boolean;
  closeEntry: (entry: TEntry) => Promise<void>;
  /** Runs once, immediately before the first destructive close. */
  beforeFirstClose?: () => void;
}): Promise<boolean> {
  const ordered = orderDetachedRetainedSessions(opts.entries).filter(
    (entry) => entry.sessionId !== opts.excludeSessionId,
  );
  if (ordered.length === 0) return false;
  let attempted = false;
  for (const entry of ordered) {
    if (opts.shouldStop?.()) break;
    if (
      entry.detachedRetention !== true ||
      entry.clientIds.size > 0 ||
      !opts.canClose(entry)
    ) {
      continue;
    }
    if (!attempted) {
      opts.beforeFirstClose?.();
      attempted = true;
    }
    await opts.closeEntry(entry);
  }
  return attempted;
}

export function promptReconciliationRequestMeta(
  target: SessionPromptReconciliationTarget | undefined,
): Record<string, unknown> {
  return target ? { [SESSION_PROMPT_RECONCILIATION_META_KEY]: target } : {};
}

export function takePromptReconciliationResult<TState extends object>(
  state: TState,
  target: SessionPromptReconciliationTarget | undefined,
): {
  state: TState;
  result: SessionPromptReconciliationResult | undefined;
} {
  const rawMeta = (state as { _meta?: unknown })._meta;
  const stateMetadata =
    typeof rawMeta === 'object' && rawMeta !== null && !Array.isArray(rawMeta)
      ? (rawMeta as Record<string, unknown>)
      : undefined;
  const candidate: unknown =
    stateMetadata?.[SESSION_PROMPT_RECONCILIATION_META_KEY];
  let nextState = state;
  if (
    stateMetadata &&
    Object.prototype.hasOwnProperty.call(
      stateMetadata,
      SESSION_PROMPT_RECONCILIATION_META_KEY,
    )
  ) {
    const publicMetadata = { ...stateMetadata };
    delete publicMetadata[SESSION_PROMPT_RECONCILIATION_META_KEY];
    nextState = { ...state, _meta: publicMetadata };
  }
  const result =
    isSessionPromptReconciliationResult(candidate) &&
    matchesSessionPromptReconciliationTarget(candidate, target)
      ? candidate
      : undefined;
  return { state: nextState, result };
}

export function attachPromptTerminalReconciliation<T extends object>(
  restored: T,
  reconciliation: SessionPromptReconciliationResult | undefined,
): T {
  if (reconciliation) {
    Object.defineProperty(restored, 'promptTerminalReconciliation', {
      value: reconciliation,
      enumerable: false,
    });
  }
  return restored;
}
