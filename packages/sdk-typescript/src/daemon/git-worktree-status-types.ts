/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Request body for `POST /workspaces/:workspace/git/worktrees/statuses`. */
export interface DaemonGitWorktreeStatusBatchRequest {
  paths: string[];
}

export interface DaemonGitWorktreeStatusBatchAvailable {
  path: string;
  available: true;
  branch: string | null;
  detached: boolean;
  hasHead: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  ahead: number;
  behind: number;
}

export interface DaemonGitWorktreeStatusBatchUnavailable {
  path: string;
  available: false;
}

export interface DaemonGitWorktreeStatusBatchError {
  path: string;
  error: 'status_unavailable';
}

export type DaemonGitWorktreeStatusBatchItem =
  | DaemonGitWorktreeStatusBatchAvailable
  | DaemonGitWorktreeStatusBatchUnavailable
  | DaemonGitWorktreeStatusBatchError;

/** Response from `POST /workspaces/:workspace/git/worktrees/statuses`. */
export interface DaemonGitWorktreeStatusesResult {
  v: 1;
  items: DaemonGitWorktreeStatusBatchItem[];
}
