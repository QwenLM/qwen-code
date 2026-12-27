/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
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
}: {
  goal: Goal | null;
  onResume?: (expected?: GoalControlExpectation) => void;
  busy?: boolean;
}): GoalResumeConfirmation {
  const [pending, setPending] = useState<GoalControlExpectation | null>(null);
  const pendingStale = Boolean(
    pending && (!goal || goalChangedSince(goal, pending)),
  );

  useEffect(() => {
    if (pendingStale) setPending(null);
  }, [pendingStale]);

  const requestResume = useCallback(() => {
    if (!onResume) return;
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
  }, [goal, onResume]);

  const confirmDialog =
    !busy && goal && pending && !pendingStale ? (
      <GoalActionConfirm
        goal={goal}
        action="resume"
        onConfirm={() => {
          const expected = pending;
          setPending(null);
          onResume?.(expected);
        }}
        onClose={() => setPending(null)}
      />
    ) : null;

  return { requestResume, confirmDialog };
}
