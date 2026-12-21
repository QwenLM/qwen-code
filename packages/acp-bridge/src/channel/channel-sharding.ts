/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Default per-ACP-child session cap enabled by `qwen serve` when sharding is
 * not explicitly configured. Direct `createAcpSessionBridge` embedders default
 * to single-channel mode (`Infinity`) for backwards compatibility.
 */
export const DEFAULT_SERVE_MAX_SESSIONS_PER_CHILD = 8;

/**
 * Default fraction of a modeled per-child heap ceiling at which a shard stops
 * accepting fresh sessions and overflows to a new ACP child.
 */
export const DEFAULT_SHARD_RSS_HIGH_WATER_FRACTION = 0.85;

/**
 * Fallback RSS high-water mark (1.5 GiB) used by `qwen serve` when sharding is
 * enabled without a modeled per-child heap ceiling.
 */
export const DEFAULT_SHARD_FALLBACK_RSS_HIGH_WATER_BYTES = 1536 * 1024 * 1024;

/**
 * Validates and normalizes `maxSessionsPerChild`.
 * `undefined`, `0`, and `Infinity` disable sharding (single-channel mode).
 * Positive safe integers enable sharding with that per-child session cap.
 */
export function resolveMaxSessionsPerChild(value: number | undefined): number {
  if (value === undefined || value === 0 || value === Infinity) {
    return Infinity;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(
      `Invalid maxSessionsPerChild: ${String(value)}. Must be a positive integer, 0, or Infinity.`,
    );
  }
  return value;
}

/**
 * Validates and normalizes `shardMemoryHighWaterBytes`.
 * `undefined`, `0`, and `Infinity` disable RSS-based overflow.
 */
export function resolveShardMemoryHighWaterBytes(
  value: number | undefined,
): number | undefined {
  if (value === undefined || value === 0 || value === Infinity) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new TypeError(
      `Invalid shardMemoryHighWaterBytes: ${String(value)}. Must be a positive finite number, 0, or Infinity.`,
    );
  }
  return Math.floor(value);
}

/**
 * Derives a default RSS high-water mark in bytes from a modeled per-child heap
 * ceiling (in MiB), or falls back to `DEFAULT_SHARD_FALLBACK_RSS_HIGH_WATER_BYTES`.
 */
export function deriveShardRssHighWaterBytes(
  perChildCeilingMb: number | null | undefined,
): number {
  if (
    typeof perChildCeilingMb === 'number' &&
    Number.isFinite(perChildCeilingMb) &&
    perChildCeilingMb > 0
  ) {
    return Math.max(
      1,
      Math.floor(
        perChildCeilingMb * 1024 * 1024 * DEFAULT_SHARD_RSS_HIGH_WATER_FRACTION,
      ),
    );
  }
  return DEFAULT_SHARD_FALLBACK_RSS_HIGH_WATER_BYTES;
}

export interface ShardCandidate<T> {
  readonly info: T;
  readonly load: number;
  readonly healthy: boolean;
  readonly dying: boolean;
  readonly retiring: boolean;
  readonly isPrimary: boolean;
  readonly rssBytes?: number;
}

export interface ShardSelectionPolicy {
  readonly maxSessionsPerChild: number;
  readonly rssHighWaterBytes?: number;
}

function isEligibleBase<T>(candidate: ShardCandidate<T>): boolean {
  return candidate.healthy && !candidate.dying && !candidate.retiring;
}

function isOverRssHighWater<T>(
  candidate: ShardCandidate<T>,
  rssHighWaterBytes: number | undefined,
): boolean {
  return (
    rssHighWaterBytes !== undefined &&
    candidate.load > 0 &&
    candidate.rssBytes !== undefined &&
    candidate.rssBytes >= rssHighWaterBytes
  );
}

function compareShardCandidates<T>(
  a: ShardCandidate<T>,
  b: ShardCandidate<T>,
): number {
  if (a.load !== b.load) return a.load - b.load;
  if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
  return 0;
}

/**
 * Selects the least-loaded healthy live shard that is below both the per-child
 * session cap and optional RSS high-water mark. Returns `undefined` when fresh
 * work should overflow to a starting or newly spawned shard.
 */
export function selectShardForFreshSession<T>(
  candidates: ReadonlyArray<ShardCandidate<T>>,
  policy: ShardSelectionPolicy,
): T | undefined {
  let best: ShardCandidate<T> | undefined;
  for (const candidate of candidates) {
    if (!isEligibleBase(candidate)) continue;
    if (candidate.load >= policy.maxSessionsPerChild) continue;
    if (isOverRssHighWater(candidate, policy.rssHighWaterBytes)) continue;
    if (!best || compareShardCandidates(candidate, best) < 0) {
      best = candidate;
    }
  }
  return best?.info;
}

