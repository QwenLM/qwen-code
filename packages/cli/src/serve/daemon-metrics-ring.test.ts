/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  aggregateManagedChildResources,
  DaemonMetricsRing,
  dedupeManagedRuntimesByBridge,
  MAX_ROUTES_PER_WINDOW,
  type ChildResourceBridgeLike,
  type DaemonMetricsGauges,
} from './daemon-metrics-ring.js';
import { computeCpuPercent } from '@qwen-code/serve/support/runtime/cpu-percent.js';

const GAUGES: DaemonMetricsGauges = {
  cpuPercent: 12,
  rssBytes: 100,
  heapUsedBytes: 50,
  activeSessions: 2,
  activePrompts: 1,
  queuedPrompts: 3,
  eventLoopLagP99Ms: 3,
  sseConnections: 4,
  wsConnections: 1,
  acpConnections: 2,
  rateLimitRejected: 5,
  childCpuPercent: 7,
  childRssBytes: 200,
};

describe('DaemonMetricsRing', () => {
  it('sums requests/errors and computes latency percentiles per window', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordRequest(10, 200);
    ring.recordRequest(20, 200);
    ring.recordRequest(30, 500); // error (5xx)
    ring.recordRequest(100, 404); // error (4xx)
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    expect(b.requests).toBe(4);
    expect(b.errors).toBe(2);
    // nearest-rank p50 of [10,20,30,100] -> ceil(.5*4)=2 -> idx1 -> 20
    expect(b.latencyP50Ms).toBe(20);
    expect(b.latencyP95Ms).toBe(100);
    // gauges are snapshot verbatim at seal time
    expect(b.rssBytes).toBe(100);
    expect(b.activePrompts).toBe(1);
    expect(b.eventLoopLagP99Ms).toBe(3);
    expect(b.t).toBe(1000);
  });

  it('sums token increments and counts completed prompts', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordTokens(100, 20);
    ring.recordTokens(50, 10); // a second round in the same window
    ring.recordPromptDuration(1200);
    ring.recordPromptQueueWait(300);
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    expect(b.tokensIn).toBe(150);
    expect(b.tokensOut).toBe(30);
    expect(b.promptsCompleted).toBe(1);
    expect(b.promptDurationP95Ms).toBe(1200);
    expect(b.promptQueueWaitP95Ms).toBe(300);
  });

  it('records LLM round-trip + pipe bytes, snapshots new gauges, and resets them', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordLlmDuration(2000);
    ring.recordLlmDuration(8000);
    ring.recordPipe('inbound', 1024);
    ring.recordPipe('inbound', 512);
    ring.recordPipe('outbound', 256);
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    // LLM round-trip percentiles over [2000, 8000]
    expect(b.llmApiP50Ms).toBe(2000);
    expect(b.llmApiP95Ms).toBe(8000);
    // pipe bytes summed per direction
    expect(b.pipeInBytes).toBe(1536);
    expect(b.pipeOutBytes).toBe(256);
    // new gauges snapshot verbatim
    expect(b.cpuPercent).toBe(12);
    expect(b.queuedPrompts).toBe(3);
    expect(b.sseConnections).toBe(4);
    expect(b.wsConnections).toBe(1);
    expect(b.acpConnections).toBe(2);
    expect(b.rateLimitRejected).toBe(5);
    expect(b.childCpuPercent).toBe(7);
    expect(b.childRssBytes).toBe(200);
    // window aggregates reset on the next seal
    ring.sample(2000, GAUGES);
    const nb = ring.snapshot()[1];
    expect(nb.llmApiP50Ms).toBe(0);
    expect(nb.pipeInBytes).toBe(0);
    expect(nb.pipeOutBytes).toBe(0);
  });

  it('sums model API errors + automatic retries per window and resets them', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordApiActivity(1, 1); // a transient error that was retried
    ring.recordApiActivity(2, 0); // two errors in a later round, no retry
    ring.recordApiActivity(0, 3); // three retries in another round
    // Malformed / non-positive increments are ignored, never poison the total.
    ring.recordApiActivity(Number.NaN, -5);
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    expect(b.llmApiErrors).toBe(3);
    expect(b.llmApiRetries).toBe(4);
    // Window aggregates reset on the next seal (idle window reads clean zero).
    ring.sample(2000, GAUGES);
    const nb = ring.snapshot()[1];
    expect(nb.llmApiErrors).toBe(0);
    expect(nb.llmApiRetries).toBe(0);
  });

  it('resets accumulators after each seal (idle window reads clean zero)', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordRequest(10, 200);
    ring.recordTokens(100, 20);
    ring.sample(1000, GAUGES);
    ring.sample(2000, GAUGES); // no activity in the second window
    const buckets = ring.snapshot();
    expect(buckets).toHaveLength(2);
    expect(buckets[1].requests).toBe(0);
    expect(buckets[1].tokensIn).toBe(0);
    expect(buckets[1].latencyP50Ms).toBe(0);
    // gauges still reported even in an idle window
    expect(buckets[1].activeSessions).toBe(2);
  });

  it('evicts oldest buckets past capacity, preserving order', () => {
    const ring = new DaemonMetricsRing({ capacity: 3 });
    for (let i = 0; i < 5; i++) {
      ring.recordRequest(i, 200);
      ring.sample(i * 1000, GAUGES);
    }
    const buckets = ring.snapshot();
    expect(buckets).toHaveLength(3);
    // t=0 and t=1000 evicted; retained oldest→newest is 2000,3000,4000
    expect(buckets.map((b) => b.t)).toEqual([2000, 3000, 4000]);
  });

  it('rejects non-finite / negative inputs defensively', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordTokens(NaN, -5); // both rejected
    ring.recordRequest(-1, 200); // counts, but -1 not sampled for percentile
    ring.recordPromptQueueWait(Infinity); // rejected from percentile sample
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    expect(b.tokensIn).toBe(0);
    expect(b.tokensOut).toBe(0);
    expect(b.requests).toBe(1);
    expect(b.latencyP50Ms).toBe(0);
    expect(b.promptQueueWaitP95Ms).toBe(0);
  });

  it('rejects non-finite / negative pipe byte counts defensively', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordPipe('inbound', NaN); // rejected
    ring.recordPipe('inbound', -100); // rejected (negative)
    ring.recordPipe('outbound', Infinity); // rejected
    ring.recordPipe('outbound', -1); // rejected (negative)
    ring.recordPipe('inbound', 512); // valid → counts
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    expect(b.pipeInBytes).toBe(512);
    expect(b.pipeOutBytes).toBe(0);
  });

  it('caps per-window percentile samples but still counts every request', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    // Push well past MAX_SAMPLES_PER_WINDOW (4096) durations in one window.
    for (let i = 0; i < 5000; i++) {
      ring.recordRequest(i + 1, 200); // duration 1..5000, all finite/positive
    }
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    // The plain counter accrues the full 5000 requests past the cap...
    expect(b.requests).toBe(5000);
    // ...but only the first 4096 durations feed the percentile sample, so p95
    // is nearest-rank over [1..4096] = ceil(0.95*4096)=3892 → 3892. Were the
    // full 5000 sampled it would be ceil(0.95*5000)=4750 → 4750, so this value
    // pins the truncation.
    expect(b.latencyP95Ms).toBe(3892);
  });

  it('sanitizes non-finite gauges to 0 so they never serialize as JSON null', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.sample(1000, {
      ...GAUGES,
      cpuPercent: NaN,
      eventLoopLagP99Ms: Number.POSITIVE_INFINITY,
      rssBytes: Number.NEGATIVE_INFINITY,
    });
    const [b] = ring.snapshot();
    expect(b.cpuPercent).toBe(0);
    expect(b.eventLoopLagP99Ms).toBe(0);
    expect(b.rssBytes).toBe(0);
    // finite gauges still pass through untouched
    expect(b.activeSessions).toBe(2);
    expect(b.childRssBytes).toBe(200);
  });

  it('snapshot returns a copy (mutating it does not corrupt the ring)', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.sample(1000, GAUGES);
    const snap = ring.snapshot();
    snap.push({ ...snap[0], t: 9999 });
    expect(ring.snapshot()).toHaveLength(1);
  });
  it('aggregates slow routes across open and recent sealed windows and evicts old ones', () => {
    const ring = new DaemonMetricsRing({ capacity: 20 });
    ring.recordRequest(80, 200, 'GET /fast', 1_000);
    ring.recordRequest(
      1_200,
      200,
      'GET /workspaces/:workspace/autofix-pr/watches',
      1_100,
    );
    ring.recordRequest(
      600,
      200,
      'GET /workspaces/:workspace/autofix-pr/watches',
      1_200,
    );
    // Visible immediately in the open window before sealing.
    expect(ring.slowRoutesSnapshot({ nowMs: 1_200 })).toEqual([
      {
        route: 'GET /workspaces/:workspace/autofix-pr/watches',
        count: 2,
        maxMs: 1_200,
        avgMs: 900,
        slowCount: 2,
        lastSeenAtMs: 1_200,
      },
    ]);

    ring.sample(5_000, GAUGES);
    ring.recordRequest(
      2_400,
      200,
      'GET /workspaces/:workspace/sessions',
      6_000,
    );
    ring.recordRequest(400, 200, 'GET /workspaces/:workspace/sessions', 6_100);
    // Cross-window merge on the SAME route across two sealed windows + open window:
    ring.recordRequest(
      1_500,
      200,
      'GET /workspaces/:workspace/autofix-pr/watches',
      6_200,
    );
    ring.sample(10_000, GAUGES);
    ring.recordRequest(
      100,
      200,
      'GET /workspaces/:workspace/autofix-pr/watches',
      11_000,
    );
    expect(ring.slowRoutesSnapshot({ nowMs: 11_000 })).toEqual([
      {
        route: 'GET /workspaces/:workspace/sessions',
        count: 2,
        maxMs: 2_400,
        avgMs: 1_400,
        slowCount: 2,
        lastSeenAtMs: 6_100,
      },
      {
        route: 'GET /workspaces/:workspace/autofix-pr/watches',
        count: 4,
        maxMs: 1_500,
        avgMs: 850,
        slowCount: 3,
        lastSeenAtMs: 11_000,
      },
    ]);

    // Double-call idempotency: repeated reads return identical results.
    const snap1 = ring.slowRoutesSnapshot({ nowMs: 11_000 });
    const snap2 = ring.slowRoutesSnapshot({ nowMs: 11_000 });
    expect(snap1).toEqual(snap2);

    // Pin 12-window retention from BOTH below and above: the 1500 ms peak was
    // sealed at t=10_000 (1st of its 12 retained slots); after 11 more seals
    // (12 retained sealed windows total) it is still present, and the 12th more
    // seal evicts it (leaving only the 100 ms sample < 250 ms).
    for (let i = 0; i < 11; i++) {
      ring.sample(15_000 + i * 5_000, GAUGES);
    }
    expect(
      ring.slowRoutesSnapshot({ nowMs: 65_000 }).map((r) => r.route),
    ).toEqual([
      'GET /workspaces/:workspace/sessions',
      'GET /workspaces/:workspace/autofix-pr/watches',
    ]);
    ring.sample(15_000 + 11 * 5_000, GAUGES);
    expect(ring.slowRoutesSnapshot({ nowMs: 70_000 })).toEqual([]);
  });

  it('expires slow routes by elapsed wall-clock time across a sampling gap, including the open window (R6-5)', () => {
    // A host that sleeps for ten minutes seals only one more bucket, so
    // bucket-count retention (12) alone still holds the pre-gap window and
    // would report pre-sleep traffic as a "last ~60 s" hotspot.
    const ring = new DaemonMetricsRing({ capacity: 20 });
    ring.recordRequest(800, 200, 'GET /pre-sleep', 1_000);
    ring.sample(5_000, GAUGES);
    ring.sample(605_000, GAUGES);
    expect(ring.slowRoutesSnapshot({ nowMs: 605_000 })).toEqual([]);

    // Same expiry with no seal at all after the gap: the open window is bounded
    // by elapsed time too.
    const openRing = new DaemonMetricsRing({ capacity: 20 });
    openRing.recordRequest(800, 200, 'GET /pre-sleep', 1_000);
    expect(openRing.slowRoutesSnapshot({ nowMs: 601_000 })).toEqual([]);

    // Boundary from both sides, then a fresh route beside an expired one.
    const boundaryRing = new DaemonMetricsRing({ capacity: 20 });
    boundaryRing.recordRequest(800, 200, 'GET /at-horizon', 1_000);
    expect(
      boundaryRing.slowRoutesSnapshot({ nowMs: 61_000 }).map((r) => r.route),
    ).toEqual(['GET /at-horizon']);
    expect(boundaryRing.slowRoutesSnapshot({ nowMs: 61_001 })).toEqual([]);
    boundaryRing.recordRequest(900, 200, 'GET /fresh', 61_001);
    expect(
      boundaryRing.slowRoutesSnapshot({ nowMs: 61_001 }).map((r) => r.route),
    ).toEqual(['GET /fresh']);

    // Same route completing again after the gap, with no seal in between: the
    // open window must not fold the pre-gap peak into the post-gap traffic.
    const spanningRing = new DaemonMetricsRing({ capacity: 20 });
    spanningRing.recordRequest(2_000, 200, 'GET /same', 1_000);
    spanningRing.recordRequest(30, 200, 'GET /same', 601_000);
    expect(spanningRing.slowRoutesSnapshot({ nowMs: 601_000 })).toEqual([]);
    spanningRing.recordRequest(700, 200, 'GET /same', 601_100);
    expect(spanningRing.slowRoutesSnapshot({ nowMs: 601_100 })).toEqual([
      {
        route: 'GET /same',
        count: 2,
        maxMs: 700,
        avgMs: 365,
        slowCount: 1,
        lastSeenAtMs: 601_100,
      },
    ]);
  });

  it('keeps active routes above 155 templates and enforces the 256-route cap with peak-preserving eviction', () => {
    // Realistic broad slowdown (160 routes > old 64 cap): active route A never resets.
    const broadRing = new DaemonMetricsRing({ capacity: 10 });
    for (let i = 0; i < 200; i++) {
      broadRing.recordRequest(400, 200, 'GET /route/active-a', 1_000 + i);
    }
    for (let i = 0; i < 160; i++) {
      broadRing.recordRequest(450 + i, 200, `GET /route/other/${i}`, 2_000 + i);
    }
    broadRing.recordRequest(400, 200, 'GET /route/active-a', 3_000);
    broadRing.recordRequest(400, 200, 'GET /route/active-a', 3_001);
    const activeA = broadRing
      .slowRoutesSnapshot({ minMaxMs: 0, limit: 300, nowMs: 3_001 })
      .find((r) => r.route === 'GET /route/active-a');
    expect(activeA?.count).toBe(202);

    // Full cap of fast-only routes (inserted in DESCENDING duration order so
    // smallest-peak is LAST, not index 0 — distinguishing peak selection from FIFO):
    const ring = new DaemonMetricsRing({ capacity: 10 });
    for (let i = 0; i < MAX_ROUTES_PER_WINDOW; i++) {
      ring.recordRequest(
        MAX_ROUTES_PER_WINDOW - i,
        200,
        `GET /fast/${i}`,
        1_000 + i,
      );
    }
    ring.recordRequest(5_000, 200, 'GET /late-slow-hotspot', 2_000);
    const fastCapAll = ring.slowRoutesSnapshot({
      minMaxMs: 0,
      limit: 300,
      nowMs: 2_000,
    });
    expect(fastCapAll).toHaveLength(MAX_ROUTES_PER_WINDOW);
    expect(fastCapAll[0]?.route).toBe('GET /late-slow-hotspot');
    // Index 255 had duration 1ms (smallest peak, inserted last) -> evicted, while index 0 (256ms) stays.
    expect(
      fastCapAll.some(
        (r) => r.route === `GET /fast/${MAX_ROUTES_PER_WINDOW - 1}`,
      ),
    ).toBe(false);
    expect(fastCapAll.some((r) => r.route === 'GET /fast/0')).toBe(true);

    // Full cap of slow routes in DESCENDING peak order (index 0 = 555ms, index 255 = 300ms):
    // a slower newcomer evicts index 255 (smallest peak, inserted last), while a newcomer
    // not slower than any resident peak is dropped.
    const allSlowRing = new DaemonMetricsRing({ capacity: 10 });
    for (let i = 0; i < MAX_ROUTES_PER_WINDOW; i++) {
      allSlowRing.recordRequest(
        300 + (MAX_ROUTES_PER_WINDOW - 1 - i),
        200,
        `GET /slow/${i}`,
        1_000 + i,
      );
    }
    allSlowRing.recordRequest(9_000, 200, 'GET /worst-stall', 2_000);
    allSlowRing.recordRequest(260, 200, 'GET /below-all-peaks', 2_001);
    const slowCapAll = allSlowRing.slowRoutesSnapshot({
      minMaxMs: 0,
      limit: 300,
      nowMs: 2_001,
    });
    expect(slowCapAll).toHaveLength(MAX_ROUTES_PER_WINDOW);
    expect(slowCapAll[0]?.route).toBe('GET /worst-stall');
    expect(slowCapAll[0]?.maxMs).toBe(9_000);
    expect(
      slowCapAll.some(
        (r) => r.route === `GET /slow/${MAX_ROUTES_PER_WINDOW - 1}`,
      ),
    ).toBe(false);
    expect(slowCapAll.some((r) => r.route === 'GET /slow/0')).toBe(true);
    expect(slowCapAll.some((r) => r.route === 'GET /below-all-peaks')).toBe(
      false,
    );
  });

  it('aggregates turn critical-path summaries across windows, evicts old windows, and ignores malformed inputs', () => {
    const ring = new DaemonMetricsRing({ capacity: 2 });

    // Idle snapshot produces clean zeros (no NaNs).
    expect(ring.turnTimingSnapshot()).toEqual({
      samples: 0,
      completeSamples: 0,
      incompleteSamples: 0,
      durationP50Ms: 0,
      durationP95Ms: 0,
      avgMs: {
        sampling: 0,
        retryBackoff: 0,
        compaction: 0,
        autoReview: 0,
        userWait: 0,
        tools: 0,
        overhead: 0,
        unknown: 0,
      },
      milestonesP95Ms: {
        ttft: 0,
        firstVisibleText: 0,
        firstToolStart: 0,
      },
      incompleteReasons: {},
    });

    // Window 1: complete turn (will later be evicted past capacity=2).
    ring.recordTurnTiming({
      status: 'complete',
      outcome: 'ok',
      durationMs: 1000,
      durations: {
        samplingMs: 600,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 350,
        overheadMs: 50,
        unknownMs: 0,
      },
      milestones: { ttftMs: 120, firstVisibleTextMs: 180 },
    });
    ring.sample(1_000, GAUGES);

    // Window 2: complete turn + malformed payload (ignored).
    ring.recordTurnTiming({
      status: 'complete',
      outcome: 'ok',
      durationMs: 400,
      durations: {
        samplingMs: 200,
        retryBackoffMs: 40,
        compactionMs: 20,
        autoReviewMs: 10,
        userWaitMs: 30,
        toolsMs: 80,
        overheadMs: 15,
        unknownMs: 5,
      },
      milestones: {
        ttftMs: 60,
        firstVisibleTextMs: 90,
        firstToolStartMs: 250,
      },
    });
    ring.recordTurnTiming({
      status: 'complete',
      outcome: 'ok',
      durationMs: -10,
      durations: {
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 0,
        overheadMs: 0,
        unknownMs: 0,
      },
    });
    ring.sample(6_000, GAUGES);

    // Window 3: incomplete turn (evicts Window 1).
    ring.recordTurnTiming({
      status: 'incomplete',
      outcome: 'cancelled',
      durationMs: 200,
      incompleteReasons: ['unattributed_tool_batch'],
      milestones: { ttftMs: 50 },
    });
    ring.sample(11_000, GAUGES);

    // Open window: another complete turn.
    ring.recordTurnTiming({
      status: 'complete',
      outcome: 'ok',
      durationMs: 600,
      durations: {
        samplingMs: 300,
        retryBackoffMs: 60,
        compactionMs: 0,
        autoReviewMs: 30,
        userWaitMs: 50,
        toolsMs: 120,
        overheadMs: 35,
        unknownMs: 5,
      },
      milestones: {
        ttftMs: 100,
        firstVisibleTextMs: 130,
        firstToolStartMs: 300,
      },
    });

    // Retained: Window 2 (400ms complete), Window 3 (200ms incomplete), Open (600ms complete).
    expect(ring.turnTimingSnapshot()).toEqual({
      samples: 3,
      completeSamples: 2,
      incompleteSamples: 1,
      durationP50Ms: 400,
      durationP95Ms: 600,
      avgMs: {
        sampling: 250,
        retryBackoff: 50,
        compaction: 10,
        autoReview: 20,
        userWait: 40,
        tools: 100,
        overhead: 25,
        unknown: 5,
      },
      milestonesP95Ms: {
        ttft: 100,
        firstVisibleText: 130,
        firstToolStart: 300,
      },
      incompleteReasons: {
        unattributed_tool_batch: 1,
      },
    });
  });
});

