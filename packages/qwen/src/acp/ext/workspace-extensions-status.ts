/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoadedPlugin, SkillDefinition } from '@qwen-code/core';
import {
  sanitizeUrlCredentials,
  STATUS_SCHEMA_VERSION,
  type ServeStatusCell,
} from './workspace-mcp-status.js';

export type ServeExtensionInstallType =
  | 'git'
  | 'local'
  | 'link'
  | 'github-release'
  | 'npm'
  | 'archive-url'
  | 'snapshot';

export interface ServeExtensionCapabilities {
  mcpServerCount: number;
  skillCount: number;
  agentCount: number;
  hookCount: number;
  commandCount: number;
  contextFileCount: number;
  channelCount: number;
  hasSettings: boolean;
}

export interface ServeExtensionDetails {
  mcpServers: string[];
  commands: string[];
  skills: string[];
  agents: string[];
  contextFiles: string[];
  settings: string[];
}

export interface ServeExtensionEntry {
  kind: 'extension';
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  version: string;
  isActive: boolean;
  path: string;
  source?: string;
  installType?: ServeExtensionInstallType;
  ref?: string;
  updateState?: 'not updatable' | 'unknown';
  capabilities: ServeExtensionCapabilities;
  details?: ServeExtensionDetails;
}

export interface ServeWorkspaceExtensionsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  extensions: ServeExtensionEntry[];
  errors?: ServeStatusCell[];
}

export interface WorkspaceExtensionsHost {
  resolve(params: Record<string, unknown>): {
    readonly workspaceCwd: string;
    readonly hasSession: boolean;
    readonly getPlugins?: () => readonly LoadedPlugin[];
    readonly getSkills?: () => ReadonlyArray<Pick<
      SkillDefinition,
      'name' | 'pluginName' | 'pluginId'
    >>;
  };
}

function collectPaths(
  single: string | undefined,
  multiple: readonly string[] | undefined,
): string[] {
  const out: string[] = [];
  if (single) out.push(single);
  if (multiple) {
    for (const item of multiple) {
      if (item && !out.includes(item)) out.push(item);
    }
  }
  return out;
}

function countHooks(plugin: LoadedPlugin): number {
  if (!plugin.hooksConfig) return 0;
  let total = 0;
  for (const defs of Object.values(plugin.hooksConfig)) {
    if (!Array.isArray(defs)) continue;
    for (const def of defs) {
      total += Array.isArray(def.hooks) ? def.hooks.length : 1;
    }
  }
  return total;
}

function inferInstallType(
  plugin: LoadedPlugin,
): ServeExtensionInstallType | undefined {
  if (plugin.source === 'local' || plugin.source === 'flag') return 'local';
  if (plugin.sha) return 'git';
  return undefined;
}

export function projectLoadedPluginToExtension(
  plugin: LoadedPlugin,
  discoveredSkillNames?: readonly string[],
): ServeExtensionEntry {
  const mcpServers = plugin.mcpServers ? Object.keys(plugin.mcpServers) : [];
  const commands = plugin.commandsMetadata
    ? Object.keys(plugin.commandsMetadata)
    : collectPaths(plugin.commandsPath, plugin.commandsPaths);
  const skills =
    discoveredSkillNames !== undefined
      ? [...discoveredSkillNames]
      : collectPaths(plugin.skillsPath, plugin.skillsPaths);
  const agents = collectPaths(plugin.agentsPath, plugin.agentsPaths);
  const contextFiles = collectPaths(plugin.rulesPath, plugin.rulesPaths);
  const settings = plugin.settings ? Object.keys(plugin.settings) : [];

  const id =
    plugin.source &&
    plugin.source !== 'local' &&
    plugin.source !== 'flag' &&
    plugin.source !== 'builtin'
      ? `${plugin.name}@${plugin.source}`
      : plugin.name;
  const displayName = plugin.displayName ?? plugin.manifest.displayName;
  const description = plugin.manifest.description;
  const rawSource = plugin.repository || plugin.source;
  const installType = inferInstallType(plugin);

  return {
    kind: 'extension',
    id,
    name: plugin.name,
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    version: plugin.manifest.version ?? '0.0.0',
    isActive: plugin.enabled !== false,
    path: plugin.path,
    ...(rawSource ? { source: sanitizeUrlCredentials(rawSource) } : {}),
    ...(installType ? { installType } : {}),
    ...(plugin.sha ? { ref: plugin.sha } : {}),
    updateState:
      plugin.isBuiltin || plugin.source === 'local' || plugin.source === 'flag'
        ? 'not updatable'
        : 'unknown',
    capabilities: {
      mcpServerCount: mcpServers.length,
      skillCount: skills.length,
      agentCount: agents.length,
      hookCount: countHooks(plugin),
      commandCount: commands.length,
      contextFileCount: contextFiles.length,
      channelCount: 0,
      hasSettings: settings.length > 0,
    },
    details: {
      mcpServers,
      commands,
      skills,
      agents,
      contextFiles,
      settings,
    },
  };
}

export function projectWorkspaceExtensionsStatus(
  workspaceCwd: string,
  plugins: readonly LoadedPlugin[],
  allSkills?: ReadonlyArray<Pick<
    SkillDefinition,
    'name' | 'pluginName' | 'pluginId'
  >>,
): ServeWorkspaceExtensionsStatus {
  const skillsByPlugin = allSkills ? new Map<string, string[]>() : undefined;
  if (allSkills && skillsByPlugin) {
    for (const skill of allSkills) {
      const keys = [skill.pluginId, skill.pluginName].filter(
        (key): key is string => typeof key === 'string' && key.length > 0,
      );
      for (const key of keys) {
        const list = skillsByPlugin.get(key) ?? [];
        if (!list.includes(skill.name)) list.push(skill.name);
        skillsByPlugin.set(key, list);
      }
    }
  }

  const extensions = plugins
    .filter((plugin) => !plugin.isBuiltin)
    .map((plugin) => {
      const pluginId =
        plugin.source &&
        plugin.source !== 'local' &&
        plugin.source !== 'flag' &&
        plugin.source !== 'builtin'
          ? `${plugin.name}@${plugin.source}`
          : plugin.name;
      const skillNames = skillsByPlugin
        ? (skillsByPlugin.get(pluginId) ??
          skillsByPlugin.get(plugin.name) ??
          [])
        : undefined;
      return projectLoadedPluginToExtension(plugin, skillNames);
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    extensions,
  };
}

export function handleWorkspaceExtensionsStatus(
  params: Record<string, unknown>,
  host: WorkspaceExtensionsHost,
): ServeWorkspaceExtensionsStatus {
  const resolved = host.resolve(params);
  if (!resolved.hasSession || !resolved.getPlugins) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: resolved.workspaceCwd,
      initialized: false,
      extensions: [],
    };
  }
  try {
    return projectWorkspaceExtensionsStatus(
      resolved.workspaceCwd,
      resolved.getPlugins(),
      resolved.getSkills?.(),
    );
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: resolved.workspaceCwd,
      initialized: false,
      extensions: [],
      errors: [
        {
          kind: 'extensions',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}
