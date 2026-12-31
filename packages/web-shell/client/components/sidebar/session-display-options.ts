/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

export type SessionView = 'workspace' | 'visited' | 'activity';
export const SESSION_VIEW_OPTIONS = [
  ['workspace', 'sidebar.groupWorkspace'],
  ['visited', 'sidebar.recentlyVisited'],
  ['activity', 'sidebar.recentActivity'],
] as const;

export type SessionSort =
  | 'updatedAt'
  | 'lastUserPromptAt'
  | 'recencyAt'
  | 'createdAt';
export type SessionGroupBy = 'workspace' | 'activityDate';
export type WorkspaceFilter =
  | 'all'
  | 'standalone'
  | `workspace:${string}`
  | `managed:${string}`;

export function sessionSortStamp(
  session: DaemonSessionSummary,
  sortBy?: SessionSort,
) {
  if (!session.isArchived && sortBy === 'createdAt')
    return session.createdAt || session.updatedAt;
  if (!session.isArchived && session.groupSortAt) return session.groupSortAt;
  if (!session.isArchived && sortBy === 'lastUserPromptAt')
    return session.lastUserPromptAt || session.updatedAt || session.createdAt;
  if (!session.isArchived && sortBy === 'recencyAt')
    return session.recencyAt || session.updatedAt || session.createdAt;
  return session.updatedAt || session.createdAt;
}

export const SESSION_FOLD_WORKING_STORAGE_KEY =
  'web-shell:session-fold-working';

export function readFoldWorkingSessions(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      window.localStorage.getItem(SESSION_FOLD_WORKING_STORAGE_KEY) === 'true'
    );
  } catch {
    return false;
  }
}

export function writeFoldWorkingSessions(foldWorking: boolean): void {
  try {
    window.localStorage.setItem(
      SESSION_FOLD_WORKING_STORAGE_KEY,
      foldWorking ? 'true' : 'false',
    );
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
  }
}

/** Owned by both the desktop dropdown and the touch Bottom Sheet, without a
 * component-to-component import cycle. */
export function restoreSessionDisplayDefaults({
  onViewChange,
  onGroupChange,
  onWorkspaceChange,
  onChange,
  onDetailedChange,
  onFoldWorkingChange,
  recencyEnabled,
}: {
  onViewChange?: (view: SessionView) => void;
  onGroupChange: (value: SessionGroupBy) => void;
  onWorkspaceChange: (value: WorkspaceFilter) => void;
  onChange: (value: SessionSort) => void;
  onDetailedChange: (next: boolean) => void;
  onFoldWorkingChange?: (next: boolean) => void;
  recencyEnabled: boolean;
}): void {
  onDetailedChange(false);
  onFoldWorkingChange?.(false);
  onViewChange?.('workspace');
  onGroupChange('workspace');
  onWorkspaceChange('all');
  onChange(recencyEnabled ? 'recencyAt' : 'updatedAt');
}
