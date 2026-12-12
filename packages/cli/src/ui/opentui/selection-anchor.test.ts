/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Renderable, Selection } from '@opentui/core';
import {
  findPinnedSelectionIndex,
  findSelectionAnchorItemIndex,
} from './selection-anchor.js';

function box(y: number, height: number): Renderable {
  return { y, height, parent: null } as unknown as Renderable;
}

function text(parent: Renderable): Renderable {
  return { y: 0, height: 1, parent } as unknown as Renderable;
}

function selection(
  anchorY: number,
  selected: Renderable[] = [],
  touched: Renderable[] = [],
): Selection {
  return {
    anchor: { x: 0, y: anchorY },
    selectedRenderables: selected,
    touchedRenderables: touched,
  } as unknown as Selection;
}

describe('findSelectionAnchorItemIndex', () => {
  it('locates the anchor box even when selected nodes are text children', () => {
    const boxes = [box(0, 10), box(10, 10), box(20, 10)];
    const selected = [text(boxes[0]!), text(boxes[1]!)];

    expect(
      findSelectionAnchorItemIndex(
        selection(15, selected),
        boxes.length,
        (i) => boxes[i],
      ),
    ).toBe(1);
  });

  it('prefers the last matching box when two boxes share the anchor row', () => {
    const boxes = [box(0, 10), box(0, 10)];

    expect(
      findSelectionAnchorItemIndex(selection(5), boxes.length, (i) => boxes[i]),
    ).toBe(1);
  });

  it('skips a zero-height wrapper sharing the next item y', () => {
    const boxes = [box(0, 1), box(0, 10)];

    expect(
      findSelectionAnchorItemIndex(selection(5), boxes.length, (i) => boxes[i]),
    ).toBe(1);
  });

  it('pins the bottom anchor during an upward drag, not the top focus item', () => {
    const boxes = [box(0, 10), box(10, 10), box(20, 10)];
    const selected = [text(boxes[0]!), text(boxes[2]!)];

    expect(
      findSelectionAnchorItemIndex(
        selection(25, selected),
        boxes.length,
        (i) => boxes[i],
      ),
    ).toBe(2);
  });

  it('falls back to the text node parent chain when the anchor is between boxes', () => {
    const boxes = [box(0, 10), box(10, 10), box(20, 10)];
    const selected = [text(boxes[1]!)];

    expect(
      findSelectionAnchorItemIndex(
        selection(35, selected),
        boxes.length,
        (i) => boxes[i],
      ),
    ).toBe(1);
  });

  it('returns undefined when nothing mounted matches', () => {
    const boxes = [undefined, undefined];

    expect(
      findSelectionAnchorItemIndex(
        selection(15),
        boxes.length,
        (i) => boxes[i],
      ),
    ).toBeUndefined();
  });

  it('pins only while the drag is active', () => {
    const boxes = [box(0, 10), box(10, 10)];
    const nodeAt = (i: number) => boxes[i];

    expect(
      findPinnedSelectionIndex(
        { ...selection(15), isDragging: false } as Selection,
        boxes.length,
        nodeAt,
      ),
    ).toBeUndefined();
    expect(
      findPinnedSelectionIndex(
        { ...selection(15), isDragging: true } as Selection,
        boxes.length,
        nodeAt,
      ),
    ).toBe(1);
  });
});
