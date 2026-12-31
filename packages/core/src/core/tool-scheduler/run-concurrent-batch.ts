/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getToolConcurrencyLimit } from '../tool-concurrency-partition.js';

/** Admit calls in order and drain in-flight work before throwing the first execution error. */
export async function runConcurrentBatch<T>(
  calls: readonly T[],
  execute: (call: T) => Promise<void>,
  launchRefused: (call: T) => Promise<boolean> | undefined,
): Promise<void> {
  const maxConcurrency = getToolConcurrencyLimit();
  const executing = new Set<Promise<void>>();
  const admitted: T[] = [];
  let failure: { error: unknown } | undefined;
  const launchAdmitted = () => {
    for (const call of admitted.splice(0)) {
      const execution = execute(call)
        .catch((error: unknown) => {
          failure ??= { error };
        })
        .finally(() => {
          executing.delete(execution);
        });
      executing.add(execution);
    }
  };

  for (const call of calls) {
    if (failure) break;
    // Without a launch check, admit the whole group in the same tick.
    const check = launchRefused(call);
    const refused = check && (await check);
    if (failure) break;
    if (refused) continue;
    admitted.push(call);
    if (executing.size + admitted.length >= maxConcurrency) {
      launchAdmitted();
      await Promise.race(executing);
    }
  }
  if (!failure) launchAdmitted();
  await Promise.all(executing);
  if (failure) throw failure.error;
}
