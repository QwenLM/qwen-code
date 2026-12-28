/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BlocksIcon,
  PlugIcon,
  RadioTowerIcon,
  SettingsIcon,
  SparklesIcon,
} from 'lucide-react';
import type { WorkspaceMenuManagementTarget } from './workspaceOverviewModel';

/** Shared by the desktop dropdown and the touch Bottom Sheet so a new
 * management target lands in both surfaces at once. */
export const MANAGEMENT_ENTRIES: ReadonlyArray<{
  target: WorkspaceMenuManagementTarget;
  Icon: typeof PlugIcon;
}> = [
  { target: 'mcp', Icon: PlugIcon },
  { target: 'skills', Icon: SparklesIcon },
  { target: 'extensions', Icon: BlocksIcon },
  { target: 'channels', Icon: RadioTowerIcon },
  { target: 'settings', Icon: SettingsIcon },
];

export interface WorkspaceMenuManagementActions {
  openManagement?: (target: WorkspaceMenuManagementTarget) => void;
  managementTargets?: readonly WorkspaceMenuManagementTarget[];
}

export function visibleManagementEntries(
  actions: WorkspaceMenuManagementActions,
) {
  if (!actions.openManagement) return [];
  if (!actions.managementTargets) return MANAGEMENT_ENTRIES;
  const allowed = new Set(actions.managementTargets);
  return MANAGEMENT_ENTRIES.filter((entry) => allowed.has(entry.target));
}
