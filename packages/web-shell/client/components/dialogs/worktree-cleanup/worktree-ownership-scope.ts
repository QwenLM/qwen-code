/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonGitWorktree,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';

export type WorktreeScope = 'this_workspace' | 'all_in_repo';

export interface WorktreeSessionChip {
  sessionId: string;
  title: string;
  workspaceCwd?: string;
  isLive: boolean;
}

export interface WorktreeSessionDisplay {
  chips: readonly WorktreeSessionChip[];
  overflowCount: number;
  archivedCount: number;
}

function normalizePath(raw: string): string {
  const slashes = raw.replace(/\\/g, '/');
  if (slashes.length <= 1) return slashes;
  if (/^[A-Za-z]:\/$/.test(slashes)) return slashes;
  return slashes.replace(/\/+$/, '');
}

export function sameWorkspacePath(
  a: string | undefined,
  b: string | undefined,
): boolean {
  if (!a || !b) return false;
  return normalizePath(a) === normalizePath(b);
}

export function getWorkspaceShortName(cwd: string): string {
  const normalized = normalizePath(cwd);
  const tail = normalized.split('/').filter(Boolean).at(-1);
  return tail || cwd;
}

export function isCurrentWorkspaceCheckout(
  worktree: DaemonGitWorktree,
  currentWorkspaceCwd: string | undefined,
): boolean {
  if (!worktree.isWorkspace) return false;
  if (currentWorkspaceCwd === undefined) return true;
  return (
    sameWorkspacePath(worktree.path, currentWorkspaceCwd) ||
    (worktree.ownerWorkspaceCwd !== undefined &&
      sameWorkspacePath(worktree.ownerWorkspaceCwd, currentWorkspaceCwd))
  );
}

/**
 * Decides whether a worktree belongs to the requested workspace scope when a
 * Git repository is shared by multiple registered workspaces.
 */
export function belongsToWorkspaceScope(
  worktree: DaemonGitWorktree,
  currentWorkspaceCwd: string,
): boolean {
  if (sameWorkspacePath(worktree.path, currentWorkspaceCwd)) return true;
  if (worktree.isWorkspace && worktree.ownerWorkspaceCwd === undefined) {
    return true;
  }
  const summary = worktree.sessionSummary;
  if (worktree.ownerWorkspaceCwd !== undefined) {
    if (sameWorkspacePath(worktree.ownerWorkspaceCwd, currentWorkspaceCwd)) {
      return true;
    }
    if (
      summary?.activeWorkspaceCwds?.some((cwd) =>
        sameWorkspacePath(cwd, currentWorkspaceCwd),
      )
    ) {
      return true;
    }
    if (
      summary?.primarySessionWorkspaceCwd !== undefined &&
      sameWorkspacePath(summary.primarySessionWorkspaceCwd, currentWorkspaceCwd)
    ) {
      return true;
    }
    return false;
  }
  if (summary?.primarySessionWorkspaceCwd !== undefined) {
    return sameWorkspacePath(
      summary.primarySessionWorkspaceCwd,
      currentWorkspaceCwd,
    );
  }
  return true;
}

export function hasOtherWorkspaceActiveSession(
  worktree: DaemonGitWorktree,
  clientSessions: readonly DaemonSessionSummary[],
  currentWorkspaceCwd: string | undefined,
): boolean {
  if (currentWorkspaceCwd === undefined) return false;
  const summary = worktree.sessionSummary;
  if (summary !== undefined) {
    if (summary.activeCount <= 0) return false;
    if (summary.activeWorkspaceCwds !== undefined) {
      return summary.activeWorkspaceCwds.some(
        (cwd) => !sameWorkspacePath(cwd, currentWorkspaceCwd),
      );
    }
    if (summary.primarySessionWorkspaceCwd !== undefined) {
      return !sameWorkspacePath(
        summary.primarySessionWorkspaceCwd,
        currentWorkspaceCwd,
      );
    }
    if (worktree.ownerWorkspaceCwd !== undefined) {
      return !sameWorkspacePath(
        worktree.ownerWorkspaceCwd,
        currentWorkspaceCwd,
      );
    }
    return false;
  }
  return clientSessions.some(
    (session) =>
      session.isArchived !== true &&
      Boolean(session.workspaceCwd) &&
      !sameWorkspacePath(session.workspaceCwd, currentWorkspaceCwd),
  );
}

/**
 * Builds the row's session chips and compact overflow/archived counters,
 * preferring the authoritative server `sessionSummary` when present and falling
 * back to the legacy client-side session list for older daemons.
 */
export function buildWorktreeSessionDisplay(
  worktree: DaemonGitWorktree,
  clientSessions: readonly DaemonSessionSummary[],
): WorktreeSessionDisplay {
  const summary = worktree.sessionSummary;
  if (summary === undefined) {
    return {
      chips: clientSessions.map((session) => ({
        sessionId: session.sessionId,
        title: session.displayName?.trim() || session.sessionId.slice(0, 8),
        workspaceCwd: session.workspaceCwd,
        isLive:
          (session.clientCount ?? 0) > 0 || session.hasActivePrompt === true,
      })),
      overflowCount: 0,
      archivedCount: 0,
    };
  }

  if (summary.totalCount === 0) {
    return { chips: [], overflowCount: 0, archivedCount: 0 };
  }

  const chips: WorktreeSessionChip[] = [];
  const seenIds = new Set<string>();
  for (const session of clientSessions) {
    seenIds.add(session.sessionId);
    chips.push({
      sessionId: session.sessionId,
      title: session.displayName?.trim() || session.sessionId.slice(0, 8),
      workspaceCwd: session.workspaceCwd,
      isLive:
        (session.clientCount ?? 0) > 0 || session.hasActivePrompt === true,
    });
  }

  if (summary.primarySessionId && !seenIds.has(summary.primarySessionId)) {
    chips.unshift({
      sessionId: summary.primarySessionId,
      title:
        summary.primarySessionTitle?.trim() ||
        summary.primarySessionId.slice(0, 8),
      workspaceCwd: summary.primarySessionWorkspaceCwd,
      isLive: summary.runningCount > 0,
    });
  }

  return {
    chips,
    overflowCount: Math.max(0, summary.totalCount - chips.length),
    archivedCount: summary.archivedCount,
  };
}
