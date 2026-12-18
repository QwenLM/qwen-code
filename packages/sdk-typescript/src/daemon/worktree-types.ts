/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Worktree metadata returned when a session is created with worktree isolation. */
export interface DaemonWorktreeInfo {
  slug: string;
  path: string;
  /** Empty string while the worktree is detached (no branch ref). */
  branch: string;
  /**
   * The base tip the worktree was created from (its physical creation base).
   * A legacy sidecar without `worktreeBase` is restored from
   * `originalHeadCommit`, so this is populated on restore even for worktrees
   * persisted before the field. The commit fallback prefers the session's own
   * top-level start commit over this derived tip, so a plain session that
   * hands off into a worktree keeps its pre-handoff commits.
   */
  baseCommit?: string;
  /**
   * The branch the worktree was created from (its upstream base). The commit
   * fallback excludes commits reachable from it so integrating upstream does
   * not re-list pre-session work. Absent when unknown.
   */
  baseBranch?: string;
  /** Read-only stack metadata persisted with the worktree binding. */
  dependsOnSessionIds?: readonly string[];
  /** An owned checkout removed after capturing its retained snapshot. */
  worktreeRemoved?: { archiveKey: string };
  /** True only after a matching archive pair passed strict validation. */
  canRestore?: boolean;
}

/** Result of `POST /session/:id/worktree-branch` ("Create branch here"). */
export interface DaemonWorktreeBranchResult {
  sessionId: string;
  worktree: DaemonWorktreeInfo;
}

/** Result of `POST /session/:id/worktree-handoff` ("Hand off"). */
export interface DaemonWorktreeHandoffResult {
  sessionId: string;
  /** Null after handing off to the local checkout. */
  worktree: DaemonWorktreeInfo | null;
  currentCwd: string;
}
