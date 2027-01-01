/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { VirtualItem } from '@tanstack/react-virtual';
import type { ConversationSearchMatch } from '../daemon/session/turn-navigation-store';
import { findConversationSearchRange } from '../components/conversation-search-range';

export const tableWindows = new WeakMap<
  HTMLElement,
  {
    text: () => string[];
    reveal: (index: number, alignCell?: () => boolean) => void;
    expand: () => void;
    takeSnapshot: () => VirtualItem[];
  }
>();

export const tableCopySpacers = new WeakMap<
  HTMLTableSectionElement,
  (clone: (body: HTMLTableSectionElement) => Node | null) => Node | null
>();

// Keep mounted rich text and Range endpoints intact; fill only the skipped spans.
export function tableTextSnapshot(root: HTMLElement, selection?: Range) {
  const boxes = root.querySelectorAll<HTMLElement>('[data-row-window]');
  if (!boxes.length) return;
  const snapshot = root.cloneNode(true) as HTMLElement;
  const counterpart = (node: Node, from: Node, to: Node): Node => {
    if (node === from) return to;
    const parent = node.parentNode!;
    return counterpart(parent, from, to).childNodes[
      Array.prototype.indexOf.call(parent.childNodes, node)
    ]!;
  };
  const range = root.ownerDocument.createRange();
  if (selection) {
    range.setStart(
      counterpart(selection.startContainer, root, snapshot),
      selection.startOffset,
    );
    range.setEnd(
      counterpart(selection.endContainer, root, snapshot),
      selection.endOffset,
    );
  }
  const targets = new Map<Node, () => void>();
  snapshot.querySelectorAll('[data-row-window]').forEach((box, i) => {
    const source = tableWindows.get(boxes[i]!);
    if (!source) return;
    const rows = source.text();
    for (const gap of box.querySelectorAll(
      'tbody[data-selection-copy-ignore]',
    )) {
      const start =
        Number(
          gap.previousElementSibling?.getAttribute('data-table-row-index') ??
            -1,
        ) + 1;
      const end = Number(
        gap.nextElementSibling?.getAttribute('data-table-row-index') ??
          rows.length,
      );
      // A spacer has a single empty cell; a selection landing in it covers the whole gap.
      if (selection && !gap.contains(range.commonAncestorContainer)) {
        if (gap.contains(range.startContainer)) range.setStartBefore(gap);
        if (gap.contains(range.endContainer)) range.setEndAfter(gap);
      }
      gap.removeAttribute('data-selection-copy-ignore');
      gap.removeAttribute('aria-hidden');
      gap.replaceChildren();
      for (let index = start; index < end; index++) {
        const node = snapshot.ownerDocument.createTextNode(rows[index]!);
        gap.append(node);
        targets.set(node, () => source.reveal(index));
      }
    }
  });
  return {
    snapshot,
    range,
    targets,
    original: (node: Node) => counterpart(node, snapshot, root),
  };
}

export function revealTableMatch(
  root: HTMLElement,
  match: ConversationSearchMatch,
) {
  const view = tableTextSnapshot(root);
  if (!view) return false;
  const range = findConversationSearchRange(view.snapshot, match);
  if (!range) return false;
  const reveal = view.targets.get(range.startContainer);
  if (reveal) {
    reveal();
    return true;
  }
  const live = root.ownerDocument.createRange();
  live.setStart(view.original(range.startContainer), range.startOffset);
  if (view.targets.has(range.endContainer)) {
    live.setEndBefore(view.original(range.endContainer.parentNode!));
  } else {
    live.setEnd(view.original(range.endContainer), range.endOffset);
  }
  return live;
}
