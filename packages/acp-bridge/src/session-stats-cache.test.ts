/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_STATS_CACHE_TTL_MS,
  SessionStatusReadCache,
} from './session-status-read-cache.js';
import { SessionNotFoundError } from './bridgeErrors.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  type ServeSessionStatsStatus,
} from './status.js';
import { makeBridge, makeChannel, SESS_A, WS_A } from './internal/testUtils.js';

function makeStats(
  sessionId: string,
  promptCount: number,
  totalTokens = promptCount * 100,
): ServeSessionStatsStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd: '/tmp/workspace',
    sessionStartTimeMs: 1_000,
    durationMs: 500,
    promptCount,
    models: {
      'qwen3-coder': {
        api: { totalRequests: promptCount, totalErrors: 0, totalLatencyMs: 50 },
        tokens: {
          prompt: totalTokens,
          candidates: 0,
          total: totalTokens,
          cached: 0,
          thoughts: 0,
        },
        timingSamples: [],
      },
    },
    sources: [],
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
  };
}

describe('SessionStatusReadCache (stats kind)', () => {
  it('returns cached snapshot within TTL and re-fetches once TTL expires', async () => {
    let clock = 10_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const entry = { id: 's-1' };
    const first = makeStats('s-1', 1);
    const second = makeStats('s-1', 2);
    const fetcher = vi
      .fn<() => Promise<ServeSessionStatsStatus>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);

    await expect(cache.get(entry, 'stats', fetcher)).resolves.toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(1);

    clock += SESSION_STATS_CACHE_TTL_MS - 1;
    await expect(cache.get(entry, 'stats', fetcher)).resolves.toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // At the exact 2,000 ms boundary the snapshot is expired so a stuck child
    // is never masked past the shortest client poll interval.
    clock += 1;
    await expect(cache.get(entry, 'stats', fetcher)).resolves.toEqual(second);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent lookups for the same entry into one RPC', async () => {
    const cache = new SessionStatusReadCache();
    const entry = { id: 's-1' };
    let resolveRpc!: (value: ServeSessionStatsStatus) => void;
    const fetcher = vi.fn<() => Promise<ServeSessionStatsStatus>>(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        }),
    );

    const p1 = cache.get(entry, 'stats', fetcher);
    const p2 = cache.get(entry, 'stats', fetcher);
    const p3 = cache.get(entry, 'stats', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);

    const stats = makeStats('s-1', 3);
    resolveRpc(stats);
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual([
      stats,
      stats,
      stats,
    ]);
  });

  it('does not cache failures and retries fresh on the next lookup', async () => {
    const clock = 1_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const entry = { id: 's-1' };
    const recovered = makeStats('s-1', 1);
    const fetcher = vi
      .fn<() => Promise<ServeSessionStatsStatus>>()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(recovered);

    await expect(cache.get(entry, 'stats', fetcher)).rejects.toThrow('timeout');
    await expect(cache.get(entry, 'stats', fetcher)).resolves.toEqual(
      recovered,
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('surfaces child failure on the next poll after TTL instead of returning stale data', async () => {
    let clock = 1_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const entry = { id: 's-1' };
    const initial = makeStats('s-1', 1);
    const fetcher = vi
      .fn<() => Promise<ServeSessionStatsStatus>>()
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error('child stuck timeout'));

    await expect(cache.get(entry, 'stats', fetcher)).resolves.toEqual(initial);
    clock += SESSION_STATS_CACHE_TTL_MS;
    await expect(cache.get(entry, 'stats', fetcher)).rejects.toThrow(
      'child stuck timeout',
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached snapshots and prevents post-invalidation callers from joining a stale in-flight RPC', async () => {
    const clock = 5_000;
    const cache = new SessionStatusReadCache({ now: () => clock });
    const entry = { id: 's-1' };

    let resolveStale!: (value: ServeSessionStatsStatus) => void;
    let resolveFresh!: (value: ServeSessionStatsStatus) => void;
    const staleStats = makeStats('s-1', 1, 100);
    const freshStats = makeStats('s-1', 2, 450);

    const fetcher = vi
      .fn<() => Promise<ServeSessionStatsStatus>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFresh = resolve;
          }),
      );

    const beforeTurnEnd = cache.get(entry, 'stats', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Turn settles before the pre-settlement stats RPC resolves.
    cache.invalidate(entry, 'stats');

    // Post-turn caller must start a fresh RPC instead of joining the stale one.
    const afterTurnEnd = cache.get(entry, 'stats', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Even if the stale RPC resolves after the fresh RPC, it must not overwrite
    // the fresh snapshot.
    resolveFresh(freshStats);
    await expect(afterTurnEnd).resolves.toEqual(freshStats);

    resolveStale(staleStats);
    await expect(beforeTurnEnd).resolves.toEqual(staleStats);

    // Subsequent poll within TTL must observe freshStats, not staleStats.
    await expect(cache.get(entry, 'stats', fetcher)).resolves.toEqual(
      freshStats,
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('isolates distinct SessionEntry instances even if a sessionId is recreated', async () => {
    const cache = new SessionStatusReadCache();
    const firstEntry = { id: 's-1' };
    const recreatedEntry = { id: 's-1' };
    const s1 = makeStats('s-1', 5);
    const s2 = makeStats('s-1', 0);
    const fetcher = vi
      .fn<() => Promise<ServeSessionStatsStatus>>()
      .mockResolvedValueOnce(s1)
      .mockResolvedValueOnce(s2);

    await expect(cache.get(firstEntry, 'stats', fetcher)).resolves.toEqual(s1);
    await expect(cache.get(recreatedEntry, 'stats', fetcher)).resolves.toEqual(
      s2,
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe('bridge getSessionStatsStatus caching', () => {
  it('coalesces concurrent polls, serves cached snapshot within TTL, invalidates on prompt completion, and rejects after close', async () => {
    let promptCount = 0;
    let releaseFirstStats!: () => void;
    let firstStatsPending = true;
    const firstStatsGate = new Promise<void>((resolve) => {
      releaseFirstStats = resolve;
    });

    const handle = makeChannel({
      promptImpl: async () => {
        promptCount += 1;
        return { stopReason: 'end_turn' as const };
      },
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionStats) {
          if (firstStatsPending) {
            firstStatsPending = false;
            await firstStatsGate;
          }
          const sessionId =
            typeof params['sessionId'] === 'string'
              ? params['sessionId']
              : 'unknown';
          return makeStats(
            sessionId,
            promptCount,
            (promptCount + 1) * 100,
          ) as unknown as Record<string, unknown>;
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const countStatsCalls = () =>
      handle.agent.extMethodCalls.filter(
        ({ method }) => method === SERVE_STATUS_EXT_METHODS.sessionStats,
      ).length;

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const { sessionId } = session;

      // Concurrent polls coalesce into one RPC.
      const p1 = bridge.getSessionStatsStatus(sessionId);
      const p2 = bridge.getSessionStatsStatus(sessionId);
      releaseFirstStats();
      const [s1, s2] = await Promise.all([p1, p2]);
      expect(countStatsCalls()).toBe(1);
      expect(s1.promptCount).toBe(0);
      expect(s2).toEqual(s1);

      // Immediate repeat poll within TTL hits cache without another RPC.
      const s3 = await bridge.getSessionStatsStatus(sessionId);
      expect(countStatsCalls()).toBe(1);
      expect(s3).toEqual(s1);

      // Completing a prompt immediately invalidates the fresh cache so
      // post-turn callers (e.g. sub-agent token delta accounting) read fresh
      // stats right away.
      await bridge.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
      const afterTurn = await bridge.getSessionStatsStatus(sessionId);
      expect(countStatsCalls()).toBe(2);
      expect(afterTurn.promptCount).toBe(1);
      expect(afterTurn.models['qwen3-coder']?.tokens.total).toBe(200);

      // Closing the session immediately surfaces SessionNotFoundError even
      // while the prior snapshot would otherwise still be within TTL.
      await bridge.closeSession(sessionId);
      await expect(bridge.getSessionStatsStatus(sessionId)).rejects.toThrow(
        SessionNotFoundError,
      );
      expect(countStatsCalls()).toBe(2);
    } finally {
      await bridge.shutdown();
    }
  });

  it('invalidates cached stats immediately after rewindSession settles', async () => {
    let promptCount = 2;
    const handle = makeChannel({
      loadSessionImpl: () => ({
        _meta: {
          'qwen.session.loadReplay': {
            v: 1,
            updates: [
              {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'turn 1' },
                _meta: { promptId: 'daemon-1' },
              },
              {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'turn 2' },
                _meta: { promptId: 'daemon-2' },
              },
            ],
          },
        },
      }),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionStats) {
          const sessionId =
            typeof params['sessionId'] === 'string'
              ? params['sessionId']
              : 'unknown';
          return makeStats(
            sessionId,
            promptCount,
            promptCount * 100,
          ) as unknown as Record<string, unknown>;
        }
        if (method === SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots) {
          return {
            snapshots: [
              {
                promptId: 'native-2',
                daemonPromptId: 'daemon-2',
                turnIndex: 2,
              },
            ],
          };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionRewind) {
          promptCount = 1;
          return {
            targetTurnIndex: 2,
            filesChanged: [],
            filesFailed: [],
          };
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const countStatsCalls = () =>
      handle.agent.extMethodCalls.filter(
        ({ method }) => method === SERVE_STATUS_EXT_METHODS.sessionStats,
      ).length;

    try {
      const session = await bridge.loadSession({
        sessionId: SESS_A,
        workspaceCwd: WS_A,
        historyReplay: 'response',
      });

      // Warm cache and verify repeat hit within TTL.
      const before = await bridge.getSessionStatsStatus(session.sessionId);
      expect(before.promptCount).toBe(2);
      await expect(
        bridge.getSessionStatsStatus(session.sessionId),
      ).resolves.toEqual(before);
      expect(countStatsCalls()).toBe(1);

      // Rewinding must invalidate the fresh cache so an immediate follow-up
      // stats poll queries fresh post-rewind counts instead of serving stale 2.
      await bridge.rewindSession(session.sessionId, { promptId: 'native-2' });
      const after = await bridge.getSessionStatsStatus(session.sessionId);
      expect(countStatsCalls()).toBe(2);
      expect(after.promptCount).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });

  // Non-prompt settlement sites own no prompt slot, so nothing else would
  // invalidate what their work changed: each must detach the fresh snapshot.
  it.each([{ site: 'side-request' }, { site: 'automatic-turn' }])(
    'invalidates cached stats immediately after a $site settles',
    async ({ site }) => {
      let promptCount = 1;
      const handle = makeChannel({
        extMethodImpl: async (method, params) => {
          const sessionId =
            typeof params['sessionId'] === 'string'
              ? params['sessionId']
              : 'unknown';
          if (method === SERVE_STATUS_EXT_METHODS.sessionStats) {
            return makeStats(
              sessionId,
              promptCount,
              promptCount * 100,
            ) as unknown as Record<string, unknown>;
          }
          if (method === SERVE_CONTROL_EXT_METHODS.sessionRecap) {
            promptCount = 2;
            return { sessionId, recap: 'settled' };
          }
          return {};
        },
      });
      // Freeze the clock BEFORE the bridge exists: SessionStatsCache binds
      // `now` in its constructor, so a later spy would not reach it. Without
      // this, a host stall past the TTL would satisfy the RPC-count assertion
      // by plain expiry and the witness would silently stop biting.
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      const countStatsCalls = () =>
        handle.agent.extMethodCalls.filter(
          ({ method }) => method === SERVE_STATUS_EXT_METHODS.sessionStats,
        ).length;

      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const { sessionId } = session;

        const before = await bridge.getSessionStatsStatus(sessionId);
        expect(before.promptCount).toBe(1);
        await expect(bridge.getSessionStatsStatus(sessionId)).resolves.toEqual(
          before,
        );
        expect(countStatsCalls()).toBe(1);

        if (site === 'side-request') {
          await bridge.generateSessionRecap(sessionId);
        } else {
          await handle.agentConnection.extNotification('_qwencode/start_turn', {
            sessionId,
            source: 'goal',
          });
          promptCount = 2;
          await handle.agentConnection.extNotification('_qwencode/end_turn', {
            sessionId,
            source: 'goal',
            reason: '',
            promptId: `${sessionId}########1`,
          });
        }

        // The frozen clock pins `expiresAt`, so expiry cannot produce this
        // RPC at any wall-clock delay: settlement invalidation is the only
        // possible cause. No stall is needed or meaningful here.
        const after = await bridge.getSessionStatsStatus(sessionId);
        expect(countStatsCalls()).toBe(2);
        expect(after.promptCount).toBe(2);
      } finally {
        nowSpy.mockRestore();
        await bridge.shutdown();
      }
    },
  );
});
