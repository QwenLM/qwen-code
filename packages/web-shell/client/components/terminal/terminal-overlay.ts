/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function isImeComposing(
  event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>,
): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function preserveOverlayFocus(event: {
  target: EventTarget | null;
  preventDefault(): void;
}): void {
  const target = event.target;
  if (
    !(target instanceof Element) ||
    target.closest(
      'button, label, textarea, input, a, select, [role="menuitem"], [contenteditable="true"]',
    ) === null
  ) {
    event.preventDefault();
  }
}
