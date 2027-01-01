/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import { hasOpenModalSurface } from '../utils/dom';

export function isWebTerminalTarget(event: Event): boolean {
  const target = event.composedPath()[0] ?? event.target;
  return (
    target instanceof Element && target.closest('[data-web-terminal]') !== null
  );
}

export function isAnalysisTarget(event: Event): boolean {
  const target = event.composedPath()[0] ?? event.target;
  return (
    target instanceof Element &&
    target.closest('[data-web-shell-analysis-panel]') !== null
  );
}

export function useChatShortcuts(
  interactionBlocked: boolean,
  portalRoot: HTMLElement | null,
  handleClearScreen: () => void,
  handleRetry: () => void,
) {
  useEffect(() => {
    const onGlobalShortcut = (e: KeyboardEvent) => {
      if (interactionBlocked || isWebTerminalTarget(e)) return;
      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        // The compact toggle is gone; keep Ctrl+O suppressed everywhere so
        // the key never falls through to the browser's Open File dialog.
        if (e.key === 'o') {
          e.preventDefault();
          return;
        }
        if (e.key !== 'l' && e.key !== 'y') return;
        if (hasOpenModalSurface(portalRoot) || isAnalysisTarget(e)) return;
        e.preventDefault();
        if (e.key === 'l') handleClearScreen();
        else handleRetry();
      }
    };
    window.addEventListener('keydown', onGlobalShortcut, true);
    return () => window.removeEventListener('keydown', onGlobalShortcut, true);
  }, [interactionBlocked, handleClearScreen, handleRetry, portalRoot]);
}
