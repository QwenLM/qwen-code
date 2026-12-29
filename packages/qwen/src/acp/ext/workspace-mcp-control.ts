/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { parseMcpRestartSelector } from '@qwen-code/acp-protocol/child/mcp-endpoint.js';
import {
  clearProjectMcpJsonCache,
  getProjectMcpJsonPath,
  getProjectMcpWriteOptions,
  homedir,
  MCPOAuthTokenStorage,
  MCPServerStatus,
  mcpServerKeyId,
  Storage,
  type Config,
  type SessionMcpManager,
} from '@qwen-code/core';
import {
  deleteCommentJsonProperty,
  getCommentJsonProperty,
  mutateSettingsFile,
  parseSettingsText,
  setCommentJsonProperty,
  toPlainJsonValue,
  type SettingsMutationOptions,
} from '@qwen-code/resource';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { isLegacyFolderTrusted } from '../../legacy-folder-trust.js';
import { workspaceMcpEndpointId } from '../workspace-mcp-pool.js';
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

type DaemonMcpRestartResult = DaemonMcpServerSummaryLike & {
  restartEndpointId?: string;
};

export interface WorkspaceMcpControlHost {
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): Config | undefined;
  isTrustedParent?: () => boolean;
  /** The workspace the authenticated daemon parent launched this child for. */
  readonly boundWorkspaceCwd?: string;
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
    action?: 'inspect',
  ) => Promise<DaemonMcpRestartResult | undefined>;
  authDaemonMcpServer?: (
    request:
      | { readonly action: 'clear'; readonly serverId: string }
      | {
          readonly action: 'start';
          readonly serverId: string;
          readonly redirectUri: string;
        },
  ) => Promise<unknown>;
  emitSessionMcpChanged(sessionId: string): void;
  discovery: WorkspaceMcpDiscoveryTracker;
  /** Injectable settings path and trust overrides for unit tests. */
  getUserSettingsPath?: () => string;
  getWorkspaceSettingsPath?: (workspaceCwd: string) => string;
  getWorkspaceLocalSettingsPath?: (workspaceCwd: string) => string;
  getSystemSettingsPath?: () => string;
  getSystemDefaultsPath?: () => string;
  isWorkspaceTrusted?: (workspaceCwd: string) => boolean;
}

interface WorkspaceDiscoveryEntry {
  initialized: boolean;
  inFlightCount: number;
  error?: string;
  tail: Promise<void>;
}

export function canonicalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isMcpUserSettingsWorkspace(workspaceCwd: string): boolean {
  if (!path.isAbsolute(workspaceCwd)) return false;
  try {
    const directory = realpathSync(workspaceCwd);
    if (!statSync(directory).isDirectory()) return false;

    // Harness rejects the OS home and SettingsService skips the effective CLI home.
    const cliHome = canonicalizeCwd(homedir());
    const isCliHome =
      directory === cliHome ||
      ((process.platform === 'win32' || process.platform === 'darwin') &&
        directory.toLowerCase() === cliHome.toLowerCase());
    if (isCliHome || directory === canonicalizeCwd(osHomedir())) return true;

    const projectSettingsPath = defaultWorkspaceSettingsPath(directory);
    const userSettingsPath = path.resolve(defaultUserSettingsPath());
    const sameSettingsPath =
      process.platform === 'win32'
        ? projectSettingsPath.toLowerCase() === userSettingsPath.toLowerCase()
        : projectSettingsPath === userSettingsPath;
    if (sameSettingsPath) return true;

    // Match the project pool's check when the configured settings directory is an alias.
    const userFile = canonicalizeCwd(userSettingsPath);
    return (
      path.basename(projectSettingsPath) === path.basename(userFile) &&
      canonicalizeCwd(path.dirname(projectSettingsPath)) ===
        canonicalizeCwd(path.dirname(userFile))
    );
  } catch {
    return false;
  }
}

export function getSessionAdmissionRoot(config: Config): string | undefined {
  const candidates = [
    config.getSessionArtifactProjectRoot?.(),
    config.storage?.getProjectRoot?.(),
    config.getTargetDir?.(),
    config.getWorkingDir?.(),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) {
      return candidate;
    }
  }
  return undefined;
}

function normalizeCwdKey(cwd: string): string {
  return canonicalizeCwd(cwd);
}

