/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  computeCriticalPathDurations,
  joinCriticalPath,
  latestPath,
  MAX_CRITICAL_PATH_DEPTH,
  recordWork,
  ToolBatchTiming,
  type CriticalPath,
} from './turn-critical-path.js';

describe('turn-critical-path primitives', () => {
  it('attributes sequential work across all categories and counts gaps as overhead', () => {
    let path: CriticalPath = null;
    // 0..10: uncovered leading gap -> overhead (10)
    path = recordWork(path, 10, 40, 'compaction'); // 30
    path = recordWork(path, 45, 95, 'sampling'); // gap 40..45 -> overhead (5), sampling (50)
    path = recordWork(path, 95, 135, 'retryBackoff'); // 40
    path = recordWork(path, 135, 185, 'sampling'); // 50
    path = recordWork(path, 185, 205, 'autoReview'); // 20
    path = recordWork(path, 205, 265, 'userWait'); // 60
    path = recordWork(path, 265, 315, 'tools'); // 50
    path = recordWork(path, 315, 325, 'unknown'); // 10
    // 325..340: uncovered trailing gap -> overhead (15)

    const durations = computeCriticalPathDurations(path, 0, 340);
    expect(durations).toEqual({
      durationMs: 340,
      samplingMs: 100,
      retryBackoffMs: 40,
      compactionMs: 30,
      autoReviewMs: 20,
      userWaitMs: 60,
      toolsMs: 50,
      overheadMs: 30,
      unknownMs: 10,
    });
  });

  it('clamps overlapping starts and ignores empty, reversed, or non-finite intervals', () => {
    let path: CriticalPath = null;
    path = recordWork(path, 10, 50, 'sampling');
    // Starts before previous end: clamped to 50..80.
    path = recordWork(path, 30, 80, 'tools');
    // Fully subsumed, empty, reversed, and non-finite intervals are no-ops.
    const unchanged = path;
    expect(recordWork(path, 20, 70, 'userWait')).toBe(unchanged);
    expect(recordWork(path, 80, 80, 'userWait')).toBe(unchanged);
    expect(recordWork(path, 90, 80, 'userWait')).toBe(unchanged);
    expect(recordWork(path, Number.NaN, 100, 'userWait')).toBe(unchanged);
    expect(recordWork(path, 80, Number.POSITIVE_INFINITY, 'userWait')).toBe(
      unchanged,
    );

    expect(computeCriticalPathDurations(path, 10, 80)).toEqual({
      durationMs: 70,
      samplingMs: 40,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 30,
      overheadMs: 0,
      unknownMs: 0,
    });
  });

  it('clips durations cleanly to sub-windows and returns zeros for invalid windows', () => {
    let path: CriticalPath = null;
    path = recordWork(path, 0, 50, 'sampling');
    path = recordWork(path, 60, 120, 'tools');
    path = recordWork(path, 120, 200, 'sampling');

    expect(computeCriticalPathDurations(path, 25, 150)).toEqual({
      durationMs: 125,
      samplingMs: 55, // 25..50 + 120..150
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 60, // 60..120
      overheadMs: 10, // 50..60
      unknownMs: 0,
    });

    expect(computeCriticalPathDurations(path, 100, 100).durationMs).toBe(0);
    expect(computeCriticalPathDurations(path, 120, 100).durationMs).toBe(0);
    expect(computeCriticalPathDurations(path, Number.NaN, 100).durationMs).toBe(
      0,
    );
  });

  it('shares prefix nodes across forks without copying or mutating them', () => {
    const shared = recordWork(null, 0, 100, 'sampling');
    const branchA = recordWork(shared, 100, 130, 'tools');
    const branchB = recordWork(shared, 100, 400, 'tools');

    expect(branchA?.prev).toBe(shared);
    expect(branchB?.prev).toBe(shared);
    expect(latestPath(branchA, branchB)).toBe(branchB);
    expect(latestPath(branchB, branchA)).toBe(branchB);

    // Ties preserve the left argument.
    const tieA = recordWork(shared, 100, 200, 'tools');
    const tieB = recordWork(shared, 100, 200, 'userWait');
    expect(latestPath(tieA, tieB)).toBe(tieA);
    expect(latestPath(null, tieB)).toBe(tieB);
    expect(latestPath(tieA, null)).toBe(tieA);
  });

  it('handles streaming tool dispatch: hides early-finishing tools and attributes trailing tools', () => {
    // Model stream runs 0..100, dispatches read-only tool at t=40.
    const emitPrefix = recordWork(null, 0, 40, 'sampling');
    const streamEndPath = recordWork(emitPrefix, 40, 100, 'sampling');

    // Case 1: pre-dispatched tool finishes at t=80 (before stream ends at 100).
    const hiddenTool = recordWork(emitPrefix, 40, 80, 'tools');
    const hiddenJoined = joinCriticalPath(streamEndPath, 100, 105, hiddenTool);
    expect(computeCriticalPathDurations(hiddenJoined, 0, 105)).toEqual({
      durationMs: 105,
      samplingMs: 100,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 5,
      overheadMs: 0,
      unknownMs: 0,
    });

    // Case 2: pre-dispatched tool tails out to t=160 (past stream end at 100).
    const trailingTool = recordWork(emitPrefix, 40, 160, 'tools');
    const trailingJoined = joinCriticalPath(
      streamEndPath,
      100,
      165,
      trailingTool,
    );
    expect(computeCriticalPathDurations(trailingJoined, 0, 165)).toEqual({
      durationMs: 165,
      samplingMs: 40,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 125,
      overheadMs: 0,
      unknownMs: 0,
    });
  });

  it('records unknown instead of tools when a joined dependency is missing', () => {
    const sampling = recordWork(null, 0, 100, 'sampling');
    const missingDep = joinCriticalPath(sampling, 100, 250, undefined);
    expect(computeCriticalPathDurations(missingDep, 0, 250)).toEqual({
      durationMs: 250,
      samplingMs: 100,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 0,
      overheadMs: 0,
      unknownMs: 150,
    });
  });

  it('folds chains exceeding maxDepth into a single unknown node and handles deep chains iteratively', () => {
    let small: CriticalPath = null;
    small = recordWork(small, 10, 20, 'sampling', 2);
    small = recordWork(small, 20, 30, 'tools', 2);
    expect(small?.depth).toBe(2);

    // Exceeding maxDepth=2 collapses [origin=10, end=40] into one unknown node.
    small = recordWork(small, 30, 40, 'sampling', 2);
    expect(small).toEqual({
      prev: null,
      kind: 'unknown',
      start: 10,
      end: 40,
      origin: 10,
      depth: 1,
    });

    // Subsequent segments continue cleanly after the collapsed node.
    small = recordWork(small, 40, 60, 'tools', 2);
    expect(small?.depth).toBe(2);
    expect(computeCriticalPathDurations(small, 10, 60)).toEqual({
      durationMs: 50,
      samplingMs: 0,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 20,
      overheadMs: 0,
      unknownMs: 30,
    });

    // Build a chain at MAX_CRITICAL_PATH_DEPTH and verify iterative walk succeeds.
    let deep: CriticalPath = null;
    for (let i = 0; i < MAX_CRITICAL_PATH_DEPTH; i += 1) {
      deep = recordWork(
        deep,
        i,
        i + 1,
        i % 2 === 0 ? 'sampling' : 'tools',
        MAX_CRITICAL_PATH_DEPTH,
      );
    }
    expect(deep?.depth).toBe(MAX_CRITICAL_PATH_DEPTH);
    const deepDurations = computeCriticalPathDurations(
      deep,
      0,
      MAX_CRITICAL_PATH_DEPTH,
    );
    expect(deepDurations.samplingMs + deepDurations.toolsMs).toBe(
      MAX_CRITICAL_PATH_DEPTH,
    );
  });

  it('bounds fractional millisecond truncation strictly within [durationMs - 7, durationMs]', () => {
    let path: CriticalPath = null;
    path = recordWork(path, 0, 1.9, 'sampling');
    path = recordWork(path, 1.9, 3.8, 'retryBackoff');
    path = recordWork(path, 3.8, 5.7, 'compaction');
    path = recordWork(path, 5.7, 7.6, 'autoReview');
    path = recordWork(path, 7.6, 9.5, 'userWait');
    path = recordWork(path, 9.5, 11.4, 'tools');
    path = recordWork(path, 11.4, 13.3, 'unknown');
    // 13.3..15.2 -> overhead (1.9)

    const d = computeCriticalPathDurations(path, 0, 15.2);
    const leafSum =
      d.samplingMs +
      d.retryBackoffMs +
      d.compactionMs +
      d.autoReviewMs +
      d.userWaitMs +
      d.toolsMs +
      d.overheadMs +
      d.unknownMs;
    expect(d.durationMs).toBe(15);
    expect(leafSum).toBeLessThanOrEqual(d.durationMs);
    expect(d.durationMs - leafSum).toBeLessThanOrEqual(7);
  });
});

