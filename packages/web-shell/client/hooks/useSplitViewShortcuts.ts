/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import { useWebShellPortalRoot } from '../portalRoot';
import { getShadowAwareActiveElement, isEditableTarget } from '../utils/dom';

const OPEN_MODAL_SURFACE_SELECTOR =
  '[data-slot="dialog-content"][data-state="open"], ' +
  '[data-slot="alert-dialog-content"][data-state="open"], ' +
  '[data-slot="drawer-content"][data-state="open"]';

const BLOCKED_KEYBOARD_SCOPE_SELECTOR =
  '[data-web-terminal], ' +
  '[data-web-shell-permission-panel], ' +
  '[data-web-shell-ask-panel], ' +
  '[role="alertdialog"], ' +
  '[role="menu"], ' +
  '[role="listbox"], ' +
  '[data-slot="popover-content"][data-state="open"]';

function isBlockedElement(node: EventTarget | Element | null): boolean {
  if (!node) return false;
  if (isEditableTarget(node)) return true;
  return (
    node instanceof Element &&
    node.closest(BLOCKED_KEYBOARD_SCOPE_SELECTOR) !== null
  );
}

function hasOpenModalSurface(portalRoot: HTMLElement | null): boolean {
  return (
    document.querySelector(OPEN_MODAL_SURFACE_SELECTOR) !== null ||
    (portalRoot?.querySelector(OPEN_MODAL_SURFACE_SELECTOR) ?? null) !== null
  );
}

function deepActiveElement(root: Document | ShadowRoot): Element | null {
  let active = root.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

export function shouldIgnoreSplitShortcut(
  event: KeyboardEvent,
  options: {
    pickerOpen: boolean;
    portalRoot: HTMLElement | null;
  },
): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return true;
  }
  if (options.pickerOpen) return true;
  if (hasOpenModalSurface(options.portalRoot)) return true;

  const target = event.composedPath?.()[0] ?? event.target;
  if (isBlockedElement(target)) return true;

  const docActive = deepActiveElement(document);
  if (docActive && docActive !== target && isBlockedElement(docActive)) {
    return true;
  }

  const portalActive = options.portalRoot
    ? getShadowAwareActiveElement(options.portalRoot)
    : null;
  if (
    portalActive &&
    portalActive !== target &&
    portalActive !== docActive &&
    isBlockedElement(portalActive)
  ) {
    return true;
  }

  return false;
}

export interface UseSplitViewShortcutsOptions {
  pickerOpen: boolean;
  paneCount: number;
  pendingCount: number;
  maximizedPaneId: string | null;
  onRestoreMaximize: () => void;
  onGoToPendingPane: () => void;
  onCyclePane: (direction: 1 | -1) => void;
}

/**
 * SplitView-scoped keyboard shortcuts:
 * - `Escape`: restore tiled layout when a pane is maximized.
 * - `Alt+Shift+P`: jump to the next pane awaiting approval/input.
 * - `Alt+Shift+]` / `Alt+Shift+[`: cycle focus (and maximize target) across panes.
 *
 * Strictly yields to editable fields, CodeMirror composers, approval overlays,
 * open modals/drawers, popovers/menus, the session picker, and Web Terminal.
 */
export function useSplitViewShortcuts({
  pickerOpen,
  paneCount,
  pendingCount,
  maximizedPaneId,
  onRestoreMaximize,
  onGoToPendingPane,
  onCyclePane,
}: UseSplitViewShortcutsOptions): void {
  const portalRoot = useWebShellPortalRoot();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnoreSplitShortcut(event, { pickerOpen, portalRoot })) return;

      if (
        event.key === 'Escape' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        if (!maximizedPaneId) return;
        event.preventDefault();
        onRestoreMaximize();
        return;
      }

      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) {
        return;
      }

      if (event.code === 'KeyP') {
        if (pendingCount === 0) return;
        event.preventDefault();
        onGoToPendingPane();
        return;
      }

      if (event.code === 'BracketRight') {
        if (paneCount < 2) return;
        event.preventDefault();
        onCyclePane(1);
        return;
      }

      if (event.code === 'BracketLeft') {
        if (paneCount < 2) return;
        event.preventDefault();
        onCyclePane(-1);
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [
    maximizedPaneId,
    onCyclePane,
    onGoToPendingPane,
    onRestoreMaximize,
    paneCount,
    pendingCount,
    pickerOpen,
    portalRoot,
  ]);
}
