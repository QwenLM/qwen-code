/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  DiscoveredMCPTool,
  MCPDiscoveryState,
  MCPServerStatus,
  type MCPServerConfig,
  type SessionMcpManager,
  type ToolRegistry,
} from '@qwen-code/core';

import type { WorkspaceMcpDiscoveryOverride } from './workspace-mcp-control.js';

export const STATUS_SCHEMA_VERSION = 1 as const;

export type ServeStatus =
  | 'ok'
  | 'warning'
  | 'error'
  | 'disabled'
  | 'not_started'
  | 'unknown';

export interface ServeStatusCell {
  kind: string;
  status: ServeStatus;
  error?: string;
  errorKind?: string;
  hint?: string;
}

export type ServeMcpDiscoveryState =
  | 'not_started'
  | 'in_progress'
  | 'completed';

export type ServeMcpServerRuntimeStatus =
  | 'connected'
  | 'connecting'
  | 'disconnected';

export type ServeMcpTransport =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'websocket'
  | 'sdk'
  | 'unknown';

export interface ServeWorkspaceMcpServerStatus extends ServeStatusCell {
  kind: 'mcp_server';
  name: string;
  mcpStatus?: ServeMcpServerRuntimeStatus;
  transportState?: 'live' | 'standby';
  transport: ServeMcpTransport;
  disabled: boolean;
  hasOAuthTokens?: boolean;
  requiresAuth?: boolean;
  source?: 'user' | 'project' | 'extension';
  configOrigin?:
    | 'user_settings'
    | 'workspace_settings'
    | 'project_mcp_json'
    | 'system_settings'
    | 'extension'
    | 'runtime'
    | 'bundled';
  removable?: boolean;
  config?: {
    command?: string;
    args?: string[];
    httpUrl?: string;
    url?: string;
    cwd?: string;
  };
  description?: string;
  extensionName?: string;
  resourceCount?: number;
  promptCount?: number;
  disabledReason?: 'config' | 'budget';
}

export interface ServeWorkspaceMcpStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  discoveryState?: ServeMcpDiscoveryState;
  servers: ServeWorkspaceMcpServerStatus[];
  errors?: ServeStatusCell[];
  clientCount?: number;
  budgetMode?: 'off';
  budgets?: [];
}

export interface ServeWorkspaceMcpToolStatus {
  name: string;
  serverToolName?: string;
  description?: string;
  schema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  isValid: boolean;
  invalidReason?: string;
}

export interface ServeWorkspaceMcpToolsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  acpChannelLive: boolean;
  tools: ServeWorkspaceMcpToolStatus[];
  errors?: ServeStatusCell[];
}

export interface ServeWorkspaceMcpResourceStatus {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

export interface ServeWorkspaceMcpResourcesStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  acpChannelLive: boolean;
  resources: ServeWorkspaceMcpResourceStatus[];
  errors?: ServeStatusCell[];
}

export interface DaemonMcpServerSummaryLike {
  readonly serverId: string;
  readonly configKey: string;
  readonly source: string;
  readonly pluginName?: string;
  readonly configPath?: string;
  readonly writable: boolean;
  readonly transport: string;
  readonly config: Record<string, unknown>;
  readonly enabled: boolean;
  readonly status: MCPServerStatus | 'unknown';
  readonly error?: string;
  readonly hasCredentials: boolean;
  readonly resourceCount?: number;
  readonly promptCount?: number;
}

export interface DaemonMcpListLike {
  readonly servers: readonly DaemonMcpServerSummaryLike[];
}

export interface DaemonMcpDetailLike {
  readonly serverId: string;
  readonly server: DaemonMcpServerSummaryLike | null;
  readonly tools: readonly DiscoveredMCPTool[];
}

export interface DaemonMcpResourcesResultLike {
  readonly serverId: string;
  readonly result: Record<string, unknown>;
}

export interface WorkspaceMcpSessionContext {
  readonly workspaceCwd: string;
  readonly sessionMcpManager?: Pick<
    SessionMcpManager,
    | 'listMcpServers'
    | 'getDiscoveryState'
    | 'isServerEnabled'
    | 'getLastError'
    | 'getResources'
    | 'getPromptsByServer'
    | 'getMcpServers'
    | 'getAllDiscoveredMcpTools'
    | 'getServerTools'
  >;
  readonly toolRegistry?: Pick<ToolRegistry, 'getToolsByServer'>;
}

