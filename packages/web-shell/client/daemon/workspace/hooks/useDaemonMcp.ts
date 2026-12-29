/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo } from 'react';
import type { DaemonWorkspaceMcpServerStatus } from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import { projectConfiguredMcpStatus } from '../actions.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

interface DaemonMcpOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
}

export function useDaemonMcp(options: DaemonMcpOptions = {}) {
  const { actions, client, workspaceCwd } = useDaemonWorkspace();
  const { workspaceCwd: requestedWorkspaceCwd, ...resourceOptions } = options;
  const workspaceClient = useMemo(
    () =>
      requestedWorkspaceCwd
        ? client.workspaceByCwd(requestedWorkspaceCwd)
        : undefined,
    [client, requestedWorkspaceCwd],
  );
  const load = useCallback(
    () =>
      workspaceClient
        ? workspaceClient.runtimeMcp().then(projectConfiguredMcpStatus)
        : actions.loadMcpStatus(),
    [actions, workspaceClient],
  );
  const result = useDaemonResource(load, resourceOptions);
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.mcpVersion,
    result.reload,
    resourceOptions.autoLoad === true || result.data !== undefined,
  );
  const api = useMemo(
    () => ({
      ensureRuntime: () =>
        workspaceClient
          ? workspaceClient.ensureRuntime()
          : actions.ensureRuntime(),
      runtimeStatus: () =>
        workspaceClient
          ? workspaceClient.runtimeStatus()
          : workspaceCwd
            ? client.workspaceByCwd(workspaceCwd).runtimeStatus()
            : Promise.reject(new Error('Workspace is unavailable.')),
      loadConfig: () =>
        workspaceClient ? workspaceClient.mcpConfig() : actions.loadMcpConfig(),
      initialize: () =>
        workspaceClient
          ? workspaceClient.ensureRuntime().then(() => ({ accepted: true }))
          : actions.initializeMcp(),
      reloadConfig: () =>
        workspaceClient
          ? workspaceClient.reloadRuntimeMcp()
          : actions.reloadMcp(),
      loadTools: (serverName: string) =>
        workspaceClient
          ? workspaceClient.runtimeMcpTools(serverName)
          : actions.loadMcpTools(serverName),
      loadResources: (serverName: string) =>
        workspaceClient
          ? workspaceClient.runtimeMcpResources(serverName)
          : actions.loadMcpResources(serverName),
      restartServer: async (
        server: string | DaemonWorkspaceMcpServerStatus,
        transport?: DaemonWorkspaceMcpServerStatus['transport'],
      ) => {
        const name = typeof server === 'string' ? server : server.name;
        const selectedTransport =
          typeof server === 'string' ? transport : server.transport;
        const cwd = requestedWorkspaceCwd ?? workspaceCwd;
        const target = cwd ? { workspaceCwd: cwd, client } : undefined;
        if (selectedTransport !== 'http' && selectedTransport !== 'sse') {
          return actions.restartMcpServer(name, undefined, target);
        }
        if (!cwd) throw new Error('Workspace is unavailable.');
        const owner = workspaceClient ?? client.workspaceByCwd(cwd);
        let status = await owner.runtimeMcp();
        if (!status.initialized || status.source === 'cache') {
          await owner.ensureRuntime();
          status = await owner.runtimeMcp();
        }
        const selected = status.servers.find((row) => row.name === name);
        const endpoint =
          typeof server === 'string'
            ? undefined
            : (server.config?.httpUrl ?? server.config?.url);
        if (
          !status.initialized ||
          status.source === 'cache' ||
          !selected ||
          selected.transport !== selectedTransport ||
          (endpoint !== undefined &&
            endpoint !== (selected.config?.httpUrl ?? selected.config?.url))
        ) {
          throw new Error(
            'The selected MCP server is unavailable. Refresh the list before reconnecting.',
          );
        }
        if (
          !status.supportsConfiguredRestart &&
          ((selected.entryCount ?? selected.entrySummary?.length ?? 0) > 1 ||
            selected.entrySummary?.some(
              (entry) => entry.status !== 'disconnected',
            ))
        ) {
          throw new Error(
            'This daemon cannot select the configured connection. Update the daemon to reconnect this MCP server.',
          );
        }
        return actions.restartMcpServer(
          name,
          status.supportsConfiguredRestart ? 'configured' : undefined,
          target,
        );
      },
      manageServer: async (
        serverName: string,
        action: Parameters<typeof actions.manageMcpServer>[1],
      ) => {
        if (!workspaceClient)
          return actions.manageMcpServer(serverName, action);
        if (action !== 'enable' && action !== 'disable') {
          return workspaceClient.manageRuntimeMcpServer(serverName, action);
        }
        const config =
          action === 'disable' ? await workspaceClient.mcpConfig() : undefined;
        const scopes =
          action === 'enable'
            ? (['user', 'workspace'] as const)
            : [
                Object.hasOwn(config!.user, serverName) &&
                !Object.hasOwn(config!.workspace, serverName)
                  ? ('user' as const)
                  : ('workspace' as const),
              ];
        let changed: boolean | undefined;
        for (const scope of scopes) {
          const result = await (scope === 'user'
            ? client.setUserMcpServerEnabled(serverName, action === 'enable')
            : workspaceClient.setMcpServerEnabled(
                serverName,
                action === 'enable',
              ));
          if (result.changed !== undefined) {
            changed = (changed ?? false) || result.changed;
          }
        }
        return {
          serverName,
          action,
          ok: true as const,
          ...(changed === undefined ? {} : { changed }),
        };
      },
      addServer: (
        request: Parameters<typeof actions.addRuntimeMcpServer>[0],
      ) =>
        workspaceClient
          ? Promise.reject(
              new Error(
                'Runtime-only MCP servers are unavailable outside the primary workspace.',
              ),
            )
          : actions.addRuntimeMcpServer(request),
      removeServer: (name: string) =>
        workspaceClient
          ? Promise.reject(
              new Error(
                'Runtime-only MCP servers are unavailable outside the primary workspace.',
              ),
            )
          : actions.removeRuntimeMcpServer(name),
      setConfigServer: (
        name: string,
        scope: 'user' | 'workspace',
        config: Record<string, unknown>,
      ) =>
        scope === 'workspace' && workspaceClient
          ? workspaceClient.setMcpServer(name, config)
          : actions.setMcpServer(name, scope, config),
      removeConfigServer: (name: string, scope: 'user' | 'workspace') =>
        scope === 'workspace' && workspaceClient
          ? workspaceClient.removeMcpServer(name)
          : actions.removeMcpServer(name, scope),
      setConfigServerEnabled: (
        name: string,
        scope: 'user' | 'workspace',
        enabled: boolean,
      ) =>
        scope === 'workspace' && workspaceClient
          ? workspaceClient.setMcpServerEnabled(name, enabled)
          : actions.setMcpServerEnabled(name, scope, enabled),
    }),
    [actions, client, requestedWorkspaceCwd, workspaceClient, workspaceCwd],
  );
  return { ...result, status: result.data, ...api };
}
