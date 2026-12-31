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

function elementInRoot(node: Element, root: Node): Element | null {
  let current: Node = node;
  while (current.getRootNode() !== root) {
    const currentRoot = current.getRootNode();
    const host =
      'host' in currentRoot ? (currentRoot as ShadowRoot).host : null;
    if (!host) return null;
    current = host;
  }
  return current instanceof Element ? current : null;
}

function followsInOrder(
  from: Element,
  to: Element,
  backwards: boolean,
): boolean {
  if (from === to) return false;
  const position = from.compareDocumentPosition(to);
  return backwards
    ? Boolean(position & Node.DOCUMENT_POSITION_PRECEDING)
    : Boolean(position & Node.DOCUMENT_POSITION_FOLLOWING);
}

function nativeCanContinue(
  focused: Element,
  candidates: readonly HTMLElement[],
  backwards: boolean,
): boolean {
  const focusedRoot = focused.getRootNode();
  return candidates.some((candidate) => {
    const candidateRoot = candidate.getRootNode();
    if (candidateRoot === focusedRoot) {
      return (
        (!backwards && focused.contains(candidate)) ||
        followsInOrder(focused, candidate, backwards)
      );
    }
    const candidateProxy = elementInRoot(candidate, focusedRoot);
    if (
      candidateProxy &&
      ((!backwards && focused.contains(candidateProxy)) ||
        followsInOrder(focused, candidateProxy, backwards))
    ) {
      return true;
    }
    const focusedProxy = elementInRoot(focused, candidateRoot);
    return Boolean(
      focusedProxy && followsInOrder(focusedProxy, candidate, backwards),
    );
  });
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
      const first = candidates[0];
      const last = candidates[candidates.length - 1];
      if (!first || !last) {
        if (focused === event.currentTarget) event.preventDefault();
        return;
      }
      const index = candidates.indexOf(focused as HTMLElement);
      if (index < 0 && focused && focused !== event.currentTarget) {
        if (nativeCanContinue(focused, candidates, event.shiftKey)) return;
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (useFloatingArtifactPanel) {
        // Radix's drawer loop only sees light DOM, so own Tab before it can
        // wrap from the filter past the file tree's shadow-root rows.
        const next =
          index < 0
            ? event.shiftKey
              ? last
              : first
            : candidates[
                (index + (event.shiftKey ? -1 : 1) + candidates.length) %
                  candidates.length
              ];
        event.preventDefault();
        event.stopPropagation();
        next?.focus();
        return;
      }
      if (!event.shiftKey && focused === last) {
        event.preventDefault();
        first.focus();
      } else if (
        event.shiftKey &&
        (focused === first || focused === event.currentTarget)
      ) {
        event.preventDefault();
        last.focus();
      }
    },
    [artifactPanelFullscreen, useFloatingArtifactPanel],
  );
}
