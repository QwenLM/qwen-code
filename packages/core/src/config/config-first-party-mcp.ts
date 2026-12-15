/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Extension } from '../extension/extensionManager.js';
import type { Config } from './config.js';
import {
  type MCPServerConfig,
  isMcpServerExcludedForConfig,
  isSdkMcpServerConfig,
  isWildcardExemptFirstPartyMcpServer,
  matchesAnyServerPattern,
} from './mcp-server-config.js';

export function hasFirstPartyRuntimeMcpBinding(
  name: string,
  runtime: ReadonlyMap<string, MCPServerConfig>,
  bindings: ReadonlySet<string>,
): boolean {
  const server = runtime.get(name);
  return (
    isWildcardExemptFirstPartyMcpServer(name) &&
    bindings.has(name) &&
    Boolean(server && isSdkMcpServerConfig(server))
  );
}

export function isFirstPartyRuntimeMcpServer(
  config: Config,
  name: string,
): boolean {
  return !config.isSafeMode() && config.hasFirstPartyRuntimeMcpBinding(name);
}

export function hasNonFirstPartyMcpServerConfig(
  config: Config,
  name: string,
  runtime: ReadonlyMap<string, MCPServerConfig>,
  activeExtensions: () => Extension[],
): boolean {
  if (config.isFirstPartyRuntimeMcpServer(name)) return false;
  return Boolean(
    runtime.has(name) ||
      config.getSettingsMcpServers()?.[name] ||
      config.getTopTierMcpServers()?.[name] ||
      activeExtensions().some((ext) => Boolean(ext.config.mcpServers?.[name])),
  );
}

export function isMcpServerExcludedByConfig(
  config: Config,
  name: string,
  activeExtensions?: () => Extension[],
): boolean {
  const excluded = config.getExcludedMcpServers();
  if (!isWildcardExemptFirstPartyMcpServer(name)) {
    return matchesAnyServerPattern(name, excluded);
  }
  return isMcpServerExcludedForConfig(name, excluded, {
    hasNonFirstPartyDefinition: config.hasNonFirstPartyMcpServerConfig(
      name,
      activeExtensions,
    ),
  });
}

export function isMcpServerDisabled(
  config: Config,
  serverName: string,
): boolean {
  let activeExtensions: Extension[] | undefined;
  const getActiveExtensions = () =>
    (activeExtensions ??= config.getActiveExtensions());
  if (isMcpServerExcludedByConfig(config, serverName, getActiveExtensions)) {
    return true;
  }
  // Extension-bundled servers can be disabled individually via extension
  // preferences. Only the extension that actually contributed the server is
  // consulted, so a same-named server from another source (e.g. a shadowing
  // user config) is never affected. The owner lookup mirrors the
  // getMcpServers() merge (user/project config wins, then first active
  // extension) without rebuilding the merged map — this predicate runs per
  // server in discovery loops and on every resource read.
  if (config.getSettingsMcpServers()?.[serverName]) return false;
  for (const extension of getActiveExtensions()) {
    if (extension.config.mcpServers?.[serverName]) {
      return (
        config
          .getExtensionManager()
          ?.getDisabledMcpServers(extension.config.name)
          .includes(serverName) ?? false
      );
    }
  }
  return false;
}

export function syncFirstPartyRuntimeMcpServer(
  bindings: Set<string>,
  name: string,
  config: MCPServerConfig,
  options?: { firstParty?: boolean },
): void {
  if (
    options?.firstParty === true &&
    isWildcardExemptFirstPartyMcpServer(name) &&
    isSdkMcpServerConfig(config)
  ) {
    bindings.add(name);
  } else {
    bindings.delete(name);
  }
}
