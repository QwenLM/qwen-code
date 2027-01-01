/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EventInboxItem } from './event-inbox-types';

export interface MergedCleanupPartition {
  primaryItems: EventInboxItem[];
  mergedCleanupItems: EventInboxItem[];
}

export interface MergedCleanupGroupSummary {
  totalCount: number;
  ackableItems: EventInboxItem[];
  archivableItems: EventInboxItem[];
}

export function partitionMergedCleanupItems(
  items: readonly EventInboxItem[],
  options?: { isResolvedTab?: boolean },
): MergedCleanupPartition {
  if (options?.isResolvedTab) {
    return {
      primaryItems: [...items],
      mergedCleanupItems: [],
    };
  }
  const primaryItems: EventInboxItem[] = [];
  const mergedCleanupItems: EventInboxItem[] = [];
  for (const item of items) {
    if (item.kind === 'pr_merged_cleanup') {
      mergedCleanupItems.push(item);
    } else {
      primaryItems.push(item);
    }
  }
  return { primaryItems, mergedCleanupItems };
}

export function shouldDefaultCollapseMergedCleanup(
  partition: Pick<
    MergedCleanupPartition,
    'primaryItems' | 'mergedCleanupItems'
  >,
): boolean {
  return (
    partition.primaryItems.length > 0 && partition.mergedCleanupItems.length > 0
  );
}

export function resolveMergedCleanupExpanded(
  partition: Pick<
    MergedCleanupPartition,
    'primaryItems' | 'mergedCleanupItems'
  >,
  userExpanded: boolean | null,
): boolean {
  if (partition.mergedCleanupItems.length === 0) return false;
  if (userExpanded !== null) return userExpanded;
  return !shouldDefaultCollapseMergedCleanup(partition);
}

export function summarizeMergedCleanupGroup(
  mergedCleanupItems: readonly EventInboxItem[],
  canArchiveItem?: (item: EventInboxItem) => boolean,
): MergedCleanupGroupSummary {
  const ackableItems: EventInboxItem[] = [];
  const archivableItems: EventInboxItem[] = [];
  for (const item of mergedCleanupItems) {
    if (item.ackable) ackableItems.push(item);
    if (canArchiveItem?.(item)) archivableItems.push(item);
  }
  return {
    totalCount: mergedCleanupItems.length,
    ackableItems,
    archivableItems,
  };
}
