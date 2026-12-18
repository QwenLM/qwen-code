/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import {
  createWorkflowRegistryFromConfig,
  resolveWorkflowsEnabled,
  SkillManager,
  Storage,
  WorkspaceContext,
  workflowToSkillMetadata,
  type ManagedSkillResource,
  type PluginManagerFactory,
  type SkillDefinition,
} from '@qwen-code/core';
import { createCorePluginManager } from '@qwen-code/core/plugin-management';
import { loadStaticSkillCandidates, SettingScope } from '@qwen-code/resource';
import type { CliArgs } from '../config/config.js';
import type { CommandSettings } from '../config/createCliSettingsService.js';
import { eagerParseSettingSourcesFlag } from '../config/flagSettings.js';
import { coerceCommaSeparated } from './coerce.js';
import { resolveAdditionalDirectories } from './resolvePath.js';
import { resolveLoadSkillsFromAgentsDirectory } from './skillSettingsContext.js';

export interface SkillManagementDiscoveryOptions {
  managedSkills?: readonly ManagedSkillResource[];
  pluginManagerFactory?: PluginManagerFactory;
  pluginDirs?: string[];
  addDirs?: string[];
}

export function mergeSkillDiscoveryOptions(
  options: SkillManagementDiscoveryOptions | undefined,
  globals: Record<string, unknown>,
): SkillManagementDiscoveryOptions {
  const { pluginDir = [], addDir } = globals as Pick<CliArgs, 'pluginDir' | 'addDir'>;
  const merged = {
    ...options,
    pluginDirs: [...new Set([...(options?.pluginDirs ?? []), ...pluginDir])],
  };
  if (addDir)
    merged.addDirs = [...(merged.addDirs ?? []), ...coerceCommaSeparated(addDir)];
  return merged;
}

/** Metadata discovery for management. No Config.initialize(), hooks, or skill execution. */
export async function discoverSkillManagementIdentities(
  settings: CommandSettings,
  options: SkillManagementDiscoveryOptions = {},
): Promise<SkillDefinition[]> {
  const cwd = process.cwd();
  const allowUser = !settings.forScope(SettingScope.User).readOnly;
  const projectFile = settings.forScope(SettingScope.Project);
  const allowProject = settings.isTrusted && !projectFile.readOnly;
  const skipWorkspace = projectFile.path === '';
  // SettingsService clears the project file path at HOME; extra roots still
  // follow the session's source allowlist.
  const allowProjectSkills =
    allowProject ||
    (skipWorkspace &&
      settings.isTrusted &&
      (eagerParseSettingSourcesFlag()?.includes('project') ?? true));
  const loadFromAgentsDirectory = resolveLoadSkillsFromAgentsDirectory(settings);
  const configDir = new Storage(cwd).getConfigDir();
  const candidates = await loadStaticSkillCandidates({
    project: allowProjectSkills
      ? {
          cwd,
          configDirName: path.basename(configDir),
          projectConfigDirOverride: configDir,
          additionalDirectories: new WorkspaceContext(
            cwd,
            resolveAdditionalDirectories(
              cwd,
              options.addDirs,
              settings.merged.permissions?.additionalDirectories,
            ),
          )
            .getDirectories()
            .slice(1),
          loadFromAgentsDirectory,
          skipWorkspace,
        }
      : undefined,
    user: allowUser
      ? {
          skillsDir: Storage.getUserSkillsDir(),
          commandsDir: Storage.getUserCommandsDir(),
          agentSkillsDir: loadFromAgentsDirectory
            ? Storage.getUserAgentSkillsDir()
            : undefined,
        }
      : undefined,
  });
  const plugins = await createCorePluginManager(undefined, {
    mergedSettings: settings.merged,
    factory: options.pluginManagerFactory,
  }).loadSessionPlugins({
    pluginDirs: options.pluginDirs,
    skipAdditionalPlugins: true,
  });
  const entries = resolveWorkflowsEnabled()
    ? (
        await createWorkflowRegistryFromConfig({
          getSessionArtifactProjectRoot: () => cwd,
          getEnabledPlugins: () => plugins.plugins,
          isAgentSourceAllowed: (source) =>
            source === 'user' ? allowUser : allowProject,
        }).listAvailable()
      ).entries
    : [];
  const manager = new SkillManager();
  await manager.discoverSkills({
    emitToFeed: false,
    resourceSkills: [
      ...entries.map((entry) => workflowToSkillMetadata(entry, cwd)),
      ...candidates,
    ],
    plugins: plugins.plugins,
    managedSkills: options.managedSkills
      ? [...options.managedSkills]
      : undefined,
  });
  // The management list retains shadowed definitions for shared locks. The
  // runtime list omits hidden and unloadable managed resources, but their names
  // remain owned by the provider and must never become ordinary override keys.
  const identities = manager.getAllDiscoveredSkills();
  // Put the effective definition first for write feedback. Keep shadowed
  // definitions in the list so shared write locks can still see them.
  const winners = new Set(manager.getAllSkills());
  identities.sort((a, b) => Number(winners.has(b)) - Number(winners.has(a)));
  for (const resource of options.managedSkills ?? []) {
    if (
      identities.some(
        (skill) =>
          skill.managed?.id === resource.id &&
          skill.managed.sourceId === resource.sourceId &&
          skill.name === resource.name,
      )
    )
      continue;
    identities.push({
      name: resource.name,
      displayName: resource.displayName,
      description: '',
      location: resource.filePath,
      skillRoot: path.dirname(resource.filePath),
      body: '',
      managed: {
        id: resource.id,
        sourceId: resource.sourceId,
        userVisible: resource.userVisible,
        userCanDisable: resource.userCanDisable,
        disabled: resource.disabled,
      },
    });
  }
  return identities;
}
