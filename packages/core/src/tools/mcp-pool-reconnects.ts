/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import type { PoolEntryOptions } from './mcp-pool-entry.js';
import type { ConnectionId } from './mcp-pool-events.js';
import { parseConnectionId } from './mcp-pool-key.js';

const debugLogger = createDebugLogger('McpPool:Reconnects');

/** A connection lost this long after the last attempt starts a new count. */
export const SETTLED_AFTER_MS = 30_000;

/**
 * Takes the lost connection up again for one session. Resolves to false when
 * the session no longer wants the server, and rejects when connecting failed.
 */
export type RestoreConnection = () => Promise<boolean>;

type Backoff = Pick<
  PoolEntryOptions,
  'maxReconnectAttempts' | 'reconnectStrategy'
>;

interface LostConnection {
  readonly backoff: Backoff;
  /** The sessions that wait, by owner. */
  readonly waiting: Map<object, RestoreConnection>;
  attempts: number;
  lastAttemptAt: number;
  attempting: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Reconnects MCP servers whose connection was lost. There is one timer per
 * connection identity, however many sessions wait for it.
 */
export class McpPoolReconnects {
  private readonly lost = new Map<ConnectionId, LostConnection>();
  private stopped = false;

  /** @param isFinal Tells which errors another attempt cannot fix. */
  constructor(private readonly isFinal: (error: unknown) => boolean) {}

  add(
    id: ConnectionId,
    backoff: Backoff,
    owner: object,
    restore: RestoreConnection,
  ): void {
    if (this.stopped) return;
    this.forgetSettled();
    let lost = this.lost.get(id);
    if (!lost) {
      lost = {
        backoff,
        waiting: new Map(),
        attempts: 0,
        lastAttemptAt: 0,
        attempting: false,
      };
      this.lost.set(id, lost);
    }
    lost.waiting.set(owner, restore);
    this.schedule(id, lost);
  }

  /** Drops a session, or only its wait for one server. */
  remove(owner: object, serverName?: string): void {
    for (const [id, lost] of this.lost) {
      if (serverName && parseConnectionId(id).serverName !== serverName) {
        continue;
      }
      lost.waiting.delete(owner);
      if (!lost.waiting.size) this.clearTimer(lost);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const lost of this.lost.values()) this.clearTimer(lost);
    this.lost.clear();
  }

  private clearTimer(lost: LostConnection): void {
    clearTimeout(lost.timer);
    lost.timer = undefined;
  }

  private forgetSettled(): void {
    for (const [id, lost] of this.lost) {
      if (
        !lost.waiting.size &&
        !lost.attempting &&
        Date.now() - lost.lastAttemptAt >= SETTLED_AFTER_MS
      ) {
        this.lost.delete(id);
      }
    }
  }

  private schedule(id: ConnectionId, lost: LostConnection): void {
    if (this.stopped || lost.timer || lost.attempting || !lost.waiting.size) {
      return;
    }
    const { maxReconnectAttempts, reconnectStrategy: strategy } = lost.backoff;
    if (lost.attempts >= maxReconnectAttempts) {
      debugLogger.warn(`Gave up on ${id} after ${lost.attempts} attempts.`);
      lost.waiting.clear();
      return;
    }
    const delayMs =
      strategy.kind === 'fixed'
        ? strategy.delayMs
        : Math.min(strategy.baseMs * 2 ** lost.attempts, strategy.capMs);
    lost.timer = setTimeout(() => {
      lost.timer = undefined;
      void this.attempt(id, lost);
    }, delayMs);
    lost.timer.unref();
  }

  private async attempt(id: ConnectionId, lost: LostConnection): Promise<void> {
    lost.attempting = true;
    lost.attempts++;
    const restore = async ([owner, session]: [object, RestoreConnection]) => {
      const restored = await session();
      if (lost.waiting.get(owner) === session) lost.waiting.delete(owner);
      return restored;
    };
    try {
      // One session goes first: while the server is down, the others would
      // only repeat the failure.
      for (const [owner, session] of lost.waiting) {
        // Sessions can have different discovery timeouts. Give the next
        // session the first attempt next round if this one times out.
        lost.waiting.delete(owner);
        lost.waiting.set(owner, session);
        if (await restore([owner, session])) break;
      }
      // Then all at once: an event subscription waits only a short time after
      // another session has connected.
      const others = await Promise.allSettled([...lost.waiting].map(restore));
      for (const result of others) {
        if (result.status === 'rejected' && this.isFinal(result.reason)) {
          lost.waiting.clear();
          break;
        }
      }
    } catch (error) {
      debugLogger.debug(`Attempt ${lost.attempts} to reconnect ${id} failed.`);
      if (this.isFinal(error)) lost.waiting.clear();
    } finally {
      lost.attempting = false;
      lost.lastAttemptAt = Date.now();
      this.schedule(id, lost);
    }
  }
}
