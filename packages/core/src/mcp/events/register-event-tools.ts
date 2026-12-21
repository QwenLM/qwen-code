/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import { resolveInteractionMode } from '../../core/prompts.js';
import { ToolNames } from '../../tools/tool-names.js';
import type { ToolFactory } from '../../tools/tool-registry.js';
import type { ToolName } from '../../tools/tool-utils.js';

/**
 * MCP Events run behind `experimental.mcpEvents`, and only in the interactive
 * TUI: no other surface delivers the notices of a running subscription.
 */
export function isMcpEventsActive(
  config: Pick<
    Config,
    | 'mcpEvents'
    | 'getExperimentalZedIntegration'
    | 'getInputFormat'
    | 'isInteractive'
  >,
): boolean {
  return (
    config.mcpEvents === true &&
    resolveInteractionMode(config) === 'interactive'
  );
}

export async function registerMcpEventTools(
  config: Config,
  registerLazy: (name: ToolName, factory: ToolFactory) => Promise<void>,
): Promise<void> {
  if (!isMcpEventsActive(config)) return;
  await registerLazy(ToolNames.MCP_EVENTS, async () => {
    const { McpEventsTool } = await import('./mcp-event-tools.js');
    return new McpEventsTool(config);
  });
  await registerLazy(ToolNames.SUBSCRIBE_MCP_EVENT, async () => {
    const { SubscribeMcpEventTool } = await import('./mcp-event-tools.js');
    return new SubscribeMcpEventTool(config);
  });
}
