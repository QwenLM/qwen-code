/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { RefreshBoundSessionPrResult } from './session-pr-refresh.js';

export const DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS = 6_000;
export const DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS: readonly number[] = [
  20_000, 60_000,
];
export const DEFAULT_PR_FAST_REFRESH_MAX_TRACKED_KEYS = 512;

export type ScheduleBoundSessionPrBindRefresh = (
  runtime: WorkspaceRuntime,
  sessionId: string,
  prNumber: number,
) => void;

export type UnknownMergeableHandler = (
  sessionId: string,
  prNumber: number,
  headSha?: string,
) => void;

export type ResolvedMergeableHandler = (
  sessionId: string,
  prNumber: number,
) => void;

type TimerHandle = ReturnType<typeof globalThis.setTimeout>;

export interface SessionPrFastRefreshDeps {
  refreshBoundPr: (
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
  ) => Promise<RefreshBoundSessionPrResult>;
  isRuntimeCurrent?: (runtime: WorkspaceRuntime) => boolean;
  isDraining?: () => boolean;
  bindDelayMs?: number;
  unknownBackoffMs?: readonly number[];
  maxTrackedKeys?: number;
  setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
}

export interface SessionPrFastRefreshScheduler {
  scheduleOnBind: ScheduleBoundSessionPrBindRefresh;
  scheduleOnUnknownMergeable: (
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
    headSha?: string,
  ) => void;
  observeRefreshResult: (
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
    result: RefreshBoundSessionPrResult,
  ) => void;
  observeResolvedMergeable: (
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
  ) => void;
  unknownHandlerFor: (runtime: WorkspaceRuntime) => UnknownMergeableHandler;
  resolvedHandlerFor: (runtime: WorkspaceRuntime) => ResolvedMergeableHandler;
  dispose: () => void;
}

interface ProjectedPrStateLike {
  state?: string;
  activity?: {
    mergeable?: string;
    headSha?: string;
  };
}

export function notifyUnknownMergeableStates(
  sessionId: string,
  states: ReadonlyMap<number, ProjectedPrStateLike>,
  extraForeignStates: ReadonlyArray<{
    number: number;
    entry: ProjectedPrStateLike;
  }>,
  onUnknownMergeable?: UnknownMergeableHandler,
  onResolvedMergeable?: ResolvedMergeableHandler,
): void {
  if (!onUnknownMergeable && !onResolvedMergeable) return;
  const check = (prNumber: number, entry: ProjectedPrStateLike): void => {
    const isOpen = entry.state === undefined || entry.state === 'open';
    if (isOpen && entry.activity?.mergeable === 'unknown') {
      onUnknownMergeable?.(sessionId, prNumber, entry.activity.headSha);
      return;
    }
    const hasDefinitiveMergeable =
      entry.activity?.mergeable !== undefined &&
      entry.activity.mergeable !== 'unknown';
    if (!isOpen || hasDefinitiveMergeable) {
      onResolvedMergeable?.(sessionId, prNumber);
    }
  };
  for (const [prNumber, entry] of states) check(prNumber, entry);
  for (const extra of extraForeignStates) check(extra.number, extra.entry);
}

