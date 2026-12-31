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
  excludedPatterns: string[] | undefined = config.getExcludedMcpServers(),
): boolean {
  return !config.isSafeMode() && config.isFirstPartyRuntimeMcpServer(name)
    ? isMcpServerExcluded(name, excludedPatterns)
    : matchesAnyServerPattern(name, excludedPatterns);
}

export function isMcpServerDisabledForDiscovery(
  config: Config,
  name: string,
  excludedPatterns: string[] | undefined = config.getExcludedMcpServers(),
  settingsServers:
    | Record<string, MCPServerConfig>
    | undefined = config.getSettingsMcpServers(),
): boolean {
  if (isMcpServerExcludedByConfig(config, name, excludedPatterns)) return true;
  // Extension-bundled servers can be disabled individually via extension
  // preferences. Only the extension that actually contributed the server is
  // consulted, so a same-named server from another source (e.g. a shadowing
  // user config) is never affected. The owner lookup mirrors the
  // getMcpServers() merge (user/project config wins, then first active
  // extension) without rebuilding the merged map — this predicate runs per
  // server in discovery loops and on every resource read.
  if (settingsServers?.[name]) return false;
  for (const extension of config.getActiveExtensions()) {
    if (extension.config.mcpServers?.[name]) {
      return (
        config
          .getExtensionManager()
          ?.getDisabledMcpServers(extension.config.name)
          .includes(name) ?? false
      );
    }
  }
  return false;
}

export function isMcpServerPendingApprovalWith(
  config: Config,
  name: string,
  pendingServers: string[] | undefined,
): boolean {
  if (config.isFirstPartyRuntimeMcpServer(name)) return false;
  return pendingServers?.includes(name) ?? false;
}

/**
 * Drop servers discovery would skip (excluded or pending-approval) from the
 * map evaluated for lazy-worktree checkout. Passing the prospective gating
 * lists keeps hot-reload's pre-update materialization decision aligned with
 * the admission lists that will be installed.
 */
export function filterMcpServersForDiscovery(
  config: Config,
  servers: Record<string, MCPServerConfig> | undefined,
  settingsServers: Record<string, MCPServerConfig> | undefined,
  excludedPatterns: string[] | undefined,
  pendingServers: string[] | undefined,
): Record<string, MCPServerConfig> | undefined {
  if (!servers) return servers;
  return Object.fromEntries(
    Object.entries(servers).filter(
      ([name]) =>
        !isMcpServerDisabledForDiscovery(
          config,
          name,
          excludedPatterns ?? [],
          settingsServers ?? {},
        ) && !isMcpServerPendingApprovalWith(config, name, pendingServers),
    ),
  );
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
