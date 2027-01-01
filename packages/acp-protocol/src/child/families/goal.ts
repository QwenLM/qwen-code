/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
} from '../methods.js';

/**
 * What the daemon asks of the child, about a live session. The turns towards a
 * Goal, which no prompt starts, are in `turn-control.ts`.
 */
export interface GoalRequests {
  /** A session that cannot keep a Goal has none, which is not an error. */
  [SERVE_CONTROL_EXT_METHODS.sessionGoalGet]: {
    params: { sessionId: string };
    result: SessionGoalResult;
  };
  /**
   * Refused with a `data.errorKind` and, but for the first, with the state of
   * the Goal in `data.current`: `untrusted_workspace` (`-32003`),
   * `goal_conflict` when the request expects another Goal or revision and
   * `goal_invalid_transition` when its status does not allow the action (both
   * `-32009`), and `goal_persist_failed` (`-32603`).
   */
  [SERVE_CONTROL_EXT_METHODS.sessionGoalControl]: {
    params: { sessionId: string; request: GoalControlRequest };
    result: GoalStateResponse;
  };
  /** Clears whatever Goal there is. A running turn goes on. */
  [SERVE_CONTROL_EXT_METHODS.sessionGoalClear]: {
    params: { sessionId: string };
    result: SessionGoalClearResult;
  };
}

export interface GoalNotifications {
  /**
   * The Goal of the session is another one or has another state. The daemon
   * only takes note that its list of sessions is out of date.
   */
  [CHILD_NOTIFICATIONS.goalChanged]: { params: { v: 1; sessionId: string } };
}

export interface SessionGoalResult {
  snapshot: GoalSnapshotV2;
  /** The Goal in short when it is active, for clients that predate `snapshot`. */
  active: {
    condition: string;
    /** Canonical Goal turns completed so far. */
    iterations: number;
    setAt: number;
    /** Why the Goal last stopped, or the verifier's most recent reason. */
    lastReason?: string;
  } | null;
}

export interface SessionGoalClearResult {
  /** False when there was no Goal. */
  cleared: boolean;
  /** The objective of the Goal that was cleared. */
  condition?: string;
  snapshot: GoalSnapshotV2;
}

export type GoalStatus =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'usage_limited'
  | 'complete';

export type GoalActivity = 'idle' | 'running' | 'verifying';

/** The bound that stopped a `usage_limited` Goal. */
export type GoalLimitKind =
  /** The first two are only in records of earlier versions. */
  | 'evidence_catalog'
  | 'checkpoint_request'
  | 'token_budget'
  | 'turn_budget'
  | 'time_budget';

export interface GoalRecord {
  goalId: string;
  /** Goes up when the objective changes, not with the status. */
  revision: number;
  objective: string;
  status: GoalStatus;
  /** The transcript record after which the evidence for this Goal begins. */
  evidenceCursor: { recordId: string | null };
  turnCount: number;
  /** How long the Goal had been active at `updatedAt`, waits included. */
  activeTimeMs: number;
  tokensUsed: number;
  /**
   * How far `tokensUsed`, `turnCount` and `activeTimeMs` may go before the
   * Goal stops. Resuming it then moves the limit and not the count.
   */
  tokenBudget?: number;
  turnBudget?: number;
  activeTimeBudgetMs?: number;
  /** The turn that summed up the work when the budget was spent. */
  windDownTurnId?: string;
  createdAt: number;
  updatedAt: number;
  /** Turns in a row that led to nothing; missing means zero. */
  noProgressTurns?: number;
  /** For the user to read; `limitKind` is the part to branch on. */
  lastReason?: string;
  limitKind?: GoalLimitKind;
}

export interface GoalOrder {
  goalId: string;
  revision: number;
  updatedAt: number;
}

export interface GoalSnapshotV2 {
  v: 2;
  goal: GoalRecord | null;
  activity: GoalActivity;
  /** The last Goal when there is none now, so that older news can be told. */
  clearedGoal?: GoalOrder;
}

export interface GoalStateResponse {
  snapshot: GoalSnapshotV2;
}

/** The longest `reason` of a pause, in code points. */
export const GOAL_PAUSE_REASON_MAX_CHARACTERS = 500;

/**
 * Every action but `create` names the Goal and the revision that it is meant
 * for. A field that is not listed makes the request invalid.
 */
export type GoalControlRequest =
  /** Refused as a conflict while there is a Goal. */
  | { action: 'create'; objective: string }
  | {
      action: 'replace';
      objective: string;
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'edit';
      objective: string;
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'pause';
      expectedGoalId: string;
      expectedRevision: number;
      /** Becomes `lastReason`; without one a pause removes the old reason. */
      reason?: string;
    }
  | {
      action: 'resume';
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'clear';
      expectedGoalId: string;
      expectedRevision: number;
    };
