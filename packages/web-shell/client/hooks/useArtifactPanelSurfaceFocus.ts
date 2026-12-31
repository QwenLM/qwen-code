/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useLayoutEffect,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { getArtifactPanelTabStops } from '../components/artifacts/artifactUtils';
import { getShadowAwareActiveElement } from '../utils/dom';

function moveFocus(
  event: KeyboardEvent | ReactKeyboardEvent<HTMLDivElement>,
  candidates: HTMLElement[],
  focused: Element | null,
): void {
  if (candidates.length === 0) {
    if (focused === event.currentTarget) event.preventDefault();
    return;
  }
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
}

function deepestActive(focused: Element | null): Element | null {
  while (focused?.shadowRoot?.activeElement) {
    focused = focused.shadowRoot.activeElement;
  }
  return focused;
}

export function useArtifactPanelSurfaceFocus({
  artifactPanelOpen,
  artifactPanelFullscreen,
  useFloatingArtifactPanel,
  portalRoot,
  surfaceRef,
}: {
  artifactPanelOpen: boolean;
  artifactPanelFullscreen: boolean;
  useFloatingArtifactPanel: boolean;
  portalRoot: HTMLElement | null;
  surfaceRef: RefObject<HTMLDivElement | null>;
}): (event: ReactKeyboardEvent<HTMLDivElement>) => void {
  const handleArtifactPanelSurfaceKeyDown = useCallback(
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
      if (artifactPanelFullscreen && !useFloatingArtifactPanel) {
        const root = portalRoot ?? document;
        for (const host of root.querySelectorAll<HTMLElement>(
          '[data-web-shell-toast-host]',
        )) {
          if (event.currentTarget.contains(host)) continue;
          candidates.push(...getArtifactPanelTabStops(host));
        }
      }
      // Radix's drawer loop only sees light DOM, so own Tab before it can
      // wrap from the filter past the file tree's shadow-root rows. The
      // elevated fullscreen toast host is outside the surface DOM, so include
      // its focusable controls in the same cycle.
      moveFocus(
        event,
        candidates,
        deepestActive(getShadowAwareActiveElement(event.currentTarget)),
      );
    },
    [artifactPanelFullscreen, useFloatingArtifactPanel, portalRoot],
  );

  useLayoutEffect(() => {
    if (
      !artifactPanelOpen ||
      !artifactPanelFullscreen ||
      useFloatingArtifactPanel
    ) {
      return;
    }
    const handleToastTab = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.key !== 'Tab' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return;
      }
      const host = event
        .composedPath()
        .find(
          (node): node is HTMLElement =>
            node instanceof HTMLElement &&
            node.hasAttribute('data-web-shell-toast-host'),
        );
      const surface = surfaceRef.current;
      if (!host || !surface || surface.contains(host)) return;
      const root = portalRoot ?? document;
      if (portalRoot && !portalRoot.contains(host)) return;
      const candidates: HTMLElement[] = [];
      for (const toastHost of root.querySelectorAll<HTMLElement>(
        '[data-web-shell-toast-host]',
      )) {
        if (!surface.contains(toastHost)) {
          candidates.push(...getArtifactPanelTabStops(toastHost));
        }
      }
      candidates.push(...getArtifactPanelTabStops(surface));
      moveFocus(event, candidates, deepestActive(document.activeElement));
    };
    document.addEventListener('keydown', handleToastTab, true);
    return () => document.removeEventListener('keydown', handleToastTab, true);
  }, [
    artifactPanelFullscreen,
    artifactPanelOpen,
    portalRoot,
    surfaceRef,
    useFloatingArtifactPanel,
  ]);

  return handleArtifactPanelSurfaceKeyDown;
}
