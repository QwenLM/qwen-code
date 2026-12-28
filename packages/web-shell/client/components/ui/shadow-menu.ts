/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FocusEvent, KeyboardEvent } from 'react';

const enabledItem = '[role^="menuitem"]:not([data-disabled])';

// Radix's focus search skips items because document.activeElement stays the host.
export function focusFirstShadowMenuItem(event: FocusEvent<HTMLDivElement>) {
  const menu = event.currentTarget;
  if (
    event.target !== menu ||
    !(menu.getRootNode() instanceof ShadowRoot) ||
    !menu.matches(':focus-visible')
  )
    return;
  event.preventDefault();
  menu.querySelector<HTMLElement>(enabledItem)?.focus();
}

export function handleShadowMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
  const menu = event.currentTarget;
  const root = menu.getRootNode();
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !(root instanceof ShadowRoot) ||
    !['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageUp', 'PageDown'].includes(
      event.key,
    )
  )
    return;
  const items = Array.from(menu.querySelectorAll<HTMLElement>(enabledItem));
  const current = items.findIndex((item) => item === root.activeElement);
  const next =
    event.key === 'Home' || event.key === 'PageUp'
      ? 0
      : event.key === 'End' || event.key === 'PageDown'
        ? items.length - 1
        : current + (event.key === 'ArrowDown' ? 1 : -1);
  event.preventDefault();
  event.stopPropagation();
  items[Math.max(0, Math.min(items.length - 1, next))]?.focus();
}
