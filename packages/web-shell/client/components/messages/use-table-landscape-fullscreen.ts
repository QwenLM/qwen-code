/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  isCoarsePointerDevice,
  TOUCH_COMPOSER_QUERY,
} from '../../hooks/useIsTouchComposer';

// Portrait phones (including iPhone Pro Max ~440px and narrow foldables) stay
// well below this threshold, while portrait tablets (iPad 768px+) keep their
// already-wide portrait fullscreen layout without forced rotation.
export const MOBILE_LANDSCAPE_MAX_PORTRAIT_WIDTH = 640;

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface LandscapeFullscreenInput {
  isFullscreen: boolean;
  isCoarsePointer: boolean;
  viewportWidth: number;
  viewportHeight: number;
}

export function shouldRotateTableFullscreen({
  isFullscreen,
  isCoarsePointer,
  viewportWidth,
  viewportHeight,
}: LandscapeFullscreenInput): boolean {
  return (
    isFullscreen &&
    isCoarsePointer &&
    viewportWidth > 0 &&
    viewportHeight > 0 &&
    viewportWidth < viewportHeight &&
    viewportWidth <= MOBILE_LANDSCAPE_MAX_PORTRAIT_WIDTH
  );
}

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Maps a viewport pointer event to the table's logical inline axis.
 * Under clockwise 90deg rotation, visual left->right runs along physical +Y.
 */
export function getLogicalInlinePos(
  point: { clientX: number; clientY: number },
  rotated: boolean,
): number {
  return rotated ? point.clientY : point.clientX;
}

/**
 * Returns a bounding rect's extent along the table's logical inline axis.
 */
export function getLogicalRectInlineSize(
  rect: Pick<RectLike, 'width' | 'height'>,
  rotated: boolean,
): number {
  return rotated ? rect.height : rect.width;
}

/**
 * Returns a bounding rect's logical block-start coordinate (increasing down the
 * table). Under clockwise 90deg rotation, visual top->bottom runs along -X.
 */
export function getLogicalBlockStart(
  rect: Pick<RectLike, 'top' | 'right'>,
  rotated: boolean,
): number {
  return rotated ? -rect.right : rect.top;
}

/**
 * Maps a viewport pointer to the rotated fullscreen stage's local CSS axes.
 * A `position: fixed` descendant of the transformed dialog uses that dialog as
 * its containing block, so `left`/`top` are stage-local rather than viewport
 * coordinates: logical inline runs along physical +Y and logical block along
 * physical -X measured from the viewport's right edge.
 */
export function getRotatedStagePointer(
  point: { clientX: number; clientY: number },
  viewportWidth: number,
): { left: number; top: number } {
  return { left: point.clientY, top: viewportWidth - point.clientX };
}

/**
 * Computes the frozen-column shadow's inline-start offset inside the table
 * shell from viewport bounding rects.
 */
export function getFrozenShadowInlineOffset(
  shellRect: Pick<RectLike, 'left' | 'top'>,
  headerRect: Pick<RectLike, 'left' | 'right' | 'top' | 'bottom'>,
  clientLeft: number,
  isRtl: boolean,
  rotated: boolean,
): number {
  if (rotated) {
    return Math.max(
      0,
      (isRtl ? headerRect.top - 14 : headerRect.bottom) -
        shellRect.top -
        clientLeft,
    );
  }
  return Math.max(
    0,
    (isRtl ? headerRect.left - 14 : headerRect.right) -
      shellRect.left -
      clientLeft,
  );
}

/**
 * Computes logical scroll deltas `(dx, dy)` for edge auto-scroll during drag
 * selection in both standard and clockwise-90deg rotated coordinates.
 */
export function getAutoScrollDelta(
  rect: Pick<RectLike, 'left' | 'right' | 'top' | 'bottom'>,
  pointer: { x: number; y: number },
  edge: number,
  step: (distance: number) => number,
  rotated: boolean,
): { dx: number; dy: number } {
  const pointerInline = rotated ? pointer.y : pointer.x;
  const inlineStart = rotated ? rect.top : rect.left;
  const inlineEnd = rotated ? rect.bottom : rect.right;
  const pointerBlock = rotated ? -pointer.x : pointer.y;
  const blockStart = rotated ? -rect.right : rect.top;
  const blockEnd = rotated ? -rect.left : rect.bottom;

  let dx = 0;
  let dy = 0;
  if (pointerInline < inlineStart + edge) {
    dx = -step(pointerInline - inlineStart);
  } else if (pointerInline > inlineEnd - edge) {
    dx = step(inlineEnd - pointerInline);
  }
  if (pointerBlock < blockStart + edge) {
    dy = -step(pointerBlock - blockStart);
  } else if (pointerBlock > blockEnd - edge) {
    dy = step(blockEnd - pointerBlock);
  }
  return { dx, dy };
}

