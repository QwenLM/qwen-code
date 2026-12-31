/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { GoalSnapshotV2 } from '@qwen-code/sdk/daemon';
import { GoalActionConfirm } from '../GoalActionConfirm';
import { needsGoalAuthorization } from '../../utils/goalGate';
import {
  goalChangedSince,
  type GoalControlExpectation,
} from '../../utils/goalControlRequest';

type Goal = NonNullable<GoalSnapshotV2['goal']>;

export interface GoalResumeConfirmation {
  requestResume: () => void;
  confirmDialog: ReactNode;
}

export function useGoalResumeConfirmation({
  goal,
  onResume,
  busy = false,
  readOnly = false,
  focusFallback,
}: {
  goal: Goal | null;
  onResume?: (expected?: GoalControlExpectation) => void;
  busy?: boolean;
  readOnly?: boolean;
  focusFallback?: () => HTMLElement | null;
}): GoalResumeConfirmation {
  const [pending, setPending] = useState<GoalControlExpectation | null>(null);
  const restoreFocusRef = useRef(false);
  const focusFallbackRef = useRef(focusFallback);
  focusFallbackRef.current = focusFallback;
  const pendingStale = Boolean(
    pending &&
      (readOnly || !onResume || !goal || goalChangedSince(goal, pending)),
  );

  useEffect(() => {
    if (!pendingStale) return;
    restoreFocusRef.current = true;
    setPending(null);
  }, [pendingStale]);

  useEffect(() => {
    if (!restoreFocusRef.current || busy) return;
    restoreFocusRef.current = false;
    const active = document.activeElement;
    if (!active || active === document.body || !active.isConnected) {
      focusFallbackRef.current?.()?.focus();
    }
  }, [
    busy,
    goal?.goalId,
    goal?.revision,
    goal?.status,
    goal?.limitKind,
    pendingStale,
  ]);

  const requestResume = useCallback(() => {
    if (readOnly || !onResume) return;
    if (goal && needsGoalAuthorization(goal)) {
      setPending({
        goalId: goal.goalId,
        revision: goal.revision,
        status: goal.status,
        limitKind: goal.limitKind,
      });
      return;
    }
    onResume();
  }, [goal, onResume, readOnly]);

  const confirmDialog =
    !busy && !readOnly && goal && pending && !pendingStale ? (
      <GoalActionConfirm
        goal={goal}
        action="resume"
        onConfirm={() => {
          const expected = pending;
          setPending(null);
          restoreFocusRef.current = true;
          onResume?.(expected);
        }}
        onClose={() => setPending(null)}
      />
    ) : null;

  return { requestResume, confirmDialog };
}