describe('computeCpuPercent', () => {
  const cpu = (userUs: number, systemUs: number): NodeJS.CpuUsage => ({
    user: userUs,
    system: systemUs,
  });

  it('returns 0 when either sample is null (failed/absent read)', () => {
    expect(computeCpuPercent(null, cpu(1_000_000, 0), 1000, 1)).toBe(0);
    expect(computeCpuPercent(cpu(0, 0), null, 1000, 1)).toBe(0);
    expect(computeCpuPercent(null, null, 1000, 1)).toBe(0);
  });

  it('returns 0 for a non-positive window', () => {
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), 0, 1)).toBe(0);
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), -5, 1)).toBe(0);
  });

  it('returns 0 for a non-positive core count', () => {
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), 1000, 0)).toBe(0);
  });

  it('computes a normalized, clamped windowed percent', () => {
    // 1s of CPU (1e6 µs user) over a 1000ms wall window on 1 core = 100%.
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), 1000, 1)).toBe(100);
    // Same delta across 4 cores = 25%.
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), 1000, 4)).toBe(25);
    // 0.5s user + 0.5s system over 2000ms on 1 core = 50%.
    expect(computeCpuPercent(cpu(0, 0), cpu(500_000, 500_000), 2000, 1)).toBe(
      50,
    );
  });

  it('clamps a huge delta to 100 (phantom-spike guard)', () => {
    // An init baseline of {0,0} then a big first read would exceed 100 without
    // the clamp — the exact spike the null-init guard is designed to prevent.
    expect(computeCpuPercent(cpu(0, 0), cpu(999_000_000, 0), 1000, 1)).toBe(
      100,
    );
  });

  it('clamps a negative delta to 0 (non-monotonic cpuUsage)', () => {
    expect(computeCpuPercent(cpu(1_000_000, 0), cpu(0, 0), 1000, 1)).toBe(0);
  });
});

