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
  MCPOAuthTokenStorage,
  MCPServerStatus,
  Storage,
  type Config,
  type SessionMcpManager,
} from '@qwen-code/core';
import {
  deleteCommentJsonProperty,
  getCommentJsonProperty,
  mutateSettingsFile,
  setCommentJsonProperty,
  toPlainJsonValue,
} from '@qwen-code/resource';
import stripJsonComments from 'strip-json-comments';
import type {
  DaemonMcpListLike,
  DaemonMcpServerSummaryLike,
  ServeMcpDiscoveryState,
} from './workspace-mcp-status.js';

export type WorkspaceMcpManageAction =
  | 'approve'
  | 'enable'
  | 'disable'
  | 'authenticate'
  | 'clear-auth';

export interface WorkspaceMcpDiscoveryOverride {
  readonly initialized: boolean;
  readonly discoveryState: ServeMcpDiscoveryState;
  readonly error?: string;
}

export interface WorkspaceMcpDiscoveryTracker {
  get(workspaceCwd: string): WorkspaceMcpDiscoveryOverride | undefined;
  isInitializedOrInFlight(workspaceCwd: string): boolean;
  enqueue(
    workspaceCwd: string,
    work: () => Promise<void>,
  ): { accepted: boolean };
  whenIdle(workspaceCwd?: string): Promise<void>;
}

export interface WorkspaceMcpControlHost {
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): Config | undefined;
  defaultCwd?: () => string;
  reconnectMcp(sessionId: string, serverName: string): Promise<unknown>;
  toggleMcp(
    sessionId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<unknown>;
  reloadMcp(
    sessionId: string,
    options?: { readonly serverNames?: readonly string[] },
  ): Promise<unknown>;
  reloadMcpForAllSessions?: (options?: {
    readonly serverNames?: readonly string[];
  }) => Promise<unknown>;
  authenticateMcp?: (
    sessionId: string,
    payload: { readonly serverName: string; readonly redirectUri?: string },
  ) => Promise<unknown>;
  clearMcpAuth?: (
    sessionId: string,
    payload: { readonly serverName: string },
  ) => Promise<unknown>;
  loadProjectMcp?: (cwds: readonly string[]) => Promise<unknown>;
  listDaemonMcpServers?: (options?: {
    readonly cwds?: readonly string[];
  }) => Promise<DaemonMcpListLike>;
  reloadDaemonMcpServers?: (options?: {
    readonly serverIds?: readonly string[];
  }) => Promise<unknown>;
  reconnectDaemonMcpServer?: (
    serverId: string,
  ) => Promise<DaemonMcpServerSummaryLike>;
  authDaemonMcpServer?: (request: {
    readonly action: 'clear';
    readonly serverId: string;
  }) => Promise<unknown>;
  emitSessionMcpChanged(sessionId: string): void;
  discovery: WorkspaceMcpDiscoveryTracker;
  /** Injectable settings path overrides for unit tests. */
  getUserSettingsPath?: () => string;
  getWorkspaceSettingsPath?: (workspaceCwd: string) => string;
}

interface WorkspaceDiscoveryEntry {
  initialized: boolean;
  inFlightCount: number;
  error?: string;
  tail: Promise<void>;
}

function normalizeCwdKey(cwd: string): string {
  return path.resolve(cwd);
}

