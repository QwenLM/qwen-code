/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { ToolCallRequestInfo } from './turn.js';
import {
  clearTurnTimingsForTesting,
  finishTurnTiming,
  startTurnTiming,
} from './turn-timing-tracker.js';
import {
  beginAcpToolBatchTiming,
  SchedulerTurnTimingAdapter,
  wrapToolAutoReview,
  wrapToolUserWait,
} from './turn-timing-tool-hooks.js';

function makeRequest(
  callId: string,
  promptId: string,
  overrides: Partial<ToolCallRequestInfo> = {},
): ToolCallRequestInfo {
  return {
    callId,
    name: 'read_file',
    args: {},
    isClientInitiated: false,
    prompt_id: promptId,
    ...overrides,
  };
}

describe('SchedulerTurnTimingAdapter', () => {
  afterEach(() => {
    clearTurnTimingsForTesting();
  });

  it('attributes concurrent tools to the latest branch across multi-round sampling -> tools -> sampling', async () => {
    let clock = 1000;
    const promptId = 'sched-multi-round';
    const tracker = startTurnTiming(promptId, { now: () => clock });
    const adapter = new SchedulerTurnTimingAdapter(() => clock);

    // Round 1 sampling: 1000..1100 (100ms)
    const endSample1 = tracker!.beginSampling();
    clock = 1100;
    endSample1();

    // Tool batch starts at 1110 (10ms overhead gap)
    clock = 1110;
    const reqFast = makeRequest('call-fast', promptId);
    const reqSlow = makeRequest('call-slow', promptId);
    adapter.beginBatch([reqFast, reqSlow]);

    // Slow tool runs autoReview 1110..1150 (40ms) while fast tool runs 1110..1140 (30ms).
    adapter.onStatusTransition('call-fast', 'scheduled');
    const reviewPromise = adapter.wrapAutoReview('call-slow', async () => {
      clock = 1120;
      adapter.onSubBatchStart();
      adapter.onStatusTransition('call-fast', 'executing');
      adapter.onExecutionStart('call-fast');
      clock = 1140;
      adapter.onStatusTransition('call-fast', 'success');
      clock = 1150;
      return 'ask';
    });
    await reviewPromise;

    // Slow tool waits on user 1150..1270 (120ms), including an editor side trip
    // that re-emits awaiting_approval without breaking the wait interval.
    adapter.onStatusTransition('call-slow', 'awaiting_approval');
    clock = 1210;
    adapter.onStatusTransition('call-slow', 'awaiting_approval');
    clock = 1270;
    adapter.onStatusTransition('call-slow', 'scheduled');
    adapter.onStatusTransition('call-slow', 'executing');
    adapter.onExecutionStart('call-slow');
    clock = 1410;
    adapter.onStatusTransition('call-slow', 'success');
    adapter.onSubBatchEnd();
    adapter.completeBatch(['call-fast', 'call-slow']);

    // Round 2 sampling: 1420..1500 (10ms overhead + 80ms sampling)
    clock = 1420;
    const endSample2 = tracker!.beginSampling();
    clock = 1500;
    endSample2();

    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    expect(snap?.milestones).toEqual({ firstToolStartMs: 120 });
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 500,
        samplingMs: 180, // 100 + 80
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 40, // 1110..1150 on critical branch
        userWaitMs: 120, // 1150..1270 on critical branch
        toolsMs: 140, // 1270..1410 on critical branch (fast sibling 30ms not summed)
        overheadMs: 20, // 1100..1110 + 1410..1420
        unknownMs: 0,
      },
    });
  });

  it('chains partitioned sequential sub-batches without double-counting hidden approval waits', () => {
    let clock = 0;
    const promptId = 'sched-partition-barrier';
    const tracker = startTurnTiming(promptId, { now: () => clock });
    const adapter = new SchedulerTurnTimingAdapter(() => clock);

    const endSample = tracker!.beginSampling();
    clock = 100;
    endSample();

    adapter.beginBatch([
      makeRequest('read-a', promptId),
      makeRequest('read-b', promptId),
      makeRequest('write-c', promptId),
    ]);

    // write-c waits on approval 100..180 while sub-batch 0 (read-a, read-b) runs 100..240.
    adapter.onStatusTransition('read-a', 'scheduled');
    adapter.onStatusTransition('read-b', 'scheduled');
    adapter.onStatusTransition('write-c', 'awaiting_approval');

    adapter.onSubBatchStart();
    adapter.onStatusTransition('read-a', 'executing');
    adapter.onExecutionStart('read-a');
    adapter.onStatusTransition('read-b', 'executing');
    adapter.onExecutionStart('read-b');
    clock = 150;
    adapter.onStatusTransition('read-a', 'success');
    clock = 180;
    adapter.onStatusTransition('write-c', 'scheduled');
    clock = 240;
    adapter.onStatusTransition('read-b', 'success');
    adapter.onSubBatchEnd();

    // Sub-batch 1 starts write-c at t=245 after read barrier ended at t=240.
    clock = 245;
    adapter.onSubBatchStart();
    adapter.onStatusTransition('write-c', 'executing');
    adapter.onExecutionStart('write-c');
    clock = 310;
    adapter.onStatusTransition('write-c', 'success');
    adapter.onSubBatchEnd();
    adapter.completeBatch(['read-a', 'read-b', 'write-c']);

    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    // Read barrier ended at 240 > write approval end 180, so the critical path
    // runs through read-b (100..240) + wakeup (240..245) + write-c (245..310).
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 310,
        samplingMs: 100,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 210,
        overheadMs: 0,
        unknownMs: 0,
      },
    });
  });

  it('preserves prior sub-batch userWait across approval early-return re-entry and keeps later sibling userWait intact', () => {
    // Case 1: Unsafe A and C in one batch. Pass 1 early-returns while A is
    // awaiting approval (10..100). A runs 100..200 and finishes; Pass 2
    // re-enters for C (200..300). Live barrier snapshot must retain A's 90ms
    // userWait rather than reclassifying all 300ms as tools.
    let clock = 0;
    const reentryPrompt = 'sched-reentry-barrier';
    const reentryTracker = startTurnTiming(reentryPrompt, { now: () => clock });
    const adapter = new SchedulerTurnTimingAdapter(() => clock);

    clock = 10;
    adapter.beginBatch([
      makeRequest('unsafe-a', reentryPrompt),
      makeRequest('unsafe-c', reentryPrompt),
    ]);
    adapter.onStatusTransition('unsafe-c', 'scheduled');

    // Pass 1: A enters awaiting_approval and executeScheduledCalls early-returns.
    adapter.onSubBatchStart();
    adapter.onStatusTransition('unsafe-a', 'awaiting_approval');
    adapter.onSubBatchEnd();

    // Human approves A at t=100; A executes 100..200 and finishes.
    clock = 100;
    adapter.onStatusTransition('unsafe-a', 'scheduled');
    adapter.onSubBatchStart();
    adapter.onStatusTransition('unsafe-a', 'executing');
    adapter.onExecutionStart('unsafe-a');
    clock = 200;
    adapter.onStatusTransition('unsafe-a', 'success');
    adapter.onSubBatchEnd();

    // Pass 2 re-entry for remaining C (with a 5ms wakeup gap before execution):
    // C's barrier joins A's live completed branch (10..100 userWait + 100..200 tools).
    clock = 205;
    adapter.onSubBatchStart();
    adapter.onStatusTransition('unsafe-c', 'executing');
    adapter.onExecutionStart('unsafe-c');
    clock = 305;
    adapter.onStatusTransition('unsafe-c', 'success');
    adapter.onSubBatchEnd();
    adapter.completeBatch(['unsafe-a', 'unsafe-c']);

    const reentrySnap = finishTurnTiming(reentryPrompt, 'ok', {
      expectedOwner: reentryTracker,
    });
    expect(reentrySnap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 305,
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 90, // 10..100 from A
        toolsMs: 205, // 100..200 (A) + 200..205 (wakeup) + 205..305 (C)
        overheadMs: 10, // 0..10 pre-batch
        unknownMs: 0,
      },
    });

    // Case 2: Parallel readA finishes early (10..50) while sibling writeB waits
    // for human approval (10..200), then re-enters and runs (200..260).
    // Live barrier from readA (end=50) must NOT erase writeB's later userWait.
    clock = 10;
    const siblingPrompt = 'sched-reentry-sibling-wait';
    const siblingTracker = startTurnTiming(siblingPrompt, { now: () => clock });
    const siblingAdapter = new SchedulerTurnTimingAdapter(() => clock);
    siblingAdapter.beginBatch([
      makeRequest('read-fast', siblingPrompt),
      makeRequest('write-wait', siblingPrompt),
    ]);
    siblingAdapter.onStatusTransition('read-fast', 'scheduled');
    siblingAdapter.onStatusTransition('write-wait', 'awaiting_approval');

    siblingAdapter.onSubBatchStart();
    siblingAdapter.onStatusTransition('read-fast', 'executing');
    siblingAdapter.onExecutionStart('read-fast');
    clock = 50;
    siblingAdapter.onStatusTransition('read-fast', 'success');
    siblingAdapter.onSubBatchEnd();

    clock = 200;
    siblingAdapter.onStatusTransition('write-wait', 'scheduled');
    siblingAdapter.onSubBatchStart();
    siblingAdapter.onStatusTransition('write-wait', 'executing');
    siblingAdapter.onExecutionStart('write-wait');
    clock = 260;
    siblingAdapter.onStatusTransition('write-wait', 'success');
    siblingAdapter.onSubBatchEnd();
    siblingAdapter.completeBatch(['read-fast', 'write-wait']);

    const siblingSnap = finishTurnTiming(siblingPrompt, 'ok', {
      expectedOwner: siblingTracker,
    });
    expect(siblingSnap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 250,
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 190, // 10..200 preserved on write-wait
        toolsMs: 60, // 200..260
        overheadMs: 0,
        unknownMs: 0,
      },
    });

    // Case 3: onExecutionStart without a prior `scheduled` transition must fall
    // back to call.getSegmentStart() (0) instead of `at` (110), so the barrier
    // branch from A (0..40 userWait + 40..100 tools) is not overwritten by a
    // synthetic 0..110 tools segment on B.
    clock = 0;
    const noSchedPrompt = 'sched-fallback-segment-start';
    const noSchedTracker = startTurnTiming(noSchedPrompt, { now: () => clock });
    const noSchedAdapter = new SchedulerTurnTimingAdapter(() => clock);
    noSchedAdapter.beginBatch([
      makeRequest('prior-a', noSchedPrompt),
      makeRequest('direct-b', noSchedPrompt),
    ]);
    noSchedAdapter.onStatusTransition('prior-a', 'awaiting_approval');
    clock = 40;
    noSchedAdapter.onStatusTransition('prior-a', 'scheduled');
    noSchedAdapter.onSubBatchStart();
    noSchedAdapter.onStatusTransition('prior-a', 'executing');
    noSchedAdapter.onExecutionStart('prior-a');
    clock = 100;
    noSchedAdapter.onStatusTransition('prior-a', 'success');
    noSchedAdapter.onSubBatchEnd();

    // direct-b skips 'scheduled' and enters execution at t=110 (10ms after A).
    clock = 110;
    noSchedAdapter.onSubBatchStart();
    noSchedAdapter.onStatusTransition('direct-b', 'executing');
    noSchedAdapter.onExecutionStart('direct-b');
    clock = 190;
    noSchedAdapter.onStatusTransition('direct-b', 'success');
    noSchedAdapter.onSubBatchEnd();
    noSchedAdapter.completeBatch(['prior-a', 'direct-b']);

    const noSchedSnap = finishTurnTiming(noSchedPrompt, 'ok', {
      expectedOwner: noSchedTracker,
    });
    expect(noSchedSnap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 190,
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 40, // 0..40 preserved from prior-a barrier
        toolsMs: 150, // 40..100 (prior-a) + 100..110 (wakeup) + 110..190 (direct-b)
        overheadMs: 0,
        unknownMs: 0,
      },
    });
  });

  it('keeps approved or pre-scheduled siblings in userWait until every awaiting call resolves or cancels', () => {
    // 1. Two sequential awaiting calls approved at t=70 and t=140, executing
    // 140..175 and 175..210.
    let clock = 0;
    const multiPrompt = 'sched-multi-approval-deterministic';
    const multiTracker = startTurnTiming(multiPrompt, { now: () => clock });
    const multiAdapter = new SchedulerTurnTimingAdapter(() => clock);
    multiAdapter.beginBatch([
      makeRequest('ask-a', multiPrompt),
      makeRequest('ask-b', multiPrompt),
    ]);
    multiAdapter.onStatusTransition('ask-a', 'awaiting_approval');
    multiAdapter.onStatusTransition('ask-b', 'awaiting_approval');

    clock = 70;
    multiAdapter.onStatusTransition('ask-a', 'scheduled');
    clock = 140;
    multiAdapter.onStatusTransition('ask-b', 'scheduled');

    multiAdapter.onSubBatchStart();
    multiAdapter.onStatusTransition('ask-a', 'executing');
    multiAdapter.onExecutionStart('ask-a');
    clock = 175;
    multiAdapter.onStatusTransition('ask-a', 'success');
    multiAdapter.onSubBatchEnd();

    multiAdapter.onSubBatchStart();
    multiAdapter.onStatusTransition('ask-b', 'executing');
    multiAdapter.onExecutionStart('ask-b');
    clock = 210;
    multiAdapter.onStatusTransition('ask-b', 'success');
    multiAdapter.onSubBatchEnd();
    multiAdapter.completeBatch(['ask-a', 'ask-b']);

    const multiSnap = finishTurnTiming(multiPrompt, 'ok', {
      expectedOwner: multiTracker,
    });
    expect(multiSnap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 210,
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 140, // 0..70 (ask-a) + 70..140 (sibling wait on ask-b)
        toolsMs: 70, // 140..175 + 175..210
        overheadMs: 0,
        unknownMs: 0,
      },
    });

    // 2. Safe call scheduled at t=0 before unsafe sibling enters awaiting_approval
    // at t=5; unsafe is cancelled at t=105; safe executes 105..140.
    clock = 0;
    const mixedPrompt = 'sched-safe-before-await-cancel';
    const mixedTracker = startTurnTiming(mixedPrompt, { now: () => clock });
    const mixedAdapter = new SchedulerTurnTimingAdapter(() => clock);
    mixedAdapter.beginBatch([
      makeRequest('safe-1', mixedPrompt),
      makeRequest('ask-2', mixedPrompt),
    ]);
    mixedAdapter.onStatusTransition('safe-1', 'scheduled');
    clock = 5;
    mixedAdapter.onStatusTransition('ask-2', 'awaiting_approval');
    clock = 105;
    mixedAdapter.onStatusTransition('ask-2', 'cancelled');

    mixedAdapter.onSubBatchStart();
    mixedAdapter.onStatusTransition('safe-1', 'executing');
    mixedAdapter.onExecutionStart('safe-1');
    clock = 140;
    mixedAdapter.onStatusTransition('safe-1', 'success');
    mixedAdapter.onSubBatchEnd();
    mixedAdapter.completeBatch(['safe-1', 'ask-2']);

    const mixedSnap = finishTurnTiming(mixedPrompt, 'ok', {
      expectedOwner: mixedTracker,
    });
    expect(mixedSnap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 140,
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 100, // 5..105 waiting on ask-2
        toolsMs: 40, // 0..5 validation + 105..140 execution
        overheadMs: 0,
        unknownMs: 0,
      },
    });
  });

  it('closes early-terminal calls cleanly and ignores nested code_mode batches', () => {
    let clock = 50;
    const promptId = 'sched-early-terminal';
    const tracker = startTurnTiming(promptId, { now: () => clock });
    const adapter = new SchedulerTurnTimingAdapter(() => clock);

    adapter.beginBatch([
      makeRequest('bad-args', promptId),
      makeRequest('exec-call', promptId, { name: 'exec' }),
    ]);

    // Validation failure finishes bad-args without setStatusInternal.
    clock = 60;
    adapter.finishCall('bad-args');

    // Nested code_mode batch on a child scheduler must not disturb the parent batch.
    const nestedAdapter = new SchedulerTurnTimingAdapter(() => clock);
    nestedAdapter.beginBatch([
      makeRequest('exec-call:code:1', promptId, { source: 'code_mode' }),
    ]);

    adapter.onSubBatchStart();
    adapter.onStatusTransition('exec-call', 'scheduled');
    adapter.onStatusTransition('exec-call', 'executing');
    adapter.onExecutionStart('exec-call');
    clock = 150;
    adapter.onStatusTransition('exec-call', 'success');
    adapter.onSubBatchEnd();
    adapter.completeBatch(['bad-args', 'exec-call']);

    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 100,
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 100,
        overheadMs: 0,
        unknownMs: 0,
      },
    });
  });

  it('reports explicit incomplete reasons for streaming pre-dispatch, Code Mode concurrency, and unfinished batches', () => {
    // 1. Streaming pre-dispatch claim
    let clock = 0;
    const streamTracker = startTurnTiming('stream-claim', { now: () => clock });
    const streamAdapter = new SchedulerTurnTimingAdapter(() => clock);
    streamAdapter.beginBatch([makeRequest('c1', 'stream-claim')]);
    streamAdapter.onStatusTransition('c1', 'executing');
    streamAdapter.onExecutionStart('c1');
    streamAdapter.markPreDispatchedClaimed('c1');
    clock = 40;
    streamAdapter.onStatusTransition('c1', 'success');
    streamAdapter.completeBatch(['c1']);
    const streamSnap = finishTurnTiming('stream-claim', 'ok', {
      expectedOwner: streamTracker,
    });
    expect(streamSnap?.report).toEqual({
      status: 'incomplete',
      durationMs: 40,
      reasons: ['streaming_dispatch_unattributed'],
    });

    // 2. Code Mode nested concurrency
    const codeTracker = startTurnTiming('code-mode-conc', { now: () => clock });
    const codeAdapter = new SchedulerTurnTimingAdapter(() => clock);
    codeAdapter.beginBatch([
      makeRequest('exec-1', 'code-mode-conc', { name: 'exec' }),
    ]);
    codeAdapter.markCodeModeNestedConcurrency('exec-1');
    clock = 90;
    codeAdapter.onStatusTransition('exec-1', 'success');
    codeAdapter.completeBatch(['exec-1']);
    const codeSnap = finishTurnTiming('code-mode-conc', 'ok', {
      expectedOwner: codeTracker,
    });
    expect(codeSnap?.report).toEqual({
      status: 'incomplete',
      durationMs: 50,
      reasons: ['code_mode_nested_concurrency'],
    });

    // 3. Turn finished while a tool batch is still open
    const leakTracker = startTurnTiming('open-batch', { now: () => clock });
    const leakAdapter = new SchedulerTurnTimingAdapter(() => clock);
    leakAdapter.beginBatch([makeRequest('stuck', 'open-batch')]);
    clock = 150;
    const leakSnap = finishTurnTiming('open-batch', 'cancelled', {
      expectedOwner: leakTracker,
    });
    expect(leakSnap?.report).toEqual({
      status: 'incomplete',
      durationMs: 60,
      reasons: ['unattributed_tool_batch'],
    });
  });
});

