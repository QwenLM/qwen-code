/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from './config.js';
import {
  type MCPServerConfig,
  type McpServerUnavailableReason,
  isMcpServerExcluded,
  isSdkMcpServerConfig,
  isWildcardExemptFirstPartyMcpServer,
  matchesAnyServerPattern,
} from './mcp-server-config.js';

export function isFirstPartyRuntimeMcpServer(
  config: Config,
  name: string,
  bindings: ReadonlyMap<string, MCPServerConfig>,
): boolean {
  const boundConfig = bindings.get(name);
  if (!boundConfig) return false;
  const active = config.getMcpServers()?.[name];
  if (active === boundConfig) return true;
  if (active !== undefined) return false;
  const allowed = config.getAllowedMcpServers?.();
  return (
    config.getRuntimeMcpServers?.()?.[name] === boundConfig &&
    (config.isSafeMode() ||
      (allowed !== undefined && !matchesAnyServerPattern(name, allowed)))
  );
}

export function isMcpServerExcludedByConfig(
  config: Config,
  name: string,
): boolean {
  const excluded = config.getExcludedMcpServers();
  return !config.isSafeMode() && config.isFirstPartyRuntimeMcpServer(name)
    ? isMcpServerExcluded(name, excluded)
    : matchesAnyServerPattern(name, excluded);
}

export function getMcpServerUnavailableReason(
  config: Config,
  name: string,
): McpServerUnavailableReason | undefined {
  const allowed = config.getAllowedMcpServers();
  if (allowed && !matchesAnyServerPattern(name, allowed)) return 'not_allowed';
  if (isMcpServerExcludedByConfig(config, name)) return 'excluded';
  if (config.isMcpServerPendingApproval(name)) return 'pending_approval';
  return undefined;
}

export function syncFirstPartyRuntimeMcpServer(
  bindings: Map<string, MCPServerConfig>,
  name: string,
  config: MCPServerConfig,
  options?: { firstParty?: boolean },
): void {
  if (
    options?.firstParty === true &&
    isWildcardExemptFirstPartyMcpServer(name) &&
    isSdkMcpServerConfig(config)
  ) {
    bindings.set(name, config);
  } else {
    bindings.delete(name);
  }
}
