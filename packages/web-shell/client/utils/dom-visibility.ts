/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function parent(element: HTMLElement) {
  const root = element.getRootNode();
  return (
    element.parentElement ??
    (root instanceof ShadowRoot && root.host instanceof HTMLElement
      ? root.host
      : null)
  );
}

export function hidden(button: HTMLElement) {
  if (!button.isConnected) return true;
  for (let node: HTMLElement | null = button; node; node = parent(node)) {
    if (node.matches('[hidden], [inert], [data-pane-hidden]')) return true;
    if (!button.checkVisibility && getComputedStyle(node).display === 'none')
      return true;
  }
  if (button.checkVisibility)
    return !button.checkVisibility({ visibilityProperty: true });
  return getComputedStyle(button).visibility === 'hidden';
}
