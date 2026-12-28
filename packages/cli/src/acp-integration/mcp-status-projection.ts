/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ServeMcpServerRuntimeStatus,
  ServeMcpTransport,
  ServeMcpTransportState,
  ServeStatusCell,
  ServeWorkspaceMcpServerStatus,
} from '@qwen-code/acp-bridge/status';
import type {
  Config,
  MCPServerConfig,
} from '@qwen-code/qwen-code-core/config/config.js';
import type { McpTransportKind } from '@qwen-code/qwen-code-core/tools/mcp-pool-key.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { getDisplayMcpServerConfig } from '../config/mcpServers.js';

export interface PoolSnapshotByNameRow {
  entryCount: number;
  transport?: McpTransportKind;
  bundledGeneratedUi?: boolean;
  entrySummary: ReadonlyArray<{
    entryIndex: number;
    refs: number;
    status: MCPServerStatus;
  }>;
}

export interface McpOriginClassification {
  configOrigin: NonNullable<ServeWorkspaceMcpServerStatus['configOrigin']>;
  source?: ServeWorkspaceMcpServerStatus['source'];
  removable: boolean;
}

export function classifyMcpServerOrigin(params: {
  name: string;
  server: MCPServerConfig;
  extensionName?: string;
  isBundled: boolean;
  isTransient: boolean;
  userServers: Record<string, unknown>;
  systemDefaultServers: Record<string, unknown>;
}): McpOriginClassification {
  const {
    name,
    server,
    extensionName,
    isBundled,
    isTransient,
    userServers,
    systemDefaultServers,
  } = params;
  const configOrigin: NonNullable<
    ServeWorkspaceMcpServerStatus['configOrigin']
  > = extensionName
    ? 'extension'
    : isBundled
      ? 'bundled'
      : isTransient
        ? 'runtime'
        : server.scope === 'workspace'
          ? 'workspace_settings'
          : server.scope === 'project'
            ? 'project_mcp_json'
            : server.scope === 'system'
              ? 'system_settings'
              : userServers[name] !== undefined
                ? 'user_settings'
                : systemDefaultServers[name] !== undefined
                  ? 'system_settings'
                  : 'user_settings';
  const source: ServeWorkspaceMcpServerStatus['source'] = extensionName
    ? 'extension'
    : configOrigin === 'bundled'
      ? undefined
      : configOrigin === 'workspace_settings'
        ? 'project'
        : 'user';
  const removable =
    configOrigin === 'user_settings' || configOrigin === 'workspace_settings';
  return { configOrigin, source, removable };
}

export function aggregatePoolRowStatus(
  poolRow: PoolSnapshotByNameRow,
): MCPServerStatus {
  return aggregateMcpStatuses(
    poolRow.entrySummary.map((entry) => entry.status),
  );
}

export function aggregateMcpStatuses(
  statuses: readonly MCPServerStatus[],
): MCPServerStatus {
  if (statuses.includes(MCPServerStatus.CONNECTED)) {
    return MCPServerStatus.CONNECTED;
  }
  if (statuses.includes(MCPServerStatus.CONNECTING)) {
    return MCPServerStatus.CONNECTING;
  }
  return MCPServerStatus.DISCONNECTED;
}

export function resolveMcpTransportState(params: {
  rawStatus: MCPServerStatus;
  poolRow?: PoolSnapshotByNameRow;
  manager?: {
    getServerTransportState?: (
      name: string,
    ) => ServeMcpTransportState | undefined;
  };
  serverName: string;
}): ServeMcpTransportState | undefined {
  const { rawStatus, poolRow, manager, serverName } = params;
  if (rawStatus !== MCPServerStatus.CONNECTED) {
    return undefined;
  }
  if (poolRow) {
    return poolRow.entrySummary.some(
      (entry) => entry.status === MCPServerStatus.CONNECTED,
    )
      ? 'live'
      : undefined;
  }
  if (manager?.getServerTransportState) {
    return manager.getServerTransportState(serverName);
  }
  return 'live';
}

