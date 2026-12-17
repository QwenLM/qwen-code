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
  withTurnTiming,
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

  it('settles withTurnTiming across normal, cancelled, and thrown outcomes', async () => {
    let clock = 500;
    let capturedOk: ReturnType<typeof getActiveTurnTiming>;
    const okResult = await withTurnTiming(
      'host-ok',
      async (tracker) => {
        capturedOk = tracker;
        clock = 560;
        return { stopReason: 'end_turn' as const };
      },
      {
        now: () => clock,
        getOutcome: (r) =>
          r.stopReason === 'end_turn' ? 'ok' : ('cancelled' as const),
      },
    );
    expect(okResult.stopReason).toBe('end_turn');
    expect(getActiveTurnTiming('host-ok')).toBeUndefined();
    expect(capturedOk?.getFinalizedSnapshot()?.status).toBe('ok');

    let capturedCancelled: ReturnType<typeof getActiveTurnTiming>;
    await withTurnTiming(
      'host-cancel',
      async (tracker) => {
        capturedCancelled = tracker;
        clock = 600;
        return { stopReason: 'cancelled' as const };
      },
      {
        now: () => clock,
        getOutcome: (r) =>
          r.stopReason === 'cancelled' ? 'cancelled' : ('ok' as const),
      },
    );
    expect(getActiveTurnTiming('host-cancel')).toBeUndefined();
    expect(capturedCancelled?.getFinalizedSnapshot()?.status).toBe('cancelled');

    let capturedError: ReturnType<typeof getActiveTurnTiming>;
    await expect(
      withTurnTiming(
        'host-err',
        async (tracker) => {
          capturedError = tracker;
          clock = 650;
          throw new Error('boom');
        },
        { now: () => clock },
      ),
    ).rejects.toThrow('boom');
    expect(getActiveTurnTiming('host-err')).toBeUndefined();
    expect(capturedError?.getFinalizedSnapshot()?.status).toBe('error');
  });

  it('skips internal prompts and subagent contexts by default', () => {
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

  it('settles settleTurnTimingPromise on resolve and reject without re-entering host scope', async () => {
    let clock = 100;
    const okTracker = startTurnTiming('promise-ok', {
      ownerKind: 'host',
      now: () => clock,
    });
    clock = 140;
    const val = await settleTurnTimingPromise(
      'promise-ok',
      okTracker,
      Promise.resolve('done'),
    );
    expect(val).toBe('done');
    expect(getActiveTurnTiming('promise-ok')).toBeUndefined();
    expect(okTracker?.getFinalizedSnapshot()?.status).toBe('ok');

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
});
