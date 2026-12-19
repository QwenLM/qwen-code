/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { SessionStatusFilter } from './SessionStatusIcon';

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

/** Owned by both the desktop dropdown and the touch Bottom Sheet, without a
 * component-to-component import cycle. */
export function restoreSessionDisplayDefaults({
  onGroupChange,
  onWorkspaceChange,
  onChange,
  onDetailedChange,
  onStatusFilterChange,
  recencyEnabled,
}: {
  onGroupChange: (value: SessionGroupBy) => void;
  onWorkspaceChange: (value: WorkspaceFilter) => void;
  onChange: (value: SessionSort) => void;
  onDetailedChange: (next: boolean) => void;
  onStatusFilterChange?: (value: SessionStatusFilter) => void;
  recencyEnabled: boolean;
}): void {
  onDetailedChange(false);
  onGroupChange('workspace');
  onWorkspaceChange('all');
  onChange(recencyEnabled ? 'recencyAt' : 'updatedAt');
  onStatusFilterChange?.('all');
}
