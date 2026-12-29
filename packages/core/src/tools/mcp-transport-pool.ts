/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config, MCPServerConfig } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  hasNetworkTransport,
  MCPServerStatus,
  McpClient,
  type SendSdkMcpMessage,
} from './mcp-client.js';
import {
  defaultPoolEntryOptions,
  PoolEntry,
  type McpCallConnection,
  type PooledConnection,
  type PoolEntryOptions,
} from './mcp-pool-entry.js';
import { type ConnectionId } from './mcp-pool-events.js';
import {
  McpPoolReconnects,
  type PendingReconnect,
} from './mcp-pool-reconnects.js';
import { isAuthError } from './mcp-retry.js';
import {
  getMCPServerStatus,
  redactMcpServerError,
  updateMCPServerStatus,
} from './mcp-status.js';
import {
  connectionIdOf,
  isPoolable,
  mcpTransportOf,
  parseConnectionId,
  POOLED_TRANSPORTS_DEFAULT,
  type McpTransportKind,
} from './mcp-pool-key.js';
import {
  SessionMcpView,
  type SessionPromptRegistry,
  type SessionResourceRegistry,
  type SessionToolRegistry,
} from './session-mcp-view.js';
import { isMcpEventsActive } from '../mcp/events/register-event-tools.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { McpDirectClient } from './mcp-tool.js';
import type { ToolRegistry } from './tool-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import type { WorkspaceMcpBudget } from './mcp-workspace-budget.js';
import {
  discoveryTimeoutFor,
  runWithTimeout,
} from './mcp-discovery-timeout.js';
// same `BudgetExhaustedError` thrown by the
// per-session McpClientManager, re-used at the pool's acquire site
// so SDK consumers see the same error class regardless of which path
// (manager or pool) actually enforced the cap.
import { BudgetExhaustedError } from './mcp-client-manager.js';

const debugLogger = createDebugLogger('McpPool');

/**
 * Session-owned tool registry accepted by the pool: the `SessionMcpView`
 * contract plus the `mcpStatusIsolated` flag the unpooled `McpClient` reads.
 * Prompt/resource registries need only their `SessionMcpView` contract.
 */
type PoolSessionToolRegistry = SessionToolRegistry &
  Pick<ToolRegistry, 'mcpStatusIsolated'>;

interface PoolAcquireOptions {
  bundledGeneratedUi?: boolean;
  signal?: AbortSignal;
  reconnectOwner?: object;
  /** A resource reader can still use the transport after a listing failure. */
  needsResourceConnection?: () => boolean;
}

/**
 * Pool-wide configuration. Caller (typically `QwenAgent` in daemon
 * mode) supplies these from CLI flags + env vars.
 *
 * Per-entry tuning (drain, max idle, reconnect strategy) is resolved
 * from `defaultPoolEntryOptions(transport)` at entry creation; future
 * iterations may surface override knobs here.
 */
export interface McpTransportPoolOptions {
  /** Daemon-bound workspace context shared by all entries (single registration). */
  workspaceContext: WorkspaceContext;
  /** Debug logging flag forwarded to McpClient. */
  debugMode: boolean;
  /** SDK MCP message callback; per-session at the caller level — pool bypasses SDK MCP. */
  sendSdkMcpMessage?: SendSdkMcpMessage;
  /** Set of transport families that should share pool entries. Default {stdio, websocket}. */
  pooledTransports?: ReadonlySet<McpTransportKind>;
  /** Override drain grace (default 30s). */
  drainDelayMs?: number;
  /** Override per-entry options (rare; usually defaults are sufficient). */
  entryOptions?: (transport: McpTransportKind) => PoolEntryOptions;
  /**
   * optional workspace-scoped budget controller.
   * When present, each entry holds the slot of its server name from
   * the start of its spawn until it closes (refused →
   * `BudgetExhaustedError` after `recordRefusal`). Absent →
   * pool runs unbounded (the per-session `McpClientManager`'s budget
   * machinery is dormant in pool mode anyway, so absent here means
   * "no enforcement at all" — operators get this when
   * `--mcp-client-budget` was not configured).
   */
  budget?: WorkspaceMcpBudget;
}

/**
 * Workspace-scoped shared MCP transport pool.
 *
 * core: N ACP sessions on one daemon share one transport
 * per unique (serverName + fingerprint) tuple, instead of each
 * spawning their own MCP child process.
 *
 * See `docs/design/f2-mcp-transport-pool.md` for the full design.
 * Key public methods:
 *   - `acquire(name, cfg, sessionId)` — get or spawn entry, return a lease on it
 *   - `release(id, sessionId)` — drop the session's leases on one entry; pool starts drain when none is left
 *   - `releaseSession(sessionId)` — release every lease of the session and end its pending acquires
 *   - `restartByName(name, opts?)` — restart all entries (or one via entryIndex)
 *   - `drainAll(opts?)` — graceful + timeout-bounded shutdown for daemon close
 *
 * Lifecycle invariants:
 *   - Entries are eager: first `acquire` for a key spawns; subsequent acquires reuse
 *   - `spawnInFlight` dedupes concurrent acquires for the same key
 *   - An entry holds its budget slot until it closes; a failed spawn drops it
 *   - Acquiring registers nothing in the session; the lease's `project()` does
 *   - Drain timer cancelled on attach; restarted on last detach
 *   - `MAX_IDLE_MS` (5min default) hard cap survives drain/attach flap
 *   - Global `serverStatuses` Map written via aggregated status function
 */
export class McpTransportPool {
  private readonly entries = new Map<ConnectionId, PoolEntry>();
  private readonly unpooledIds = new Set<ConnectionId>();
  private readonly spawnInFlight = new Map<ConnectionId, InFlightSpawn>();
  /** Entries of spawns in flight; they count in the status of their name. */
  private readonly connecting = new Set<PoolEntry>();
  /** Every lease a session holds, for `releaseSession`. */
  private readonly sessionLeases = new Map<string, Set<PooledConnection>>();
  /** Aborts for the acquires a session is still waiting on. */
  private readonly sessionWaits = new Map<string, Set<AbortController>>();
  /** The entry behind an SDK client that tools call, also once it is closed. */
  private readonly entryOfClient = new WeakMap<McpDirectClient, PoolEntry>();
  /** What each entry reserved its budget slot with. */
  private readonly budgetHolders = new WeakMap<PoolEntry, object>();
  /**
   * Connection attempts and closes that are still running, including those
   * of entries the pool has already given up. `drainAll` waits for them.
   */
  private readonly settling = new Set<Promise<unknown>>();
  /** What the attempt of a per-session entry ended with: its error, if any. */
  private readonly attempts = new WeakMap<PoolEntry, Promise<unknown>>();
  // Another attempt changes neither missing access nor a full budget.
  private readonly reconnects = new McpPoolReconnects(
    (error) => error instanceof BudgetExhaustedError || isAuthError(error),
  );
  private readonly manualReconnects = new Map<
    string,
    { active: number; refused: Set<ConnectionId> }
  >();
  /**
   * Drain mutex: when `drainAll` is in progress, new
   * acquires reject so they don't latch onto entries that are about
   * to be force-closed. Cleared by `drainAll` only on successful
   * teardown — once set, a fresh pool is required for further work.
   */
  private draining = false;
  /**
   * Monotonic per-server-name index for `entryIndex`. Each
   * new entry for a name gets `nextIndexByName.get(name)++`; old
   * entries keep their assigned index even after newer ones appear
   * (so dashboards don't shuffle).
   */
  private readonly nextIndexByName = new Map<string, number>();
  private readonly opts: Required<
    Omit<McpTransportPoolOptions, 'sendSdkMcpMessage' | 'budget'>
  > & {
    sendSdkMcpMessage?: SendSdkMcpMessage;
    budget?: WorkspaceMcpBudget;
  };

