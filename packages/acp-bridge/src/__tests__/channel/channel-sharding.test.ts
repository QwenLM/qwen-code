/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SERVE_MAX_SESSIONS_PER_CHILD,
  DEFAULT_SHARD_FALLBACK_RSS_HIGH_WATER_BYTES,
  DEFAULT_SHARD_RSS_HIGH_WATER_FRACTION,
  ShardStartupCoordinator,
  deriveShardRssHighWaterBytes,
  describeShardCandidateFor,
  resolveMaxSessionsPerChild,
  resolveShardMemoryHighWaterBytes,
  selectFallbackHealthyShard,
  selectIdleChannelCandidate,
  selectShardForFreshSession,
  withChannelPathSpan,
  type ShardCandidate,
} from '../../channel-sharding.js';

describe('channel-sharding policy helpers', () => {
  it('normalizes and validates maxSessionsPerChild fail-closed', () => {
    expect(DEFAULT_SERVE_MAX_SESSIONS_PER_CHILD).toBe(8);
    expect(resolveMaxSessionsPerChild(undefined)).toBe(Infinity);
    expect(resolveMaxSessionsPerChild(0)).toBe(Infinity);
    expect(resolveMaxSessionsPerChild(Infinity)).toBe(Infinity);
    expect(resolveMaxSessionsPerChild(1)).toBe(1);
    expect(resolveMaxSessionsPerChild(12)).toBe(12);

    expect(() => resolveMaxSessionsPerChild(-1)).toThrow(TypeError);
    expect(() => resolveMaxSessionsPerChild(1.5)).toThrow(TypeError);
    expect(() => resolveMaxSessionsPerChild(Number.NaN)).toThrow(TypeError);
  });

  it('normalizes and validates shardMemoryHighWaterBytes fail-closed', () => {
    expect(resolveShardMemoryHighWaterBytes(undefined)).toBeUndefined();
    expect(resolveShardMemoryHighWaterBytes(0)).toBeUndefined();
    expect(resolveShardMemoryHighWaterBytes(Infinity)).toBeUndefined();
    expect(resolveShardMemoryHighWaterBytes(1024.9)).toBe(1024);

    expect(() => resolveShardMemoryHighWaterBytes(-1)).toThrow(TypeError);
    expect(() => resolveShardMemoryHighWaterBytes(0.5)).toThrow(TypeError);
    expect(() => resolveShardMemoryHighWaterBytes(Number.NaN)).toThrow(
      TypeError,
    );
  });

  it('derives RSS high-water mark from modeled perChildCeilingMb or falls back', () => {
    expect(deriveShardRssHighWaterBytes(1024)).toBe(
      Math.floor(1024 * 1024 * 1024 * DEFAULT_SHARD_RSS_HIGH_WATER_FRACTION),
    );
    expect(deriveShardRssHighWaterBytes(null)).toBe(
      DEFAULT_SHARD_FALLBACK_RSS_HIGH_WATER_BYTES,
    );
    expect(deriveShardRssHighWaterBytes(undefined)).toBe(
      DEFAULT_SHARD_FALLBACK_RSS_HIGH_WATER_BYTES,
    );
    expect(deriveShardRssHighWaterBytes(0)).toBe(
      DEFAULT_SHARD_FALLBACK_RSS_HIGH_WATER_BYTES,
    );
  });

  it('selects least-loaded healthy shard with primary tie-breaker and overflows when full or unhealthy', () => {
    const base: Array<ShardCandidate<string>> = [
      {
        info: 'shard-1',
        load: 3,
        healthy: true,
        dying: false,
        retiring: false,
        isPrimary: true,
      },
      {
        info: 'shard-2',
        load: 1,
        healthy: true,
        dying: false,
        retiring: false,
        isPrimary: false,
      },
    ];
    expect(selectShardForFreshSession(base, { maxSessionsPerChild: 4 })).toBe(
      'shard-2',
    );

    // Equal load prefers primary shard deterministically.
    const tied: Array<ShardCandidate<string>> = [
      { ...base[1], load: 2 },
      { ...base[0], load: 2 },
    ];
    expect(selectShardForFreshSession(tied, { maxSessionsPerChild: 4 })).toBe(
      'shard-1',
    );

    // All shards at cap -> overflow (undefined).
    expect(
      selectShardForFreshSession(
        base.map((c) => ({ ...c, load: 4 })),
        { maxSessionsPerChild: 4 },
      ),
    ).toBeUndefined();

    // Unhealthy / dying / retiring shards are skipped.
    const unhealthy: Array<ShardCandidate<string>> = [
      { ...base[0], load: 0, healthy: false },
      { ...base[1], load: 0, retiring: true },
      {
        info: 'shard-3',
        load: 0,
        healthy: true,
        dying: true,
        retiring: false,
        isPrimary: false,
      },
    ];
    expect(
      selectShardForFreshSession(unhealthy, { maxSessionsPerChild: 4 }),
    ).toBeUndefined();
  });

  it('overflows shards above RSS high-water mark only when non-empty', () => {
    const highWater = 500 * 1024 * 1024;
    const loadedHighRss: Array<ShardCandidate<string>> = [
      {
        info: 'shard-1',
        load: 1,
        healthy: true,
        dying: false,
        retiring: false,
        isPrimary: true,
        rssBytes: highWater,
      },
    ];
    expect(
      selectShardForFreshSession(loadedHighRss, {
        maxSessionsPerChild: 8,
        rssHighWaterBytes: highWater,
      }),
    ).toBeUndefined();

    // An empty shard with stale/high baseline RSS is still reusable.
    const emptyHighRss: Array<ShardCandidate<string>> = [
      { ...loadedHighRss[0], load: 0 },
    ];
    expect(
      selectShardForFreshSession(emptyHighRss, {
        maxSessionsPerChild: 8,
        rssHighWaterBytes: highWater,
      }),
    ).toBe('shard-1');
  });

  it('selects least-loaded healthy fallback shard under capacity cap, never quarantined', () => {
    const candidates: Array<ShardCandidate<string>> = [
      {
        info: 'quarantined',
        load: 1,
        healthy: false,
        dying: false,
        retiring: false,
        isPrimary: true,
      },
      {
        info: 'healthy-heavy',
        load: 10,
        healthy: true,
        dying: false,
        retiring: false,
        isPrimary: false,
      },
      {
        info: 'healthy-light',
        load: 8,
        healthy: true,
        dying: false,
        retiring: false,
        isPrimary: false,
      },
    ];
    expect(selectFallbackHealthyShard(candidates)).toBe('healthy-light');
    expect(selectFallbackHealthyShard([candidates[0]])).toBeUndefined();
  });

  it('coalesces concurrent startups up to maxSessionsPerChild and supports preheat (initialReserved=0)', async () => {
    const coordinator = new ShardStartupCoordinator<string>();
    let resolveFirst!: (val: string) => void;
    const firstPromise = new Promise<string>((r) => {
      resolveFirst = r;
    });
    const r0 = coordinator.register(firstPromise, 0); // preheat
    expect(coordinator.size).toBe(1);

    const r1 = coordinator.tryReserve(2);
    const r2 = coordinator.tryReserve(2);
    const r3 = coordinator.tryReserve(2);
    expect(r1?.promise).toBe(firstPromise);
    expect(r2?.promise).toBe(firstPromise);
    expect(r3).toBeUndefined();

    // Release is idempotent and frees a slot for another waiter.
    r1!.release();
    r1!.release();
    const r4 = coordinator.tryReserve(2);
    expect(r4?.promise).toBe(firstPromise);

    r0.release();
    r2!.release();
    r4!.release();
    resolveFirst('shard-1');
    await firstPromise;
    await Promise.resolve();
    expect(coordinator.size).toBe(0);
    expect([...coordinator.startups()]).toEqual([]);
  });

  it('selectIdleChannelCandidate reclaims an individual idle overflow shard while sibling stays busy', () => {
    const shard1 = { id: 's1', harness: { runtimeEpoch: 1, lastUsedAt: 100 } };
    const shard2 = { id: 's2', harness: { runtimeEpoch: 2, lastUsedAt: 200 } };

    // Sharded with 2 live shards: shard1 busy, shard2 completely idle -> reclaims shard2.
    expect(
      selectIdleChannelCandidate([shard1, shard2], {
        shuttingDown: false,
        shardingEnabled: true,
        totalSessions: 2,
        workspaceActiveWork: () => true,
        shouldReapWhenIdle: () => false,
        hasNoChannelWork: (ci) => ci.id === 's2',
      }),
    ).toEqual({ channelId: 's2', runtimeEpoch: 2, lastUsedAt: 200 });

    // Single shard keeps strict workspace-idle rule.
    expect(
      selectIdleChannelCandidate([shard1], {
        shuttingDown: false,
        shardingEnabled: true,
        totalSessions: 1,
        workspaceActiveWork: () => true,
        shouldReapWhenIdle: () => false,
        hasNoChannelWork: () => true,
      }),
    ).toBeUndefined();
  });

  it('kicks an RSS refresh for an unsampled shard without treating it as over high-water', () => {
    let refreshes = 0;
    const described = describeShardCandidateFor(
      { retireWhenSessionsDrain: false, emptyReapPending: false },
      {
        sessionIds: new Set(['s1', 's2']),
        sessionSpawnsInFlight: 0,
        pendingRestoreIds: new Set<string>(),
        unsettledAbandonedRestores: { size: 0 },
        unsettledAbandonedNewSessions: { size: 0 },
      },
      {
        unavailable: false,
        rssBytes: undefined,
        highWaterEnabled: true,
        refreshRss: async () => {
          refreshes += 1;
        },
      },
    );
    // The daemon only samples while a client watches, so this kick is what
    // makes RSS-based overflow reachable at all. An unsampled shard must stay
    // selectable rather than being read as over the high-water mark.
    expect(refreshes).toBe(1);
    expect(described.rssBytes).toBeUndefined();
    expect(described.healthy).toBe(true);
    expect(described.load).toBe(2);
    expect(
      selectShardForFreshSession(
        [
          {
            info: 'unsampled',
            load: described.load,
            healthy: described.healthy,
            dying: false,
            retiring: described.retiring,
            isPrimary: true,
          },
        ],
        { maxSessionsPerChild: 8, rssHighWaterBytes: 1 },
      ),
    ).toBe('unsampled');
  });

  it('releases a startup slot when the startup promise rejects', async () => {
    const coordinator = new ShardStartupCoordinator<string>();
    let rejectFirst!: (error: unknown) => void;
    const firstPromise = new Promise<string>((_, reject) => {
      rejectFirst = reject;
    });
    const r0 = coordinator.register(firstPromise, 1);
    const r1 = coordinator.tryReserve(1);
    expect(r1).toBeUndefined();
    rejectFirst(new Error('factory failed'));
    await firstPromise.catch(() => undefined);
    await Promise.resolve();
    // A rejected startup must free its slot, otherwise every later create in
    // the workspace waits on a startup that can never fulfil.
    expect(coordinator.size).toBe(0);
    r0.release();
    const next = coordinator.tryReserve(1);
    expect(next).toBeUndefined();
    const fresh = coordinator.register(Promise.resolve('shard-2'), 1);
    expect(coordinator.size).toBe(1);
    fresh.release();
  });

  it('counts an in-place rewinding session once and a distinct concurrent restore twice', () => {
    const channel = {
      retireWhenSessionsDrain: false,
      emptyReapPending: false,
    };
    const opts = {
      unavailable: false,
      rssBytes: undefined,
      highWaterEnabled: false,
      refreshRss: async () => {},
    };
    const rewinding = describeShardCandidateFor(
      channel,
      {
        sessionIds: new Set(['s1', 's2', 's3', 's4', 's5', 's6', 's7']),
        sessionSpawnsInFlight: 0,
        pendingRestoreIds: new Set(['s1']),
        unsettledAbandonedRestores: { size: 0 },
        unsettledAbandonedNewSessions: { size: 0 },
      },
      opts,
    );
    expect(rewinding.load).toBe(7);
    expect(
      selectShardForFreshSession(
        [
          {
            info: 'shard-a',
            load: rewinding.load,
            healthy: rewinding.healthy,
            dying: false,
            retiring: rewinding.retiring,
            isPrimary: true,
          },
        ],
        { maxSessionsPerChild: 8 },
      ),
    ).toBe('shard-a');

    const distinctRestore = describeShardCandidateFor(
      channel,
      {
        sessionIds: new Set(['s1']),
        sessionSpawnsInFlight: 0,
        pendingRestoreIds: new Set(['s1', 's2']),
        unsettledAbandonedRestores: { size: 0 },
        unsettledAbandonedNewSessions: { size: 0 },
      },
      opts,
    );
    expect(distinctRestore.load).toBe(2);
    expect(
      selectShardForFreshSession(
        [
          {
            info: 'shard-a',
            load: distinctRestore.load,
            healthy: distinctRestore.healthy,
            dying: false,
            retiring: distinctRestore.retiring,
            isPrimary: true,
          },
        ],
        { maxSessionsPerChild: 2 },
      ),
    ).toBeUndefined();
  });

  it('withChannelPathSpan honors an explicit acquired channelPath over pre-acquisition guesses', async () => {
    const enriched: Array<Record<string, unknown>> = [];
    const current = { isDying: false };
    const sibling = { isDying: false };
    const waited = await withChannelPathSpan(
      {
        withSpan: async (_op, _attrs, fn) => fn(),
        setActiveSpanAttributes: (attrs) => enriched.push(attrs),
      },
      current,
      undefined,
      async () => ({ channel: sibling, channelPath: 'joined' as const }),
    );
    expect(waited.path).toBe('joined');
    expect(enriched).toEqual([{ 'qwen-code.daemon.channel.path': 'joined' }]);
  });
});
