/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export class WorktreeRestoreUnavailableError extends Error {
  readonly code = 'worktree_restore_unavailable';
  override readonly name = 'WorktreeRestoreUnavailableError';
}

export type WorktreeRestoreIntegrityCode =
  | 'worktree_sidecar_invalid'
  | 'worktree_workspace_unavailable'
  | 'worktree_workspace_mismatch'
  | 'worktree_checkout_unavailable'
  | 'worktree_path_invalid'
  | 'worktree_marker_invalid'
  | 'worktree_active_session_conflict'
  | 'worktree_relocation_rejected';

export class WorktreeRestoreIntegrityError extends Error {
  override readonly name = 'WorktreeRestoreIntegrityError';
  constructor(
    readonly code: WorktreeRestoreIntegrityCode,
    message: string,
  ) {
    super(message);
  }
}
