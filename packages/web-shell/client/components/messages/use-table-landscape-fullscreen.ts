/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  isCoarsePointerDevice,
  TOUCH_COMPOSER_QUERY,
} from '../../hooks/useIsTouchComposer';

// Portrait phones (including iPhone Pro Max ~440px and narrow foldables) stay
// well below this threshold, while portrait tablets (iPad 768px+) keep their
// already-wide portrait fullscreen layout without forced rotation.
export const MOBILE_LANDSCAPE_MAX_PORTRAIT_WIDTH = 640;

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
 */
export function useTableLandscapeFullscreen(isFullscreen: boolean): {
  isLandscapeRotated: boolean;
} {
  const [metrics, setMetrics] = useState<ViewportMetrics>(readViewportMetrics);
  const orientationLockedRef = useRef(false);
  const activeFullscreenRef = useRef(false);

  useEffect(() => {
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
    activeFullscreenRef.current = isFullscreen;
    if (!isFullscreen) return;
    const current = readViewportMetrics();
    if (
      !shouldRotateTableFullscreen({
        isFullscreen: true,
        ...current,
      })
    ) {
      return;
    }

    const orientation = getLockableOrientation();
    if (typeof orientation?.lock !== 'function') return;

    let active = true;
    try {
      void Promise.resolve(orientation.lock('landscape'))
        .then(() => {
          if (!active) {
            if (!activeFullscreenRef.current) {
              try {
                orientation.unlock?.();
              } catch {
                // Ignore unlock errors after unmount/exit.
              }
            }
            return;
          }
          orientationLockedRef.current = true;
        })
        .catch(() => {
          // iOS Safari, iOS PWA, and non-element-fullscreen browsers reject lock.
          // The CSS landscape stage handles landscape presentation seamlessly.
        });
    } catch {
      // Ignore synchronous throws on unsupported environments.
    }

    return () => {
      active = false;
      activeFullscreenRef.current = false;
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
