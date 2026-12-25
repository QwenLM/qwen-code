/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from '../config/config.js';
import { raceWithAbort } from '../utils/race-with-abort.js';
import type { PooledConnection } from './mcp-pool-entry.js';
import type { ConnectionId, PoolEvent } from './mcp-pool-events.js';
import { connectionIdOf } from './mcp-pool-key.js';
import type { PendingReconnect } from './mcp-pool-reconnects.js';
import { isAuthError } from './mcp-retry.js';
import type { McpTransportPool } from './mcp-transport-pool.js';

type AcquireArgs = Parameters<McpTransportPool['acquire']>;

/** How one request for a server ended. */
export type McpBindOutcome =
  | { status: 'connected'; connection: PooledConnection }
  /** A newer request for the same server name replaced this one. */
  | { status: 'superseded' }
  | { status: 'failed'; error: unknown };

export interface McpBindRequest {
  /**
   * Identifies the request: a later request for the name that asks for
   * something else gets a higher number. See {@link McpPoolBindings.isCurrent}.
   */
  generation: number;
  outcome: Promise<McpBindOutcome>;
}

interface Attempt {
  transportId: ConnectionId;
  /** The newest config asked for; applied when the attempt connects. */
  cfg: MCPServerConfig;
  abort: AbortController;
  request: McpBindRequest;
  readers: number;
  /** A failed catalog only leaves a lease for the reads that still need it. */
  resourceConnection?: PooledConnection;
}

interface Binding {
  generation: number;
  /** What the session asked for last, also when it has no connection to it. */
  target?: { id: ConnectionId; cfg: MCPServerConfig };
  connection?: PooledConnection;
  offEvents?: () => void;
  attempt?: Attempt;
  /** Set while the pool tries again to connect `target`. */
  reconnect?: PendingReconnect;
}

/**
 * What one session holds in the workspace MCP pool: per server name, at most
 * one connection or one attempt to get one.
 *
 * Callers say what the session wants for a name — `bind` a target or
 * `unbind` — and never apply a connection attempt's result themselves. A
 * request that asks for something else takes effect at once: the held
 * connection is released and the pending attempt is cancelled before the
 * call returns. An attempt that finishes after it was replaced only releases
 * what it acquired, so the order in which attempts finish cannot change what
 * the session ends up with.
 *
 * When a held connection is lost, the session still wants the server: the
 * pool connects it again later, until something else is asked for.
 */
export class McpPoolBindings {
  private readonly bindings = new Map<string, Binding>();
  private closed = false;

  /**
   * @param session The session id and registries passed to every acquire.
   * @param onChange Called when a name gains or loses its connection.
   * @param restore Binds a name to what the session's configuration says for
   *   it now, or does nothing when that is no pool server. Rejects when
   *   connecting failed.
   */
  constructor(
    private readonly pool: McpTransportPool,
    private readonly session: () => {
      sessionId: AcquireArgs[2];
      tools: AcquireArgs[3];
      prompts: AcquireArgs[4];
      resources: AcquireArgs[5];
    },
    private readonly onChange: () => void,
    private readonly restore: (name: string) => Promise<void>,
  ) {}

  get(name: string): PooledConnection | undefined {
    return this.bindings.get(name)?.connection;
  }

  /** The connections currently held, by server name. */
  connections(): Array<[string, PooledConnection]> {
    const held: Array<[string, PooledConnection]> = [];
    for (const [name, binding] of this.bindings) {
      if (binding.connection) held.push([name, binding.connection]);
    }
    return held;
  }

  /** What each name was last asked to connect to. */
  targets(): Array<[string, ConnectionId]> {
    const targets: Array<[string, ConnectionId]> = [];
    for (const [name, { target }] of this.bindings) {
      if (target) targets.push([name, target.id]);
    }
    return targets;
  }

  /** Whether no request for `name` has asked for something else since. */
  isCurrent(name: string, generation: number): boolean {
    return !this.closed && this.bindings.get(name)?.generation === generation;
  }

  /**
   * The session wants `name` connected as `cfg` describes. Keeps a held
   * connection to that target, joins a pending attempt for it, and otherwise
   * replaces whatever the name has with a new attempt.
   *
   * @param options.project Register the connection's tools, prompts and
   *   resources in the session (default). The bundled generated-ui server
   *   registers its own declaration and passes `false`.
   */
  bind(
    name: string,
    cfg: MCPServerConfig,
    options: { project?: boolean; bundledGeneratedUi?: boolean } = {},
  ): McpBindRequest {
    const request = this.request(name, cfg, options);
    return {
      generation: request.generation,
      outcome: request.outcome.then((outcome) => {
        if (
          outcome.status === 'connected' &&
          outcome.connection.catalogFailure
        ) {
          return {
            status: 'failed',
            error: outcome.connection.catalogFailure.error,
          };
        }
        return outcome;
      }),
    };
  }

