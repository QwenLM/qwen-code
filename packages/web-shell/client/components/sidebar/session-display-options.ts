/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

export type SessionSort =
  | 'updatedAt'
  | 'lastUserPromptAt'
  | 'recencyAt'
  | 'createdAt';
export type SessionGroupBy = 'workspace' | 'activityDate';
export type WorkspaceFilter = 'all' | 'standalone' | `workspace:${string}`;

export function sessionSortStamp(
  session: DaemonSessionSummary,
  sortBy?: SessionSort,
) {
  if (!session.isArchived && sortBy === 'createdAt') return session.createdAt;
  return (
    (!session.isArchived && sortBy === 'recencyAt'
      ? session.recencyAt
      : session.updatedAt) || session.createdAt
  );
}

/** Owned by both the desktop dropdown and the touch Bottom Sheet, without a
 * component-to-component import cycle. */
export function restoreSessionDisplayDefaults({
  onGroupChange,
  onWorkspaceChange,
  onChange,
  recencyEnabled,
}: {
  onGroupChange: (value: SessionGroupBy) => void;
  onWorkspaceChange: (value: WorkspaceFilter) => void;
  onChange: (value: SessionSort) => void;
  recencyEnabled: boolean;
}): void {
  onGroupChange('workspace');
  onWorkspaceChange('all');
  onChange(recencyEnabled ? 'recencyAt' : 'updatedAt');
}