/**
 * Fallback selector used when spawning an overflow shard is refused by the
 * global child-process capacity budget (`AcpChildCapacityExceededError`).
 * Picks the least-loaded healthy shard even if it exceeded the soft per-child
 * session cap or RSS high-water mark. Never returns a quarantined, dying, or
 * retiring shard.
 */
export function selectFallbackHealthyShard<T>(
  candidates: ReadonlyArray<ShardCandidate<T>>,
): T | undefined {
  let best: ShardCandidate<T> | undefined;
  for (const candidate of candidates) {
    if (!isEligibleBase(candidate)) continue;
    if (!best || compareShardCandidates(candidate, best) < 0) {
      best = candidate;
    }
  }
  return best?.info;
}

export interface IdleShardInspectable {
  readonly id: string;
  readonly harness: {
    readonly runtimeEpoch: number;
    readonly lastUsedAt: number;
  };
}

/**
 * Picks an idle ACP child candidate for capacity reclamation.
 * In single-channel mode (or when only one shard is live), preserves the
 * strict workspace-idle rule (`totalSessions === 0 && !workspaceActiveWork`).
 * When multiple shards are live under sharding, also allows reclaiming an
 * individual completely-idle shard while sibling shards keep serving sessions.
 */
export function selectIdleChannelCandidate<T extends IdleShardInspectable>(
  liveChannels: readonly T[],
  options: {
    shuttingDown: boolean;
    shardingEnabled: boolean;
    totalSessions: number;
    workspaceActiveWork: () => boolean;
    shouldReapWhenIdle: (ci: T) => boolean;
    hasNoChannelWork: (ci: T) => boolean;
  },
): { channelId: string; runtimeEpoch: number; lastUsedAt: number } | undefined {
  if (options.shuttingDown || liveChannels.length === 0) return undefined;
  const sorted = [...liveChannels].sort(
    (a, b) => a.harness.lastUsedAt - b.harness.lastUsedAt,
  );
  if (options.shardingEnabled && sorted.length > 1) {
    const idleShard = sorted.find(
      (ci) => !options.shouldReapWhenIdle(ci) && options.hasNoChannelWork(ci),
    );
    if (!idleShard) return undefined;
    return {
      channelId: idleShard.id,
      runtimeEpoch: idleShard.harness.runtimeEpoch,
      lastUsedAt: idleShard.harness.lastUsedAt,
    };
  }
  const info = sorted[0];
  if (
    !info ||
    options.totalSessions > 0 ||
    options.shouldReapWhenIdle(info) ||
    options.workspaceActiveWork()
  ) {
    return undefined;
  }
  return {
    channelId: info.id,
    runtimeEpoch: info.harness.runtimeEpoch,
    lastUsedAt: info.harness.lastUsedAt,
  };
}

export interface PendingShardReservation<T> {
  readonly promise: Promise<T>;
  release(): void;
}

interface PendingShardEntry<T> {
  readonly promise: Promise<T>;
  reserved: number;
  settled: boolean;
}

/**
 * Coalesces concurrent fresh-session bursts onto in-flight shard startups up
 * to `maxSessionsPerChild` reservations per starting child, preventing a
 * thundering herd from spawning more children than the burst requires.
 */
export class ShardStartupCoordinator<T> {
  private readonly entries = new Set<PendingShardEntry<T>>();

  tryReserve(
    maxSessionsPerChild: number,
  ): PendingShardReservation<T> | undefined {
    let best: PendingShardEntry<T> | undefined;
    for (const entry of this.entries) {
      if (entry.settled) continue;
      if (entry.reserved >= maxSessionsPerChild) continue;
      if (!best || entry.reserved < best.reserved) {
        best = entry;
      }
    }
    if (!best) return undefined;
    best.reserved += 1;
    return this.createReservation(best);
  }

  register(
    promise: Promise<T>,
    initialReserved = 1,
  ): PendingShardReservation<T> {
    const entry: PendingShardEntry<T> = {
      promise,
      reserved: initialReserved,
      settled: false,
    };
    this.entries.add(entry);
    const finish = () => {
      entry.settled = true;
      this.entries.delete(entry);
    };
    void promise.then(finish, finish);
    return this.createReservation(entry);
  }

  startups(): IterableIterator<Promise<T>> {
    const active: Array<Promise<T>> = [];
    for (const entry of this.entries) {
      if (!entry.settled) active.push(entry.promise);
    }
    return active.values();
  }

