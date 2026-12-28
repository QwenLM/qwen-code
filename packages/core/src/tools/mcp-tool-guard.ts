/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const DISCOVERED_MCP_TOOL_BRAND = Symbol('DiscoveredMCPTool');

export interface DiscoveredMCPToolLike {
  readonly name: string;
  readonly serverName: string;
  readonly serverToolName: string;
  readonly [DISCOVERED_MCP_TOOL_BRAND]: true;
}

export function isDiscoveredMCPTool(
  tool: unknown,
): tool is DiscoveredMCPToolLike {
  return (
    typeof tool === 'object' &&
    tool !== null &&
    (tool as Record<symbol, unknown>)[DISCOVERED_MCP_TOOL_BRAND] === true
  );
}
