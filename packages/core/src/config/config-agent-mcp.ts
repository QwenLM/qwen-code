/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config, MCPServerConfig } from './config.js';
import {
  getMcpServerUnavailableReason,
  isMcpServerExcludedByConfig,
} from './config-first-party-mcp.js';

/**
 * Complete the MCP view of a per-agent Config. The wrapper replaces
 * `getMcpServers()` with the agent's merged map and inherits every other MCP
 * accessor, so server names and admission reasons kept answering for the
 * session alone: a server the agent declared itself was "not configured" to
 * the skill dependency warning and to the tool-not-found path (#17323 R19-2).
 * The declared servers are configured for this agent.
 *
 * Which gate holds one back is read from what the wrapper loads. A server it
 * did not load is classified by the session's gates, the allow-list where the
 * wrapper applied it. A server it loaded is held back only by the gates
 * discovery applies, and "outside the allow-list" is not one of them: the
 * in-process wrapper filters the agent half by the allow-list and the
 * subagent wrapper spreads it unfiltered, so a loaded server outside the
 * list does have its tools.
 *
 * Call wherever the agent's `mcpServers` are declared, loaded or not; an
 * agent that declares none keeps the inherited accessors.
 */
export function exposeAgentMcpServers(
  wrapper: Config,
  base: Config,
  declared: Record<string, MCPServerConfig>,
): void {
  const declaredNames = Object.keys(declared);
  if (declaredNames.length === 0) return;
  wrapper.getMcpServerNames = () => [
    ...new Set([...base.getMcpServerNames(), ...declaredNames]),
  ];
  wrapper.getMcpServerUnavailableReason = (serverName) => {
    if (!Object.hasOwn(declared, serverName)) {
      return base.getMcpServerUnavailableReason(serverName);
    }
    const loaded = wrapper.getMcpServers() ?? {};
    if (!Object.hasOwn(loaded, serverName)) {
      return getMcpServerUnavailableReason(wrapper, serverName);
    }
    return isMcpServerExcludedByConfig(wrapper, serverName)
      ? 'excluded'
      : wrapper.isMcpServerPendingApproval(serverName)
        ? 'pending_approval'
        : undefined;
  };
}
