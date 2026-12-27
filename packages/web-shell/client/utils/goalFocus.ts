/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Move focus to a fallback only when the previously focused control vanished
 * (or focus fell back to the document body); never steal focus from a control
 * the user moved to while an async goal action was in flight.
 */
export function focusIfFocusLost(
  focus: () => void,
  activeWithinSelector?: string,
): void {
  const active = document.activeElement;
  if (
    !active ||
    active === document.body ||
    !active.isConnected ||
    (activeWithinSelector !== undefined &&
      active.closest(activeWithinSelector) !== null)
  ) {
    focus();
  }
}
