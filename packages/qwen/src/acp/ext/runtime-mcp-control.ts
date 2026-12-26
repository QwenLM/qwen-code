/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  Storage,
  type Config,
  type MCPServerConfig,
  type SendMcpMessageCallback,
  type SessionMcpManager,
} from '@qwen-code/core';
import stripJsonComments from 'strip-json-comments';
import { normalizeSessionId } from '../session-id.js';

export const CLIENT_MCP_OVER_WS_CONFIG_FLAG = '__clientMcpOverWs';

const MAX_RUNTIME_SERVER_NAME_LENGTH = 256;
const VALID_SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const RESERVED_SERVER_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

export type RuntimeMcpTransport = 'stdio' | 'sse' | 'http' | 'tcp' | 'sdk';

export type RuntimeMcpServerAddResult =
  | {
      name: string;
      transport: RuntimeMcpTransport;
      replaced: boolean;
      shadowedSettings: boolean;
      toolCount: number;
      originatorClientId: string;
    }
  | {
      name: string;
      skipped: true;
      reason: 'runtime_name_conflict';
    };

export type RuntimeMcpServerRemoveResult =
  | {
      name: string;
      removed: true;
      wasShadowingSettings: boolean;
      originatorClientId: string;
    }
  | {
      name: string;
      skipped: true;
      reason: 'not_present';
    };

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
  sendSdkMcpMessage?: SendMcpMessageCallback;
  emitSessionMcpChanged(sessionId: string): void;
  getUserSettingsPath?: () => string;
  getWorkspaceSettingsPath?: (workspaceCwd: string) => string;
}

interface StoredRuntimeServer {
  readonly name: string;
  readonly config: Record<string, unknown>;
  readonly isSdk: boolean;
  readonly transport: RuntimeMcpTransport;
  readonly ownerClientId: string;
  readonly workspaceCwd?: string;
}

interface ParsedRuntimeRequest {
  readonly name: string;
  readonly originatorClientId: string;
}

interface ParsedRuntimeAddRequest extends ParsedRuntimeRequest {
  readonly config: Record<string, unknown>;
  readonly isSdk: boolean;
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
  'ws',
  'websocket',
]);

function inferRuntimeTransport(
  config: Record<string, unknown>,
  isSdk: boolean,
): RuntimeMcpTransport | undefined {
  if (isSdk) return 'sdk';
  const rawType = config['type'];
  if (rawType === 'http') {
    return typeof config['url'] === 'string' && config['url'].length > 0
      ? 'http'
      : typeof config['httpUrl'] === 'string' && config['httpUrl'].length > 0
        ? 'http'
        : undefined;
  }
  if (rawType === 'sse') {
    return typeof config['url'] === 'string' && config['url'].length > 0
      ? 'sse'
      : undefined;
  }
  if (rawType === 'ws' || rawType === 'websocket') {
    return (typeof config['url'] === 'string' && config['url'].length > 0) ||
      (typeof config['tcp'] === 'string' && config['tcp'].length > 0)
      ? 'tcp'
      : undefined;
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
    return 'sse';
  }
  if (typeof config['tcp'] === 'string' && config['tcp'].length > 0) {
    return 'tcp';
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
    ...safeConfig
  } = rawConfig;

  const isSdk = clientMcpOverWs === true;
  if (
    !isSdk &&
    typeof rawType === 'string' &&
    ALLOWED_NON_SDK_TYPES.has(rawType)
  ) {
    safeConfig['type'] = rawType;
  }
  const transport = inferRuntimeTransport(safeConfig, isSdk);
  if (!transport) {
    throw new RequestError(
      -32099,
      `Invalid MCP server config for ${JSON.stringify(base.name)}: must specify command, url, httpUrl, tcp, or client-over-WS SDK transport`,
      {
        errorKind: 'invalid_config',
        serverName: base.name,
        reason: 'missing_transport',
      },
    );
  }
  if (isSdk) {
    safeConfig['type'] = 'sdk';
  }
  return {
    ...base,
    config: safeConfig,
    isSdk,
    transport,
  };
}

