/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  outputSpeed,
  summarizeSessionUsage,
} from '../artifacts/tokenUsageTotals';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import type {
  ManagedDiagnosticModelAttempt,
  ManagedDiagnosticStats,
} from './managed-agent-provider';
import {
  managedDiagnosticStatsToPanelSnapshot,
  managedDiagnosticStatsToUsageSnapshot,
} from './managed-usage-stats';

const MODEL_KEY = 'a'.repeat(64);

function makeAttempt(
  index: number,
  overrides: Partial<ManagedDiagnosticModelAttempt> = {},
): ManagedDiagnosticModelAttempt {
  const startedAt = 1_766_000_000_000 + index * 1_000;
  return {
    executionId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    source: 'main',
    modelKey: MODEL_KEY,
    startedAt,
    at: startedAt + 600,
    outcome: 'success',
    durationMs: 600,
    ttftMs: 120,
    generationMs: 480,
    firstVisibleOffsetMs: 130,
    model: 'qwen3.8-max',
    turnId: `turn-${Math.ceil(index / 2)}`,
    attemptId: `att-${index}`,
    inputTokens: 2_000 + index * 100,
    outputTokens: 150,
    cachedTokens: 1_000,
    thoughtsTokens: 20,
    totalTokens: 2_150 + index * 100,
    failureKind: null,
    statusCode: null,
    backoffRetryOrdinal: 0,
    ...overrides,
  };
}

