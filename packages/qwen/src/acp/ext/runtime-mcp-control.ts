/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG,
  type RuntimeMcpServerAddParams,
  type RuntimeMcpServerAddResult,
  type RuntimeMcpServerRemoveParams,
  type RuntimeMcpServerRemoveResult,
  type ServeMcpTransport,
  type SessionRuntimeMcpServerParams,
} from '@qwen-code/acp-protocol/child/families/mcp.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  getProjectMcpJsonPath,
  Storage,
  type Config,
  type MCPServerConfig,
  type SendMcpMessageCallback,
  type SessionMcpManager,
} from '@qwen-code/core';
import { parseSettingsText } from '@qwen-code/resource';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { isLegacyFolderTrusted } from '../../legacy-folder-trust.js';
import { asWireRecord, type ProtocolHandlerEntry } from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';
import {
  canonicalizeCwd,
  getSessionAdmissionRoot,
} from './workspace-mcp-control.js';
import type { DaemonMcpListLike } from './workspace-mcp-status.js';

export {
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG,
  type RuntimeMcpServerAddResult,
  type RuntimeMcpServerRemoveResult,
};

const MAX_RUNTIME_SERVER_NAME_LENGTH = 256;
// Matches Harness `normalizeMcpSegment` fixed points: alphanumeric/hyphen
// segments separated by single underscores (no leading/trailing/double `_`).
const VALID_SERVER_NAME_RE = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;
const RESERVED_SERVER_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

export type RuntimeMcpTransport = ServeMcpTransport;

export interface RuntimeMcpControlHost {
  isLive(sessionId: string): boolean;
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): Config | undefined;
  defaultCwd?: () => string;
  isTrustedParent(): boolean;
  addDynamicMcpServer(
    sessionId: string,
    name: string,
    config: MCPServerConfig,
  ): Promise<unknown>;
  removeDynamicMcpServer(sessionId: string, name: string): Promise<unknown>;
  sendSdkMcpMessage?: (
    sessionId: string,
    serverName: string,
    message: Parameters<SendMcpMessageCallback>[1],
  ) => ReturnType<SendMcpMessageCallback>;
  listDaemonMcpServers?: (options?: {
    readonly cwds?: readonly string[];
  }) => Promise<DaemonMcpListLike>;
  emitSessionMcpChanged(sessionId: string): void;
  getUserSettingsPath?: () => string;
  getWorkspaceSettingsPath?: (workspaceCwd: string) => string;
  getWorkspaceLocalSettingsPath?: (workspaceCwd: string) => string;
  getSystemSettingsPath?: () => string;
  getSystemDefaultsPath?: () => string;
  isWorkspaceTrusted?: (workspaceCwd: string) => boolean;
}

interface StoredRuntimeServer {
  readonly name: string;
  readonly config: Record<string, unknown>;
  readonly isSdk: boolean;
  readonly transport: RuntimeMcpTransport;
  readonly ownerClientId: string;
  readonly firstParty: boolean;
  readonly ifAbsent?: boolean;
  readonly workspaceCwd?: string;
}

interface ParsedRuntimeRequest {
  readonly name: string;
  readonly originatorClientId: string;
}

interface ParsedRuntimeAddRequest extends ParsedRuntimeRequest {
  readonly config: Record<string, unknown>;
  readonly isSdk: boolean;
  readonly ifAbsent: boolean;
  readonly transport: RuntimeMcpTransport;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidRuntimeMcpServerName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_RUNTIME_SERVER_NAME_LENGTH &&
    VALID_SERVER_NAME_RE.test(name) &&
    !RESERVED_SERVER_NAMES.has(name) &&
    !name.startsWith('enterprise_')
  );
}

function readRuntimeMcpRequest(
  params: Record<string, unknown>,
): ParsedRuntimeRequest {
  const name = params['name'];
  if (typeof name !== 'string' || name.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing name');
  }
  if (!isValidRuntimeMcpServerName(name)) {
    throw RequestError.invalidParams(
      undefined,
      'Server name must be ≤256 chars, alphanumeric + underscore/hyphen, not reserved, and not in the enterprise_ namespace',
    );
  }
  const originatorClientId = params['originatorClientId'];
  return {
    name,
    originatorClientId:
      typeof originatorClientId === 'string' && originatorClientId.length > 0
        ? originatorClientId
        : 'daemon',
  };
}

