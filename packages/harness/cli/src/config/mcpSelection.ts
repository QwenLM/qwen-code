/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoadedSettings } from './settings.js';

export interface McpSelectionFlags {
  readonly strictMcpConfig?: boolean;
  readonly allowPluginMcp?: boolean;
  readonly allowedMcpServerNames?: string[];
}

/** Capture only process flags. Pool reloads must still read fresh user settings. */
export function processMcpSelection({
  strictMcpConfig,
  allowPluginMcp,
  allowedMcpServerNames,
}: McpSelectionFlags): McpSelectionFlags {
  return {
    strictMcpConfig,
    allowPluginMcp,
    allowedMcpServerNames: allowedMcpServerNames?.slice(),
  };
}

/** Session registration and process prewarm share the same flag precedence. */
export function resolveMcpSelection(
  settings: LoadedSettings['merged'],
  flags: McpSelectionFlags,
) {
  const explicit = flags.allowedMcpServerNames;
  return {
    mcpSettingsSourcesEnabled: !flags.strictMcpConfig,
    pluginMcpServersEnabled:
      !flags.strictMcpConfig || flags.allowPluginMcp === true,
    allowedMcpServers: explicit ?? settings.mcp?.allowed,
    blockedMcpServers: explicit ? undefined : settings.mcp?.excluded,
  };
}
