/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExtensionManager,
  type Extension,
} from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import {
  ExtensionSettingScope,
  getScopedEnvContents,
} from '@qwen-code/qwen-code-core/extension/extensionSettings.js';

type LoadedExtension = Extension;

/**
 * Build the extension entries exposed through the session's core settings.
 *
 * Versioned slots store their settings outside the install directory; the
 * manager owns that derivation, so the reads here use the same coordinates as
 * the runtime MCP env resolution.
 */
export async function buildExtensionEntries(
  extensions: LoadedExtension[],
  extensionManager?: ExtensionManager,
) {
  return await Promise.all(
    extensions.map(async (extension) => {
      const settingsPathOptions =
        extensionManager?.getExtensionSettingsPathOptions(extension);
      const userEnv = await getScopedEnvContents(
        extension.config,
        extension.id,
        ExtensionSettingScope.USER,
        settingsPathOptions,
      );
      const workspaceEnv = await getScopedEnvContents(
        extension.config,
        extension.id,
        ExtensionSettingScope.WORKSPACE,
        settingsPathOptions,
      );
      const settingDefs = extension.settings ?? [];
      return {
        id: extension.id,
        name: extension.name,
        displayName: extension.displayName,
        version: extension.version,
        isActive: extension.isActive,
        path: extension.path,
        commands: extension.commands ?? [],
        skills: (extension.skills ?? []).map((skill) => skill.name),
        mcpServers: Object.keys(extension.config.mcpServers ?? {}),
        settings: settingDefs.map((setting) => {
          const userValue = userEnv[setting.envVar];
          const workspaceValue = workspaceEnv[setting.envVar];
          const hasWorkspaceValue = workspaceValue !== undefined;
          const hasUserValue = userValue !== undefined;
          const effectiveValue = hasWorkspaceValue ? workspaceValue : userValue;
          const effectiveScope = hasWorkspaceValue
            ? 'workspace'
            : hasUserValue
              ? 'user'
              : undefined;
          return {
            name: setting.name,
            description: setting.description,
            envVar: setting.envVar,
            sensitive: !!setting.sensitive,
            userValue: setting.sensitive ? undefined : userValue,
            workspaceValue: setting.sensitive ? undefined : workspaceValue,
            effectiveValue: setting.sensitive ? undefined : effectiveValue,
            effectiveScope,
            hasUserValue,
            hasWorkspaceValue,
          };
        }),
      };
    }),
  );
}