describe('AcpToolBatchTimingHelper', () => {
  afterEach(() => {
    clearTurnTimingsForTesting();
  });

  it('attributes ACP parallel and sequential sub-batches with autoReview and userWait', async () => {
    let clock = 500;
    const promptId = 'acp-batch-1';
    const tracker = startTurnTiming(promptId, {
      ownerKind: 'host',
      now: () => clock,
    });

    const endSample = tracker!.beginSampling();
    clock = 600;
    endSample();

    const helper = beginAcpToolBatchTiming(promptId, clock);
    expect(helper).toBeDefined();

    // Concurrent sub-batch: callA (30ms) and callB (autoReview 20ms + tools 80ms = 100ms).
    const subPrefix1 = helper!.beginSubBatch();
    const callA = helper!.startCall(subPrefix1, clock);
    const callB = helper!.startCall(subPrefix1, clock);

    await wrapToolAutoReview(callB, async () => {
      clock = 610;
      callA.markExecutionStart(clock);
      clock = 620;
    });
    clock = 630;
    callA.finish(clock);
    callB.markExecutionStart(clock);
    clock = 700;
    callB.finish(clock);

    // Sequential sub-batch: callC waits on user 700..790 (90ms), executes 790..830 (40ms).
    const callC = helper!.startCall(helper!.beginSubBatch(), clock);
    await wrapToolUserWait(callC, async () => {
      clock = 790;
    });
    callC.markExecutionStart(clock);
    clock = 830;
    callC.finish(clock);
    helper!.commit(clock);

    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    expect(snap?.milestones).toEqual({ firstToolStartMs: 110 });
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 330,
        samplingMs: 100, // 500..600
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 20, // 600..620 on callB
        userWaitMs: 90, // 700..790 on callC
        toolsMs: 120, // 620..700 (callB) + 790..830 (callC)
        overheadMs: 0,
        unknownMs: 0,
      },
    });
  });

  it('marks unattributed_tool_batch when committed with an unfinished ACP call', () => {
    let clock = 100;
    const promptId = 'acp-incomplete';
    const tracker = startTurnTiming(promptId, {
      ownerKind: 'host',
      now: () => clock,
    });
    const helper = beginAcpToolBatchTiming(promptId, clock);
    helper!.startCall(helper!.beginSubBatch(), clock); // never finished
    clock = 180;
    helper!.commit(clock);

    const snap = finishTurnTiming(promptId, 'error', {
      expectedOwner: tracker,
    });
    expect(snap?.report).toEqual({
      status: 'incomplete',
      durationMs: 80,
      reasons: ['unattributed_tool_batch'],
    });
  });

  it('attributes empty tool batches and post-completion commit tails to overhead rather than tools', () => {
    // 1. Direct tracker empty batch (zero started calls)
    let clock = 1000;
    const emptyTracker = startTurnTiming('empty-direct', { now: () => clock });
    const emptyBatch = emptyTracker!.beginToolBatch(1000);
    clock = 1150;
    emptyBatch!.commit(1150);
    clock = 1200;
    const emptySnap = finishTurnTiming('empty-direct', 'ok', {
      expectedOwner: emptyTracker,
    });
    expect(emptySnap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 200,
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 0,
        overheadMs: 200,
        unknownMs: 0,
      },
    });

    // 2. ACP helper empty batch (all calls skipped/duplicate)
    clock = 5000;
    const acpTracker = startTurnTiming('empty-acp', {
      ownerKind: 'host',
      now: () => clock,
    });
    const acpHelper = beginAcpToolBatchTiming('empty-acp', 5000);
    clock = 5100;
    acpHelper!.commit(5100);
    clock = 5200;
    const acpSnap = finishTurnTiming('empty-acp', 'ok', {
      expectedOwner: acpTracker,
    });
    expect(acpSnap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 200,
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 0,
        overheadMs: 200,
        unknownMs: 0,
      },
    });

    // 3. Post-completion framework tail (PostToolBatch hooks / budgeting) after last tool finishes
    clock = 2000;
    const tailTracker = startTurnTiming('post-tail', { now: () => clock });
    const tailBatch = tailTracker!.beginToolBatch(2000);
    const call = tailBatch!.batch.startCall({ startedAt: 2000 });
    clock = 2150;
    call.finish(2150);
    // 50ms post-completion framework work before commit at 2200
    clock = 2200;
    tailBatch!.commit(2200);
    clock = 2250;
    const tailSnap = finishTurnTiming('post-tail', 'ok', {
      expectedOwner: tailTracker,
    });
    expect(tailSnap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 250,
        samplingMs: 0,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 150,
        overheadMs: 100, // 50ms post-completion tail + 50ms post-commit
        unknownMs: 0,
      },
    });
  });
});
