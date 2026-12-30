/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { DOMElement } from 'ink';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { useVirtualViewport } from '../contexts/VirtualViewportContext.js';
import { useContextMenu } from '../context-menu/ContextMenuContext.js';
import { useTerminalSize } from './useTerminalSize.js';
import { useMouseTrackingEnabled } from './use-mouse-tracking-enabled.js';
import { useMouseEvents } from './useMouseEvents.js';
import {
  layoutRowForEvent,
  measureElementPosition,
} from '../utils/measure-element-position.js';
import type { MouseEvent } from '../utils/mouse.js';

export interface UseMouseTargetOptions {
  ref: RefObject<DOMElement | null>;
  onClick?: () => void;
  /** Disable hit-testing when false (e.g. non-interactive or hidden). */
  isActive?: boolean;
  /** Subscribe to bare pointer motion (`?1003h`) for hover feedback. Defaults to true. */
  hover?: boolean;
}

export interface MouseTargetState {
  hovered: boolean;
  interactive: boolean;
}

function hitTestNode(
  node: DOMElement | null,
  event: Pick<MouseEvent, 'col' | 'row'>,
  terminalHeight: number,
): boolean {
  if (!node) return false;
  const rect = measureElementPosition(node);
  if (rect.width <= 0 || rect.height <= 0) return false;
  const x = event.col - 1;
  const y = layoutRowForEvent(node, event.row, terminalHeight);
  return (
    x >= rect.x &&
    x < rect.x + rect.width &&
    y >= rect.y &&
    y < rect.y + rect.height
  );
}

/**
 * Lightweight Ink hover + click target built on the shared SGR mouse pipeline.
 *
 * - Hover updates local state only when crossing the element boundary.
 * - Click fires on `left-release` only when `left-press` also landed inside
 *   the element and the pointer did not drag, so text selection drags are
 *   never hijacked as clicks.
 * - Automatically stays dormant outside VP/alt-screen mode, in non-TTY /
 *   screen-reader runs, when `ui.mouseTracking` is false, or while the
 *   right-click context menu owns the pointer.
 */
export function useMouseTarget({
  ref,
  onClick,
  isActive = true,
  hover = true,
}: UseMouseTargetOptions): MouseTargetState {
  const settings = useContext(SettingsContext);
  const isVpMode = useVirtualViewport(settings?.merged?.ui?.useTerminalBuffer);
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const { menu: contextMenu } = useContextMenu();
  const { rows: terminalHeight } = useTerminalSize();

  const interactive = isActive && isVpMode && mouseTrackingEnabled;
  const active = interactive && contextMenu === null;

  const [hovered, setHovered] = useState(false);
  const pressRef = useRef<{
    col: number;
    row: number;
    dragged: boolean;
  } | null>(null);
  const onClickRef = useRef(onClick);
  onClickRef.current = onClick;

  useEffect(() => {
    if (!active) {
      setHovered(false);
      pressRef.current = null;
    }
  }, [active]);

  const handleMouse = useCallback(
    (event: MouseEvent) => {
      if (event.name === 'move') {
        if (pressRef.current) {
          if (
            event.col !== pressRef.current.col ||
            event.row !== pressRef.current.row
          ) {
            pressRef.current.dragged = true;
          }
        }
        if (hover) {
          const inside = hitTestNode(ref.current, event, terminalHeight);
          setHovered((prev) => (prev === inside ? prev : inside));
        }
        return;
      }

      if (event.name === 'left-press') {
        const inside = hitTestNode(ref.current, event, terminalHeight);
        pressRef.current = inside
          ? { col: event.col, row: event.row, dragged: false }
          : null;
        return;
      }

      if (event.name === 'left-release') {
        const press = pressRef.current;
        pressRef.current = null;
        if (
          press &&
          !press.dragged &&
          hitTestNode(ref.current, event, terminalHeight)
        ) {
          onClickRef.current?.();
        }
        return;
      }

      if (event.name.startsWith('scroll-') || event.name.endsWith('-press')) {
        pressRef.current = null;
      }
    },
    [ref, hover, terminalHeight],
  );

  useMouseEvents(handleMouse, {
    isActive: active,
    tracking: hover ? 'any' : 'button',
  });

  return { hovered: active && hovered, interactive };
}
