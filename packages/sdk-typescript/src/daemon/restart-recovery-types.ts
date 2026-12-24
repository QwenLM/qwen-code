/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** One session whose recovery classification is interrupted. */
export interface DaemonRestartRecoveryItem {
  sessionId: string;
  /** ISO timestamp of the newest undismissed prompt-ledger record in the scan tail. */
  lastActivityAt: string;
  /** `in_flight`, a terminal code such as `daemon_shutdown`, or `interrupted`. */
  interruption: string;
  /**
   * True when opt-in automatic restart continuation halted for this session
   * after reaching the crash-loop limit (3 consecutive unplanned crash
   * recoveries; tripped on the 4th unplanned interruption). Omitted otherwise.
   */
  autoContinueCircuitBroken?: boolean;
  /**
   * Consecutive prior unplanned crash recoveries recorded for this unfinished
   * turn when `autoContinueCircuitBroken` is true.
   */
  unplannedRecoveryCount?: number;
}

export interface DaemonRestartRecoveryBatchRequest {
  workspaces: string[];
  /**
   * Scan window in milliseconds. The daemon defaults to 24 hours and caps at
   * 30 days.
   */
  sinceMs?: number;
}

export interface DaemonWorkspaceRestartRecoverySnapshot {
  workspace: string;
  workspaceId: string;
  cwd: string;
  v: 1;
  items: DaemonRestartRecoveryItem[];
  truncated: boolean;
}

export interface DaemonWorkspaceRestartRecoveryError {
  workspace: string;
  workspaceId?: string;
  cwd?: string;
  error: { code: string; message: string; status: number };
}

export interface DaemonRestartRecoveryBatchResult {
  workspaces: Array<
    DaemonWorkspaceRestartRecoverySnapshot | DaemonWorkspaceRestartRecoveryError
  >;
}

export interface DaemonRestartRecoverySessionRef {
  workspace: string;
  sessionId: string;
}

export interface DaemonRestartRecoveryContinueRequest {
  sessions: DaemonRestartRecoverySessionRef[];
  /** Required to continue an `interrupted_turn` in a batch. */
  confirmToolTurn?: boolean;
}

export type DaemonRestartRecoveryContinueStatus =
  | 'accepted'
  | 'not_continuable'
  | 'confirmation_required'
  | 'rejected'
  | 'error';

export interface DaemonRestartRecoveryContinueResult {
  workspace: string;
  sessionId: string;
  status: DaemonRestartRecoveryContinueStatus;
  kind?:
    | 'clean'
    | 'interrupted_prompt'
    | 'interrupted_turn'
    | 'degraded_history';
  interruption?: 'none' | 'interrupted_prompt' | 'interrupted_turn';
  code?: string;
  /**
   * Discriminator for `restore_in_progress`: `restore_in_progress` for an
   * ordinary in-flight restore, `awaiting_abandoned_cleanup` when an abandoned
   * registration's cleanup has not settled. Matches the single-session REST and
   * ACP mappers.
   */
  reason?: 'restore_in_progress' | 'awaiting_abandoned_cleanup';
  /**
   * Set only on `restore_in_progress` results. `daemon_draining` and
   * `session_archiving` are retryable in nature but carry no flag, matching the
   * single-session mappers, so do not gate a retry loop on this field alone.
   */
  retryable?: boolean;
  /** Retry hint for `restore_in_progress`; the REST 409 carries it as a header. */
  retryAfterSeconds?: number;
  promptId?: string;
  lastEventId?: number;
  eventEpoch?: string;
}

export interface DaemonRestartRecoveryContinueBatchResult {
  results: DaemonRestartRecoveryContinueResult[];
}

export interface DaemonRestartRecoveryDismissRequest {
  sessions: DaemonRestartRecoverySessionRef[];
}

export type DaemonRestartRecoveryDismissStatus =
  | 'dismissed'
  | 'already_settled'
  | 'rejected'
  | 'error';

export interface DaemonRestartRecoveryDismissResult {
  workspace: string;
  sessionId: string;
  status: DaemonRestartRecoveryDismissStatus;
  code?: string;
}

export interface DaemonRestartRecoveryDismissBatchResult {
  results: DaemonRestartRecoveryDismissResult[];
}
