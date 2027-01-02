/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { Config } from '@qwen-code/core';
import { protocolEntry, type ProtocolHandlerEntry } from '../child-protocol.js';
import { handleWorkspaceExtensionsStatus } from './workspace-extensions-status.js';
import { handleWorkspaceHooksStatus } from './workspace-hooks-status.js';
import {
  canonicalizeCwd,
  getSessionAdmissionRoot,
  type WorkspaceMcpDiscoveryOverride,
} from './workspace-mcp-control.js';
import {
  handleWorkspaceMcpResourcesStatus,
  handleWorkspaceMcpStatus,
  handleWorkspaceMcpToolsStatus,
  type DaemonMcpDetailLike,
  type DaemonMcpListLike,
  type DaemonMcpResourcesResultLike,
} from './workspace-mcp-status.js';
import { handleWorkspaceProvidersStatus } from './workspace-providers-status.js';
import { handleWorkspaceSkillsStatus } from './workspace-skills-status.js';
import { handleWorkspaceToolsStatus } from './workspace-tools-status.js';

export type WorkspaceStatusMethod =
  | typeof SERVE_STATUS_EXT_METHODS.workspaceMcp
  | typeof SERVE_STATUS_EXT_METHODS.workspaceMcpTools
  | typeof SERVE_STATUS_EXT_METHODS.workspaceMcpResources
  | typeof SERVE_STATUS_EXT_METHODS.workspaceSkills
  | typeof SERVE_STATUS_EXT_METHODS.workspaceTools
  | typeof SERVE_STATUS_EXT_METHODS.workspaceProviders
  | typeof SERVE_STATUS_EXT_METHODS.workspaceHooks
  | typeof SERVE_STATUS_EXT_METHODS.workspaceExtensions;

export interface WorkspaceStatusHost {
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): Config | undefined;
  listDaemonMcpServers?: (options?: {
    readonly cwds?: readonly string[];
  }) => Promise<DaemonMcpListLike>;
  getDaemonMcpServer?: (serverId: string) => Promise<DaemonMcpDetailLike>;
  listDaemonMcpResources?: (
    serverId: string,
  ) => Promise<DaemonMcpResourcesResultLike>;
  getMcpDiscoveryOverride?: (
    workspaceCwd: string,
  ) => WorkspaceMcpDiscoveryOverride | undefined;
  getExcludedMcpServers?: (workspaceCwd: string) => readonly string[];
  defaultCwd?: () => string;
}

function normalizePath(dir: string): string {
  return canonicalizeCwd(dir);
}

/**
 * Picks a live session's Config, preferring one whose admission root or working
 * directory matches the requested workspace cwd. Returns undefined when no
 * session has a ready Config yet.
 */
export function resolveWorkspaceConfig(
  params: Record<string, unknown>,
  host: WorkspaceStatusHost,
): { workspaceCwd: string; config?: Config } {
  const requestedCwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0
      ? params['cwd'].trim()
      : undefined;
  const normalizedRequested = requestedCwd
    ? normalizePath(requestedCwd)
    : undefined;

  let fallback: Config | undefined;
  for (const sessionId of host.getActiveSessionIds()) {
    let config: Config | undefined;
    try {
      config = host.getSessionConfig(sessionId);
    } catch {
      continue;
    }
    if (!config) continue;
    fallback ??= config;
    if (normalizedRequested) {
      const admissionRoot = getSessionAdmissionRoot(config);
      const candidates = [
        admissionRoot,
        config.getTargetDir?.(),
        config.getWorkingDir?.(),
      ];
      if (
        candidates.some(
          (dir) =>
            typeof dir === 'string' &&
            dir.length > 0 &&
            normalizePath(dir) === normalizedRequested,
        )
      ) {
        return { workspaceCwd: requestedCwd!, config };
      }
    }
  }

  const fallbackCwd =
    requestedCwd ??
    (fallback ? getSessionAdmissionRoot(fallback) : undefined) ??
    fallback?.getTargetDir?.() ??
    fallback?.getWorkingDir?.() ??
    host.defaultCwd?.() ??
    process.cwd();

  return { workspaceCwd: fallbackCwd, config: fallback };
}