describe('managed-usage-stats P0-2 telemetry parity', () => {
  it('uses v2 full-window output speed accumulators even when recent samples are truncated and ttftCount != generationCount', () => {
    const base = diagnosticStats.statistics!;
    const v2Bucket = {
      ...base.totals,
      requests: {
        total: 30,
        success: 30,
        error: 0,
        cancelled: 0,
        interrupted: 0,
      },
      tokens: {
        prompt: 60_000,
        candidates: 9_000,
        total: 69_000,
        cached: 30_000,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 30,
        candidates: 30,
        total: 30,
        cached: 30,
        thoughts: 30,
      },
      latencyMs: 60_000,
      timing: {
        ttftCount: 30,
        totalTtftMs: 9_000,
        generationCount: 25,
        totalGenerationMs: 40_000,
        throughputOutputTokens: 8_500,
        totalTimedGenerationMs: 41_000,
        totalOutputSpeedTokens: 9_000,
        totalOutputSpeedDurationMs: 50_000,
      },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      promptCount: 12,
      statistics: {
        ...base,
        version: 2,
        totals: v2Bucket,
        models: [
          {
            key: MODEL_KEY,
            name: 'qwen3.8-max',
            nameTruncated: false,
            metrics: v2Bucket,
          },
        ],
        recent: [],
        samplesTruncated: true,
      },
    };

    const composer = managedDiagnosticStatsToUsageSnapshot(stats);
    const panel = managedDiagnosticStatsToPanelSnapshot(stats);
    expect(composer.promptCount).toBe(12);
    expect(panel.promptCount).toBe(12);

    const totals = summarizeSessionUsage(panel);
    expect(totals.legacySpeed).toBe(false);
    expect(totals.generation.totalTimedGenerationDurationMs).toBe(41_000);
    expect(totals.generation.totalOutputSpeedTokens).toBe(9_000);
    expect(totals.generation.totalOutputSpeedDurationMs).toBe(50_000);
    expect(outputSpeed(totals.generation, totals.legacySpeed)).toBeCloseTo(
      180,
      5,
    );
  });

  it('prefers persisted recentSamples (>20), fine-grained recentFailures, and maps usageHistory', () => {
    const base = diagnosticStats.statistics!;
    const bucket = {
      ...base.totals,
      requests: {
        total: 28,
        success: 25,
        error: 3,
        cancelled: 0,
        interrupted: 0,
      },
      failures: {
        http: 2,
        transport: 0,
        timeout: 1,
        other: 0,
      },
      timing: {
        ttftCount: 25,
        totalTtftMs: 3_000,
        generationCount: 25,
        totalGenerationMs: 12_000,
        throughputOutputTokens: 3_750,
        totalTimedGenerationMs: 12_000,
        totalOutputSpeedTokens: 3_750,
        totalOutputSpeedDurationMs: 15_000,
      },
    };
    const attempts = Array.from({ length: 25 }, (_, i) => makeAttempt(i + 1));
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      promptCount: 14,
      recentSamples: attempts,
      recentSamplesTruncated: false,
      recentFailures: [
        {
          executionId: '10000000-0000-4000-8000-000000000001',
          at: 1_766_000_005_000,
          source: 'main',
          model: 'qwen3.8-max',
          modelKey: MODEL_KEY,
          turnId: 'turn-1',
          outcome: 'error',
          failureKind: 'http',
          statusCode: 429,
          kind: 'http_429',
        },
        {
          executionId: '10000000-0000-4000-8000-000000000002',
          at: 1_766_000_006_000,
          source: 'hook',
          model: 'qwen3.8-max',
          modelKey: MODEL_KEY,
          turnId: 'turn-2',
          outcome: 'error',
          failureKind: 'http',
          statusCode: 503,
          kind: 'http_503',
        },
        {
          executionId: '10000000-0000-4000-8000-000000000003',
          at: 1_766_000_007_000,
          source: 'main',
          model: 'qwen3.8-max',
          modelKey: MODEL_KEY,
          turnId: 'turn-3',
          outcome: 'error',
          failureKind: 'timeout',
          statusCode: null,
          kind: 'timeout',
        },
      ],
      failuresByKind: {
        http_429: 1,
        http_503: 1,
        timeout: 1,
      },
      usageHistory: {
        truncated: false,
        minutes: [
          {
            startMs: 1_766_000_040_000,
            requests: 4,
            errors: 1,
            durationMs: 2_400,
            cacheInput: 8_000,
            cached: 4_000,
            contextTokens: 4_500,
            retry: true,
            compression: false,
            modelChange: true,
          },
        ],
        turns: [
          {
            turnId: 'turn-1',
            startMs: 1_766_000_000_000,
            requests: 2,
            errors: 1,
            slowestMs: 900,
          },
        ],
      },
      statistics: {
        ...base,
        version: 2,
        totals: bucket,
        models: [
          {
            key: MODEL_KEY,
            name: 'qwen3.8-max',
            nameTruncated: false,
            metrics: bucket,
          },
        ],
        recent: [],
        samplesTruncated: true,
      },
    };

    const panel = managedDiagnosticStatsToPanelSnapshot(stats);
    const model = panel.models[MODEL_KEY]!;
    expect(model.timingSamples).toHaveLength(25);
    expect(panel.timingSamplesTruncated).toBeUndefined();
    expect(model.failures).toEqual({
      byKind: {
        '429': 1,
        '503': 1,
        timeout: 1,
      },
      recent: [
        { at: 1_766_000_005_000, kind: '429' },
        { at: 1_766_000_006_000, kind: '503', source: 'hook' },
        { at: 1_766_000_007_000, kind: 'timeout' },
      ],
    });
    expect(panel.usageHistory).toEqual({
      truncated: false,
      minutes: [
        {
          startMs: 1_766_000_040_000,
          requests: 4,
          errors: 1,
          durationMs: 2_400,
          cacheInput: 8_000,
          cached: 4_000,
          contextTokens: 4_500,
          retry: 1,
          compression: 0,
          modelChange: 1,
        },
      ],
      turns: [
        {
          turnId: 'turn-1',
          startMs: 1_766_000_000_000,
          requests: 2,
          errors: 1,
          slowestMs: 900,
        },
      ],
    });
    expect(panel.usageHistory!.turns[0]).not.toHaveProperty('tools');
  });

  it('keeps coarse http bucket when fine-grained window does not cover all HTTP failures', () => {
    const base = diagnosticStats.statistics!;
    const bucket = {
      ...base.totals,
      requests: {
        total: 10,
        success: 5,
        error: 5,
        cancelled: 0,
        interrupted: 0,
      },
      failures: { http: 5, transport: 0, timeout: 0, other: 0 },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      recentFailures: [
        {
          executionId: '10000000-0000-4000-8000-000000000001',
          at: 100,
          source: 'main',
          model: 'qwen3.8-max',
          modelKey: MODEL_KEY,
          turnId: null,
          outcome: 'error',
          failureKind: 'http',
          statusCode: 429,
          kind: 'http_429',
        },
      ],
      failuresByKind: { http_429: 1 },
      statistics: {
        ...base,
        version: 2,
        totals: bucket,
        models: [
          {
            key: MODEL_KEY,
            name: 'qwen3.8-max',
            nameTruncated: false,
            metrics: bucket,
          },
        ],
      },
    };
    const panel = managedDiagnosticStatsToPanelSnapshot(stats);
    expect(panel.models[MODEL_KEY]!.failures?.byKind).toEqual({ http: 5 });
    expect(panel.models[MODEL_KEY]!.failures?.recent).toEqual([
      { at: 100, kind: '429' },
    ]);
  });

  it('keeps the authoritative prompt count on both surfaces without known token usage', () => {
    const base = diagnosticStats.statistics!;
    const zeroKnown = {
      ...base.totals,
      usageKnown: {
        prompt: 0,
        candidates: 0,
        total: 0,
        cached: 0,
        thoughts: 0,
      },
    };
    const failureHeavy: ManagedDiagnosticStats = {
      ...diagnosticStats,
      promptCount: 3,
      statistics: {
        ...base,
        version: 2,
        totals: {
          ...zeroKnown,
          requests: {
            total: 3,
            success: 0,
            error: 3,
            cancelled: 0,
            interrupted: 0,
          },
        },
        models: [],
        recent: [],
      },
    };
    expect(
      managedDiagnosticStatsToUsageSnapshot(failureHeavy).promptCount,
    ).toBe(3);
    expect(
      managedDiagnosticStatsToPanelSnapshot(failureHeavy).promptCount,
    ).toBe(3);

    const zeroRequests: ManagedDiagnosticStats = {
      ...failureHeavy,
      statistics: {
        ...failureHeavy.statistics!,
        totals: {
          ...zeroKnown,
          requests: {
            total: 0,
            success: 0,
            error: 0,
            cancelled: 0,
            interrupted: 0,
          },
        },
      },
    };
    expect(
      managedDiagnosticStatsToUsageSnapshot(zeroRequests).promptCount,
    ).toBe(3);
    expect(
      managedDiagnosticStatsToPanelSnapshot(zeroRequests).promptCount,
    ).toBe(3);

    const unsupported: ManagedDiagnosticStats = {
      ...failureHeavy,
      availability: 'unsupported',
      statistics: null,
    };
    expect(managedDiagnosticStatsToUsageSnapshot(unsupported).promptCount).toBe(
      0,
    );
    expect(managedDiagnosticStatsToPanelSnapshot(unsupported).promptCount).toBe(
      0,
    );
  });

  it('refines per-model and overflow HTTP failures independently in multi-model sessions', () => {
    const base = diagnosticStats.statistics!;
    const modelAKey = 'a'.repeat(64);
    const modelBKey = 'b'.repeat(64);
    const overflowKey = 'c'.repeat(64);
    const makeBucket = (http: number, timeout: number) => ({
      ...base.totals,
      requests: {
        total: http + timeout + 1,
        success: 1,
        error: http + timeout,
        cancelled: 0,
        interrupted: 0,
      },
      failures: { http, transport: 0, timeout, other: 0 },
    });
    const multi: ManagedDiagnosticStats = {
      ...diagnosticStats,
      recentFailures: [
        {
          executionId: '00000000-0000-4000-8000-000000000101',
          at: 1_766_000_010_000,
          source: 'main',
          model: 'model-a',
          modelKey: modelAKey,
          turnId: 'turn-1',
          outcome: 'error',
          failureKind: 'http',
          statusCode: 429,
          kind: 'http_429',
        },
        {
          executionId: '00000000-0000-4000-8000-000000000102',
          at: 1_766_000_020_000,
          source: 'main',
          model: 'model-overflow',
          modelKey: overflowKey,
          turnId: 'turn-1',
          outcome: 'error',
          failureKind: 'http',
          statusCode: 503,
          kind: 'http_503',
        },
      ],
      failuresByKind: { http_429: 1, http_503: 1, timeout: 1 },
      statistics: {
        ...base,
        models: [
          {
            key: modelAKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: makeBucket(1, 0),
          },
          {
            key: modelBKey,
            name: 'model-b',
            nameTruncated: false,
            metrics: makeBucket(0, 1),
          },
        ],
        overflow: makeBucket(1, 0),
        recent: [],
      },
    };
    const panel = managedDiagnosticStatsToPanelSnapshot(multi);
    expect(panel.models[modelAKey]?.failures?.byKind).toEqual({ '429': 1 });
    expect(panel.models[modelBKey]?.failures?.byKind).toEqual({ timeout: 1 });
    expect(panel.models.overflow?.failures?.byKind).toEqual({ '503': 1 });
  });

  it('keeps self telemetry when subtree rollup has zero children and withholds it when children are included', () => {
    const base = diagnosticStats.statistics!;
    const modelKey = base.models[0]!.key;
    const sample1 = {
      executionId: '00000000-0000-4000-8000-000000000200',
      source: 'main' as const,
      modelKey,
      startedAt: 1_766_000_000_000,
      at: 1_766_000_001_000,
      outcome: 'success' as const,
      durationMs: 1_000,
      ttftMs: 200,
      generationMs: 800,
      firstVisibleOffsetMs: 220,
      model: 'qwen-test',
      turnId: 'turn-1',
      attemptId: 'att-1',
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 20,
      thoughtsTokens: 0,
      totalTokens: 150,
      failureKind: null,
      statusCode: null,
      backoffRetryOrdinal: 0,
    };
    const sample2 = {
      ...sample1,
      executionId: '00000000-0000-4000-8000-000000000201',
      startedAt: 1_766_000_002_000,
      at: 1_766_000_003_000,
    };
    const withRollup = (
      childSessionsIncluded: number,
    ): ManagedDiagnosticStats => ({
      ...diagnosticStats,
      promptCount: 2,
      recentSamples: [sample1, sample2],
      recentSamplesTruncated: false,
      recentFailures: [
        {
          executionId: '00000000-0000-4000-8000-000000000202',
          at: 1_766_000_020_000,
          source: 'main',
          model: 'qwen-test',
          modelKey,
          turnId: 'turn-1',
          outcome: 'error',
          failureKind: 'http',
          statusCode: 429,
          kind: 'http_429',
        },
      ],
      failuresByKind: { http_429: 1 },
      usageHistory: {
        truncated: false,
        minutes: [
          {
            startMs: 1_766_000_000_000,
            requests: 2,
            errors: 0,
            durationMs: 1_000,
            cacheInput: 100,
            cached: 50,
            contextTokens: 100,
            retry: false,
            compression: false,
            modelChange: false,
          },
        ],
        turns: [
          {
            turnId: 'turn-1',
            startMs: 1_766_000_000_000,
            requests: 2,
            errors: 0,
            slowestMs: 500,
          },
        ],
      },
      rollup: {
        scope: 'subtree',
        availability: 'available',
        childSessionsIncluded,
        childSessionsOmitted: 0,
        truncated: false,
        coverageReasons: [],
        sources: [],
        statistics: { ...base, recent: [sample1] },
      },
    });
    const zeroChildren = managedDiagnosticStatsToPanelSnapshot(
      withRollup(0),
      undefined,
      { includeChildren: true },
    );
    expect(zeroChildren.usageHistory?.turns).toHaveLength(1);
    expect(zeroChildren.models[modelKey]?.timingSamples).toHaveLength(2);
    const withChild = managedDiagnosticStatsToPanelSnapshot(
      withRollup(1),
      undefined,
      { includeChildren: true },
    );
    expect(withChild.usageHistory).toBeUndefined();
    expect(withChild.models[modelKey]?.timingSamples).toHaveLength(1);
  });

  it('projects exact per-minute retry, compression, and modelChange counts when provided', () => {
    const panel = managedDiagnosticStatsToPanelSnapshot({
      ...diagnosticStats,
      usageHistory: {
        truncated: false,
        minutes: [
          {
            startMs: 1_766_000_000_000,
            requests: 5,
            errors: 2,
            durationMs: 2_000,
            cacheInput: 500,
            cached: 250,
            contextTokens: 500,
            retry: true,
            compression: true,
            modelChange: true,
            retryCount: 3,
            compressionCount: 2,
            modelChangeCount: 2,
          },
        ],
        turns: [],
      },
    });
    expect(panel.usageHistory?.minutes[0]).toMatchObject({
      retry: 3,
      compression: 2,
      modelChange: 2,
    });
  });
});
