/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

type WorktreeSession = Pick<DaemonSessionSummary, 'worktree'>;

export function hasLiveManagedWorktree(session: WorktreeSession): boolean {
  const worktree = session.worktree;
  return Boolean(worktree?.path) && !worktree?.worktreeRemoved;
}

export function hasAnyLiveManagedWorktree(
  sessions: readonly WorktreeSession[],
): boolean {
  return sessions.some(hasLiveManagedWorktree);
}
