import { useLayoutEffect, type RefObject } from 'react';
import { visualViewportBottomInset } from '../utils/visualViewportInset';

/**
 * Keeps `--web-shell-visual-viewport-inset-bottom` and
 * `data-visual-viewport-occluded` in sync on `rootRef` while an overlay
 * software keyboard can cover the layout viewport (iOS Safari and compact
 * mobile shells).
 */
export function useVisualViewportInset(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): void {
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const clear = () => {
      root.style.removeProperty('--web-shell-visual-viewport-inset-bottom');
      root.removeAttribute('data-visual-viewport-occluded');
    };
    if (!enabled) {
      clear();
      return;
    }
    const viewport = window.visualViewport;
    if (!viewport) {
      clear();
      return;
    }
    const sync = () => {
      const inset = visualViewportBottomInset(
        root.getBoundingClientRect(),
        viewport,
      );
      root.style.setProperty(
        '--web-shell-visual-viewport-inset-bottom',
        `${inset}px`,
      );
      if (inset > 0) {
        root.setAttribute('data-visual-viewport-occluded', '');
      } else {
        root.removeAttribute('data-visual-viewport-occluded');
      }
    };
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => sync());
    observer?.observe(root, { box: 'border-box' });
    sync();
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
    window.addEventListener('resize', sync);
    return () => {
      observer?.disconnect();
      viewport.removeEventListener('resize', sync);
      viewport.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      clear();
    };
  }, [rootRef, enabled]);
}
