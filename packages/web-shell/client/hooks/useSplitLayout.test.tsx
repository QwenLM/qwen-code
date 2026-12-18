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
  enforcePaneWidthFloor,
  reconcilePaneWeights,
  reorderPaneIds,
  resetPaneWeights,
  resizeAdjacentPanes,
  resizePairToExtreme,
  resolveEffectiveLayoutMode,
  resolveGridColumns,
  SPLIT_DIVIDER_WIDTH_PX,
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
    const negativeWithPositive = reconcilePaneWeights(['a', 'b'], {
      a: -1,
      b: 3,
    });
    expect(negativeWithPositive.a).toBeCloseTo(0.5, 6);
    expect(negativeWithPositive.b).toBeCloseTo(1.5, 6);
  });

  it('resizes only adjacent panes, enforces min pane width, and preserves ratios when viewport is too narrow', () => {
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

    // Narrow viewport where container cannot fit 2 min-width panes preserves the
    // user's tuned ratio instead of snapping to 50/50 or producing NaN.
    const tuned = { a: 1.5, b: 0.5 };
    const narrowSmallDrag = resizeAdjacentPanes({
      paneIds: ['a', 'b'],
      weights: tuned,
      leftIndex: 0,
      deltaPx: 1,
      containerWidth: 600,
    });
    expect(narrowSmallDrag).toEqual(tuned);
    const narrowHugeDrag = resizeAdjacentPanes({
      paneIds: ['a', 'b'],
      weights: tuned,
      leftIndex: 0,
      deltaPx: -9999,
      containerWidth: 400,
    });
    expect(narrowHugeDrag).toEqual(tuned);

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

  it('jumps only the targeted pair to its min/max legal width via resizePairToExtreme', () => {
    const weights = { a: 1, b: 1, c: 1 };
    const minResult = resizePairToExtreme({
      paneIds: ['a', 'b', 'c'],
      weights,
      leftIndex: 0,
      extreme: 'min',
      containerWidth: 1220,
    });
    const minWeight = (SPLIT_MIN_PANE_WIDTH_PX / 1200) * 3;
    expect(minResult.a).toBeCloseTo(minWeight, 6);
    expect(minResult.b).toBeCloseTo(2 - minWeight, 6);
    expect(minResult.c).toBeCloseTo(1, 6);

    const maxResult = resizePairToExtreme({
      paneIds: ['a', 'b', 'c'],
      weights,
      leftIndex: 0,
      extreme: 'max',
      containerWidth: 1220,
    });
    expect(maxResult.a).toBeCloseTo(2 - minWeight, 6);
    expect(maxResult.b).toBeCloseTo(minWeight, 6);
    expect(maxResult.c).toBeCloseTo(1, 6);

    // Preserves tuned ratio on narrow viewports where minBound >= pairSum / 2.
    expect(
      resizePairToExtreme({
        paneIds: ['a', 'b'],
        weights: { a: 1.5, b: 0.5 },
        leftIndex: 0,
        extreme: 'min',
        containerWidth: 600,
      }),
    ).toEqual({ a: 1.5, b: 0.5 });
  });

  it('reorders panes safely and keeps reference on no-op or out-of-bounds', () => {
    const ids = ['a', 'b', 'c'];
    expect(reorderPaneIds(ids, 0, 2)).toEqual(['b', 'c', 'a']);
    expect(reorderPaneIds(ids, 2, 0)).toEqual(['c', 'a', 'b']);
    expect(reorderPaneIds(ids, 1, 1)).toBe(ids);
    expect(reorderPaneIds(ids, -1, 1)).toBe(ids);
    expect(reorderPaneIds(ids, 0, 5)).toBe(ids);
  });

  it('re-floors a low-weight survivor without flattening the tuned ratio', () => {
    const floored = enforcePaneWidthFloor({
      paneIds: ['s1', 's3'],
      weights: { s1: 0.1, s3: 1.54 },
      containerWidth: 1000,
    });
    const effectiveWidth = 1000 - SPLIT_DIVIDER_WIDTH_PX;
    const minimum = (300 / effectiveWidth) * 2;
    expect((floored.s1! / 2) * effectiveWidth).toBeCloseTo(300, 6);
    expect(floored.s1).toBeCloseTo(minimum, 6);
    // Above-floor panes give up share proportionally, not all to the default 1.
    expect(floored.s3).toBeGreaterThan(1);
    expect(Object.values(floored).reduce((a, b) => a + b, 0)).toBeCloseTo(2, 6);
  });

  it('enforces the gesture weight floor on ultra-wide rows after removal', () => {
    const floored = enforcePaneWidthFloor({
      paneIds: ['a', 'b'],
      weights: { a: 0.05, b: 0.95 },
      containerWidth: 10000,
    });
    expect(floored.a).toBeCloseTo(SPLIT_MIN_WEIGHT_FLOOR, 6);
    expect(floored.b).toBeCloseTo(1.8, 6);
  });

  it('resets all pane weights to 1', () => {
    expect(resetPaneWeights(['a', 'b', 'c'])).toEqual({ a: 1, b: 1, c: 1 });
  });
  it('applies the shared weight floor on ultra-wide rows', () => {
    const resized = resizeAdjacentPanes({
      paneIds: ['a', 'b'],
      weights: {},
      leftIndex: 0,
      deltaPx: -5000,
      containerWidth: 4000,
    });
    expect(resized.a).toBeCloseTo(SPLIT_MIN_WEIGHT_FLOOR, 10);
    expect(resized.b).toBeCloseTo(2 - SPLIT_MIN_WEIGHT_FLOOR, 10);
    const extreme = resizePairToExtreme({
      paneIds: ['a', 'b'],
      weights: {},
      leftIndex: 0,
      extreme: 'min',
      containerWidth: 4000,
    });
    expect(extreme.a).toBeCloseTo(SPLIT_MIN_WEIGHT_FLOOR, 10);
  });
});