export function createWorkspaceStatusHandlers(
  host: WorkspaceStatusHost,
): readonly [
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.workspaceMcp>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.workspaceMcpTools>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.workspaceMcpResources>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.workspaceSkills>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.workspaceTools>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.workspaceProviders>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.workspaceHooks>,
  ProtocolHandlerEntry<typeof SERVE_STATUS_EXT_METHODS.workspaceExtensions>,
] {
  const mcpHost = {
    resolveSession: (params: Record<string, unknown>) => {
      const { workspaceCwd, config } = resolveWorkspaceConfig(params, host);
      return {
        workspaceCwd,
        sessionMcpManager: config?.getSessionMcpManager?.(),
        toolRegistry: config?.getToolRegistry?.(),
      };
    },
    listDaemonMcpServers: host.listDaemonMcpServers,
    getDaemonMcpServer: host.getDaemonMcpServer,
    listDaemonMcpResources: host.listDaemonMcpResources,
    getDiscoveryOverride: host.getMcpDiscoveryOverride,
    getExcludedServerNames: host.getExcludedMcpServers,
  };

  return [
    protocolEntry(SERVE_STATUS_EXT_METHODS.workspaceMcp, (params) =>
      handleWorkspaceMcpStatus(params, mcpHost),
    ),
    protocolEntry(SERVE_STATUS_EXT_METHODS.workspaceMcpTools, (params) =>
      handleWorkspaceMcpToolsStatus(params, mcpHost),
    ),
    protocolEntry(SERVE_STATUS_EXT_METHODS.workspaceMcpResources, (params) =>
      handleWorkspaceMcpResourcesStatus(params, mcpHost),
    ),
    protocolEntry(SERVE_STATUS_EXT_METHODS.workspaceSkills, async (params) =>
      handleWorkspaceSkillsStatus(params, {
        resolve: (request) => {
          const { workspaceCwd, config } = resolveWorkspaceConfig(
            request,
            host,
          );
          return {
            workspaceCwd,
            skillManager: config?.getSkillManager?.(),
          };
        },
      }),
    ),
    protocolEntry(SERVE_STATUS_EXT_METHODS.workspaceTools, async (params) =>
      handleWorkspaceToolsStatus(params, {
        resolve: (request) => {
          const { workspaceCwd, config } = resolveWorkspaceConfig(
            request,
            host,
          );
          const toolRegistry = config?.getToolRegistry?.();
          return {
            workspaceCwd,
            toolRegistry,
            excludeTools: config?.getExcludeTools?.(),
          };
        },
      }),
    ),
    protocolEntry(SERVE_STATUS_EXT_METHODS.workspaceProviders, (params) =>
      handleWorkspaceProvidersStatus(params, {
        resolve: (request) => {
          const { workspaceCwd, config } = resolveWorkspaceConfig(
            request,
            host,
          );
          return {
            workspaceCwd,
            hasSession: config !== undefined,
            listModels: config
              ? () => config.getModelProviderManager().listModels()
              : undefined,
            getCurrentModelKey: config ? () => config.getModel() : undefined,
            listCustomProviders: config
              ? () => config.getCustomProviderManager().list()
              : undefined,
          };
        },
      }),
    ),
    protocolEntry(SERVE_STATUS_EXT_METHODS.workspaceHooks, async (params) =>
      handleWorkspaceHooksStatus(params, {
        resolve: (request) => {
          const { workspaceCwd, config } = resolveWorkspaceConfig(
            request,
            host,
          );
          const hookSystem = config?.getHookSystem?.();
          return {
            workspaceCwd,
            hasSession: config !== undefined,
            getAllHooks: hookSystem
              ? () => hookSystem.getAllHooks()
              : undefined,
            isAllHooksDisabled: config
              ? () => config.isAllHooksDisabled()
              : undefined,
          };
        },
      }),
    ),
    protocolEntry(
      SERVE_STATUS_EXT_METHODS.workspaceExtensions,
      async (params) =>
        handleWorkspaceExtensionsStatus(params, {
          resolve: (request) => {
            const { workspaceCwd, config } = resolveWorkspaceConfig(
              request,
              host,
            );
            return {
              workspaceCwd,
              hasSession: config !== undefined,
              getPlugins: config ? () => config.getPlugins() : undefined,
              getSkills: config?.getSkillManager
                ? () => config.getSkillManager().getAllSkills()
                : undefined,
            };
          },
        }),
    ),
  ];
}
