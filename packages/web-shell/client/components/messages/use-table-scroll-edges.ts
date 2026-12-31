/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

export const SCROLL_EDGE_EPSILON_PX = 1;

export interface TableScrollEdges {
  canScrollStart: boolean;
  canScrollEnd: boolean;
}

export interface TableScrollEdgeMetrics {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  isRtl: boolean;
}

const EMPTY_EDGES: TableScrollEdges = {
  canScrollStart: false,
  canScrollEnd: false,
};

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function computeTableScrollEdges({
  scrollLeft,
  scrollWidth,
  clientWidth,
  isRtl,
}: TableScrollEdgeMetrics): TableScrollEdges {
  const maxScroll = scrollWidth - clientWidth;
  if (
    !Number.isFinite(maxScroll) ||
    !Number.isFinite(scrollLeft) ||
    maxScroll <= SCROLL_EDGE_EPSILON_PX
  ) {
    return EMPTY_EDGES;
  }
  // Modern CSSOM RTL scrollers start at 0 (inline-start / physical right) and
  // scroll negative toward -maxScroll (inline-end / physical left).
  const offsetFromStart = Math.min(
    maxScroll,
    Math.max(0, isRtl ? Math.abs(scrollLeft) : scrollLeft),
  );
  return {
    canScrollStart: offsetFromStart > SCROLL_EDGE_EPSILON_PX,
    canScrollEnd: maxScroll - offsetFromStart > SCROLL_EDGE_EPSILON_PX,
  };
}

export function useTableScrollEdges(
  scroller: HTMLDivElement | null,
  isRtl: boolean,
  layoutKey: string,
): TableScrollEdges {
  const [edges, setEdges] = useState<TableScrollEdges>(EMPTY_EDGES);
  const isRtlRef = useRef(isRtl);
  isRtlRef.current = isRtl;

  const update = useCallback(() => {
    if (!scroller) {
      setEdges((current) =>
        current.canScrollStart || current.canScrollEnd ? EMPTY_EDGES : current,
      );
      return;
    }
    const next = computeTableScrollEdges({
      scrollLeft: scroller.scrollLeft,
      scrollWidth: scroller.scrollWidth,
      clientWidth: scroller.clientWidth,
      isRtl: isRtlRef.current,
    });
    setEdges((current) =>
      current.canScrollStart === next.canScrollStart &&
      current.canScrollEnd === next.canScrollEnd
        ? current
        : next,
    );
  }, [scroller]);

  useIsomorphicLayoutEffect(() => {
    update();
  }, [isRtl, layoutKey, update]);

  useIsomorphicLayoutEffect(() => {
    if (!scroller) return;

    scroller.addEventListener('scroll', update, { passive: true });

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => {
        scroller.removeEventListener('scroll', update);
        window.removeEventListener('resize', update);
      };
    }

    const observer = new ResizeObserver(update);
    // Observe the outer frame and inner table rather than `scroller` directly
    // so pane-resize and table-width changes recompute without disturbing the
    // frozen-column scroller observer contract.
    const viewport = scroller.parentElement;
    if (viewport) {
      observer.observe(viewport);
    }
    const table = scroller.firstElementChild;
    if (table instanceof Element) {
      observer.observe(table);
    }

    return () => {
      scroller.removeEventListener('scroll', update);
      observer.disconnect();
    };
  }, [scroller, update]);

  return edges;
}