  /**
   * @param cliConfig Daemon's bootstrap-session Config; used to call
   *   `client.discoverAndReturn(cliConfig)` during entry init. Per-
   *   session filtering / trust decoration happens later via
   *   `SessionMcpView`, not via this cliConfig.
   */
  constructor(
    private readonly cliConfig: Config,
    options: McpTransportPoolOptions,
  ) {
    this.opts = {
      workspaceContext: options.workspaceContext,
      debugMode: options.debugMode,
      sendSdkMcpMessage: options.sendSdkMcpMessage,
      pooledTransports: options.pooledTransports ?? POOLED_TRANSPORTS_DEFAULT,
      drainDelayMs: options.drainDelayMs ?? 30_000,
      entryOptions: options.entryOptions ?? defaultPoolEntryOptions,
      budget: options.budget,
    };
  }

  /**
   * expose the budget controller for snapshot
   * builders + status routes. Returns `undefined` when no budget was
   * configured at boot (operator omitted `--mcp-client-budget`).
   */
  getBudget(): WorkspaceMcpBudget | undefined {
    return this.opts.budget;
  }

  /** Reserve a slot for a pool entry or a session-owned client. */
  holdBudgetSlot(
    serverName: string,
    holder: object,
  ): 'reserved' | 'already_held' | 'refused' {
    const budget = this.opts.budget;
    if (!budget) return 'reserved';
    const reservation = budget.hold(serverName, holder);
    if (reservation === 'refused' && this.tryMakeRoomFor(serverName)) {
      return budget.hold(serverName, holder);
    }
    return reservation;
  }

  /** Reclaim idle slots if a new name would otherwise exceed the budget. */
  tryMakeRoomFor(serverName: string): boolean {
    const budget = this.opts.budget;
    const limit = budget?.getBudget();
    if (!budget?.wouldExceed(serverName) || limit === undefined) return true;
    const needed = budget.getReservedCount() - Math.ceil(limit) + 1;
    return this.closeIdleEntries(budget, needed);
  }

  /**
   * Acquire a lease on a pooled (or unpooled, if `cfg` is not poolable)
   * connection for `sessionId`. The caller ends it with `release()` on the
   * returned handle.
   *
   * Acquiring registers nothing in the session: the caller decides whether
   * the connection is still wanted and then calls `project()`. Each call
   * returns its own lease, also when the session already holds one on the
   * same entry.
   *
   * Concurrent acquires for the same `(name, cfg)` are deduped via
   * `spawnInFlight` so only one transport is created.
   *
   * @param sessionToolRegistry The acquiring session's ToolRegistry;
   *   `project()` registers the filtered tool snapshot into it.
   * @param sessionPromptRegistry Same for prompts.
   * @param sessionResourceRegistry Same for resources.
   * @param options.signal Aborting it ends the wait at once. A spawn nobody
   *   waits for any more is stopped.
   */
  async acquire(
    serverName: string,
    cfg: MCPServerConfig,
    sessionId: string,
    sessionToolRegistry: PoolSessionToolRegistry,
    sessionPromptRegistry: SessionPromptRegistry,
    sessionResourceRegistry: SessionResourceRegistry,
    options?: PoolAcquireOptions,
  ): Promise<PooledConnection> {
    if (this.draining) {
      throw new Error(
        `McpTransportPool is draining; refusing acquire for ${serverName} (session ${sessionId})`,
      );
    }
    if (options?.signal?.aborted) throw acquireAborted(serverName);
    const view = new SessionMcpView(
      sessionToolRegistry,
      sessionPromptRegistry,
      sessionResourceRegistry,
      sessionId,
      serverName,
      cfg,
    );

    // SDK MCP / non-pooled HTTP get a connection of their own.
    if (!isPoolable(cfg, this.opts.pooledTransports)) {
      return this.createUnpooledConnection(
        serverName,
        cfg,
        sessionId,
        sessionToolRegistry,
        sessionPromptRegistry,
        view,
        options,
      );
    }

    const id = connectionIdOf(serverName, cfg);
    const existing = this.entries.get(id);
    if (existing) {
      if (!existing.isTerminated()) {
        if (existing.catalogFailure && !options?.needsResourceConnection) {
          throw existing.catalogFailure.error;
        }
        return this.lease(existing, sessionId, view, options?.reconnectOwner);
      }
      // Terminal but not yet evicted by its own `onClosed` (the tail of
      // `forceShutdown` is async): evict now and spawn a fresh entry.
      this.evictEntry(id, existing);
      debugLogger.warn(
        `pool self-heal: evicted stale terminal entry ${id} ` +
          `(state='${existing.currentState}', serverName='${serverName}') ` +
          `before attach; spawning a fresh entry`,
      );
    }

    // Everything up to here is synchronous, so the budget check and the
    // registration in `spawnInFlight` cannot interleave with another acquire.
    let spawn = this.spawnInFlight.get(id);
    if (!spawn) {
      spawn = this.startSpawn(
        serverName,
        cfg,
        id,
        this.reserveSlot(serverName, cfg),
        options,
      );
    }
    const waited = spawn;
    waited.waiters += 1;
    const resourceReader = options?.needsResourceConnection;
    if (resourceReader) waited.resourceReaders.add(resourceReader);
    const wait = this.trackWait(sessionId, options?.signal);
    // Stop an abandoned spawn within the abort so the next request can use
    // its slot immediately. A published entry keeps its slot until eviction.
    const leave = () => {
      if (resourceReader) waited.resourceReaders.delete(resourceReader);
      waited.waiters -= 1;
      this.abandonSpawn(id, waited);
    };
    wait.signal.addEventListener('abort', leave, { once: true });
    let entry: PoolEntry;
    try {
      entry = await raceAbort(waited.promise, wait.signal, serverName);
    } catch (err) {
      if (!wait.signal.aborted) waited.waiters -= 1;
      throw err;
    } finally {
      if (resourceReader) waited.resourceReaders.delete(resourceReader);
      wait.done();
      wait.signal.removeEventListener('abort', leave);
    }
    if (wait.signal.aborted) throw acquireAborted(serverName);
    waited.waiters -= 1;
    if (this.entries.get(id) !== entry || entry.isTerminated()) {
      throw new Error(`PoolEntry ${id} torn down before attach`);
    }
    if (entry.catalogFailure && !resourceReader) {
      if (waited.waiters === 0) this.closeIfIdle(entry);
      throw entry.catalogFailure.error;
    }
    return this.lease(entry, sessionId, view, options?.reconnectOwner);
  }

