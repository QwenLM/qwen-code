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
  now?: () => number;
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
  unknownHandlerFor: (runtime: WorkspaceRuntime) => UnknownMergeableHandler;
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
): void {
  if (!onUnknownMergeable) return;
  const check = (prNumber: number, entry: ProjectedPrStateLike): void => {
    if (
      (entry.state === undefined || entry.state === 'open') &&
      entry.activity?.mergeable === 'unknown'
    ) {
      onUnknownMergeable(sessionId, prNumber, entry.activity.headSha);
    }
  };
  for (const [prNumber, entry] of states) check(prNumber, entry);
  for (const extra of extraForeignStates) check(extra.number, extra.entry);
}

function makePrKey(
  runtime: WorkspaceRuntime,
  sessionId: string,
  prNumber: number,
): string {
  const workspaceKey = runtime.workspaceCwd || runtime.workspaceId;
  return `${workspaceKey}\0${sessionId}\0${prNumber}`;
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
  const inFlight = new Set<string>();
  const unknownAttempts = new Map<string, number>();
  let disposed = false;

  const scheduleTimer = (fn: () => void, ms: number): TimerHandle =>
    deps.setTimeout ? deps.setTimeout(fn, ms) : globalThis.setTimeout(fn, ms);

  const cancelTimer = (handle: TimerHandle): void => {
    if (deps.clearTimeout) deps.clearTimeout(handle);
    else globalThis.clearTimeout(handle);
  };

  const isEligible = (runtime: WorkspaceRuntime): boolean => {
    if (disposed) return false;
    if (deps.isDraining?.()) return false;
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

  const scheduleOnUnknownMergeable = (
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
    headSha?: string,
  ): void => {
    if (unknownBackoffMs.length === 0) return;
    if (!isValidPrNumber(prNumber) || !isEligible(runtime)) return;
    const prKey = makePrKey(runtime, sessionId, prNumber);
    if (pendingTimers.has(prKey) || inFlight.has(prKey)) return;

    const scheduledHead = headSha ?? '';
    const attemptKey = `${prKey}\0${scheduledHead}`;
    const attempts = getAttempts(attemptKey);
    if (attempts >= unknownBackoffMs.length) return;

    const delayMs = unknownBackoffMs[attempts]!;
    let fired = false;
    const handle = scheduleTimer(() => {
      fired = true;
      pendingTimers.delete(prKey);
      if (!isEligible(runtime) || inFlight.has(prKey)) return;

      const currentAttempts = getAttempts(attemptKey);
      if (currentAttempts >= unknownBackoffMs.length) return;
      const nextAttemptCount = currentAttempts + 1;
      recordAttempt(attemptKey, nextAttemptCount);

      inFlight.add(prKey);
      void (async () => {
        let result: RefreshBoundSessionPrResult;
        try {
          result = await deps.refreshBoundPr(runtime, sessionId, prNumber);
        } catch {
          return;
        } finally {
          inFlight.delete(prKey);
        }
        if (!isEligible(runtime)) return;
        if (
          result.kind === 'ok' &&
          result.pr.state === 'open' &&
          result.pr.activity?.mergeable === 'unknown'
        ) {
          const observedHead = result.pr.activity.headSha ?? '';
          const nextHead = observedHead !== '' ? observedHead : scheduledHead;
          if (scheduledHead === '' && observedHead !== '') {
            const observedKey = `${prKey}\0${observedHead}`;
            if (getAttempts(observedKey) < nextAttemptCount) {
              recordAttempt(observedKey, nextAttemptCount);
            }
          }
          scheduleOnUnknownMergeable(
            runtime,
            sessionId,
            prNumber,
            nextHead || undefined,
          );
        }
      })();
    }, delayMs);
    handle?.unref?.();
    if (!fired && !disposed) {
      pendingTimers.set(prKey, handle);
    }
  };

  const scheduleOnBind: ScheduleBoundSessionPrBindRefresh = (
    runtime,
    sessionId,
    prNumber,
  ) => {
    if (!isValidPrNumber(prNumber) || !isEligible(runtime)) return;
    const prKey = makePrKey(runtime, sessionId, prNumber);
    if (inFlight.has(prKey)) return;

    const existing = pendingTimers.get(prKey);
    if (existing !== undefined) {
      cancelTimer(existing);
      pendingTimers.delete(prKey);
    }

    let fired = false;
    const handle = scheduleTimer(() => {
      fired = true;
      pendingTimers.delete(prKey);
      if (!isEligible(runtime) || inFlight.has(prKey)) return;

      inFlight.add(prKey);
      void (async () => {
        let result: RefreshBoundSessionPrResult;
        try {
          result = await deps.refreshBoundPr(runtime, sessionId, prNumber);
        } catch {
          return;
        } finally {
          inFlight.delete(prKey);
        }
        if (!isEligible(runtime)) return;
        if (
          result.kind === 'ok' &&
          result.pr.state === 'open' &&
          result.pr.activity?.mergeable === 'unknown'
        ) {
          scheduleOnUnknownMergeable(
            runtime,
            sessionId,
            prNumber,
            result.pr.activity.headSha,
          );
        }
      })();
    }, bindDelayMs);
    handle?.unref?.();
    if (!fired && !disposed) {
      pendingTimers.set(prKey, handle);
    }
  };

  const observeRefreshResult = (
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
    result: RefreshBoundSessionPrResult,
  ): void => {
    if (
      result.kind === 'ok' &&
      result.pr.state === 'open' &&
      result.pr.activity?.mergeable === 'unknown'
    ) {
      scheduleOnUnknownMergeable(
        runtime,
        sessionId,
        prNumber,
        result.pr.activity.headSha,
      );
    }
  };

  const unknownHandlerFor =
    (runtime: WorkspaceRuntime): UnknownMergeableHandler =>
    (sessionId, prNumber, headSha) =>
      scheduleOnUnknownMergeable(runtime, sessionId, prNumber, headSha);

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
    unknownHandlerFor,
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