describe('ToolBatchTiming and ToolCallTiming', () => {
  it('selects only the latest-finishing branch across concurrent calls without summing siblings', () => {
    const prefix = recordWork(null, 0, 100, 'sampling');
    const batch = new ToolBatchTiming({ prefix, startedAt: 100 });

    const fast = batch.startCall({ startedAt: 100 });
    const slow = batch.startCall({ startedAt: 100 });

    const endFastWait = fast.beginUserWait(100);
    endFastWait(120);
    fast.finish(130); // total 30ms

    const endSlowReview = slow.beginAutoReview(100);
    endSlowReview(140); // 40ms autoReview
    const endSlowWait = slow.beginUserWait(140);
    endSlowWait(260); // 120ms userWait
    slow.finish(400); // 140ms tools

    const result = batch.complete();
    expect(result.complete).toBe(true);
    if (!result.complete) return;

    const turnPath = joinCriticalPath(prefix, 100, 410, result.path);
    expect(computeCriticalPathDurations(turnPath, 0, 410)).toEqual({
      durationMs: 410,
      samplingMs: 100,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 40,
      userWaitMs: 120,
      toolsMs: 150, // 140 + 10 tail
      overheadMs: 0,
      unknownMs: 0,
    });
  });

  it('enforces userWait > autoReview > tools precedence for nested overlaps', () => {
    const prefix = recordWork(null, 0, 50, 'sampling');
    const batch = new ToolBatchTiming({ prefix, startedAt: 50 });
    const call = batch.startCall({ startedAt: 50 });

    // Auto-review starts at 60, userWait overlaps 80..130, auto-review ends at 150.
    const endReview = call.beginAutoReview(60);
    const endWait = call.beginUserWait(80);
    endWait(130);
    endReview(150);
    // Repeated close calls are idempotent no-ops.
    endWait(160);
    endReview(170);
    call.finish(200);

    const result = batch.complete();
    expect(result.complete).toBe(true);
    if (!result.complete) return;

    expect(computeCriticalPathDurations(result.path, 0, 200)).toEqual({
      durationMs: 200,
      samplingMs: 50,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 40, // 60..80 + 130..150
      userWaitMs: 50, // 80..130
      toolsMs: 60, // 50..60 + 150..200
      overheadMs: 0,
      unknownMs: 0,
    });
  });

  it('chains partitioned sequential sub-batches via barrier snapshot and joinDependency', () => {
    const prefix = recordWork(null, 0, 100, 'sampling');
    const batch = new ToolBatchTiming({ prefix, startedAt: 100 });

    // Sub-batch 1 (parallel reads): 100..150 and 100..240.
    const readA = batch.startCall({ startedAt: 100 });
    const readB = batch.startCall({ startedAt: 100 });
    readA.finish(150);
    readB.finish(240);
    const barrierAfterReads = batch.snapshotLatestPath();

    // Sub-batch 2 (write call) started approval early at t=100 (userWait 100..200),
    // then waited on the read barrier (200..250, barrier ended at 240, scheduler woke at 250),
    // then executed 250..310.
    const writeCall = batch.startCall({ startedAt: 100 });
    const endWait = writeCall.beginUserWait(100);
    endWait(200);
    writeCall.joinDependency(200, 250, barrierAfterReads);
    writeCall.finish(310);

    const result = batch.complete();
    expect(result.complete).toBe(true);
    if (!result.complete) return;

    // Because read barrier ended at 240 > write approval end 200, the critical
    // path flows through readB (100..240 tools), then barrier tail (240..250 tools),
    // then write execution (250..310 tools) — never double-counting write's hidden userWait.
    expect(computeCriticalPathDurations(result.path, 0, 310)).toEqual({
      durationMs: 310,
      samplingMs: 100,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 210,
      overheadMs: 0,
      unknownMs: 0,
    });
  });

  it('preserves call approval wait when prerequisite barrier finished earlier', () => {
    const prefix = recordWork(null, 0, 100, 'sampling');
    const batch = new ToolBatchTiming({ prefix, startedAt: 100 });

    const readCall = batch.startCall({ startedAt: 100 });
    readCall.finish(160);
    const earlyBarrier = batch.snapshotLatestPath();

    const writeCall = batch.startCall({ startedAt: 100 });
    const endWait = writeCall.beginUserWait(100);
    endWait(220);
    writeCall.joinDependency(220, 220, earlyBarrier);
    writeCall.finish(270);

    const result = batch.complete();
    expect(result.complete).toBe(true);
    if (!result.complete) return;

    expect(computeCriticalPathDurations(result.path, 0, 270)).toEqual({
      durationMs: 270,
      samplingMs: 100,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 120,
      toolsMs: 50,
      overheadMs: 0,
      unknownMs: 0,
    });
  });

  it('attributes concurrency-slot queueing gap between prefix.end and startedAt as tools by default', () => {
    const prefix = recordWork(null, 0, 100, 'sampling');
    const batch = new ToolBatchTiming({ prefix, startedAt: 100 });

    // Queued tool starts at t=200 after an earlier slot freed up.
    const queued = batch.startCall({ startedAt: 200 });
    queued.finish(350);

    const result = batch.complete();
    expect(result.complete).toBe(true);
    if (!result.complete) return;

    expect(computeCriticalPathDurations(result.path, 0, 350)).toEqual({
      durationMs: 350,
      samplingMs: 100,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 250,
      overheadMs: 0,
      unknownMs: 0,
    });
  });

  it('latches onFirstToolExecutionStart once and ignores subsequent or post-finish calls', () => {
    const onFirstToolExecutionStart = vi.fn();
    const batch = new ToolBatchTiming({
      prefix: null,
      startedAt: 10,
      onFirstToolExecutionStart,
    });

    const a = batch.startCall({ startedAt: 10 });
    const b = batch.startCall({ startedAt: 10 });
    a.markExecutionStart(42);
    b.markExecutionStart(55);
    a.finish(60);
    b.finish(70);
    a.markExecutionStart(80);

    expect(onFirstToolExecutionStart).toHaveBeenCalledTimes(1);
    expect(onFirstToolExecutionStart).toHaveBeenCalledWith(42);
  });

  it('returns the prefix for an empty batch and reports incomplete for unfinished or invalidated calls', () => {
    const prefix = recordWork(null, 0, 80, 'sampling');
    const emptyBatch = new ToolBatchTiming({ prefix, startedAt: 80 });
    expect(emptyBatch.complete()).toEqual({
      complete: true,
      path: prefix,
      endedAt: 80,
    });

    const abortedBatch = new ToolBatchTiming({ prefix, startedAt: 80 });
    const done = abortedBatch.startCall({ startedAt: 80 });
    abortedBatch.startCall({ startedAt: 80 }); // never finished
    done.finish(120);
    expect(abortedBatch.complete()).toEqual({
      complete: false,
      reasons: ['unattributed_tool_batch'],
    });

    const codeModeBatch = new ToolBatchTiming({ prefix, startedAt: 80 });
    const execCall = codeModeBatch.startCall({ startedAt: 80 });
    execCall.markIncomplete('code_mode_nested_concurrency');
    execCall.finish(150);
    expect(codeModeBatch.complete()).toEqual({
      complete: false,
      reasons: ['code_mode_nested_concurrency'],
    });
  });

  it('closes unclosed review/wait brackets safely on finish and makes finish idempotent', () => {
    const prefix = recordWork(null, 0, 50, 'sampling');
    const batch = new ToolBatchTiming({ prefix, startedAt: 50 });
    const call = batch.startCall({ startedAt: 50 });

    const endWait = call.beginUserWait(60);
    const firstPath = call.finish(160);
    // Late closer and repeated finish do not corrupt the frozen path or pending count.
    endWait(200);
    expect(call.finish(250)).toBe(firstPath);

    const result = batch.complete();
    expect(result.complete).toBe(true);
    if (!result.complete) return;

    expect(computeCriticalPathDurations(result.path, 0, 160)).toEqual({
      durationMs: 160,
      samplingMs: 50,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 100,
      toolsMs: 10,
      overheadMs: 0,
      unknownMs: 0,
    });
  });

  it('reads timestamps from an injected monotonic clock when arguments are omitted', () => {
    let clock = 100;
    const prefix = recordWork(null, 0, 100, 'sampling');
    const onFirstToolExecutionStart = vi.fn();
    // 100..110 is pre-batch overhead before the batch opens at clock=110.
    clock = 110;
    const batch = new ToolBatchTiming({
      prefix,
      now: () => clock,
      onFirstToolExecutionStart,
    });

    const call = batch.startCall();
    const endReview = call.beginAutoReview();
    clock = 150;
    endReview();
    call.markExecutionStart();
    clock = 210;
    call.finish();

    const result = batch.complete();
    expect(result.complete).toBe(true);
    if (!result.complete) return;

    expect(onFirstToolExecutionStart).toHaveBeenCalledWith(150);
    expect(computeCriticalPathDurations(result.path, 0, 210)).toEqual({
      durationMs: 210,
      samplingMs: 100,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 40,
      userWaitMs: 0,
      toolsMs: 60,
      overheadMs: 10,
      unknownMs: 0,
    });
  });

  it('keeps pre-batch gaps as overhead while attributing intra-batch queueing gaps to tools', () => {
    const prefix = recordWork(null, 0, 100, 'sampling');
    // 100..115 is pre-batch framework overhead; batch starts at 115.
    const batch = new ToolBatchTiming({ prefix, startedAt: 115 });

    // Queued call waits in batch concurrency slot from 115..140, runs 140..200.
    const queued = batch.startCall({ startedAt: 140 });
    queued.finish(200);

    const result = batch.complete();
    expect(result.complete).toBe(true);
    if (!result.complete) return;

    expect(computeCriticalPathDurations(result.path, 0, 200)).toEqual({
      durationMs: 200,
      samplingMs: 100,
      retryBackoffMs: 0,
      compactionMs: 0,
      autoReviewMs: 0,
      userWaitMs: 0,
      toolsMs: 85, // 115..140 (queue) + 140..200 (run)
      overheadMs: 15, // 100..115 (pre-batch gap)
      unknownMs: 0,
    });
  });
});
