/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Terminal PR state aggregated across sessions attached to a worktree. */
export type DaemonGitWorktreeTerminalPrState = 'merged' | 'closed';

/**
 * Authoritative, lightweight server-side session ownership summary for a Git
 * worktree, aggregated across all registered workspaces sharing the same Git
 * repository (active sessions, archived sessions, and live bridge state).
 */
export interface DaemonGitWorktreeSessionSummary {
  /** Total unique sessions (active + archived + live-only) attached to this worktree. */
  totalCount: number;
  /** Unique non-archived sessions (including live-only) attached to this worktree. */
  activeCount: number;
  /** Unique archived sessions attached to this worktree. */
  archivedCount: number;
  /**
   * Unique live sessions currently running or waiting in this worktree across
   * any registered sibling workspace.
   */
  runningCount: number;
  /**
   * Registered workspace roots that hold at least one active (non-archived)
   * session in this worktree. Present when `activeCount > 0`.
   */
  activeWorkspaceCwds?: string[];
  /** Representative session id (running > active > archived, then latest activity). */
  primarySessionId?: string;
  /** Registered workspace root that owns `primarySessionId`. */
  primarySessionWorkspaceCwd?: string;
  /** Display title for `primarySessionId` when available from live state or sidecars. */
  primarySessionTitle?: string;
  /** Latest ISO-8601 activity timestamp observed across attached sessions. */
  latestActivityAt?: string;
  /**
   * Present when all relevant bound PRs across attached sessions have reached a
   * terminal state (`merged` or `closed`), ignoring review-only PRs when owned
   * PRs exist.
   */
  terminalPrState?: DaemonGitWorktreeTerminalPrState;
  /** True when at least one relevant bound PR across attached sessions is still open. */
  hasOpenPr?: boolean;
}
