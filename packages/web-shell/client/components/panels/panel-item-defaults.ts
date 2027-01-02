/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  WebShellChatHeaderItem,
  WebShellEnvironmentPanelItem,
  WebShellRightPanelItem,
} from '../../customization';

export const DEFAULT_CHAT_HEADER_ITEMS: readonly WebShellChatHeaderItem[] = [
  'title',
  'sessionPr',
  'environment',
  'rightPanel',
  'scheduledTasks',
  'artifacts',
  'sessionReport',
];
export const DEFAULT_RIGHT_PANEL_ITEMS: readonly WebShellRightPanelItem[] = [
  'review',
  'sideTask',
  'changeOverview',
];
/**
 * Right-panel entries that work without a session; the empty new-task page
 * offers only these.
 */
export const EMPTY_STATE_RIGHT_PANEL_ITEMS: readonly WebShellRightPanelItem[] =
  ['files', 'terminal', 'webPreview', 'changeOverview'];
export const DEFAULT_ENVIRONMENT_PANEL_ITEMS: readonly WebShellEnvironmentPanelItem[] =
  [
    'environment',
    'sources',
    'subagents',
    'subSessions',
    'backgroundTasks',
    'scheduledTasks',
    'artifacts',
  ];