function servesWorkspace(config: Config, normalizedCwd: string): boolean {
  return [
    getSessionAdmissionRoot(config),
    config.getTargetDir?.(),
    config.getWorkingDir?.(),
  ].some(
    (dir) =>
      typeof dir === 'string' &&
      dir.length > 0 &&
      normalizeCwdKey(dir) === normalizedCwd,
  );
}

/** Prefer the ready session that owns the requested workspace's status. */
export function resolveWorkspaceConfig(
  params: Record<string, unknown>,
  host: Pick<
    WorkspaceMcpControlHost,
    'getActiveSessionIds' | 'getSessionConfig' | 'defaultCwd'
  >,
): { workspaceCwd: string; config?: Config } {
  const requestedCwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0
      ? params['cwd'].trim()
      : undefined;
  const normalizedRequested = requestedCwd
    ? canonicalizeCwd(requestedCwd)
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
    if (normalizedRequested && servesWorkspace(config, normalizedRequested)) {
      return { workspaceCwd: requestedCwd!, config };
    }
  }
  const workspaceCwd =
    requestedCwd ??
    (fallback ? getSessionAdmissionRoot(fallback) : undefined) ??
    fallback?.getTargetDir?.() ??
    fallback?.getWorkingDir?.() ??
    host.defaultCwd?.() ??
    process.cwd();
  return { workspaceCwd, config: fallback };
}

/**
 * The session whose MCP servers the workspace shows and restarts. Without one,
 * both use the daemon's pool, never the servers of another workspace.
 */