  get size(): number {
    let count = 0;
    for (const entry of this.entries) {
      if (!entry.settled) count += 1;
    }
    return count;
  }

  private createReservation(
    entry: PendingShardEntry<T>,
  ): PendingShardReservation<T> {
    let released = false;
    return {
      promise: entry.promise,
      release: () => {
        if (released) return;
        released = true;
        entry.reserved = Math.max(0, entry.reserved - 1);
      },
    };
  }
}

/**
 * Project a live channel into the selector's candidate view. When the RSS
 * cache is empty the daemon's metrics sampler is not running (it only samples
 * while a client observes), so kick a refresh from the selection path. It is
 * fire-and-forget: it warms the cache for *subsequent* selections (bursts), not
 * this one. With no watcher and creates spaced beyond the cache's freshness
 * window the session-count cap remains the effective bound. The tracker's
 * per-channel in-flight guard keeps the refresh idempotent.
 */
export function describeShardCandidateFor(
  channel: { retireWhenSessionsDrain: boolean; emptyReapPending: boolean },
  info: {
    sessionIds: ReadonlySet<string>;
    sessionSpawnsInFlight: number;
    pendingRestoreIds: ReadonlySet<string>;
    unsettledAbandonedRestores: { size: number };
    unsettledAbandonedNewSessions: { size: number };
  },
  opts: {
    unavailable: boolean;
    rssBytes: number | undefined;
    highWaterEnabled: boolean;
    refreshRss: () => Promise<void>;
  },
): { load: number; healthy: boolean; retiring: boolean; rssBytes?: number } {
  if (opts.rssBytes === undefined && opts.highWaterEnabled) {
    void opts.refreshRss().catch(() => {});
  }
  let distinctPendingRestores = 0;
  for (const id of info.pendingRestoreIds) {
    if (!info.sessionIds.has(id)) distinctPendingRestores += 1;
  }
  return {
    load:
      info.sessionIds.size +
      info.sessionSpawnsInFlight +
      distinctPendingRestores,
    healthy:
      !opts.unavailable &&
      info.unsettledAbandonedRestores.size === 0 &&
      info.unsettledAbandonedNewSessions.size === 0,
    retiring: channel.retireWhenSessionsDrain || channel.emptyReapPending,
    ...(opts.rssBytes !== undefined ? { rssBytes: opts.rssBytes } : {}),
  };
}

/**
 * Attribute a create's channel path. Before acquisition only the pre-existing
 * current is known; afterwards the acquired channel decides, because a primary
 * at cap makes the acquisition spawn a shard and the pre-acquisition guess would
 * stamp the most expensive path as the cheapest.
 */
export function describeChannelPath(
  current: { isDying: boolean } | undefined,
  starting: unknown,
  acquired?: unknown,
): 'reused' | 'joined' | 'spawned_on_request' {
  if (
    current &&
    !current.isDying &&
    (acquired === undefined || acquired === current)
  ) {
    return 'reused';
  }
  return starting ? 'joined' : 'spawned_on_request';
}

/** A promise whose settlement is published later, for coalesced waiters. */
export function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Run an acquisition inside its span, then correct the span's channel-path
 * attribute from the acquired channel. Enrichment must never fail the create.
 */
export async function withChannelPathSpan<
  T extends {
    channel: unknown;
    channelPath?: 'reused' | 'joined' | 'spawned_on_request';
  },
>(
  telemetry: {
    withSpan<R>(
      operation: string,
      attributes: Record<string, unknown>,
      fn: () => Promise<R>,
    ): Promise<R>;
    setActiveSpanAttributes?(attributes: Record<string, unknown>): void;
  },
  current: { isDying: boolean } | undefined,
  starting: unknown,
  acquire: () => Promise<T>,
): Promise<{ result: T; path: 'reused' | 'joined' | 'spawned_on_request' }> {
  const provisionalPath = describeChannelPath(current, starting);
  let path = provisionalPath;
  const result = await telemetry.withSpan(
    'channel.wait',
    {
      'qwen-code.daemon.bridge.operation': 'channel.wait',
      'qwen-code.daemon.channel.path': provisionalPath,
    },
    async () => {
      const acquired = await acquire();
      path =
        acquired.channelPath ??
        describeChannelPath(current, starting, acquired.channel);
      try {
        telemetry.setActiveSpanAttributes?.({
          'qwen-code.daemon.channel.path': path,
        });
      } catch {
        // Span enrichment must not affect bridge behavior.
      }
      return acquired;
    },
  );
  return { result, path };
}
