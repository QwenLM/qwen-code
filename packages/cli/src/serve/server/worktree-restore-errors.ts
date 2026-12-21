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
  | 'worktree_checkout_missing'
  | 'worktree_sidecar_missing'
  | 'worktree_sidecar_foreign_workspace'
  | 'worktree_sidecar_invalid'
  | 'worktree_sidecar_path_invalid'
  | 'worktree_marker_invalid';

/**
 * Keeps absolute host paths off the wire: returns the path relative to a
 * workspace root only when it is contained there, otherwise undefined.
 */
export function formatSafeWorktreePath(
  rawPath: string,
  workspaceRoots: readonly string[],
): string | undefined {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (normalized.length === 0) return undefined;
  const roots = workspaceRoots
    .map((root) => root.replace(/\\/g, '/').trim().replace(/\/+$/, ''))
    .filter((root) => root.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const root of roots) {
    if (!normalized.startsWith(`${root}/`)) continue;
    const relative = normalized.slice(root.length + 1);
    const segments = relative.split('/');
    if (
      relative.length > 0 &&
      segments.every((segment) => segment !== '.' && segment !== '..')
    ) {
      return segments.join('/');
    }
  }
  return undefined;
}

function pathSuffix(safePath: string | undefined): string {
  return safePath === undefined ? '' : ` (${safePath})`;
}

export abstract class WorktreeRestoreIntegrityError extends Error {
  abstract readonly code: WorktreeRestoreIntegrityCode;
  readonly sessionId: string;
  readonly path?: string;

  protected constructor(sessionId: string, message: string, safePath?: string) {
    super(message);
    this.sessionId = sessionId;
    if (safePath !== undefined) {
      this.path = safePath;
    }
  }
}

export class WorktreeCheckoutMissingError extends WorktreeRestoreIntegrityError {
  readonly code = 'worktree_checkout_missing';
  override readonly name = 'WorktreeCheckoutMissingError';

  constructor(sessionId: string, safePath?: string) {
    super(
      sessionId,
      `The worktree checkout for session ${sessionId} is missing or inaccessible${pathSuffix(safePath)}. Archive or delete the session, or recreate the worktree and try again.`,
      safePath,
    );
  }
}

export class WorktreeSidecarMissingError extends WorktreeRestoreIntegrityError {
  readonly code = 'worktree_sidecar_missing';
  override readonly name = 'WorktreeSidecarMissingError';

  constructor(sessionId: string, safePath?: string) {
    super(
      sessionId,
      `The worktree sidecar for session ${sessionId} references a workspace that is missing or inaccessible${pathSuffix(safePath)}. Archive or delete the session, or restore its workspace and try again.`,
      safePath,
    );
  }
}

export class WorktreeSidecarForeignWorkspaceError extends WorktreeRestoreIntegrityError {
  readonly code = 'worktree_sidecar_foreign_workspace';
  override readonly name = 'WorktreeSidecarForeignWorkspaceError';

  constructor(sessionId: string, safePath?: string) {
    super(
      sessionId,
      `The worktree sidecar for session ${sessionId} belongs to another workspace${pathSuffix(safePath)}. Archive or delete the session, or open it from its original workspace.`,
      safePath,
    );
  }
}

export class WorktreeSidecarInvalidError extends WorktreeRestoreIntegrityError {
  readonly code = 'worktree_sidecar_invalid';
  override readonly name = 'WorktreeSidecarInvalidError';

  constructor(sessionId: string) {
    super(
      sessionId,
      `The worktree sidecar for session ${sessionId} is missing or invalid. Archive or delete the session, or recreate the worktree and try again.`,
    );
  }
}

export class WorktreeSidecarPathInvalidError extends WorktreeRestoreIntegrityError {
  readonly code = 'worktree_sidecar_path_invalid';
  override readonly name = 'WorktreeSidecarPathInvalidError';

  constructor(sessionId: string, safePath?: string) {
    super(
      sessionId,
      `The worktree path recorded for session ${sessionId} is invalid${pathSuffix(safePath)}. Archive or delete the session, or recreate the worktree and try again.`,
      safePath,
    );
  }
}

export class WorktreeMarkerInvalidError extends WorktreeRestoreIntegrityError {
  readonly code = 'worktree_marker_invalid';
  override readonly name = 'WorktreeMarkerInvalidError';

  constructor(sessionId: string, safePath?: string) {
    super(
      sessionId,
      `The worktree ownership marker for session ${sessionId} is invalid${pathSuffix(safePath)}. Archive or delete the session, or reset its worktree and try again.`,
      safePath,
    );
  }
}
