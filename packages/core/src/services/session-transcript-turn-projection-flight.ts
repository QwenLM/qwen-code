/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CompactTurnHookProjection } from './session-transcript-turn-projection.js';

export interface SharedAbortableTask<T> {
  readonly promise: Promise<T>;
  readonly aborted: () => boolean;
  attach(signal?: AbortSignal): Promise<T>;
}

/**
 * Waiter-refcounted single-flight task. Detaching one caller via its
 * AbortSignal rejects only that caller; the underlying run aborts only once no
 * active waiters remain.
 */
export function createSharedAbortableTask<T>(
  run: (signal: AbortSignal) => Promise<T>,
  onAllAborted?: () => void,
): SharedAbortableTask<T> {
  const controller = new AbortController();
  let waiters = 0;
  let settled = false;
  const promise = run(controller.signal).finally(() => {
    settled = true;
  });
  promise.catch(() => undefined);

  const abortIfAbandoned = (reason?: unknown) => {
    if (waiters > 0 || settled || controller.signal.aborted) return;
    controller.abort(
      reason ??
        new DOMException('No active turn projection waiters', 'AbortError'),
    );
    onAllAborted?.();
  };

  const attach = (signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) {
      abortIfAbandoned(signal.reason);
      return Promise.reject(signal.reason);
    }
    waiters += 1;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (cb: () => void) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', onAbort);
        waiters -= 1;
        if (waiters === 0) {
          abortIfAbandoned(signal?.reason);
        }
        cb();
      };
      const onAbort = () => {
        finish(() => reject(signal?.reason));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  };

  return {
    promise,
    aborted: () => controller.signal.aborted,
    attach,
  };
}

export type TurnProjectionFlightTask = SharedAbortableTask<
  CompactTurnHookProjection | undefined
>;

interface FallbackMemoEntry {
  readonly snapshotKey: string;
  readonly expiresAt: number;
}

const FALLBACK_MEMO_TTL_MS = 60_000;
const FALLBACK_MEMO_MAX_ENTRIES = 128;

const inFlightTurnProjections = new Map<string, TurnProjectionFlightTask>();
const fallbackMemo = new Map<string, FallbackMemoEntry>();

export function getInFlightTurnProjection(
  flightKey: string,
): TurnProjectionFlightTask | undefined {
  const task = inFlightTurnProjections.get(flightKey);
  if (task && task.aborted()) {
    inFlightTurnProjections.delete(flightKey);
    return undefined;
  }
  return task;
}

export function setInFlightTurnProjection(
  flightKey: string,
  task: TurnProjectionFlightTask,
): void {
  inFlightTurnProjections.set(flightKey, task);
}

export function deleteInFlightTurnProjectionIfOwned(
  flightKey: string,
  task: TurnProjectionFlightTask,
): void {
  if (inFlightTurnProjections.get(flightKey) === task) {
    inFlightTurnProjections.delete(flightKey);
  }
}

export function hasTurnProjectionFallbackMemo(memoKey: string): boolean {
  const now = Date.now();
  const entry = fallbackMemo.get(memoKey);
  if (!entry) return false;
  if (entry.expiresAt <= now) {
    fallbackMemo.delete(memoKey);
    return false;
  }
  fallbackMemo.delete(memoKey);
  fallbackMemo.set(memoKey, entry);
  return true;
}

export function recordTurnProjectionFallbackMemo(
  snapshotKey: string,
  memoKey: string,
): void {
  const now = Date.now();
  fallbackMemo.delete(memoKey);
  fallbackMemo.set(memoKey, {
    snapshotKey,
    expiresAt: now + FALLBACK_MEMO_TTL_MS,
  });
  for (const [key, entry] of fallbackMemo) {
    if (entry.expiresAt <= now) {
      fallbackMemo.delete(key);
    }
  }
  while (fallbackMemo.size > FALLBACK_MEMO_MAX_ENTRIES) {
    const oldest = fallbackMemo.keys().next().value;
    if (oldest === undefined) break;
    fallbackMemo.delete(oldest);
  }
}

export function invalidateTurnProjectionFallbackForSnapshot(
  snapshotKey: string,
): void {
  for (const [key, entry] of fallbackMemo) {
    if (entry.snapshotKey === snapshotKey) {
      fallbackMemo.delete(key);
    }
  }
}

export function clearTurnProjectionFlightState(): void {
  inFlightTurnProjections.clear();
  fallbackMemo.clear();
}

export function getTurnProjectionFlightStatsForTest(): {
  inFlight: number;
  fallbackMemo: number;
} {
  return {
    inFlight: inFlightTurnProjections.size,
    fallbackMemo: fallbackMemo.size,
  };
}
