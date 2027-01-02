/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { hasOpenOverlaySurface, isEditableTarget } from '../../utils/dom';

export { OPEN_OVERLAY_SURFACE_SELECTOR as OPEN_FLOATING_OVERLAY_SELECTOR } from '../../utils/dom';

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
  return hasOpenOverlaySurface(portalRoot);
}
