/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonGeneratedUiStatus } from '@qwen-code/sdk/daemon';

/** Context reads recreate equivalent status objects; cloning is not a policy change. */
export function isGeneratedUiCurrent(
  captured: DaemonGeneratedUiStatus | undefined,
  current: DaemonGeneratedUiStatus | undefined,
): boolean {
  return (
    captured?.version === current?.version &&
    captured?.enabled === current?.enabled &&
    captured?.reason === current?.reason &&
    current?.version === 1 &&
    current.enabled
  );
}

/**
 * Whether a normalized workspace event changes the inputs that decide a
 * session's generated-UI capability: tool availability, MCP servers, or
 * extensions.
 *
 * `tools.approvalMode` is deliberately excluded. A persisted approval-mode
 * change is session-scoped — it does not alter tool or MCP availability — so
 * treating it as a policy change would tear down a sibling session's cached
 * generated UI and pay an extra session-context round trip. The coarse `tools`
 * key stays in, because a whole-`tools` write can change availability.
 */
export function isGeneratedUiPolicyEvent(item: {
  type: string;
  key?: string;
}): boolean {
  if (
    item.type === 'workspace.tool.toggled' ||
    item.type === 'workspace.mcp.server_changed' ||
    item.type === 'workspace.mcp.server_restarted' ||
    item.type === 'workspace.extensions.changed'
  ) {
    return true;
  }
  if (item.type !== 'workspace.settings.changed') return false;
  const key = item.key ?? '';
  return (
    key === 'settings_reloaded' ||
    key === 'mcp' ||
    key.startsWith('mcp.') ||
    key === 'mcpServers' ||
    key.startsWith('mcpServers.') ||
    key === 'tools' ||
    (key.startsWith('tools.') && key !== 'tools.approvalMode')
  );
}