export function createWorkspaceMcpDiscoveryTracker(): WorkspaceMcpDiscoveryTracker {
  const entries = new Map<string, WorkspaceDiscoveryEntry>();

  function getOrCreate(workspaceCwd: string): WorkspaceDiscoveryEntry {
    const key = normalizeCwdKey(workspaceCwd);
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        initialized: false,
        inFlightCount: 0,
        tail: Promise.resolve(),
      };
      entries.set(key, entry);
    }
    return entry;
  }

  return {
    get(workspaceCwd: string): WorkspaceMcpDiscoveryOverride | undefined {
      const entry = entries.get(normalizeCwdKey(workspaceCwd));
      if (!entry) return undefined;
      if (entry.inFlightCount > 0) {
        return {
          initialized: entry.initialized,
          discoveryState: 'in_progress',
        };
      }
      if (!entry.initialized && !entry.error) return undefined;
      return {
        initialized: true,
        discoveryState: 'completed',
        ...(entry.error ? { error: entry.error } : {}),
      };
    },

    isInitializedOrInFlight(workspaceCwd: string): boolean {
      const entry = entries.get(normalizeCwdKey(workspaceCwd));
      return (
        entry !== undefined && (entry.initialized || entry.inFlightCount > 0)
      );
    },

    enqueue(
      workspaceCwd: string,
      work: () => Promise<void>,
    ): { accepted: boolean } {
      const entry = getOrCreate(workspaceCwd);
      entry.inFlightCount += 1;
      const run = entry.tail
        .catch(() => {})
        .then(async () => {
          entry.error = undefined;
          try {
            await work();
            entry.initialized = true;
          } catch (error) {
            entry.error =
              error instanceof Error ? error.message : String(error);
          } finally {
            entry.inFlightCount = Math.max(0, entry.inFlightCount - 1);
          }
        });
      entry.tail = run;
      return { accepted: true };
    },

    async whenIdle(workspaceCwd?: string): Promise<void> {
      if (workspaceCwd !== undefined) {
        await entries.get(normalizeCwdKey(workspaceCwd))?.tail;
        return;
      }
      await Promise.all([...entries.values()].map((entry) => entry.tail));
    },
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsoncFile(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(stripJsonComments(raw));
    return isPlainRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
}

export function matchesMcpServerPattern(
  serverName: string,
  pattern: string,
): boolean {
  if (pattern === serverName) return true;
  if (!pattern.includes('*')) return false;
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < serverName.length) {
    if (pi < pattern.length && pattern[pi] === serverName[si]) {
      si += 1;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') {
    pi += 1;
  }
  return pi === pattern.length;
}

export function matchesAnyMcpServerPattern(
  serverName: string,
  patterns: readonly string[],
): boolean {
  return patterns.some((pattern) =>
    matchesMcpServerPattern(serverName, pattern),
  );
}

function defaultUserSettingsPath(): string {
  return Storage.getGlobalSettingsPath();
}

function defaultWorkspaceSettingsPath(workspaceCwd: string): string {
  return new Storage(workspaceCwd).getWorkspaceSettingsPath();
}

export function readExcludedMcpServersFromFile(filePath: string): string[] {
  const root = readJsoncFile(filePath);
  const mcp = isPlainRecord(root['mcp']) ? root['mcp'] : undefined;
  return readStringArray(mcp?.['excluded']);
}

export function readMergedExcludedMcpServers(
  workspaceCwd: string,
  paths?: {
    userSettingsPath?: string;
    workspaceSettingsPath?: string;
  },
): string[] {
  const userPath = paths?.userSettingsPath ?? defaultUserSettingsPath();
  const workspacePath =
    paths?.workspaceSettingsPath ?? defaultWorkspaceSettingsPath(workspaceCwd);
  const combined = new Set<string>([
    ...readExcludedMcpServersFromFile(userPath),
    ...readExcludedMcpServersFromFile(workspacePath),
  ]);
  return [...combined];
}

function readDiskMcpServerNames(
  workspaceCwd: string,
  paths?: {
    userSettingsPath?: string;
    workspaceSettingsPath?: string;
  },
): {
  user: ReadonlySet<string>;
  workspace: ReadonlySet<string>;
  projectMcpJson: ReadonlySet<string>;
} {
  const userPath = paths?.userSettingsPath ?? defaultUserSettingsPath();
  const workspacePath =
    paths?.workspaceSettingsPath ?? defaultWorkspaceSettingsPath(workspaceCwd);
  const userRoot = readJsoncFile(userPath);
  const workspaceRoot = readJsoncFile(workspacePath);
  const mcpJsonRoot = readJsoncFile(path.join(workspaceCwd, '.mcp.json'));
  const namesOf = (root: Record<string, unknown>): Set<string> => {
    const servers = root['mcpServers'];
    return isPlainRecord(servers) ? new Set(Object.keys(servers)) : new Set();
  };
  return {
    user: namesOf(userRoot),
    workspace: namesOf(workspaceRoot),
    projectMcpJson: namesOf(mcpJsonRoot),
  };
}

/**
 * Harness Config stores `blockedMcpServers` as a startup snapshot without a
 * public setter, but `getBlockedMcpServers()` returns the live backing array
 * read by `SessionMcpManager.evaluateGate()`. Syncing it in place lets 0.28
 * `mcp.excluded` edits take effect on live sessions without modifying harness.
 */
export function syncSessionBlockedMcpServers(
  config: Config,
  excluded: readonly string[],
): boolean {
  const current = config.getBlockedMcpServers?.();
  if (!Array.isArray(current)) return false;
  const same =
    current.length === excluded.length &&
    current.every((item, index) => item === excluded[index]);
  if (same) return false;
  current.splice(0, current.length, ...excluded);
  return true;
}

interface LiveSessionTarget {
  readonly sessionId: string;
  readonly config: Config;
  readonly mcpManager: SessionMcpManager | undefined;
}

function resolveTargetWorkspaceCwd(
  params: Record<string, unknown>,
  host: WorkspaceMcpControlHost,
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

function getWorkspaceLiveSessions(
  workspaceCwd: string,
  host: WorkspaceMcpControlHost,
  filterByCwd: boolean,
): LiveSessionTarget[] {
  const normalizedTarget = normalizeCwdKey(workspaceCwd);
  const all: LiveSessionTarget[] = [];
  const matching: LiveSessionTarget[] = [];

  for (const sessionId of host.getActiveSessionIds()) {
    let config: Config | undefined;
    try {
      config = host.getSessionConfig(sessionId);
    } catch {
      continue;
    }
    if (!config) continue;
    const entry: LiveSessionTarget = {
      sessionId,
      config,
      mcpManager: config.getSessionMcpManager?.(),
    };
    all.push(entry);
    const candidates = [config.getTargetDir?.(), config.getWorkingDir?.()];
    if (
      candidates.some(
        (dir) =>
          typeof dir === 'string' &&
          dir.length > 0 &&
          normalizeCwdKey(dir) === normalizedTarget,
      )
    ) {
      matching.push(entry);
    }
  }

  if (!filterByCwd) return all;
  return matching;
}

async function listCombinedDaemonMcpServers(
  workspaceCwd: string,
  host: WorkspaceMcpControlHost,
): Promise<DaemonMcpServerSummaryLike[]> {
  if (!host.listDaemonMcpServers) return [];
  const byName = new Map<string, DaemonMcpServerSummaryLike>();
  try {
    const userList = await host.listDaemonMcpServers();
    for (const server of userList.servers) {
      byName.set(server.configKey, server);
    }
  } catch {
    // Ignore daemon user-list failure if project list or sessions can satisfy.
  }
  try {
    const projectList = await host.listDaemonMcpServers({
      cwds: [workspaceCwd],
    });
    for (const server of projectList.servers) {
      byName.set(server.configKey, server);
    }
  } catch {
    // Project pool may not be loaded for this cwd yet.
  }
  return [...byName.values()];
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

function serverNotFoundError(serverName: string): RequestError {
  return new RequestError(
    -32004,
    `MCP server not configured: ${JSON.stringify(serverName)}`,
    { errorKind: 'mcp_server_not_found', serverName },
  );
}

function unwrapMcpControlFailure(result: unknown): string | undefined {
  if (!isPlainRecord(result)) return undefined;
  if (result['ok'] === false && typeof result['error'] === 'string') {
    return result['error'];
  }
  return undefined;
}

function isServerDisabledInSession(
  session: LiveSessionTarget,
  serverName: string,
  excluded: readonly string[],
): boolean {
  if (matchesAnyMcpServerPattern(serverName, excluded)) return true;
  const mcpManager = session.mcpManager;
  if (!mcpManager) return false;
  const cfg = mcpManager.getMcpServers()[serverName];
  if (cfg?.disabled === true) return true;
  if (!mcpManager.isServerEnabled(serverName)) return true;
  const deny = mcpManager.getMcpServerDenyMessage?.(serverName);
  return typeof deny === 'string' && deny.includes('mcp.excluded');
}

export function handleWorkspaceMcpInitialize(
  params: Record<string, unknown>,
  host: WorkspaceMcpControlHost,
): { accepted: boolean } {
  const workspaceCwd = resolveTargetWorkspaceCwd(params, host);
  if (host.discovery.isInitializedOrInFlight(workspaceCwd)) {
    return { accepted: false };
  }
  const filterByCwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0;
  return host.discovery.enqueue(workspaceCwd, async () => {
    const paths = {
      userSettingsPath: host.getUserSettingsPath?.(),
      workspaceSettingsPath: host.getWorkspaceSettingsPath?.(workspaceCwd),
    };
    const excluded = readMergedExcludedMcpServers(workspaceCwd, paths);
    const sessions = getWorkspaceLiveSessions(workspaceCwd, host, filterByCwd);
    for (const session of sessions) {
      syncSessionBlockedMcpServers(session.config, excluded);
    }
    if (host.loadProjectMcp) {
      await host.loadProjectMcp([workspaceCwd]);
    }
    for (const session of getWorkspaceLiveSessions(
      workspaceCwd,
      host,
      filterByCwd,
    )) {
      host.emitSessionMcpChanged(session.sessionId);
    }
  });
}

export function handleWorkspaceMcpReload(
  params: Record<string, unknown>,
  host: WorkspaceMcpControlHost,
): { accepted: boolean } {
  const forceReconnectAll = params['forceReconnectAll'];
  const forceReconnectWhich = params['forceReconnectWhich'];
  if (
    forceReconnectAll !== undefined &&
    typeof forceReconnectAll !== 'boolean'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'forceReconnectAll must be a boolean',
    );
  }
  if (
    forceReconnectWhich !== undefined &&
    (!Array.isArray(forceReconnectWhich) ||
      forceReconnectWhich.some(
        (serverName) =>
          typeof serverName !== 'string' || serverName.length === 0,
      ))
  ) {
    throw RequestError.invalidParams(
      undefined,
      'forceReconnectWhich must be an array of server names',
    );
  }
  if (forceReconnectAll === true && forceReconnectWhich !== undefined) {
    throw RequestError.invalidParams(
      undefined,
      'forceReconnectAll and forceReconnectWhich cannot be used together',
    );
  }

  const workspaceCwd = resolveTargetWorkspaceCwd(params, host);
  const filterByCwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0;
  const requestedReconnects =
    forceReconnectWhich !== undefined
      ? [...new Set(forceReconnectWhich as string[])]
      : undefined;

  return host.discovery.enqueue(workspaceCwd, async () => {
    const paths = {
      userSettingsPath: host.getUserSettingsPath?.(),
      workspaceSettingsPath: host.getWorkspaceSettingsPath?.(workspaceCwd),
    };
    const excluded = readMergedExcludedMcpServers(workspaceCwd, paths);
    const sessions = getWorkspaceLiveSessions(workspaceCwd, host, filterByCwd);
    const errors: unknown[] = [];

    for (const session of sessions) {
      syncSessionBlockedMcpServers(session.config, excluded);
      const configured = session.mcpManager?.getMcpServers() ?? {};
      for (const [serverName, cfg] of Object.entries(configured)) {
        if (
          cfg.disabled !== true &&
          !matchesAnyMcpServerPattern(serverName, excluded) &&
          session.mcpManager?.isServerEnabled(serverName) === false
        ) {
          try {
            await host.toggleMcp(session.sessionId, serverName, true);
          } catch (error) {
            errors.push(error);
          }
        }
      }
    }

    if (sessions.length > 0) {
      if (!filterByCwd && host.reloadMcpForAllSessions) {
        try {
          const outcomes = await host.reloadMcpForAllSessions();
          if (Array.isArray(outcomes)) {
            for (const outcome of outcomes) {
              if (
                isPlainRecord(outcome) &&
                outcome['ok'] === false &&
                typeof outcome['error'] === 'string'
              ) {
                errors.push(new Error(outcome['error']));
              }
            }
          }
        } catch (error) {
          errors.push(error);
        }
      } else {
        await Promise.all(
          sessions.map(async (session) => {
            try {
              const result = await host.reloadMcp(session.sessionId);
              const failure = unwrapMcpControlFailure(result);
              if (failure) errors.push(new Error(failure));
            } catch (error) {
              errors.push(error);
            }
          }),
        );
      }
    }

    if (host.loadProjectMcp) {
      try {
        await host.loadProjectMcp([workspaceCwd]);
      } catch (error) {
        errors.push(error);
      }
    }
    if (host.reloadDaemonMcpServers) {
      try {
        await host.reloadDaemonMcpServers();
      } catch (error) {
        errors.push(error);
      }
    }

    if (forceReconnectAll === true || requestedReconnects !== undefined) {
      const targetNames = new Set<string>();
      for (const session of sessions) {
        const configured = session.mcpManager?.getMcpServers() ?? {};
        for (const name of Object.keys(configured)) {
          if (
            requestedReconnects === undefined ||
            requestedReconnects.includes(name)
          ) {
            if (!isServerDisabledInSession(session, name, excluded)) {
              targetNames.add(name);
            }
          }
        }
      }

      if (sessions.length > 0) {
        for (const serverName of targetNames) {
          for (const session of sessions) {
            const configured = session.mcpManager?.getMcpServers() ?? {};
            if (!Object.hasOwn(configured, serverName)) continue;
            if (isServerDisabledInSession(session, serverName, excluded)) {
              continue;
            }
            try {
              const result = await host.reconnectMcp(
                session.sessionId,
                serverName,
              );
              const failure = unwrapMcpControlFailure(result);
              if (failure) errors.push(new Error(failure));
            } catch (error) {
              errors.push(error);
            }
          }
        }
      } else if (host.reconnectDaemonMcpServer) {
        const daemonServers = await listCombinedDaemonMcpServers(
          workspaceCwd,
          host,
        );
        for (const server of daemonServers) {
          if (
            requestedReconnects !== undefined &&
            !requestedReconnects.includes(server.configKey)
          ) {
            continue;
          }
          if (
            !server.enabled ||
            matchesAnyMcpServerPattern(server.configKey, excluded)
          ) {
            continue;
          }
          try {
            await host.reconnectDaemonMcpServer(server.serverId);
          } catch (error) {
            errors.push(error);
          }
        }
      }
    }

    for (const session of sessions) {
      host.emitSessionMcpChanged(session.sessionId);
    }

    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        'Failed to synchronize MCP settings with live sessions',
      );
    }
  });
}

