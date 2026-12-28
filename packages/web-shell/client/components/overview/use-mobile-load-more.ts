/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getSessionIdentity, type OverviewDisplayRow } from './overview-model';

export const OVERVIEW_DEFAULT_PAGE_SIZE = 50;
export const OVERVIEW_PAGE_SIZES = [10, 50, 100] as const;
const PAGE_SIZE_STORAGE_KEY = 'qwen-web-shell-session-overview-page-size';

export function readOverviewPageSize(): number {
  if (typeof window === 'undefined') return OVERVIEW_DEFAULT_PAGE_SIZE;
  try {
    const stored = Number(window.localStorage.getItem(PAGE_SIZE_STORAGE_KEY));
    return stored === 10 || stored === 50 || stored === 100
      ? stored
      : OVERVIEW_DEFAULT_PAGE_SIZE;
  } catch {
    return OVERVIEW_DEFAULT_PAGE_SIZE;
  }
}

export function writeOverviewPageSize(pageSize: number): void {
  try {
    window.localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(pageSize));
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
  }
}

export interface MobileLoadedRange {
  readonly visibleCount: number;
  readonly remainingCount: number;
  readonly nextBatchCount: number;
  readonly maxPages: number;
}

export function computeMobileLoadedRange(
  totalRows: number,
  pageSize: number,
  loadedPages: number,
): MobileLoadedRange {
  const safeTotal = Math.max(0, Math.floor(totalRows));
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const maxPages = Math.max(1, Math.ceil(safeTotal / safePageSize));
  const clampedPages = Math.min(maxPages, Math.max(1, Math.floor(loadedPages)));
  const visibleCount = Math.min(safeTotal, clampedPages * safePageSize);
  const remainingCount = Math.max(0, safeTotal - visibleCount);
  const nextBatchCount = Math.min(safePageSize, remainingCount);
  return {
    visibleCount,
    remainingCount,
    nextBatchCount,
    maxPages,
  };
}

export function requiredPagesForRowIndex(
  rowIndex: number,
  pageSize: number,
): number {
  if (rowIndex < 0) return 1;
  const safePageSize = Math.max(1, Math.floor(pageSize));
  return Math.floor(rowIndex / safePageSize) + 1;
}

export interface UseMobileLoadMoreOptions {
  readonly enabled: boolean;
  readonly displayRows: readonly OverviewDisplayRow[];
  readonly pageSize: number;
  readonly activeIdentity: string | null;
  readonly excludedWorkspaceCwds: ReadonlySet<string>;
  readonly groupByParent: boolean;
  readonly groupByStack?: boolean;
  readonly stackOnly?: boolean;
  readonly searchQuery: string;
  readonly statusFilter: string;
  readonly triageFilter: string | null;
  readonly model: string;
  readonly channel: string;
}

export interface UseMobileLoadMoreResult extends MobileLoadedRange {
  readonly loadedPages: number;
  readonly hasMore: boolean;
  readonly loadMore: () => void;
  readonly reset: () => void;
}

export function useMobileLoadMore({
  enabled,
  displayRows,
  pageSize,
  activeIdentity,
  excludedWorkspaceCwds,
  groupByParent,
  groupByStack = false,
  stackOnly = false,
  searchQuery,
  statusFilter,
  triageFilter,
  model,
  channel,
}: UseMobileLoadMoreOptions): UseMobileLoadMoreResult {
  const [loadedPages, setLoadedPages] = useState(1);
  const effectiveLoadedPagesRef = useRef(1);
  const hasMountedRef = useRef(false);

  useLayoutEffect(() => {
    effectiveLoadedPagesRef.current = loadedPages;
  });

  useLayoutEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      return;
    }
    effectiveLoadedPagesRef.current = 1;
    setLoadedPages((current) => (current === 1 ? current : 1));
  }, [
    excludedWorkspaceCwds,
    groupByParent,
    groupByStack,
    stackOnly,
    searchQuery,
    statusFilter,
    triageFilter,
    model,
    channel,
    pageSize,
  ]);

  useLayoutEffect(() => {
    const safePageSize = Math.max(1, Math.floor(pageSize));
    const maxPages = Math.max(1, Math.ceil(displayRows.length / safePageSize));
    effectiveLoadedPagesRef.current = Math.min(
      Math.max(1, Math.floor(effectiveLoadedPagesRef.current)),
      maxPages,
    );
    setLoadedPages((current) => (current <= maxPages ? current : maxPages));
  }, [displayRows.length, pageSize]);

  useLayoutEffect(() => {
    if (!enabled || !activeIdentity) return;
    const activeIndex = displayRows.findIndex(
      (row) => getSessionIdentity(row.card) === activeIdentity,
    );
    if (activeIndex < 0) return;
    const needed = requiredPagesForRowIndex(activeIndex, pageSize);
    if (needed > effectiveLoadedPagesRef.current) {
      effectiveLoadedPagesRef.current = needed;
      setLoadedPages((current) => (current >= needed ? current : needed));
    }
  }, [activeIdentity, displayRows, enabled, pageSize]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const safePageSize = Math.max(1, Math.floor(pageSize));
    const loadedVisibleCount = Math.min(
      displayRows.length,
      Math.max(1, Math.floor(effectiveLoadedPagesRef.current)) * safePageSize,
    );
    let lastRequiredIndex = -1;
    for (let index = 0; index < loadedVisibleCount; index += 1) {
      const row = displayRows[index]!;
      if (row.depth !== 0 || !row.isExpanded) continue;
      let end = index;
      while (
        end + 1 < displayRows.length &&
        (displayRows[end + 1]?.depth ?? 0) > 0
      ) {
        end += 1;
      }
      if (end > lastRequiredIndex) lastRequiredIndex = end;
    }
    if (lastRequiredIndex < 0) return;
    const needed = requiredPagesForRowIndex(lastRequiredIndex, pageSize);
    if (needed > effectiveLoadedPagesRef.current) {
      effectiveLoadedPagesRef.current = needed;
      setLoadedPages((current) => (current >= needed ? current : needed));
    }
  }, [displayRows, enabled, loadedPages, pageSize]);

  const range = useMemo(
    () => computeMobileLoadedRange(displayRows.length, pageSize, loadedPages),
    [displayRows.length, loadedPages, pageSize],
  );

  const loadMore = useCallback(() => {
    setLoadedPages((current) => Math.min(range.maxPages, current + 1));
  }, [range.maxPages]);

  const reset = useCallback(() => {
    setLoadedPages((current) => (current === 1 ? current : 1));
  }, []);

  return {
    ...range,
    loadedPages,
    hasMore: range.remainingCount > 0,
    loadMore,
    reset,
  };
}
