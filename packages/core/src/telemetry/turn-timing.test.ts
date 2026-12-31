/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Meter } from '@opentelemetry/api';
import * as metricsModule from './metrics.js';
import {
  initializeTurnTimingMetrics,
  parseTurnTimingMeta,
  recordTurnTimingMetrics,
  resetTurnTimingMetricsForTesting,
  serializeTurnTimingSnapshot,
  TURN_CRITICAL_PATH_CAPTURE,
  TURN_CRITICAL_PATH_COMPONENT,
  TURN_CRITICAL_PATH_DURATION,
  TURN_MILESTONE_LATENCY,
} from './turn-timing.js';
import {
  clearTurnTimingsForTesting,
  finishTurnTiming,
  startTurnTiming,
  type TurnTimingSnapshot,
} from '../core/turn-timing-tracker.js';

describe('turn-timing telemetry and wire meta contract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetTurnTimingMetricsForTesting();
    clearTurnTimingsForTesting();
  });

  it('serializes and round-trips complete and incomplete snapshots cleanly', () => {
    const completeSnapshot: TurnTimingSnapshot = {
      promptId: 'p-1',
      status: 'ok',
      startedAtEpochMs: 1_700_000_000_000,
      report: {
        status: 'complete',
        durations: {
          durationMs: 420,
          samplingMs: 150,
          retryBackoffMs: 40,
          compactionMs: 30,
          autoReviewMs: 20,
          userWaitMs: 60,
          toolsMs: 100,
          overheadMs: 15,
          unknownMs: 5,
        },
      },
      milestones: {
        ttftMs: 80,
        firstVisibleTextMs: 110,
        firstToolStartMs: 200,
      },
    };
    const serialized = serializeTurnTimingSnapshot(completeSnapshot);
    expect(serialized).toEqual({
      status: 'complete',
      outcome: 'ok',
      durationMs: 420,
      durations: {
        samplingMs: 150,
        retryBackoffMs: 40,
        compactionMs: 30,
        autoReviewMs: 20,
        userWaitMs: 60,
        toolsMs: 100,
        overheadMs: 15,
        unknownMs: 5,
      },
      milestones: {
        ttftMs: 80,
        firstVisibleTextMs: 110,
        firstToolStartMs: 200,
      },
    });
    expect(parseTurnTimingMeta(serialized)).toEqual(serialized);

    const incompleteSnapshot: TurnTimingSnapshot = {
      promptId: 'p-2',
      status: 'cancelled',
      startedAtEpochMs: 1_700_000_000_000,
      report: {
        status: 'incomplete',
        durationMs: 90,
        reasons: ['unattributed_tool_batch', 'forced_teardown'],
      },
      milestones: {},
    };
    const serializedInc = serializeTurnTimingSnapshot(incompleteSnapshot);
    expect(serializedInc).toEqual({
      status: 'incomplete',
      outcome: 'cancelled',
      durationMs: 90,
      incompleteReasons: ['unattributed_tool_batch', 'forced_teardown'],
    });
    expect(parseTurnTimingMeta(serializedInc)).toEqual(serializedInc);

    const disabledSnapshot: TurnTimingSnapshot = {
      promptId: 'p-3',
      status: 'ok',
      startedAtEpochMs: 0,
      report: { status: 'disabled' },
      milestones: {},
    };
    expect(serializeTurnTimingSnapshot(disabledSnapshot)).toBeUndefined();
  });

  it('rejects malformed, out-of-bounds, unknown-reason, or missing-field wire payloads', () => {
    const validComplete = {
      status: 'complete',
      outcome: 'ok',
      durationMs: 100,
      durations: {
        samplingMs: 50,
        retryBackoffMs: 0,
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 40,
        overheadMs: 10,
        unknownMs: 0,
      },
    };
    expect(parseTurnTimingMeta(validComplete)).toEqual(validComplete);

    expect(parseTurnTimingMeta(null)).toBeUndefined();
    expect(parseTurnTimingMeta([])).toBeUndefined();
    expect(
      parseTurnTimingMeta({ ...validComplete, status: 'bogus' }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({ ...validComplete, outcome: 'bogus' }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({ ...validComplete, durationMs: -1 }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({ ...validComplete, durationMs: Number.NaN }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({
        ...validComplete,
        durationMs: 8 * 24 * 60 * 60 * 1000,
      }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({
        ...validComplete,
        durations: { ...validComplete.durations, toolsMs: -5 },
      }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({ ...validComplete, durations: undefined }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({ ...validComplete, milestones: { ttftMs: -1 } }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({ ...validComplete, milestones: { ttftMs: 101 } }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({
        ...validComplete,
        milestones: { firstVisibleTextMs: 101 },
      }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({
        ...validComplete,
        milestones: { firstToolStartMs: 101 },
      }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({
        ...validComplete,
        durations: { ...validComplete.durations, samplingMs: 90, toolsMs: 50 },
      }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({
        status: 'incomplete',
        outcome: 'error',
        durationMs: 50,
        incompleteReasons: [],
      }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({
        status: 'incomplete',
        outcome: 'error',
        durationMs: 50,
        incompleteReasons: ['unknown_evil_reason'],
      }),
    ).toBeUndefined();
    expect(
      parseTurnTimingMeta({
        status: 'incomplete',
        outcome: 'error',
        durationMs: 50,
        incompleteReasons: new Array(9).fill('forced_teardown'),
      }),
    ).toBeUndefined();
  });

  it('emits OTel capture, duration, 8 component histograms, and milestones on finishTurnTiming', () => {
    const captureAdd = vi.fn();
    const durationRecord = vi.fn();
    const componentRecord = vi.fn();
    const milestoneRecord = vi.fn();

    const fakeMeter = {
      createCounter: vi.fn((name: string) => {
        if (name === TURN_CRITICAL_PATH_CAPTURE) return { add: captureAdd };
        throw new Error(`unexpected counter ${name}`);
      }),
      createHistogram: vi.fn((name: string) => {
        if (name === TURN_CRITICAL_PATH_DURATION) {
          return { record: durationRecord };
        }
        if (name === TURN_CRITICAL_PATH_COMPONENT) {
          return { record: componentRecord };
        }
        if (name === TURN_MILESTONE_LATENCY) {
          return { record: milestoneRecord };
        }
        throw new Error(`unexpected histogram ${name}`);
      }),
    } as unknown as Meter;

    vi.spyOn(metricsModule, 'getMeter').mockReturnValue(fakeMeter);
    initializeTurnTimingMetrics();

    let clock = 100;
    const tracker = startTurnTiming('otel-prompt-1', { now: () => clock });
    const endSampling = tracker!.beginSampling();
    clock = 160;
    tracker!.markMilestone('ttft');
    clock = 180;
    tracker!.markMilestone('firstVisibleText');
    clock = 250;
    endSampling();
    clock = 270;
    finishTurnTiming('otel-prompt-1', 'ok', { expectedOwner: tracker });

    expect(captureAdd).toHaveBeenCalledWith(1, {
      status: 'complete',
      outcome: 'ok',
    });
    expect(durationRecord).toHaveBeenCalledWith(170, {
      status: 'complete',
      outcome: 'ok',
    });
    expect(componentRecord).toHaveBeenCalledTimes(8);
    expect(componentRecord).toHaveBeenCalledWith(150, {
      component: 'sampling',
    });
    expect(componentRecord).toHaveBeenCalledWith(20, {
      component: 'overhead',
    });
    expect(milestoneRecord).toHaveBeenCalledWith(60, { milestone: 'ttft' });
    expect(milestoneRecord).toHaveBeenCalledWith(80, {
      milestone: 'first_visible_text',
    });

    // Incomplete snapshot records capture with primary reason and skips components.
    componentRecord.mockClear();
    captureAdd.mockClear();
    durationRecord.mockClear();
    recordTurnTimingMetrics({
      promptId: 'otel-prompt-2',
      status: 'cancelled',
      startedAtEpochMs: 0,
      report: {
        status: 'incomplete',
        durationMs: 45,
        reasons: ['unattributed_tool_batch', 'forced_teardown'],
      },
      milestones: {},
    });
    expect(captureAdd).toHaveBeenCalledWith(1, {
      status: 'incomplete',
      outcome: 'cancelled',
      reason: 'unattributed_tool_batch',
    });
    expect(durationRecord).toHaveBeenCalledWith(45, {
      status: 'incomplete',
      outcome: 'cancelled',
    });
    expect(componentRecord).not.toHaveBeenCalled();
  });
});