export interface WorkspaceMcpHost {
  resolveSession(params: Record<string, unknown>): WorkspaceMcpSessionContext;
  listDaemonMcpServers?: (options?: {
    readonly cwds?: readonly string[];
  }) => Promise<DaemonMcpListLike>;
  getDaemonMcpServer?: (serverId: string) => Promise<DaemonMcpDetailLike>;
  listDaemonMcpResources?: (
    serverId: string,
  ) => Promise<DaemonMcpResourcesResultLike>;
  getDiscoveryOverride?: (
    workspaceCwd: string,
  ) => WorkspaceMcpDiscoveryOverride | undefined;
  getExcludedServerNames?: (workspaceCwd: string) => readonly string[];
}

// Locate the authority in the original text so redaction works even on
// templated URLs (e.g. `${HOST}` or `:${PORT}`) where `new URL()` throws.
export const URL_AUTHORITY_RE =
  // eslint-disable-next-line no-control-regex
  /^([\x00-\x20]*(?:(?:[a-z][a-z\d+.\x00\t\r\n-]*|\$(?:\{\w+\}|\w+)):|\$(?:\{\w+\}|\w+))?[\\/\x00\t\r\n]*)([^\\/?#]*)/i;
export const URL_PLACEHOLDER_USERINFO_RE = /^\$\{\w+\}(?::\$\{\w+\})?$/;

const URL_SPECIAL_SCHEME_PREFIX_RE =
  // eslint-disable-next-line no-control-regex
  /^[\x00-\x20]*(?:https?|wss?|ftp):/i;
const URL_PLACEHOLDER_SCHEME_PREFIX_RE =
  // eslint-disable-next-line no-control-regex
  /^[\x00-\x20]*\$(?:\{\w+\}|\w+):?[\x00\t\r\n]*$/;

export function sanitizeUrlCredentials(raw: string): string {
  const [, prefix = '', authority = ''] = URL_AUTHORITY_RE.exec(raw) ?? [];
  const at = authority.lastIndexOf('@');
  const hasAuthorityPrefix =
    prefix.length > 0 &&
    (/[\\/]{2}/.test(prefix) ||
      URL_SPECIAL_SCHEME_PREFIX_RE.test(prefix) ||
      URL_PLACEHOLDER_SCHEME_PREFIX_RE.test(prefix));
  if (hasAuthorityPrefix && at >= 0) {
    const userinfo = authority.slice(0, at);
    if (
      !userinfo ||
      userinfo === ':' ||
      URL_PLACEHOLDER_USERINFO_RE.test(userinfo)
    ) {
      return raw;
    }
    return `${prefix}${raw.slice(prefix.length + at + 1)}`;
  }
  try {
    // eslint-disable-next-line no-control-regex
    const parsed = new URL(raw.replace(/[\r\n\x00]/g, ''));
    if (!parsed.username && !parsed.password) return raw;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return raw;
  }
}

export function projectMcpTransport(
  server:
    | Pick<MCPServerConfig, 'type' | 'httpUrl' | 'url' | 'tcp' | 'command'>
    | Record<string, unknown>,
): ServeMcpTransport {
  const s = server as Record<string, unknown>;
  if (s['type'] === 'sdk') return 'sdk';
  if (s['type'] === 'http' || typeof s['httpUrl'] === 'string') return 'http';
  if (s['type'] === 'sse') return 'sse';
  if (
    s['type'] === 'ws' ||
    s['type'] === 'websocket' ||
    typeof s['tcp'] === 'string'
  ) {
    return 'websocket';
  }
  if (typeof s['url'] === 'string') return 'sse';
  if (typeof s['command'] === 'string') return 'stdio';
  return 'unknown';
}

function mapDaemonTransport(transport: string): ServeMcpTransport {
  switch (transport) {
    case 'stdio':
    case 'sse':
    case 'http':
    case 'sdk':
      return transport;
    case 'ws':
    case 'websocket':
      return 'websocket';
    default:
      return 'unknown';
  }
}

export function mapMcpRuntimeStatus(
  status: MCPServerStatus | 'unknown',
): ServeMcpServerRuntimeStatus {
  switch (status) {
    case MCPServerStatus.CONNECTED:
      return 'connected';
    case MCPServerStatus.CONNECTING:
      return 'connecting';
    default:
      return 'disconnected';
  }
}

export function mapMcpCellStatus(
  status: MCPServerStatus | 'unknown',
  disabled: boolean,
): ServeStatus {
  if (disabled) return 'disabled';
  switch (status) {
    case MCPServerStatus.CONNECTED:
      return 'ok';
    case MCPServerStatus.CONNECTING:
    case MCPServerStatus.AUTH_REQUIRED:
      return 'warning';
    case 'unknown':
      return 'unknown';
    default:
      return 'error';
  }
}

function mapDiscoveryState(state: MCPDiscoveryState): ServeMcpDiscoveryState {
  switch (state) {
    case MCPDiscoveryState.IN_PROGRESS:
      return 'in_progress';
    case MCPDiscoveryState.COMPLETED:
      return 'completed';
    case MCPDiscoveryState.NOT_STARTED:
    default:
      return 'not_started';
  }
}

export function projectSafeMcpDisplayConfig(
  config: Record<string, unknown> | MCPServerConfig,
): ServeWorkspaceMcpServerStatus['config'] | undefined {
  const raw = config as Record<string, unknown>;
  const out: NonNullable<ServeWorkspaceMcpServerStatus['config']> = {};
  if (typeof raw['command'] === 'string' && raw['command'].length > 0) {
    out.command = raw['command'];
  }
  if (
    Array.isArray(raw['args']) &&
    raw['args'].every((item) => typeof item === 'string')
  ) {
    out.args = [...raw['args']];
  }
  if (typeof raw['httpUrl'] === 'string' && raw['httpUrl'].length > 0) {
    out.httpUrl = sanitizeUrlCredentials(raw['httpUrl']);
  }
  if (typeof raw['url'] === 'string' && raw['url'].length > 0) {
    out.url = sanitizeUrlCredentials(raw['url']);
  }
  if (typeof raw['cwd'] === 'string' && raw['cwd'].length > 0) {
    out.cwd = raw['cwd'];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function classifySessionServerOrigin(config: MCPServerConfig): {
  source?: 'user' | 'project' | 'extension';
  configOrigin?: ServeWorkspaceMcpServerStatus['configOrigin'];
  removable: boolean;
} {
  if (config.plugin) {
    return {
      source: 'extension',
      configOrigin: 'extension',
      removable: false,
    };
  }
  switch (config.scope) {
    case 'project':
    case 'local':
      return {
        source: 'project',
        configOrigin: 'workspace_settings',
        removable: true,
      };
    case 'user':
      return {
        source: 'user',
        configOrigin: 'user_settings',
        removable: true,
      };
    case 'dynamic':
      return {
        configOrigin: 'runtime',
        removable: true,
      };
    case 'flag':
      return {
        configOrigin: 'runtime',
        removable: false,
      };
    default:
      return {
        source: 'user',
        configOrigin: 'user_settings',
        removable: true,
      };
  }
}

function classifyDaemonServerOrigin(summary: DaemonMcpServerSummaryLike): {
  source?: 'user' | 'project' | 'extension';
  configOrigin?: ServeWorkspaceMcpServerStatus['configOrigin'];
  removable: boolean;
} {
  if (summary.source === 'plugin') {
    return {
      source: 'extension',
      configOrigin: 'extension',
      removable: false,
    };
  }
  if (summary.source === 'enterprise') {
    return {
      configOrigin: 'system_settings',
      removable: false,
    };
  }
  if (summary.source === 'user') {
    return {
      source: 'user',
      configOrigin: 'user_settings',
      removable: summary.writable,
    };
  }
  const isMcpJson =
    typeof summary.configPath === 'string' &&
    summary.configPath.endsWith('.mcp.json');
  return {
    source: 'project',
    configOrigin: isMcpJson ? 'project_mcp_json' : 'workspace_settings',
    removable: summary.writable,
  };
}

export function projectWorkspaceMcpStatusFromSession(
  workspaceCwd: string,
  sessionMcpManager: NonNullable<
    WorkspaceMcpSessionContext['sessionMcpManager']
  >,
  options?: {
    excludedNames?: readonly string[];
    discoveryOverride?: WorkspaceMcpDiscoveryOverride;
  },
): ServeWorkspaceMcpStatus {
  const views = sessionMcpManager.listMcpServers();
  const excludedNames = options?.excludedNames ?? [];
  const resourcesByServer = new Map<string, number>();
  for (const resource of sessionMcpManager.getResources()) {
    resourcesByServer.set(
      resource.serverName,
      (resourcesByServer.get(resource.serverName) ?? 0) + 1,
    );
  }

  let liveCount = 0;
  const servers: ServeWorkspaceMcpServerStatus[] = views
    .map((view): ServeWorkspaceMcpServerStatus => {
      const excludedByGate =
        !view.allowed &&
        !view.hostPolicyBlocked &&
        typeof view.denyMessage === 'string' &&
        view.denyMessage.includes('mcp.excluded');
      const disabled =
        view.config.disabled === true ||
        !sessionMcpManager.isServerEnabled(view.name) ||
        excludedByGate ||
        excludedNames.includes(view.name);
      const rawStatus = view.status;
      if (!disabled && rawStatus === MCPServerStatus.CONNECTED) {
        liveCount += 1;
      }
      const mcpStatus = disabled
        ? 'disconnected'
        : mapMcpRuntimeStatus(rawStatus);
      const origin = classifySessionServerOrigin(view.config);
      const safeConfig = projectSafeMcpDisplayConfig(view.config);
      const error =
        !disabled && rawStatus !== MCPServerStatus.CONNECTED
          ? (view.denyMessage ?? sessionMcpManager.getLastError(view.name))
          : undefined;
      const requiresAuth =
        !disabled && rawStatus === MCPServerStatus.AUTH_REQUIRED;

      return {
        kind: 'mcp_server',
        name: view.name,
        status: mapMcpCellStatus(rawStatus, disabled),
        mcpStatus,
        ...(!disabled && mcpStatus === 'connected'
          ? { transportState: 'live' as const }
          : {}),
        transport: projectMcpTransport(view.config),
        disabled,
        ...(disabled ? { disabledReason: 'config' as const } : {}),
        ...(requiresAuth ? { requiresAuth: true } : {}),
        ...(error ? { error } : {}),
        ...(origin.source ? { source: origin.source } : {}),
        ...(origin.configOrigin ? { configOrigin: origin.configOrigin } : {}),
        removable: origin.removable,
        ...(safeConfig ? { config: safeConfig } : {}),
        ...(typeof view.config.description === 'string'
          ? { description: view.config.description }
          : {}),
        ...(view.config.plugin?.name
          ? { extensionName: view.config.plugin.name }
          : {}),
        ...(!disabled
          ? {
              resourceCount: resourcesByServer.get(view.name) ?? 0,
              promptCount: sessionMcpManager.getPromptsByServer(view.name)
                .length,
            }
          : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const sessionDiscoveryState = mapDiscoveryState(
    sessionMcpManager.getDiscoveryState(),
  );
  const discoveryState: ServeMcpDiscoveryState =
    options?.discoveryOverride?.discoveryState === 'in_progress'
      ? 'in_progress'
      : sessionDiscoveryState !== 'not_started'
        ? sessionDiscoveryState
        : (options?.discoveryOverride?.discoveryState ?? 'not_started');

  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    discoveryState,
    servers,
    ...(options?.discoveryOverride?.error
      ? {
          errors: [
            {
              kind: 'mcp',
              status: 'error',
              error: options.discoveryOverride.error,
            },
          ],
        }
      : {}),
    clientCount: liveCount,
    budgetMode: 'off',
    budgets: [],
  };
}

export function projectWorkspaceMcpStatusFromDaemonList(
  workspaceCwd: string,
  list: DaemonMcpListLike,
  options?: {
    excludedNames?: readonly string[];
    discoveryOverride?: WorkspaceMcpDiscoveryOverride;
  },
): ServeWorkspaceMcpStatus {
  const excludedNames = options?.excludedNames ?? [];
  let liveCount = 0;
  let hasConnecting = false;
  let hasResolved = false;

  const servers: ServeWorkspaceMcpServerStatus[] = list.servers
    .map((summary): ServeWorkspaceMcpServerStatus => {
      const disabled =
        !summary.enabled || excludedNames.includes(summary.configKey);
      if (!disabled && summary.status === MCPServerStatus.CONNECTED) {
        liveCount += 1;
        hasResolved = true;
      } else if (!disabled && summary.status === MCPServerStatus.CONNECTING) {
        hasConnecting = true;
      } else if (!disabled && summary.status !== 'unknown') {
        hasResolved = true;
      }
      const mcpStatus = disabled
        ? 'disconnected'
        : mapMcpRuntimeStatus(summary.status);
      const origin = classifyDaemonServerOrigin(summary);
      const safeConfig = projectSafeMcpDisplayConfig(summary.config);
      const requiresAuth =
        !disabled && summary.status === MCPServerStatus.AUTH_REQUIRED;

      return {
        kind: 'mcp_server',
        name: summary.configKey,
        status: mapMcpCellStatus(summary.status, disabled),
        mcpStatus,
        ...(!disabled && mcpStatus === 'connected'
          ? { transportState: 'live' as const }
          : {}),
        transport: mapDaemonTransport(summary.transport),
        disabled,
        ...(disabled ? { disabledReason: 'config' as const } : {}),
        hasOAuthTokens: summary.hasCredentials,
        ...(requiresAuth ? { requiresAuth: true } : {}),
        ...(!disabled && summary.error ? { error: summary.error } : {}),
        ...(origin.source ? { source: origin.source } : {}),
        ...(origin.configOrigin ? { configOrigin: origin.configOrigin } : {}),
        removable: origin.removable,
        ...(safeConfig ? { config: safeConfig } : {}),
        ...(summary.pluginName ? { extensionName: summary.pluginName } : {}),
        ...(!disabled && summary.resourceCount !== undefined
          ? { resourceCount: summary.resourceCount }
          : {}),
        ...(!disabled && summary.promptCount !== undefined
          ? { promptCount: summary.promptCount }
          : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const override = options?.discoveryOverride;
  const discoveryState: ServeMcpDiscoveryState =
    override?.discoveryState === 'in_progress' || hasConnecting
      ? 'in_progress'
      : override?.discoveryState === 'completed' ||
          hasResolved ||
          (servers.length > 0 && servers.every((server) => server.disabled))
        ? 'completed'
        : 'not_started';

  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: override?.initialized === true || servers.length > 0,
    discoveryState,
    servers,
    ...(override?.error
      ? {
          errors: [
            {
              kind: 'mcp',
              status: 'error',
              error: override.error,
            },
          ],
        }
      : {}),
    clientCount: liveCount,
    budgetMode: 'off',
    budgets: [],
  };
}

export function projectDiscoveredMcpTool(
  tool: Pick<
    DiscoveredMCPTool,
    'name' | 'serverToolName' | 'description' | 'parameterSchema' | 'definition'
  > & { annotations?: unknown },
): ServeWorkspaceMcpToolStatus {
  const invalidReasons: string[] = [];
  if (!tool.name) invalidReasons.push('missing name');
  if (!tool.description) invalidReasons.push('missing description');
  const rawSchema =
    tool.parameterSchema ??
    (tool.definition && typeof tool.definition === 'object'
      ? (tool.definition as Record<string, unknown>)['inputSchema']
      : undefined);
  const schema =
    rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)
      ? (rawSchema as Record<string, unknown>)
      : undefined;
  const rawAnnotations =
    tool.annotations ??
    (tool.definition && typeof tool.definition === 'object'
      ? (tool.definition as Record<string, unknown>)['annotations']
      : undefined);
  const annotations =
    rawAnnotations &&
    typeof rawAnnotations === 'object' &&
    !Array.isArray(rawAnnotations)
      ? (rawAnnotations as Record<string, unknown>)
      : undefined;
  return {
    name: tool.name || '(unnamed)',
    serverToolName: tool.serverToolName,
    description: tool.description,
    ...(schema ? { schema } : {}),
    ...(annotations ? { annotations } : {}),
    isValid: invalidReasons.length === 0,
    ...(invalidReasons.length > 0
      ? { invalidReason: invalidReasons.join(', ') }
      : {}),
  };
}

export function projectMcpResource(
  resource: Record<string, unknown>,
): ServeWorkspaceMcpResourceStatus | null {
  if (typeof resource['uri'] !== 'string' || resource['uri'].length === 0) {
    return null;
  }
  return {
    uri: resource['uri'],
    ...(typeof resource['name'] === 'string' ? { name: resource['name'] } : {}),
    ...(typeof resource['title'] === 'string'
      ? { title: resource['title'] }
      : {}),
    ...(typeof resource['description'] === 'string'
      ? { description: resource['description'] }
      : {}),
    ...(typeof resource['mimeType'] === 'string'
      ? { mimeType: resource['mimeType'] }
      : {}),
    ...(typeof resource['size'] === 'number' ? { size: resource['size'] } : {}),
  };
}

function requireServerName(params: Record<string, unknown>): string {
  const serverName = params['serverName'];
  if (typeof serverName !== 'string' || serverName.length === 0) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid or missing serverName',
    );
  }
  return serverName;
}

async function listCombinedDaemonMcp(
  workspaceCwd: string,
  listDaemonMcpServers: NonNullable<WorkspaceMcpHost['listDaemonMcpServers']>,
): Promise<DaemonMcpListLike> {
  const byName = new Map<string, DaemonMcpServerSummaryLike>();
  const userList = await listDaemonMcpServers();
  for (const server of userList.servers) {
    byName.set(server.configKey, server);
  }
  try {
    const projectList = await listDaemonMcpServers({ cwds: [workspaceCwd] });
    for (const server of projectList.servers) {
      byName.set(server.configKey, server);
    }
  } catch {
    // Project pool may not be loaded for this cwd yet.
  }
  return { servers: [...byName.values()] };
}

export async function handleWorkspaceMcpStatus(
  params: Record<string, unknown>,
  host: WorkspaceMcpHost,
): Promise<ServeWorkspaceMcpStatus> {
  const { workspaceCwd, sessionMcpManager } = host.resolveSession(params);
  const excludedNames = host.getExcludedServerNames?.(workspaceCwd);
  const discoveryOverride = host.getDiscoveryOverride?.(workspaceCwd);
  try {
    if (sessionMcpManager) {
      return projectWorkspaceMcpStatusFromSession(
        workspaceCwd,
        sessionMcpManager,
        { excludedNames, discoveryOverride },
      );
    }
    if (host.listDaemonMcpServers) {
      const list = await listCombinedDaemonMcp(
        workspaceCwd,
        host.listDaemonMcpServers,
      );
      return projectWorkspaceMcpStatusFromDaemonList(workspaceCwd, list, {
        excludedNames,
        discoveryOverride,
      });
    }
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: discoveryOverride?.initialized ?? false,
      discoveryState: discoveryOverride?.discoveryState ?? 'not_started',
      servers: [],
      ...(discoveryOverride?.error
        ? {
            errors: [
              {
                kind: 'mcp',
                status: 'error',
                error: discoveryOverride.error,
              },
            ],
          }
        : {}),
      clientCount: 0,
      budgetMode: 'off',
      budgets: [],
    };
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: true,
      servers: [],
      errors: [
        {
          kind: 'mcp',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}

export async function handleWorkspaceMcpToolsStatus(
  params: Record<string, unknown>,
  host: WorkspaceMcpHost,
): Promise<ServeWorkspaceMcpToolsStatus> {
  const serverName = requireServerName(params);
  const { workspaceCwd, sessionMcpManager, toolRegistry } =
    host.resolveSession(params);
  const excludedNames = host.getExcludedServerNames?.(workspaceCwd) ?? [];
  try {
    if (sessionMcpManager) {
      const configured = sessionMcpManager.getMcpServers();
      if (!Object.hasOwn(configured, serverName)) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          tools: [],
          errors: [
            {
              kind: 'mcp_tools',
              status: 'error',
              error: `MCP server not configured: ${serverName}`,
            },
          ],
        };
      }
      if (excludedNames.includes(serverName)) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          tools: [],
        };
      }
      const discovered = sessionMcpManager
        .getAllDiscoveredMcpTools()
        .filter(
          (entry) =>
            entry.serverName === serverName &&
            entry.source !== 'auth' &&
            entry.tool instanceof DiscoveredMCPTool,
        )
        .map((entry) =>
          projectDiscoveredMcpTool(entry.tool as DiscoveredMCPTool),
        );
      if (discovered.length > 0) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          tools: discovered,
        };
      }
      const registryTools = (toolRegistry?.getToolsByServer(serverName) ?? [])
        .filter(
          (tool): tool is DiscoveredMCPTool =>
            tool instanceof DiscoveredMCPTool,
        )
        .map(projectDiscoveredMcpTool);
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        tools: registryTools,
      };
    }

    if (host.listDaemonMcpServers && host.getDaemonMcpServer) {
      const list = await listCombinedDaemonMcp(
        workspaceCwd,
        host.listDaemonMcpServers,
      );
      const summary = list.servers.find((s) => s.configKey === serverName);
      if (summary) {
        if (
          !summary.enabled ||
          excludedNames.includes(serverName) ||
          summary.status !== MCPServerStatus.CONNECTED
        ) {
          return {
            v: STATUS_SCHEMA_VERSION,
            workspaceCwd,
            serverName,
            initialized: true,
            acpChannelLive: true,
            tools: [],
          };
        }
        const detail = await host.getDaemonMcpServer(summary.serverId);
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          tools: detail.tools.map(projectDiscoveredMcpTool),
        };
      }
    }

    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      serverName,
      initialized: true,
      acpChannelLive: true,
      tools: [],
      errors: [
        {
          kind: 'mcp_tools',
          status: 'error',
          error: `MCP server not configured: ${serverName}`,
        },
      ],
    };
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      serverName,
      initialized: true,
      acpChannelLive: true,
      tools: [],
      errors: [
        {
          kind: 'mcp_tools',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}

export async function handleWorkspaceMcpResourcesStatus(
  params: Record<string, unknown>,
  host: WorkspaceMcpHost,
): Promise<ServeWorkspaceMcpResourcesStatus> {
  const serverName = requireServerName(params);
  const { workspaceCwd, sessionMcpManager } = host.resolveSession(params);
  const excludedNames = host.getExcludedServerNames?.(workspaceCwd) ?? [];
  try {
    if (sessionMcpManager) {
      const configured = sessionMcpManager.getMcpServers();
      if (!Object.hasOwn(configured, serverName)) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          resources: [],
          errors: [
            {
              kind: 'mcp_resources',
              status: 'error',
              error: `MCP server not configured: ${serverName}`,
            },
          ],
        };
      }
      if (excludedNames.includes(serverName)) {
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          resources: [],
        };
      }
      const resources = sessionMcpManager
        .getResources()
        .filter((resource) => resource.serverName === serverName)
        .map((resource) =>
          projectMcpResource(resource as unknown as Record<string, unknown>),
        )
        .filter(
          (entry): entry is ServeWorkspaceMcpResourceStatus => entry !== null,
        );
      return {
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        serverName,
        initialized: true,
        acpChannelLive: true,
        resources,
      };
    }

    if (host.listDaemonMcpServers && host.listDaemonMcpResources) {
      const list = await listCombinedDaemonMcp(
        workspaceCwd,
        host.listDaemonMcpServers,
      );
      const summary = list.servers.find((s) => s.configKey === serverName);
      if (summary) {
        if (
          !summary.enabled ||
          excludedNames.includes(serverName) ||
          summary.status !== MCPServerStatus.CONNECTED
        ) {
          return {
            v: STATUS_SCHEMA_VERSION,
            workspaceCwd,
            serverName,
            initialized: true,
            acpChannelLive: true,
            resources: [],
          };
        }
        const result = await host.listDaemonMcpResources(summary.serverId);
        const rawList = Array.isArray(result.result['resources'])
          ? result.result['resources']
          : [];
        const resources = rawList
          .filter(
            (item): item is Record<string, unknown> =>
              typeof item === 'object' && item !== null,
          )
          .map(projectMcpResource)
          .filter(
            (entry): entry is ServeWorkspaceMcpResourceStatus => entry !== null,
          );
        return {
          v: STATUS_SCHEMA_VERSION,
          workspaceCwd,
          serverName,
          initialized: true,
          acpChannelLive: true,
          resources,
        };
      }
    }

    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      serverName,
      initialized: true,
      acpChannelLive: true,
      resources: [],
      errors: [
        {
          kind: 'mcp_resources',
          status: 'error',
          error: `MCP server not configured: ${serverName}`,
        },
      ],
    };
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      serverName,
      initialized: true,
      acpChannelLive: true,
      resources: [],
      errors: [
        {
          kind: 'mcp_resources',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}
