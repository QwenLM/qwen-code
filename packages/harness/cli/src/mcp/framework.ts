/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Process-level MCP helpers shared by AppFramework and its product subclass.

import {
  createDefaultMcpConnectorMap,
  createMcpRegistration,
  createPluginMcpRegistrations,
  getVersionSync,
  McpManager,
  McpSettingsGate,
  runLogger,
  type EnvironmentSanitizationConfig,
  type MCPServerConfig,
  type McpServerKey,
  type McpServerRegistration,
  type PluginConfigsRoot,
  type PluginManagerFactory,
} from '@qwen-code/core';
import type { ResourceService } from '@qwen-code/resource';
import {
  resolveMcpSelection,
  type McpSelectionFlags,
} from '../config/mcpSelection.js';
import type { LoadedSettings } from '../config/settings.js';
import { createCorePluginManager } from '@qwen-code/core/plugin-management';

export function createMcpManagerSettings(settings: LoadedSettings): {
  readonly clientVersion: string;
  readonly sanitizationConfig: EnvironmentSanitizationConfig;
} {
  const redaction = settings.merged.security?.environmentVariableRedaction;
  return {
    clientVersion: getVersionSync() ?? 'unknown',
    sanitizationConfig: {
      allowedEnvironmentVariables: redaction?.allowed ?? [],
      blockedEnvironmentVariables: redaction?.blocked ?? [],
      enableEnvironmentVariableRedaction: redaction?.enabled ?? false,
    },
  };
}

/** Pool key for a user-level server: the realpath'd user settings file + name. */
export function userMcpServerKey(name: string): McpServerKey {
  return createMcpRegistration(name, {} as MCPServerConfig, {
    cwd: process.cwd(),
    defaultScope: 'user',
  }).key;
}

const settingsGate = new McpSettingsGate();

// A session may register additional servers later. Only the process selection
// applies here, before a prewarm can start a subprocess or open a socket.
function canPrewarm(
  serverName: string,
  config: MCPServerConfig,
  selection: ReturnType<typeof resolveMcpSelection>,
): boolean {
  return (
    config.disabled !== true &&
    settingsGate.evaluate({
      serverName,
      config,
      allowList: selection.allowedMcpServers ?? [],
      excludeList: selection.blockedMcpServers ?? [],
    }).allowed
  );
}

export function collectUserMcpRegistrations(
  settings: LoadedSettings,
  flags: McpSelectionFlags = {},
): McpServerRegistration[] {
  const selection = resolveMcpSelection(settings.merged, flags);
  if (!selection.mcpSettingsSourcesEnabled) return [];
  const rawUserServers = settings.user.settings.mcpServers as
    | Record<string, MCPServerConfig>
    | undefined;
  if (!rawUserServers) return [];
  // Single registration factory: same key / rootsDir / canonical config as the
  // session pipeline, so prewarm and session share one pooled connection and
  // one park state instead of re-dialing on first session use.
  return Object.entries(rawUserServers)
    .filter(
      ([name, config]) =>
        settings.merged.mcpServers?.[name]?.disabled !== true &&
        canPrewarm(name, config, selection),
    )
    .map(([name, config]) =>
      createMcpRegistration(name, config, {
        cwd: process.cwd(),
        defaultScope: 'user',
      }),
    );
}

/**
 * MCP servers of the plugins enabled at user level, built by the same
 * `createPluginMcpRegistrations` as `SessionMcpManager.startPlugins`, so a session
 * that later loads the same plugin with the same config shares the pooled
 * connection (and one with a different config gets its own).
 *
 * `userSettings` must hold the user scope only: project-scope plugins and
 * installs are managed separately by their workspace.
 * Product (enterprise) plugins are included unless
 * `skipAdditionalPlugins` says this process has no identity yet; loading never
 * starts sign-in. `factory` is the product's plugin manager factory, which is
 * what makes those plugins available at all. Throws when plugins cannot be
 * loaded.
 */
export interface UserPluginLoadOptions {
  readonly selection?: McpSelectionFlags;
  readonly factory?: PluginManagerFactory;
  readonly skipAdditionalPlugins?: boolean;
}

export async function collectUserPluginMcpRegistrations(
  userSettings: LoadedSettings,
  options: UserPluginLoadOptions = {},
): Promise<McpServerRegistration[]> {
  const selection = resolveMcpSelection(
    userSettings.merged,
    options.selection ?? {},
  );
  if (!selection.pluginMcpServersEnabled) return [];
  const registrations = await collectPluginMcpRegistrations(
    userSettings,
    options,
  );
  return registrations.filter(({ key, config }) =>
    canPrewarm(key.name, config, selection),
  );
}

export async function collectPluginMcpRegistrations(
  settings: LoadedSettings,
  options: UserPluginLoadOptions & { projectDirectory?: string },
): Promise<McpServerRegistration[]> {
  const manager = createCorePluginManager(settings, {
    cwd: options.projectDirectory,
    mergedSettings: settings.merged,
    ...(options.factory ? { factory: options.factory } : {}),
  });
  const { plugins } = options.projectDirectory
    ? await manager.loadProjectPlugins()
    : await manager.loadUserPlugins({
        skipAdditionalPlugins: options.skipAdditionalPlugins,
      });
  return plugins
    .filter((plugin) => plugin.enabled !== false && plugin.mcpServers)
    .flatMap((plugin) =>
      // Same substitution parameters as the session runtime, so prewarm and
      // session resolve one plugin to one pool key and share the connection.
      createPluginMcpRegistrations(plugin, {
        pluginConfigs: (
          settings.merged as { pluginConfigs?: PluginConfigsRoot }
        ).pluginConfigs,
        stringFields: manager.getMcpConfigStringFields(),
        defaultRootsDir: plugin.path,
      }),
    );
}

/**
 * Everything a daemon keeps warm at user level: the user settings servers and
 * the MCP servers of user-level plugins. Undefined when plugins could not be
 * loaded — a caller syncing the pool must then skip the sync, or the plugin
 * servers would be released as if they had been removed.
 */
export async function collectDaemonUserMcpRegistrations(
  userSettings: LoadedSettings,
  options: UserPluginLoadOptions = {},
): Promise<McpServerRegistration[] | undefined> {
  try {
    return [
      ...collectUserMcpRegistrations(userSettings, options.selection),
      ...(await collectUserPluginMcpRegistrations(userSettings, options)),
    ];
  } catch (error) {
    runLogger.warn('[mcp] loading user-level plugin MCP servers failed', error);
    return undefined;
  }
}

export function createDefaultFrameworkMcpManager(
  resourceService: ResourceService,
  clientVersion: string,
  debugMode: boolean,
  sanitizationConfig: EnvironmentSanitizationConfig,
): McpManager {
  return new McpManager(
    resourceService,
    createDefaultMcpConnectorMap(),
    clientVersion,
    debugMode,
    sanitizationConfig,
  );
}
