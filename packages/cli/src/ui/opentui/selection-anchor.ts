/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Renderable, Selection } from '@opentui/core';

type SelectionLike = Pick<
  Selection,
  'anchor' | 'selectedRenderables' | 'touchedRenderables'
>;

/**
 * Item index whose mounted box contains the selection anchor.
 *
 * The anchor is the end that must stay mounted while a drag auto-scrolls. The
 * selected/touched renderables are text nodes, and the first one can be the
 * focus end during an upward drag, so the absolute anchor Y is authoritative.
 * A parent-chain walk is the fallback when the anchor sits between boxes.
 */
export function findSelectionAnchorItemIndex(
  selection: SelectionLike,
  itemCount: number,
  nodeAt: (index: number) => Renderable | undefined,
): number | undefined {
  const anchorY = selection.anchor?.y;
  if (typeof anchorY === 'number') {
    for (let index = 0; index < itemCount; index++) {
      const node = nodeAt(index);
      if (!node) continue;
      if (anchorY >= node.y && anchorY < node.y + node.height) return index;
    }
  }

  const boxToIndex = new Map<Renderable, number>();
  for (let index = 0; index < itemCount; index++) {
    const node = nodeAt(index);
    if (node) boxToIndex.set(node, index);
  }
  for (const selected of [
    ...selection.selectedRenderables,
    ...selection.touchedRenderables,
  ]) {
    let cursor: Renderable | null = selected;
    while (cursor) {
      const index = boxToIndex.get(cursor);
      if (index !== undefined) return index;
      cursor = cursor.parent;
    }
  }
  return undefined;
}