  /**
   * Has `connect` called after a delay, and again until it resolves, the
   * attempts are used up or the caller cancels. Sessions that wait for the
   * same connection identity share the attempts.
   */
  reconnectLater(
    id: ConnectionId,
    cfg: MCPServerConfig,
    sessionId: string,
    connect: () => Promise<void>,
    owner?: object,
  ): PendingReconnect {
    const operation = this.manualReconnects.get(
      parseConnectionId(id).serverName,
    );
    if (operation?.refused.has(id)) return { waiting: false, cancel: () => {} };
    // Without a URL a configuration starts its command, whatever else it sets.
    const transport = hasNetworkTransport(cfg) ? mcpTransportOf(cfg) : 'stdio';
    return this.reconnects.add(
      id,
      this.opts.entryOptions(transport),
      sessionId,
      connect,
      owner,
    );
  }

  cancelReconnects(id: ConnectionId): void {
    this.manualReconnects
      .get(parseConnectionId(id).serverName)
      ?.refused.add(id);
    this.reconnects.cancel(id);
  }

  /** Keep a refusal in effect while the same Reconnect is reaching other sessions. */
  beginManualReconnect(serverName: string): () => void {
    const operation = this.manualReconnects.get(serverName) ?? {
      active: 0,
      refused: new Set<ConnectionId>(),
    };
    this.manualReconnects.set(serverName, operation);
    operation.active += 1;
    return () => {
      operation.active -= 1;
      if (operation.active === 0) this.manualReconnects.delete(serverName);
    };
  }

  /**
   * Drop every lease `sessionId` holds on `id`. Starts the drain grace
   * timer if that was the last lease. Idempotent on unknown id.
   */
  release(id: ConnectionId, sessionId: string): void {
    this.entries.get(id)?.detach(sessionId);
  }

  /**
   * Release everything `sessionId` holds and end the acquires and reconnects
   * it is still waiting on. The id itself stays usable: a session loaded
   * again under the same id acquires as usual.
   */
  releaseSession(sessionId: string): void {
    this.reconnects.releaseSession(sessionId);
    for (const wait of [...(this.sessionWaits.get(sessionId) ?? [])]) {
      wait.abort();
    }
    for (const lease of [...(this.sessionLeases.get(sessionId) ?? [])]) {
      lease.release();
    }
  }

  /**
   * Restart all pool entries matching `serverName`, or just the one
   * with `entryIndex` if specified. Runs in parallel via
   * `Promise.all` with per-entry try/catch (rejections never escape);
   * returns per-entry results so the caller can surface per-entry
   * success/failure (restart route). Note: the previous
   * docstring named `Promise.allSettled`, but the implementation
   * actually uses `Promise.all` — the per-entry try/catch makes
   * Promise.all safe but the docstring was misleading.
   */
  async restartByName(
    serverName: string,
    opts?: { entryIndex?: number },
  ): Promise<
    Array<{
      entryIndex: number;
      restarted: boolean;
      durationMs?: number;
      reason?: string;
    }>
  > {
    // defense-in-depth
    // gate matching `acquire()`'s `draining` check. Pre-fix
    // `restartByName` could call `entry.restart()` mid-`drainAll()`,
    // spawning a fresh subprocess via `client.connect()` that
    // wasn't in the entry snapshot drainAll captured — leak path.
    if (this.draining) return [];
    const matching = [...this.entries.values()].filter(
      (e) =>
        e.serverName === serverName &&
        (opts?.entryIndex === undefined || e.entryIndex === opts.entryIndex),
    );
    if (matching.length === 0) return [];
    const finish = this.beginManualReconnect(serverName);
    return Promise.all(
      matching.map(async (entry) => {
        const started = Date.now();
        try {
          // An entry that is still connecting has nothing to restart, and
          // a second connect on its client would outlive both. Its attempt
          // tells whether the server can be reached.
          if (entry.currentState === 'spawning') {
            const error = await this.attempts.get(entry);
            if (error) throw error;
          } else {
            await entry.restart();
            if (
              entry.getLocalStatus() === MCPServerStatus.CONNECTED &&
              !entry.catalogFailure
            ) {
              this.reconnects.connected(entry.transportId);
            }
          }
          //
          // re-arm the drain timer if the restarted entry has no
          // subscribers. `doRestart` unconditionally cancels both
          // `drainTimer` and `maxIdleTimer` at the top so the restart
          // can proceed atomically, but pre-fix the success
          // path never restored the drain lifecycle. If an operator
          // invokes `/workspace/mcp/<srv>/restart` on an idle entry
          // (refs=0, drain timer running), the entry transitioned back
          // to `'active'` and then sat forever with no subscribers
          // a leaked subprocess until the next restart or `drainAll`.
          // Re-arming here hands the lifecycle back to the standard
          // refs=0 → drain → close path. We do this at the pool level
          // rather than inside `entry.restart()` so the operator-
          // configured pool `drainDelayMs` is used instead of
          // `PoolEntry.opts.drainDelayMs` (which defaults to 30s and
          // is independent of the pool's setting).
          if (entry.leaseCount === 0 && !this.unpooledIds.has(entry.id)) {
            entry.startDrainTimer(this.opts.drainDelayMs);
          }
          return {
            entryIndex: entry.entryIndex,
            restarted: true,
            durationMs: Date.now() - started,
          };
        } catch (err) {
          if (isAuthError(err)) this.cancelReconnects(entry.transportId);
          return {
            entryIndex: entry.entryIndex,
            restarted: false,
            reason: redactMcpServerError(
              entry.serverName,
              String(err instanceof Error ? err.message : err),
            ),
          };
        }
      }),
    ).finally(finish);
  }

  /**
   * The connection a tool call on `client` uses now. Undefined when `client`
   * is not of this pool, such as a server hosted by the session's client.
   */
  connectionOf(client: McpDirectClient): McpCallConnection | undefined {
    return this.entryOfClient.get(client)?.connection;
  }

