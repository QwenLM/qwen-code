/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { hasOpenModalSurface, isEditableTarget } from '../../utils/dom';

export const OPEN_FLOATING_OVERLAY_SELECTOR =
  '[data-slot="popover-content"][data-state="open"], ' +
  '[data-slot="dropdown-menu-content"][data-state="open"], ' +
  '[data-slot="select-content"][data-state="open"]';

export function isEditableOrModalFocus(target: EventTarget | null): boolean {
  if (isEditableTarget(target)) return true;
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .xterm',
    ),
  );
}

export function hasOpenOverlayOverPanel(
  portalRoot: HTMLElement | null,
): boolean {
  if (hasOpenModalSurface(portalRoot)) return true;
  return (
    document.querySelector(OPEN_FLOATING_OVERLAY_SELECTOR) !== null ||
    (portalRoot?.querySelector(OPEN_FLOATING_OVERLAY_SELECTOR) ?? null) !== null
  );
}