export async function handleWorkspaceMcpRestart(
  params: Record<string, unknown>,
  host: WorkspaceMcpControlHost,
): Promise<Record<string, unknown>> {
  const serverName = requireServerName(params);
  let entryIndex: number | undefined;
  const rawEntryIndex = params['entryIndex'];
  if (rawEntryIndex !== undefined && rawEntryIndex !== '*') {
    if (
      typeof rawEntryIndex !== 'number' ||
      !Number.isInteger(rawEntryIndex) ||
      rawEntryIndex < 0
    ) {
      throw RequestError.invalidParams(
        undefined,
        'entryIndex must be a non-negative integer or "*"',
      );
    }
    entryIndex = rawEntryIndex;
  }
  if (entryIndex !== undefined && entryIndex !== 0) {
    throw RequestError.invalidParams(
      undefined,
      `entryIndex=${entryIndex} requested but pool not active for ${JSON.stringify(serverName)} — single-entry path only supports entryIndex=0 or undefined`,
    );
  }

  const workspaceCwd = resolveTargetWorkspaceCwd(params, host);
  const paths = {
    userSettingsPath: host.getUserSettingsPath?.(),
    workspaceSettingsPath: host.getWorkspaceSettingsPath?.(workspaceCwd),
  };
  const excluded = readMergedExcludedMcpServers(workspaceCwd, paths);
  const filterByCwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0;
  const sessions = getWorkspaceLiveSessions(workspaceCwd, host, filterByCwd);

  for (const session of sessions) {
    syncSessionBlockedMcpServers(session.config, excluded);
  }

  const sessionsWithServer = sessions.filter((session) =>
    Object.hasOwn(session.mcpManager?.getMcpServers() ?? {}, serverName),
  );

  if (sessionsWithServer.length > 0) {
    const primary = sessionsWithServer[0]!;
    if (isServerDisabledInSession(primary, serverName, excluded)) {
      return {
        serverName,
        restarted: false,
        skipped: true,
        reason: 'disabled',
      };
    }
    const currentStatus = primary.mcpManager?.getServerStatus(serverName);
    if (currentStatus === MCPServerStatus.AUTH_REQUIRED) {
      return {
        serverName,
        restarted: false,
        skipped: true,
        reason: 'authentication_required',
      };
    }
    if (currentStatus === MCPServerStatus.CONNECTING) {
      return {
        serverName,
        restarted: false,
        skipped: true,
        reason: 'in_flight',
      };
    }

    const start = Date.now();
    for (const session of sessionsWithServer) {
      const result = await host.reconnectMcp(session.sessionId, serverName);
      const failure = unwrapMcpControlFailure(result);
      if (failure) {
        throw new RequestError(-32099, failure, {
          errorKind: 'mcp_restart_failed',
          serverName,
          mcpStatus:
            session.mcpManager?.getServerStatus(serverName) ?? 'disconnected',
        });
      }
      host.emitSessionMcpChanged(session.sessionId);
    }

    const failedSession = sessionsWithServer.find(
      (session) =>
        session.mcpManager?.getServerStatus(serverName) !==
        MCPServerStatus.CONNECTED,
    );
    if (failedSession) {
      const postStatus =
        failedSession.mcpManager?.getServerStatus(serverName) ?? 'disconnected';
      throw new RequestError(
        -32099,
        `MCP server ${JSON.stringify(serverName)} did not reach a connected state after restart (status: ${postStatus}).`,
        {
          errorKind: 'mcp_restart_failed',
          serverName,
          mcpStatus: postStatus,
        },
      );
    }

    return {
      serverName,
      restarted: true,
      durationMs: Date.now() - start,
    };
  }

  // Sessionless fallback via daemon MCP pool.
  if (host.loadProjectMcp) {
    try {
      await host.loadProjectMcp([workspaceCwd]);
    } catch {
      // Best-effort project pool warm-up.
    }
  }
  const daemonServers = await listCombinedDaemonMcpServers(workspaceCwd, host);
  const daemonEntry = daemonServers.find((s) => s.configKey === serverName);
  if (!daemonEntry) {
    throw serverNotFoundError(serverName);
  }
  if (
    !daemonEntry.enabled ||
    matchesAnyMcpServerPattern(serverName, excluded)
  ) {
    return {
      serverName,
      restarted: false,
      skipped: true,
      reason: 'disabled',
    };
  }
  if (daemonEntry.status === MCPServerStatus.AUTH_REQUIRED) {
    return {
      serverName,
      restarted: false,
      skipped: true,
      reason: 'authentication_required',
    };
  }
  if (daemonEntry.status === MCPServerStatus.CONNECTING) {
    return {
      serverName,
      restarted: false,
      skipped: true,
      reason: 'in_flight',
    };
  }
  if (!host.reconnectDaemonMcpServer) {
    throw new RequestError(
      -32099,
      `MCP reconnect unavailable for ${JSON.stringify(serverName)}`,
      { errorKind: 'mcp_restart_failed', serverName, mcpStatus: 'unknown' },
    );
  }

  const start = Date.now();
  let updated: DaemonMcpServerSummaryLike;
  try {
    updated = await host.reconnectDaemonMcpServer(daemonEntry.serverId);
  } catch (error) {
    throw new RequestError(
      -32099,
      error instanceof Error ? error.message : String(error),
      {
        errorKind: 'mcp_restart_failed',
        serverName,
        mcpStatus: 'disconnected',
      },
    );
  }
  if (updated.status !== MCPServerStatus.CONNECTED) {
    throw new RequestError(
      -32099,
      `MCP server ${JSON.stringify(serverName)} did not reach a connected state after restart (status: ${updated.status}).`,
      {
        errorKind: 'mcp_restart_failed',
        serverName,
        mcpStatus: updated.status,
      },
    );
  }
  return {
    serverName,
    restarted: true,
    durationMs: Date.now() - start,
  };
}

