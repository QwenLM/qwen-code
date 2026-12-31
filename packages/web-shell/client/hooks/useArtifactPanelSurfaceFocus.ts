/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { getArtifactPanelTabStops } from '../components/artifacts/artifactUtils';
import { getShadowAwareActiveElement } from '../utils/dom';

function deepestActive(focused: Element | null): Element | null {
  while (focused?.shadowRoot?.activeElement) {
    focused = focused.shadowRoot.activeElement;
  }
  return focused;
}

export function useArtifactPanelSurfaceFocus({
  artifactPanelFullscreen,
  useFloatingArtifactPanel,
}: {
  artifactPanelFullscreen: boolean;
  useFloatingArtifactPanel: boolean;
}): (event: ReactKeyboardEvent<HTMLDivElement>) => void {
  return useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!artifactPanelFullscreen && !useFloatingArtifactPanel) return;
      if (
        event.defaultPrevented ||
        event.key !== 'Tab' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return;
      }
      if (!event.nativeEvent.composedPath().includes(event.currentTarget))
        return;
      const candidates = getArtifactPanelTabStops(event.currentTarget);
      const focused = deepestActive(
        getShadowAwareActiveElement(event.currentTarget),
      );
      if (candidates.length === 0) {
        if (focused === event.currentTarget) event.preventDefault();
        return;
      }
      // Radix's drawer loop only sees light DOM, so own Tab before it can
      // wrap from the filter past the file tree's shadow-root rows.
      const index = focused ? candidates.indexOf(focused as HTMLElement) : -1;
      const next =
        index < 0
          ? event.shiftKey
            ? candidates[candidates.length - 1]
            : candidates[0]
          : candidates[
              (index + (event.shiftKey ? -1 : 1) + candidates.length) %
                candidates.length
            ];
      event.preventDefault();
      event.stopPropagation();
      next?.focus();
    },
    [artifactPanelFullscreen, useFloatingArtifactPanel],
  );
}
