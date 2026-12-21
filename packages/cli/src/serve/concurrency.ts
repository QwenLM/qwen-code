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
