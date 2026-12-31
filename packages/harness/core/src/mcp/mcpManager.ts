/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Process-global MCP connection pool.
//
// One McpManager per process owns every MCP connection and shares them across
// the sessions in that process. A connection is keyed by McpServerKey (source +
// name), so a user-scope server is one connection used by all sessions while two
// projects' `.mcp.json` servers with the same name stay separate. Sessions do not
// own connections: they register the servers they want, and the manager connects
// on demand, refcounts, and tears a connection down only when its last session
// goes away (user-level servers prewarmed at startup stay for the process life).
//
// This class holds no session state and writes to no registry — it only manages
// connections and their catalogs, and reports changes to listeners (each session's
// SessionMcpManager subscribes and reacts for the keys it registered).

import { isDeepStrictEqual } from 'node:util';
import stableStringify from 'json-stable-stringify';
import type { ResourceService } from '@qwen-code/resource';
import type {
  GetPromptResult,
  ReadResourceResult,
  Resource,
} from '@modelcontextprotocol/client';
import {
  MCP_PROCESS_ENV,
  type MCPServerConfig,
  type RuntimeMcpServerConfig,
  withoutMcpRuntimeMetadata,
} from './mcpServerConfig.js';
import { normalizeMcpServerType } from '../config/mcpServerTypeNormalization.js';
import { stopStdioOrphanGuard } from './connector/stdioOrphanGuard.js';
import type { EnvironmentSanitizationConfig } from '../services/environmentSanitization.js';
import type { DiscoveredMCPTool } from './tools/mcp-tool.js';
import { mcpModelContext } from './tools/mcp-model-context.js';
import {
  inferMcpTransportTelemetryType,
  MCPServerStatus,
  type McpTransportTelemetryType,
} from './client/mcpClient.js';
import { McpProgressTracker } from './client/progress.js';
import type { DiscoveredMCPPrompt } from './tools/mcp-prompt.js';
import { McpClientContext } from './mcpClientContext.js';
import type { McpElicitationHandler } from './elicitation.js';
import { runLogger } from '../utils/runLogger.js';
import { markStartupMilestone } from '../utils/startupTrace.js';
import { McpClient } from './client/mcpClient.js';
import type {
  McpClientCallMetadataProvider,
  McpClientEvent,
  McpClientInit,
} from './client/types.js';
import { SdkHostedMcpConnector } from './connector/sdkHostedConnector.js';
import { withConnectorOverrides } from './connector/connectorOverrides.js';
import { resolveMcpTransportType } from './connector/transportType.js';
import type { McpConnector, McpConnectorMap } from './connector/types.js';
import type { SendMcpMessageCallback } from './connector/transport/sdk-control.js';
import { getMcpErrorMessage, isStructuredTimeoutError } from './errors.js';
import { isRetryableNetworkError } from '../utils/retry.js';
import { McpSettingsGate, type McpServerGate } from './gate.js';
import { SessionMcpManager } from './sessionMcpManager/index.js';
import type {
  McpSessionContext,
  McpSessionManagerCreateOptions,
} from './sessionMcpManager/types.js';
import { mcpServerKeyId, type McpServerKey } from './server-key.js';

/** One server a session (or the startup prewarm) asks the pool to hold. */
export interface McpServerRegistration {
  readonly key: McpServerKey;
  readonly config: RuntimeMcpServerConfig;
  /** Original file source when the pool key also carries a config fingerprint. */
  readonly stdioSource?: McpServerKey['source'];
  /**
   * Directory of this server's config source; it becomes the connection's MCP
   * `roots`. User-scope servers root at the user config dir, project-scope at the
   * project cwd, and so on — the roots follow where the config actually lives.
   */
  readonly rootsDir: string;
  /** Control-protocol bridge for `sdk-hosted` servers; ignored by other transports. */
  readonly sdkBridge?: SendMcpMessageCallback;
  /** Session-owned servers only; drives elicitation capability and handling. */
  readonly elicitationHandler?: McpElicitationHandler;
}

export interface McpManagerInitOptions {
  /** User-scope servers warmed at process startup. */
  readonly userServers?: readonly McpServerRegistration[];
  readonly signal?: AbortSignal;
}

/** Reacts to a pooled connection's status or catalog change. */
export type McpManagerListener = (
  serverKey: McpServerKey,
  event: McpClientEvent,
) => void | Promise<void>;

interface PoolEntry {
  readonly client: McpClient;
  readonly key: McpServerKey;
  /** Kept so a reconnect (restart / post-auth) can rebuild the same connection. */
  readonly registration: McpServerRegistration;
  /** Prewarmed user-level servers stay for the process life; others refcount. */
  userLevel: boolean;
  refCount: number;
}

export interface McpRegistrationStats {
  readonly serverCount: number;
  readonly newConnectionCount: number;
  readonly reusedConnectionCount: number;
}

/** First automatic retry delay after a failed connect; doubles per failure. */
const CONNECT_RETRY_BASE_MS = 30_000;
const CONNECT_RETRY_MAX_MS = 5 * 60_000;

interface ConnectFailure {
  readonly failures: number;
  /** Next automatic dial deadline; undefined means an explicit retry is required. */
  readonly retryAt?: number;
  readonly config: MCPServerConfig;
  readonly rootsDir: string;
}

/** A failure raised by the network layer itself, not by the remote protocol. */
function isNetworkConnectError(error: unknown): boolean {
  return isRetryableNetworkError(error) || isStructuredTimeoutError(error);
}

type McpConnectionOutcome = 'connected' | 'auth_required' | 'failed';

export interface McpUserServerLoadResult {
  readonly name: string;
  readonly transport: McpTransportTelemetryType;
  readonly durationMs: number;
  readonly outcome: McpConnectionOutcome;
  readonly connectionCreated: boolean;
}

function countOutcome(
  results: readonly McpUserServerLoadResult[],
  outcome: McpConnectionOutcome,
): number {
  return results.filter((result) => result.outcome === outcome).length;
}

