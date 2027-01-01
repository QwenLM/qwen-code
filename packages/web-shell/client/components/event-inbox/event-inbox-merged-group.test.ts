/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  partitionMergedCleanupItems,
  resolveMergedCleanupExpanded,
  shouldDefaultCollapseMergedCleanup,
  summarizeMergedCleanupGroup,
} from './event-inbox-merged-group';
import type { EventInboxItem, EventInboxKind } from './event-inbox-types';

function makeItem(
  id: string,
  kind: EventInboxKind,
  overrides: Partial<EventInboxItem> = {},
): EventInboxItem {
  return {
    id,
    entityKey: `ws:/repo\0${id}`,
    kind,
    severity: kind === 'pr_merged_cleanup' ? 'p2' : 'p1',
    inInbox: true,
    ackable: true,
    fingerprint: `fp:${id}`,
    occurredAt: 1_700_000_000_000,
    isLiveEdge: false,
    occurrences: 1,
    ...overrides,
  };
}

describe('event-inbox-merged-group', () => {
  it('partitions pr_merged_cleanup separately from primary items while preserving order', () => {
    const items = [
      makeItem('a', 'pr_attention'),
      makeItem('m1', 'pr_merged_cleanup'),
      makeItem('b', 'pr_ready_to_merge'),
      makeItem('m2', 'pr_merged_cleanup'),
    ];
    const partition = partitionMergedCleanupItems(items);
    expect(partition.primaryItems.map((i) => i.id)).toEqual(['a', 'b']);
    expect(partition.mergedCleanupItems.map((i) => i.id)).toEqual(['m1', 'm2']);
  });

  it('keeps resolved tab items flat without folding pr_merged_cleanup', () => {
    const items = [
      makeItem('a', 'turn_errored'),
      makeItem('m1', 'pr_merged_cleanup'),
    ];
    const partition = partitionMergedCleanupItems(items, {
      isResolvedTab: true,
    });
    expect(partition.primaryItems.map((i) => i.id)).toEqual(['a', 'm1']);
    expect(partition.mergedCleanupItems).toEqual([]);
  });

  it('collapses by default only when both primary and merged cleanup items exist, and auto-expands merged-only lists', () => {
    const mixed = partitionMergedCleanupItems([
      makeItem('a', 'pr_ready_to_merge'),
      makeItem('m1', 'pr_merged_cleanup'),
    ]);
    expect(shouldDefaultCollapseMergedCleanup(mixed)).toBe(true);
    expect(resolveMergedCleanupExpanded(mixed, null)).toBe(false);
    expect(resolveMergedCleanupExpanded(mixed, true)).toBe(true);
    expect(resolveMergedCleanupExpanded(mixed, false)).toBe(false);

    const mergedOnly = partitionMergedCleanupItems([
      makeItem('m1', 'pr_merged_cleanup'),
      makeItem('m2', 'pr_merged_cleanup'),
    ]);
    expect(shouldDefaultCollapseMergedCleanup(mergedOnly)).toBe(false);
    expect(resolveMergedCleanupExpanded(mergedOnly, null)).toBe(true);
    expect(resolveMergedCleanupExpanded(mergedOnly, false)).toBe(false);

    const primaryOnly = partitionMergedCleanupItems([
      makeItem('a', 'pr_attention'),
    ]);
    expect(shouldDefaultCollapseMergedCleanup(primaryOnly)).toBe(false);
    expect(resolveMergedCleanupExpanded(primaryOnly, null)).toBe(false);
    expect(resolveMergedCleanupExpanded(primaryOnly, true)).toBe(false);
  });

  it('summarizes ackable and archivable subsets for merged cleanup items', () => {
    const items = [
      makeItem('m1', 'pr_merged_cleanup', { ackable: true }),
      makeItem('m2', 'pr_merged_cleanup', { ackable: false }),
      makeItem('m3', 'pr_merged_cleanup', { ackable: true }),
    ];
    const summary = summarizeMergedCleanupGroup(
      items,
      (item) => item.id !== 'm2',
    );
    expect(summary.totalCount).toBe(3);
    expect(summary.ackableItems.map((i) => i.id)).toEqual(['m1', 'm3']);
    expect(summary.archivableItems.map((i) => i.id)).toEqual(['m1', 'm3']);
  });
});
