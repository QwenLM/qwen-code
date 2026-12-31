/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  type RefObject,
} from 'react';
import { applyFontScaleToElement, clampFontScale } from './font-scale';
import {
  FontScaleContext,
  type FontScaleContextValue,
} from './font-scale-context';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function useFontScale(): FontScaleContextValue {
  return useContext(FontScaleContext);
}

/**
 * Synchronizes `data-web-shell-font-scale` and `--web-shell-*` typography
 * custom properties onto both `[data-web-shell-root]` and
 * `[data-web-shell-portal-root]` elements (including ShadowRoot portals).
 */
export function useSyncFontScaleToElements(
  rootRef: RefObject<HTMLElement | null>,
  portalRoot: HTMLElement | null,
  onSync?: () => void,
): void {
  const { preference, scale } = useFontScale();
  const sync = useCallback(() => {
    const root = rootRef.current;
    applyFontScaleToElement(root, preference, scale);
    applyFontScaleToElement(portalRoot, preference, scale);
    if (portalRoot && portalRoot !== root) {
      const rootNode = portalRoot.getRootNode();
      if (typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot) {
        applyFontScaleToElement(
          rootNode.host as HTMLElement,
          preference,
          scale,
        );
      }
    }
    onSync?.();
  }, [onSync, portalRoot, preference, rootRef, scale]);
  useIsomorphicLayoutEffect(sync, [sync]);
  // Fallback when placed as a descendant of `rootRef`, where React runs child
  // layout effects before attaching the parent host ref.
  useEffect(() => {
    if (
      rootRef.current &&
      (rootRef.current.getAttribute('data-web-shell-font-scale') !==
        preference ||
        rootRef.current.style
          .getPropertyValue('--web-shell-font-scale')
          .trim() !== String(clampFontScale(scale)))
    ) {
      sync();
    }
  }, [preference, rootRef, scale, sync]);
}

export interface FontScaleRootSyncProps {
  rootRef: RefObject<HTMLElement | null>;
  portalRoot: HTMLElement | null;
  onSync?: () => void;
}

export function FontScaleRootSync({
  rootRef,
  portalRoot,
  onSync,
}: FontScaleRootSyncProps): null {
  useSyncFontScaleToElements(rootRef, portalRoot, onSync);
  return null;
}
