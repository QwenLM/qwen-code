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
      expect(totals.legacySpeed).toBe(true);
      expect(outputSpeed(totals.generation, totals.legacySpeed)).toBeCloseTo(
        (10 * 1000) / 900,
        5,
      );
    }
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
  });

  it('marks cacheHitUnknown and zeroes cached when no request reported cached usage', () => {
    const base = diagnosticStats.statistics!;
    const snapshot = managedDiagnosticStatsToUsageSnapshot({
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: {
          ...base.totals,
          tokens: { ...base.totals.tokens, cached: 50 },
          usageKnown: { ...base.totals.usageKnown, cached: 0 },
        },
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
      requests: { ...bucket.requests, total: 5, error: 1 },
      failures: { http: 1, transport: 0, timeout: 0, other: 0 },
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

  it('marks truncated names and falls back to the key prefix without a name', () => {
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: true,
            metrics: bucket,
          },
          {
            key: 'b'.repeat(64),
            name: null,
            nameTruncated: false,
            metrics: bucket,
          },
        ],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.models[modelKey]!.label).toBe('model-a…');
    expect(snapshot.models['b'.repeat(64)]!.label).toBe('b'.repeat(12));
  });

  it('adds a labeled overflow row and attaches unmatched samples to it', () => {
    const overflowKey = 'c'.repeat(64);
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        overflow: bucket,
        recent: [recentCall({ executionId: 'o1', modelKey: overflowKey })],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    const overflow = snapshot.models.overflow!;
    expect(overflow.label).toBe('Other models');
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
    },
  ])('fails closed with empty models on $label', ({ stats }) => {
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.promptCount).toBe(0);
    expect(snapshot.models).toEqual({});
    expect(summarizeSessionUsage(snapshot).total).toBe(0);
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
    expect(snapshot.models).toEqual({});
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
    expect(composer.models.totals!.generation!.timedRequests).toBe(5);
    expect(composer.models.totals!.generation!.generationWindowCount).toBe(2);
  });

  it('carries the trimmed observation window flag and size', () => {
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        samplesTruncated: true,
        recent: [
          recentCall({ executionId: 't1' }),
          recentCall({ executionId: 't2', at: 200 }),
        ],
      },
    };
    const snapshot = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(snapshot.timingSamplesTruncated).toBe(true);
    expect(snapshot.timingWindowSize).toBe(2);
    const untrimmed = managedDiagnosticStatsToPanelSnapshot(
      { ...diagnosticStats, statistics: { ...base, samplesTruncated: false } },
      labels,
    );
    expect(untrimmed.timingSamplesTruncated).toBeUndefined();
    expect(untrimmed.timingWindowSize).toBeUndefined();
  });
});