  /**
   * Reconnect the entry a call failed on, for every session that shares it.
   * Joins a restart that is running and leaves a newer connection alone.
   * Returns whether the entry has a newer connection than `failed` now.
   */
  async reconnect(failed: McpCallConnection): Promise<boolean> {
    const { entry } = failed;
    if (entry.isTerminated()) return false;
    if (entry.connection !== failed && !entry.restarting) return true;
    const [result] = await this.restartByName(entry.serverName, {
      entryIndex: entry.entryIndex,
    });
    if (!result?.restarted) return false;
    // The restart joined may be the one that opened `failed`.
    return entry.connection !== failed || this.reconnect(failed);
  }

  // the pool-level
  // `onEntryEvent(id, listener)` subscriber API was removed since
  // it had zero callers — F4 (status stream route) was supposed to
  // consume it but isn't shipping in this PR. Sessions still
  // subscribe to entry events via `PooledConnection.on('event', ...)`
  // (used by `McpClientManager` for the `'failed'` evict path);
  // re-introduce the pool-level `onEntryEvent` API alongside its
  // first concrete F4 consumer.

  /**
   * Snapshot the pool's current state for the daemon's
   * `GET /workspace/mcp` status route. Returns a plain object so the
   * caller can serialize directly.
   *
   * `entryCount` per server name + `entrySummary` array
   * (opaque `entryIndex`, NOT raw fingerprint) for multi-entry name
   * collisions.
   */
  getSnapshot(): McpPoolSnapshot {
    const byName = new Map<
      string,
      {
        entryCount: number;
        liveTransports: Set<McpTransportKind>;
        allTransports: Set<McpTransportKind>;
        allBundledGeneratedUi: boolean;
        entrySummary: Array<{
          entryIndex: number;
          refs: number;
          status: MCPServerStatus;
        }>;
      }
    >();
    let total = 0;
    let subprocessCount = 0;
    for (const entry of this.entries.values()) {
      const status = entry.getLocalStatus();
      if (status === MCPServerStatus.CONNECTED) {
        total += 1;
        // only
        // count `stdio` toward `subprocessCount`. Websocket transports
        // dial a (potentially remote) MCP server over the network and
        // don't spawn a local OS child — including them inflates the
        // subprocess metric and misleads operators doing capacity
        // planning. Read transport via the new `entry.transportKind`
        // getter so `entry.cfg` (carrying secrets) stays encapsulated.
        if (entry.transportKind === 'stdio') {
          subprocessCount += 1;
        }
      }
      const row = byName.get(entry.serverName) ?? {
        entryCount: 0,
        liveTransports: new Set<McpTransportKind>(),
        allTransports: new Set<McpTransportKind>(),
        allBundledGeneratedUi: true,
        entrySummary: [],
      };
      row.entryCount += 1;
      row.allTransports.add(entry.transportKind);
      if (status === MCPServerStatus.CONNECTED) {
        row.liveTransports.add(entry.transportKind);
      }
      row.allBundledGeneratedUi =
        row.allBundledGeneratedUi && entry.bundledGeneratedUi === true;
      row.entrySummary.push({
        entryIndex: entry.entryIndex,
        refs: entry.refs.size,
        status,
      });
      byName.set(entry.serverName, row);
    }
    const outByName: McpPoolSnapshot['byName'] = {};
    for (const [name, row] of byName) {
      // Prefer live entries so a disconnected sibling of another
      // transport cannot make the live row's transport depend on
      // insertion order. Mixed transports collapse to 'unknown'.
      const kinds =
        row.liveTransports.size > 0 ? row.liveTransports : row.allTransports;
      const transport: McpTransportKind =
        kinds.size === 1 ? [...kinds][0] : 'unknown';
      outByName[name] = {
        entryCount: row.entryCount,
        transport,
        ...(row.allBundledGeneratedUi ? { bundledGeneratedUi: true } : {}),
        entrySummary: row.entrySummary,
      };
    }
    return {
      total,
      subprocessCount,
      byName: outByName,
    };
  }

  /**
   * Aggregate the local statuses of the entries in use that share `name`,
   * collapsing to a single MCPServerStatus per the "any-CONNECTED
   * wins" rule. Called by individual `PoolEntry` instances
   * via the callback wired in their constructor.
   */
  aggregateStatusByName(serverName: string): MCPServerStatus {
    let sawConnecting = false;
    for (const entry of [...this.entries.values(), ...this.connecting]) {
      if (entry.serverName !== serverName || !entry.speaksForName) continue;
      const s = entry.getLocalStatus();
      if (s === MCPServerStatus.CONNECTED) return MCPServerStatus.CONNECTED;
      if (s === MCPServerStatus.CONNECTING) sawConnecting = true;
    }
    return sawConnecting
      ? MCPServerStatus.CONNECTING
      : MCPServerStatus.DISCONNECTED;
  }

  /**
   * Make the process-wide status of `serverName` say what the connections
   * the pool still has for it say. The value is shared by every session, so
   * one that gives the server up, or a connection that was given up and
   * closes late, must not leave it reading "disconnected" while another
   * connection works. Returns false, and writes nothing, when the pool has
   * no connection for the name.
   */
  publishStatus(serverName: string): boolean {
    let held = false;
    for (const entry of [...this.entries.values(), ...this.connecting]) {
      if (
        entry.serverName === serverName &&
        entry.speaksForName &&
        !entry.isTerminated()
      ) {
        held = true;
      }
    }
    if (!held) return false;
    const status = this.aggregateStatusByName(serverName);
    if (getMCPServerStatus(serverName) !== status) {
      updateMCPServerStatus(serverName, status);
    }
    return true;
  }

