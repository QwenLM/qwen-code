/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetSessionScannerCacheForTesting } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { DaemonMetricsRing } from './daemon-metrics-ring.js';
import { buildDaemonStatusResponse } from './daemon-status.js';
import { makeOptions } from './daemon-status.test-helpers.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetSessionScannerCacheForTesting();
});

describe('buildDaemonStatusResponse turnTiming metrics', () => {
  it('wires DaemonMetricsRing turnTiming into runtime.metrics.turnTiming and skips when includeMetrics is false', async () => {
    const ring = new DaemonMetricsRing({ capacity: 5 });
    ring.recordTurnTiming({
      status: 'complete',
      outcome: 'ok',
      durationMs: 320,
      durations: {
        samplingMs: 160,
        retryBackoffMs: 20,
        compactionMs: 0,
        autoReviewMs: 10,
        userWaitMs: 30,
        toolsMs: 90,
        overheadMs: 10,
        unknownMs: 0,
      },
      milestones: { ttftMs: 70, firstToolStartMs: 200 },
    });
    const getTurnTiming = vi.fn(() => ring.turnTimingSnapshot());

    const omitted = await buildDaemonStatusResponse('summary', {
      ...makeOptions({}),
      includeMetrics: false,
      getMetricsSeries: () => ring.snapshot(),
      getTurnTiming,
    });
    expect(omitted.runtime.metrics).toBeUndefined();
    expect(getTurnTiming).not.toHaveBeenCalled();

    const response = await buildDaemonStatusResponse('summary', {
      ...makeOptions({}),
      getMetricsSeries: () => ring.snapshot(),
      getTurnTiming,
    });
    expect(getTurnTiming).toHaveBeenCalledTimes(1);
    expect(response.runtime.metrics?.turnTiming).toEqual({
      samples: 1,
      completeSamples: 1,
      incompleteSamples: 0,
      durationP50Ms: 320,
      durationP95Ms: 320,
      avgMs: {
        sampling: 160,
        retryBackoff: 20,
        compaction: 0,
        autoReview: 10,
        userWait: 30,
        tools: 90,
        overhead: 10,
        unknown: 0,
      },
      milestonesP95Ms: {
        ttft: 70,
        firstVisibleText: 0,
        firstToolStart: 200,
      },
      incompleteReasons: {},
    });
  });
});