describe('useSplitLayout hook', () => {
  const availableWidth = 1180 - 2 * SPLIT_DIVIDER_WIDTH_PX;
  const shrunkenWidth = 1000 - 2 * SPLIT_DIVIDER_WIDTH_PX;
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

  function mountHook(
    paneIds: string[],
    readWidth?: () => number | undefined,
    renderedPaneWidths?: readonly number[],
    isMaximized = false,
  ): {
    latest: () => UseSplitLayoutResult;
    rerender: (
      next: string[],
      nextWidths?: readonly number[],
      nextMaximized?: boolean,
    ) => void;
  } {
    let latest!: UseSplitLayoutResult;
    function Harness({
      ids,
      widths,
      maximized,
    }: {
      ids: string[];
      widths?: readonly number[];
      maximized: boolean;
    }) {
      latest = useSplitLayout(ids, readWidth, widths, maximized);
      return null;
    }
    act(() =>
      root.render(
        <Harness
          ids={paneIds}
          widths={renderedPaneWidths}
          maximized={isMaximized}
        />,
      ),
    );
    return {
      latest: () => latest,
      rerender: (
        next,
        nextWidths = renderedPaneWidths,
        nextMaximized = isMaximized,
      ) =>
        act(() =>
          root.render(
            <Harness
              ids={next}
              widths={nextWidths}
              maximized={nextMaximized}
            />,
          ),
        ),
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

  it('tracks drag resize from start snapshot, isolates concurrent dividers via resize tokens, and supports extreme jump + reset', () => {
    const hook = mountHook(['s1', 's2', 's3']);
    let token: number | null = null;
    act(() => {
      token = hook.latest().beginResize();
      expect(token).toBeTypeOf('number');
      // Second divider cannot acquire the lock while the first drag is active.
      expect(hook.latest().beginResize()).toBeNull();
      hook.latest().resizeFromStart(0, 120, 1220, token!);
      // Stale or mismatched token is ignored.
      hook.latest().resizeFromStart(1, 200, 1220, token! + 99);
    });
    const widened = hook.latest().weights;
    expect(widened.s1).toBeGreaterThan(1);
    expect(widened.s2).toBeLessThan(1);
    expect(widened.s3).toBeCloseTo(1, 6);

    // Dragging back to delta 0 restores exact start weights (no drift).
    act(() => {
      hook.latest().resizeFromStart(0, 0, 1220, token!);
      hook.latest().endResize(token! + 99); // ignored: wrong token
      expect(hook.latest().beginResize()).toBeNull(); // still locked
      hook.latest().endResize(token!);
    });
    expect(hook.latest().weights.s1).toBeCloseTo(1, 6);
    expect(hook.latest().weights.s2).toBeCloseTo(1, 6);

    // Lock is cleanly released even if paneIds shrank mid-drag (index shift).
    let token2: number | null = null;
    act(() => {
      token2 = hook.latest().beginResize();
      expect(token2).toBeTypeOf('number');
    });
    hook.rerender(['s2', 's3']);
    act(() => {
      hook.latest().endResize(token2!);
    });
    let token3: number | null = null;
    act(() => {
      token3 = hook.latest().beginResize();
      expect(token3).toBeTypeOf('number');
      hook.latest().endResize(token3!);
    });

    hook.rerender(['s1', 's2', 's3']);
    act(() => hook.latest().nudgeDivider(0, 1, 1220));
    expect(hook.latest().weights.s1).toBeGreaterThan(1);

    act(() => hook.latest().jumpDividerExtreme(0, 'min', 1220));
    expect(hook.latest().weights.s1).toBeLessThan(1);
    expect(hook.latest().weights.s3).toBeCloseTo(1, 6);

    act(() => hook.latest().resetWeights());
    expect(hook.latest().weights).toEqual({ s1: 1, s2: 1, s3: 1 });
  });

  it('re-applies the pane floor when a pane is added after a floor drag', () => {
    const hook = mountHook(['s1', 's2']);
    // Park the right pane exactly on the 300px floor before the third arrives.
    act(() => hook.latest().jumpDividerExtreme(0, 'max', 1180));
    expect(hook.latest().weights.s2).toBeLessThan(1);

    hook.rerender(['s1', 's2', 's3']);
    const added = hook.latest().weights;
    for (const id of ['s1', 's2', 's3']) {
      expect(Number.isFinite(added[id])).toBe(true);
      expect((added[id]! / 3) * availableWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
    expect((added.s1 ?? 0) + (added.s2 ?? 0) + (added.s3 ?? 0)).toBeCloseTo(
      3,
      6,
    );

    // The tuned above-floor survivor must not be flattened to the equal
    // baseline by the membership correction.
    expect(added.s1).toBeGreaterThan(1);
  });

  it('persists the floor after add, another-divider keyboard resize, and same-set rerender', () => {
    const hook = mountHook(['s1', 's2']);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', 1180));
    hook.rerender(['s1', 's2', 's3']);
    const afterAdd = { ...hook.latest().weights };

    // A later keyboard action on the other divider must start from the just
    // floored record, not from raw weights captured before the add.
    act(() => hook.latest().nudgeDivider(1, 1, 1180));
    const afterOtherKeyDown = hook.latest().weights;
    for (const id of ['s1', 's2', 's3']) {
      expect(Number.isFinite(afterOtherKeyDown[id])).toBe(true);
      expect(
        (afterOtherKeyDown[id]! / 3) * availableWidth,
      ).toBeGreaterThanOrEqual(SPLIT_MIN_PANE_WIDTH_PX - 1e-6);
    }

    // An adjustable pair must still move, independently of any pair that is
    // already floor-bound and legitimately preserves its ratio.
    act(() => hook.latest().nudgeDivider(0, -1, 1180));
    const afterAdjustableNudge = hook.latest().weights;
    expect(afterAdjustableNudge.s1).toBeLessThan(afterAdd.s1);
    for (const id of ['s1', 's2', 's3']) {
      expect(
        (afterAdjustableNudge[id]! / 3) * availableWidth,
      ).toBeGreaterThanOrEqual(SPLIT_MIN_PANE_WIDTH_PX - 1e-6);
    }

    for (const extreme of ['min', 'max'] as const) {
      hook.rerender(['s1', 's2', 's3']);
      act(() => hook.latest().jumpDividerExtreme(0, extreme, 1180));
      const afterExtreme = hook.latest().weights;
      for (const id of ['s1', 's2', 's3']) {
        expect(Number.isFinite(afterExtreme[id])).toBe(true);
        expect((afterExtreme[id]! / 3) * availableWidth).toBeGreaterThanOrEqual(
          SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
        );
      }
    }

    hook.rerender(['s1', 's2', 's3']);
    for (const id of ['s1', 's2', 's3']) {
      expect(
        (hook.latest().weights[id]! / 3) * availableWidth,
      ).toBeGreaterThanOrEqual(SPLIT_MIN_PANE_WIDTH_PX - 1e-6);
    }
  });

  it('uses live geometry after a viewport shrink and rejects invalid width reads', () => {
    let viewportWidth = 1600;
    const hook = mountHook(['s1', 's2'], () => viewportWidth);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', 1600));

    viewportWidth = 1000;
    hook.rerender(['s1', 's2', 's3']);
    const narrowed = hook.latest().weights;
    for (const id of ['s1', 's2', 's3']) {
      expect((narrowed[id]! / 3) * shrunkenWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
    expect(narrowed.s1).toBeGreaterThan(1);

    viewportWidth = 0;
    hook.rerender(['s1', 's2', 's4']);
    // Invalid reads must not discard the valid floor record. Above-floor
    // survivors may redistribute while the id changes, so assert the contract
    // rather than requiring byte-for-byte proportions.
    for (const id of ['s1', 's2', 's4']) {
      expect(
        (hook.latest().weights[id]! / 3) * shrunkenWidth,
      ).toBeGreaterThanOrEqual(SPLIT_MIN_PANE_WIDTH_PX - 1e-6);
    }
  });

  it('narrows the left pane on a negative keyboard nudge direction', () => {
    const hook = mountHook(['s1', 's2', 's3']);
    act(() => hook.latest().nudgeDivider(0, 1, 1220));
    const widened = hook.latest().weights;
    expect(widened.s1).toBeGreaterThan(1);
    expect(widened.s2).toBeLessThan(1);

    const negative = mountHook(['s1', 's2', 's3']);
    act(() => negative.latest().nudgeDivider(0, -1, 1220));
    const narrowed = negative.latest().weights;
    expect(narrowed.s1).toBeLessThan(1);
    expect(narrowed.s2).toBeGreaterThan(1);
    expect(narrowed.s1).toBeCloseTo(2 - widened.s1!, 6);
    expect(narrowed.s2).toBeCloseTo(2 - widened.s2!, 6);
  });

  it('resets to equal widths when removing a pane at a viewport that cannot fit the floor', () => {
    let viewportWidth = 1600;
    const hook = mountHook(['s1', 's2', 's3'], () => viewportWidth);
    act(() => hook.latest().nudgeDivider(0, 1, 1600));

    // At 610px for 2 panes (effective width 600px, minBound === 1), the floor
    // falls back to equal widths so model and the CSS-clamped layout agree.
    viewportWidth = 610;
    hook.rerender(['s1', 's2']);
    const afterRemove = hook.latest().weights;
    expect(afterRemove.s1).toBeCloseTo(1, 6);
    expect(afterRemove.s2).toBeCloseTo(1, 6);
  });

  it('floors a below-minimum survivor when removal follows a viewport shrink', () => {
    let width = 1544;
    const hook = mountHook(['a', 'b', 'c'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));

    width = 948;
    hook.rerender(['a', 'b']);
    const after = hook.latest().weights;
    const effectiveWidth = width - SPLIT_DIVIDER_WIDTH_PX;
    const minimum = (SPLIT_MIN_PANE_WIDTH_PX / effectiveWidth) * 2;
    expect(after.b).toBeCloseTo(minimum, 6);
    expect(after.a).toBeCloseTo(2 - minimum, 6);
    expect((after.b! / 2) * effectiveWidth).toBeGreaterThanOrEqual(
      SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
    );
  });

  it('reconciles the split position before a keyboard nudge after viewport shrink', () => {
    let width = 1180;
    const hook = mountHook(['l', 'r'], () => width, [870, 300]);
    width = 900;
    hook.rerender(['l', 'r'], [590, 300]);
    expect(hook.latest().weights.l).toBeCloseTo((590 / 890) * 2, 6);
    expect(hook.latest().weights.r).toBeCloseTo((300 / 890) * 2, 6);
    act(() => hook.latest().nudgeDivider(0, -1, 900));
    expect(hook.latest().weights.l).toBeCloseTo((545 / 890) * 2, 6);
    expect(hook.latest().weights.r).toBeCloseTo((345 / 890) * 2, 6);
  });

  it('floors survivor weights to the rendered layout when removal shrinks the viewport', () => {
    let width = 1920;
    const hook = mountHook(['l', 'r', 'outlier'], () => width, [900, 300, 700]);
    width = 610;
    hook.rerender(['l', 'r'], [300, 300]);
    expect(hook.latest().weights.l).toBeCloseTo(1, 6);
    expect(hook.latest().weights.r).toBeCloseTo(1, 6);
  });

  it('keeps tuned column weights intact when a pane is added while grid is active', () => {
    const hook = mountHook(['s1', 's2', 's3'], () => 1600);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', 1600));
    const tuned = hook.latest().weights;
    expect(tuned.s1).toBeGreaterThan(tuned.s2!);
    act(() => hook.latest().setLayoutMode('grid'));
    expect(hook.latest().layoutMode).toBe('grid');

    hook.rerender(['s1', 's2', 's3', 's4']);
    const added = hook.latest().weights;
    expect(added.s1! / added.s2!).toBeCloseTo(tuned.s1! / tuned.s2!, 6);
    expect(added.s3).toBeCloseTo(tuned.s3!, 6);
    expect(added.s4).toBeCloseTo(1, 6);
    expect(added.s1! + added.s2! + added.s3! + added.s4!).toBeCloseTo(4, 6);

    act(() => hook.latest().setLayoutMode('columns'));
    const returned = hook.latest().weights;
    const columnEffectiveWidth = 1600 - 3 * SPLIT_DIVIDER_WIDTH_PX;
    for (const id of ['s1', 's2', 's3', 's4']) {
      expect((returned[id]! / 4) * columnEffectiveWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
  });

  it('enforces the column floor when grid drops to two panes', () => {
    let width = 1600;
    const hook = mountHook(['s1', 's2', 's3'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));
    act(() => hook.latest().setLayoutMode('grid'));

    width = 610;
    hook.rerender(['s1', 's2']);
    const after = hook.latest().weights;
    const effectiveWidth = width - SPLIT_DIVIDER_WIDTH_PX;
    for (const id of ['s1', 's2']) {
      expect((after[id]! / 2) * effectiveWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
    expect(after.s1).toBeCloseTo(after.s2!, 6);
  });

  it('applies the column floor after adding a pane while maximized then restoring', () => {
    const width = 1200;
    const hook = mountHook(['s1', 's2'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));
    hook.rerender(['s1', 's2'], undefined, true);
    hook.rerender(['s1', 's2', 's3'], undefined, true);
    hook.rerender(['s1', 's2', 's3'], undefined, false);
    const after = hook.latest().weights;
    const effectiveWidth = width - 2 * SPLIT_DIVIDER_WIDTH_PX;
    expect((after.s2! / 3) * effectiveWidth).toBeGreaterThanOrEqual(
      SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
    );
  });

  it('applies the column floor when another pane is removed while maximized', () => {
    const width = 1000;
    const hook = mountHook(['s1', 's2', 's3'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'min', width));
    act(() => hook.latest().jumpDividerExtreme(1, 'min', width));
    hook.rerender(['s1', 's2', 's3'], undefined, true);
    hook.rerender(['s1', 's2', 's3', 's4'], undefined, true);
    hook.rerender(['s2', 's3', 's4'], undefined, true);
    hook.rerender(['s2', 's3', 's4'], undefined, false);
    const after = hook.latest().weights;
    const effectiveWidth = width - 2 * SPLIT_DIVIDER_WIDTH_PX;
    for (const id of ['s2', 's3', 's4']) {
      expect((after[id]! / 3) * effectiveWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
  });

  it('enforces the column floor when restore follows removing the added pane at a narrow viewport', () => {
    let width = 1600;
    const hook = mountHook(['s1', 's2'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));
    hook.rerender(['s1', 's2'], undefined, true);
    hook.rerender(['s1', 's2', 's3'], undefined, true);
    width = 1000;
    hook.rerender(['s1', 's2'], undefined, true);
    hook.rerender(['s1', 's2'], undefined, false);
    const after = hook.latest().weights;
    const effectiveWidth = width - SPLIT_DIVIDER_WIDTH_PX;
    for (const id of ['s1', 's2']) {
      expect((after[id]! / 2) * effectiveWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
  });

  it('applies the column floor on an explicit grid to columns switch without an add', () => {
    let width = 1600;
    const hook = mountHook(['s1', 's2', 's3'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));
    act(() => hook.latest().setLayoutMode('grid'));
    width = 1000;
    act(() => hook.latest().setLayoutMode('columns'));
    const after = hook.latest().weights;
    const effectiveWidth = width - 2 * SPLIT_DIVIDER_WIDTH_PX;
    for (const id of ['s1', 's2', 's3']) {
      expect((after[id]! / 3) * effectiveWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
  });

  it('applies the column floor when restoring columns after maximize without adding panes', () => {
    let width = 1200;
    const hook = mountHook(['s1', 's2', 's3'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));
    hook.rerender(['s1', 's2', 's3'], undefined, true);
    width = 1000;
    hook.rerender(['s1', 's2', 's3'], undefined, false);
    const after = hook.latest().weights;
    const effectiveWidth = width - 2 * SPLIT_DIVIDER_WIDTH_PX;
    for (const id of ['s1', 's2', 's3']) {
      expect((after[id]! / 3) * effectiveWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
  });

  it('applies the column floor when an added pane and maximize exit happen in one render', () => {
    let width = 1600;
    const hook = mountHook(['s1', 's2'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));
    width = 1000;
    hook.rerender(['s1', 's2'], undefined, true);
    hook.rerender(['s1', 's2', 's3'], undefined, false);
    const after = hook.latest().weights;
    const effectiveWidth = width - 2 * SPLIT_DIVIDER_WIDTH_PX;
    for (const id of ['s1', 's2', 's3']) {
      expect((after[id]! / 3) * effectiveWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
  });

  it('re-applies the column floor at the current viewport on each maximize restore', () => {
    let width = 1600;
    const hook = mountHook(['s1', 's2', 's3'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));
    hook.rerender(['s1', 's2', 's3'], undefined, true);
    hook.rerender(['s1', 's2', 's3', 's4'], undefined, true);
    hook.rerender(['s1', 's2', 's3', 's4'], undefined, false);
    hook.rerender(['s1', 's2', 's3', 's4'], undefined, true);
    width = 1400;
    hook.rerender(['s1', 's2', 's3', 's4'], undefined, false);
    const after = hook.latest().weights;
    const effectiveWidth = width - 3 * SPLIT_DIVIDER_WIDTH_PX;
    for (const id of ['s1', 's2', 's3', 's4']) {
      expect((after[id]! / 4) * effectiveWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
  });

  it('enforces the column floor when grid simultaneously adds and drops to two panes', () => {
    let width = 1600;
    const hook = mountHook(['s1', 's2', 's3'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));
    act(() => hook.latest().setLayoutMode('grid'));
    width = 610;
    hook.rerender(['s1', 's4']);
    const after = hook.latest().weights;
    const effectiveWidth = width - SPLIT_DIVIDER_WIDTH_PX;
    for (const id of ['s1', 's4']) {
      expect((after[id]! / 2) * effectiveWidth).toBeGreaterThanOrEqual(
        SPLIT_MIN_PANE_WIDTH_PX - 1e-6,
      );
    }
    expect(after.s1).toBeCloseTo(after.s4!, 6);
  });

  it('does not re-floor when switching preference to columns at two panes', () => {
    let width = 1200;
    const hook = mountHook(['s1', 's2'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'max', width));
    const tuned = hook.latest().weights;
    act(() => hook.latest().setLayoutMode('grid'));
    width = 610;
    hook.rerender(['s1', 's2']);
    act(() => hook.latest().setLayoutMode('columns'));
    const after = hook.latest().weights;
    expect(after.s1! / after.s2!).toBeCloseTo(tuned.s1! / tuned.s2!, 6);
  });

  it('reconciles the raw survivor record before the next pane add', () => {
    const hook = mountHook(['s1', 's2', 's3'], () => 2560);
    act(() => hook.latest().jumpDividerExtreme(0, 'min', 1820));
    act(() => hook.latest().jumpDividerExtreme(1, 'min', 1820));
    expect(hook.latest().weights.s1).toBeCloseTo(0.5, 6);
    expect(hook.latest().weights.s2).toBeCloseTo(0.5, 6);
    expect(hook.latest().weights.s3).toBeCloseTo(2, 6);

    hook.rerender(['s1', 's2']);
    expect(hook.latest().weights.s1).toBeCloseTo(1, 6);
    expect(hook.latest().weights.s2).toBeCloseTo(1, 6);

    hook.rerender(['s1', 's2', 's4']);
    // The newcomer must be sized against the visible survivor proportions,
    // not the stale record's outlier scale ({0.5, 0.5, 2} would yield 1.5).
    expect(hook.latest().weights.s1).toBeCloseTo(1, 6);
    expect(hook.latest().weights.s2).toBeCloseTo(1, 6);
    expect(hook.latest().weights.s4).toBeCloseTo(1, 6);
  });

  it('reconciles grid-mode remove and add before returning to columns', () => {
    const width = 2560;
    const hook = mountHook(['s1', 's2', 's3', 's4'], () => width);
    act(() => hook.latest().jumpDividerExtreme(0, 'min', width));
    act(() => hook.latest().jumpDividerExtreme(1, 'max', width));
    act(() => hook.latest().setLayoutMode('grid'));

    hook.rerender(['s1', 's3', 's4']);
    expect(hook.latest().layoutMode).toBe('grid');
    hook.rerender(['s1', 's3', 's4', 's5']);
    expect(hook.latest().layoutMode).toBe('grid');

    act(() => hook.latest().setLayoutMode('columns'));
    const after = hook.latest().weights;
    const total = Object.values(after).reduce((sum, value) => sum + value, 0);
    expect((after.s5 ?? 0) / total).toBeCloseTo(0.25, 6);
  });
});
