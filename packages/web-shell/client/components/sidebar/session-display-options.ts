/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

export type SessionSort = 'updatedAt' | 'lastUserPromptAt' | 'recencyAt';
export type SessionGroupBy = 'workspace' | 'activityDate';
export type WorkspaceFilter = 'all' | 'standalone' | `workspace:${string}`;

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
