/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SideTaskQuoteSelection } from '../reply-quote-bridge';

export interface SideTaskQuoteTabLike {
  kind: string;
  id: string;
  sessionId?: string;
  parentSessionId?: string;
  workspaceCwd?: string;
}

export function getSideTaskQuoteSelectionCacheKey(
  activeTab: SideTaskQuoteTabLike | undefined,
  workspaceCwd: string | undefined,
): string | undefined {
  if (activeTab?.kind !== 'side_task' || !activeTab.parentSessionId) {
    return undefined;
  }
  return `${activeTab.parentSessionId}:${activeTab.sessionId ?? ''}:${activeTab.id}:${workspaceCwd ?? ''}:${activeTab.workspaceCwd ?? ''}`;
}

export function useSideTaskQuoteSelectionCache(
  tabs: readonly SideTaskQuoteTabLike[],
  activeTabId: string | null | undefined,
  currentSessionId: string | undefined,
  workspaceCwd: string | undefined,
): {
  initialSelectedQuotes?: readonly SideTaskQuoteSelection[];
  onSelectedQuotesChange: (quotes: readonly SideTaskQuoteSelection[]) => void;
} {
  const [selections, setSelections] = useState<
    Readonly<Record<string, readonly SideTaskQuoteSelection[]>>
  >({});
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  const activeCacheKey = getSideTaskQuoteSelectionCacheKey(
    activeTab,
    workspaceCwd,
  );
  const sideTaskKeysSignature = tabs
    .filter((tab) => tab.kind === 'side_task')
    .map((tab) => getSideTaskQuoteSelectionCacheKey(tab, workspaceCwd))
    .filter((key): key is string => key !== undefined)
    .sort()
    .join('\n');
  const previousActiveSideTaskKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    setSelections((current) =>
      Object.keys(current).length === 0 ? current : {},
    );
  }, [currentSessionId, workspaceCwd]);

  useEffect(() => {
    if (!activeCacheKey) return;
    const previousKey = previousActiveSideTaskKeyRef.current;
    previousActiveSideTaskKeyRef.current = activeCacheKey;
    if (previousKey !== undefined && previousKey !== activeCacheKey) {
      setSelections((current) =>
        Object.keys(current).length === 0 ? current : {},
      );
    }
  }, [activeCacheKey]);

  useEffect(() => {
    const validKeys = new Set(
      sideTaskKeysSignature ? sideTaskKeysSignature.split('\n') : [],
    );
    setSelections((current) => {
      const entries = Object.entries(current);
      if (entries.every(([key]) => validKeys.has(key))) return current;
      return Object.fromEntries(entries.filter(([key]) => validKeys.has(key)));
    });
  }, [sideTaskKeysSignature]);

  const onSelectedQuotesChange = useCallback(
    (quotes: readonly SideTaskQuoteSelection[]) => {
      if (!activeCacheKey) return;
      setSelections((current) => {
        const existing = current[activeCacheKey];
        if (quotes.length === 0) {
          if (!existing) return current;
          const next = { ...current };
          delete next[activeCacheKey];
          return next;
        }
        if (existing === quotes) return current;
        return { ...current, [activeCacheKey]: quotes };
      });
    },
    [activeCacheKey],
  );
  return {
    initialSelectedQuotes: activeCacheKey
      ? selections[activeCacheKey]
      : undefined,
    onSelectedQuotesChange,
  };
}