/** Resolves with the shared work, but stops waiting when the caller aborts. */
function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason ??
          new DOMException('The MCP connection wait was aborted', 'AbortError'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Whether two registrations describe the same connection. `scope` is
 * runtime-only source metadata: the prewarm reads the raw user config while the
 * session reads the same server after scope tagging, so it must not make the
 * manager tear down the pooled client or reset its failure state. The transport
 * `type` is canonicalized the same way: an explicit `stdio` (inferable from
 * `command`) and its omission describe one connection, so a prewarm that kept
 * the raw spelling and a session that normalized it must still share park state.
 */
function canonicalConnectionConfig(
  config: MCPServerConfig,
): Record<string, unknown> {
  const { scope: _scope, ...rest } = withoutMcpRuntimeMetadata(config);
  const type = (rest as { type?: string }).type;
  if (type === undefined) return rest;
  const canonicalType = normalizeMcpServerType(type);
  if (canonicalType === 'stdio') {
    const { type: _type, ...withoutType } = rest;
    return withoutType;
  }
  return { ...rest, type: canonicalType };
}

function connectionConfigsEqual(
  left: Pick<McpServerRegistration, 'rootsDir' | 'config'>,
  right: Pick<McpServerRegistration, 'rootsDir' | 'config'>,
): boolean {
  return (
    left.rootsDir === right.rootsDir &&
    isDeepStrictEqual(
      canonicalConnectionConfig(left.config),
      canonicalConnectionConfig(right.config),
    )
  );
}

function registrationsEqual(
  left: McpServerRegistration,
  right: McpServerRegistration,
): boolean {
  return (
    connectionConfigsEqual(left, right) &&
    left.sdkBridge === right.sdkBridge &&
    left.elicitationHandler === right.elicitationHandler
  );
}

export class McpManager {
  private readonly clients = new Map<string, PoolEntry>();
  private readonly clientVersion: string;
  private readonly debugMode: boolean;
  private readonly sanitizationConfig: EnvironmentSanitizationConfig;
  private readonly sessionRegistry = new Map<string, Set<string>>();
  /** A dial is cancelled only after both pending and registered owners leave. */
  private readonly pendingRegistrations = new Map<
    string,
    { waiters: number; controller: AbortController }
  >();
  private userRegistrations: readonly McpServerRegistration[] = [];
  private readonly userAttempts = new Map<
    string,
    { controller: AbortController; registration: McpServerRegistration }
  >();
  private readonly sessionManagers = new Map<string, SessionMcpManager>();
  private readonly listeners = new Set<McpManagerListener>();
  /** Order is preserved per listener; one slow listener no longer blocks others. */
  private readonly listenerQueues = new WeakMap<
    McpManagerListener,
    Promise<void>
  >();
  /** Shared by every dial, including session registrations and lazy reconnects. */
  private readonly shutdown = new AbortController();
  /** Process-level `_meta` contributor applied to every pooled connection. */
  private callMetadataProvider: McpClientCallMetadataProvider | undefined;
  /** Per-session request `_meta`, resolved from the active tool-call context. */
  private readonly sessionRequestMeta = new Map<
    string,
    Record<string, unknown>
  >();
  /** Host-declared MCP client capabilities applied to pooled connections. */
  private mcpClientCapabilities: Record<string, unknown> | undefined;
  private initPromise: Promise<void> | undefined;
  private prewarmPromise: Promise<void> | undefined;
  /**
   * One in-flight initialization per server key. Sessions share a pooled
   * connection, so two sessions registering the same key must await one
   * connect + discovery pass instead of racing the same McpClient.
   */
  private readonly initializationLocks = new Map<string, Promise<unknown>>();
  /**
   * The dial in flight per server key, with the auth mode it started under.
   * Later registrations join this attempt instead of queuing another dial after
   * it fails; only an AUTH_REQUIRED result may escalate to a fresh attempt with
   * authentication enabled.
   */
  private readonly connectAttempts = new Map<
    string,
    {
      readonly promise: Promise<PoolEntry>;
      readonly allowAuthentication: boolean;
      readonly signal?: AbortSignal;
    }
  >();
  /**
   * Consecutive connect failures per server key. A reload or session
   * registration observes the failure instead of dialing again; an explicit
   * reconnect or a config change clears it. Network transports carry a retry
   * deadline; a spawned server has none and waits for an explicit retry.
   */
  private readonly connectFailures = new Map<string, ConnectFailure>();
  /**
   * Reference-counted resource subscriptions per pooled server key id and URI:
   * serverKeyId -> Map<uri, Set<subscriberId>>
   */
  private readonly resourceSubscriptions = new Map<
    string,
    Map<string, Set<string>>
  >();

  constructor(
    private readonly resourceService: ResourceService,
    private readonly connectorMap: McpConnectorMap,
    clientVersion: string,
    debugMode: boolean,
    sanitizationConfig: EnvironmentSanitizationConfig,
  ) {
    this.clientVersion = clientVersion;
    this.debugMode = debugMode;
    this.sanitizationConfig = sanitizationConfig;
  }

  /**
   * Process startup: install product wiring and start the user-level prewarm
   * in the background. A session that registers a server awaits its per-key
   * initialization, so a slow server only delays the session using it. Settings
   * hot reload is intentionally not wired yet; user-scope changes apply on
   * restart.
   */
  init(options: McpManagerInitOptions = {}): Promise<void> {
    if (!this.initPromise) {
      const signal = options.signal;
      if (signal?.aborted) {
        this.shutdown.abort(signal.reason);
      } else {
        signal?.addEventListener('abort', () => this.shutdown.abort(signal.reason), {
          once: true,
          signal: this.shutdown.signal,
        });
      }
      this.initPromise = this.initImpl(options);
      void this.initPromise.then(
        () => markStartupMilestone('mcp_manager_ready'),
        () => {},
      );
    }
    return this.initPromise;
  }

  /** Override to install product auth wiring before the pool starts. */
  protected async initImpl(options: McpManagerInitOptions): Promise<void> {
    this.startUserPrewarm(options.userServers ?? []);
  }

  private startUserPrewarm(
    servers: readonly McpServerRegistration[],
  ): void {
    if (this.prewarmPromise) return;
    const startedAt = Date.now();
    const userServerCount = servers.length;
    runLogger.log(`[mcp-manager] init started userServers=${userServerCount}`);
    this.prewarmPromise = this.reloadUserMcpServers(servers, this.shutdown.signal).then(
      (results) => {
        runLogger.log(
          `[mcp-manager] init completed userServers=${userServerCount} durationMs=${Date.now() - startedAt}`,
        );

        markStartupMilestone('mcp_user_servers_settled', undefined, {
          servers: results.length,
          connected: countOutcome(results, 'connected'),
          auth_required: countOutcome(results, 'auth_required'),
          failed: countOutcome(results, 'failed'),
        });
      },
      (error: unknown) => {
        runLogger.warn(
          `[mcp-manager] init failed userServers=${userServerCount} durationMs=${Date.now() - startedAt}`,
          error,
        );
        throw error;
      },
    );
    void this.prewarmPromise.catch(() => {});
  }

  /**
   * Emits the startup timing gathered by the background prewarm once a
   * telemetry config exists. The prewarm flushes on completion; a Config that
   * registers before the prewarm settles flushes the retained measurement.
   */

  /** Product-owned static configuration rules, also used before project approval. */
  validateServerConfig(_config: MCPServerConfig): void {}

  /**
   * Creates the session view over this pool. The product subclass replaces the
   * gate (and may replace the connector map) without touching the session code.
   */
  createSessionMcpManager(
    context: McpSessionContext,
    options: McpSessionManagerCreateOptions = {},
  ): SessionMcpManager {
    const manager = new SessionMcpManager(
      context,
      this,
      this.createMcpServerGate(),
      options,
    );
    this.sessionManagers.set(context.getSessionId(), manager);
    return manager;
  }

  /** The session view over this pool, by session id. */
  getSession(sessionId: string): SessionMcpManager | undefined {
    return this.sessionManagers.get(sessionId);
  }

  /** Detaches a session view; only when it is the one still registered. */
  detachSession(sessionId: string, manager: SessionMcpManager): void {
    if (this.sessionManagers.get(sessionId) === manager) {
      this.sessionManagers.delete(sessionId);
    }
  }

  /** Management owns a separate lifecycle for the same product gate. */
  createManagementGate(): McpServerGate {
    return this.createMcpServerGate();
  }

  protected createMcpServerGate(): McpServerGate {
    return new McpSettingsGate();
  }

  /** Resolves when {@link init} has installed its wiring. Never starts init implicitly. */
  ready(): Promise<void> {
    return this.initPromise ?? Promise.resolve();
  }

  /** Resolves when the background user-level prewarm settled. */
  whenPrewarmed(): Promise<void> {
    return this.prewarmPromise ?? Promise.resolve();
  }

  /** The process-global resource service this manager was initialized after. */
  getResourceService(): ResourceService {
    return this.resourceService;
  }

  addListener(listener: McpManagerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Sets the process-level `_meta` contributor applied to every tool call. */
  setCallMetadataProvider(
    provider: McpClientCallMetadataProvider | undefined,
  ): void {
    this.callMetadataProvider = provider;
    for (const entry of this.clients.values()) {
      entry.client.setCallMetadataProvider(provider);
    }
  }

  getClient(
    key: McpServerKey,
    expected?: McpServerRegistration,
  ): McpClient | undefined {
    const entry = this.clients.get(mcpServerKeyId(key));
    if (expected && entry && !registrationsEqual(entry.registration, expected))
      return undefined;
    return entry?.client;
  }

  getStatus(key: McpServerKey): MCPServerStatus {
    return (
      this.clients.get(mcpServerKeyId(key))?.client.getStatus() ??
      MCPServerStatus.DISCONNECTED
    );
  }

  /** Every pooled connection, for status views. */
  getClients(): readonly McpClient[] {
    return [...this.clients.values()].map((entry) => entry.client);
  }

  /**
   * Force a fresh connection for a pooled server (explicit restart, or a retry
   * after the user completed an authorization flow). No-op for an unknown key.
   */
  async reconnect(
    key: McpServerKey,
    allowAuthentication = true,
  ): Promise<void> {
    const id = mcpServerKeyId(key);
    const startedAt = Date.now();
    runLogger.log(`[mcp-manager] reconnect started name=${key.name}`);
    await this.runInitializationExclusive(id, async () => {
      const entry = this.clients.get(id);
      if (!entry) {
        runLogger.log(
          `[mcp-manager] reconnect skipped name=${key.name} reason=not-pooled`,
        );
        return;
      }
      const signal = entry.userLevel
        ? this.userAttempts.get(id)?.controller.signal
        : undefined;
      await entry.client.disconnect().catch(() => {});
      if (this.clients.get(id) !== entry) return;
      // An explicit reconnect is the user's retry: it clears both the timed
      // backoff and a parked stdio failure.
      this.connectFailures.delete(id);
      await this.ensureConnectedLocked(
        entry.registration,
        entry.userLevel,
        signal,
        allowAuthentication,
      );
    });
    runLogger.log(
      `[mcp-manager] reconnect completed name=${key.name} status=${this.getStatus(key)} durationMs=${Date.now() - startedAt}`,
    );
  }

  /**
   * Select the first stdio declaration in each config source. Sessions use
   * this on their complete eligible set before incremental reload filtering.
   * Different sources, working directories and injected owners stay separate.
   */
  filterDuplicateStdioMcpServers<T extends McpServerRegistration>(
    servers: readonly T[],
  ): T[] {
    const winners = new Map<string, string>();
    return servers.filter((server) => {
      const { key, config, rootsDir } = server;
      if (
        !(key.source.startsWith('file:') || key.source.startsWith('flag:')) ||
        resolveMcpTransportType(config) !== 'stdio'
      ) {
        return true;
      }
      // Preserve argument boundaries and ignore env key order. Absent and
      // empty env both inherit the same environment.
      const provider = config[MCP_PROCESS_ENV];
      const signature = stableStringify([
        server.stdioSource ?? key.source,
        rootsDir,
        config.cwd ?? null,
        config.command,
        config.args ?? [],
        config.env ?? {},
        typeof provider === 'object' ? provider.project() : undefined,
      ])!;
      const winner = winners.get(signature);
      if (winner !== undefined && winner !== key.name) {
        runLogger.debug(
          `[MCP] Skipping "${key.name}" — duplicate of "${winner}" (same transport signature)`,
        );
        return false;
      }
      winners.set(signature, key.name);
      return true;
    });
  }

  /** The user-level servers this pool was last given. */
  getUserRegistrations(): readonly McpServerRegistration[] {
    return this.userRegistrations;
  }

  /** How this pool classifies a server's authorization; product subclasses override. */
  authMethodOf(config: MCPServerConfig): 'none' | 'oauth' | 'brokered' {
    return config.url !== undefined || config.httpUrl !== undefined
      ? 'oauth'
      : 'none';
  }

  /**
   * Startup prewarm: eagerly connect the user-level servers. They stay pooled for
   * the whole process and are shared by every session. A server that needs
   * authorization parks in AUTH_REQUIRED rather than failing, so it can be
   * connected later once the user authenticates.
   */
  async reloadUserMcpServers(
    servers: readonly McpServerRegistration[],
    signal?: AbortSignal,
    /** Only these pool ids are awaited; the rest connect in the background. */
    waitFor?: ReadonlySet<string>,
    /** Ownership is complete; only these keys may start/restart a connection. */
    connectOnly?: ReadonlySet<string>,
  ): Promise<readonly McpUserServerLoadResult[]> {
    this.userRegistrations = servers;
    const startedAt = Date.now();
    const names = servers.map((server) => server.key.name);
    runLogger.log(
      `[mcp-manager] user MCP config loading count=${servers.length}${
        names.length > 0 ? ` names=${names.join(',')}` : ''
      }${waitFor === undefined ? '' : ` waitFor=${waitFor.size}`}`,
    );
    const uniqueServers = this.filterDuplicateStdioMcpServers(servers);
    const activeIds = new Set(
      uniqueServers.map((server) => mcpServerKeyId(server.key)),
    );
    for (const [id, attempt] of this.userAttempts) {
      const next = uniqueServers.find(
        (server) => mcpServerKeyId(server.key) === id,
      );
      if (next && registrationsEqual(next, attempt.registration)) continue;
      attempt.controller.abort();
      this.userAttempts.delete(id);
    }
    const connecting = uniqueServers.filter(
      (server) =>
        connectOnly === undefined ||
        connectOnly.has(mcpServerKeyId(server.key)),
    );
    const work = connecting.map(
      async (server): Promise<McpUserServerLoadResult> => {
        const serverStartedAt = Date.now();
        const existing = this.clients.get(mcpServerKeyId(server.key));
        let outcome: McpConnectionOutcome = 'failed';
        try {
          const id = mcpServerKeyId(server.key);
          let attempt = this.userAttempts.get(id);
          if (!attempt) {
            attempt = {
              controller: new AbortController(),
              registration: server,
            };
            this.userAttempts.set(id, attempt);
          }
          const connectionSignal = signal
            ? AbortSignal.any([signal, attempt.controller.signal])
            : attempt.controller.signal;
          const entry = await this.ensureConnected(
            server,
            true,
            connectionSignal,
          );
          if (entry.client.getStatus() === MCPServerStatus.CONNECTED) {
            outcome = 'connected';
          } else if (
            entry.client.getStatus() === MCPServerStatus.AUTH_REQUIRED
          ) {
            outcome = 'auth_required';
          }
        } catch (error) {
          this.emitDiagnostic(
            'error',
            `Failed to prewarm MCP server '${server.key.name}'`,
            error,
            server.key.name,
          );
        }
        const result: McpUserServerLoadResult = {
          name: server.key.name,
          transport: inferMcpTransportTelemetryType(server.config),
          durationMs: Date.now() - serverStartedAt,
          outcome,
          connectionCreated: existing === undefined,
        };
        runLogger.log(
          `[mcp-manager] user MCP server initialized name=${result.name} transport=${result.transport} status=${result.outcome} durationMs=${result.durationMs}`,
        );
        return result;
      },
    );
    for (const [id, entry] of this.clients) {
      if (!entry.userLevel || activeIds.has(id)) continue;
      entry.userLevel = false;
      if (entry.refCount > 0) continue;
      this.clients.delete(id);
      const closing = entry.client.disconnect().catch(() => {});
      // Begin closing immediately, but the next connection of this key must
      // wait for it. Other keys and ownership updates remain independent.
      void this.runInitializationExclusive(id, () => closing).catch(() => {});
    }
    const outcomes: McpUserServerLoadResult[] = [];
    const awaited: Array<Promise<void>> = [];
    for (const [index, promise] of work.entries()) {
      const id = mcpServerKeyId(connecting[index]!.key);
      if (waitFor !== undefined && !waitFor.has(id)) {
        void promise.catch(() => {});
        continue;
      }
      awaited.push(
        promise.then((result) => {
          outcomes.push(result);
        }),
      );
    }
    await Promise.all(awaited);
    const count = (status: McpConnectionOutcome) =>
      countOutcome(outcomes, status);
    runLogger.log(
      `[mcp-manager] user MCP config loaded count=${outcomes.length} connected=${count('connected')} authRequired=${count('auth_required')} failed=${count('failed')} durationMs=${Date.now() - startedAt}`,
    );
    return outcomes;
  }

  /**
   * A session starts using these servers. Connects any not yet pooled and
   * refcounts them so a connection outlives a single session that shares it.
   */
  async registerMcpServers(
    sessionId: string,
    servers: readonly McpServerRegistration[],
    allowAuthentication = true,
    options: {
      /**
       * The session still owns this key. A shared connection attempt can settle
       * after the session closed or the plugin was disabled; its late result
       * must not recreate the binding or bump the refcount.
       */
      readonly isCurrent?: (key: McpServerKey) => boolean;
      /** Cancel this registration without cancelling other owners' waits. */
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<McpRegistrationStats> {
    const startedAt = Date.now();
    if (options.signal?.aborted) {
      return { serverCount: 0, newConnectionCount: 0, reusedConnectionCount: 0 };
    }
    runLogger.log(
      `[mcp-manager] session register started session=${sessionId} servers=${servers.length}`,
    );
    let registered = this.sessionRegistry.get(sessionId);
    if (!registered) {
      registered = new Set<string>();
      this.sessionRegistry.set(sessionId, registered);
    }
    const owned = registered;
    const uniqueServers = this.filterDuplicateStdioMcpServers(servers);
    let newConnectionCount = 0;
    let reusedConnectionCount = 0;
    // Connections are independent; starting them together keeps one slow
    // server from delaying the rest. Per-key initialization is single-flight,
    // so a server another session is already connecting is awaited, not dialed
    // twice.
    await Promise.all(
      uniqueServers.map(async (server) => {
        if (options.signal?.aborted) return;
        const id = mcpServerKeyId(server.key);
        let pending = this.pendingRegistrations.get(id);
        if (!pending) {
          pending = { waiters: 0, controller: new AbortController() };
          this.pendingRegistrations.set(id, pending);
        }
        pending.waiters += 1;
        const serverStartedAt = Date.now();
        const existing = this.clients.get(id);
        const reused = existing?.client.isConnected() === true;
        try {
          const entry = await awaitWithAbort(
            this.ensureConnected(
              server,
              false,
              pending.controller.signal,
              allowAuthentication,
            ),
            options.signal,
          );
          if (
            options.signal?.aborted ||
            (options.isCurrent && !options.isCurrent(server.key)) ||
            this.sessionRegistry.get(sessionId) !== owned
          ) {
            runLogger.log(
              `[mcp-manager] session server registration skipped session=${sessionId} name=${server.key.name} reason=session-revoked durationMs=${Date.now() - serverStartedAt}`,
            );
            return;
          }
          if (!owned.has(id)) {
            entry.refCount += 1;
            owned.add(id);
          }
          if (entry.client.isConnected()) {
            if (reused) reusedConnectionCount += 1;
            else newConnectionCount += 1;
          }
          runLogger.log(
            `[mcp-manager] session server registered session=${sessionId} name=${server.key.name} transport=${inferMcpTransportTelemetryType(server.config)} status=${entry.client.getStatus()} reused=${reused} durationMs=${Date.now() - serverStartedAt}`,
          );
        } catch (error) {
          if (options.signal?.aborted) return;
          this.emitDiagnostic(
            'error',
            `Failed to register MCP server '${server.key.name}'`,
            error,
            server.key.name,
          );
          runLogger.log(
            `[mcp-manager] session server registration failed session=${sessionId} name=${server.key.name} transport=${inferMcpTransportTelemetryType(server.config)} durationMs=${Date.now() - serverStartedAt}`,
          );
        } finally {
          pending.waiters -= 1;
          if (pending.waiters === 0) {
            this.pendingRegistrations.delete(id);
            const entry = this.clients.get(id);
            const attempt = this.connectAttempts.get(id);
            if (
              !entry?.userLevel &&
              !entry?.refCount &&
              attempt?.signal === pending.controller.signal
            ) {
              this.connectAttempts.delete(id);
              pending.controller.abort();
            }
            await this.closeUnused(id);
          }
        }
      }),
    );
    runLogger.log(
      `[mcp-manager] session register completed session=${sessionId} servers=${servers.length} newConnections=${newConnectionCount} reusedConnections=${reusedConnectionCount} durationMs=${Date.now() - startedAt}`,
    );
    return {
      serverCount: servers.length,
      newConnectionCount,
      reusedConnectionCount,
    };
  }

  /** A session stops using these servers; disconnects any it was the last to hold. */
  async unregisterMcpServers(
    sessionId: string,
    keys: readonly McpServerKey[],
  ): Promise<void> {
    const startedAt = Date.now();
    runLogger.log(
      `[mcp-manager] session unregister started session=${sessionId} servers=${keys.length}`,
    );
    const registered = this.sessionRegistry.get(sessionId);
    if (!registered) {
      runLogger.log(
        `[mcp-manager] session unregister skipped session=${sessionId} reason=not-registered durationMs=${Date.now() - startedAt}`,
      );
      return;
    }
    for (const key of keys) {
      const id = mcpServerKeyId(key);
      if (!registered.delete(id)) continue;
      await this.releaseSubscriberResources(id, `session:${sessionId}`);
      await this.release(id);
    }
    if (registered.size === 0) this.sessionRegistry.delete(sessionId);
    runLogger.log(
      `[mcp-manager] session unregister completed session=${sessionId} servers=${keys.length} remaining=${registered.size} durationMs=${Date.now() - startedAt}`,
    );
  }

  /** A session ends: release everything it registered. */
  async unregisterSession(sessionId: string): Promise<void> {
    const startedAt = Date.now();
    const registered = this.sessionRegistry.get(sessionId);
    if (!registered) {
      runLogger.log(
        `[mcp-manager] session unregister-all skipped session=${sessionId} reason=not-registered`,
      );
      return;
    }
    const ids = [...registered];
    runLogger.log(
      `[mcp-manager] session unregister-all started session=${sessionId} servers=${ids.length}`,
    );
    this.sessionRegistry.delete(sessionId);
    for (const id of ids) {
      await this.releaseSubscriberResources(id, `session:${sessionId}`);
      await this.release(id);
    }
    runLogger.log(
      `[mcp-manager] session unregister-all completed session=${sessionId} servers=${ids.length} durationMs=${Date.now() - startedAt}`,
    );
  }

  // ── session-facing catalog access ────────────────────────────────────────

  async discoverTools(
    sessionId: string,
  ): Promise<readonly DiscoveredMCPTool[]> {
    const tools: DiscoveredMCPTool[] = [];
    for (const client of this.sessionClients(sessionId)) {
      tools.push(...client.getDiscoveredTools());
    }
    return tools;
  }

  async discoverPrompts(
    sessionId: string,
  ): Promise<readonly DiscoveredMCPPrompt[]> {
    const prompts: DiscoveredMCPPrompt[] = [];
    for (const client of this.sessionClients(sessionId)) {
      prompts.push(...client.getDiscoveredPrompts());
    }
    return prompts;
  }

  async discoverResources(sessionId: string): Promise<readonly Resource[]> {
    const resources: Resource[] = [];
    for (const client of this.sessionClients(sessionId)) {
      resources.push(...client.getDiscoveredResources());
    }
    return resources;
  }

  async getPrompt(
    serverKey: McpServerKey,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<GetPromptResult> {
    return this.requireClient(serverKey).getPrompt(name, args);
  }

  /** Replaces one session's request `_meta` snapshot; undefined clears it. */
  setSessionRequestMeta(
    sessionId: string,
    meta: Record<string, unknown> | undefined,
  ): void {
    if (meta && Object.keys(meta).length > 0) {
      this.sessionRequestMeta.set(sessionId, meta);
    } else {
      this.sessionRequestMeta.delete(sessionId);
    }
  }

  /**
   * Host client capabilities for the initialize handshake. Set before
   * `init()` so the startup prewarm uses the same capabilities.
   */
  setMcpClientCapabilities(
    capabilities: Record<string, unknown> | undefined,
  ): void {
    this.mcpClientCapabilities = capabilities;
  }

  private requestMetaForActiveSession(): Record<string, unknown> | undefined {
    const sessionId = mcpModelContext.getStore()?.sessionId;
    return sessionId ? this.sessionRequestMeta.get(sessionId) : undefined;
  }

  async readResource(
    serverKey: McpServerKey,
    uri: string,
    options?: { signal?: AbortSignal; requestMeta?: Record<string, unknown> },
  ): Promise<ReadResourceResult> {
    return this.requireClient(serverKey).getResource(uri, options);
  }

  async subscribeResource(
    serverKey: McpServerKey,
    uri: string,
    subscriberId = 'default',
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    const client = this.requireClient(serverKey);
    options?.signal?.throwIfAborted();
    const id = mcpServerKeyId(serverKey);
    const byUri = this.resourceSubscriptions.get(id);
    const existing = byUri?.get(uri);
    const wasSubscribed = (existing?.size ?? 0) > 0;
    if (!wasSubscribed) {
      await client.subscribeResource(uri, options);
    }
    let uriMap = this.resourceSubscriptions.get(id);
    if (!uriMap) {
      uriMap = new Map();
      this.resourceSubscriptions.set(id, uriMap);
    }
    let subscribers = uriMap.get(uri);
    if (!subscribers) {
      subscribers = new Set();
      uriMap.set(uri, subscribers);
    }
    subscribers.add(subscriberId);
  }

  async unsubscribeResource(
    serverKey: McpServerKey,
    uri: string,
    subscriberId = 'default',
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    const client = this.requireClient(serverKey);
    options?.signal?.throwIfAborted();
    const id = mcpServerKeyId(serverKey);
    const byUri = this.resourceSubscriptions.get(id);
    const subscribers = byUri?.get(uri);
    if (subscribers) {
      subscribers.delete(subscriberId);
      if (subscribers.size > 0) {
        return;
      }
      byUri!.delete(uri);
      if (byUri!.size === 0) {
        this.resourceSubscriptions.delete(id);
      }
    }
    await client.unsubscribeResource(uri, options);
  }

  async dispose(): Promise<void> {
    const startedAt = Date.now();
    const count = this.clients.size;
    runLogger.log(`[mcp-manager] dispose started clients=${count}`);
    this.shutdown.abort();
    for (const attempt of this.userAttempts.values())
      attempt.controller.abort();
    this.userAttempts.clear();
    for (const pending of this.pendingRegistrations.values())
      pending.controller.abort();
    this.pendingRegistrations.clear();
    await this.initPromise?.catch(() => {});
    await this.prewarmPromise?.catch(() => {});
    const entries = [...this.clients.values()];
    this.clients.clear();
    this.sessionRegistry.clear();
    this.resourceSubscriptions.clear();
    this.listeners.clear();
    await Promise.all(
      entries.map((entry) => entry.client.disconnect().catch(() => {})),
    );
    runLogger.log(
      `[mcp-manager] dispose completed clients=${count} durationMs=${Date.now() - startedAt}`,
    );
    stopStdioOrphanGuard();
  }

  /** In-flight connection and discovery, without starting or retrying it. */
  getPendingDiscovery(key: McpServerKey): Promise<unknown> | undefined {
    return this.initializationLocks.get(mcpServerKeyId(key));
  }

  // ── internals ────────────────────────────────────────────────────────────

  private *sessionClients(sessionId: string): Generator<McpClient> {
    const registered = this.sessionRegistry.get(sessionId);
    if (!registered) return;
    for (const id of registered) {
      const entry = this.clients.get(id);
      if (entry) yield entry.client;
    }
  }

  private requireClient(serverKey: McpServerKey): McpClient {
    const client = this.getClient(serverKey);
    if (!client) {
      throw new Error(
        `MCP server '${serverKey.name}' (${serverKey.source}) is not in the pool`,
      );
    }
    return client;
  }

  private async releaseSubscriberResources(
    id: string,
    subscriberId: string,
  ): Promise<void> {
    const byUri = this.resourceSubscriptions.get(id);
    if (!byUri) return;
    const entry = this.clients.get(id);
    const staysAlive =
      entry !== undefined &&
      entry.client.isConnected() &&
      (entry.refCount > 1 ||
        entry.userLevel ||
        this.pendingRegistrations.has(id));
    for (const [uri, subscribers] of [...byUri.entries()]) {
      if (!subscribers.delete(subscriberId)) continue;
      if (subscribers.size > 0) continue;
      byUri.delete(uri);
      if (staysAlive) {
        await entry.client.unsubscribeResource(uri).catch(() => {});
      }
    }
    if (byUri.size === 0) {
      this.resourceSubscriptions.delete(id);
    }
  }

  private async release(id: string): Promise<void> {
    const entry = this.clients.get(id);
    if (!entry) return;
    entry.refCount = Math.max(0, entry.refCount - 1);
    await this.closeUnused(id);
  }

  private async closeUnused(id: string): Promise<void> {
    const entry = this.clients.get(id);
    if (
      !entry || entry.refCount > 0 || entry.userLevel ||
      this.pendingRegistrations.has(id)
    ) return;
    this.clients.delete(id);
    this.resourceSubscriptions.delete(id);
    const closing = entry.client.disconnect().catch((error: unknown) => {
      runLogger.debug(
        `[mcp-manager] disconnect failed for '${entry.key.name}': ${getMcpErrorMessage(error)}`,
      );
    });
    // This key must finish closing before a new owner starts another transport.
    void this.runInitializationExclusive(id, () => closing).catch(() => {});
    await closing;
  }

  /**
   * Serializes initialization per server key. The first caller dials; later
   * callers wait for that attempt and then observe its result (usually a
   * CONNECTED client), so the same McpClient is never connected or discovered
   * twice concurrently.
   */
  private runInitializationExclusive<T>(
    id: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.initializationLocks.get(id) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    this.initializationLocks.set(id, run);
    void run
      .finally(() => {
        if (this.initializationLocks.get(id) === run) {
          this.initializationLocks.delete(id);
        }
      })
      .catch(() => {});
    return run;
  }

  protected createMcpClient(init: McpClientInit): McpClient {
    return new McpClient(init);
  }

  private createPoolEntry(
    registration: McpServerRegistration,
    userLevel: boolean,
    refCount = 0,
  ): PoolEntry {
    const client = this.createMcpClient({
      serverKey: registration.key,
      serverName: registration.key.name,
      serverConfig: registration.config,
      clientVersion: this.clientVersion,
      debugMode: this.debugMode,
      hostContext: this.buildHostContext(registration),
      poolShutdownSignal: this.shutdown.signal,
      elicitationHandler: registration.elicitationHandler,
      callMetadataProvider: this.callMetadataProvider,
      requestMetaProvider: () => this.requestMetaForActiveSession(),
      listener: (event) =>
        this.getClient(registration.key) === client
          ? this.fanOut(registration.key, event)
          : Promise.resolve(),
    });
    return {
      client,
      key: registration.key,
      registration,
      userLevel,
      refCount,
    };
  }

  private ensureConnected(
    registration: McpServerRegistration,
    userLevel: boolean,
    signal?: AbortSignal,
    allowAuthentication = !userLevel,
  ): Promise<PoolEntry> {
    const id = mcpServerKeyId(registration.key);
    const inFlight = this.connectAttempts.get(id);
    if (inFlight) {
      runLogger.log(
        `[mcp-manager] initialization joined name=${registration.key.name} status=${this.getStatus(registration.key)}`,
      );
      return this.joinConnectAttempt(
        id,
        inFlight,
        registration,
        signal,
        allowAuthentication,
      );
    }
    const attempt = this.runInitializationExclusive(id, () =>
      this.ensureConnectedLocked(
        registration,
        userLevel,
        signal,
        allowAuthentication,
      ),
    );
    this.connectAttempts.set(id, {
      promise: attempt,
      allowAuthentication,
      ...(signal ? { signal } : {}),
    });
    void attempt
      .finally(() => {
        if (this.connectAttempts.get(id)?.promise === attempt) {
          this.connectAttempts.delete(id);
        }
      })
      .catch(() => {});
    return attempt;
  }

  /**
   * Waits for the attempt another caller already started. A queued registration
   * observes that attempt's outcome instead of dialing again after it fails.
   * Only a prewarm attempt that parked on AUTH_REQUIRED escalates: a session
   * that may authenticate gets one explicit follow-up, as before.
   */
  private async joinConnectAttempt(
    id: string,
    attempt: {
      readonly promise: Promise<PoolEntry>;
      readonly allowAuthentication: boolean;
    },
    registration: McpServerRegistration,
    signal: AbortSignal | undefined,
    allowAuthentication: boolean,
  ): Promise<PoolEntry> {
    const entry = await awaitWithAbort(attempt.promise, signal);
    if (
      allowAuthentication &&
      !attempt.allowAuthentication &&
      entry.client.getStatus() === MCPServerStatus.AUTH_REQUIRED
    ) {
      return this.runInitializationExclusive(id, () =>
        this.ensureConnectedLocked(
          registration,
          false,
          signal,
          allowAuthentication,
        ),
      );
    }
    return entry;
  }

  private async ensureConnectedLocked(
    registration: McpServerRegistration,
    userLevel: boolean,
    signal: AbortSignal | undefined,
    allowAuthentication: boolean,
  ): Promise<PoolEntry> {
    signal?.throwIfAborted();
    const id = mcpServerKeyId(registration.key);
    let entry = this.clients.get(id);
    if (this.shutdown.signal.aborted) {
      // A session registration can be queued behind the prewarm lock and run
      // after shutdown aborts the prewarm. Do not start another transport; the
      // pooled entry (if any) is disconnected by dispose().
      if (entry) return entry;
      throw new Error('McpManager is shutting down');
    }
    if (entry && !registrationsEqual(entry.registration, registration)) {
      await entry.client.disconnect().catch(() => {});
      signal?.throwIfAborted();
      entry = this.createPoolEntry(
        registration,
        entry.userLevel || userLevel,
        entry.refCount,
      );
      this.clients.set(id, entry);
    } else if (!entry) {
      entry = this.createPoolEntry(registration, userLevel);
      this.clients.set(id, entry);
    } else if (userLevel) {
      entry.userLevel = true;
    }

    const client = entry.client;
    // A prewarm parks AUTH_REQUIRED instead of running the interactive flow.
    // A session registration is an explicit request to finish authentication,
    // so reset the parked client and reconnect with auth enabled.
    if (
      client.getStatus() === MCPServerStatus.AUTH_REQUIRED &&
      allowAuthentication
    ) {
      await client.disconnect().catch(() => {});
    }
    signal?.throwIfAborted();
    if (client.getStatus() === MCPServerStatus.AUTH_REQUIRED) {
      // Parking on authorization is not a connectivity failure.
      this.connectFailures.delete(id);
    }
    if (client.getStatus() !== MCPServerStatus.DISCONNECTED) return entry;

    const deferral = this.connectRetryDeferral(registration);
    if (deferral) {
      runLogger.log(
        deferral.kind === 'stdio-failed'
          ? `[mcp-manager] connect deferred name=${registration.key.name} reason=stdio-failed`
          : `[mcp-manager] connect deferred name=${registration.key.name} reason=backoff retryInMs=${deferral.remainingMs}`,
      );
      return entry;
    }

    const connector = this.connectorFor(registration);
    if (!connector) {
      const transportType = resolveMcpTransportType(registration.config);
      this.emitDiagnostic(
        'error',
        transportType
          ? `No connector registered for '${transportType}' MCP server '${registration.key.name}'`
          : `MCP server '${registration.key.name}' has no transport to connect`,
        undefined,
        registration.key.name,
      );
      return entry;
    }

    const connectStartedAt = Date.now();
    runLogger.log(
      `[mcp-manager] connect starting name=${registration.key.name} transport=${inferMcpTransportTelemetryType(registration.config)} userLevel=${userLevel} auth=${allowAuthentication} status=${client.getStatus()}`,
    );
    try {
      await client.connect(connector, {
        ...(signal ? { signal } : {}),
        allowAuthentication,
      });
    } catch (error) {
      runLogger.warn(
        `[mcp-manager] connect failed name=${registration.key.name} durationMs=${Date.now() - connectStartedAt}`,
        error,
      );
      // A released or replaced connection, or a cancelled attempt, is not a
      // server failure: recording it would park the next owner of this key.
      if (
        !signal?.aborted &&
        !this.shutdown.signal.aborted &&
        this.clients.get(id) === entry
      ) {
        this.recordConnectFailure(registration, error);
      }
      this.emitDiagnostic(
        'error',
        `Failed to connect MCP server '${registration.key.name}'`,
        error,
        registration.key.name,
      );
      return entry;
    }
    this.connectFailures.delete(id);
    runLogger.log(
      `[mcp-manager] connect finished name=${registration.key.name} status=${client.getStatus()} durationMs=${Date.now() - connectStartedAt}`,
    );
    // A server needing auth parks in AUTH_REQUIRED (connect resolved without a
    // live socket); only discover when actually connected.
    if (this.clients.get(id) !== entry || signal?.aborted) return entry;
    if (client.getStatus() === MCPServerStatus.CONNECTED) {
      const discoverStartedAt = Date.now();
      try {
        await client.discover();
        if (this.clients.get(id) !== entry || signal?.aborted) return entry;
        await this.fanOut(registration.key, {
          type: 'tools',
          tools: client.getDiscoveredTools(),
        });
        await this.fanOut(registration.key, {
          type: 'prompts',
          prompts: client.getDiscoveredPrompts(),
        });
        await this.fanOut(registration.key, {
          type: 'resources',
          resources: client.getDiscoveredResources(),
        });
        runLogger.log(
          `[mcp-manager] discovery finished name=${registration.key.name} tools=${client.getDiscoveredTools().length} prompts=${client.getDiscoveredPrompts().length} resources=${client.getDiscoveredResources().length} durationMs=${Date.now() - discoverStartedAt}`,
        );
      } catch (error) {
        this.emitDiagnostic(
          'warning',
          `Discovery failed for MCP server '${registration.key.name}'`,
          error,
          registration.key.name,
        );
      }
    }
    return entry;
  }

  /**
   * Why a fresh dial must wait, if the pool already recorded a failure for the
   * same connection. Entry points re-tag the same config with `scope`, so the
   * comparison ignores that metadata; otherwise switching daemon ↔ session
   * looks like a config change, clears the record, and dials again.
   */
  private connectRetryDeferral(
    registration: McpServerRegistration,
  ):
    | { readonly kind: 'backoff'; readonly remainingMs: number }
    | { readonly kind: 'stdio-failed' }
    | undefined {
    const id = mcpServerKeyId(registration.key);
    const failure = this.connectFailures.get(id);
    if (!failure) return undefined;
    if (!connectionConfigsEqual(failure, registration)) {
      this.connectFailures.delete(id);
      return undefined;
    }
    if (failure.retryAt === undefined) return { kind: 'stdio-failed' };
    const remainingMs = failure.retryAt - Date.now();
    return remainingMs > 0 ? { kind: 'backoff', remainingMs } : undefined;
  }

  /**
   * A spawned server is never dialed again automatically: a failed handshake
   * already ended its child, and re-spawning on every reload is what reopens
   * third-party authorization pages. Only an explicit retry or a changed config
   * starts it again. Network transports keep the timed backoff, but only for
   * failures raised by the network layer; anything else needs a config change.
   */
  private recordConnectFailure(
    registration: McpServerRegistration,
    error: unknown,
  ): void {
    const id = mcpServerKeyId(registration.key);
    const failures = (this.connectFailures.get(id)?.failures ?? 0) + 1;
    const transportType = resolveMcpTransportType(registration.config);
    if (transportType === 'stdio' || transportType === 'xcode') {
      this.connectFailures.set(id, {
        failures,
        config: registration.config,
        rootsDir: registration.rootsDir,
      });
      runLogger.log(
        `[mcp-manager] connect parked name=${registration.key.name} failures=${failures} reason=stdio-failed`,
      );
      return;
    }
    if (transportType !== 'http' || !isNetworkConnectError(error)) {
      this.connectFailures.delete(id);
      return;
    }
    const delay = Math.min(
      CONNECT_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 4),
      CONNECT_RETRY_MAX_MS,
    );
    this.connectFailures.set(id, {
      failures,
      retryAt: Date.now() + delay,
      config: registration.config,
      rootsDir: registration.rootsDir,
    });
    runLogger.log(
      `[mcp-manager] connect backoff name=${registration.key.name} failures=${failures} retryInMs=${delay}`,
    );
  }

  private buildHostContext(
    registration: McpServerRegistration,
  ): McpClientContext {
    return new McpClientContext({
      sanitizationConfig: this.sanitizationConfig,
      emitDiagnostic: (severity, message, error, serverName) =>
        this.emitDiagnostic(severity, message, error, serverName),
      // Folder trust is enforced when a session registers non-dynamic servers,
      // before they reach the pool.
      isTrustedFolder: () => true,
      getRoots: () => [registration.rootsDir],
      getMcpClientCapabilities: () => this.mcpClientCapabilities,
    });
  }

  private emitDiagnostic(
    severity: 'info' | 'warning' | 'error',
    message: string,
    error?: unknown,
    serverName?: string,
  ): void {
    const suffix = serverName ? ` [${serverName}]` : '';
    if (severity === 'error') {
      runLogger.error(`[mcp-manager] ${message}${suffix}`, error);
    } else if (severity === 'warning') {
      runLogger.warn(`[mcp-manager] ${message}${suffix}`, error);
    } else {
      runLogger.log(`[mcp-manager] ${message}${suffix}`, error);
    }
  }

  private connectorFor(
    registration: McpServerRegistration,
  ): McpConnector | undefined {
    const transportType = resolveMcpTransportType(registration.config);
    const connector: McpConnector | undefined = registration.sdkBridge
      ? new SdkHostedMcpConnector(registration.sdkBridge)
      : transportType
        ? this.connectorMap.get(transportType)
        : undefined;
    if (!connector) return undefined;

    return withConnectorOverrides(connector, {
      progressReporter:
        connector.progressReporter ??
        new McpProgressTracker(registration.key.name),
    });
  }

  private async fanOut(
    serverKey: McpServerKey,
    event: McpClientEvent,
  ): Promise<void> {
    const current = this.getClient(serverKey);
    if (
      event.generation !== undefined &&
      current !== undefined &&
      event.generation !== current.getConnectGeneration()
    ) {
      return;
    }
    await Promise.all(
      [...this.listeners].map((listener) => {
        const previous = this.listenerQueues.get(listener) ?? Promise.resolve();
        const next = previous
          .catch(() => undefined)
          .then(() => listener(serverKey, event));
        this.listenerQueues.set(
          listener,
          next.catch(() => undefined),
        );
        return next.catch((error: unknown) => {
          runLogger.debug(
            `[mcp-manager] listener failed for '${serverKey.name}': ${getMcpErrorMessage(error)}`,
          );
        });
      }),
    );
  }
}
