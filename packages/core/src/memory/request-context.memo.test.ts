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

  it('refreshes recency for a non-oldest entry without evicting anything', () => {
    for (const key of ['c0', 'c1', 'c2', 'c3']) {
      getAutoMemorySnapshot([], key);
    }
    // A hit on a middle entry must reorder in place, not re-insert as a miss:
    // a bypassed lookup would evict c0 and leave only three keys.
    getAutoMemorySnapshot([], 'c1');
    expect(getFormattedSnapshotCacheKeysForTesting()).toEqual([
      'c0',
      'c2',
      'c3',
      'c1',
    ]);
  });

  it('formats the standard prefix with its trailing newline so history dedupes', () => {
    const snapshot = getAutoMemorySnapshot([], 'catalog X')!;
    expect(snapshot.text).toBe(
      'Current memory catalog (full snapshot; supersedes all earlier memory catalogs):\ncatalog X',
    );
    const history: Content[] = [{ role: 'user', parts: [snapshot] }];
    expect(getAutoMemorySnapshot(history, 'catalog X')).toBeUndefined();
  });

  it('clears every cached key through the test reset helper', () => {
    for (const key of ['x0', 'x1', 'x2']) {
      getAutoMemorySnapshot([], key);
    }
    expect(getFormattedSnapshotCacheKeysForTesting()).toHaveLength(3);
    resetFormattedSnapshotCacheForTesting();
    expect(getFormattedSnapshotCacheKeysForTesting()).toEqual([]);
  });
});
