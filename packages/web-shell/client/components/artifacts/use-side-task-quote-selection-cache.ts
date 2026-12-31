/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState } from 'react';
import type { SideTaskQuoteSelection } from '../reply-quote-bridge';

interface SideTaskTabLike {
  kind: string;
  id: string;
  parentSessionId?: string;
  workspaceCwd?: string;
}

export function getSideTaskQuoteSelectionCacheKey(
  activeTab: SideTaskTabLike | undefined,
  workspaceCwd: string | undefined,
): string | undefined {
  if (activeTab?.kind !== 'side_task' || !activeTab.parentSessionId) {
    return undefined;
  }
  return `${activeTab.parentSessionId}:${activeTab.id}:${workspaceCwd ?? ''}:${activeTab.workspaceCwd ?? ''}`;
}

export function useSideTaskQuoteSelectionCache(
  activeTab: SideTaskTabLike | undefined,
  currentSessionId: string | undefined,
  workspaceCwd: string | undefined,
): {
  initialSelectedQuotes?: readonly SideTaskQuoteSelection[];
  onSelectedQuotesChange: (quotes: readonly SideTaskQuoteSelection[]) => void;
} {
  const [selections, setSelections] = useState<
    Readonly<Record<string, readonly SideTaskQuoteSelection[]>>
  >({});
  const cacheKey = getSideTaskQuoteSelectionCacheKey(activeTab, workspaceCwd);
  useEffect(() => {
    setSelections((current) =>
      Object.keys(current).length === 0 ? current : {},
    );
  }, [currentSessionId, workspaceCwd]);
  const onSelectedQuotesChange = useCallback(
    (quotes: readonly SideTaskQuoteSelection[]) => {
      if (!cacheKey) return;
      setSelections((current) => {
        const existing = current[cacheKey];
        if (quotes.length === 0) {
          if (!existing) return current;
          const next = { ...current };
          delete next[cacheKey];
          return next;
        }
        if (existing === quotes) return current;
        return { ...current, [cacheKey]: quotes };
      });
    },
    [cacheKey],
  );
  return {
    initialSelectedQuotes: cacheKey ? selections[cacheKey] : undefined,
    onSelectedQuotesChange,
  };
}
