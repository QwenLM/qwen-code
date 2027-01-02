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
  /** A session can have more than one registry binding for this server. */
  readonly owner: object;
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
  /** Late followers record their attempt. A retry can still confirm reachability. */
  readonly followers: Map<Waiter, number | null | 'retry'>;
  /** Owners that connected or were asked to while attempts are running. */
  readonly served: Set<object>;
  attempts: number;
  lastAttemptAt: number;
  leader?: Waiter;
  /** A late failure merits another try after this leader's attempt fails. */
  retryLeader?: Waiter;
  /** Another session can follow if the leader's own attempt still fails. */
  reached: boolean;
  /** The timer expired while every waiting session was connecting. */
  retryDue: boolean;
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
    owner: object = {},
  ): PendingReconnect {
    this.forgetSettled();
    let lost = this.lost.get(id);
    if (!lost) {
      lost = {
        backoff,
        waiters: new Set(),
        followers: new Map(),
        served: new Set(),
        attempts: 0,
        lastAttemptAt: 0,
        reached: false,
        retryDue: false,
      };
      this.lost.set(id, lost);
    }
    const { waiters } = lost;
    const waiter: Waiter = { sessionId, owner, connect };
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
  connected(id: ConnectionId, owner?: object): void {
    const lost = this.lost.get(id);
    if (!lost) return;
    const joinedDuring = [...lost.followers].find(
      ([waiter]) => waiter.owner === owner && lost.waiters.has(waiter),
    )?.[1];
    // Only the first confirmation after each timed attempt brings along
    // sessions that already tried. Later followers can still pass it to new
    // sessions without letting a flapping server bypass the delay.
    const passedOn =
      joinedDuring !== undefined &&
      (lost.reached || joinedDuring === null || joinedDuring === lost.attempts);
    const kind = joinedDuring === undefined ? 'original' : 'late';
    if (!passedOn) lost.reached = true;
    for (const waiter of [...lost.waiters]) {
      if (
        waiter !== lost.leader &&
        waiter.owner !== owner &&
        !lost.followers.has(waiter) &&
        !(passedOn && lost.served.has(waiter.owner))
      ) {
        this.follow(id, lost, waiter, kind);
      }
    }
    if (owner && (lost.leader || lost.followers.size)) lost.served.add(owner);
  }

  cancel(id: ConnectionId): void {
    const lost = this.lost.get(id);
    if (!lost) return;
    this.clearTimer(lost);
    lost.waiters.clear();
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
    for (const id of this.lost.keys()) this.cancel(id);
    this.lost.clear();
  }

  private remove(lost: LostConnection, waiter: Waiter): void {
    lost.waiters.delete(waiter);
    if (!lost.waiters.size) this.clearTimer(lost);
  }

  private clearTimer(lost: LostConnection): void {
    clearTimeout(lost.timer);
    lost.timer = undefined;
    lost.retryDue = false;
  }

  private forgetSettled(): void {
    for (const [id, lost] of this.lost) {
      if (
        !lost.waiters.size &&
        !lost.leader &&
        !lost.followers.size &&
        Date.now() - lost.lastAttemptAt >= SETTLED_AFTER_MS
      ) {
        this.lost.delete(id);
      }
    }
  }

  private schedule(id: ConnectionId, lost: LostConnection): void {
    if (
      this.stopped ||
      lost.leader ||
      [...lost.followers.values()].includes(null) ||
      lost.timer
    )
      return;
    const ready = [...lost.waiters].filter(
      (waiter) => !lost.followers.has(waiter),
    );
    if (!ready.length) return;
    const { maxReconnectAttempts, reconnectStrategy: strategy } = lost.backoff;
    if (lost.attempts >= maxReconnectAttempts) {
      debugLogger.warn(`Gave up on ${id} after ${lost.attempts} attempts.`);
      for (const waiter of ready) this.remove(lost, waiter);
      return;
    }
    const delay =
      strategy.kind === 'fixed'
        ? strategy.delayMs
        : Math.min(strategy.baseMs * 2 ** lost.attempts, strategy.capMs);
    lost.timer = setTimeout(
      () => {
        lost.timer = undefined;
        void this.attempt(id, lost);
      },
      lost.retryDue ? 0 : delay,
    );
    lost.timer.unref();
  }

  private async attempt(id: ConnectionId, lost: LostConnection): Promise<void> {
    const { waiters } = lost;
    if (![...waiters].some((waiter) => !lost.followers.has(waiter))) {
      lost.retryDue = waiters.size > 0;
      return;
    }
    lost.retryDue = false;
    lost.attempts += 1;
    lost.reached = false;
    // One session goes first: while the server is down, the others would only
    // repeat the failure. The next attempt is led by another one, because
    // sessions can differ in how long they wait for the server.
    for (const waiter of waiters) {
      if (lost.followers.has(waiter)) continue;
      lost.leader = waiter;
      waiters.delete(waiter);
      waiters.add(waiter);
      if (!(await this.connect(id, lost, waiter)) || lost.reached) break;
    }
    const leader = lost.leader;
    const retryLeader = lost.retryLeader;
    lost.leader = undefined;
    lost.retryLeader = undefined;
    if (
      leader &&
      (lost.reached || leader === retryLeader) &&
      waiters.has(leader)
    )
      this.follow(id, lost, leader, lost.reached ? 'original' : 'retry');
    this.finish(id, lost);
  }

  private follow(
    id: ConnectionId,
    lost: LostConnection,
    waiter: Waiter,
    kind: 'original' | 'late' | 'retry',
  ): void {
    if (
      kind === 'retry' &&
      lost.attempts >= lost.backoff.maxReconnectAttempts
    ) {
      return;
    }
    const joinedDuring = kind === 'original' ? null : lost.attempts;
    if (joinedDuring === null) this.clearTimer(lost);
    lost.followers.set(waiter, kind === 'retry' ? kind : joinedDuring);
    lost.served.add(waiter.owner);
    void this.connect(id, lost, waiter).then((connected) => {
      lost.followers.delete(waiter);
      // A later round may have reached the server while this session was
      // still connecting. Otherwise the last late failure can unblock a probe.
      if (
        !connected &&
        joinedDuring !== null &&
        joinedDuring < lost.attempts &&
        lost.waiters.has(waiter)
      ) {
        if (lost.reached) {
          this.follow(id, lost, waiter, 'late');
        } else if (!lost.followers.size) {
          for (const other of lost.waiters) {
            if (other.owner === waiter.owner || lost.followers.has(other))
              continue;
            if (other === lost.leader) lost.retryLeader = other;
            else this.follow(id, lost, other, 'retry');
          }
        }
      }
      this.finish(id, lost);
    });
  }

  private async connect(
    id: ConnectionId,
    lost: LostConnection,
    waiter: Waiter,
  ): Promise<boolean> {
    if (!lost.waiters.has(waiter)) return true;
    try {
      await waiter.connect();
      this.remove(lost, waiter);
      return true;
    } catch (error) {
      debugLogger.debug(`Could not reconnect ${id} for ${waiter.sessionId}.`);
      if (lost.waiters.has(waiter) && this.isFinal(error)) this.cancel(id);
      return false;
    }
  }

  private finish(id: ConnectionId, lost: LostConnection): void {
    if (lost.leader || [...lost.followers.values()].includes(null)) return;
    if (!lost.followers.size) lost.served.clear();
    lost.lastAttemptAt = Date.now();
    this.schedule(id, lost);
  }
}
