/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  computeInputHistoryFrecency,
  FREQUENT_INPUT_HISTORY_MAX_ITEMS,
  FREQUENT_INPUT_HISTORY_MIN_COUNT,
  INPUT_HISTORY_FRECENCY_HALF_LIFE_MS,
  isBareSlashCommand,
  MAX_INPUT_HISTORY_ENTRIES,
  MAX_INPUT_HISTORY_ENTRY_CHARS,
  MAX_PINNED_INPUT_HISTORY_ENTRIES,
  normalizeInputHistoryItems,
  PROTECTED_RECENT_INPUT_HISTORY_ENTRIES,
  pruneInputHistoryItems,
  rankInputHistoryMatches,
  type InputHistoryItem,
} from './input-history.js';

describe('input-history utilities', () => {
  const NOW = 1_765_350_000_000;

  describe('computeInputHistoryFrecency', () => {
    it('decays score by half over one half-life', () => {
      const fresh = computeInputHistoryFrecency(
        { count: 4, lastUsedAt: NOW },
        NOW,
      );
      const halfLifeOld = computeInputHistoryFrecency(
        { count: 4, lastUsedAt: NOW - INPUT_HISTORY_FRECENCY_HALF_LIFE_MS },
        NOW,
      );
      expect(fresh).toBeCloseTo(4, 6);
      expect(halfLifeOld).toBeCloseTo(2, 6);
    });

    it('ranks timestamped entries above undated legacy entries with the same count', () => {
      const legacy = computeInputHistoryFrecency(
        { count: 2, lastUsedAt: 0 },
        NOW,
      );
      const recent = computeInputHistoryFrecency(
        { count: 2, lastUsedAt: NOW - 1000 },
        NOW,
      );
      expect(legacy).toBeCloseTo(0.5, 6);
      expect(recent).toBeGreaterThan(legacy);
    });
  });

  describe('pruneInputHistoryItems', () => {
    it('reduces to FIFO eviction when all regular items have count 1 and monotonic timestamps', () => {
      const items: InputHistoryItem[] = Array.from(
        { length: MAX_INPUT_HISTORY_ENTRIES + 15 },
        (_, i) => ({
          text: `prompt-${i + 1}`,
          count: 1,
          lastUsedAt: NOW - (MAX_INPUT_HISTORY_ENTRIES + 15 - i) * 1000,
        }),
      );

      const pruned = pruneInputHistoryItems(items, NOW);
      expect(pruned).toHaveLength(MAX_INPUT_HISTORY_ENTRIES);
      expect(pruned[0]?.text).toBe('prompt-16');
      expect(pruned[pruned.length - 1]?.text).toBe(
        `prompt-${MAX_INPUT_HISTORY_ENTRIES + 15}`,
      );
    });

    it('protects high-frequency entries and the most recent 30 entries beyond 100 one-offs', () => {
      const items: InputHistoryItem[] = [
        {
          text: 'frequent-favorite',
          count: 12,
          lastUsedAt: NOW - 2 * 24 * 60 * 60 * 1000,
        },
        ...Array.from({ length: MAX_INPUT_HISTORY_ENTRIES }, (_, i) => ({
          text: `oneoff-${i + 1}`,
          count: 1,
          lastUsedAt: NOW - (MAX_INPUT_HISTORY_ENTRIES - i) * 1000,
        })),
      ];

      const pruned = pruneInputHistoryItems(items, NOW);
      expect(pruned).toHaveLength(MAX_INPUT_HISTORY_ENTRIES);
      expect(pruned.map((item) => item.text)).toContain('frequent-favorite');
      expect(pruned.map((item) => item.text)).not.toContain('oneoff-1');
      // Newest 30 entries are all preserved in order at the tail.
      const tail = pruned.slice(-PROTECTED_RECENT_INPUT_HISTORY_ENTRIES);
      expect(tail[0]?.text).toBe(
        `oneoff-${MAX_INPUT_HISTORY_ENTRIES - PROTECTED_RECENT_INPUT_HISTORY_ENTRIES + 1}`,
      );
      expect(tail[tail.length - 1]?.text).toBe(
        `oneoff-${MAX_INPUT_HISTORY_ENTRIES}`,
      );
    });

    it('keeps exactly the newest 30 regular entries even when older entries all outscore them', () => {
      // The guard is only load-bearing when the evictable pool outranks the
      // protected window: 101 older count-50 items plus 31 newest count-1 items.
      // Without protection every newest item loses on frecency and is dropped.
      const older: InputHistoryItem[] = Array.from({ length: 101 }, (_, i) => ({
        text: `older-${i + 1}`,
        count: 50,
        lastUsedAt: NOW - 200_000 + i,
      }));
      const newest: InputHistoryItem[] = Array.from({ length: 31 }, (_, i) => ({
        text: `new-${i + 1}`,
        count: 1,
        lastUsedAt: NOW - (31 - i) * 1000,
      }));

      const pruned = pruneInputHistoryItems([...older, ...newest], NOW);
      const kept = pruned.map((item) => item.text);

      expect(pruned).toHaveLength(MAX_INPUT_HISTORY_ENTRIES);
      // Exactly the newest 30 survive; the 31st-newest is evictable and loses.
      expect(kept).not.toContain('new-1');
      for (let i = 2; i <= 31; i++) {
        expect(kept).toContain(`new-${i}`);
      }
      expect(pruned.slice(-PROTECTED_RECENT_INPUT_HISTORY_ENTRIES)).toEqual(
        newest.slice(1),
      );
      // The remaining budget goes to the highest-scoring older entries.
      expect(kept.filter((text) => text.startsWith('older-'))).toHaveLength(
        MAX_INPUT_HISTORY_ENTRIES - PROTECTED_RECENT_INPUT_HISTORY_ENTRIES,
      );
      expect(kept[0]).toBe('older-32');
    });

    it('never evicts pinned entries due to ordinary history growth and caps pins at 30', () => {
      const pinned: InputHistoryItem[] = Array.from(
        { length: MAX_PINNED_INPUT_HISTORY_ENTRIES + 3 },
        (_, i) => ({
          text: `pinned-${i + 1}`,
          count: 1,
          lastUsedAt: NOW - 100_000 + i,
          pinned: true,
          pinnedAt: NOW - 100_000 + i,
        }),
      );
      const regular: InputHistoryItem[] = Array.from(
        { length: MAX_INPUT_HISTORY_ENTRIES + 10 },
        (_, i) => ({
          text: `regular-${i + 1}`,
          count: 1,
          lastUsedAt: NOW - 10_000 + i,
        }),
      );

      const pruned = pruneInputHistoryItems([...pinned, ...regular], NOW);
      const keptPinned = pruned.filter((item) => item.pinned);
      const keptRegular = pruned.filter((item) => !item.pinned);
      expect(keptPinned).toHaveLength(MAX_PINNED_INPUT_HISTORY_ENTRIES);
      expect(keptPinned[0]?.text).toBe('pinned-4');
      expect(keptRegular).toHaveLength(MAX_INPUT_HISTORY_ENTRIES);
      expect(keptRegular[0]?.text).toBe('regular-11');
    });
  });

  describe('normalizeInputHistoryItems', () => {
    it('merges duplicates, migrates legacy strings, and drops blank/oversized entries', () => {
      const normalized = normalizeInputHistoryItems(
        [
          '  first  ',
          '',
          'x'.repeat(MAX_INPUT_HISTORY_ENTRY_CHARS + 1),
          { text: 'second', count: 2, lastUsedAt: NOW - 5000, pinned: true },
          { text: 'first', count: 3, lastUsedAt: NOW - 1000 },
        ],
        NOW,
      );

      expect(normalized).toEqual([
        { text: 'second', count: 2, lastUsedAt: NOW - 5000, pinned: true },
        { text: 'first', count: 4, lastUsedAt: NOW - 1000 },
      ]);
    });
  });

  describe('isBareSlashCommand', () => {
    it('identifies bare slash commands and preserves parameterized commands', () => {
      expect(isBareSlashCommand('/help')).toBe(true);
      expect(isBareSlashCommand('  /clear  ')).toBe(true);
      expect(isBareSlashCommand('/review --effort high')).toBe(false);
      expect(isBareSlashCommand('/theme dark')).toBe(false);
      expect(isBareSlashCommand('plain text')).toBe(false);
    });
  });

  describe('rankInputHistoryMatches', () => {
    it('groups empty queries into pinned, frequent (capped at 5), and deduplicated recent', () => {
      const items: InputHistoryItem[] = [
        {
          text: 'pin-older',
          count: 1,
          lastUsedAt: NOW - 50_000,
          pinned: true,
          pinnedAt: NOW - 50_000,
        },
        ...Array.from(
          { length: FREQUENT_INPUT_HISTORY_MAX_ITEMS + 2 },
          (_, i) => ({
            text: `freq-${i + 1}`,
            count: FREQUENT_INPUT_HISTORY_MIN_COUNT + i,
            lastUsedAt: NOW - 20_000,
          }),
        ),
        { text: 'recent-only-1', count: 1, lastUsedAt: NOW - 5000 },
        {
          text: 'pin-newer',
          count: 1,
          lastUsedAt: NOW - 1000,
          pinned: true,
          pinnedAt: NOW - 1000,
        },
        { text: 'recent-only-2', count: 1, lastUsedAt: NOW },
      ];

      const matches = rankInputHistoryMatches(items, '', { now: NOW });
      const pinned = matches.filter((m) => m.section === 'pinned');
      const frequent = matches.filter((m) => m.section === 'frequent');
      const recent = matches.filter((m) => m.section === 'recent');

      expect(pinned.map((m) => m.item.text)).toEqual([
        'pin-newer',
        'pin-older',
      ]);
      expect(frequent).toHaveLength(FREQUENT_INPUT_HISTORY_MAX_ITEMS);
      expect(frequent[0]?.item.text).toBe('freq-7');
      expect(frequent[frequent.length - 1]?.item.text).toBe('freq-3');
      // Overflow frequent items (freq-2, freq-1) remain accessible in recent.
      expect(recent.map((m) => m.item.text)).toEqual([
        'recent-only-2',
        'recent-only-1',
        'freq-2',
        'freq-1',
      ]);
      // Every item appears at most once across all sections.
      const texts = matches.map((m) => m.item.text);
      expect(new Set(texts).size).toBe(texts.length);
    });

    it('matches multi-token queries and ranks by match tier, pinned, frecency, and recency', () => {
      const items: InputHistoryItem[] = [
        { text: '处理 CI 报错和评论', count: 5, lastUsedAt: NOW - 1000 },
        { text: 'ci 评论总结一下', count: 1, lastUsedAt: NOW - 2000 },
        { text: '看看 ci 评论', count: 1, lastUsedAt: NOW - 3000 },
        {
          text: '顺便看下 CI 和未解决评论',
          count: 1,
          lastUsedAt: NOW - 4000,
          pinned: true,
          pinnedAt: NOW - 4000,
        },
      ];

      const matches = rankInputHistoryMatches(items, 'ci 评论', { now: NOW });
      expect(matches.every((m) => m.section === 'search')).toBe(true);
      const expected = [
        'ci 评论总结一下', // tier 3: prefix match
        '看看 ci 评论', // tier 2: contiguous substring match
        '顺便看下 CI 和未解决评论', // tier 1 + pinned
        '处理 CI 报错和评论', // tier 1 + frequent
      ];
      expect(matches.map((m) => m.item.text)).toEqual(expected);

      // Collapsed whitespace (doubled spaces or tabs) must preserve tier ranking.
      expect(
        rankInputHistoryMatches(items, 'ci  评论', { now: NOW }).map(
          (m) => m.item.text,
        ),
      ).toEqual(expected);
      expect(
        rankInputHistoryMatches(items, 'ci\t评论', { now: NOW }).map(
          (m) => m.item.text,
        ),
      ).toEqual(expected);
    });

    it('hides unpinned bare slash commands when hideBareSlash is true while keeping parameterized and pinned ones', () => {
      const items: InputHistoryItem[] = [
        { text: '/help', count: 3, lastUsedAt: NOW - 3000 },
        {
          text: '/clear',
          count: 1,
          lastUsedAt: NOW - 2500,
          pinned: true,
          pinnedAt: NOW - 2500,
        },
        { text: '/review --effort high', count: 4, lastUsedAt: NOW - 2000 },
        { text: 'plain prompt', count: 1, lastUsedAt: NOW - 1000 },
      ];

      const matches = rankInputHistoryMatches(items, '', {
        hideBareSlash: true,
        now: NOW,
      });
      expect(matches.map((m) => m.item.text)).toEqual([
        '/clear',
        '/review --effort high',
        'plain prompt',
      ]);
    });
  });
});
