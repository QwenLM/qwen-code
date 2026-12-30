/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { STATUS_SCHEMA_VERSION } from '@qwen-code/acp-bridge/status';
import type {
  ExtensionStatusEntry,
  ServeExtensionCapabilities,
  WorkspaceExtensionsResult,
} from '@qwen-code/acp-protocol/child/families/extensions.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { redactUrlCredentials } from '@qwen-code/qwen-code-core/extension/redaction.js';
import { workspaceCwd as liveWorkspaceCwd } from './workspace-settings.js';

export function buildWorkspaceExtensionsStatus(
  config: Config,
): WorkspaceExtensionsResult {
  const workspaceCwd = liveWorkspaceCwd(config);
  const extensions = config.getExtensions();
  const entries: ExtensionStatusEntry[] = extensions.map(
    (ext): ExtensionStatusEntry => {
      const capabilities: ServeExtensionCapabilities = {
        mcpServerCount: ext.mcpServers ? Object.keys(ext.mcpServers).length : 0,
        skillCount: ext.skills?.length ?? 0,
        agentCount: ext.agents?.length ?? 0,
        hookCount: ext.hooks
          ? Object.values(ext.hooks).reduce(
              (sum, defs) => sum + (defs?.length ?? 0),
              0,
            )
          : 0,
        commandCount: ext.commands?.length ?? 0,
        contextFileCount: ext.contextFiles.length,
        channelCount: ext.channels ? Object.keys(ext.channels).length : 0,
        hasSettings: (ext.settings?.length ?? 0) > 0,
      };
      return {
        kind: 'extension',
        id: ext.id,
        name: ext.name,
        displayName: ext.displayName,
        ...(ext.config.description
          ? { description: ext.config.description }
          : {}),
        version: ext.version,
        isActive: ext.isActive,
        path: ext.path,
        ...(ext.installMetadata?.source
          ? { source: redactUrlCredentials(ext.installMetadata.source) }
          : {}),
        ...(ext.installMetadata?.type
          ? { installType: ext.installMetadata.type }
          : {}),
        ...(ext.installMetadata?.originSource
          ? { originSource: ext.installMetadata.originSource }
          : {}),
        ...(ext.installMetadata?.ref ? { ref: ext.installMetadata.ref } : {}),
        ...(ext.installMetadata?.autoUpdate !== undefined
          ? { autoUpdate: ext.installMetadata.autoUpdate }
          : {}),
        capabilities,
        updateState: ext.installMetadata ? 'unknown' : 'not updatable',
        details: {
          mcpServers: ext.mcpServers ? Object.keys(ext.mcpServers) : [],
          commands: ext.commands ?? [],
          skills: ext.skills?.map((skill) => skill.name) ?? [],
          agents: ext.agents?.map((agent) => agent.name) ?? [],
          contextFiles: ext.contextFiles,
          settings: ext.resolvedSettings?.map((setting) => setting.name) ?? [],
        },
      };
    },
  );
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    extensions: entries,
  };
}
