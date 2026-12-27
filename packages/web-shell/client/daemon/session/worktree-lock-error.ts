/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getWorktreeGitLockedError,
  type WorktreeGitLockedErrorDetails,
} from './httpErrors.js';

export function buildWorktreeGitLockedNoticeOverride(error: unknown):
  | {
      severity: 'error' | 'warning';
      code: 'worktree_git_locked';
      gitLock: WorktreeGitLockedErrorDetails;
    }
  | undefined {
  const gitLock = getWorktreeGitLockedError(error);
  if (!gitLock) return undefined;
  return {
    severity: gitLock.stale ? 'error' : 'warning',
    code: 'worktree_git_locked',
    gitLock,
  };
}

type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function formatGitLockAgeCompact(ageMs: number): string {
  const safeMs = Number.isFinite(ageMs) && ageMs >= 0 ? ageMs : 0;
  const minutes = Math.floor(safeMs / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatWorktreeGitLockedMessage(
  t: Translator,
  details: WorktreeGitLockedErrorDetails,
): string {
  const lockPath = details.lockPath.includes('/')
    ? details.lockPath
    : t('daemon.worktree.gitLockPathInDaemonLog', {
        lockPath: details.lockPath,
      });
  if (!details.stale) {
    return t('daemon.worktree.gitLockedLive', { lockPath });
  }
  if (details.ageMs !== undefined) {
    return t('daemon.worktree.gitLockedStaleWithAge', {
      lockPath,
      age: formatGitLockAgeCompact(details.ageMs),
    });
  }
  return t('daemon.worktree.gitLockedStale', { lockPath });
}
