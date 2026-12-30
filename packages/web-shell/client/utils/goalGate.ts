/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  GoalLimitKind,
  GoalRecord,
  GoalSnapshotV2,
  GoalStatus,
} from '@qwen-code/sdk/daemon';

/** The slice of the daemon connection the Goal gate reads. */
export interface GoalGateConnection {
  sessionId?: string | undefined;
  goalState?: GoalSnapshotV2 | null | undefined;
  goalReadOnly?: boolean | undefined;
}

/**
 * Whether a local action must be held back because a Goal owns the session.
 *
 * Fails CLOSED while `goalState` is still hydrating: the session load clears
 * `loadingTranscript` (making the composer writable) before its `goal()` fetch
 * resolves, so an unknown Goal state on a real session has to read as "a Goal
 * may be active". Commands and automatic runs must not start against that
 * unknown ownership state.
 *
 * Read-only persisted goals loaded for display from an engine that does not
 * expose live goal control (`goalReadOnly: true`) do not own the session and
 * must not permanently block slash commands or scheduled runs.
 *
 * Command and automatic/manual run guards go through here. Ordinary chat
 * submissions are routed only by the session's streaming state.
 */
export function isGoalGateBlocked(connection: GoalGateConnection): boolean {
  return (
    connection.sessionId !== undefined &&
    (connection.goalState == null ||
      (connection.goalState.goal?.status === 'active' &&
        !connection.goalReadOnly))
  );
}

/** The slice of a Goal record the resume gate reads. */
export interface GoalResumeGateRecord {
  status: GoalStatus;
}

/**
 * Whether `resume` is a transition the reducer will accept for this Goal.
 *
 * Stated as the reducer states it (`reduceGoalControl`), not as an
 * approximation of it: every Goal resume affordance in the client goes through
 * here, so an offered Resume button cannot dead-end in an invalid-transition
 * 409 that the UI itself promised would not happen. The reducer accepts resume
 * for every stopped status -- an evidence-limited Goal resumes by restarting
 * its evidence window -- so status is the whole contract.
 */
export function canResumeGoal(goal: GoalResumeGateRecord): boolean {
  if (goal.status === 'complete' || goal.status === 'active') return false;
  return true;
}

/**
 * The budget kinds resume re-arms, derived from the SDK union so a newly added
 * budget bound fails type-checking here until classified. Evidence kinds are
 * the only non-budget members of `GoalLimitKind`; core's
 * `isGoalBudgetLimitKind` is the runtime counterpart.
 */
type BudgetGoalLimitKind = Exclude<
  GoalLimitKind,
  'evidence_catalog' | 'checkpoint_request'
>;
const BUDGET_LIMIT_KINDS: Record<BudgetGoalLimitKind, true> = {
  token_budget: true,
  turn_budget: true,
  time_budget: true,
};
function isBudgetLimitKind(
  kind: GoalLimitKind | undefined,
): kind is BudgetGoalLimitKind {
  return (
    kind !== undefined &&
    Object.prototype.hasOwnProperty.call(BUDGET_LIMIT_KINDS, kind)
  );
}

type GoalAuthorizationRecord = Pick<
  GoalRecord,
  | 'status'
  | 'limitKind'
  | 'tokensUsed'
  | 'tokenBudget'
  | 'turnCount'
  | 'turnBudget'
  | 'activeTimeMs'
  | 'activeTimeBudgetMs'
>;

/**
 * Whether resuming this stopped Goal re-arms a spent authorization window.
 * Core's reducer re-arms every spent ceiling on resume, including records that
 * predate `limitKind` and paused/blocked Goals whose ceiling was already spent;
 * an unspent paused Goal resumes without a confirmation.
 */
export function needsGoalAuthorization(goal: GoalAuthorizationRecord): boolean {
  if (goal.status === 'active' || goal.status === 'complete') return false;
  if (goal.status === 'usage_limited' && isBudgetLimitKind(goal.limitKind)) {
    return true;
  }
  return (
    (goal.tokenBudget !== undefined &&
      (goal.tokensUsed ?? 0) >= goal.tokenBudget) ||
    (goal.turnBudget !== undefined && goal.turnCount >= goal.turnBudget) ||
    (goal.activeTimeBudgetMs !== undefined &&
      goal.activeTimeMs >= goal.activeTimeBudgetMs)
  );
}

/**
 * Whether a Goal is still a navigation aid: an absent or completed goal is
 * hidden, matching the Goals listings' `complete` filter. The strip, the
 * sidebar's reservation/marker decision and the marker's own guard all read
 * this one predicate so the three surfaces cannot drift apart.
 */
export function hasVisibleGoal<T extends { status: GoalStatus }>(
  goal: T | null | undefined,
): goal is T {
  return goal != null && goal.status !== 'complete';
}