  /**
   * Graceful (or force) shutdown of all entries. Used by `QwenAgent.close`.
   *
   * Returns `DrainResult` with counts for shutdown logging. Wall-clock
   * bounded by `timeoutMs` (default 10s); entries that fail to close
   * within budget are reported in `errors` and the pool nevertheless
   * clears its maps (caller is exiting the process).
   */
  async drainAll(opts?: {
    force?: boolean;
    timeoutMs?: number;
  }): Promise<DrainResult> {
    const timeoutMs = opts?.timeoutMs ?? 10_000;
    const force = opts?.force ?? false;

    // block new
    // acquires for the duration of drain. After this flag flips,
    // `acquire` rejects with a "draining" error so a session
    // attempting to attach mid-drain doesn't end up holding a handle
    // to an entry that's about to be force-closed.
    this.draining = true;
    this.reconnects.stop();
    const deadline = Date.now() + timeoutMs;

    // Wait for in-flight spawn promises to settle BEFORE taking the
    // entry snapshot, so a spawn that's about to call
    // `this.entries.set(id, entry)` doesn't sneak past `entries.clear()`
    // and leak. `Promise.allSettled` tolerates spawn rejection (the
    // failed entry simply won't appear in `this.entries`).
    //
    // the
    // `Promise.allSettled` wait was previously UNBOUNDED — a spawn
    // with a large `discoveryTimeoutMs` override (or a stuck spawn
    // running its own 30s default) would block daemon shutdown for
    // the full discovery timeout BEFORE `drainAll`'s 8-10s budget
    // even began, defeating the caller's shutdown deadline. Now the
    // in-flight wait races against the SAME `timeoutMs` budget; if
    // it doesn't settle, we proceed with whatever entries are
    // already in `this.entries` (the rest will be force-closed via
    // `clear()` below). Per-spawn timeouts bound individual
    // spawns; the race here is the safety net for misconfigured
    // overrides.
    // Nobody gets a connection any more: end every wait, which stops the
    // attempts nobody else waits for.
    for (const waits of [...this.sessionWaits.values()]) {
      for (const wait of [...waits]) wait.abort();
    }

    const trackedEntries = new Map<ConnectionId, PoolEntry>();
    const drained: number[] = [];
    const errors: Array<{
      entryIndex: number;
      serverName: string;
      error: string;
    }> = [];
    const shutdownPromises: Array<Promise<void>> = [];

    const startEntryShutdown = (entry: PoolEntry) => {
      if (trackedEntries.has(entry.id)) return;
      trackedEntries.set(entry.id, entry);
      shutdownPromises.push(
        entry
          .forceShutdown(force ? 'manual' : 'drain_timer')
          .then(() => {
            drained.push(entry.entryIndex);
          })
          .catch((err: unknown) => {
            errors.push({
              entryIndex: entry.entryIndex,
              serverName: entry.serverName,
              error: redactMcpServerError(
                entry.serverName,
                String(err instanceof Error ? err.message : err),
              ),
            });
          }),
      );
    };

    // Start shutdown for all currently-known entries BEFORE waiting on
    // `this.settling`, so a hung background close in `this.settling` cannot
    // starve healthy entries of the shared `timeoutMs` budget, and entries
    // whose drain_timer close is already in flight remain accounted for in
    // `DrainResult` even if they finish and evict themselves during the wait.
    for (const entry of [...this.entries.values()]) {
      startEntryShutdown(entry);
    }

    while (this.settling.size > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        debugLogger.warn(
          `drainAll: ${this.settling.size} connection attempt(s) or ` +
            `close(s) still running after ${timeoutMs}ms. ` +
            `Proceeding with drain.`,
        );
        break;
      }
      const spawnWait = Promise.allSettled([...this.settling]);
      let timedOut = false;
      let inflightTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        spawnWait.then(() => {
          if (inflightTimer) clearTimeout(inflightTimer);
        }),
        new Promise<void>((resolve) => {
          inflightTimer = setTimeout(() => {
            timedOut = true;
            debugLogger.warn(
              `drainAll: ${this.settling.size} connection attempt(s) or ` +
                `close(s) still running after ${timeoutMs}ms. ` +
                `Proceeding with drain.`,
            );
            resolve();
          }, remainingMs);
          inflightTimer.unref?.();
        }),
      ]);
      if (timedOut) break;
    }

    // Pick up any entry that was added to `this.entries` while waiting on
    // `this.settling` (deduped by id via `trackedEntries`).
    for (const entry of [...this.entries.values()]) {
      startEntryShutdown(entry);
    }

    // clear the timer
    // when the shutdown promises win the race (otherwise it stays
    // armed until natural fire — `unref` prevents process hang but
    // the timer object leaks). Snapshot `drained` / `errors` lengths
    // BEFORE returning so the caller doesn't receive a live
    // reference to mutating arrays (background `shutdownPromises`
    // can keep pushing if any settle after the timeout). The
    // `forced` count is computed via subtraction at the snapshot
    // moment and clamped to non-negative so a late settle pushing
    // into `drained` after the snapshot can't make `forced` go
    // negative.
    const remaining = deadline - Date.now();
    if (shutdownPromises.length > 0 && remaining > 0) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(shutdownPromises).then(() => {
          if (drainTimer) clearTimeout(drainTimer);
        }),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(() => resolve(), remaining);
          drainTimer.unref?.();
        }),
      ]);
    } else if (shutdownPromises.length > 0) {
      // Budget already exhausted (e.g. timeoutMs <= 0 or settling timed out):
      // yield a microtask so any already-resolved shutdown promises record
      // their completion without arming a new timer.
      await Promise.resolve();
    }
    const drainedCount = drained.length;
    const errorsCount = errors.length;
    const forced = Math.max(
      0,
      trackedEntries.size - drainedCount - errorsCount,
    );
    const errorsCopy = [...errors];
    this.entries.clear();
    this.unpooledIds.clear();
    this.sessionLeases.clear();
    this.spawnInFlight.clear();
    return {
      drained: drainedCount,
      forced,
      errors: errorsCopy,
    };
  }

  // ---------- internals ----------

  private track(work: Promise<unknown>): void {
    const tracked = work.catch(() => {});
    this.settling.add(tracked);
    void tracked.then(() => this.settling.delete(tracked));
  }

  /** Add a lease on `entry` for `sessionId` and index it. */
  private lease(
    entry: PoolEntry,
    sessionId: string,
    view: SessionMcpView,
    reconnectOwner?: object,
  ): PooledConnection {
    this.entryOfClient.set(entry.client.getDirectClient(), entry);
    const lease: PooledConnection = entry.attach(sessionId, view, {
      release: () => {
        const leases = this.sessionLeases.get(sessionId);
        leases?.delete(lease);
        if (leases?.size === 0) this.sessionLeases.delete(sessionId);
        this.closeIfIdle(entry);
      },
    });
    let leases = this.sessionLeases.get(sessionId);
    if (!leases) {
      leases = new Set();
      this.sessionLeases.set(sessionId, leases);
    }
    leases.add(lease);
    if (!entry.catalogFailure)
      this.reconnects.connected(entry.transportId, reconnectOwner);
    return lease;
  }

  /**
   * An unused entry closes if it is unpooled or its catalog failed. Other
   * pooled entries stay available for reuse during the drain grace.
   */
  private closeIfIdle(entry: PoolEntry): void {
    if (entry.isTerminated() || entry.leaseCount > 0) return;
    if (this.unpooledIds.has(entry.id) || entry.catalogFailure) {
      this.track(entry.forceShutdown('manual'));
      // Its slot is free from now on, not only once the disconnect is done.
      this.evictEntry(entry.id, entry);
    } else {
      entry.startDrainTimer(this.opts.drainDelayMs);
    }
  }

  /** Track one wait of `sessionId` so `releaseSession` can end it. */
  private trackWait(
    sessionId: string,
    signal: AbortSignal | undefined,
  ): { signal: AbortSignal; done: () => void } {
    const wait = new AbortController();
    const forward = () => wait.abort();
    signal?.addEventListener('abort', forward, { once: true });
    let waits = this.sessionWaits.get(sessionId);
    if (!waits) {
      waits = new Set();
      this.sessionWaits.set(sessionId, waits);
    }
    waits.add(wait);
    return {
      signal: wait.signal,
      done: () => {
        signal?.removeEventListener('abort', forward);
        waits.delete(wait);
        if (waits.size === 0 && this.sessionWaits.get(sessionId) === waits) {
          this.sessionWaits.delete(sessionId);
        }
      },
    };
  }

  /**
   * A waiter of `spawn` gave up. Stop the spawn when it was the last one;
   * if the spawn had already finished, the entry it produced may be idle.
   */
  private abandonSpawn(id: ConnectionId, spawn: InFlightSpawn): void {
    if (spawn.waiters > 0) return;
    if (spawn.entry) {
      if (this.entries.get(id) === spawn.entry) this.closeIfIdle(spawn.entry);
    } else if (this.spawnInFlight.get(id) === spawn) {
      this.spawnInFlight.delete(id);
      spawn.abort();
    }
  }

  /**
   * Reserve the budget slot of `serverName` for a connection about to be
   * created, and return the holder to drop when that connection is gone.
   * Throws `BudgetExhaustedError` when the cap is full.
   */
  private reserveSlot(
    serverName: string,
    cfg: MCPServerConfig,
  ): object | undefined {
    const budget = this.opts.budget;
    if (budget === undefined) return undefined;
    const holder = {};
    const reservation = this.holdBudgetSlot(serverName, holder);
    if (reservation === 'refused') {
      budget.recordRefusal(serverName, mcpTransportOf(cfg));
      throw new BudgetExhaustedError(
        serverName,
        budget.getBudget() ?? 0,
        budget.getReservedCount(),
      );
    }
    return holder;
  }

  /**
   * Reclaim just enough slots from names whose only holders are idle entries.
   */
  private closeIdleEntries(
    budget: WorkspaceMcpBudget,
    needed: number,
  ): boolean {
    const busy = new Set<string>();
    const idle = new Map<string, PoolEntry[]>();
    for (const id of this.spawnInFlight.keys()) {
      busy.add(parseConnectionId(id).serverName);
    }
    for (const entry of this.entries.values()) {
      if (entry.isTerminated()) continue;
      if (entry.currentState !== 'draining' || entry.leaseCount > 0) {
        busy.add(entry.serverName);
        continue;
      }
      const list = idle.get(entry.serverName) ?? [];
      list.push(entry);
      idle.set(entry.serverName, list);
    }
    const reclaimable: PoolEntry[][] = [];
    for (const [name, entries] of idle) {
      // A session-owned client of this name can keep its slot occupied even
      // when every pool entry of the name is idle.
      if (busy.has(name) || budget.getHolderCount(name) !== entries.length) {
        continue;
      }
      reclaimable.push(entries);
      if (reclaimable.length === needed) break;
    }
    if (reclaimable.length < needed) return false;
    for (const entries of reclaimable) {
      for (const entry of entries) {
        this.track(entry.forceShutdown('manual'));
        this.evictEntry(entry.id, entry);
      }
    }
    return true;
  }

  /**
   * Drop `entry` from the pool's maps and give up its budget slot. Safe to
   * call more than once and in any order with the entry's own `onClosed`:
   * the map is only touched while it still holds this very entry (the same
   * id can host a respawned one), and the slot is dropped by holder.
   */
  private evictEntry(id: ConnectionId, entry: PoolEntry): void {
    this.connecting.delete(entry);
    if (this.entries.get(id) === entry) {
      this.entries.delete(id);
      this.unpooledIds.delete(id);
    }
    const holder = this.budgetHolders.get(entry);
    if (holder) this.opts.budget?.drop(entry.serverName, holder);
    // The status of the name is written here, once, in the same step: a
    // connection that closes later has nothing more to say about it.
    if (entry.retire() && !this.publishStatus(entry.serverName)) {
      updateMCPServerStatus(entry.serverName, MCPServerStatus.DISCONNECTED);
    }
  }

  /** Start a pooled spawn and register it for acquires to wait on. */
  private startSpawn(
    serverName: string,
    cfg: MCPServerConfig,
    id: ConnectionId,
    holder: object | undefined,
    options?: { bundledGeneratedUi?: boolean },
  ): InFlightSpawn {
    const stop = new AbortController();
    const resourceReaders = new Set<() => boolean>();
    const spawn: InFlightSpawn = {
      waiters: 0,
      resourceReaders,
      abort: () => {
        stop.abort();
        // The slot is free at once; closing the client follows.
        if (holder) this.opts.budget?.drop(serverName, holder);
      },
      promise: this.spawnEntry(
        serverName,
        cfg,
        id,
        holder,
        stop.signal,
        () => [...resourceReaders].some((needsConnection) => needsConnection()),
        (entry) => {
          // The published entry owns the slot, even before waiters attach.
          spawn.entry = entry;
          this.entries.set(id, entry);
          this.spawnInFlight.delete(id);
        },
        options,
      ).finally(() => {
        if (this.spawnInFlight.get(id) === spawn) this.spawnInFlight.delete(id);
      }),
    };
    // Every waiter may have left before the spawn fails; the pool still
    // waits for it to close what it opened.
    this.track(spawn.promise);
    this.spawnInFlight.set(id, spawn);
    return spawn;
  }

  private async spawnEntry(
    serverName: string,
    cfg: MCPServerConfig,
    id: ConnectionId,
    holder: object | undefined,
    stop: AbortSignal,
    needsResourceConnection: () => boolean,
    publish: (entry: PoolEntry) => void,
    options?: { bundledGeneratedUi?: boolean },
  ): Promise<PoolEntry> {
    const entryIndex = this.allocateEntryIndex(serverName);
    const transport = mcpTransportOf(cfg);
    const entryOpts = this.opts.entryOptions(transport);

    const client = new McpClient(
      serverName,
      cfg,
      // The pool itself doesn't use the per-session registries — the
      // McpClient's `discoverAndReturn` (commit 1) is pure. Passing
      // placeholders that throw on use would catch any regression
      // where a pool path accidentally fell back to legacy `discover()`.
      poisonedToolRegistry(serverName, isMcpEventsActive(this.cliConfig)),
      poisonedPromptRegistry(serverName),
      this.opts.workspaceContext,
      this.opts.debugMode,
      this.opts.sendSdkMcpMessage,
      true,
    );

    // The callback resolves the entry at fire time: it does not exist yet
    // when the callback is built, and `evictEntry` needs it to tell this
    // entry from one respawned under the same id.
    const entryRef: { current: PoolEntry | undefined } = {
      current: undefined,
    };
    const onClosedForThisEntry = (closedId: ConnectionId) => {
      if (entryRef.current) this.evictEntry(closedId, entryRef.current);
    };
    const entry = new PoolEntry(
      id,
      serverName,
      entryIndex,
      cfg,
      client,
      this.cliConfig,
      entryOpts,
      onClosedForThisEntry,
      (name) => this.aggregateStatusByName(name),
      options?.bundledGeneratedUi === true,
      (work) => this.track(work),
    );
    entryRef.current = entry;
    if (holder) this.budgetHolders.set(entry, holder);
    this.connecting.add(entry);

    let handshake: Promise<unknown> | undefined;
    try {
      this.publishStatus(serverName);
      //
      // bound the `connect()` + `discoverAndReturn()` sequence with
      // a wall-clock timeout matching
      // `McpClientManager.runWithDiscoveryTimeout` (stdio default
      // 30s, remote 5s, per-server `discoveryTimeoutMs` override).
      // Pre-fix a hung server's connect/discover left
      // `spawnInFlight` unresolved forever — every session sharing
      // this `ConnectionId` waited indefinitely AND the budget slot
      // was never rolled back. The timeout's `reject` triggers the
      // catch path which forces shutdown + budget rollback.
      //
      // `entries.set(id, entry)` + `entry.markActive(...)` MUST
      // live OUTSIDE the timeout-wrapped IIFE. Previously they
      // were inside; if the
      // timeout fired, the catch removed the entry and
      // forceShutdown'd it, but the IIFE kept running. When
      // connect/discover settled later, the IIFE's late `entries.set`
      // re-inserted the deleted entry and `markActive` set
      // `state='active'` + `localStatus=CONNECTED` on a transport
      // that was already disconnected by forceShutdown → zombie
      // entry that subsequent `acquire`s would attach to. Moving
      // them out of the IIFE means the timeout's reject reaches
      // the catch BEFORE these state writes can happen; if the
      // background IIFE eventually settles, its return value is
      // discarded by the rejected `await runWithTimeout(...)`.
      const connecting = this.connectAndDiscover(
        entry,
        cfg,
        needsResourceConnection,
      );
      handshake = connecting;
      const snap = await raceAbort(connecting, stop, serverName);
      if (stop.aborted) throw acquireAborted(serverName);
      if (this.draining) {
        debugLogger.warn(
          `Spawn for ${id} completed while pool is draining; discarding entry`,
        );
        try {
          await entry.forceShutdown('manual');
        } catch {
          /* best effort — shutdown path already in progress */
        }
        throw new Error(`McpTransportPool is draining; discarded spawn ${id}`);
      }
      //
      // register the entry in `this.entries` BEFORE markActive's
      // updateGlobalStatus runs. Pre-fix the order was reversed,
      // and `aggregateStatusByName(serverName)` iterated `entries`
      // without finding the just-spawned entry → returned
      // DISCONNECTED → wrote that to the module-level map → my
      // status-change listener echoed it back as `localStatus =
      // DISCONNECTED`, defeating the CONNECTED state markActive
      // had just set. Setting first means the aggregator sees the
      // entry mid-`active` transition and returns CONNECTED.
      publish(entry);
      this.connecting.delete(entry);
      entry.markActive(snap.tools, snap.prompts, snap.resources);
      debugLogger.info(
        `Spawned pool entry ${id} (entryIndex=${entryIndex}, transport=${transport})`,
      );
      return entry;
    } catch (err) {
      debugLogger.error(
        `Failed to spawn pool entry for '${serverName}' ` +
          `(id=${id}, transport=${transport}): ${redactMcpServerError(serverName, String(err))}`,
      );
      // Don't leak the entry. McpClient self-flips status to
      // DISCONNECTED on discoverAndReturn error.
      // `entries.delete` is idempotent — covers the race where the
      // error came from `markActive` AFTER `entries.set` ran (rare;
      // markActive is mostly assignment + updateGlobalStatus, but
      // a listener could throw). Catches both pre- and post-set
      // failure modes uniformly.
      //
      // also call
      // `entry.forceShutdown('manual')` to remove the
      // `statusChangeListener` that the `PoolEntry` constructor
      // registered. Pre-fix every spawn failure leaked one listener
      // permanently — module-level `serverStatuses` notifications
      // would still fire on the orphan listener, slowly degrading
      // status-update latency over the daemon's lifetime. Wrap in
      // try/catch because the entry is in an inconsistent state
      // (state machine never reached `active`); errors are
      // non-actionable here.
      this.evictEntry(id, entry);
      await closeAttempt(entry, client, transport, handshake);
      throw err;
    }
  }

  private allocateEntryIndex(serverName: string): number {
    const next = this.nextIndexByName.get(serverName) ?? 0;
    this.nextIndexByName.set(serverName, next + 1);
    return next;
  }

  /**
   * Per-session connection for transports that bypass the pool (SDK
   * MCP, HTTP/SSE when not opt-in): a fresh `McpClient` that only this
   * acquire's lease uses, closed when the lease is released.
   *
   * Stored in `this.entries` with an `unpooled-*` id so shared lifecycle
   * methods (`drainAll`, budget accounting, and snapshots) can still reach
   * it even though it is never reused by another session.
   */
  private async createUnpooledConnection(
    serverName: string,
    cfg: MCPServerConfig,
    sessionId: string,
    sessionToolRegistry: PoolSessionToolRegistry,
    sessionPromptRegistry: SessionPromptRegistry,
    view: SessionMcpView,
    options?: PoolAcquireOptions,
  ): Promise<PooledConnection> {
    const holder = this.reserveSlot(serverName, cfg);
    const entryIndex = this.allocateEntryIndex(serverName);
    const id: ConnectionId =
      `${serverName}::unpooled-${entryIndex}` as ConnectionId;
    const transport = mcpTransportOf(cfg);
    const entryOpts = this.opts.entryOptions(transport);
    // The client only reads flags of the session registry (MCP Events,
    // status isolation); discovery below is pure and the lease's view is
    // the one place that registers.
    const client = new McpClient(
      serverName,
      cfg,
      sessionToolRegistry,
      sessionPromptRegistry,
      this.opts.workspaceContext,
      this.opts.debugMode,
      this.opts.sendSdkMcpMessage,
      true,
    );
    const entryRef: { current: PoolEntry | undefined } = {
      current: undefined,
    };
    const entry = new PoolEntry(
      id,
      serverName,
      entryIndex,
      cfg,
      client,
      this.cliConfig,
      entryOpts,
      (closedId) => {
        if (entryRef.current) this.evictEntry(closedId, entryRef.current);
      },
      // A per-session entry shares the status of its name with the other
      // connections of that name the pool has.
      (name) => this.aggregateStatusByName(name),
      options?.bundledGeneratedUi === true,
      (work) => this.track(work),
    );
    entryRef.current = entry;
    if (holder) this.budgetHolders.set(entry, holder);
    this.entries.set(id, entry);
    this.unpooledIds.add(id);
    // Until the attempt has connected, or has closed what it opened.
    let settled: (error?: unknown) => void = () => {};
    const attempt = new Promise<unknown>((resolve) => (settled = resolve));
    this.attempts.set(entry, attempt);
    this.track(attempt);

    const wait = this.trackWait(sessionId, options?.signal);
    // Gone from the pool and the budget within the abort itself.
    const leave = () => this.evictEntry(id, entry);
    wait.signal.addEventListener('abort', leave, { once: true });
    let handshake: Promise<unknown> | undefined;
    try {
      this.publishStatus(serverName);
      const connecting = this.connectAndDiscover(
        entry,
        cfg,
        options?.needsResourceConnection,
      );
      handshake = connecting;
      const snap = await raceAbort(connecting, wait.signal, serverName);
      if (wait.signal.aborted) throw acquireAborted(serverName);
      if (this.draining || entry.isTerminated()) {
        throw new Error(
          `McpTransportPool is draining or unpooled ${id} was cancelled`,
        );
      }
      entry.markActive(snap.tools, snap.prompts, snap.resources);
      // Status listeners run inside `markActive` and may give the server up.
      if (wait.signal.aborted) throw acquireAborted(serverName);
      settled();
      return this.lease(entry, sessionId, view, options?.reconnectOwner);
    } catch (err) {
      // `forceShutdown` also removes the status listener the entry's
      // constructor registered, and evicts the entry through `onClosed`.
      this.evictEntry(id, entry);
      const closed = closeAttempt(entry, client, transport, handshake).then(
        () => settled(err),
      );
      // Whoever gave the attempt up is told at once; nothing it holds
      // depends on the client having closed.
      if (!wait.signal.aborted) await closed;
      throw err;
    } finally {
      wait.done();
      wait.signal.removeEventListener('abort', leave);
    }
  }

  private async connectAndDiscover(
    entry: PoolEntry,
    cfg: MCPServerConfig,
    needsResourceConnection?: () => boolean,
  ) {
    const client = entry.client;
    const discoveryStartedAt = Date.now();
    const timeoutMs = discoveryTimeoutFor(cfg);
    let handshakeCompleted = false;
    try {
      return await runWithTimeout(
        (async () => {
          await client.connect();
          handshakeCompleted = true;
          // The session view applies catalog filters when the lease is projected.
          return client.discoverAndReturn(this.cliConfig, {
            applyConfigFilters: false,
            preserveStatusOnFailure: true,
            discoveryStartedAt,
          });
        })(),
        timeoutMs,
        `pool spawn for ${entry.id} (pool will roll back the spawn and free its budget slot)`,
      );
    } catch (error) {
      if (
        !handshakeCompleted ||
        !needsResourceConnection?.() ||
        client.getStatus() !== MCPServerStatus.CONNECTED
      ) {
        entry.recordError(error);
        throw error;
      }
      entry.catalogFailure = { error };
      return { tools: [], prompts: [], resources: [] };
    }
  }
}