/**
 * Clamps a viewport hit-test point into the visible data-cell area of the
 * scroller (excluding the sticky header and the left action gutter) in both
 * standard and clockwise-90deg rotated coordinates.
 */
export function clampTableBodyHitTestPoint({
  scrollerRect,
  scrollerClientWidth,
  scrollerClientHeight,
  headerRect,
  firstCellRect,
  lastCellRect,
  clientX,
  clientY,
  viewportWidth,
  viewportHeight,
  rotated,
}: {
  scrollerRect: RectLike;
  scrollerClientWidth: number;
  scrollerClientHeight: number;
  headerRect: RectLike | null;
  firstCellRect: RectLike;
  lastCellRect: RectLike;
  clientX: number;
  clientY: number;
  viewportWidth: number;
  viewportHeight: number;
  rotated: boolean;
}): { x: number; y: number } | null {
  if (rotated) {
    // Under clockwise 90deg rotation:
    // - Sticky thead sits at visual top = physical right (extent = headerRect.width).
    // - Untransformed scroller.clientHeight runs along physical X from rect.right to rect.left.
    // - Untransformed scroller.clientWidth runs along physical Y from rect.top to rect.bottom.
    const headerExtent = headerRect?.width ?? 0;
    const blockExtent = scrollerClientHeight || scrollerRect.width;
    const inlineExtent = scrollerClientWidth || scrollerRect.height;

    const left = Math.max(
      0,
      scrollerRect.left + 1,
      scrollerRect.right - blockExtent + 1,
    );
    const right = Math.min(
      viewportWidth - 1,
      scrollerRect.right - headerExtent - 1,
    );
    const top = Math.max(
      0,
      scrollerRect.top + 1,
      Math.min(firstCellRect.top, lastCellRect.top) + 1,
    );
    const bottom = Math.min(
      viewportHeight - 1,
      scrollerRect.bottom - 1,
      scrollerRect.top + inlineExtent - 1,
      Math.max(firstCellRect.bottom, lastCellRect.bottom) - 1,
    );
    if (left > right || top > bottom) return null;
    return {
      x: Math.min(Math.max(clientX, left), right),
      y: Math.min(Math.max(clientY, top), bottom),
    };
  }

  // RTL lays the columns out right-to-left, so the DOM-first cell is the
  // rightmost one and the DOM-last cell the leftmost: take the edges by
  // position, or the bounds invert and every hit test is skipped. The rotated
  // branch above pairs top/bottom the same way for the same reason.
  const headerHeight = headerRect?.height ?? 0;
  const left = Math.max(
    0,
    scrollerRect.left + 1,
    Math.min(firstCellRect.left, lastCellRect.left) + 1,
  );
  const right = Math.min(
    viewportWidth - 1,
    scrollerRect.right - 1,
    scrollerRect.left + (scrollerClientWidth || scrollerRect.width) - 1,
    Math.max(firstCellRect.right, lastCellRect.right) - 1,
  );
  const bottom = Math.min(
    viewportHeight - 1,
    scrollerRect.bottom - 1,
    scrollerRect.top + (scrollerClientHeight || scrollerRect.height) - 1,
  );
  const top = Math.max(0, scrollerRect.top + headerHeight + 1);
  if (left > right || top > bottom) return null;
  return {
    x: Math.min(Math.max(clientX, left), right),
    y: Math.min(Math.max(clientY, top), bottom),
  };
}

interface ViewportMetrics {
  isCoarsePointer: boolean;
  viewportWidth: number;
  viewportHeight: number;
}

function readViewportMetrics(): ViewportMetrics {
  if (typeof window === 'undefined') {
    return { isCoarsePointer: false, viewportWidth: 0, viewportHeight: 0 };
  }
  return {
    isCoarsePointer: isCoarsePointerDevice(),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  };
}

interface LockableScreenOrientation {
  lock?: (orientation: string) => Promise<void>;
  unlock?: () => void;
}

function getLockableOrientation(): LockableScreenOrientation | undefined {
  if (typeof screen === 'undefined' || !screen.orientation) return undefined;
  return screen.orientation as unknown as LockableScreenOrientation;
}

