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

function deepActiveElement(): Element | null {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function eventTarget(event: Event): EventTarget | null {
  return (event.composedPath?.()[0] ?? event.target) as EventTarget | null;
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
    const isOwnFocusOwner = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      const strip = target.closest<HTMLElement>(
        '[data-testid="goal-status-strip"]',
      );
      if (strip?.dataset.goalId === goalId) return true;
      const dialogOwner = target.closest<HTMLElement>(
        '[data-goal-focus-owner]',
      );
      return dialogOwner?.dataset.goalFocusOwner === goalId;
    };
    focusedInStripRef.current = isOwnFocusOwner(deepActiveElement());
    const onFocusIn = (event: FocusEvent) => {
      focusedInStripRef.current = isOwnFocusOwner(eventTarget(event));
    };
    const onFocusOut = (event: FocusEvent) => {
      const oldTarget = eventTarget(event);
      queueMicrotask(() => {
        if (oldTarget instanceof Element && oldTarget.isConnected) {
          focusedInStripRef.current = isOwnFocusOwner(deepActiveElement());
        }
      });
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!isOwnFocusOwner(eventTarget(event)))
        focusedInStripRef.current = false;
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
