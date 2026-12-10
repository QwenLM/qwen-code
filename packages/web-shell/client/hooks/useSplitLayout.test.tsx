// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
import {
  reconcilePaneWeights,
  reorderPaneIds,
  resetPaneWeights,
  resizeAdjacentPanes,
  resolveEffectiveLayoutMode,
  resolveGridColumns,
  SPLIT_MIN_PANE_WIDTH_PX,
  SPLIT_MIN_WEIGHT_FLOOR,
  useSplitLayout,
  type UseSplitLayoutResult,
} from './useSplitLayout';

describe('useSplitLayout pure helpers', () => {
  it('resolves effective layout mode for solo, grid, and columns', () => {
    expect(resolveEffectiveLayoutMode('grid', 4, true)).toBe('solo');
    expect(resolveEffectiveLayoutMode('columns', 2, true)).toBe('solo');
    expect(resolveEffectiveLayoutMode('grid', 3, false)).toBe('grid');
    expect(resolveEffectiveLayoutMode('grid', 6, false)).toBe('grid');
    expect(resolveEffectiveLayoutMode('grid', 2, false)).toBe('columns');
    expect(resolveEffectiveLayoutMode('columns', 4, false)).toBe('columns');
  });

  it('picks 2 grid columns for 3-4 panes and 3 grid columns for 5-6 panes', () => {
    expect(resolveGridColumns(3)).toBe(2);
    expect(resolveGridColumns(4)).toBe(2);
    expect(resolveGridColumns(5)).toBe(3);
    expect(resolveGridColumns(6)).toBe(3);
  });

  it('reconciles weights smoothly on add/remove and sanitizes invalid values', () => {
    expect(reconcilePaneWeights([], { a: 2 })).toEqual({});

    const added = reconcilePaneWeights(['a', 'b', 'c'], { a: 1.5, b: 0.5 });
    expect(added.a).toBeCloseTo(1.5, 6);
    expect(added.b).toBeCloseTo(0.5, 6);
    expect(added.c).toBeCloseTo(1, 6);

    const removed = reconcilePaneWeights(['b', 'c'], added);
    expect(Object.keys(removed)).toEqual(['b', 'c']);
    expect(removed.b + removed.c).toBeCloseTo(2, 6);
    expect(removed.c / removed.b).toBeCloseTo(2, 6);

    const sanitized = reconcilePaneWeights(['a', 'b', 'c'], {
      a: Number.NaN,
      b: -5,
      c: Number.POSITIVE_INFINITY,
    });
    expect(sanitized).toEqual({ a: 1, b: 1, c: 1 });
  });

  it('resizes only adjacent panes and enforces min pane width without NaN or deadlock', () => {
    const base = { a: 1, b: 1, c: 1 };
    const resized = resizeAdjacentPanes({
      paneIds: ['a', 'b', 'c'],
      weights: base,
      leftIndex: 0,
      deltaPx: 120,
      containerWidth: 1220, // 1200 effective width after 2x10px dividers
    });
    expect(resized.c).toBeCloseTo(1, 6);
    expect(resized.a + resized.b).toBeCloseTo(2, 6);
    expect(resized.a).toBeGreaterThan(1);
    expect(resized.b).toBeLessThan(1);

    // Extreme rightward drag stops cleanly at right pane's minPaneWidth bound.
    const clampedRight = resizeAdjacentPanes({
      paneIds: ['a', 'b', 'c'],
      weights: base,
      leftIndex: 0,
      deltaPx: 5000,
      containerWidth: 1220,
    });
    const minWeight = (SPLIT_MIN_PANE_WIDTH_PX / 1200) * 3;
    expect(clampedRight.b).toBeCloseTo(minWeight, 6);
    expect(clampedRight.a).toBeCloseTo(2 - minWeight, 6);

    // Narrow viewport where container < panes * minPaneWidth still never NaNs
    // or inverts the clamp bounds.
    const narrow = resizeAdjacentPanes({
      paneIds: ['a', 'b', 'c'],
      weights: base,
      leftIndex: 1,
      deltaPx: -9999,
      containerWidth: 400,
    });
    expect(Number.isFinite(narrow.b)).toBe(true);
    expect(Number.isFinite(narrow.c)).toBe(true);
    expect(narrow.b).toBeGreaterThanOrEqual(SPLIT_MIN_WEIGHT_FLOOR);
    expect(narrow.c).toBeGreaterThanOrEqual(SPLIT_MIN_WEIGHT_FLOOR);
    expect(narrow.b + narrow.c).toBeCloseTo(2, 6);

    // Guard against invalid arguments.
    expect(
      resizeAdjacentPanes({
        paneIds: ['a', 'b'],
        weights: { a: 1.2, b: 0.8 },
        leftIndex: 1,
        deltaPx: 50,
        containerWidth: 1000,
      }),
    ).toEqual({ a: 1.2, b: 0.8 });
    expect(
      resizeAdjacentPanes({
        paneIds: ['a', 'b'],
        weights: { a: 1.2, b: 0.8 },
        leftIndex: 0,
        deltaPx: Number.NaN,
        containerWidth: 1000,
      }),
    ).toEqual({ a: 1.2, b: 0.8 });
  });

  it('reorders panes safely and keeps reference on no-op or out-of-bounds', () => {
    const ids = ['a', 'b', 'c'];
    expect(reorderPaneIds(ids, 0, 2)).toEqual(['b', 'c', 'a']);
    expect(reorderPaneIds(ids, 2, 0)).toEqual(['c', 'a', 'b']);
    expect(reorderPaneIds(ids, 1, 1)).toBe(ids);
    expect(reorderPaneIds(ids, -1, 1)).toBe(ids);
    expect(reorderPaneIds(ids, 0, 5)).toBe(ids);
  });

  it('resets all pane weights to 1', () => {
    expect(resetPaneWeights(['a', 'b', 'c'])).toEqual({ a: 1, b: 1, c: 1 });
  });
});

