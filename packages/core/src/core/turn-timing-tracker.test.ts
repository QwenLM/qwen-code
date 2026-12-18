/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { shutdownTelemetry } from '../telemetry/sdk.js';
import {
  subagentIdentityContext,
  subagentNameContext,
} from '../utils/subagentNameContext.js';
import {
  clearTurnTimingsForTesting,
  endAllTurnTimings,
  finishTurnTiming,
  getActiveTurnTiming,
  settleTurnTimingPromise,
  startTurnTiming,
  sweepExpiredTurnTimings,
  TURN_TIMING_TTL_MS,
  wrapActiveSamplingStream,
} from './turn-timing-tracker.js';

describe('turn-timing-tracker', () => {
  afterEach(() => {
    clearTurnTimingsForTesting();
  });

  it('tracks turn duration and milestones independently of OTel initialization and freezes once', () => {
    let clock = 1000;
    const tracker = startTurnTiming('session-1########1', {
      now: () => clock,
      epochNow: () => 1_700_000_000_000,
    });
    expect(tracker).toBeDefined();
    expect(getActiveTurnTiming('session-1########1')).toBe(tracker);

    clock = 1045;
    tracker!.markMilestone('ttft');
    clock = 1080;
    tracker!.markMilestone('ttft'); // ignored after first latch
    tracker!.markMilestone('firstVisibleText');
    clock = 1120;
    tracker!.markMilestone('firstToolStart');
    clock = 1250;

    const first = finishTurnTiming('session-1########1', 'ok', {
      expectedOwner: tracker,
    });
    expect(getActiveTurnTiming('session-1########1')).toBeUndefined();
    expect(first).toEqual({
      promptId: 'session-1########1',
      status: 'ok',
      startedAtEpochMs: 1_700_000_000_000,
      report: {
        status: 'complete',
        durations: {
          durationMs: 250,
          samplingMs: 0,
          retryBackoffMs: 0,
          compactionMs: 0,
          autoReviewMs: 0,
          userWaitMs: 0,
          toolsMs: 0,
          overheadMs: 250,
          unknownMs: 0,
        },
      },
      milestones: {
        ttftMs: 45,
        firstVisibleTextMs: 80,
        firstToolStartMs: 120,
      },
    });

    // Repeated finish on the tracker keeps the frozen snapshot intact.
    clock = 1999;
    tracker!.markMilestone('ttft', 1999);
    expect(tracker!.finish('cancelled')).toBe(first);
    expect(finishTurnTiming('session-1########1', 'cancelled')).toBeUndefined();
  });

  it('preserves host-owned trackers when client-owned starts arrive for the same promptId', () => {
    let clock = 100;
    const host = startTurnTiming('acp-prompt-1', {
      ownerKind: 'host',
      now: () => clock,
    });
    expect(host?.ownerKind).toBe('host');

    clock = 130;
    const clientAttempt = startTurnTiming('acp-prompt-1', {
      ownerKind: 'client',
      now: () => clock,
    });
    expect(clientAttempt).toBe(host);
    expect(host?.isFinalized()).toBe(false);
    expect(host?.getLastActivityAt()).toBe(130);
  });

  it('prevents a stale owner from closing a newer tracker registered under the same promptId', () => {
    let clock = 10;
    const first = startTurnTiming('shared-prompt', {
      ownerKind: 'client',
      now: () => clock,
    });
    clock = 50;
    const second = startTurnTiming('shared-prompt', {
      ownerKind: 'client',
      now: () => clock,
    });
    expect(second).not.toBe(first);
    expect(first?.isFinalized()).toBe(true);
    expect(first?.getFinalizedSnapshot()?.report).toEqual({
      status: 'incomplete',
      durationMs: 40,
      reasons: ['forced_teardown'],
    });

    clock = 90;
    expect(
      finishTurnTiming('shared-prompt', 'ok', { expectedOwner: first }),
    ).toBeUndefined();
    expect(getActiveTurnTiming('shared-prompt')).toBe(second);

    const settled = finishTurnTiming('shared-prompt', 'ok', {
      expectedOwner: second,
    });
    expect(settled?.status).toBe('ok');
    expect(settled?.report.status).toBe('complete');
    if (settled?.report.status === 'complete') {
      expect(settled.report.durations.durationMs).toBe(40);
    }
  });

  it('skips internal prompts and subagent contexts', () => {
    expect(startTurnTiming(undefined)).toBeUndefined();
    expect(startTurnTiming('')).toBeUndefined();
    expect(startTurnTiming('prompt_suggestion')).toBeUndefined();
    expect(
      startTurnTiming('side-query:permission_classifier_stage1'),
    ).toBeUndefined();

    const subagentResult = subagentIdentityContext.run(
      { id: 'sub-1', type: 'explore' },
      () => startTurnTiming('session-1########2'),
    );
    expect(subagentResult).toBeUndefined();
    expect(getActiveTurnTiming('session-1########2')).toBeUndefined();

    const namedSubagentResult = subagentNameContext.run('explore', () =>
      startTurnTiming('session-1########3'),
    );
    expect(namedSubagentResult).toBeUndefined();
    expect(getActiveTurnTiming('session-1########3')).toBeUndefined();
  });

  it('clears active trackers on shutdownTelemetry even when OTel SDK is not initialized', async () => {
    const tracker = startTurnTiming('shutdown-prompt', { now: () => 500 });
    expect(tracker).toBeDefined();
    await shutdownTelemetry();
    expect(getActiveTurnTiming('shutdown-prompt')).toBeUndefined();
    expect(tracker?.isFinalized()).toBe(true);
    expect(tracker?.getFinalizedSnapshot()?.status).toBe('cancelled');
    expect(tracker?.getFinalizedSnapshot()?.report).toEqual({
      status: 'incomplete',
      durationMs: expect.any(Number),
      reasons: ['forced_teardown'],
    });
  });

  it('reports incomplete when reasons are recorded and sweeps expired or shutdown trackers', () => {
    let clock = 1000;
    const incomplete = startTurnTiming('inc-1', { now: () => clock });
    incomplete!.markIncomplete('unattributed_tool_batch');
    clock = 1300;
    const incSnap = finishTurnTiming('inc-1', 'ok', {
      expectedOwner: incomplete,
    });
    expect(incSnap?.report).toEqual({
      status: 'incomplete',
      durationMs: 300,
      reasons: ['unattributed_tool_batch'],
    });

    const stale = startTurnTiming('stale-1', { now: () => 2000 });
    const fresh = startTurnTiming('fresh-1', { now: () => 2000 + 100_000 });
    expect(stale).toBeDefined();
    expect(fresh).toBeDefined();

    const swept = sweepExpiredTurnTimings(2000 + TURN_TIMING_TTL_MS + 1);
    expect(swept).toHaveLength(1);
    expect(swept[0]?.promptId).toBe('stale-1');
    expect(swept[0]?.report.status).toBe('incomplete');
    expect(getActiveTurnTiming('stale-1')).toBeUndefined();
    expect(getActiveTurnTiming('fresh-1')).toBe(fresh);

    const ended = endAllTurnTimings('cancelled');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.promptId).toBe('fresh-1');
    expect(ended[0]?.status).toBe('cancelled');
    expect(getActiveTurnTiming('fresh-1')).toBeUndefined();
  });

  it('settles settleTurnTimingPromise across ok, cancelled, and rejected outcomes', async () => {
    let clock = 100;
    const okTracker = startTurnTiming('promise-ok', {
      ownerKind: 'host',
      now: () => clock,
    });
    clock = 140;
    const val = await settleTurnTimingPromise(
      'promise-ok',
      okTracker,
      Promise.resolve({ stopReason: 'end_turn' as const }),
      (r) => (r.stopReason === 'end_turn' ? 'ok' : 'cancelled'),
    );
    expect(val).toEqual({ stopReason: 'end_turn' });
    expect(getActiveTurnTiming('promise-ok')).toBeUndefined();
    expect(okTracker?.getFinalizedSnapshot()?.status).toBe('ok');

    const cancelTracker = startTurnTiming('promise-cancel', {
      ownerKind: 'host',
      now: () => clock,
    });
    clock = 160;
    await settleTurnTimingPromise(
      'promise-cancel',
      cancelTracker,
      Promise.resolve({ stopReason: 'cancelled' as const }),
      (r) => (r.stopReason === 'cancelled' ? 'cancelled' : 'ok'),
    );
    expect(getActiveTurnTiming('promise-cancel')).toBeUndefined();
    expect(cancelTracker?.getFinalizedSnapshot()?.status).toBe('cancelled');

    const errTracker = startTurnTiming('promise-err', {
      ownerKind: 'host',
      now: () => clock,
    });
    clock = 180;
    await expect(
      settleTurnTimingPromise(
        'promise-err',
        errTracker,
        Promise.reject(new Error('failed')),
      ),
    ).rejects.toThrow('failed');
    expect(getActiveTurnTiming('promise-err')).toBeUndefined();
    expect(errTracker?.getFinalizedSnapshot()?.status).toBe('error');
  });

  it('carves retryBackoff out of sampling and leaves gaps as overhead', () => {
    let clock = 100;
    const tracker = startTurnTiming('sampling-retry', { now: () => clock });
    expect(tracker).toBeDefined();

    // 100..120: pre-request hook/overhead (20ms)
    clock = 120;
    const endSampling = tracker!.beginSampling();

    // 120..170: first attempt (50ms sampling), then 429 backoff 170..270 (100ms)
    clock = 170;
    tracker!.onRetryWait({ phase: 'start', waitId: 'w1', delayMs: 100 });
    clock = 270;
    tracker!.onRetryWait({ phase: 'end', waitId: 'w1' });

    // 270..330: second attempt succeeds (60ms sampling)
    clock = 330;
    endSampling();
    // Repeated close is a no-op.
    clock = 340;
    endSampling();

    // 330..350: post-stream overhead (20ms)
    clock = 350;
    const snap = finishTurnTiming('sampling-retry', 'ok', {
      expectedOwner: tracker,
    });
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 250,
        samplingMs: 110, // 50 + 60
        retryBackoffMs: 100,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 0,
        overheadMs: 40, // 20 + 20
        unknownMs: 0,
      },
    });
  });

  it('absorbs nested sampling, retryBackoff, and premature milestones inside compaction', async () => {
    let clock = 0;
    const tracker = startTurnTiming('compaction-absorb', { now: () => clock });
    expect(tracker).toBeDefined();

    await tracker!.withCompaction(async () => {
      clock = 20;
      const endNestedSampling = tracker!.beginSampling();
      clock = 50;
      tracker!.onRetryWait({ phase: 'start', waitId: 'cw1', delayMs: 30 });
      clock = 80;
      tracker!.onRetryWait({ phase: 'end', waitId: 'cw1' });
      // Any milestone emitted while compacting must not latch the main turn's TTFT.
      tracker!.markMilestone('ttft');
      clock = 100;
      endNestedSampling();
    });

    // Standalone stream-retry backoff outside sampling still records as retryBackoff.
    clock = 110;
    tracker!.onRetryWait({ phase: 'start', waitId: 'sw1', delayMs: 40 });
    clock = 150;
    tracker!.onRetryWait({ phase: 'end', waitId: 'sw1' });

    const endMainSampling = tracker!.beginSampling();
    clock = 180;
    tracker!.markMilestone('ttft');
    clock = 200;
    tracker!.markMilestone('firstVisibleText');
    clock = 230;
    endMainSampling();

    const snap = finishTurnTiming('compaction-absorb', 'ok', {
      expectedOwner: tracker,
    });
    expect(snap?.milestones).toEqual({
      ttftMs: 180,
      firstVisibleTextMs: 200,
    });
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 230,
        samplingMs: 80, // 150..230
        retryBackoffMs: 40, // 110..150
        compactionMs: 100, // 0..100
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 0,
        overheadMs: 10, // 100..110
        unknownMs: 0,
      },
    });
  });

  it('closes any still-open sampling or retryBackoff phase cleanly when finish is called on abort', () => {
    let clock = 50;
    const tracker = startTurnTiming('abort-open', { now: () => clock });
    expect(tracker).toBeDefined();

    const endSampling = tracker!.beginSampling();
    clock = 90;
    tracker!.onRetryWait({
      phase: 'start',
      waitId: 'aborted-wait',
      delayMs: 500,
    });
    clock = 140;
    const snap = finishTurnTiming('abort-open', 'cancelled', {
      expectedOwner: tracker,
    });
    // Late end callbacks after finish must be safe no-ops.
    clock = 200;
    tracker!.onRetryWait({ phase: 'end', waitId: 'aborted-wait' });
    endSampling();

    expect(snap?.status).toBe('cancelled');
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 90,
        samplingMs: 40,
        retryBackoffMs: 50,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 0,
        overheadMs: 0,
        unknownMs: 0,
      },
    });
  });

  it('closes sampling when wrapActiveSamplingStream is returned before its first next()', async () => {
    let clock = 100;
    const tracker = startTurnTiming('early-return-stream', {
      now: () => clock,
    });
    expect(tracker).toBeDefined();

    const wrapped = await wrapActiveSamplingStream(
      'early-return-stream',
      false,
      async () => {
        clock = 130;
        return (async function* () {
          yield 'never-read';
        })();
      },
    );

    // Caller aborts before ever invoking wrapped.next().
    clock = 140;
    await wrapped.return(undefined);

    // Subsequent 60ms idle gap must be attributed to overhead, not leaked sampling.
    clock = 200;
    const snap = finishTurnTiming('early-return-stream', 'ok', {
      expectedOwner: tracker,
    });
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 100,
        samplingMs: 40, // 100..140 only
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 0,
        overheadMs: 60, // 140..200 unpolluted
        unknownMs: 0,
      },
    });
  });

  it('closes sampling immediately when wrapActiveSamplingStream next() throws', async () => {
    let clock = 200;
    const tracker = startTurnTiming('next-error-stream', {
      now: () => clock,
    });
    expect(tracker).toBeDefined();

    const wrapped = await wrapActiveSamplingStream(
      'next-error-stream',
      false,
      async () =>
        (async function* () {
          clock = 240;
          throw new Error('stream failed mid-flight');
          yield 'unreachable';
        })(),
    );

    await expect(wrapped.next()).rejects.toThrow('stream failed mid-flight');

    // Subsequent 60ms recovery gap must be overhead, not leaked sampling.
    clock = 300;
    const snap = finishTurnTiming('next-error-stream', 'error', {
      expectedOwner: tracker,
    });
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 100,
        samplingMs: 40, // 200..240 only
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 0,
        overheadMs: 60, // 240..300 unpolluted
        unknownMs: 0,
      },
    });
  });
});
