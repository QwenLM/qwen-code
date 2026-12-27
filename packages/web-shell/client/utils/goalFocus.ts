/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import type { GoalRecord } from '@qwen-code/sdk/daemon';
import { hasVisibleGoal } from './goalGate';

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

/**
 * Restore focus to the host composer when a visible Goal strip disappears
 * while the user was actually working inside it. A background completion while
 * the user is reading elsewhere (including body focus) must not pull focus into
 * the composer.
 */
export function useGoalFocusFallback(
  goal: Pick<GoalRecord, 'goalId' | 'status'> | null | undefined,
  fallback: () => void,
): void {
  const visible = hasVisibleGoal(goal);
  const goalId = goal?.goalId;
  const visibleRef = useRef(visible);
  const fallbackRef = useRef(fallback);
  const focusedInStripRef = useRef(false);
  fallbackRef.current = fallback;

  useEffect(() => {
    if (!visible || !goalId) return;
    const isOwnStrip = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      const strip = target.closest<HTMLElement>(
        '[data-testid="goal-status-strip"]',
      );
      return strip?.dataset.goalId === goalId;
    };
    focusedInStripRef.current = isOwnStrip(document.activeElement);
    const onFocusIn = (event: FocusEvent) => {
      focusedInStripRef.current = isOwnStrip(event.target);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget == null) return;
      focusedInStripRef.current = isOwnStrip(event.relatedTarget);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = (event.composedPath()[0] ??
        event.target) as EventTarget | null;
      if (!isOwnStrip(target)) focusedInStripRef.current = false;
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [visible, goalId]);

  useEffect(() => {
    if (visibleRef.current && !visible) {
      const wasInsideStrip = focusedInStripRef.current;
      focusedInStripRef.current = false;
      if (wasInsideStrip) fallbackRef.current();
    }
    visibleRef.current = visible;
  }, [visible]);
}
