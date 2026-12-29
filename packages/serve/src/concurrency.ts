/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface RunWithConcurrencyOptions {
  signal?: AbortSignal;
  shouldStop?: () => boolean;
}

/**
 * Runs an async worker across `items` with at most `concurrency` concurrent
 * operations, stopping before new items when `signal` aborts or `shouldStop`
 * returns true.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  options: RunWithConcurrencyOptions = {},
): Promise<void> {
  const { signal, shouldStop } = options;
  signal?.throwIfAborted();
  if (items.length === 0 || shouldStop?.()) return;
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!shouldStop?.()) {
        signal?.throwIfAborted();
        const index = nextIndex++;
        if (index >= items.length) return;
        await worker(items[index]!, index);
      }
    }),
  );
  signal?.throwIfAborted();
}

function normalizeConcurrency(concurrency: number, itemCount: number): number {
  if (concurrency === Number.POSITIVE_INFINITY) {
    return itemCount;
  }
  if (!Number.isFinite(concurrency)) {
    return 1;
  }
  return Math.max(1, Math.min(Math.floor(concurrency), itemCount));
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Maps `items` with at most `concurrency` in-flight operations, preserving
 * input order in the settled results. The first `workerCount` tasks start
 * synchronously; queued tasks enter their synchronous prefix only when a
 * worker picks them up after yielding via `setImmediate`. Callers therefore
 * reserve resources acquired in that synchronous prefix (e.g. per-session
 * coordinator exclusivity) only for the first wave at batch entry, not for
 * every queued item.
 *
 * When `shouldStopOnError` matches an error, unstarted items are skipped and
 * filled with that rejection reason after all in-flight workers settle.
 */
export async function mapSettledBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
  shouldStopOnError?: (reason: unknown) => boolean,
): Promise<Array<PromiseSettledResult<R>>> {
  if (items.length === 0) {
    return [];
  }
  const workerCount = normalizeConcurrency(concurrency, items.length);
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;
  let stopRequested = false;
  let stopReason: unknown;

  const runWorker = async (): Promise<void> => {
    let hasRunTask = false;
    while (!stopRequested && nextIndex < items.length) {
      if (hasRunTask) {
        await yieldToEventLoop();
        if (stopRequested || nextIndex >= items.length) {
          break;
        }
      }
      const index = nextIndex;
      nextIndex += 1;
      hasRunTask = true;
      try {
        const value = await fn(items[index]!);
        results[index] = { status: 'fulfilled', value };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
        if (!stopRequested && shouldStopOnError?.(reason)) {
          stopRequested = true;
          stopReason = reason;
        }
      }
    }
  };

  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(runWorker());
  }
  await Promise.all(workers);

  if (stopRequested) {
    for (let i = nextIndex; i < items.length; i += 1) {
      results[i] = { status: 'rejected', reason: stopReason };
    }
  }

  return results;
}

export async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const settled = await mapSettledBounded(items, concurrency, fn, () => true);
  const values: R[] = [];
  for (const entry of settled) {
    if (entry.status === 'rejected') {
      throw entry.reason;
    }
    values.push(entry.value);
  }
  return values;
}
