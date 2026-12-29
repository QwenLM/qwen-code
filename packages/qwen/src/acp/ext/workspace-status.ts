/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { Config } from '@qwen-code/core';
import { handleWorkspaceExtensionsStatus } from './workspace-extensions-status.js';
import { handleWorkspaceHooksStatus } from './workspace-hooks-status.js';
import {
  resolveWorkspaceConfig,
  resolveWorkspaceMcpConfig,
  type WorkspaceMcpDiscoveryOverride,
} from './workspace-mcp-control.js';
export { resolveWorkspaceConfig } from './workspace-mcp-control.js';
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

export type WorkspaceStatusExtHandler = (
  params: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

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

export function createWorkspaceStatusHandlers(
  host: WorkspaceStatusHost,
): Array<[string, WorkspaceStatusExtHandler]> {
  const mcpHost = {
    resolveSession: (params: Record<string, unknown>) => {
      const { workspaceCwd, config } = resolveWorkspaceMcpConfig(params, host);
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
    [
      SERVE_STATUS_EXT_METHODS.workspaceMcp,
      async (params) =>
        (await handleWorkspaceMcpStatus(params, mcpHost)) as unknown as Record<
          string,
          unknown
        >,
    ],
    [
      SERVE_STATUS_EXT_METHODS.workspaceMcpTools,
      async (params) =>
        (await handleWorkspaceMcpToolsStatus(
          params,
          mcpHost,
        )) as unknown as Record<string, unknown>,
    ],
    [
      SERVE_STATUS_EXT_METHODS.workspaceMcpResources,
      async (params) =>
        (await handleWorkspaceMcpResourcesStatus(
          params,
          mcpHost,
        )) as unknown as Record<string, unknown>,
    ],
    [
      SERVE_STATUS_EXT_METHODS.workspaceSkills,
      (params) =>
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
        }) as unknown as Record<string, unknown>,
    ],
    [
      SERVE_STATUS_EXT_METHODS.workspaceTools,
      (params) =>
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
        }) as unknown as Record<string, unknown>,
    ],
    [
      SERVE_STATUS_EXT_METHODS.workspaceProviders,
      async (params) =>
        (await handleWorkspaceProvidersStatus(params, {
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
        })) as unknown as Record<string, unknown>,
    ],
    [
      SERVE_STATUS_EXT_METHODS.workspaceHooks,
      (params) =>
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
        }) as unknown as Record<string, unknown>,
    ],
    [
      SERVE_STATUS_EXT_METHODS.workspaceExtensions,
      (params) =>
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
        }) as unknown as Record<string, unknown>,
    ],
  ];
}
