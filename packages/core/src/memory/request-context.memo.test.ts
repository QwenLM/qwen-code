/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  EMPTY_AUTO_MEMORY_CATALOG,
  findLatestAutoMemorySnapshot,
  getAutoMemorySnapshot,
  getFormattedSnapshotCacheKeysForTesting,
  resetFormattedSnapshotCacheForTesting,
} from './request-context.js';

describe('request-context snapshot memoization and dedupe', () => {
  beforeEach(() => {
    resetFormattedSnapshotCacheForTesting();
  });

  it('bounds the formatted snapshot LRU cache to 4 entries and updates LRU order on hit', () => {
    const first = getAutoMemorySnapshot([], 'cat-0');
    expect(first?.text).toContain('cat-0');
    expect(getFormattedSnapshotCacheKeysForTesting()).toEqual(['cat-0']);

    getAutoMemorySnapshot([], 'cat-1');
    getAutoMemorySnapshot([], 'cat-2');
    getAutoMemorySnapshot([], 'cat-3');
    expect(getFormattedSnapshotCacheKeysForTesting()).toEqual([
      'cat-0',
      'cat-1',
      'cat-2',
      'cat-3',
    ]);

    // Touching cat-0 refreshes its recency so cat-1 becomes the oldest entry.
    getAutoMemorySnapshot([], 'cat-0');
    expect(getFormattedSnapshotCacheKeysForTesting()).toEqual([
      'cat-1',
      'cat-2',
      'cat-3',
      'cat-0',
    ]);

    // Inserting two more entries evicts cat-1 and cat-2 while keeping cap at 4.
    getAutoMemorySnapshot([], 'cat-4');
    getAutoMemorySnapshot([], 'cat-5');
    expect(getFormattedSnapshotCacheKeysForTesting()).toEqual([
      'cat-3',
      'cat-0',
      'cat-4',
      'cat-5',
    ]);

    // Deduplicates against retained snapshot without emitting a duplicate.
    const history: Content[] = [{ role: 'user', parts: [first!] }];
    expect(getAutoMemorySnapshot(history, 'cat-0')).toBeUndefined();
  });

  it('dedupes against the pending snapshot the caller appends, without mutating history', () => {
    const snapA = getAutoMemorySnapshot([], 'catalog A')!;
    const snapB = getAutoMemorySnapshot([], 'catalog B')!;
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'hi' }, snapA] },
      { role: 'model', parts: [{ text: 'ack' }] },
    ];
    const pending: Content = {
      role: 'user',
      parts: [{ text: 'retry' }, snapB],
    };
    const pendingHistory = [...history, pending];

    expect(findLatestAutoMemorySnapshot(pendingHistory)).toBe(snapB);
    expect(getAutoMemorySnapshot(pendingHistory, 'catalog B')).toBeUndefined();
    expect(getAutoMemorySnapshot(pendingHistory, 'catalog A')?.text).toContain(
      'catalog A',
    );
    expect(
      getAutoMemorySnapshot(pendingHistory, EMPTY_AUTO_MEMORY_CATALOG)?.text,
    ).toContain(EMPTY_AUTO_MEMORY_CATALOG);
    expect(history).toHaveLength(2);
    expect(history[0].parts).toHaveLength(2);
  });
});
