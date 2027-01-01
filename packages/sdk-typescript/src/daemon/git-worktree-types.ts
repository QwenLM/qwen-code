/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonGitWorktreeArtifacts } from './worktree-artifacts-types.js';
import type {
  DaemonGitWorktreeSessionSummary,
  DaemonGitWorktreeTerminalPrState,
} from './worktree-ownership-types.js';

export type {
  DaemonGitWorktreeArtifacts,
  DaemonGitWorktreeSessionSummary,
  DaemonGitWorktreeTerminalPrState,
};

/** Response from previewing artifact release for one worktree. */
export interface DaemonGitWorktreeArtifactReleasePreviewResult {
  v: 1;
  path: string;
  planId: string;
  releasableBytes: number;
  paths: string[];
  skipped: Array<{ path: string; reason: string }>;
  blocked: boolean;
  blockReason?: string;
  beforeBytes: number;
  afterBytes: number;
}

/** Response from executing artifact release for one worktree. */
export interface DaemonGitWorktreeArtifactReleaseResult {
  v: 1;
  path: string;
  planId: string;
  releasableBytes: number;
  paths: string[];
  skipped: Array<{ path: string; reason: string }>;
  blocked: boolean;
  blockReason?: string;
  beforeBytes: number;
  afterBytes: number;
  releasedBytes: number;
}
/** One worktree of the workspace's repository. */
export interface DaemonGitWorktree extends DaemonGitWorktreeArtifacts {
  /** Absolute path as git records it. */
  path: string;
  head: string;
  /** Short branch name; `null` when detached or bare. */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  /** Present when the worktree is locked; the reason when git recorded one. */
  locked?: string;
  /** Present when the directory is gone and git would prune the entry. */
  prunable?: string;
  /** The main worktree, listed first and never removable. */
  isMain: boolean;
  /**
   * True when this worktree is itself a registered daemon workspace (or
   * contains one) — never removable from the Worktrees tab.
   */
  isWorkspace: boolean;
  /**
   * Registered workspace root that owns this worktree when known (matching
   * registered workspace, managed worktree root owner, or primary session
   * owner). Absent on older daemons or unmanaged external worktrees with no
   * sessions.
   */
  ownerWorkspaceCwd?: string;
  /**
   * Authoritative server-side session summary aggregated across all registered
   * sibling workspaces sharing this Git repository. Absent on older daemons.
   */
  sessionSummary?: DaemonGitWorktreeSessionSummary;
  /** Present for worktrees Qwen Code created under `.qwen/worktrees/`. */
  slug?: string;
}

/** Response from `GET /workspaces/:workspace/git/worktrees`. */
export interface DaemonGitWorktreesResult {
  v: 1;
  workspaceCwd: string;
  /** `false` when the workspace is not a git repository. */
  available: boolean;
  worktrees: DaemonGitWorktree[];
}

/** Response from `GET /workspaces/:workspace/git/worktrees/status?path=`. */
export interface DaemonGitWorktreeStatus {
  v: 1;
  path: string;
  /** `false` when the working tree could not be read. */
  available: boolean;
  branch?: string | null;
  detached?: boolean;
  hasHead?: boolean;
  staged?: number;
  unstaged?: number;
  untracked?: number;
  conflicted?: number;
  ahead?: number;
  behind?: number;
}

/** Response from `POST /workspaces/:workspace/git/worktrees/remove`. */
export interface DaemonGitWorktreeRemoveResult {
  removed: true;
  path: string;
  /**
   * Present when git dropped the registration but the directory is still on
   * disk: the checkout's deletion failed, or the entry was stale and cleared
   * by a prune, which deletes no files.
   */
  directoryRemains?: true;
}
