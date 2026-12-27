/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';

/**
 * Move focus to a fallback only when the previously focused control vanished
 * (or focus fell back to the document body); never steal focus from a control
 * the user moved to while an async goal action was in flight.
 */
export function focusIfFocusLost(
  focus: () => void,
  ownedRegion?: Element | null,
): void {
  const active = document.activeElement;
  if (
    !active ||
    active === document.body ||
    !active.isConnected ||
    (ownedRegion != null && ownedRegion.contains(active))
  ) {
    focus();
  }
}

export function useGoalFocusFallback(
  goal: { status: string } | null | undefined,
  fallback: () => void,
): void {
  const visible = goal != null && goal.status !== 'complete';
  const wasVisibleRef = useRef(visible);
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  useEffect(() => {
    if (wasVisibleRef.current && !visible) {
      focusIfFocusLost(() => fallbackRef.current());
    }
    wasVisibleRef.current = visible;
  }, [visible]);
}