describe('useSplitLayout hook', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    sessionStorage.clear();
  });

  function mountHook(paneIds: string[]): {
    latest: () => UseSplitLayoutResult;
    rerender: (next: string[]) => void;
  } {
    let latest!: UseSplitLayoutResult;
    function Harness({ ids }: { ids: string[] }) {
      latest = useSplitLayout(ids);
      return null;
    }
    act(() => root.render(<Harness ids={paneIds} />));
    return {
      latest: () => latest,
      rerender: (next: string[]) =>
        act(() => root.render(<Harness ids={next} />)),
    };
  }

  it('persists layout mode to sessionStorage and restores on remount', () => {
    const first = mountHook(['s1', 's2', 's3']);
    expect(first.latest().layoutMode).toBe('columns');
    act(() => first.latest().setLayoutMode('grid'));
    expect(first.latest().layoutMode).toBe('grid');

    act(() => root.unmount());
    root = createRoot(container);
    const second = mountHook(['s1', 's2', 's3']);
    expect(second.latest().layoutMode).toBe('grid');
  });

  it('tracks drag resize from start snapshot without bounce-back drift and resets cleanly', () => {
    const hook = mountHook(['s1', 's2']);
    act(() => {
      hook.latest().beginResize();
      hook.latest().resizeFromStart(0, 200, 1010);
    });
    const widened = hook.latest().weights;
    expect(widened.s1).toBeGreaterThan(1);
    expect(widened.s2).toBeLessThan(1);

    // Dragging back to delta 0 restores exact start weights (no drift).
    act(() => {
      hook.latest().resizeFromStart(0, 0, 1010);
      hook.latest().endResize();
    });
    expect(hook.latest().weights.s1).toBeCloseTo(1, 6);
    expect(hook.latest().weights.s2).toBeCloseTo(1, 6);

    act(() => hook.latest().nudgeDivider(0, 1, 1010));
    expect(hook.latest().weights.s1).toBeGreaterThan(1);

    act(() => hook.latest().resetWeights());
    expect(hook.latest().weights).toEqual({ s1: 1, s2: 1 });
  });
});