export function createSessionPrFastRefreshScheduler(
  deps: SessionPrFastRefreshDeps,
): SessionPrFastRefreshScheduler {
  const bindDelayMs =
    deps.bindDelayMs !== undefined && Number.isFinite(deps.bindDelayMs)
      ? Math.max(0, deps.bindDelayMs)
      : DEFAULT_PR_BIND_FAST_REFRESH_DELAY_MS;
  const unknownBackoffMs = (
    deps.unknownBackoffMs ?? DEFAULT_PR_UNKNOWN_MERGEABLE_BACKOFF_MS
  )
    .filter((ms) => Number.isFinite(ms))
    .map((ms) => Math.max(0, ms));
  const maxTrackedKeys =
    deps.maxTrackedKeys !== undefined && Number.isFinite(deps.maxTrackedKeys)
      ? Math.max(1, Math.floor(deps.maxTrackedKeys))
      : DEFAULT_PR_FAST_REFRESH_MAX_TRACKED_KEYS;

  const pendingTimers = new Map<string, TimerHandle>();
  const inFlight = new Map<string, { rebound: boolean }>();
  const unknownAttempts = new Map<string, number>();
  const runtimeIds = new WeakMap<WorkspaceRuntime, number>();
  let nextRuntimeId = 1;
  let disposed = false;

  const makePrKey = (
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
  ): string => {
    let runtimeId = runtimeIds.get(runtime);
    if (runtimeId === undefined) {
      runtimeId = nextRuntimeId++;
      runtimeIds.set(runtime, runtimeId);
    }
    return `${runtimeId}\0${sessionId}\0${prNumber}`;
  };

  const scheduleTimer = (fn: () => void, ms: number): TimerHandle =>
    deps.setTimeout ? deps.setTimeout(fn, ms) : globalThis.setTimeout(fn, ms);

  const cancelTimer = (handle: TimerHandle): void => {
    if (deps.clearTimeout) deps.clearTimeout(handle);
    else globalThis.clearTimeout(handle);
  };

  const isEligible = (runtime: WorkspaceRuntime): boolean => {
    if (disposed) return false;
    if (deps.isDraining?.()) return false;
    if (!runtime.trusted) return false;
    if (runtime.generationGuard?.closed) return false;
    if (deps.isRuntimeCurrent && !deps.isRuntimeCurrent(runtime)) return false;
    return true;
  };

  const isValidPrNumber = (prNumber: number): boolean =>
    Number.isSafeInteger(prNumber) && prNumber > 0;

  const getAttempts = (attemptKey: string): number => {
    const count = unknownAttempts.get(attemptKey);
    if (count === undefined) return 0;
    unknownAttempts.delete(attemptKey);
    unknownAttempts.set(attemptKey, count);
    return count;
  };

  const recordAttempt = (attemptKey: string, count: number): void => {
    unknownAttempts.delete(attemptKey);
    unknownAttempts.set(attemptKey, count);
    while (unknownAttempts.size > maxTrackedKeys) {
      const oldestKey = unknownAttempts.keys().next().value;
      if (oldestKey === undefined) break;
      unknownAttempts.delete(oldestKey);
    }
  };

  const cancelPending = (key: string) => {
    const handle = pendingTimers.get(key);
    if (handle !== undefined) cancelTimer(handle);
    pendingTimers.delete(key);
  };

  const resetPending = (key: string) => {
    cancelPending(key);
    const prefix = `${key}\0`;
    for (const attemptKey of [...unknownAttempts.keys()]) {
      if (attemptKey.startsWith(prefix)) unknownAttempts.delete(attemptKey);
    }
  };

  function schedule(
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
    retry?: { head: string; attempts: number },
  ): void {
    if (!isValidPrNumber(prNumber) || !isEligible(runtime)) return;
    const key = makePrKey(runtime, sessionId, prNumber);
    const active = inFlight.get(key);
    if (active) {
      if (!retry) active.rebound = true;
      return;
    }
    if (retry && pendingTimers.has(key)) return;
    const delay = retry ? unknownBackoffMs[retry.attempts] : bindDelayMs;
    if (delay === undefined) return;
    cancelPending(key);
    let fired = false;
    const handle = scheduleTimer(() => {
      fired = true;
      pendingTimers.delete(key);
      if (!isEligible(runtime)) return;
      const flight = { rebound: false };
      inFlight.set(key, flight);
      // The LRU can evict this head while the timer or the network request is pending.
      const count = retry ? retry.attempts + 1 : 0;
      if (retry) recordAttempt(`${key}\0${retry.head}`, count);
      void (async () => {
        let result: RefreshBoundSessionPrResult;
        try {
          result = await deps.refreshBoundPr(runtime, sessionId, prNumber);
        } catch {
          resetPending(key);
          return;
        } finally {
          inFlight.delete(key);
        }
        if (!isEligible(runtime)) return;
        if (result.kind === 'error') {
          const rebound =
            flight.rebound && result.code === 'pr_refresh_not_committed';
          resetPending(key);
          if (rebound) schedule(runtime, sessionId, prNumber);
          return;
        }
        if (result.rateLimited) {
          resetPending(key);
          return;
        }
        if (
          result.pr.state !== 'open' ||
          result.pr.activity?.mergeable !== 'unknown'
        ) {
          resetPending(key);
          return;
        }
        const head = result.pr.activity.headSha || retry?.head || '';
        if (retry && (!retry.head || retry.head === head)) {
          const headKey = `${key}\0${head}`;
          recordAttempt(headKey, Math.max(count, getAttempts(headKey)));
        }
        scheduleOnUnknownMergeable(runtime, sessionId, prNumber, head);
      })();
    }, delay);
    handle?.unref?.();
    if (!fired && !disposed) pendingTimers.set(key, handle);
  }

  const scheduleOnBind: ScheduleBoundSessionPrBindRefresh = (runtime, id, n) =>
    schedule(runtime, id, n);

  function scheduleOnUnknownMergeable(
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
    head = '',
  ): void {
    const key = makePrKey(runtime, sessionId, prNumber);
    schedule(runtime, sessionId, prNumber, {
      head,
      attempts: getAttempts(`${key}\0${head}`),
    });
  }

  const observeRefreshResult: SessionPrFastRefreshScheduler['observeRefreshResult'] =
    (runtime, sessionId, prNumber, result) => {
      if (
        result.kind === 'ok' &&
        !result.rateLimited &&
        result.pr.state === 'open' &&
        result.pr.activity?.mergeable === 'unknown'
      ) {
        scheduleOnUnknownMergeable(
          runtime,
          sessionId,
          prNumber,
          result.pr.activity.headSha,
        );
      } else {
        resetPending(makePrKey(runtime, sessionId, prNumber));
      }
    };

  const observeResolvedMergeable: SessionPrFastRefreshScheduler['observeResolvedMergeable'] =
    (runtime, sessionId, prNumber) => {
      if (!isValidPrNumber(prNumber)) return;
      resetPending(makePrKey(runtime, sessionId, prNumber));
    };

  const unknownHandlerFor =
    (runtime: WorkspaceRuntime): UnknownMergeableHandler =>
    (sessionId, prNumber, headSha) =>
      scheduleOnUnknownMergeable(runtime, sessionId, prNumber, headSha);

  const resolvedHandlerFor =
    (runtime: WorkspaceRuntime): ResolvedMergeableHandler =>
    (sessionId, prNumber) =>
      observeResolvedMergeable(runtime, sessionId, prNumber);

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const handle of pendingTimers.values()) {
      cancelTimer(handle);
    }
    pendingTimers.clear();
    inFlight.clear();
    unknownAttempts.clear();
  };

  return {
    scheduleOnBind,
    scheduleOnUnknownMergeable,
    observeRefreshResult,
    observeResolvedMergeable,
    unknownHandlerFor,
    resolvedHandlerFor,
    dispose,
  };
}

export function scheduleBoundPrBindRefreshFromLocals(
  locals: Record<string, unknown>,
  runtime: WorkspaceRuntime,
  sessionId: string,
  prNumber: number,
): void {
  const schedule = locals['scheduleBoundSessionPrBindRefresh'] as
    | ScheduleBoundSessionPrBindRefresh
    | undefined;
  schedule?.(runtime, sessionId, prNumber);
}
