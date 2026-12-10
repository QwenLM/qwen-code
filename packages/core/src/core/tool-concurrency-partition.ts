/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parsePositiveIntegerEnv } from '../utils/env.js';

/**
 * A contiguous slice of tool calls partitioned by concurrency safety.
 * Concurrent batches execute in parallel (capped by the concurrency limit);
 * sequential batches execute one call at a time.
 */
export interface ConcurrencyBatch<T> {
  concurrent: boolean;
  calls: T[];
}

/**
 * Partition items into consecutive batches by concurrency safety: consecutive
 * safe items are merged into a single parallel batch, and each unsafe item
 * forms its own sequential batch. Order is preserved.
 *
 * Example: [Read, Read, Edit, Read] → [[Read,Read](parallel), [Edit](seq), [Read](seq)]
 */
export function partitionByConcurrencySafety<T>(
  items: T[],
  isSafe: (item: T) => boolean,
): Array<ConcurrencyBatch<T>> {
  return items.reduce<Array<ConcurrencyBatch<T>>>((batches, item) => {
    const safe = isSafe(item);
    const lastBatch = batches[batches.length - 1];
    if (safe && lastBatch?.concurrent) {
      lastBatch.calls.push(item);
    } else {
      batches.push({ concurrent: safe, calls: [item] });
    }
    return batches;
  }, []);
}

export function getToolConcurrencyLimit(): number {
  return parsePositiveIntegerEnv(
    process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'],
    10,
  );
}