export function projectDisplayServerConfig(
  config: Config,
  name: string,
  server: MCPServerConfig,
): ServeWorkspaceMcpServerStatus['config'] | undefined {
  if (!server || typeof server !== 'object') {
    return undefined;
  }
  const candidate = getDisplayMcpServerConfig(config, name, server) as {
    command?: unknown;
    args?: unknown;
    httpUrl?: unknown;
    url?: unknown;
    cwd?: unknown;
  };
  const serverConfig: NonNullable<ServeWorkspaceMcpServerStatus['config']> = {};
  if (typeof candidate.command === 'string') {
    serverConfig.command = candidate.command;
  }
  if (Array.isArray(candidate.args)) {
    const args = candidate.args.filter(
      (arg): arg is string => typeof arg === 'string',
    );
    if (args.length > 0) {
      serverConfig.args = args;
    }
  }
  if (typeof candidate.httpUrl === 'string') {
    serverConfig.httpUrl = candidate.httpUrl;
  }
  if (typeof candidate.url === 'string') {
    serverConfig.url = candidate.url;
  }
  if (typeof candidate.cwd === 'string') {
    serverConfig.cwd = candidate.cwd;
  }
  return Object.keys(serverConfig).length > 0 ? serverConfig : undefined;
}

/**
 * Project pool entries whose server name is absent from the workspace's
 * bootstrap `getMcpServers()` map (notably the bundled `generated-ui` server,
 * which is intentionally disabled on bootstrap Configs but pooled across live
 * sessions). Emits entries only while the pool actually holds them.
 */
export function projectPoolOnlyMcpServers(params: {
  configuredNames: ReadonlySet<string>;
  poolByName: Record<string, PoolSnapshotByNameRow>;
  isDisabled: (name: string) => boolean;
  cellStatusOf: (
    rawStatus: MCPServerStatus,
    disabled: boolean,
  ) => ServeStatusCell['status'];
  mapStatus: (rawStatus: MCPServerStatus) => ServeMcpServerRuntimeStatus;
}): ServeWorkspaceMcpServerStatus[] {
  const { configuredNames, poolByName, isDisabled, cellStatusOf, mapStatus } =
    params;
  const extras: ServeWorkspaceMcpServerStatus[] = [];
  for (const [name, poolRow] of Object.entries(poolByName)) {
    if (configuredNames.has(name)) continue;
    const rawStatus = aggregatePoolRowStatus(poolRow);
    const disabled = isDisabled(name);
    // Only trust the bundled identity recorded at registration time: a
    // session can inject an ordinary stdio server named `generated-ui`
    // via topTierMcpServers (provider-conflict disables the bundled one).
    const isBundled = poolRow.bundledGeneratedUi === true;
    const transport: ServeMcpTransport =
      poolRow.transport ?? (isBundled ? 'stdio' : 'unknown');
    const transportState = resolveMcpTransportState({
      rawStatus,
      poolRow,
      serverName: name,
    });
    const out: ServeWorkspaceMcpServerStatus = {
      kind: 'mcp_server',
      status: cellStatusOf(rawStatus, disabled),
      name,
      mcpStatus: mapStatus(rawStatus),
      ...(transportState !== undefined ? { transportState } : {}),
      transport,
      disabled,
      ...(disabled ? { disabledReason: 'config' as const } : {}),
      configOrigin: isBundled ? 'bundled' : 'runtime',
      ...(!isBundled ? { source: 'user' as const } : {}),
      removable: false,
      entryCount: poolRow.entryCount,
      entrySummary: poolRow.entrySummary.map((entry) => ({
        entryIndex: entry.entryIndex,
        refs: entry.refs,
        status: mapStatus(entry.status),
      })),
    };
    extras.push(out);
  }
  return extras;
}
