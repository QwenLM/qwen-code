/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isEditableTarget } from './utils/dom';

export function matchViewShortcut(
  e: KeyboardEvent,
  chatPane: HTMLElement | null,
) {
  if (e.repeat || e.isComposing || !(e.metaKey || e.ctrlKey)) return;

  // Physical keys keep the chords stable across layouts, including ISO keyboards.
  let shortcut: 'overview' | 'split' | 'sideTask';
  if (e.altKey) {
    if (
      e.code !== 'KeyN' ||
      e.shiftKey ||
      e.metaKey === e.ctrlKey ||
      e.defaultPrevented ||
      e.keyCode === 229 ||
      e.getModifierState('AltGraph')
    ) {
      return;
    }
    shortcut = 'sideTask';
  } else if (e.shiftKey && e.code === 'KeyO') {
    shortcut = 'overview';
  } else if (
    !e.shiftKey &&
    (e.code === 'Backslash' || e.code === 'IntlBackslash')
  ) {
    shortcut = 'split';
  } else {
    return;
  }

  // Resolve the real editor across shadow roots. Only the main composer may
  // start a side task; child composers share its editor marker.
  const target = e.composedPath()[0] ?? e.target;
  if (isEditableTarget(target)) {
    if (
      !(target instanceof Element) ||
      !target.closest('[data-web-shell-composer-editor]')
    )
      return;
    if (
      shortcut === 'sideTask' &&
      target.closest('[data-web-shell-chat-pane]') !== chatPane
    )
      return;
  }
  return shortcut;
}
