/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  outputSpeed,
  resolvePrimaryOutputSpeed,
  summarizeSessionUsage,
} from '../artifacts/tokenUsageTotals';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import type { ManagedDiagnosticStats } from './managed-agent-provider';
import {
  managedDiagnosticStatsToPanelSnapshot,
  managedDiagnosticStatsToUsageSnapshot,
} from './managed-usage-stats';

type ManagedRecentCall = NonNullable<
  ManagedDiagnosticStats['statistics']
>['recent'][number];

describe('managedDiagnosticStatsToUsageSnapshot', () => {
  it('projects available and partial ManagedDiagnosticStats totals onto the shared usage snapshot', () => {
    for (const availability of ['available', 'partial'] as const) {
      const snapshot = managedDiagnosticStatsToUsageSnapshot({
        ...diagnosticStats,
        availability,
      });
      expect(snapshot.sessionId).toBe('s1');
      expect(snapshot.promptCount).toBe(0);
      expect(snapshot.cacheHitUnknown).toBe(false);

      const totals = summarizeSessionUsage(snapshot);
      expect(totals.total).toBe(110);
      expect(totals.prompt).toBe(100);
      expect(totals.cached).toBe(20);
      expect(totals.output).toBe(10);
      expect(totals.requests).toBe(1);
      expect(totals.legacySpeed).toBe(false);
      expect(outputSpeed(totals.generation, totals.legacySpeed)).toBeCloseTo(
        (10 * 1000) / 1_000,
        5,
      );
    }
  });

  it('matches Daemon effective output speed (outputTokens / (ttftMs + generationMs)) from recent samples and aligned buckets', () => {
    const base = diagnosticStats.statistics!;
    const modelKey = 'a'.repeat(64);
    const alignedBucket = {
      ...base.totals,
      requests: {
        total: 3,
        success: 3,
        error: 0,
        cancelled: 0,
        interrupted: 0,
      },
      tokens: {
        prompt: 3_000,
        candidates: 600,
        total: 3_600,
        cached: 1_500,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 3,
        candidates: 3,
        total: 3,
        cached: 3,
        thoughts: 3,
      },
      latencyMs: 9_600,
      timing: {
        ttftCount: 3,
        totalTtftMs: 3_600,
        generationCount: 3,
        totalGenerationMs: 6_000,
        throughputOutputTokens: 600,
      },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: alignedBucket,
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: alignedBucket,
          },
        ],
        recent: [1, 2, 3].map((idx) => ({
          executionId: `00000000-0000-4000-8000-00000000000${idx}`,
          source: 'main' as const,
          modelKey,
          at: idx * 5_000,
          outcome: 'success' as const,
          durationMs: 3_200,
          ttftMs: 1_200,
          generationMs: 2_000,
          outputTokens: 200,
          failureKind: null,
          statusCode: null,
          backoffRetryOrdinal: 0,
        })),
        samplesTruncated: false,
      },
    };
    const composer = summarizeSessionUsage(
      managedDiagnosticStatsToUsageSnapshot(stats),
    );
    const panel = summarizeSessionUsage(
      managedDiagnosticStatsToPanelSnapshot(stats),
    );
    expect(composer.legacySpeed).toBe(false);
    expect(panel.legacySpeed).toBe(false);
    expect(outputSpeed(composer.generation, composer.legacySpeed)).toBeCloseTo(
      62.5,
      5,
    );
    expect(outputSpeed(panel.generation, panel.legacySpeed)).toBeCloseTo(
      62.5,
      5,
    );
  });

  it('uses recent samples for exact effective speed even when a short reply had generationMs < 100ms', () => {
    const base = diagnosticStats.statistics!;
    const modelKey = 'a'.repeat(64);
    const mixedBucket = {
      ...base.totals,
      requests: {
        total: 2,
        success: 2,
        error: 0,
        cancelled: 0,
        interrupted: 0,
      },
      timing: {
        ttftCount: 2,
        totalTtftMs: 1_500,
        generationCount: 1,
        totalGenerationMs: 2_000,
        throughputOutputTokens: 200,
      },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: mixedBucket,
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: mixedBucket,
          },
        ],
        recent: [
          {
            executionId: '00000000-0000-4000-8000-000000000001',
            source: 'main',
            modelKey,
            at: 5_000,
            outcome: 'success',
            durationMs: 3_200,
            ttftMs: 1_200,
            generationMs: 2_000,
            outputTokens: 200,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
          {
            executionId: '00000000-0000-4000-8000-000000000002',
            source: 'main',
            modelKey,
            at: 8_000,
            outcome: 'success',
            durationMs: 350,
            ttftMs: 300,
            generationMs: 50,
            outputTokens: 10,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
        ],
        samplesTruncated: false,
      },
    };
    const panel = summarizeSessionUsage(
      managedDiagnosticStatsToPanelSnapshot(stats),
    );
    expect(panel.legacySpeed).toBe(false);
    // (200 + 10) / ((1200 + 2000 + 300 + 50) / 1000) = 210 / 3.55
    expect(outputSpeed(panel.generation, panel.legacySpeed)).toBeCloseTo(
      (210 * 1000) / 3_550,
      5,
    );
  });

  it('falls back to legacy generation-only speed when truncated buckets have misaligned ttftCount and generationCount', () => {
    const base = diagnosticStats.statistics!;
    const misaligned = {
      ...base.totals,
      timing: {
        ttftCount: 5,
        totalTtftMs: 1_000,
        generationCount: 2,
        totalGenerationMs: 400,
        throughputOutputTokens: 100,
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot({
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: misaligned,
        models: [
          {
            key: 'a'.repeat(64),
            name: 'model-a',
            nameTruncated: false,
            metrics: misaligned,
          },
        ],
        samplesTruncated: true,
        recent: [],
      },
    });
    const totals = summarizeSessionUsage(snapshot);
    expect(totals.legacySpeed).toBe(true);
    expect(outputSpeed(totals.generation, totals.legacySpeed)).toBeCloseTo(
      250,
      5,
    );
  });

  it('reads statistics.totals even when per-model breakdown is omitted or overflowed', () => {
    const snapshot = managedDiagnosticStatsToUsageSnapshot({
      ...diagnosticStats,
      statistics: {
        ...diagnosticStats.statistics!,
        models: [],
        modelBreakdownOmitted: true,
      },
    });
    expect(summarizeSessionUsage(snapshot).total).toBe(110);
    // The fallback aggregate bucket keeps the complete session totals.
    expect(snapshot.models.totals?.api.totalRequests).toBe(1);
    expect(snapshot.models.totals?.tokens.total).toBe(110);
    expect(snapshot.models.totals?.generation?.timedRequests).toBe(1);
  });

  it('scopes the Managed composer speed to the active model bucket and label', () => {
    const base = diagnosticStats.statistics!;
    const keyA = 'a'.repeat(64);
    const keyB = 'b'.repeat(64);
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        models: [
          {
            key: keyA,
            name: 'model-a',
            nameTruncated: false,
            metrics: base.totals,
          },
          {
            key: keyB,
            name: 'model-b',
            nameTruncated: false,
            metrics: base.totals,
          },
        ],
        recent: [
          {
            executionId: 'e-a',
            source: 'main',
            modelKey: keyA,
            at: 5_000,
            outcome: 'success',
            durationMs: 1_100,
            ttftMs: 100,
            generationMs: 1_000,
            outputTokens: 50,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
          {
            executionId: 'e-b',
            source: 'main',
            modelKey: keyB,
            at: 2_000,
            outcome: 'success',
            durationMs: 600,
            ttftMs: 100,
            generationMs: 500,
            outputTokens: 150,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
        ],
      },
    };
    const snapshot = managedDiagnosticStatsToUsageSnapshot(stats);
    const reading = resolvePrimaryOutputSpeed(
      snapshot,
      summarizeSessionUsage(snapshot),
      'model-b',
    );
    expect(reading?.modelLabel).toBe('model-b');
    expect(reading?.speed).toBeCloseTo(250, 5);
    expect(reading?.isRecent).toBe(true);
    expect(reading?.legacy).toBe(false);
    expect(reading?.firstTokenMs).toBe(100);
    expect(reading?.generationSpeed).toBeCloseTo(300, 5);
    expect(reading?.sampleCount).toBe(1);
  });

  it('marks cacheHitUnknown and zeroes cached when no request reported cached usage', () => {
    const base = diagnosticStats.statistics!;
    const unknownCache = {
      ...base.totals,
      tokens: { ...base.totals.tokens, cached: 50 },
      usageKnown: { ...base.totals.usageKnown, cached: 0 },
    };
    const snapshot = managedDiagnosticStatsToUsageSnapshot({
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: unknownCache,
        models: base.models.map((model) => ({
          ...model,
          metrics: unknownCache,
        })),
      },
    });
    expect(snapshot.cacheHitUnknown).toBe(true);
    const totals = summarizeSessionUsage(snapshot);
    expect(totals.cached).toBe(0);
    expect(totals.total).toBe(110);
  });

  it.each([
    {
      label: 'unsupported availability',
      stats: { ...diagnosticStats, availability: 'unsupported' as const },
    },
    {
      label: 'not_recorded availability',
      stats: { ...diagnosticStats, availability: 'not_recorded' as const },
    },
    {
      label: 'null statistics',
      stats: { ...diagnosticStats, statistics: null },
    },
    {
      label: 'zero requests',
      stats: {
        ...diagnosticStats,
        statistics: {
          ...diagnosticStats.statistics!,
          totals: {
            ...diagnosticStats.statistics!.totals,
            requests: {
              total: 0,
              success: 0,
              error: 0,
              cancelled: 0,
              interrupted: 0,
            },
          },
        },
      },
    },
    {
      label: 'no known token counts',
      stats: {
        ...diagnosticStats,
        statistics: {
          ...diagnosticStats.statistics!,
          totals: {
            ...diagnosticStats.statistics!.totals,
            usageKnown: {
              prompt: 0,
              candidates: 0,
              total: 0,
              cached: 0,
              thoughts: 0,
            },
          },
        },
      },
    },
  ])('fails closed with empty models on $label', ({ stats }) => {
    const snapshot = managedDiagnosticStatsToUsageSnapshot(stats);
    expect(snapshot.sessionId).toBe('s1');
    expect(snapshot.promptCount).toBe(0);
    expect(snapshot.models).toEqual({});
    expect(summarizeSessionUsage(snapshot).total).toBe(0);
  });

  it('forwards main-source recent timing samples and excludes hook/compression calls', () => {
    const snapshot = managedDiagnosticStatsToUsageSnapshot({
      ...diagnosticStats,
      statistics: {
        ...diagnosticStats.statistics!,
        recent: [
          {
            executionId: 'e1',
            source: 'main',
            modelKey: 'a'.repeat(64),
            at: 1_000,
            outcome: 'success',
            durationMs: 1_200,
            ttftMs: 200,
            generationMs: 1_000,
            outputTokens: 120,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
          {
            executionId: 'e2',
            source: 'compression',
            modelKey: 'a'.repeat(64),
            at: 2_000,
            outcome: 'success',
            durationMs: 5_000,
            ttftMs: 4_000,
            generationMs: 1_000,
            outputTokens: 50,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
        ],
      },
    });
    expect(snapshot.models['a'.repeat(64)]?.timingSamples).toEqual([
      { at: 1_000, ttftMs: 200, generationMs: 1_000, outputTokens: 120 },
    ]);
  });
});