const ALLOWED_NON_SDK_TYPES = new Set([
  'stdio',
  'sse',
  'http',
  'streamable-http',
  'ws',
  'websocket',
]);

function isWebSocketUrl(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    (raw.startsWith('ws://') || raw.startsWith('wss://'))
  );
}

function normalizeAndInferRuntimeTransport(
  config: Record<string, unknown>,
  isSdk: boolean,
): RuntimeMcpTransport | undefined {
  if (isSdk) {
    config['type'] = 'sdk';
    return 'sdk';
  }
  const rawType = config['type'];
  if (rawType === 'http' || rawType === 'streamable-http') {
    config['type'] = 'http';
    return (typeof config['url'] === 'string' && config['url'].length > 0) ||
      (typeof config['httpUrl'] === 'string' && config['httpUrl'].length > 0)
      ? 'http'
      : undefined;
  }
  if (rawType === 'sse') {
    return typeof config['url'] === 'string' && config['url'].length > 0
      ? 'sse'
      : undefined;
  }
  if (rawType === 'ws' || rawType === 'websocket') {
    if (typeof config['url'] === 'string' && config['url'].length > 0) {
      config['type'] = 'ws';
      return 'websocket';
    }
    if (isWebSocketUrl(config['tcp'])) {
      config['url'] = config['tcp'];
      config['type'] = 'ws';
      delete config['tcp'];
      return 'websocket';
    }
    return undefined;
  }
  if (rawType === 'stdio') {
    return typeof config['command'] === 'string' && config['command'].length > 0
      ? 'stdio'
      : undefined;
  }
  if (typeof config['httpUrl'] === 'string' && config['httpUrl'].length > 0) {
    return 'http';
  }
  if (typeof config['url'] === 'string' && config['url'].length > 0) {
    // Harness `createUrlTransport` defaults bare `{ url }` to Streamable HTTP
    // unless `type: 'sse'` is set; set `type: 'sse'` to match the SSE contract.
    config['type'] = 'sse';
    return 'sse';
  }
  if (isWebSocketUrl(config['tcp'])) {
    config['url'] = config['tcp'];
    config['type'] = 'ws';
    delete config['tcp'];
    return 'websocket';
  }
  if (typeof config['command'] === 'string' && config['command'].length > 0) {
    return 'stdio';
  }
  return undefined;
}

function readRuntimeMcpAddRequest(
  params: Record<string, unknown>,
): ParsedRuntimeAddRequest {
  const base = readRuntimeMcpRequest(params);
  const rawConfig = params['config'];
  if (!isPlainRecord(rawConfig)) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing config');
  }
  // Dynamic servers bypass folder trust and keep env/headers/cwd in harness,
  // so strip caller-supplied trust, credential, filter, scope, and cwd fields.
  // Only allow non-SDK transport types unless the parent stamped the WS flag.
  const {
    trust: _trust,
    authProviderType: _auth,
    includeTools: _inc,
    excludeTools: _exc,
    cwd: _cwd,
    env: _env,
    oauth: _oauth,
    headers: _headers,
    type: rawType,
    scope: _scope,
    plugin: _plugin,
    [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: clientMcpOverWs,
    [RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG]: ifAbsentRaw,
    ...safeConfig
  } = rawConfig;

  const isSdk = clientMcpOverWs === true;
  const ifAbsent = ifAbsentRaw === true;
  if (
    !isSdk &&
    typeof rawType === 'string' &&
    ALLOWED_NON_SDK_TYPES.has(rawType)
  ) {
    safeConfig['type'] = rawType;
  }
  const transport = normalizeAndInferRuntimeTransport(safeConfig, isSdk);
  if (!transport) {
    throw new RequestError(
      -32099,
      `Invalid MCP server config for ${JSON.stringify(base.name)}: must specify command, url, httpUrl, ws/wss tcp, or client-over-WS SDK transport`,
      {
        errorKind: 'invalid_config',
        serverName: base.name,
        reason: 'missing_transport',
      },
    );
  }
  return {
    ...base,
    config: safeConfig,
    isSdk,
    ifAbsent,
    transport,
  };
}

function readSettingsObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = parseSettingsText(readFileSync(filePath, 'utf8'));
    return isPlainRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function hasDiskSettingsServer(
  serverName: string,
  workspaceCwd: string,
  host: RuntimeMcpControlHost,
): Promise<boolean> {
  const hasCustomUserPath = host.getUserSettingsPath !== undefined;
  const userPath =
    host.getUserSettingsPath?.() ?? Storage.getGlobalSettingsPath();
  const storage = new Storage(workspaceCwd);
  const workspacePath =
    host.getWorkspaceSettingsPath?.(workspaceCwd) ??
    storage.getWorkspaceSettingsPath();
  const localPath =
    host.getWorkspaceLocalSettingsPath?.(workspaceCwd) ??
    storage.getWorkspaceLocalSettingsPath();
  const systemDefaultsPath =
    host.getSystemDefaultsPath?.() ??
    (hasCustomUserPath ? undefined : getSystemDefaultsPath());
  const systemPath =
    host.getSystemSettingsPath?.() ??
    (hasCustomUserPath ? undefined : getSystemSettingsPath());
  const isTrusted =
    host.isWorkspaceTrusted?.(workspaceCwd) ??
    (hasCustomUserPath ? true : isLegacyFolderTrusted(workspaceCwd));

  const candidates: Array<string | undefined> = [
    systemDefaultsPath,
    userPath,
    ...(isTrusted
      ? [workspacePath, localPath, getProjectMcpJsonPath(workspaceCwd)]
      : []),
    systemPath,
  ];
  for (const filePath of candidates) {
    if (!filePath) continue;
    const root = readSettingsObject(filePath);
    const servers = root['mcpServers'];
    if (isPlainRecord(servers) && Object.hasOwn(servers, serverName)) {
      return true;
    }
  }
  if (host.listDaemonMcpServers) {
    for (const options of [undefined, { cwds: [workspaceCwd] }]) {
      try {
        const list = await host.listDaemonMcpServers(options);
        if (list.servers.some((server) => server.configKey === serverName)) {
          return true;
        }
      } catch {
        // Best-effort daemon pool lookup for plugin/disk servers.
      }
    }
  }
  return false;
}

function resolveWorkspaceCwd(
  params: Record<string, unknown>,
  host: RuntimeMcpControlHost,
): string {
  const requested =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0
      ? params['cwd'].trim()
      : undefined;
  if (requested) return requested;

  const distinctRoots = new Map<string, string>();
  for (const sessionId of host.getActiveSessionIds()) {
    try {
      const config = host.getSessionConfig(sessionId);
      const dir = config ? getSessionAdmissionRoot(config) : undefined;
      if (typeof dir === 'string' && dir.length > 0) {
        const key = canonicalizeCwd(dir);
        if (!distinctRoots.has(key)) {
          distinctRoots.set(key, dir);
        }
      }
    } catch {
      continue;
    }
  }
  if (distinctRoots.size > 1) {
    throw RequestError.invalidParams(
      undefined,
      'Ambiguous workspace: specify cwd when active sessions span multiple workspaces',
    );
  }
  if (distinctRoots.size === 1) {
    return distinctRoots.values().next().value!;
  }
  return host.defaultCwd?.() ?? process.cwd();
}

function matchingWorkspaceSessionIds(
  workspaceCwd: string,
  host: RuntimeMcpControlHost,
  filterByCwd: boolean,
): string[] {
  const all = [...host.getActiveSessionIds()];
  if (!filterByCwd) return all;
  const target = canonicalizeCwd(workspaceCwd);
  return all.filter((sessionId) => {
    try {
      const config = host.getSessionConfig(sessionId);
      const candidates = [
        config ? getSessionAdmissionRoot(config) : undefined,
        config?.getTargetDir?.(),
        config?.getWorkingDir?.(),
      ];
      return candidates.some(
        (dir) =>
          typeof dir === 'string' &&
          dir.length > 0 &&
          canonicalizeCwd(dir) === target,
      );
    } catch {
      return false;
    }
  });
}

function classifyAddError(name: string, errorMessage: string): RequestError {
  const looksInvalid =
    /invalid|required|reserved|must be|managed by your organization/i.test(
      errorMessage,
    );
  return new RequestError(-32099, errorMessage, {
    errorKind: looksInvalid ? 'invalid_config' : 'mcp_server_spawn_failed',
    serverName: name,
    ...(looksInvalid ? { reason: errorMessage } : {}),
  });
}

function extractToolCount(
  mcpManager: SessionMcpManager | undefined,
  name: string,
): number {
  return mcpManager?.getClientByName?.(name)?.getDiscoveredTools().length ?? 0;
}

export type RuntimeMcpMethod =
  | typeof SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd
  | typeof SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove
  | typeof SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd
  | typeof SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove;