/** A pooled spawn that acquires for the same connection id wait on. */
interface InFlightSpawn {
  promise: Promise<PoolEntry>;
  entry?: PoolEntry;
  resourceReaders: Set<() => boolean>;
  /** Acquires still waiting; the spawn is stopped when the last one leaves. */
  waiters: number;
  abort: () => void;
}

/**
 * Close whatever a failed or given-up attempt has opened or may still open.
 *
 * A local process is stopped at once. A remote server may already have
 * opened a session for a handshake that is still in flight, and only the
 * client that completes the handshake can end that session, so a remote
 * handshake runs to its end first, within its own timeout. In both cases the
 * client is closed (again) once the handshake has settled: a transport that
 * came into being after the first close must not be left to itself.
 */
async function closeAttempt(
  entry: PoolEntry,
  client: McpClient,
  transport: McpTransportKind,
  handshake: Promise<unknown> | undefined,
): Promise<void> {
  const close = async () => {
    try {
      await entry.forceShutdown('manual');
    } catch {
      /* best effort — entry never reached active state */
    }
    try {
      await client.disconnect();
    } catch {
      /* best effort */
    }
  };
  if (transport === 'stdio') await close();
  if (handshake) {
    await handshake.catch(() => {});
    await close();
  } else if (transport !== 'stdio') {
    await close();
  }
}

