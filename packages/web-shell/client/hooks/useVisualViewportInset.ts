import { useLayoutEffect, type RefObject } from 'react';
import {
  visualViewportBottomInset,
  visualViewportContentBottomInset,
} from '../utils/visualViewportInset';

/**
 * Keeps `--web-shell-visual-viewport-inset-bottom`, the content-box
 * `--web-shell-chat-viewport-inset-bottom` (the occlusion left after the
 * shell's bottom safe-area padding, so it is not counted twice) and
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
      root.style.removeProperty('--web-shell-chat-viewport-inset-bottom');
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
      const paddingBottom = Number.parseFloat(
        getComputedStyle(root).paddingBottom,
      );
      const contentInset = visualViewportContentBottomInset(
        inset,
        paddingBottom,
      );
      root.style.setProperty(
        '--web-shell-visual-viewport-inset-bottom',
        `${inset}px`,
      );
      root.style.setProperty(
        '--web-shell-chat-viewport-inset-bottom',
        `${contentInset}px`,
      );
      if (contentInset > 0) {
        root.setAttribute('data-visual-viewport-occluded', '');
      } else {
        root.removeAttribute('data-visual-viewport-occluded');
      }
    };
    sync();
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
    window.addEventListener('resize', sync);
    return () => {
      viewport.removeEventListener('resize', sync);
      viewport.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      clear();
    };
  }, [rootRef, enabled]);
}