/**
 * Manages mobile portrait-to-landscape fullscreen presentation for tables.
 *
 * When a user on a portrait touch phone opens table fullscreen:
 * 1. Opportunistically requests `screen.orientation.lock('landscape')` for
 *    browsers that support it (silently ignored on iOS Safari / iOS PWA).
 * 2. While the viewport remains in portrait orientation, reports
 *    `isLandscapeRotated: true` so the fullscreen dialog renders inside a
 *    90-degree rotated landscape stage with mapped safe-area insets.
 * 3. Automatically clears `isLandscapeRotated` if the device physically rotates
 *    to landscape, preventing double-rotation.
 *
 * Reachability of step 1: the package never enters the Fullscreen API, and the
 * spec requires a fullscreen document for `lock()`. Chrome additionally permits
 * it for an installed PWA, and `manifest.webmanifest` ships `display:
 * standalone`, so the success path is reachable for installed Android PWAs —
 * the target for a native lock. Every other host (iOS Safari, iOS PWA, desktop,
 * Android browser tabs) takes the rejection path, where the CSS rotation in
 * step 2 carries the feature alone. The ownership/unlock state and its tests
 * guard both paths, not an unreachable one.
 */
export function useTableLandscapeFullscreen(isFullscreen: boolean): {
  isLandscapeRotated: boolean;
} {
  const [metrics, setMetrics] = useState<ViewportMetrics>(readViewportMetrics);
  const orientationLockedRef = useRef(false);
  const lockGenerationRef = useRef(0);
  // 0 means no active fullscreen session currently wants an orientation lock;
  // a positive number is the generation token of the latest lock request.
  const wantedLockGenRef = useRef(0);

  useIsomorphicLayoutEffect(() => {
    if (!isFullscreen || typeof window === 'undefined') return;

    const updateMetrics = () => {
      const next = readViewportMetrics();
      setMetrics((current) =>
        current.isCoarsePointer === next.isCoarsePointer &&
        current.viewportWidth === next.viewportWidth &&
        current.viewportHeight === next.viewportHeight
          ? current
          : next,
      );
    };

    updateMetrics();
    window.addEventListener('resize', updateMetrics);
    window.addEventListener('orientationchange', updateMetrics);
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener('resize', updateMetrics);

    const mediaQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(TOUCH_COMPOSER_QUERY)
        : undefined;
    mediaQuery?.addEventListener?.('change', updateMetrics);

    return () => {
      window.removeEventListener('resize', updateMetrics);
      window.removeEventListener('orientationchange', updateMetrics);
      visualViewport?.removeEventListener('resize', updateMetrics);
      mediaQuery?.removeEventListener?.('change', updateMetrics);
    };
  }, [isFullscreen]);

  useEffect(() => {
    const generation = ++lockGenerationRef.current;
    if (!isFullscreen) {
      wantedLockGenRef.current = 0;
      return;
    }
    const current = readViewportMetrics();
    if (
      !shouldRotateTableFullscreen({
        isFullscreen: true,
        ...current,
      })
    ) {
      wantedLockGenRef.current = 0;
      return;
    }

    const orientation = getLockableOrientation();
    if (typeof orientation?.lock !== 'function') {
      wantedLockGenRef.current = 0;
      return;
    }

    wantedLockGenRef.current = generation;
    try {
      void Promise.resolve(orientation.lock('landscape'))
        .then(() => {
          if (wantedLockGenRef.current !== generation) {
            if (wantedLockGenRef.current === 0) {
              try {
                orientation.unlock?.();
              } catch {
                // Ignore unlock errors after unmount/exit.
              }
            } else {
              // A newer fullscreen session is active and still wants the lock;
              // record that the screen is now locked so exit cleans it up even
              // if the newer lock() promise later rejects.
              orientationLockedRef.current = true;
            }
            return;
          }
          orientationLockedRef.current = true;
        })
        .catch(() => {
          if (wantedLockGenRef.current === generation) {
            wantedLockGenRef.current = 0;
          }
          // iOS Safari, iOS PWA, and non-element-fullscreen browsers reject lock.
          // The CSS landscape stage handles landscape presentation seamlessly.
        });
    } catch {
      // A synchronous throw leaves no pending promise for this generation, so
      // release the token here too — otherwise an earlier still-pending lock
      // would see a live owner and skip its unlock.
      if (wantedLockGenRef.current === generation) {
        wantedLockGenRef.current = 0;
      }
    }

    return () => {
      if (wantedLockGenRef.current === generation) {
        wantedLockGenRef.current = 0;
      }
      if (orientationLockedRef.current) {
        orientationLockedRef.current = false;
        try {
          orientation.unlock?.();
        } catch {
          // Ignore unlock errors on unsupported environments.
        }
      }
    };
  }, [isFullscreen]);

  const isLandscapeRotated = shouldRotateTableFullscreen({
    isFullscreen,
    ...metrics,
  });

  return { isLandscapeRotated };
}
