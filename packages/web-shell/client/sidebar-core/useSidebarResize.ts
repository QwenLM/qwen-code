/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { useI18n } from '../i18n';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import {
  SIDEBAR_COLLAPSE_DRAG_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_RAIL_WIDTH,
  clampSidebarVisualWidth,
  clampSidebarWidth,
  getSidebarDragMaxWidth,
  readSidebarWidth,
  writeSidebarWidth,
} from './sidebarWidth';

export interface UseSidebarResizeOptions {
  sidebarRef: RefObject<HTMLElement | null>;
  railLayout: boolean;
  containerWidth?: number;
  collapsed: boolean;
  mobileOpen?: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
}

export interface SidebarResizeState {
  sidebarWidth: number;
  sidebarMinWidth: number;
  isResizing: boolean;
  startResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

/**
 * Shared sidebar width state and drag-to-resize interaction. The width
 * preference persists under one storage key for every host; collapse-by-drag
 * reports through the controlled `onCollapsedChange` callback.
 */
export function useSidebarResize({
  sidebarRef,
  railLayout,
  containerWidth,
  collapsed,
  mobileOpen,
  onCollapsedChange,
}: UseSidebarResizeOptions): SidebarResizeState {
  const { isRtl } = useI18n();
  const sidebarMinWidth =
    SIDEBAR_MIN_WIDTH + (railLayout ? SIDEBAR_RAIL_WIDTH : 0);
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readSidebarWidth(
      SIDEBAR_DEFAULT_WIDTH + (railLayout ? SIDEBAR_RAIL_WIDTH : 0),
      sidebarMinWidth,
    ),
  );
  useEffect(() => {
    setSidebarWidth(
      readSidebarWidth(
        SIDEBAR_DEFAULT_WIDTH + (railLayout ? SIDEBAR_RAIL_WIDTH : 0),
        sidebarMinWidth,
      ),
    );
  }, [railLayout, sidebarMinWidth]);
  const [isResizing, setIsResizing] = useState(false);
  const resizeTeardownRef = useRef<((updateState: boolean) => void) | null>(
    null,
  );

  useEffect(
    () => () => {
      resizeTeardownRef.current?.(false);
    },
    [],
  );

  // The max width derives from window size, so re-clamp when the window
  // shrinks below a previously stored wider sidebar.
  useEffect(() => {
    function handleWindowResize() {
      setSidebarWidth((current) => clampSidebarWidth(current, sidebarMinWidth));
    }
    window.addEventListener('resize', handleWindowResize);
    return () => window.removeEventListener('resize', handleWindowResize);
  }, [sidebarMinWidth]);

  const startResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (collapsed || mobileOpen || resizeTeardownRef.current) return;
      event.preventDefault();
      const { pointerId } = event;
      // Suppress the width transition before measuring so a drag started
      // mid-animation measures the settled width, not an intermediate one.
      sidebarRef.current?.classList.add(styles.resizing);
      setIsResizing(true);
      const startX = event.clientX;
      const startWidth =
        sidebarRef.current?.getBoundingClientRect().width || sidebarWidth;
      // Collapse-by-drag restores the state width, never the measured one:
      // the rect can lag a running transition or sit under the container cap.
      const startStateWidth = sidebarWidth;
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      let collapsedByDrag = false;
      let teardown: (updateState: boolean) => void = () => undefined;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort; window listeners still handle drag.
      }
      function getRawWidth(clientX: number) {
        return startWidth + (isRtl ? startX - clientX : clientX - startX);
      }
      function restoreExpandedWidth() {
        const restoredWidth = clampSidebarWidth(
          startStateWidth,
          sidebarMinWidth,
        );
        setSidebarWidth(restoredWidth);
        writeSidebarWidth(restoredWidth);
      }
      function collapseFromDrag() {
        if (collapsedByDrag) return;
        collapsedByDrag = true;
        restoreExpandedWidth();
        teardown(true);
        onCollapsedChange(true);
      }
      function handlePointerMove(moveEvent: PointerEvent) {
        if (moveEvent.pointerId !== pointerId) return;
        const rawWidth = getRawWidth(moveEvent.clientX);
        if (rawWidth <= SIDEBAR_COLLAPSE_DRAG_WIDTH) {
          collapseFromDrag();
          return;
        }
        setSidebarWidth(
          clampSidebarVisualWidth(rawWidth, sidebarMinWidth, containerWidth),
        );
      }
      teardown = function resizeTeardown(updateState: boolean) {
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
        window.removeEventListener('pointercancel', handlePointerCancel);
        resizeTeardownRef.current = null;
        if (updateState) {
          sidebarRef.current?.classList.remove(styles.resizing);
          setIsResizing(false);
        }
      };
      function handlePointerUp(upEvent: PointerEvent) {
        if (upEvent.pointerId !== pointerId) return;
        // A press-release without movement is a click, not a drag. Persisting
        // here would store the container-capped rendered width over the user's
        // wider preference; pointer moves may also have clamped the state
        // width to that cap, so restore the pre-drag width in state as well.
        if (upEvent.clientX === startX) {
          setSidebarWidth(clampSidebarWidth(startStateWidth, sidebarMinWidth));
          teardown(true);
          return;
        }
        const rawWidth = getRawWidth(upEvent.clientX);
        if (rawWidth <= SIDEBAR_COLLAPSE_DRAG_WIDTH) {
          collapseFromDrag();
          return;
        }
        const nextWidth = clampSidebarVisualWidth(
          rawWidth,
          sidebarMinWidth,
          containerWidth,
        );
        // A drag that ends past the container cap while the cap already
        // bound the start width could never move the visible edge. Storing
        // the capped width would let a temporarily narrow host shrink the
        // user's preference, so keep the pre-drag (window-capped) width.
        const cappedByContainer =
          rawWidth >= getSidebarDragMaxWidth(containerWidth) &&
          startStateWidth > nextWidth;
        // While the cap binds, the rendered edge cannot follow the pointer,
        // so the rect-based delta is container-scoped in *both* directions:
        // persisting it would overwrite the window-scoped preference with a
        // narrow value on an ordinary leftward jitter. Map the pointer delta
        // onto the state width instead; the visible width still renders under
        // the cap, the same snap the past-cap branch already accepts.
        const capBoundAtStart = startStateWidth > startWidth;
        const finalWidth = cappedByContainer
          ? clampSidebarWidth(startStateWidth, sidebarMinWidth)
          : capBoundAtStart
            ? clampSidebarWidth(
                startStateWidth + (rawWidth - startWidth),
                sidebarMinWidth,
              )
            : nextWidth;
        setSidebarWidth(finalWidth);
        writeSidebarWidth(finalWidth);
        teardown(true);
      }
      function handlePointerCancel(cancelEvent: PointerEvent) {
        if (cancelEvent.pointerId !== pointerId) return;
        setSidebarWidth(startStateWidth);
        teardown(true);
      }
      resizeTeardownRef.current = teardown;
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
      window.addEventListener('pointercancel', handlePointerCancel);
    },
    [
      collapsed,
      isRtl,
      mobileOpen,
      onCollapsedChange,
      sidebarRef,
      sidebarWidth,
      sidebarMinWidth,
      containerWidth,
    ],
  );

  return { sidebarWidth, sidebarMinWidth, isResizing, startResize };
}
