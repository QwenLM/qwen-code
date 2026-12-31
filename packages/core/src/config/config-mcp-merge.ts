/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BUNDLED_GENERATED_UI_SERVER } from './generated-ui.js';
import type { MCPServerConfig } from './mcp-server-config.js';

export function mergeMcpServerLayers<
  T extends {
    id: string;
    artifactGeneration?: number;
    config: { name: string };
  },
>(options: {
  settingsServers: Record<string, MCPServerConfig> | undefined;
  activeExtensions: readonly T[];
  extensionRuntimeMcpServers: (
    extension: T,
  ) => Record<string, MCPServerConfig> | undefined;
  runtimeMcpServers: ReadonlyMap<string, MCPServerConfig>;
  includeBundledGeneratedUi: boolean;
  bundledGeneratedUiActive: boolean;
  bundledGeneratedUiServer: MCPServerConfig | undefined;
}): Record<string, MCPServerConfig> {
  const mcpServers = { ...(options.settingsServers ?? {}) };
  for (const extension of options.activeExtensions) {
    Object.entries(options.extensionRuntimeMcpServers(extension) ?? {}).forEach(
      ([key, server]) => {
        if (mcpServers[key]) return;
        // `scope` is loader-assigned (project `.mcp.json` / settings). Drop any
        // manifest-supplied value so an extension cannot impersonate a loader-
        // assigned project server and gain post-approval env expansion.
        const extensionServer = { ...server };
        delete extensionServer.scope;
        mcpServers[key] = {
          ...extensionServer,
          extensionName: extension.config.name,
          ...(extension.artifactGeneration !== undefined
            ? {
                extensionArtifactRevision: `${extension.id}:${extension.artifactGeneration}`,
              }
            : {}),
        };
      },
    );
  }

  // T2.8 — runtime layer wins over settings + extensions (shadow semantics)
  for (const [name, cfg] of options.runtimeMcpServers) {
    mcpServers[name] = cfg;
  }

  if (
    options.includeBundledGeneratedUi &&
    options.bundledGeneratedUiActive &&
    options.bundledGeneratedUiServer
  ) {
    mcpServers[BUNDLED_GENERATED_UI_SERVER] = options.bundledGeneratedUiServer;
  }
  return mcpServers;
}
