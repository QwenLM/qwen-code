/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Lightweight root-level build-artifact presence markers for a linked
 * worktree. Computed with O(1) filesystem probes, never a recursive walk.
 */
export interface DaemonGitWorktreeArtifacts {
  /** True when a `node_modules` entry exists at the worktree root. */
  hasNodeModules?: boolean;
  /** True when a `dist` entry exists at the worktree root. */
  hasDist?: boolean;
}
