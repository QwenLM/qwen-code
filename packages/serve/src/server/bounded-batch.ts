/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const DEFAULT_SESSION_BATCH_CONCURRENCY = 4;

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

  // Start the first `workerCount` tasks synchronously so callers that rely on
  // a synchronous prefix before their first await (e.g. coordinator locking)
  // keep deterministic ordering.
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
