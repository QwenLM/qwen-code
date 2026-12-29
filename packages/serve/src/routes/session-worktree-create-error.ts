/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import {
  WORKTREE_GIT_LOCKED_CODE,
  formatSafeGitLockPath,
  formatWorktreeGitLockedMessage,
} from '@qwen-code/qwen-code-core/services/git-index-lock.js';
import type { CreateWorktreeResult } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import type { DaemonLogger } from '../daemon-logger.js';

export interface WorktreeCreateErrorLogContext {
  daemonLog?: DaemonLogger;
  route: string;
  workspaceCwd: string;
  slug: string;
  sessionId?: string;
}

export function sendTypedWorktreeCreateError(
  res: Response,
  result: Pick<CreateWorktreeResult, 'code' | 'error' | 'gitLock'>,
  ctx: WorktreeCreateErrorLogContext,
): boolean {
  const extra = ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {};

  if (result.code === 'invalid_worktree_root') {
    res.status(400).json({
      error: result.error ?? 'Invalid worktree.root setting',
      code: 'invalid_worktree_root',
      ...extra,
    });
    return true;
  }

  if (result.code === 'worktree_merge_in_progress') {
    res.status(409).json({
      error: result.error ?? 'The workspace has an in-progress merge',
      code: 'worktree_merge_in_progress',
      ...extra,
    });
    return true;
  }

  if (result.code === WORKTREE_GIT_LOCKED_CODE) {
    const stale = result.gitLock?.stale === true;
    const lockPath = result.gitLock?.lockPath
      ? formatSafeGitLockPath(result.gitLock.lockPath)
      : '.git/index.lock';
    const ageMs =
      typeof result.gitLock?.ageMs === 'number' &&
      Number.isFinite(result.gitLock.ageMs) &&
      result.gitLock.ageMs >= 0
        ? Math.floor(result.gitLock.ageMs)
        : undefined;
    const rawAbsolute = result.gitLock?.absoluteLockPath;
    const safeDefaultError = formatWorktreeGitLockedMessage({
      lockPath,
      stale,
      ...(ageMs !== undefined ? { ageMs } : {}),
    });
    const isBareLockName = !lockPath.includes('/');
    const error =
      result.error &&
      (!rawAbsolute || !result.error.includes(rawAbsolute)) &&
      (!result.gitLock?.lockPath ||
        result.gitLock.lockPath === lockPath ||
        !result.error.includes(result.gitLock.lockPath)) &&
      (!isBareLockName || result.error.includes('daemon log'))
        ? result.error
        : safeDefaultError;

    ctx.daemonLog?.warn('worktree creation blocked by git index lock', {
      route: ctx.route,
      workspaceCwd: ctx.workspaceCwd,
      slug: ctx.slug,
      code: WORKTREE_GIT_LOCKED_CODE,
      stale,
      lockPath: rawAbsolute ?? result.gitLock?.lockPath ?? lockPath,
      ...(ageMs !== undefined ? { ageMs } : {}),
    });

    res.status(409).json({
      error,
      code: WORKTREE_GIT_LOCKED_CODE,
      stale,
      lockPath,
      ...(ageMs !== undefined ? { ageMs } : {}),
      ...extra,
    });
    return true;
  }

  return false;
}
