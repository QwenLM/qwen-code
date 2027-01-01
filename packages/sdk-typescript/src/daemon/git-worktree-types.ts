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

/** Root filesystem entry kind for a worktree's `node_modules` directory. */
export type DaemonGitWorktreeHibernateDependencyRootKind =
  | 'directory'
  | 'symlink'
  | 'missing'
  | 'unsupported';

/** Read-only dependency diagnostics for a worktree hibernate preview. */
export interface DaemonGitWorktreeHibernateDependencies {
  present: boolean;
  rootKind: DaemonGitWorktreeHibernateDependencyRootKind;
  packageManagerDeclared?: string;
  packageManagerInstalled?: string;
  lockfileMatchesInstalled: boolean | null;
  /**
   * Bounded single-link byte estimate under `node_modules`. `null` when
   * unknown, unsafe, or truncated by budget; never guaranteed reclaimable
   * physical disk space.
   */
  estimatedBytes: number | null;
}

/** Read-only build-output diagnostics for a worktree hibernate preview. */
export interface DaemonGitWorktreeHibernateBuildOutputs {
  /**
   * Bounded single-link byte estimate for ignored untracked build outputs.
   * `null` when unknown, unsafe, or truncated by budget.
   */
  estimatedBytes: number | null;
}

/** Read-only snapshot eligibility diagnostics for a worktree hibernate preview. */
export interface DaemonGitWorktreeHibernateSnapshot {
  required: boolean;
  dirty: boolean | null;
  eligible: boolean | null;
  /**
   * Bounded source byte estimate for files a delta snapshot would capture.
   * `0` when no snapshot is required; `null` when unknown or truncated.
   */
  estimatedSourceBytes: number | null;
}

/** Declarative restore metadata for a worktree hibernate preview (never executed). */
export interface DaemonGitWorktreeHibernateRestoreRequirements {
  commands: string[];
  packageManager?: string;
  lockfileDigest?: string;
  nodeVersion?: string;
  /**
   * Bounded estimate of space needed to restore dependencies, build outputs,
   * and any snapshotted work. `null` when inputs are unknown or truncated;
   * not guaranteed reclaimable physical space.
   */
  estimatedRestoreFreeBytes: number | null;
}

/** Response from `POST /workspaces/:workspace/git/worktrees/hibernate/preview`. */
export interface DaemonGitWorktreeHibernatePreviewResult {
  v: 1;
  path: string;
  eligible: boolean;
  reasons: string[];
  dependencies: DaemonGitWorktreeHibernateDependencies;
  buildOutputs: DaemonGitWorktreeHibernateBuildOutputs;
  snapshot: DaemonGitWorktreeHibernateSnapshot;
  restoreRequirements: DaemonGitWorktreeHibernateRestoreRequirements;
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
