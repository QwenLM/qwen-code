/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { getShadowAwareActiveElement } from '../../utils/dom';

export function handleShadowDialogTab(
  event: ReactKeyboardEvent<HTMLDivElement>,
) {
  const panel = event.currentTarget;
  if (
    event.key !== 'Tab' ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.defaultPrevented ||
    !(panel.getRootNode() instanceof ShadowRoot)
  )
    return;
  // Radix checks document.activeElement, which is the shadow host.
  const active = getShadowAwareActiveElement(panel);
  if (!active || !panel.contains(active)) return;
  const tabbable = Array.from(
    panel.querySelectorAll<HTMLElement>(
      'a[href], button, input, select, textarea, summary, [tabindex]',
    ),
  ).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(':disabled') &&
      element.getClientRects().length > 0,
  );
  const first = tabbable[0];
  const last = tabbable[tabbable.length - 1];
  if (event.shiftKey ? active === first || active === panel : active === last) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}
