/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';

export const OVERVIEW_ROW_ORDER_SETTLE_MS = 600;

export function stabilizeRowOrder<T extends { id: string }>(
  rows: readonly T[],
  frozenOrderIds: readonly string[] | null,
): T[] {
  if (frozenOrderIds === null) return [...rows];
  const frozenIndex = new Map(
    frozenOrderIds.map((id, index) => [id, index] as const),
  );
  const retained: Array<{ row: T; index: number }> = [];
  const appended: T[] = [];
  for (const row of rows) {
    const index = frozenIndex.get(row.id);
    if (index === undefined) {
      appended.push(row);
    } else {
      retained.push({ row, index });
    }
  }
  retained.sort((left, right) => left.index - right.index);
  return [...retained.map((entry) => entry.row), ...appended];
}

const INTERACTION_EVENTS = [
  'touchstart',
  'touchend',
  'touchcancel',
  'pointerdown',
  'pointerup',
  'pointercancel',
] as const;

export function useStableMobileRowOrder<T extends { id: string }>(
  rows: readonly T[],
): {
  orderedRows: readonly T[];
  listRef: RefObject<HTMLUListElement | null>;
  releaseOrderFreeze: () => void;
} {
  const listRef = useRef<HTMLUListElement | null>(null);
  const rowsRef = useRef(rows);
  const frozenIdsRef = useRef<readonly string[] | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const [frozenOrderIds, setFrozenOrderIds] = useState<
    readonly string[] | null
  >(null);

  useLayoutEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  const interact = useCallback(() => {
    if (frozenIdsRef.current === null) {
      const snapshot = rowsRef.current.map((row) => row.id);
      frozenIdsRef.current = snapshot;
      setFrozenOrderIds(snapshot);
    }
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
    }
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null;
      frozenIdsRef.current = null;
      setFrozenOrderIds(null);
    }, OVERVIEW_ROW_ORDER_SETTLE_MS);
  }, []);

  const releaseOrderFreeze = useCallback(() => {
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    frozenIdsRef.current = null;
    setFrozenOrderIds(null);
  }, []);

  useEffect(
    () => () => {
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    },
    [],
  );

  const hasRows = rows.length > 0;
  useEffect(() => {
    if (!hasRows || typeof document === 'undefined') return undefined;
    const list = listRef.current;
    if (!list) return undefined;
    const handleInteraction = () => interact();
    for (const eventName of INTERACTION_EVENTS) {
      list.addEventListener(eventName, handleInteraction, { passive: true });
    }
    const handleScroll = (event: Event) => {
      const currentList = listRef.current;
      if (!currentList) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (target.contains(currentList)) interact();
    };
    document.addEventListener('scroll', handleScroll, {
      capture: true,
      passive: true,
    });
    return () => {
      for (const eventName of INTERACTION_EVENTS) {
        list.removeEventListener(eventName, handleInteraction);
      }
      document.removeEventListener('scroll', handleScroll, { capture: true });
    };
  }, [hasRows, interact]);

  const orderedRows = useMemo(
    () => stabilizeRowOrder(rows, frozenOrderIds),
    [rows, frozenOrderIds],
  );

  return { orderedRows, listRef, releaseOrderFreeze };
}
