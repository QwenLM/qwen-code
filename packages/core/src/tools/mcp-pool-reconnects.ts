/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import type { PoolEntryOptions } from './mcp-pool-entry.js';
import type { ConnectionId } from './mcp-pool-events.js';

const debugLogger = createDebugLogger('McpPool:Reconnects');

/** A connection lost this long after the last attempt starts a new count. */
export const SETTLED_AFTER_MS = 30_000;

type Backoff = Pick<
  PoolEntryOptions,
  'maxReconnectAttempts' | 'reconnectStrategy'
>;

/** A session that waits until a server can be connected again. */
export interface PendingReconnect {
  /** False once it has ended: connected, cancelled or given up. */
  readonly waiting: boolean;
  cancel(): void;
}

interface Waiter {
  readonly sessionId: string;
  /**
   * Connects the session if it still wants the server, and resolves either
   * way. Rejects when connecting failed.
   */
  readonly connect: () => Promise<void>;
}

interface LostConnection {
  readonly backoff: Backoff;
  /** In the order in which they lead an attempt. */
  readonly waiters: Set<Waiter>;
  attempts: number;
  lastAttemptAt: number;
  attempting: boolean;
  /** A session got a connection since the last attempt started. */
  reached: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Tries again to connect MCP servers that sessions lost or could not reach.
 * There is one timer per connection identity, however many sessions wait.
 */
export class McpPoolReconnects {
  private readonly lost = new Map<ConnectionId, LostConnection>();
  private stopped = false;

  /** @param isFinal Tells which errors another attempt cannot change. */
  constructor(private readonly isFinal: (error: unknown) => boolean) {}

  add(
    id: ConnectionId,
    backoff: Backoff,
    sessionId: string,
    connect: () => Promise<void>,
  ): PendingReconnect {
    this.forgetSettled();
    let lost = this.lost.get(id);
    if (!lost) {
      lost = {
        backoff,
        waiters: new Set(),
        attempts: 0,
        lastAttemptAt: 0,
        attempting: false,
        reached: false,
      };
      this.lost.set(id, lost);
    }
    const { waiters } = lost;
    const waiter: Waiter = { sessionId, connect };
    if (!this.stopped) waiters.add(waiter);
    this.schedule(id, lost);
    return {
      get waiting() {
        return waiters.has(waiter);
      },
      cancel: () => this.remove(lost, waiter),
    };
  }

  /**
   * A session has a connection to `id`. The others follow without waiting for
   * their turn: an event subscription gives up soon after its server is
   * connected for another session only.
   */
  connected(id: ConnectionId): void {
    const lost = this.lost.get(id);
    if (!lost) return;
    lost.reached = true;
    if (lost.timer) this.schedule(id, lost, 0);
  }

  releaseSession(sessionId: string): void {
    for (const lost of this.lost.values()) {
      for (const waiter of lost.waiters) {
        if (waiter.sessionId === sessionId) this.remove(lost, waiter);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    for (const lost of this.lost.values()) {
      clearTimeout(lost.timer);
      lost.waiters.clear();
    }
    this.lost.clear();
  }

  private remove(lost: LostConnection, waiter: Waiter): void {
    lost.waiters.delete(waiter);
    if (lost.waiters.size) return;
    clearTimeout(lost.timer);
    lost.timer = undefined;
  }

  private forgetSettled(): void {
    for (const [id, lost] of this.lost) {
      if (
        !lost.waiters.size &&
        !lost.attempting &&
        Date.now() - lost.lastAttemptAt >= SETTLED_AFTER_MS
      ) {
        this.lost.delete(id);
      }
    }
  }

  private schedule(
    id: ConnectionId,
    lost: LostConnection,
    delayMs?: number,
  ): void {
    if (this.stopped || lost.attempting || !lost.waiters.size) return;
    if (lost.timer && delayMs === undefined) return;
    const { maxReconnectAttempts, reconnectStrategy: strategy } = lost.backoff;
    if (lost.attempts >= maxReconnectAttempts) {
      debugLogger.warn(`Gave up on ${id} after ${lost.attempts} attempts.`);
      lost.waiters.clear();
      return;
    }
    clearTimeout(lost.timer);
    lost.timer = setTimeout(
      () => {
        lost.timer = undefined;
        void this.attempt(id, lost);
      },
      delayMs ??
        (strategy.kind === 'fixed'
          ? strategy.delayMs
          : Math.min(strategy.baseMs * 2 ** lost.attempts, strategy.capMs)),
    );
    lost.timer.unref();
  }

  private async attempt(id: ConnectionId, lost: LostConnection): Promise<void> {
    const { waiters } = lost;
    lost.attempting = true;
    lost.attempts += 1;
    lost.reached = false;
    let followed = false;
    const connect = async (waiter: Waiter) => {
      try {
        await waiter.connect();
        waiters.delete(waiter);
      } catch (error) {
        debugLogger.debug(
          `Attempt ${lost.attempts} to reconnect ${id} failed.`,
        );
        if (this.isFinal(error)) waiters.clear();
        return false;
      }
      return true;
    };
    // One session goes first: while the server is down, the others would only
    // repeat the failure. The next attempt is led by another one, because
    // sessions can differ in how long they wait for the server.
    for (const waiter of waiters) {
      waiters.delete(waiter);
      waiters.add(waiter);
      if (!(await connect(waiter))) break;
      if (lost.reached) {
        followed = true;
        await Promise.all([...waiters].map(connect));
        break;
      }
    }
    lost.attempting = false;
    lost.lastAttemptAt = Date.now();
    // Another session may have connected while this attempt was failing.
    this.schedule(id, lost, lost.reached && !followed ? 0 : undefined);
  }
}