  async withResourceConnection<T>(
    name: string,
    cfg: MCPServerConfig,
    signal: AbortSignal | undefined,
    read: (connection: PooledConnection, signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    const request = this.request(name, cfg, {});
    const binding = this.bindingOf(name);
    const attempt = binding.attempt;
    if (attempt) attempt.readers += 1;
    const readSignal =
      attempt && signal
        ? AbortSignal.any([attempt.abort.signal, signal])
        : (attempt?.abort.signal ?? signal);
    try {
      const outcome = await raceWithAbort(signal, () => request.outcome);
      if (outcome.status === 'failed') throw outcome.error;
      if (
        outcome.status === 'superseded' ||
        !this.isCurrent(name, request.generation)
      ) {
        throw new Error(`MCP server '${name}' is no longer connected.`);
      }
      return await read(outcome.connection, readSignal);
    } finally {
      if (attempt && --attempt.readers === 0 && attempt.resourceConnection) {
        if (binding.attempt === attempt) binding.attempt = undefined;
        attempt.resourceConnection.release();
      }
    }
  }

  private request(
    name: string,
    cfg: MCPServerConfig,
    options: { project?: boolean; bundledGeneratedUi?: boolean },
  ): McpBindRequest {
    const binding = this.bindingOf(name);
    if (this.closed) {
      return {
        generation: binding.generation,
        outcome: Promise.resolve({ status: 'superseded' }),
      };
    }
    const transportId = connectionIdOf(name, cfg);
    const held = binding.connection;
    if (held?.transportId === transportId) {
      held.updateConfig(cfg);
      return {
        generation: binding.generation,
        outcome: Promise.resolve({ status: 'connected', connection: held }),
      };
    }
    if (binding.attempt?.transportId === transportId) {
      binding.attempt.cfg = cfg;
      return binding.attempt.request;
    }

    // Asking again for a server that is down leaves the pool's own attempts
    // to connect it in place, in case this one fails as well.
    if (binding.target?.id === transportId) binding.generation += 1;
    else this.unbind(name);
    binding.target = { id: transportId, cfg };
    const generation = binding.generation;
    const abort = new AbortController();
    const { sessionId, tools, prompts, resources } = this.session();
    const attempt: Attempt = {
      transportId,
      cfg,
      abort,
      readers: 0,
      request: {
        generation,
        outcome: this.pool
          .acquire(name, cfg, sessionId, tools, prompts, resources, {
            signal: abort.signal,
            reconnectOwner: binding,
            needsResourceConnection: () => attempt.readers > 0,
            ...(options.bundledGeneratedUi ? { bundledGeneratedUi: true } : {}),
          })
          .then(
            (connection): McpBindOutcome => {
              if (binding.attempt !== attempt) {
                connection.release();
                return { status: 'superseded' };
              }
              if (connection.catalogFailure) {
                this.cancelIfRefused(
                  transportId,
                  connection.catalogFailure.error,
                );
                if (attempt.readers > 0) {
                  attempt.resourceConnection = connection;
                  return { status: 'connected', connection };
                }
                binding.attempt = undefined;
                connection.release();
                return {
                  status: 'failed',
                  error: connection.catalogFailure.error,
                };
              }
              binding.attempt = undefined;
              try {
                if (attempt.cfg !== cfg) connection.updateConfig(attempt.cfg);
                if (options.project !== false) connection.project();
              } catch (error) {
                connection.release();
                return { status: 'failed', error };
              }
              this.hold(name, binding, connection);
              return { status: 'connected', connection };
            },
            (error: unknown): McpBindOutcome => {
              if (binding.attempt !== attempt) return { status: 'superseded' };
              binding.attempt = undefined;
              this.cancelIfRefused(transportId, error);
              return { status: 'failed', error };
            },
          ),
      },
    };
    binding.attempt = attempt;
    return attempt.request;
  }

  private cancelIfRefused(id: ConnectionId, error: unknown): void {
    if (isAuthError(error)) this.pool.cancelReconnects(id);
  }

  /**
   * Has the pool try again to connect `name`, unless the session has asked for
   * something other than `id` since or is connected already.
   */
  reconnectLater(name: string, id: ConnectionId): void {
    const binding = this.bindingOf(name);
    const { target } = binding;
    if (target?.id !== id || binding.connection || binding.reconnect?.waiting) {
      return;
    }
    binding.reconnect = this.pool.reconnectLater(
      id,
      target.cfg,
      this.session().sessionId,
      () => this.restore(name),
      binding,
    );
  }

  /**
   * The session wants nothing for `name`: release its connection, cancel its
   * attempt and stop reconnecting. Returns whether a connection was held.
   */
  unbind(name: string): boolean {
    const binding = this.bindingOf(name);
    binding.generation += 1;
    binding.target = undefined;
    this.endReconnect(binding);
    const attempt = binding.attempt;
    binding.attempt = undefined;
    attempt?.abort.abort();
    attempt?.resourceConnection?.release();
    return this.letGo(binding);
  }

  /**
   * Release everything, for good: a session that stopped must not acquire
   * again, whatever is still running on its behalf.
   */
  close(): void {
    for (const name of [...this.bindings.keys()]) this.unbind(name);
    this.closed = true;
  }

  private bindingOf(name: string): Binding {
    let binding = this.bindings.get(name);
    if (!binding) {
      binding = { generation: 0 };
      this.bindings.set(name, binding);
    }
    return binding;
  }

  private hold(
    name: string,
    binding: Binding,
    connection: PooledConnection,
  ): void {
    const onEvent = (event: PoolEvent) => {
      if (binding.connection !== connection) return;
      if (
        event.kind === 'failed' ||
        (event.kind === 'disconnected' && event.reason === 'transport_closed')
      ) {
        // The entry is gone; the pool has ended the lease with it.
        this.letGo(binding);
        if (event.kind === 'failed' && event.authRefused) {
          this.pool.cancelReconnects(connection.transportId);
        } else {
          this.reconnectLater(name, connection.transportId);
        }
        this.onChange();
      } else if (event.kind === 'reconnected') {
        this.onChange();
      }
    };
    connection.on('event', onEvent);
    this.endReconnect(binding);
    binding.connection = connection;
    binding.offEvents = () => connection.off('event', onEvent);
    this.onChange();
  }

  private endReconnect(binding: Binding): void {
    binding.reconnect?.cancel();
    binding.reconnect = undefined;
  }

  private letGo(binding: Binding): boolean {
    const connection = binding.connection;
    if (!connection) return false;
    binding.connection = undefined;
    binding.offEvents?.();
    binding.offEvents = undefined;
    connection.release();
    return true;
  }
}
