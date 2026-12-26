/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type { DiscoveredMCPTool } from '@qwen-code/qwen-code-core/tools/mcp-tool.js';
import type { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';

export function assertUniqueMcpAppCall(
  activeCalls: ReadonlyMap<string, unknown>,
  callId: string,
): void {
  if (activeCalls.has(callId)) {
    throw RequestError.invalidParams(
      { errorKind: 'mcp_app_call_duplicate' },
      'Duplicate MCP App call',
    );
  }
}

export function resolveMcpAppCallTool(
  registry: Pick<ToolRegistry, 'hasMcpAppResource' | 'getMcpAppTool'>,
  request: { serverName: string; resourceUri: string; name: string },
): DiscoveredMCPTool {
  if (!registry.hasMcpAppResource(request.serverName, request.resourceUri)) {
    throw RequestError.invalidParams(
      { errorKind: 'mcp_app_resource_unavailable' },
      'MCP App resource is not available in this session',
    );
  }
  const tool = registry.getMcpAppTool(request.serverName, request.name);
  if (!tool) {
    throw RequestError.invalidParams(
      { errorKind: 'mcp_app_tool_unavailable' },
      'MCP App tool is not available on this server',
    );
  }
  return tool;
}
