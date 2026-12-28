/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One `/autofix-pr` watch of a workspace's clone, as `qwen autofix-pr status`
 * lists it (`GET /autofix-pr/watches`, advertised as `autofix_pr_watches`).
 */
export interface DaemonAutofixPrWatch {
  strict?: boolean;
  health?:
    | 'initializing'
    | 'watching'
    | 'fixing'
    | 'stalled'
    | 'degraded'
    | 'needs_human'
    | 'paused'
    | 'completed';
  activity?: {
    events: Array<{ kind: string; at: string }>;
    lastFix?: { kind: string; at: string };
  };
  pr: number;
  /** `<owner>/<repo>`. */
  repo: string;
  host: string;
  url: string;
  headRefName: string;
  /** The PR head the watch knows of. */
  headSha: string;
  pushes: number;
  maxPushes: number;
  /** The session that owns the watch: maybe no session of this daemon. */
  session: string;
  /** Workspace of the daemon-confirmed native owner of this session and task. */
  nativeWorkspaceId?: string;
  preparedAt: string | null;
  /** The last run of the watch's own gate. */
  lastCheck: string | null;
  /** Whether `lastCheck` is within two of the watch's intervals. */
  checkedRecently: boolean;
  /** The last round's snapshot. */
  lastRound: string | null;
  /** The gate saw the PR end, and the watch was not cleaned up. */
  stopped: 'merged' | 'closed' | null;
  /** The task `schedule` recorded, or null for a `--once` round. */
  watch: {
    every: number;
    reply: boolean;
    resolve?: boolean;
    instructions: string;
    task?: string;
  } | null;
  /** Watch settings preserved when `cleanup` ended a watch while keeping its
   * worktree, without the ended `task` id. */
  lastWatch?: {
    every: number;
    reply: boolean;
    resolve?: boolean;
    instructions: string;
  } | null;
  /** A `cleanup` that kept the worktree ended the watch. */
  ended: { at: string; reason: string } | null;
  /** Items the watch left for a person, newest last. */
  needsHuman: Array<{ sha: string; at: string; text: string }>;
  worktreeExists: boolean;
  /** True when the watch operates directly in the user's checkout (`--in-place`). */
  inPlace?: boolean;
  /** A background fix's attempt: `fresh` while it has not ended. */
  fix: {
    attempt: string | null;
    startedAt: string | null;
    fresh: boolean;
  } | null;
}