function readJsoncFile(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(
      stripJsonComments(readFileSync(filePath, 'utf8')),
    );
    return isPlainRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function hasDiskSettingsServer(
  serverName: string,
  workspaceCwd: string,
  host: RuntimeMcpControlHost,
): boolean {
  const userPath =
    host.getUserSettingsPath?.() ?? Storage.getGlobalSettingsPath();
  const workspacePath =
    host.getWorkspaceSettingsPath?.(workspaceCwd) ??
    new Storage(workspaceCwd).getWorkspaceSettingsPath();
  const candidates = [
    userPath,
    workspacePath,
    path.join(workspaceCwd, '.mcp.json'),
  ];
  for (const filePath of candidates) {
    const root = readJsoncFile(filePath);
    const servers = root['mcpServers'];
    if (isPlainRecord(servers) && Object.hasOwn(servers, serverName)) {
      return true;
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
  for (const sessionId of host.getActiveSessionIds()) {
    try {
      const config = host.getSessionConfig(sessionId);
      const dir = config?.getTargetDir?.() ?? config?.getWorkingDir?.();
      if (typeof dir === 'string' && dir.length > 0) return dir;
    } catch {
      continue;
    }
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
  const target = path.resolve(workspaceCwd);
  const matching = all.filter((sessionId) => {
    try {
      const config = host.getSessionConfig(sessionId);
      const candidates = [config?.getTargetDir?.(), config?.getWorkingDir?.()];
      return candidates.some(
        (dir) =>
          typeof dir === 'string' &&
          dir.length > 0 &&
          path.resolve(dir) === target,
      );
    } catch {
      return false;
    }
  });
  return matching;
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

export interface RuntimeMcpController {
  handlers(): Array<
    [
      string,
      (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
    ]
  >;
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

  async function applyAddToSession(
    sessionId: string,
    request: ParsedRuntimeAddRequest,
    options?: { firstParty?: boolean },
  ): Promise<RuntimeMcpServerAddResult> {
    const sessionKey = normalizeSessionId(sessionId);
    const map = getSessionMap(sessionKey);
    const existing = map.get(request.name);
    if (
      existing &&
      existing.ownerClientId !== request.originatorClientId &&
      options?.firstParty !== true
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

    if (request.isSdk) {
      if (!mcpManager || !host.sendSdkMcpMessage) {
        throw new RequestError(
          -32099,
          `SDK MCP transport unavailable for ${JSON.stringify(request.name)}`,
          { errorKind: 'mcp_server_spawn_failed', serverName: request.name },
        );
      }
      if (existing?.isSdk) {
        await mcpManager.unregisterSdkMcpClient(request.name);
      }
      const sdkResult = await mcpManager.registerSdkMcpClients(
        [request.name],
        host.sendSdkMcpMessage,
      );
      if (
        sdkResult.failedServers.includes(request.name) ||
        sdkResult.blockedServers.includes(request.name)
      ) {
        await mcpManager.unregisterSdkMcpClient(request.name).catch(() => {});
        throw new RequestError(
          -32099,
          `Failed to register SDK MCP server ${JSON.stringify(request.name)}`,
          { errorKind: 'mcp_server_spawn_failed', serverName: request.name },
        );
      }
      map.set(request.name, {
        name: request.name,
        config: request.config,
        isSdk: true,
        transport: 'sdk',
        ownerClientId: request.originatorClientId,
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
      map.delete(request.name);
    }
    const raw = await host.addDynamicMcpServer(
      sessionKey,
      request.name,
      request.config as unknown as MCPServerConfig,
    );
    if (isPlainRecord(raw) && raw['ok'] === false) {
      throw classifyAddError(
        request.name,
        typeof raw['error'] === 'string'
          ? raw['error']
          : `Failed to add runtime MCP server ${request.name}`,
      );
    }
    const response =
      isPlainRecord(raw) && isPlainRecord(raw['response'])
        ? raw['response']
        : {};
    if (
      response['status'] === 'disconnected' &&
      typeof response['error'] === 'string' &&
      response['error'].length > 0
    ) {
      await host
        .removeDynamicMcpServer(sessionKey, request.name)
        .catch(() => {});
      throw new RequestError(-32099, response['error'], {
        errorKind: 'mcp_server_spawn_failed',
        serverName: request.name,
      });
    }

    map.set(request.name, {
      name: request.name,
      config: request.config,
      isSdk: false,
      transport: request.transport,
      ownerClientId: request.originatorClientId,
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
  ): Promise<RuntimeMcpServerRemoveResult> {
    const sessionKey = normalizeSessionId(sessionId);
    const map = sessionServers.get(sessionKey);
    const existing = map?.get(request.name);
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
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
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
    const result = await applyAddToSession(sessionId, request, { firstParty });
    return result as unknown as Record<string, unknown>;
  }

  async function handleSessionRuntimeRemove(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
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
    const result = await applyRemoveFromSession(sessionId, request);
    return result as unknown as Record<string, unknown>;
  }

  async function handleWorkspaceRuntimeAdd(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const request = readRuntimeMcpAddRequest(params);
    const workspaceCwd = resolveWorkspaceCwd(params, host);
    const filterByCwd =
      typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0;
    const scopeKey = filterByCwd ? path.resolve(workspaceCwd) : '*';
    const bucket = getWorkspaceBucket(scopeKey, false);
    const existing = bucket?.get(request.name);
    if (
      existing &&
      existing.ownerClientId !== request.originatorClientId &&
      !(host.isTrustedParent() && params['firstParty'] === true)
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
    let shadowedSettings = hasDiskSettingsServer(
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
            firstParty: host.isTrustedParent() && params['firstParty'] === true,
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
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const request = readRuntimeMcpRequest(params);
    const workspaceCwd = resolveWorkspaceCwd(params, host);
    const filterByCwd =
      typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0;
    const scopeKey = filterByCwd ? path.resolve(workspaceCwd) : '*';
    const bucket = getWorkspaceBucket(scopeKey, false);
    const existing = bucket?.get(request.name);
    const targetSessionIds = matchingWorkspaceSessionIds(
      workspaceCwd,
      host,
      filterByCwd,
    );

    let removedInAnySession = false;
    let wasShadowingSettings = hasDiskSettingsServer(
      request.name,
      workspaceCwd,
      host,
    );

    await Promise.all(
      targetSessionIds.map(async (sessionId) => {
        try {
          const sessionResult = await applyRemoveFromSession(
            sessionId,
            request,
          );
          if (!('skipped' in sessionResult)) {
            removedInAnySession = true;
            if (sessionResult.wasShadowingSettings) {
              wasShadowingSettings = true;
            }
          }
        } catch {
          // Best-effort fan-out: per-session removal errors do not abort deregistration.
        }
      }),
    );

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
      ];
    },

    async replayWorkspaceServersToSession(sessionId: string): Promise<void> {
      if (workspaceServersByScope.size === 0 || !host.isLive(sessionId)) return;
      const sessionConfig = host.getSessionConfig(sessionId);
      const sessionCwds = [
        sessionConfig?.getTargetDir?.(),
        sessionConfig?.getWorkingDir?.(),
      ]
        .filter(
          (dir): dir is string => typeof dir === 'string' && dir.length > 0,
        )
        .map((dir) => path.resolve(dir));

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
                transport: entry.transport,
                originatorClientId: entry.ownerClientId,
              },
              { firstParty: true },
            );
            // If removed concurrently while replay was in flight, clean up.
            if (
              workspaceServersByScope.get(scopeKey)?.get(entry.name) !==
                entry &&
              host.isLive(sessionId)
            ) {
              await applyRemoveFromSession(sessionId, {
                name: entry.name,
                originatorClientId: entry.ownerClientId,
              }).catch(() => {});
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
