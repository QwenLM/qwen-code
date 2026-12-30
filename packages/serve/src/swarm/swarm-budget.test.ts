/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ServeSessionStatsStatus } from '@qwen-code/acp-protocol/child/families/context-status.js';
import {
  SwarmBudgetTracker,
  SWARM_PING_PONG_THRESHOLD,
} from './swarm-budget.js';

function makeStats(opts: {
  sessionId?: string;
  promptCount?: number;
  models?: Record<
    string,
    {
      prompt: number;
      cached: number;
      candidates: number;
      thoughts?: number;
      total?: number;
    }
  >;
  totalToolCalls?: number;
  toolCounts?: Record<string, number>;
}): ServeSessionStatsStatus {
  const models: ServeSessionStatsStatus['models'] = {};
  for (const [modelId, t] of Object.entries(opts.models ?? {})) {
    const thoughts = t.thoughts ?? 0;
    const total = t.total ?? t.prompt + Math.max(t.candidates, thoughts);
    models[modelId] = {
      api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
      tokens: {
        prompt: t.prompt,
        cached: t.cached,
        candidates: t.candidates,
        thoughts,
        total,
      },
    };
  }

  const byName: ServeSessionStatsStatus['tools']['byName'] = {};
  let inferredTools = 0;
  for (const [name, count] of Object.entries(opts.toolCounts ?? {})) {
    inferredTools += count;
    byName[name] = {
      count,
      success: count,
      fail: 0,
      durationMs: 10,
      decisions: { accept: 0, reject: 0, modify: 0, auto_accept: count },
    };
  }

  return {
    v: 1,
    sessionId: opts.sessionId ?? 'sess-1',
    workspaceCwd: '/tmp/ws',
    sessionStartTimeMs: 1_700_000_000_000,
    durationMs: 1_000,
    promptCount: opts.promptCount ?? 1,
    models,
    sources: [],
    tools: {
      totalCalls: opts.totalToolCalls ?? inferredTools,
      totalSuccess: opts.totalToolCalls ?? inferredTools,
      totalFail: 0,
      totalDurationMs: 10,
      byName,
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
  };
}

describe('SwarmBudgetTracker', () => {
  it('aggregates tokens, cache hit rate, coordinator share, and coordination tool ratio', () => {
    const tracker = new SwarmBudgetTracker();

    tracker.recordMemberStats(
      'coordinator',
      'coordinator',
      makeStats({
        sessionId: 'coord-1',
        promptCount: 3,
        models: {
          'qwen-max': {
            prompt: 20_000,
            cached: 16_000,
            candidates: 2_000,
            thoughts: 500,
            total: 22_000,
          },
        },
        toolCounts: {
          mcp__swarm__swarm: 2,
          mcp__swarm__post_message: 3,
          read_file: 5,
        },
      }),
    );

    tracker.recordMemberStats(
      'worker-1',
      'worker',
      makeStats({
        sessionId: 'w-1',
        promptCount: 6,
        models: {
          'qwen-coder': {
            prompt: 80_000,
            cached: 64_000,
            candidates: 8_000,
            thoughts: 1_000,
            total: 88_000,
          },
        },
        toolCounts: {
          mcp__swarm__post_message: 2,
          mcp__swarm__swarm_wait: 1,
          edit_file: 12,
          run_shell_command: 5,
        },
      }),
    );

    const summary = tracker.getSummary();
    expect(summary.promptTokens).toBe(100_000);
    expect(summary.cachedTokens).toBe(80_000);
    expect(summary.uncachedPromptTokens).toBe(20_000);
    expect(summary.candidateTokens).toBe(10_000);
    expect(summary.thoughtTokens).toBe(1_500);
    expect(summary.totalTokens).toBe(110_000);
    expect(summary.cacheHitRate).toBeCloseTo(0.8, 6);
    expect(summary.coordinatorShare).toBeCloseTo(22_000 / 110_000, 6);
    expect(summary.swarmToolCalls).toBe(8);
    expect(summary.totalToolCalls).toBe(30);
    expect(summary.coordinationToolRatio).toBeCloseTo(8 / 30, 6);
    expect(tracker.formatKpiLines()[0]).toContain('totalTokens=110000');
  });

  it('returns zero ratios cleanly when no stats have been recorded', () => {
    const tracker = new SwarmBudgetTracker();
    const summary = tracker.getSummary();
    expect(summary.totalTokens).toBe(0);
    expect(summary.cacheHitRate).toBe(0);
    expect(summary.coordinatorShare).toBe(0);
    expect(summary.coordinationToolRatio).toBe(0);
    expect(tracker.canAddWorkers()).toEqual({ allowed: true });
  });

  it('enforces one-shot 80% soft warning and 100% hard circuit-breaker for maxTokens', () => {
    const tracker = new SwarmBudgetTracker({ maxTokens: 100_000 });

    const r1 = tracker.recordMemberStats(
      'worker-1',
      'worker',
      makeStats({
        models: { m: { prompt: 70_000, cached: 50_000, candidates: 5_000 } },
      }),
    );
    expect(r1.softWarned).toBe(false);
    expect(r1.softWarningTriggered).toBe(false);
    expect(r1.hardTripped).toBe(false);
    expect(tracker.canAddWorkers().allowed).toBe(true);

    // Cross 80% threshold -> soft warning triggers once.
    const r2 = tracker.recordMemberStats(
      'worker-1',
      'worker',
      makeStats({
        models: { m: { prompt: 78_000, cached: 50_000, candidates: 5_000 } },
      }),
    );
    expect(r2.utilization).toBeCloseTo(0.83, 6);
    expect(r2.softWarned).toBe(true);
    expect(r2.softWarningTriggered).toBe(true);
    expect(r2.softWarningMessage).toContain('soft warning');
    expect(r2.hardTripped).toBe(false);
    expect(tracker.canAddWorkers().allowed).toBe(true);

    // Further growth at 90% must NOT re-fire the one-shot soft warning.
    const r3 = tracker.recordMemberStats(
      'worker-1',
      'worker',
      makeStats({
        models: { m: { prompt: 85_000, cached: 50_000, candidates: 5_000 } },
      }),
    );
    expect(r3.softWarned).toBe(true);
    expect(r3.softWarningTriggered).toBe(false);
    expect(r3.hardTripped).toBe(false);

    // Cross 100% -> hard circuit-breaker blocks addWorkers.
    const r4 = tracker.recordMemberStats(
      'worker-1',
      'worker',
      makeStats({
        models: { m: { prompt: 96_000, cached: 50_000, candidates: 5_000 } },
      }),
    );
    expect(r4.hardTripped).toBe(true);
    expect(r4.hardTripTriggered).toBe(true);
    expect(r4.hardBlockMessage).toContain('Budget exceeded');

    const addCheck = tracker.canAddWorkers();
    expect(addCheck.allowed).toBe(false);
    expect(addCheck.reason).toContain('Budget exceeded');
  });

  it('enforces maxCostUsd thresholds using token pricing', () => {
    const tracker = new SwarmBudgetTracker({
      maxCostUsd: 1.0,
      tokenPricing: {
        uncachedInputPerMillion: 10,
        cachedInputPerMillion: 1,
        outputPerMillion: 20,
      },
    });

    // 50k uncached ($0.50) + 100k cached ($0.10) + 10k output ($0.20) = $0.80 (80%).
    const r1 = tracker.recordMemberStats(
      'worker-1',
      'worker',
      makeStats({
        models: {
          m: { prompt: 150_000, cached: 100_000, candidates: 10_000 },
        },
      }),
    );
    expect(r1.costUtilization).toBeCloseTo(0.8, 6);
    expect(r1.softWarningTriggered).toBe(true);
    expect(r1.hardTripped).toBe(false);

    // Add 15k output (+$0.30 -> $1.10 = 110%).
    const r2 = tracker.recordMemberStats(
      'worker-1',
      'worker',
      makeStats({
        models: {
          m: { prompt: 150_000, cached: 100_000, candidates: 25_000 },
        },
      }),
    );
    expect(r2.hardTripped).toBe(true);
    expect(tracker.canAddWorkers().allowed).toBe(false);
  });

  it('rejects non-positive budget limits', () => {
    expect(() => new SwarmBudgetTracker({ maxTokens: 0 })).toThrow(/maxTokens/);
    expect(() => new SwarmBudgetTracker({ maxCostUsd: -5 })).toThrow(
      /maxCostUsd/,
    );
  });

  it('gracefully skips when getSessionStatsStatus is unavailable and preserves snapshots on errors', async () => {
    const tracker = new SwarmBudgetTracker({ maxTokens: 10_000 });
    const skipped = await tracker.refreshFromBridge(
      [{ name: 'coordinator', role: 'coordinator', sessionId: 'c1' }],
      undefined,
    );
    expect(skipped.utilization).toBe(0);

    const getStats = vi
      .fn<(sessionId: string) => Promise<ServeSessionStatsStatus>>()
      .mockResolvedValueOnce(
        makeStats({
          sessionId: 'c1',
          models: { m: { prompt: 8_500, cached: 0, candidates: 0 } },
        }),
      )
      .mockRejectedValueOnce(new Error('session closed'));

    const first = await tracker.refreshFromBridge(
      [{ name: 'coordinator', role: 'coordinator', sessionId: 'c1' }],
      getStats,
    );
    expect(first.softWarningTriggered).toBe(true);
    expect(tracker.getSummary().totalTokens).toBe(8_500);

    // Subsequent bridge error keeps the previously recorded token count.
    const second = await tracker.refreshFromBridge(
      [{ name: 'coordinator', role: 'coordinator', sessionId: 'c1' }],
      getStats,
    );
    expect(second.softWarningTriggered).toBe(false);
    expect(tracker.getSummary().totalTokens).toBe(8_500);
  });

  it('tracks per-member promptCount deltas across watchdog checks', () => {
    const tracker = new SwarmBudgetTracker();
    tracker.recordMemberStats(
      'coordinator',
      'coordinator',
      makeStats({ promptCount: 2 }),
    );
    tracker.recordMemberStats(
      'worker-1',
      'worker',
      makeStats({ promptCount: 5 }),
    );

    expect(tracker.peekWatchdogPromptDeltas()).toEqual({
      coordinator: 2,
      'worker-1': 5,
    });
    expect(tracker.consumeWatchdogPromptDeltas()).toEqual({
      coordinator: 2,
      'worker-1': 5,
    });
    expect(tracker.consumeWatchdogPromptDeltas()).toEqual({
      coordinator: 0,
      'worker-1': 0,
    });

    tracker.recordMemberStats(
      'worker-1',
      'worker',
      makeStats({ promptCount: 8 }),
    );
    expect(
      tracker.consumeWatchdogPromptDeltas([
        'coordinator',
        'worker-1',
        'worker-2',
      ]),
    ).toEqual({
      coordinator: 0,
      'worker-1': 3,
      'worker-2': 0,
    });
  });

  it('detects ping-pong chatter at >= 4 consecutive Swarm-only rounds and resets on non-Swarm tool growth', () => {
    const tracker = new SwarmBudgetTracker();
    tracker.recordMemberStats(
      'alice',
      'worker',
      makeStats({ toolCounts: { mcp__swarm__post_message: 1, read_file: 2 } }),
    );
    tracker.recordMemberStats(
      'bob',
      'worker',
      makeStats({ toolCounts: { mcp__swarm__post_message: 1, edit_file: 1 } }),
    );

    expect(tracker.recordPeerExchange('alice', 'bob').triggered).toBe(false);
    // Repeated same-direction message does not advance alternation count.
    const sameDir = tracker.recordPeerExchange('alice', 'bob');
    expect(sameDir.consecutiveRounds).toBe(1);
    expect(sameDir.triggered).toBe(false);

    expect(tracker.recordPeerExchange('bob', 'alice').consecutiveRounds).toBe(
      2,
    );
    expect(tracker.recordPeerExchange('alice', 'bob').consecutiveRounds).toBe(
      3,
    );

    // 4th consecutive round with 0 non-Swarm tool growth triggers warning.
    const round4 = tracker.recordPeerExchange('bob', 'alice');
    expect(round4.consecutiveRounds).toBe(SWARM_PING_PONG_THRESHOLD);
    expect(round4.triggered).toBe(true);
    expect(round4.warning).toContain('Ping-pong chatter detected');
    expect(round4.warning).toContain('@alice');
    expect(round4.warning).toContain('@bob');

    // Non-Swarm tool progress resets the pair streak.
    tracker.recordMemberStats(
      'alice',
      'worker',
      makeStats({ toolCounts: { mcp__swarm__post_message: 4, read_file: 3 } }),
    );
    const resetRound = tracker.recordPeerExchange('alice', 'bob');
    expect(resetRound.consecutiveRounds).toBe(1);
    expect(resetRound.triggered).toBe(false);
  });

  it('preserves prior session spend when a member name is reused with a new sessionId', () => {
    const tracker = new SwarmBudgetTracker({ maxTokens: 100_000 });

    // Original alice session spends 75k tokens across 4 prompts.
    tracker.recordMemberStats(
      'alice',
      'worker',
      makeStats({
        sessionId: 'sess-alice-1',
        promptCount: 4,
        models: { m: { prompt: 70_000, cached: 50_000, candidates: 5_000 } },
      }),
    );
    expect(tracker.consumeWatchdogPromptDeltas(['alice'])).toEqual({
      alice: 4,
    });
    expect(tracker.getSummary().totalTokens).toBe(75_000);

    // alice is killed and re-added with the same name and a fresh sessionId spending 30k tokens.
    const evalAfterReuse = tracker.recordMemberStats(
      'alice',
      'worker',
      makeStats({
        sessionId: 'sess-alice-2',
        promptCount: 2,
        models: { m: { prompt: 25_000, cached: 10_000, candidates: 5_000 } },
      }),
    );

    // Combined spend is 75k + 30k = 105k -> 100% hard circuit-breaker trips (no bypass!).
    expect(tracker.getSummary().totalTokens).toBe(105_000);
    expect(evalAfterReuse.hardTripped).toBe(true);
    expect(tracker.canAddWorkers().allowed).toBe(false);
    // Watchdog prompt deltas reset cleanly for the replacement session.
    expect(tracker.consumeWatchdogPromptDeltas(['alice'])).toEqual({
      alice: 2,
    });
  });
});