export interface RuntimeMcpController {
  handlers(): readonly [
    ProtocolHandlerEntry<typeof SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd>,
    ProtocolHandlerEntry<
      typeof SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove
    >,
    ProtocolHandlerEntry<
      typeof SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd
    >,
    ProtocolHandlerEntry<
      typeof SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove
    >,
  ];
  replayWorkspaceServersToSession(sessionId: string): Promise<void>;
  cleanupSession(sessionId: string): void;
}

export function createRuntimeMcpControl(
  host: RuntimeMcpControlHost,
): RuntimeMcpController {
  // Keyed by workspace scope ('*' when unscoped, or resolved workspace cwd),
  // then by server name, so workspaces never collide or erase each other.
  const workspaceServersByScope = new Map<
    string,
    Map<string, StoredRuntimeServer>
  >();
  const sessionServers = new Map<string, Map<string, StoredRuntimeServer>>();

  function getWorkspaceBucket(
    scopeKey: string,
    create: boolean,
  ): Map<string, StoredRuntimeServer> | undefined {
    let bucket = workspaceServersByScope.get(scopeKey);
    if (!bucket && create) {
      bucket = new Map();
      workspaceServersByScope.set(scopeKey, bucket);
    }
    return bucket;
  }

  function getSessionMap(sessionId: string): Map<string, StoredRuntimeServer> {
    const key = normalizeSessionId(sessionId);
    let map = sessionServers.get(key);
    if (!map) {
      map = new Map();
      sessionServers.set(key, map);
    }
    return map;
  }

  function isSameIfAbsentConfig(
    existing: StoredRuntimeServer,
    request: ParsedRuntimeAddRequest,
  ): boolean {
    if (!existing.ifAbsent) return false;
    return (
      existing.isSdk === request.isSdk &&
      existing.transport === request.transport &&
      JSON.stringify(existing.config) === JSON.stringify(request.config)
    );
  }

  function isDynamicAddFailure(raw: unknown): {
    failed: boolean;
    errorKind?: 'invalid_config' | 'mcp_server_spawn_failed';
    message?: string;
    response: Record<string, unknown>;
  } {
    if (isPlainRecord(raw) && raw['ok'] === false) {
      const message =
        typeof raw['error'] === 'string'
          ? raw['error']
          : 'Failed to add runtime MCP server';
      const looksInvalid =
        /invalid|required|reserved|must be|managed by your organization/i.test(
          message,
        );
      return {
        failed: true,
        errorKind: looksInvalid ? 'invalid_config' : 'mcp_server_spawn_failed',
        message,
        response: {},
      };
    }
    const response =
      isPlainRecord(raw) && isPlainRecord(raw['response'])
        ? raw['response']
        : {};
    if (response['status'] === 'blocked') {
      const message =
        typeof response['error'] === 'string' && response['error'].length > 0
          ? response['error']
          : 'MCP server blocked by policy';
      return {
        failed: true,
        errorKind: 'invalid_config',
        message,
        response,
      };
    }
    if (
      response['status'] === 'disconnected' &&
      typeof response['error'] === 'string' &&
      response['error'].length > 0
    ) {
      return {
        failed: true,
        errorKind: 'mcp_server_spawn_failed',
        message: response['error'],
        response,
      };
    }
    return { failed: false, response };
  }

  async function applyAddToSession(
    sessionId: string,
    request: ParsedRuntimeAddRequest,
    options?: { firstParty?: boolean },
  ): Promise<RuntimeMcpServerAddResult> {
    const sessionKey = normalizeSessionId(sessionId);
    const map = getSessionMap(sessionKey);
    const existing = map.get(request.name);
    const isFirstParty = options?.firstParty === true;

    if (existing?.firstParty && !isFirstParty) {
      const reason = `server '${request.name}' is bound as a first-party runtime server and cannot be replaced`;
      throw new RequestError(-32099, reason, {
        errorKind: 'invalid_config',
        serverName: request.name,
        reason,
      });
    }
    if (
      request.ifAbsent &&
      existing &&
      !isSameIfAbsentConfig(existing, request)
    ) {
      return {
        name: request.name,
        skipped: true,
        reason: 'runtime_name_conflict',
      };
    }

    const config = host.getSessionConfig(sessionKey);
    const mcpManager = config?.getSessionMcpManager?.();
    const diskShadowed = Object.hasOwn(
      config?.getDiskMcpServers?.() ?? {},
      request.name,
    );
    const boundSendSdk: SendMcpMessageCallback | undefined =
      host.sendSdkMcpMessage
        ? (serverName, message) =>
            host.sendSdkMcpMessage!(sessionKey, serverName, message)
        : undefined;

    if (request.isSdk) {
      if (!mcpManager || !boundSendSdk) {
        throw new RequestError(
          -32099,
          `SDK MCP transport unavailable for ${JSON.stringify(request.name)}`,
          { errorKind: 'mcp_server_spawn_failed', serverName: request.name },
        );
      }
      if (existing?.isSdk) {
        await mcpManager.unregisterSdkMcpClient(request.name);
      } else if (existing && !existing.isSdk) {
        await host
          .removeDynamicMcpServer(sessionKey, request.name)
          .catch(() => {});
      }

      let sdkResult: Awaited<
        ReturnType<SessionMcpManager['registerSdkMcpClients']>
      >;
      try {
        sdkResult = await mcpManager.registerSdkMcpClients(
          [request.name],
          boundSendSdk,
        );
      } catch (error) {
        await mcpManager.unregisterSdkMcpClient(request.name).catch(() => {});
        if (existing && !existing.isSdk) {
          const restored = await host
            .addDynamicMcpServer(
              sessionKey,
              request.name,
              existing.config as unknown as MCPServerConfig,
            )
            .catch(() => ({ ok: false }));
          if (isDynamicAddFailure(restored).failed) {
            map.delete(request.name);
            host.emitSessionMcpChanged(sessionKey);
          }
        } else if (existing) {
          map.delete(request.name);
          host.emitSessionMcpChanged(sessionKey);
        }
        throw error;
      }

      const connected = sdkResult.connectedServers.includes(request.name);
      const blocked = sdkResult.blockedServers.includes(request.name);
      const failed = sdkResult.failedServers.includes(request.name);
      if (!connected || blocked || failed) {
        await mcpManager.unregisterSdkMcpClient(request.name).catch(() => {});
        if (existing && !existing.isSdk) {
          const restored = await host
            .addDynamicMcpServer(
              sessionKey,
              request.name,
              existing.config as unknown as MCPServerConfig,
            )
            .catch(() => ({ ok: false }));
          if (isDynamicAddFailure(restored).failed) {
            map.delete(request.name);
            host.emitSessionMcpChanged(sessionKey);
          }
        } else if (existing) {
          map.delete(request.name);
          host.emitSessionMcpChanged(sessionKey);
        } else {
          map.delete(request.name);
        }
        const isPolicyOrManagedShadow = blocked || !failed;
        const message = blocked
          ? `SDK MCP server ${JSON.stringify(request.name)} is blocked by policy`
          : !failed
            ? `SDK MCP server ${JSON.stringify(request.name)} is shadowed by a managed MCP server`
            : `Failed to register SDK MCP server ${JSON.stringify(request.name)}`;
        throw new RequestError(-32099, message, {
          errorKind: isPolicyOrManagedShadow
            ? 'invalid_config'
            : 'mcp_server_spawn_failed',
          serverName: request.name,
          // Unlike admission refusals, this path has already torn down the
          // SDK transport. The parent must not restore its previous sender.
          ...(isPolicyOrManagedShadow
            ? { reason: message, priorIntact: false }
            : {}),
        });
      }

      map.set(request.name, {
        name: request.name,
        config: request.config,
        isSdk: true,
        transport: 'sdk',
        ownerClientId: request.originatorClientId,
        firstParty: isFirstParty,
        ifAbsent: request.ifAbsent,
      });
      host.emitSessionMcpChanged(sessionKey);
      return {
        name: request.name,
        transport: 'sdk',
        replaced: existing !== undefined,
        shadowedSettings: diskShadowed,
        toolCount: extractToolCount(mcpManager, request.name),
        originatorClientId: request.originatorClientId,
      };
    }

    if (existing?.isSdk && mcpManager) {
      await mcpManager.unregisterSdkMcpClient(request.name);
    }

    const rollbackNonSdkFailure = async (): Promise<void> => {
      if (existing?.isSdk && mcpManager && boundSendSdk) {
        await host
          .removeDynamicMcpServer(sessionKey, request.name)
          .catch(() => {});
        const restored = await mcpManager
          .registerSdkMcpClients([request.name], boundSendSdk)
          .catch(() => undefined);
        if (restored?.connectedServers.includes(request.name)) {
          map.set(request.name, existing);
          return;
        }
        await mcpManager.unregisterSdkMcpClient(request.name).catch(() => {});
        map.delete(request.name);
        host.emitSessionMcpChanged(sessionKey);
        return;
      }
      if (existing && !existing.isSdk) {
        const restored = await host
          .addDynamicMcpServer(
            sessionKey,
            request.name,
            existing.config as unknown as MCPServerConfig,
          )
          .catch(() => ({ ok: false }));
        if (!isDynamicAddFailure(restored).failed) {
          map.set(request.name, existing);
          return;
        }
        await host
          .removeDynamicMcpServer(sessionKey, request.name)
          .catch(() => {});
        map.delete(request.name);
        host.emitSessionMcpChanged(sessionKey);
        return;
      }
      await host
        .removeDynamicMcpServer(sessionKey, request.name)
        .catch(() => {});
      map.delete(request.name);
    };

    let raw: unknown;
    try {
      raw = await host.addDynamicMcpServer(
        sessionKey,
        request.name,
        request.config as unknown as MCPServerConfig,
      );
    } catch (error) {
      await rollbackNonSdkFailure();
      throw error;
    }

    const check = isDynamicAddFailure(raw);
    if (check.failed) {
      await rollbackNonSdkFailure();
      const message =
        check.message ?? `Failed to add runtime MCP server ${request.name}`;
      if (check.errorKind === 'invalid_config') {
        throw new RequestError(-32099, message, {
          errorKind: 'invalid_config',
          serverName: request.name,
          reason: message,
        });
      }
      throw classifyAddError(request.name, message);
    }

    const { response } = check;
    map.set(request.name, {
      name: request.name,
      config: request.config,
      isSdk: false,
      transport: request.transport,
      ownerClientId: request.originatorClientId,
      firstParty: isFirstParty,
      ifAbsent: request.ifAbsent,
    });
    host.emitSessionMcpChanged(sessionKey);
    return {
      name: request.name,
      transport: request.transport,
      replaced:
        typeof response['replaced'] === 'boolean'
          ? response['replaced']
          : existing !== undefined,
      shadowedSettings:
        typeof response['shadowedSettings'] === 'boolean'
          ? response['shadowedSettings']
          : diskShadowed,
      toolCount:
        typeof response['toolCount'] === 'number'
          ? response['toolCount']
          : extractToolCount(mcpManager, request.name),
      originatorClientId: request.originatorClientId,
    };
  }

  async function applyRemoveFromSession(
    sessionId: string,
    request: ParsedRuntimeRequest,
    options?: { firstParty?: boolean },
  ): Promise<RuntimeMcpServerRemoveResult> {
    const sessionKey = normalizeSessionId(sessionId);
    const map = sessionServers.get(sessionKey);
    const existing = map?.get(request.name);
    if (existing?.firstParty && options?.firstParty !== true) {
      return {
        name: request.name,
        skipped: true,
        reason: 'not_present',
      };
    }

    const config = host.getSessionConfig(sessionKey);
    const mcpManager = config?.getSessionMcpManager?.();
    const diskShadowed = Object.hasOwn(
      config?.getDiskMcpServers?.() ?? {},
      request.name,
    );

    if (existing?.isSdk) {
      await mcpManager?.unregisterSdkMcpClient(request.name);
      map?.delete(request.name);
      host.emitSessionMcpChanged(sessionKey);
      return {
        name: request.name,
        removed: true,
        wasShadowingSettings: diskShadowed,
        originatorClientId: request.originatorClientId,
      };
    }

    const raw = await host.removeDynamicMcpServer(sessionKey, request.name);
    if (isPlainRecord(raw) && raw['ok'] === false) {
      throw RequestError.internalError(
        undefined,
        typeof raw['error'] === 'string'
          ? raw['error']
          : `Failed to remove runtime MCP server ${request.name}`,
      );
    }
    const response =
      isPlainRecord(raw) && isPlainRecord(raw['response'])
        ? raw['response']
        : {};
    const removed = response['removed'] === true || existing !== undefined;
    map?.delete(request.name);
    if (!removed) {
      return {
        name: request.name,
        skipped: true,
        reason: 'not_present',
      };
    }
    host.emitSessionMcpChanged(sessionKey);
    return {
      name: request.name,
      removed: true,
      wasShadowingSettings:
        typeof response['wasShadowingSettings'] === 'boolean'
          ? response['wasShadowingSettings']
          : diskShadowed,
      originatorClientId: request.originatorClientId,
    };
  }

  async function handleSessionRuntimeAdd(
    rawParams: RuntimeMcpServerAddParams & SessionRuntimeMcpServerParams,
  ): Promise<RuntimeMcpServerAddResult> {
    const params = asWireRecord(rawParams);
    const rawSessionId = params['sessionId'];
    if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    const sessionId = normalizeSessionId(rawSessionId);
    if (!host.isLive(sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found: ${sessionId}`,
      );
    }
    const request = readRuntimeMcpAddRequest(params);
    const firstParty = host.isTrustedParent() && params['firstParty'] === true;
    return applyAddToSession(sessionId, request, { firstParty });
  }

  async function handleSessionRuntimeRemove(
    rawParams: RuntimeMcpServerRemoveParams & SessionRuntimeMcpServerParams,
  ): Promise<RuntimeMcpServerRemoveResult> {
    const params = asWireRecord(rawParams);
    const rawSessionId = params['sessionId'];
    if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    const sessionId = normalizeSessionId(rawSessionId);
    if (!host.isLive(sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        `Session not found: ${sessionId}`,
      );
    }
    const request = readRuntimeMcpRequest(params);
    const firstParty = host.isTrustedParent() && params['firstParty'] === true;
    return applyRemoveFromSession(sessionId, request, {
      firstParty,
    });
  }

  async function handleWorkspaceRuntimeAdd(
    rawParams: RuntimeMcpServerAddParams & {
      cwd?: string;
      firstParty?: boolean;
    },
  ): Promise<RuntimeMcpServerAddResult> {
    const params = asWireRecord(rawParams);
    const request = readRuntimeMcpAddRequest(params);
    const workspaceCwd = resolveWorkspaceCwd(params, host);
    const filterByCwd =
      typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0;
    const scopeKey = filterByCwd ? canonicalizeCwd(workspaceCwd) : '*';
    const bucket = getWorkspaceBucket(scopeKey, false);
    const existing = bucket?.get(request.name);
    const firstParty = host.isTrustedParent() && params['firstParty'] === true;

    if (existing?.firstParty && !firstParty) {
      const reason = `server '${request.name}' is bound as a first-party runtime server and cannot be replaced`;
      throw new RequestError(-32099, reason, {
        errorKind: 'invalid_config',
        serverName: request.name,
        reason,
      });
    }
    if (
      request.ifAbsent &&
      existing &&
      !isSameIfAbsentConfig(existing, request)
    ) {
      return {
        name: request.name,
        skipped: true,
        reason: 'runtime_name_conflict',
      };
    }

    const targetSessionIds = matchingWorkspaceSessionIds(
      workspaceCwd,
      host,
      filterByCwd,
    );

    let toolCount = 0;
    let shadowedSettings = await hasDiskSettingsServer(
      request.name,
      workspaceCwd,
      host,
    );
    let anySucceeded = false;
    let conflictSeen = false;
    let firstError: unknown;

    await Promise.all(
      targetSessionIds.map(async (sessionId) => {
        try {
          const sessionResult = await applyAddToSession(sessionId, request, {
            firstParty,
          });
          if ('skipped' in sessionResult) {
            if (sessionResult.reason === 'runtime_name_conflict') {
              conflictSeen = true;
            }
          } else {
            anySucceeded = true;
            toolCount = Math.max(toolCount, sessionResult.toolCount);
            if (sessionResult.shadowedSettings) shadowedSettings = true;
          }
        } catch (error) {
          firstError ??= error;
        }
      }),
    );

    if (targetSessionIds.length > 0 && !anySucceeded) {
      if (firstError) throw firstError;
      if (conflictSeen) {
        return {
          name: request.name,
          skipped: true,
          reason: 'runtime_name_conflict',
        };
      }
    }

    getWorkspaceBucket(scopeKey, true)!.set(request.name, {
      name: request.name,
      config: request.config,
      isSdk: request.isSdk,
      transport: request.transport,
      ownerClientId: request.originatorClientId,
      firstParty,
      ifAbsent: request.ifAbsent,
      ...(filterByCwd ? { workspaceCwd: scopeKey } : {}),
    });

    return {
      name: request.name,
      transport: request.transport,
      replaced: existing !== undefined,
      shadowedSettings,
      toolCount,
      originatorClientId: request.originatorClientId,
    };
  }

  async function handleWorkspaceRuntimeRemove(
    rawParams: RuntimeMcpServerRemoveParams & {
      cwd?: string;
      firstParty?: boolean;
    },
  ): Promise<RuntimeMcpServerRemoveResult> {
    const params = asWireRecord(rawParams);
    const request = readRuntimeMcpRequest(params);
    const workspaceCwd = resolveWorkspaceCwd(params, host);
    const filterByCwd =
      typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0;
    const scopeKey = filterByCwd ? canonicalizeCwd(workspaceCwd) : '*';
    const bucket = getWorkspaceBucket(scopeKey, false);
    const existing = bucket?.get(request.name);
    const firstParty = host.isTrustedParent() && params['firstParty'] === true;

    if (existing?.firstParty && !firstParty) {
      return {
        name: request.name,
        skipped: true,
        reason: 'not_present',
      };
    }

    const targetSessionIds = matchingWorkspaceSessionIds(
      workspaceCwd,
      host,
      filterByCwd,
    );

    let removedInAnySession = false;
    let wasShadowingSettings = await hasDiskSettingsServer(
      request.name,
      workspaceCwd,
      host,
    );
    const errors: unknown[] = [];

    await Promise.all(
      targetSessionIds.map(async (sessionId) => {
        try {
          const sessionResult = await applyRemoveFromSession(
            sessionId,
            request,
            { firstParty },
          );
          if (!('skipped' in sessionResult)) {
            removedInAnySession = true;
            if (sessionResult.wasShadowingSettings) {
              wasShadowingSettings = true;
            }
          }
        } catch (error) {
          errors.push(error);
        }
      }),
    );

    if (errors.length > 0) {
      if (errors.length === 1) throw errors[0];
      throw new AggregateError(
        errors,
        `Failed to remove runtime MCP server ${JSON.stringify(request.name)} from live sessions`,
      );
    }

    bucket?.delete(request.name);
    if (bucket && bucket.size === 0) {
      workspaceServersByScope.delete(scopeKey);
    }
    if (!existing && !removedInAnySession) {
      return {
        name: request.name,
        skipped: true,
        reason: 'not_present',
      };
    }

    return {
      name: request.name,
      removed: true,
      wasShadowingSettings,
      originatorClientId: request.originatorClientId,
    };
  }

  return {
    handlers() {
      return [
        [
          SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
          handleSessionRuntimeAdd,
        ],
        [
          SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
          handleSessionRuntimeRemove,
        ],
        [
          SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
          handleWorkspaceRuntimeAdd,
        ],
        [
          SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
          handleWorkspaceRuntimeRemove,
        ],
      ] as const;
    },

    async replayWorkspaceServersToSession(sessionId: string): Promise<void> {
      if (workspaceServersByScope.size === 0 || !host.isLive(sessionId)) return;
      const sessionConfig = host.getSessionConfig(sessionId);
      const sessionCwds = [
        sessionConfig ? getSessionAdmissionRoot(sessionConfig) : undefined,
        sessionConfig?.getTargetDir?.(),
        sessionConfig?.getWorkingDir?.(),
      ]
        .filter(
          (dir): dir is string => typeof dir === 'string' && dir.length > 0,
        )
        .map((dir) => canonicalizeCwd(dir));

      const scopes = ['*', ...new Set(sessionCwds)];
      for (const scopeKey of scopes) {
        const bucket = workspaceServersByScope.get(scopeKey);
        if (!bucket) continue;
        for (const entry of [...bucket.values()]) {
          if (!host.isLive(sessionId)) return;
          try {
            await applyAddToSession(
              sessionId,
              {
                name: entry.name,
                config: entry.config,
                isSdk: entry.isSdk,
                ifAbsent: entry.ifAbsent === true,
                transport: entry.transport,
                originatorClientId: entry.ownerClientId,
              },
              { firstParty: entry.firstParty },
            );
            // If removed concurrently while replay was in flight, clean up.
            if (
              workspaceServersByScope.get(scopeKey)?.get(entry.name) !==
                entry &&
              host.isLive(sessionId)
            ) {
              await applyRemoveFromSession(
                sessionId,
                {
                  name: entry.name,
                  originatorClientId: entry.ownerClientId,
                },
                { firstParty: entry.firstParty },
              ).catch(() => {});
            }
          } catch {
            // Best-effort replay on session open.
          }
        }
      }
    },

    cleanupSession(sessionId: string): void {
      sessionServers.delete(normalizeSessionId(sessionId));
    },
  };
}