describe('aggregateManagedChildResources', () => {
  const runtimeWith = (bridge: ChildResourceBridgeLike) => ({ bridge });

  it('aggregates non-primary workspace children when primary has no live child', () => {
    const idlePrimary: ChildResourceBridgeLike = {
      isChannelLive: () => false,
      getChildResourceSnapshot: () => ({ rssBytes: 999, cpuPercent: 9 }),
    };
    const busySecondary: ChildResourceBridgeLike = {
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({
        rssBytes: 3_264_175_144,
        cpuPercent: 35,
      }),
    };
    const busyThird: ChildResourceBridgeLike = {
      liveChannelCount: 2,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({
        rssBytes: 512_000_000,
        cpuPercent: 12.5,
      }),
    };

    expect(
      aggregateManagedChildResources([
        runtimeWith(idlePrimary),
        runtimeWith(busySecondary),
        runtimeWith(busyThird),
      ]),
    ).toEqual({
      childCpuPercent: 47.5,
      childRssBytes: 3_264_175_144 + 512_000_000,
    });
  });

  it('preserves single-workspace behavior for live and idle primary bridges', () => {
    expect(
      aggregateManagedChildResources([
        runtimeWith({
          isChannelLive: () => true,
          getChildResourceSnapshot: () => ({
            rssBytes: 250_000_000,
            cpuPercent: 8,
          }),
        }),
      ]),
    ).toEqual({ childCpuPercent: 8, childRssBytes: 250_000_000 });

    expect(
      aggregateManagedChildResources([
        runtimeWith({
          isChannelLive: () => false,
          getChildResourceSnapshot: () => undefined,
        }),
      ]),
    ).toEqual({ childCpuPercent: 0, childRssBytes: 0 });
  });

  it('deduplicates repeated references to the same bridge instance', () => {
    const sharedBridge: ChildResourceBridgeLike = {
      liveChannelCount: 1,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({
        rssBytes: 1_000_000,
        cpuPercent: 20,
      }),
    };
    const otherBridge: ChildResourceBridgeLike = {
      liveChannelCount: 1,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({
        rssBytes: 500_000,
        cpuPercent: 10,
      }),
    };
    const runtimes = [
      runtimeWith(sharedBridge),
      runtimeWith(sharedBridge),
      runtimeWith(otherBridge),
    ];

    expect(dedupeManagedRuntimesByBridge(runtimes)).toHaveLength(2);
    expect(aggregateManagedChildResources(runtimes)).toEqual({
      childCpuPercent: 30,
      childRssBytes: 1_500_000,
    });
  });

  it('gates on liveChannelCount === 0, ignores non-finite/negative readings, and clamps CPU to 100', () => {
    const dormantSharded: ChildResourceBridgeLike = {
      liveChannelCount: 0,
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({ rssBytes: 100_000, cpuPercent: 50 }),
    };
    const corruptBridge: ChildResourceBridgeLike = {
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({
        rssBytes: Number.NaN,
        cpuPercent: -10,
      }),
    };
    const hotA: ChildResourceBridgeLike = {
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({ rssBytes: 400, cpuPercent: 70 }),
    };
    const hotB: ChildResourceBridgeLike = {
      isChannelLive: () => true,
      getChildResourceSnapshot: () => ({ rssBytes: 600, cpuPercent: 60 }),
    };

    expect(
      aggregateManagedChildResources([
        runtimeWith(dormantSharded),
        runtimeWith(corruptBridge),
        runtimeWith(hotA),
        runtimeWith(hotB),
      ]),
    ).toEqual({
      childCpuPercent: 100,
      childRssBytes: 1_000,
    });
  });
});
