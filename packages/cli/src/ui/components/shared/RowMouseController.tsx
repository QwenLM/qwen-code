/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { type MutableRefObject, useCallback } from 'react';
import { type DOMElement } from 'ink';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useMouseEvents } from '../../hooks/useMouseEvents.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';
import { type MouseEvent } from '../../utils/mouse.js';
import { findElementAtMouseEvent } from '../../utils/mouse-hit.js';
import {
  layoutRowForEvent,
  measureElementPosition,
} from '../../utils/measure-element-position.js';

export interface RowMouseControllerProps {
  /** Outer list container node — bounds interactions horizontally. */
  containerRef: MutableRefObject<DOMElement | null>;
  /** Visible item nodes, indexed by visible position (0..visibleCount-1). */
  itemRefs: MutableRefObject<Array<DOMElement | null>>;
  /** Index of the first visible item within the full list (defaults to 0; applies to `'row'` hitMode). */
  scrollOffset?: number;
  /** Hit-test geometry: `'row'` checks vertical band within container columns; `'rect'` checks each item's full 2D box. */
  hitMode?: 'row' | 'rect';
  /** Optional: indices that are non-interactive (skipped for hover/select). */
  isDisabled?: (index: number) => boolean;
  /** Highlight the item under the pointer (hover). */
  onHoverIndex?: (index: number) => void;
  /** Clear hover highlight when the pointer moves off interactive items. */
  onHoverLeave?: () => void;
  /** Select the item under the pointer (click). */
  onSelectIndex: (index: number, event: MouseEvent) => void;
  /** Optional: scroll the list when the mouse wheel turns inside containerRef. */
  onWheel?: (direction: 'up' | 'down') => void;
}

/**
 * Headless mouse layer for a vertical list of rows — shared by select menus
 * (BaseSelectionList) and completion suggestions (SuggestionsDisplay). Rendered
 * only while mouse input is enabled, so the providers it depends on
 * (KeypressProvider, via useMouseEvents) are only required when the feature is
 * on.
 *
 * Subscribes at the `'any'` tracking level so bare pointer motion (hover, no
 * button held) is reported. `move` highlights the row under the pointer;
 * `left-press` selects it. Disabled rows and interactions outside the list's
 * columns are ignored.
 *
 * Coordinates assume alternate-screen mode. When the frame fits within the
 * terminal (`frameHeight <= terminalHeight`) the anchor is 0 and the layout row
 * is just `event.row - 1`. When the frame overflows, Ink bottom-pins it and the
 * top rows scroll off-screen; the frame anchor (`terminalHeight - frameHeight`,
 * negative) corrects terminal rows back into layout space. This is why the code
 * below routes through `frameAnchor`/`terminalRowToLayoutRow` rather than a bare
 * `event.row - 1`. VirtualizedList.hitTestScrollbar does not apply this
 * correction (it operates only on the scrollbar track, which is always in the
 * visible region); list-item hit-testing needs it. The owning component only
 * mounts this layer in alternate-screen mode; inline mode, where the live region
 * floats, is intentionally unsupported here.
 */
export function RowMouseController({
  containerRef,
  itemRefs,
  scrollOffset = 0,
  hitMode = 'row',
  isDisabled,
  onHoverIndex,
  onHoverLeave,
  onSelectIndex,
  onWheel,
}: RowMouseControllerProps): null {
  const { rows: terminalHeight } = useTerminalSize();
  // Quiet while the context menu owns the pointer so a click on the menu
  // overlay can't also select a list row underneath it.
  const { menu: contextMenu } = useContextMenu();

  const resolveIndex = useCallback(
    (event: MouseEvent): number | null =>
      findElementAtMouseEvent(
        containerRef.current,
        itemRefs.current,
        event,
        terminalHeight,
        hitMode,
        scrollOffset,
      ),
    [containerRef, itemRefs, scrollOffset, terminalHeight, hitMode],
  );

  const handleMouse = useCallback(
    (event: MouseEvent) => {
      if (
        (event.name === 'scroll-up' || event.name === 'scroll-down') &&
        onWheel &&
        containerRef.current
      ) {
        const bounds = measureElementPosition(containerRef.current);
        const col = event.col - 1;
        const row = layoutRowForEvent(
          containerRef.current,
          event.row,
          terminalHeight,
        );
        if (
          col >= bounds.x &&
          col < bounds.x + bounds.width &&
          row >= bounds.y &&
          row < bounds.y + bounds.height
        ) {
          onWheel(event.name === 'scroll-up' ? 'up' : 'down');
        }
        return;
      }
      if (event.name !== 'move' && event.name !== 'left-press') return;

      const index = resolveIndex(event);
      if (index === null || isDisabled?.(index)) {
        if (event.name === 'move') {
          onHoverLeave?.();
        }
        return;
      }

      if (event.name === 'move') {
        onHoverIndex?.(index);
      } else {
        onSelectIndex(index, event);
      }
    },
    [
      containerRef,
      terminalHeight,
      resolveIndex,
      isDisabled,
      onHoverIndex,
      onHoverLeave,
      onSelectIndex,
      onWheel,
    ],
  );

  useMouseEvents(handleMouse, {
    isActive: contextMenu === null,
    tracking: onHoverIndex || onHoverLeave ? 'any' : 'button',
  });

  return null;
}