function mutateExcludedList(
  filePath: string,
  updater: (current: string[]) => string[] | undefined,
  clearInlineDisabledFor?: string,
): boolean {
  let changed = false;
  mutateSettingsFile(filePath, (latest) => {
    let fileChanged = false;
    const rawExcluded = toPlainJsonValue(
      getCommentJsonProperty(latest, ['mcp', 'excluded']),
    );
    const current = readStringArray(rawExcluded);
    const next = updater(current);
    if (next !== undefined) {
      setCommentJsonProperty(latest, ['mcp', 'excluded'], next);
      fileChanged = true;
    }
    if (clearInlineDisabledFor !== undefined) {
      const disabledVal = getCommentJsonProperty(latest, [
        'mcpServers',
        clearInlineDisabledFor,
        'disabled',
      ]);
      if (disabledVal === true) {
        deleteCommentJsonProperty(latest, [
          'mcpServers',
          clearInlineDisabledFor,
          'disabled',
        ]);
        fileChanged = true;
      }
    }
    changed = fileChanged;
    return fileChanged;
  });
  return changed;
}

export async function handleWorkspaceMcpManage(
  params: Record<string, unknown>,
  host: WorkspaceMcpControlHost,
): Promise<Record<string, unknown>> {
  const serverName = requireServerName(params);
  const action = params['action'];
  if (
    action !== 'approve' &&
    action !== 'enable' &&
    action !== 'disable' &&
    action !== 'authenticate' &&
    action !== 'clear-auth'
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid or missing MCP manage action',
    );
  }

  if (action === 'approve') {
    // Harness treats pending project MCP servers as allowed under ACP and has
    // no fingerprint approval store (see thread-manager-w2-plan.md §8 #1).
    throw RequestError.methodNotFound(
      'qwen/control/workspace/mcp/manage:approve',
    );
  }

  const workspaceCwd = resolveTargetWorkspaceCwd(params, host);
  const userSettingsPath =
    host.getUserSettingsPath?.() ?? defaultUserSettingsPath();
  const workspaceSettingsPath =
    host.getWorkspaceSettingsPath?.(workspaceCwd) ??
    defaultWorkspaceSettingsPath(workspaceCwd);
  const filterByCwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0;
  const sessions = getWorkspaceLiveSessions(workspaceCwd, host, filterByCwd);
  const sessionsWithServer = sessions.filter((session) =>
    Object.hasOwn(session.mcpManager?.getMcpServers() ?? {}, serverName),
  );
  const daemonServers = await listCombinedDaemonMcpServers(workspaceCwd, host);
  const daemonEntry = daemonServers.find((s) => s.configKey === serverName);
  const diskNames = readDiskMcpServerNames(workspaceCwd, {
    userSettingsPath,
    workspaceSettingsPath,
  });

  const sessionConfigEntry =
    sessionsWithServer[0]?.mcpManager?.getMcpServers()[serverName];
  const existsAnywhere =
    sessionConfigEntry !== undefined ||
    daemonEntry !== undefined ||
    diskNames.user.has(serverName) ||
    diskNames.workspace.has(serverName) ||
    diskNames.projectMcpJson.has(serverName);

  if (!existsAnywhere) {
    throw serverNotFoundError(serverName);
  }

  if (action === 'enable') {
    let settingsChanged = false;
    for (const filePath of [userSettingsPath, workspaceSettingsPath]) {
      if (!existsSync(filePath)) continue;
      const updated = mutateExcludedList(
        filePath,
        (current) => {
          const filtered = current.filter((pattern) => pattern !== serverName);
          return filtered.length !== current.length ? filtered : undefined;
        },
        serverName,
      );
      if (updated) settingsChanged = true;
    }

    const excluded = readMergedExcludedMcpServers(workspaceCwd, {
      userSettingsPath,
      workspaceSettingsPath,
    });
    let runtimeChanged = false;
    for (const session of sessions) {
      const blockedChanged = syncSessionBlockedMcpServers(
        session.config,
        excluded,
      );
      const wasDisabled = isServerDisabledInSession(session, serverName, []);
      if (blockedChanged || wasDisabled) {
        runtimeChanged = true;
      }
      const hasInSession = Object.hasOwn(
        session.mcpManager?.getMcpServers() ?? {},
        serverName,
      );
      if (hasInSession) {
        const toggleFailure = unwrapMcpControlFailure(
          await host.toggleMcp(session.sessionId, serverName, true),
        );
        if (toggleFailure) {
          throw RequestError.internalError(undefined, toggleFailure);
        }
      }
      if (hasInSession || settingsChanged) {
        const reloadFailure = unwrapMcpControlFailure(
          await host.reloadMcp(session.sessionId, {
            serverNames: [serverName],
          }),
        );
        if (reloadFailure) {
          throw RequestError.internalError(undefined, reloadFailure);
        }
        host.emitSessionMcpChanged(session.sessionId);
      }
    }

    if (host.reloadDaemonMcpServers) {
      await host.reloadDaemonMcpServers().catch(() => {});
    }

    return {
      serverName,
      action,
      ok: true,
      changed: settingsChanged || runtimeChanged,
    };
  }

  if (action === 'disable') {
    const isExtension =
      sessionConfigEntry?.plugin !== undefined ||
      daemonEntry?.source === 'plugin';
    if (isExtension) {
      throw RequestError.invalidParams(
        undefined,
        `Cannot disable extension MCP server: ${serverName}`,
      );
    }

    const isProjectScoped =
      sessionConfigEntry?.scope === 'project' ||
      sessionConfigEntry?.scope === 'local' ||
      daemonEntry?.source === 'project' ||
      daemonEntry?.source === 'local' ||
      daemonEntry?.source === 'project-file' ||
      diskNames.workspace.has(serverName) ||
      diskNames.projectMcpJson.has(serverName);
    const targetPath = isProjectScoped
      ? workspaceSettingsPath
      : userSettingsPath;

    const settingsChanged = mutateExcludedList(targetPath, (current) =>
      matchesAnyMcpServerPattern(serverName, current)
        ? undefined
        : [...current, serverName],
    );

    const excluded = readMergedExcludedMcpServers(workspaceCwd, {
      userSettingsPath,
      workspaceSettingsPath,
    });
    let runtimeChanged = false;
    for (const session of sessions) {
      const blockedChanged = syncSessionBlockedMcpServers(
        session.config,
        excluded,
      );
      if (blockedChanged) runtimeChanged = true;
      if (
        Object.hasOwn(session.mcpManager?.getMcpServers() ?? {}, serverName)
      ) {
        if (session.mcpManager?.isServerEnabled(serverName) !== false) {
          runtimeChanged = true;
        }
        const toggleFailure = unwrapMcpControlFailure(
          await host.toggleMcp(session.sessionId, serverName, false),
        );
        if (toggleFailure) {
          throw RequestError.internalError(undefined, toggleFailure);
        }
        host.emitSessionMcpChanged(session.sessionId);
      }
    }

    if (host.reloadDaemonMcpServers) {
      await host.reloadDaemonMcpServers().catch(() => {});
    }

    return {
      serverName,
      action,
      ok: true,
      changed: settingsChanged || runtimeChanged,
    };
  }

  if (action === 'clear-auth') {
    if (sessionsWithServer.length > 0 && host.clearMcpAuth) {
      for (const session of sessionsWithServer) {
        const result = await host.clearMcpAuth(session.sessionId, {
          serverName,
        });
        const failure = unwrapMcpControlFailure(result);
        if (failure) {
          throw RequestError.internalError(undefined, failure);
        }
        host.emitSessionMcpChanged(session.sessionId);
      }
    } else if (daemonEntry && host.authDaemonMcpServer) {
      await host.authDaemonMcpServer({
        action: 'clear',
        serverId: daemonEntry.serverId,
      });
    } else {
      await MCPOAuthTokenStorage.deleteCredentialsByServerName(serverName);
    }

    return {
      serverName,
      action,
      ok: true,
      changed: true,
    };
  }

  // action === 'authenticate'
  if (sessionsWithServer.length === 0 || !host.authenticateMcp) {
    throw RequestError.invalidParams(
      undefined,
      `MCP OAuth authentication requires an active session for ${serverName}`,
    );
  }
  const primarySession = sessionsWithServer[0]!;
  const rawResult = await host.authenticateMcp(primarySession.sessionId, {
    serverName,
  });
  const failure = unwrapMcpControlFailure(rawResult);
  if (failure) {
    throw RequestError.internalError(undefined, failure);
  }
  const response =
    isPlainRecord(rawResult) && isPlainRecord(rawResult['response'])
      ? rawResult['response']
      : {};
  const requiresUserAction = response['requiresUserAction'] === true;
  const authUrl =
    typeof response['authUrl'] === 'string' ? response['authUrl'] : undefined;
  return {
    serverName,
    action,
    ok: true,
    pending: requiresUserAction,
    messages: [],
    ...(authUrl !== undefined ? { authUrl } : {}),
  };
}

export function createWorkspaceMcpControlHandlers(
  host: WorkspaceMcpControlHost,
): Array<
  [
    string,
    (
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  ]
> {
  return [
    [
      SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize,
      (params) => handleWorkspaceMcpInitialize(params, host),
    ],
    [
      SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
      (params) => handleWorkspaceMcpReload(params, host),
    ],
    [
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart,
      (params) => handleWorkspaceMcpRestart(params, host),
    ],
    [
      SERVE_CONTROL_EXT_METHODS.workspaceMcpManage,
      (params) => handleWorkspaceMcpManage(params, host),
    ],
  ];
}