export function resolveWorkspaceMcpConfig(
  params: Record<string, unknown>,
  host: Parameters<typeof resolveWorkspaceConfig>[1],
): { workspaceCwd: string; config?: Config } {
  const { workspaceCwd, config } = resolveWorkspaceConfig(params, host);
  return config && servesWorkspace(config, normalizeCwdKey(workspaceCwd))
    ? { workspaceCwd, config }
    : { workspaceCwd };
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

type ParsedSettingsFileResult =
  | { readonly ok: true; readonly data: Record<string, unknown> | undefined }
  | { readonly ok: false };

function readSettingsFileChecked(filePath: string): ParsedSettingsFileResult {
  if (!existsSync(filePath)) return { ok: true, data: undefined };
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = parseSettingsText(raw);
    return isPlainRecord(parsed) ? { ok: true, data: parsed } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
}

function defaultUserSettingsPath(): string {
  return Storage.getGlobalSettingsPath();
}

function defaultWorkspaceSettingsPath(workspaceCwd: string): string {
  return new Storage(workspaceCwd).getWorkspaceSettingsPath();
}

function defaultWorkspaceLocalSettingsPath(workspaceCwd: string): string {
  return new Storage(workspaceCwd).getWorkspaceLocalSettingsPath();
}

export interface MergedExcludedReadOptions {
  readonly userSettingsPath?: string;
  readonly workspaceSettingsPath?: string;
  readonly workspaceLocalSettingsPath?: string;
  readonly systemSettingsPath?: string;
  readonly systemDefaultsPath?: string;
  readonly isTrusted?: boolean;
  readonly includeLocal?: boolean;
  readonly includeSystem?: boolean;
}

export function readExcludedMcpServersFromFile(filePath: string): string[] {
  const result = readSettingsFileChecked(filePath);
  if (!result.ok || !result.data) return [];
  const mcp = isPlainRecord(result.data['mcp'])
    ? result.data['mcp']
    : undefined;
  return readStringArray(mcp?.['excluded']);
}

function extractExplicitExcluded(
  root: Record<string, unknown> | undefined,
): string[] | undefined {
  if (!root) return undefined;
  const mcp = isPlainRecord(root['mcp']) ? root['mcp'] : undefined;
  if (!mcp || !Array.isArray(mcp['excluded'])) return undefined;
  return readStringArray(mcp['excluded']);
}

/**
 * Resolves the effective `mcp.excluded` list using Harness settings-layer
 * override semantics (systemDefaults < user < workspace < local < system),
 * skipping workspace/local layers when untrusted. Returns `undefined` when an
 * existing settings layer fails to parse so callers fail closed and do not
 * shrink an active session's `blockedMcpServers`.
 */
export function readMergedExcludedMcpServers(
  workspaceCwd: string,
  options?: MergedExcludedReadOptions,
): string[] | undefined {
  const hasCustomUserPath = options?.userSettingsPath !== undefined;
  const userPath = options?.userSettingsPath ?? defaultUserSettingsPath();
  const workspacePath =
    options?.workspaceSettingsPath ??
    defaultWorkspaceSettingsPath(workspaceCwd);
  const localPath =
    options?.workspaceLocalSettingsPath ??
    defaultWorkspaceLocalSettingsPath(workspaceCwd);
  const systemDefaultsPath =
    options?.systemDefaultsPath ??
    (hasCustomUserPath ? undefined : getSystemDefaultsPath());
  const systemPath =
    options?.systemSettingsPath ??
    (hasCustomUserPath ? undefined : getSystemSettingsPath());
  const isTrusted =
    options?.isTrusted ??
    (hasCustomUserPath ? true : isLegacyFolderTrusted(workspaceCwd));

  const includeLocal = options?.includeLocal ?? true;
  const includeSystem = options?.includeSystem ?? true;

  const layers: Array<string | undefined> = [
    systemDefaultsPath,
    userPath,
    ...(isTrusted ? [workspacePath, ...(includeLocal ? [localPath] : [])] : []),
    ...(includeSystem ? [systemPath] : []),
  ];

  let effective: string[] = [];
  for (const filePath of layers) {
    if (!filePath) continue;
    const result = readSettingsFileChecked(filePath);
    if (!result.ok) return undefined;
    const explicit = extractExplicitExcluded(result.data);
    if (explicit !== undefined) {
      effective = explicit;
    }
  }
  return effective;
}

function readDiskMcpServerNames(
  workspaceCwd: string,
  options?: {
    userSettingsPath?: string;
    workspaceSettingsPath?: string;
    workspaceLocalSettingsPath?: string;
    isTrusted?: boolean;
  },
): {
  user: ReadonlySet<string>;
  workspace: ReadonlySet<string>;
  local: ReadonlySet<string>;
  projectMcpJson: ReadonlySet<string>;
} {
  const userPath = options?.userSettingsPath ?? defaultUserSettingsPath();
  const workspacePath =
    options?.workspaceSettingsPath ??
    defaultWorkspaceSettingsPath(workspaceCwd);
  const localPath =
    options?.workspaceLocalSettingsPath ??
    defaultWorkspaceLocalSettingsPath(workspaceCwd);
  const isTrusted = options?.isTrusted ?? true;
  const namesOf = (filePath: string): Set<string> => {
    const parsed = readSettingsFileChecked(filePath);
    if (!parsed.ok || !parsed.data) return new Set();
    const servers = parsed.data['mcpServers'];
    return isPlainRecord(servers) ? new Set(Object.keys(servers)) : new Set();
  };
  return {
    user: namesOf(userPath),
    workspace: isTrusted ? namesOf(workspacePath) : new Set(),
    local: isTrusted ? namesOf(localPath) : new Set(),
    projectMcpJson: isTrusted
      ? namesOf(getProjectMcpJsonPath(workspaceCwd))
      : new Set(),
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
  boundWorkspaceCwd?: string,
): string {
  const requested =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0
      ? params['cwd'].trim()
      : undefined;
  if (boundWorkspaceCwd !== undefined) {
    if (
      requested &&
      normalizeCwdKey(requested) !== normalizeCwdKey(boundWorkspaceCwd)
    ) {
      throw RequestError.invalidParams(
        undefined,
        'cwd must match the workspace bound to this ACP child',
      );
    }
    return boundWorkspaceCwd;
  }
  if (requested) return requested;

  const distinctRoots = new Map<string, string>();
  for (const sessionId of host.getActiveSessionIds()) {
    try {
      const config = host.getSessionConfig(sessionId);
      const dir = config ? getSessionAdmissionRoot(config) : undefined;
      if (typeof dir === 'string' && dir.length > 0) {
        const key = normalizeCwdKey(dir);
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

function getWorkspaceLiveSessions(
  workspaceCwd: string,
  host: WorkspaceMcpControlHost,
  filterByCwd: boolean,
): LiveSessionTarget[] {
  const normalizedTarget = filterByCwd
    ? normalizeCwdKey(workspaceCwd)
    : undefined;
  const sessions: LiveSessionTarget[] = [];

  for (const sessionId of host.getActiveSessionIds()) {
    let config: Config | undefined;
    try {
      config = host.getSessionConfig(sessionId);
    } catch {
      continue;
    }
    if (
      !config ||
      (normalizedTarget !== undefined &&
        !servesWorkspace(config, normalizedTarget))
    ) {
      continue;
    }
    sessions.push({
      sessionId,
      config,
      mcpManager: config.getSessionMcpManager?.(),
    });
  }
  return sessions;
}

async function listCombinedDaemonMcpServers(
  projectCwd: string | undefined,
  host: WorkspaceMcpControlHost,
  target?: 'configured',
): Promise<DaemonMcpServerSummaryLike[]> {
  if (!host.listDaemonMcpServers) return [];
  const byName = new Map<string, DaemonMcpServerSummaryLike>();
  try {
    const userList = await host.listDaemonMcpServers();
    for (const server of userList.servers) {
      byName.set(server.configKey, server);
    }
  } catch (error) {
    if (target === 'configured') throw error;
    // Ignore daemon user-list failure if project list or sessions can satisfy.
  }
  if (projectCwd === undefined) return [...byName.values()];
  try {
    const projectList = await host.listDaemonMcpServers({
      cwds: [projectCwd],
    });
    for (const server of projectList.servers) {
      byName.set(server.configKey, server);
    }
  } catch (error) {
    if (target === 'configured') throw error;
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

function resolveTrustForWorkspace(
  workspaceCwd: string,
  host: WorkspaceMcpControlHost,
  sessions: readonly LiveSessionTarget[],
): boolean {
  if (host.isWorkspaceTrusted) return host.isWorkspaceTrusted(workspaceCwd);
  for (const session of sessions) {
    if (typeof session.config.isTrustedFolder === 'function') {
      return session.config.isTrustedFolder();
    }
  }
  return host.getUserSettingsPath !== undefined
    ? true
    : isLegacyFolderTrusted(workspaceCwd);
}

function excludedReadOptionsFor(
  workspaceCwd: string,
  host: WorkspaceMcpControlHost,
  sessions: readonly LiveSessionTarget[],
): MergedExcludedReadOptions {
  return {
    userSettingsPath: host.getUserSettingsPath?.(),
    workspaceSettingsPath: host.getWorkspaceSettingsPath?.(workspaceCwd),
    workspaceLocalSettingsPath:
      host.getWorkspaceLocalSettingsPath?.(workspaceCwd),
    systemSettingsPath: host.getSystemSettingsPath?.(),
    systemDefaultsPath: host.getSystemDefaultsPath?.(),
    isTrusted: resolveTrustForWorkspace(workspaceCwd, host, sessions),
  };
}

function isServerDisabledInSession(
  session: LiveSessionTarget,
  serverName: string,
  excluded?: readonly string[],
): boolean {
  if (excluded?.includes(serverName)) return true;
  if (session.config.getBlockedMcpServers?.()?.includes(serverName)) {
    return true;
  }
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
    const sessions = getWorkspaceLiveSessions(workspaceCwd, host, filterByCwd);
    const excluded = readMergedExcludedMcpServers(
      workspaceCwd,
      excludedReadOptionsFor(workspaceCwd, host, sessions),
    );
    if (excluded !== undefined) {
      for (const session of sessions) {
        syncSessionBlockedMcpServers(session.config, excluded);
      }
    }
    if (host.loadProjectMcp && !isMcpUserSettingsWorkspace(workspaceCwd)) {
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
    const sessions = getWorkspaceLiveSessions(workspaceCwd, host, filterByCwd);
    const excluded = readMergedExcludedMcpServers(
      workspaceCwd,
      excludedReadOptionsFor(workspaceCwd, host, sessions),
    );
    const errors: unknown[] = [];

    for (const session of sessions) {
      if (excluded !== undefined) {
        syncSessionBlockedMcpServers(session.config, excluded);
      }
      const effectiveExcluded =
        excluded ?? session.config.getBlockedMcpServers?.() ?? [];
      const configured = session.mcpManager?.getMcpServers() ?? {};
      for (const [serverName, cfg] of Object.entries(configured)) {
        if (
          cfg.disabled !== true &&
          !effectiveExcluded.includes(serverName) &&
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
    if (!filterByCwd && host.reloadDaemonMcpServers) {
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
          if (!server.enabled || excluded?.includes(server.configKey)) {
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
  const trustedParent = host.isTrustedParent?.() === true;
  const selector = parseMcpRestartSelector(params, trustedParent);
  if (selector === null) {
    throw RequestError.invalidParams(
      undefined,
      'entryIndex must be a non-negative integer, "*", or "configured"',
    );
  }
  if (typeof selector === 'number' && selector !== 0) {
    throw RequestError.invalidParams(
      undefined,
      `entryIndex=${selector} requested but pool not active for ${JSON.stringify(serverName)} — single-entry path only supports entryIndex=0 or undefined`,
    );
  }

  const boundWorkspaceCwd = trustedParent ? host.boundWorkspaceCwd : undefined;
  const workspaceCwd = resolveTargetWorkspaceCwd(
    params,
    host,
    boundWorkspaceCwd,
  );
  const targeted =
    typeof selector === 'object' ? selector.endpointId : undefined;
  const configured =
    selector === 'configured'
      ? resolveWorkspaceMcpConfig({ cwd: workspaceCwd }, host)
      : undefined;
  // A restored session can retain a worktree or subdirectory cwd in this child.
  const filterByCwd =
    boundWorkspaceCwd === undefined &&
    (Boolean(configured || targeted) ||
      (typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0));
  const sessions = getWorkspaceLiveSessions(workspaceCwd, host, filterByCwd);
  const excluded = readMergedExcludedMcpServers(
    workspaceCwd,
    excludedReadOptionsFor(workspaceCwd, host, sessions),
  );

  const configuredManager = configured?.config?.getSessionMcpManager?.();
  const configuredServer = configuredManager?.getMcpServers()[serverName];
  const endpointId = targeted ?? workspaceMcpEndpointId(configuredServer);
  if (
    !endpointId &&
    (configuredServer?.httpUrl ||
      configuredServer?.url ||
      (selector === 'configured' && configuredManager))
  ) {
    throw serverNotFoundError(serverName);
  }
  const reportEndpoint = (id?: string | null) =>
    id !== undefined &&
    trustedParent &&
    (targeted || params['includePrivateEndpoint'] === true)
      ? { restartEndpointId: id }
      : {};
  const sessionsWithServer = sessions.filter((session) => {
    const servers = session.mcpManager?.getMcpServers() ?? {};
    if (!Object.hasOwn(servers, serverName)) return false;
    const server = servers[serverName];
    if (endpointId) return workspaceMcpEndpointId(server) === endpointId;
    return (
      !configured || (configuredServer && !server?.httpUrl && !server?.url)
    );
  });
  if (targeted && sessionsWithServer.length === 0) {
    return { serverName, entries: [], ...reportEndpoint(targeted) };
  }

  if (sessionsWithServer.length > 0) {
    const eligibleSessions: LiveSessionTarget[] = [];
    const skipped = new Set<
      'disabled' | 'authentication_required' | 'in_flight'
    >();

    for (const session of sessionsWithServer) {
      if (isServerDisabledInSession(session, serverName, excluded)) {
        skipped.add('disabled');
        continue;
      }
      const currentStatus = session.mcpManager?.getServerStatus(serverName);
      if (currentStatus === MCPServerStatus.AUTH_REQUIRED) {
        skipped.add('authentication_required');
        continue;
      }
      if (currentStatus === MCPServerStatus.CONNECTING) {
        skipped.add('in_flight');
        continue;
      }
      eligibleSessions.push(session);
    }

    const start = Date.now();
    const restartedKeys = new Set<string>();
    for (const session of eligibleSessions) {
      const client = endpointId && session.mcpManager?.getClient?.(serverName);
      const key = client ? mcpServerKeyId(client.getServerKey()) : undefined;
      if (key === undefined || !restartedKeys.has(key)) {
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
        if (key !== undefined) restartedKeys.add(key);
      }
      host.emitSessionMcpChanged(session.sessionId);
    }

    const failedSession = eligibleSessions.find(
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

    const reason =
      endpointId && skipped.has('in_flight')
        ? 'in_flight'
        : eligibleSessions.length === 0
          ? (skipped.values().next().value ?? 'disabled')
          : undefined;
    return {
      serverName,
      ...(reason
        ? { restarted: false, skipped: true, reason }
        : { restarted: true, durationMs: Date.now() - start }),
      ...reportEndpoint(endpointId),
    };
  }

  // Sessionless fallback via daemon MCP pool.
  const projectCwd = isMcpUserSettingsWorkspace(workspaceCwd)
    ? undefined
    : workspaceCwd;
  if (projectCwd !== undefined && host.loadProjectMcp) {
    try {
      await host.loadProjectMcp([projectCwd]);
    } catch (error) {
      if (configured) throw error;
      // Best-effort project pool warm-up.
    }
  }
  const daemonServers = await listCombinedDaemonMcpServers(
    projectCwd,
    host,
    configured ? 'configured' : undefined,
  );
  const daemonEntry = daemonServers.find((s) => s.configKey === serverName);
  const daemonRemote =
    daemonEntry?.transport === 'http' || daemonEntry?.transport === 'sse';
  if (!daemonEntry || (selector === 'configured' && !daemonRemote)) {
    throw serverNotFoundError(serverName);
  }
  const scoped = configured && daemonRemote;
  const skipReason =
    !daemonEntry.enabled || excluded?.includes(serverName)
      ? 'disabled'
      : daemonEntry.status === MCPServerStatus.AUTH_REQUIRED
        ? 'authentication_required'
        : daemonEntry.status === MCPServerStatus.CONNECTING
          ? 'in_flight'
          : undefined;
  const skipped = (reason: string, id?: string) => ({
    serverName,
    restarted: false,
    skipped: true,
    reason,
    ...reportEndpoint(scoped ? (id ?? null) : undefined),
  });
  if (skipReason && skipReason !== 'in_flight') return skipped(skipReason);
  if (skipReason) {
    const inspected =
      scoped && trustedParent && params['includePrivateEndpoint'] === true
        ? await host.reconnectDaemonMcpServer?.(daemonEntry.serverId, 'inspect')
        : undefined;
    return skipped(skipReason, inspected?.restartEndpointId);
  }
  if (!host.reconnectDaemonMcpServer) {
    throw new RequestError(
      -32099,
      `MCP reconnect unavailable for ${JSON.stringify(serverName)}`,
      { errorKind: 'mcp_restart_failed', serverName, mcpStatus: 'unknown' },
    );
  }

  const start = Date.now();
  let updated: DaemonMcpRestartResult | undefined;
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
  if (updated?.status !== MCPServerStatus.CONNECTED) {
    throw new RequestError(
      -32099,
      `MCP server ${JSON.stringify(serverName)} did not reach a connected state after restart (status: ${updated?.status ?? 'unknown'}).`,
      {
        errorKind: 'mcp_restart_failed',
        serverName,
        mcpStatus: updated?.status ?? 'unknown',
      },
    );
  }
  return {
    serverName,
    restarted: true,
    durationMs: Date.now() - start,
    ...reportEndpoint(scoped ? (updated.restartEndpointId ?? null) : undefined),
  };
}

function mutateExcludedList(
  filePath: string,
  updater: (
    current: string[],
    hadExplicitExcluded: boolean,
  ) => string[] | undefined,
  options?: {
    clearInlineDisabledFor?: string;
    mutationOptions?: SettingsMutationOptions;
  },
): boolean {
  let changed = false;
  mutateSettingsFile(
    filePath,
    (latest) => {
      let fileChanged = false;
      const rawExcluded = toPlainJsonValue(
        getCommentJsonProperty(latest, ['mcp', 'excluded']),
      );
      const hadExplicitExcluded = Array.isArray(rawExcluded);
      const current = readStringArray(rawExcluded);
      const next = updater(current, hadExplicitExcluded);
      if (next !== undefined) {
        setCommentJsonProperty(latest, ['mcp', 'excluded'], next);
        fileChanged = true;
      }
      if (options?.clearInlineDisabledFor !== undefined) {
        const disabledVal = getCommentJsonProperty(latest, [
          'mcpServers',
          options.clearInlineDisabledFor,
          'disabled',
        ]);
        if (disabledVal === true) {
          deleteCommentJsonProperty(latest, [
            'mcpServers',
            options.clearInlineDisabledFor,
            'disabled',
          ]);
          fileChanged = true;
        }
      }
      changed = fileChanged;
      return fileChanged;
    },
    options?.mutationOptions,
  );
  return changed;
}

function clearInlineDisabledInFile(
  filePath: string,
  serverName: string,
  mutationOptions?: SettingsMutationOptions,
): boolean {
  let changed = false;
  mutateSettingsFile(
    filePath,
    (latest) => {
      const disabledVal = getCommentJsonProperty(latest, [
        'mcpServers',
        serverName,
        'disabled',
      ]);
      if (disabledVal === true) {
        deleteCommentJsonProperty(latest, [
          'mcpServers',
          serverName,
          'disabled',
        ]);
        changed = true;
        return true;
      }
      return false;
    },
    mutationOptions,
  );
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
      SERVE_CONTROL_EXT_METHODS.workspaceMcpManage,
    );
  }

  const workspaceCwd = resolveTargetWorkspaceCwd(params, host);
  const userSettingsPath =
    host.getUserSettingsPath?.() ?? defaultUserSettingsPath();
  const workspaceSettingsPath =
    host.getWorkspaceSettingsPath?.(workspaceCwd) ??
    defaultWorkspaceSettingsPath(workspaceCwd);
  const workspaceLocalSettingsPath =
    host.getWorkspaceLocalSettingsPath?.(workspaceCwd) ??
    defaultWorkspaceLocalSettingsPath(workspaceCwd);
  const projectMcpJsonPath = getProjectMcpJsonPath(workspaceCwd);
  const filterByCwd =
    typeof params['cwd'] === 'string' && params['cwd'].trim().length > 0;
  const sessions = getWorkspaceLiveSessions(workspaceCwd, host, filterByCwd);
  const isTrusted = resolveTrustForWorkspace(workspaceCwd, host, sessions);
  const readOptions = excludedReadOptionsFor(workspaceCwd, host, sessions);
  const sessionsWithServer = sessions.filter((session) =>
    Object.hasOwn(session.mcpManager?.getMcpServers() ?? {}, serverName),
  );
  const daemonServers = await listCombinedDaemonMcpServers(workspaceCwd, host);
  const daemonEntry = daemonServers.find((s) => s.configKey === serverName);
  const diskNames = readDiskMcpServerNames(workspaceCwd, {
    userSettingsPath,
    workspaceSettingsPath,
    workspaceLocalSettingsPath,
    isTrusted,
  });

  const sessionConfigEntry =
    sessionsWithServer[0]?.mcpManager?.getMcpServers()[serverName];
  const existsAnywhere =
    sessionConfigEntry !== undefined ||
    daemonEntry !== undefined ||
    diskNames.user.has(serverName) ||
    diskNames.workspace.has(serverName) ||
    diskNames.local.has(serverName) ||
    diskNames.projectMcpJson.has(serverName);

  if (!existsAnywhere) {
    throw serverNotFoundError(serverName);
  }

  const userMutationOptions: SettingsMutationOptions = { newFileMode: 0o600 };
  const projectMutationOptionsFor = (
    filePath: string,
  ): SettingsMutationOptions =>
    getProjectMcpWriteOptions(workspaceCwd, filePath, userSettingsPath);

  if (action === 'enable') {
    let settingsChanged = false;
    const settingsFiles: Array<{
      path: string;
      options: SettingsMutationOptions;
    }> = [{ path: userSettingsPath, options: userMutationOptions }];
    if (isTrusted) {
      settingsFiles.push(
        {
          path: workspaceSettingsPath,
          options: projectMutationOptionsFor(workspaceSettingsPath),
        },
        {
          path: workspaceLocalSettingsPath,
          options: projectMutationOptionsFor(workspaceLocalSettingsPath),
        },
      );
    }

    for (const file of settingsFiles) {
      if (!existsSync(file.path)) continue;
      const updated = mutateExcludedList(
        file.path,
        (current) => {
          const filtered = current.filter((pattern) => pattern !== serverName);
          return filtered.length !== current.length ? filtered : undefined;
        },
        {
          clearInlineDisabledFor: serverName,
          mutationOptions: file.options,
        },
      );
      if (updated) settingsChanged = true;
    }

    if (isTrusted && existsSync(projectMcpJsonPath)) {
      const clearedProjectMcp = clearInlineDisabledInFile(
        projectMcpJsonPath,
        serverName,
        projectMutationOptionsFor(projectMcpJsonPath),
      );
      if (clearedProjectMcp) {
        clearProjectMcpJsonCache(workspaceCwd);
        settingsChanged = true;
      }
    }

    const excluded = readMergedExcludedMcpServers(workspaceCwd, readOptions);
    let runtimeChanged = false;
    const sessionErrors: string[] = [];
    for (const session of sessions) {
      const blockedChanged =
        excluded !== undefined
          ? syncSessionBlockedMcpServers(session.config, excluded)
          : false;
      const wasDisabled = isServerDisabledInSession(session, serverName, []);
      if (blockedChanged || wasDisabled) {
        runtimeChanged = true;
      }
      const hasInSession = Object.hasOwn(
        session.mcpManager?.getMcpServers() ?? {},
        serverName,
      );
      if (!hasInSession) {
        if (blockedChanged) {
          host.emitSessionMcpChanged(session.sessionId);
        }
        continue;
      }
      try {
        const toggleFailure = unwrapMcpControlFailure(
          await host.toggleMcp(session.sessionId, serverName, true),
        );
        if (toggleFailure) {
          sessionErrors.push(toggleFailure);
          continue;
        }
        const reloadFailure = unwrapMcpControlFailure(
          await host.reloadMcp(session.sessionId, {
            serverNames: [serverName],
          }),
        );
        if (reloadFailure) {
          sessionErrors.push(reloadFailure);
          continue;
        }
        host.emitSessionMcpChanged(session.sessionId);
      } catch (error) {
        sessionErrors.push(
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    if (host.reloadDaemonMcpServers) {
      await host.reloadDaemonMcpServers().catch(() => {});
    }

    if (sessionErrors.length > 0) {
      throw RequestError.internalError(undefined, sessionErrors.join('; '));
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

    const isLocalScoped =
      isTrusted &&
      (sessionConfigEntry?.scope === 'local' ||
        daemonEntry?.source === 'local' ||
        (diskNames.local.has(serverName) &&
          !diskNames.workspace.has(serverName) &&
          !diskNames.projectMcpJson.has(serverName)));
    const isProjectScoped =
      isTrusted &&
      !isLocalScoped &&
      (sessionConfigEntry?.scope === 'project' ||
        daemonEntry?.source === 'project' ||
        daemonEntry?.source === 'project-file' ||
        diskNames.workspace.has(serverName) ||
        diskNames.projectMcpJson.has(serverName));

    const targetPath = isLocalScoped
      ? workspaceLocalSettingsPath
      : isProjectScoped
        ? workspaceSettingsPath
        : userSettingsPath;
    const targetMutationOptions =
      isLocalScoped || isProjectScoped
        ? projectMutationOptionsFor(targetPath)
        : userMutationOptions;

    // Harness merges `mcp.excluded` by replacing lower layers. When creating
    // `mcp.excluded` in workspace or local settings for the first time, seed
    // from the effective lower-layer exclusions so they are not dropped.
    const lowerLayerSeed = isLocalScoped
      ? (readMergedExcludedMcpServers(workspaceCwd, {
          ...readOptions,
          includeLocal: false,
          includeSystem: false,
        }) ?? [])
      : isProjectScoped
        ? (readMergedExcludedMcpServers(workspaceCwd, {
            ...readOptions,
            isTrusted: false,
            includeSystem: false,
          }) ?? [])
        : [];

    let settingsChanged = mutateExcludedList(
      targetPath,
      (current, hadExplicitExcluded) => {
        const base = hadExplicitExcluded ? current : [...lowerLayerSeed];
        return base.includes(serverName) ? undefined : [...base, serverName];
      },
      { mutationOptions: targetMutationOptions },
    );

    // If a higher-precedence layer already declares an explicit `mcp.excluded`
    // array, append `serverName` there too so Harness replace-merge does not
    // immediately mask the lower-layer disable in this workspace.
    if (isTrusted && !isLocalScoped) {
      const higherLayers = isProjectScoped
        ? [workspaceLocalSettingsPath]
        : [workspaceSettingsPath, workspaceLocalSettingsPath];
      for (const higherPath of higherLayers) {
        if (!existsSync(higherPath)) continue;
        const higherChanged = mutateExcludedList(
          higherPath,
          (current, hadExplicitExcluded) =>
            hadExplicitExcluded && !current.includes(serverName)
              ? [...current, serverName]
              : undefined,
          { mutationOptions: projectMutationOptionsFor(higherPath) },
        );
        if (higherChanged) settingsChanged = true;
      }
    }

    const excluded = readMergedExcludedMcpServers(workspaceCwd, readOptions);
    let runtimeChanged = false;
    for (const session of sessions) {
      const blockedChanged =
        excluded !== undefined
          ? syncSessionBlockedMcpServers(session.config, excluded)
          : false;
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
  if (sessionsWithServer.length > 0 && host.authenticateMcp) {
    const primarySession = sessionsWithServer[0]!;
    const rawResult = await host.authenticateMcp(primarySession.sessionId, {
      serverName,
      ...(typeof params['redirectUri'] === 'string'
        ? { redirectUri: params['redirectUri'] }
        : {}),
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

  if (daemonEntry && host.authDaemonMcpServer) {
    const redirectUri =
      typeof params['redirectUri'] === 'string' ? params['redirectUri'] : '';
    const rawResult = await host.authDaemonMcpServer({
      action: 'start',
      serverId: daemonEntry.serverId,
      redirectUri,
    });
    const response = isPlainRecord(rawResult) ? rawResult : {};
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

  throw RequestError.invalidParams(
    undefined,
    `MCP OAuth authentication requires an active session or daemon server for ${serverName}`,
  );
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