function acquireAborted(serverName: string): Error {
  const error = new Error(
    `MCP connection attempt for '${serverName}' was cancelled`,
  );
  error.name = 'AbortError';
  return error;
}

/** `promise`, or a rejection as soon as `signal` aborts. */
function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  serverName: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(acquireAborted(serverName));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Snapshot shape returned by `pool.getSnapshot()`. The wrapping
 * status route (commit 5) projects this into the existing
 * `GET /workspace/mcp` response with `scope: 'workspace'`.
 */
export interface McpPoolSnapshot {
  /** Total CONNECTED clients across all entries. */
  total: number;
  /**
   * Live local-subprocess count — stdio entries that are CONNECTED.
   * Websocket transports dial a (potentially remote) MCP server over
   * the network and don't spawn a local OS child, so they're
   * deliberately excluded.
   */
  subprocessCount: number;
  /** Per-server entry details. */
  byName: Record<
    string,
    {
      entryCount: number;
      transport?: McpTransportKind;
      /**
       * True only when every entry under this name was registered by the
       * bundled generated-ui provider.
       */
      bundledGeneratedUi?: boolean;
      entrySummary: Array<{
        entryIndex: number;
        refs: number;
        status: MCPServerStatus;
      }>;
    }
  >;
}

/**
 * Result of `pool.drainAll`. `forced` counts entries that didn't
 * close within the wall-clock budget — operator should investigate
 * the corresponding stderr logs.
 */