describe('managedDiagnosticStatsToPanelSnapshot', () => {
  const base = diagnosticStats.statistics!;
  const bucket = base.totals;
  const modelKey = 'a'.repeat(64);
  const labels = { aggregate: 'All models', overflow: 'Other models' };

  function recentCall(
    overrides: Partial<ManagedRecentCall> & { executionId: string },
  ): ManagedRecentCall {
    return {
      source: 'main',
      modelKey,
      at: 100,
      outcome: 'success',
      durationMs: 900,
      ttftMs: 100,
      generationMs: 800,
      outputTokens: 10,
      failureKind: null,
      statusCode: null,
      backoffRetryOrdinal: 0,
      ...overrides,
    };
  }

  it('projects per-model rows with display names, samples and failures', () => {
    const metrics = {
      ...bucket,
      requests: { ...bucket.requests, total: 5, success: 4, error: 1 },
      failures: { http: 1, transport: 0, timeout: 0, other: 0 },
    };
    // Distinct session totals so a row accidentally projected from `totals`
    // cannot pass the per-model assertions below.
    const sessionTotals = {
      ...metrics,
      requests: { ...metrics.requests, total: 99, success: 98, error: 1 },
      tokens: {
        prompt: 9_000,
        candidates: 900,
        total: 9_900,
        cached: 1_800,
        thoughts: 90,
      },
      latencyMs: 99_000,
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: sessionTotals,
        models: [
          { key: modelKey, name: 'model-a', nameTruncated: false, metrics },
        ],
        recent: [
          recentCall({ executionId: 'e2', at: 200 }),
          recentCall({
            executionId: 'e1',
            at: 100,
            ttftMs: 90,
            generationMs: 700,
            outputTokens: 9,
          }),
          recentCall({ executionId: 'e3', source: 'hook', at: 300 }),
          recentCall({ executionId: 'e4', at: 400, generationMs: null }),
          recentCall({
            executionId: 'e5',
            at: 500,
            outcome: 'error',
            ttftMs: null,
            generationMs: null,
            outputTokens: null,
            failureKind: 'http',
            statusCode: 429,
          }),
        ],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.sessionId).toBe('s1');
    expect(snapshot.promptCount).toBe(0);
    expect(snapshot.cacheHitUnknown).toBe(false);
    expect(snapshot.trendUsesSampleCount).toBe(true);
    expect(snapshot.tools).toBeUndefined();
    expect(snapshot.sources).toBeUndefined();
    const projected = snapshot.models[modelKey]!;
    expect(projected.label).toBe('model-a');
    expect(projected.api).toEqual({
      totalRequests: 5,
      totalErrors: 1,
      totalLatencyMs: 1_000,
    });
    expect(projected.timingSamples).toEqual([
      { at: 100, ttftMs: 90, generationMs: 700, outputTokens: 9 },
      { at: 200, ttftMs: 100, generationMs: 800, outputTokens: 10 },
    ]);
    expect(projected.failures).toEqual({
      byKind: { http: 1 },
      recent: [{ at: 500, kind: '429' }],
    });
    expect(summarizeSessionUsage(snapshot).total).toBe(110);
  });

  it('marks truncated names, separates per-model and overflow recent calls, and falls back to key prefix', () => {
    const keyB = 'b'.repeat(64);
    const overflowKey = 'c'.repeat(64);
    const bucketA = {
      ...bucket,
      requests: { ...bucket.requests, total: 3, success: 2, error: 1 },
      tokens: {
        prompt: 300,
        candidates: 30,
        total: 330,
        cached: 60,
        thoughts: 0,
      },
      failures: { http: 1, transport: 0, timeout: 0, other: 0 },
    };
    const bucketB = {
      ...bucket,
      requests: { ...bucket.requests, total: 2, success: 1, error: 1 },
      tokens: {
        prompt: 200,
        candidates: 20,
        total: 220,
        cached: 0,
        thoughts: 0,
      },
      usageKnown: { ...bucket.usageKnown, cached: 0 },
      failures: { http: 0, transport: 1, timeout: 0, other: 0 },
    };
    const bucketO = {
      ...bucket,
      requests: { ...bucket.requests, total: 2, success: 1, error: 1 },
      tokens: {
        prompt: 50,
        candidates: 5,
        total: 55,
        cached: 10,
        thoughts: 0,
      },
      failures: { http: 0, transport: 0, timeout: 1, other: 0 },
    };
    const sessionTotals = {
      ...bucket,
      requests: { ...bucket.requests, total: 7, success: 4, error: 3 },
      tokens: {
        prompt: 550,
        candidates: 55,
        total: 605,
        cached: 70,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 4,
        candidates: 4,
        total: 4,
        cached: 4,
        thoughts: 4,
      },
      latencyMs: 7_000,
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: sessionTotals,
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: true,
            metrics: bucketA,
          },
          {
            key: keyB,
            name: null,
            nameTruncated: false,
            metrics: bucketB,
          },
        ],
        overflow: bucketO,
        recent: [
          recentCall({ executionId: 'a-ok', modelKey, at: 100 }),
          recentCall({
            executionId: 'a-err',
            modelKey,
            at: 110,
            outcome: 'error',
            ttftMs: null,
            generationMs: null,
            outputTokens: null,
            failureKind: 'http',
            statusCode: 500,
          }),
          recentCall({
            executionId: 'b-ok',
            modelKey: keyB,
            at: 200,
            outputTokens: 20,
          }),
          recentCall({
            executionId: 'b-err',
            modelKey: keyB,
            at: 210,
            outcome: 'error',
            ttftMs: null,
            generationMs: null,
            outputTokens: null,
            failureKind: 'transport',
            statusCode: null,
          }),
          recentCall({
            executionId: 'o-ok',
            modelKey: overflowKey,
            at: 300,
            outputTokens: 5,
          }),
          recentCall({
            executionId: 'o-err',
            modelKey: overflowKey,
            at: 310,
            outcome: 'error',
            ttftMs: null,
            generationMs: null,
            outputTokens: null,
            failureKind: 'timeout',
            statusCode: null,
          }),
        ],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.cacheHitUnknown).toBe(false);
    expect(snapshot.models[modelKey]!.label).toBe('model-a…');
    expect(snapshot.models[modelKey]!.tokens.total).toBe(330);
    expect(snapshot.models[modelKey]!.cacheHitUnknown).toBeUndefined();
    expect(snapshot.models[modelKey]!.timingSamples).toEqual([
      { at: 100, ttftMs: 100, generationMs: 800, outputTokens: 10 },
    ]);
    expect(snapshot.models[modelKey]!.failures).toEqual({
      byKind: { http: 1 },
      recent: [{ at: 110, kind: '500' }],
    });
    expect(snapshot.models[keyB]!.label).toBe('b'.repeat(12));
    expect(snapshot.models[keyB]!.tokens.total).toBe(220);
    expect(snapshot.models[keyB]!.cacheHitUnknown).toBe(true);
    expect(snapshot.models[keyB]!.timingSamples).toEqual([
      { at: 200, ttftMs: 100, generationMs: 800, outputTokens: 20 },
    ]);
    expect(snapshot.models[keyB]!.failures).toEqual({
      byKind: { transport: 1 },
      recent: [{ at: 210, kind: 'transport' }],
    });
    expect(snapshot.models.overflow!.label).toBe('Other models');
    expect(snapshot.models.overflow!.tokens.total).toBe(55);
    expect(snapshot.models.overflow!.cacheHitUnknown).toBeUndefined();
    expect(snapshot.models.overflow!.timingSamples).toEqual([
      { at: 300, ttftMs: 100, generationMs: 800, outputTokens: 5 },
    ]);
    expect(snapshot.models.overflow!.failures).toEqual({
      byKind: { timeout: 1 },
      recent: [{ at: 310, kind: 'timeout' }],
    });
  });

  it('adds a labeled overflow row and attaches unmatched samples to it', () => {
    const overflowKey = 'c'.repeat(64);
    const overflowBucket = {
      ...bucket,
      tokens: { prompt: 40, candidates: 4, total: 44, cached: 8, thoughts: 0 },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        overflow: overflowBucket,
        recent: [recentCall({ executionId: 'o1', modelKey: overflowKey })],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    const overflow = snapshot.models.overflow!;
    expect(overflow.label).toBe('Other models');
    expect(overflow.tokens.total).toBe(44);
    expect(overflow.timingSamples).toEqual([
      { at: 100, ttftMs: 100, generationMs: 800, outputTokens: 10 },
    ]);
    expect(snapshot.models[modelKey]!.timingSamples).toBeUndefined();
  });

  it('projects a labeled aggregate when the breakdown is omitted', () => {
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        models: [],
        modelBreakdownOmitted: true,
        recent: [recentCall({ executionId: 'a1' })],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(Object.keys(snapshot.models)).toEqual(['totals']);
    const aggregate = snapshot.models.totals!;
    expect(aggregate.label).toBe('All models');
    expect(aggregate.timingSamples).toHaveLength(1);
    expect(summarizeSessionUsage(snapshot).total).toBe(110);
  });

  it('marks cacheHitUnknown and zeroes cached when no request reported it', () => {
    const unknownCache = {
      ...bucket,
      tokens: { ...bucket.tokens, cached: 50 },
      usageKnown: { ...bucket.usageKnown, cached: 0 },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: unknownCache,
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: unknownCache,
          },
        ],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.cacheHitUnknown).toBe(true);
    expect(snapshot.models[modelKey]!.tokens.cached).toBe(0);
  });

  it('keeps a foreign sessionId so the panel mismatch guard fires', () => {
    const snapshot = managedDiagnosticStatsToPanelSnapshot(
      { ...diagnosticStats, sessionId: 'other-session' },
      labels,
    );
    expect(snapshot.sessionId).toBe('other-session');
    expect(summarizeSessionUsage(snapshot).total).toBe(110);
  });

  it('falls back from status code to failure kind then unknown', () => {
    const metrics = {
      ...bucket,
      failures: { http: 0, transport: 1, timeout: 0, other: 1 },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: metrics,
        models: [
          { key: modelKey, name: 'model-a', nameTruncated: false, metrics },
        ],
        recent: [
          recentCall({
            executionId: 'f1',
            at: 10,
            outcome: 'error',
            failureKind: 'transport',
            statusCode: null,
          }),
          recentCall({
            executionId: 'f2',
            at: 20,
            outcome: 'error',
            failureKind: null,
            statusCode: null,
          }),
        ],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.models[modelKey]!.failures).toEqual({
      byKind: { transport: 1, other: 1 },
      recent: [
        { at: 10, kind: 'transport' },
        { at: 20, kind: 'unknown' },
      ],
    });
  });

  it('returns an empty non-unavailable snapshot on zero requests', () => {
    const snapshot = managedDiagnosticStatsToPanelSnapshot(
      {
        ...diagnosticStats,
        statistics: {
          ...base,
          totals: {
            ...bucket,
            requests: {
              total: 0,
              success: 0,
              error: 0,
              cancelled: 0,
              interrupted: 0,
            },
          },
        },
      },
      labels,
    );
    expect(snapshot.unavailable).toBeUndefined();
    expect(snapshot.promptCount).toBe(0);
    expect(snapshot.models).toEqual({});
    expect(summarizeSessionUsage(snapshot).total).toBe(0);
  });

  it('projects partial availability with models and no unavailable flag', () => {
    const snapshot = managedDiagnosticStatsToPanelSnapshot(
      { ...diagnosticStats, availability: 'partial' },
      labels,
    );
    expect(snapshot.unavailable).toBeUndefined();
    expect(snapshot.models[modelKey]!.label).toBe('model-a');
    expect(summarizeSessionUsage(snapshot).total).toBe(110);
  });

  it('counts cancelled and interrupted calls as errors in both projections', () => {
    const mixedOutcomes = {
      ...bucket,
      requests: {
        total: 10,
        success: 6,
        error: 0,
        cancelled: 3,
        interrupted: 1,
      },
      latencyMs: 5_000,
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: mixedOutcomes,
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: mixedOutcomes,
          },
        ],
      },
    };
    const panel = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(panel.models[modelKey]!.api).toEqual({
      totalRequests: 10,
      totalErrors: 4,
      totalLatencyMs: 5_000,
    });
    const composer = managedDiagnosticStatsToUsageSnapshot(stats);
    expect(composer.models[modelKey]!.api).toEqual({
      totalRequests: 10,
      totalErrors: 4,
      totalLatencyMs: 5_000,
    });
    expect(composer.models.totals).toBeUndefined();
  });

  it.each([
    {
      label: 'unsupported availability',
      stats: { ...diagnosticStats, availability: 'unsupported' as const },
    },
    {
      label: 'not_recorded availability',
      stats: { ...diagnosticStats, availability: 'not_recorded' as const },
    },
    {
      label: 'null statistics',
      stats: { ...diagnosticStats, statistics: null },
    },
  ])('marks the snapshot unavailable on $label', ({ stats }) => {
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.unavailable).toBe(true);
    expect(snapshot.promptCount).toBe(0);
    expect(snapshot.models).toEqual({});
    expect(summarizeSessionUsage(snapshot).total).toBe(0);
  });

  it('keeps request and failure counts when no request reported tokens', () => {
    const failed = {
      ...bucket,
      requests: {
        total: 3,
        success: 0,
        error: 3,
        cancelled: 0,
        interrupted: 0,
      },
      tokens: { prompt: 0, candidates: 0, total: 0, cached: 0, thoughts: 0 },
      usageKnown: {
        prompt: 0,
        candidates: 0,
        total: 0,
        cached: 0,
        thoughts: 0,
      },
      failures: { http: 3, transport: 0, timeout: 0, other: 0 },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: { ...base, totals: failed, models: [] },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.unavailable).toBeUndefined();
    expect(snapshot.cacheHitUnknown).toBe(true);
    const aggregate = snapshot.models.totals!;
    expect(aggregate.api).toEqual({
      totalRequests: 3,
      totalErrors: 3,
      totalLatencyMs: failed.latencyMs,
    });
    expect(aggregate.failures?.byKind).toEqual({ http: 3 });
    expect(aggregate.tokens.total).toBe(0);
  });

  it('projects timedRequests over the TTFT population, windows separately', () => {
    const metrics = {
      ...bucket,
      timing: {
        ttftCount: 5,
        totalTtftMs: 1_000,
        generationCount: 2,
        totalGenerationMs: 400,
        throughputOutputTokens: 100,
      },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: metrics,
        models: [
          { key: modelKey, name: 'model-a', nameTruncated: false, metrics },
        ],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.models[modelKey]!.generation).toEqual({
      timedRequests: 5,
      generationWindowCount: 2,
      totalTtftMs: 1_000,
      totalGenerationDurationMs: 400,
      totalThroughputOutputTokens: 100,
    });
    const composer = managedDiagnosticStatsToUsageSnapshot(stats);
    expect(composer.models[modelKey]!.generation!.timedRequests).toBe(5);
    expect(composer.models[modelKey]!.generation!.generationWindowCount).toBe(
      2,
    );
  });

  it('carries the trimmed observation window flag and retained recent size', () => {
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        samplesTruncated: true,
        recent: [
          recentCall({ executionId: 't1' }),
          recentCall({ executionId: 't2', at: 200 }),
          // Non-sample retained call so timingWindowSize (3) cannot be
          // confused with the filtered plotted-sample count (2).
          recentCall({ executionId: 't3', at: 300, source: 'hook' }),
        ],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.timingSamplesTruncated).toBe(true);
    expect(snapshot.timingWindowSize).toBe(3);
    expect(snapshot.models[modelKey]!.timingSamples).toHaveLength(2);
    const untrimmed = managedDiagnosticStatsToPanelSnapshot(
      { ...diagnosticStats, statistics: { ...base, samplesTruncated: false } },
      labels,
    );
    expect(untrimmed.timingSamplesTruncated).toBeUndefined();
    expect(untrimmed.timingWindowSize).toBeUndefined();
  });
});
