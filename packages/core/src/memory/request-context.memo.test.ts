/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_AUTO_MEMORY_CATALOG,
  findLatestAutoMemorySnapshot,
  getAutoMemorySnapshot,
} from './request-context.js';

describe('request-context snapshot memoization and pending lookup', () => {
  it('reuses the formatted snapshot string for repeated identical catalogs and evicts past cache cap', () => {
    const bigCatalog = 'line\n'.repeat(10_000);
    const first = getAutoMemorySnapshot([], bigCatalog);
    const second = getAutoMemorySnapshot([], bigCatalog);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(Object.is(first!.text, second!.text)).toBe(true);

    // Deduplicates against retained snapshot without emitting a duplicate.
    const history: Content[] = [{ role: 'user', parts: [first!] }];
    expect(getAutoMemorySnapshot(history, bigCatalog)).toBeUndefined();

    // Fill beyond the 4-entry LRU cap and ensure behavior remains exact.
    for (let i = 0; i < 6; i++) {
      const next = getAutoMemorySnapshot([], `evict-catalog-${i}`);
      expect(next?.text).toContain(`evict-catalog-${i}`);
    }
    expect(getAutoMemorySnapshot(history, bigCatalog)).toBeUndefined();
  });

  it('checks optional pending content ahead of history without mutating history', () => {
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

    expect(findLatestAutoMemorySnapshot(history, pending)).toBe(snapB);
    expect(
      getAutoMemorySnapshot(history, 'catalog B', pending),
    ).toBeUndefined();
    expect(
      getAutoMemorySnapshot(history, 'catalog A', pending)?.text,
    ).toContain('catalog A');
    expect(
      getAutoMemorySnapshot(history, EMPTY_AUTO_MEMORY_CATALOG, pending)?.text,
    ).toContain(EMPTY_AUTO_MEMORY_CATALOG);
    expect(history).toHaveLength(2);
  });
});