export interface DrainResult {
  drained: number;
  forced: number;
  errors: Array<{
    entryIndex: number;
    serverName: string;
    error: string;
  }>;
}

/**
 * A ToolRegistry stub that throws on any registration attempt. Used
 * inside the pool's `McpClient` instances so that any regression
 * where a pool entry accidentally falls back to legacy `discover()`
 * (which would write to these registries instead of returning a
 * snapshot) immediately surfaces as a loud error rather than
 * cross-contaminating sessions. `mcpEvents` decides whether the shared
 * connection declares MCP Events; each session still subscribes on its own.
 */
function poisonedToolRegistry(
  serverName: string,
  mcpEvents: boolean,
): ToolRegistry {
  return {
    mcpEvents,
    registerTool() {
      throw new Error(
        `Pool invariant violated: poisoned ToolRegistry for ${serverName} ` +
          'received registerTool. A pool path must use discoverAndReturn, not discover.',
      );
    },
  } as unknown as ToolRegistry;
}

function poisonedPromptRegistry(serverName: string): PromptRegistry {
  return {
    registerPrompt() {
      throw new Error(
        `Pool invariant violated: poisoned PromptRegistry for ${serverName} ` +
          'received registerPrompt. A pool path must use discoverAndReturn.',
      );
    },
  } as unknown as PromptRegistry;
}

// `runWithTimeout` + `discoveryTimeoutFor` moved to
// `mcp-discovery-timeout.ts` so `PoolEntry.doRestart`
// can share the same primitives without cross-module value imports.
