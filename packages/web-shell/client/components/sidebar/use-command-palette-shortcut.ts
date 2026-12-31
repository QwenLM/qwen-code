/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import {
  getShadowAwareActiveElement,
  hasOpenModalSurface,
  isEditableTarget,
} from '../../utils/dom';
import { useWebShellPortalRoot } from '../../portalRoot';

const EDITABLE_PALETTE_TARGET_SELECTOR =
  'input, textarea, select, [contenteditable="true"], .cm-editor';

function isEditablePaletteTarget(target: HTMLElement | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.closest(EDITABLE_PALETTE_TARGET_SELECTOR)) return true;
  return isEditableTarget(target) && !target.closest('[data-keyboard-scope]');
}

function isWebTerminalTarget(event: KeyboardEvent): boolean {
  const target = (event.composedPath()[0] ?? event.target) as Element | null;
  return Boolean(
    target instanceof Element && target.closest('[data-web-terminal], .xterm'),
  );
}

export interface UseCommandPaletteShortcutOptions {
  enabled: boolean;
  open: boolean;
  disabled?: boolean;
  onOpen: (trigger: HTMLElement | null) => void;
  onClose: () => void;
}

export function useCommandPaletteShortcut({
  enabled,
  open,
  disabled = false,
  onOpen,
  onClose,
}: UseCommandPaletteShortcutOptions): void {
  const portalRoot = useWebShellPortalRoot();

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing || event.keyCode === 229) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
        return;
      }
      if (event.code !== 'KeyK' && event.key.toLowerCase() !== 'k') return;

      if (open) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }

      if (disabled) return;
      if (isWebTerminalTarget(event)) return;

      const target = (event.composedPath()[0] ??
        event.target) as HTMLElement | null;
      if (
        isEditablePaletteTarget(target) &&
        !target?.closest('[data-web-shell-composer-editor]')
      ) {
        return;
      }
      if (hasOpenModalSurface(portalRoot)) return;

      const active =
        (target instanceof Element
          ? (getShadowAwareActiveElement(target) as HTMLElement | null)
          : null) ??
        (document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null);
      event.preventDefault();
      event.stopPropagation();
      onOpen(active);
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [disabled, enabled, onClose, onOpen, open, portalRoot]);
}
