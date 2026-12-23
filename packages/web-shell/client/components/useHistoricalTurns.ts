/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useMemo, useRef } from 'react';

interface HistoricalTurns {
  promptKeys: Map<string, object>;
  expanded: Set<string>;
  edges: Set<string>;
}

// A timeline page can append new rows and evict old ones in the same commit.
// Keep the original fold decision and prompt measurement for retained turns.
// Only the current edges have potentially incomplete metrics.
export function useHistoricalTurns(turns?: ReadonlyMap<string, number>) {
  const committed = useRef<HistoricalTurns | undefined>(undefined);
  const current = useMemo(() => {
    if (!turns) return undefined;
    const previous = committed.current;
    const promptKeys = new Map<string, object>();
    const expanded = new Set<string>();
    const edges = new Set<string>();
    for (const [id, index] of turns) {
      const key = previous?.promptKeys.get(id);
      promptKeys.set(id, key ?? {});
      const edge = index === 0 || index === turns.size - 1;
      if (edge) edges.add(id);
      if (key ? previous?.expanded.has(id) : edge) expanded.add(id);
    }
    return { promptKeys, expanded, edges };
  }, [turns]);
  useLayoutEffect(() => {
    committed.current = current;
  }, [current]);
  return current;
}
