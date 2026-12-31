/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  resolvePrimaryOutputSpeed,
  summarizeSessionUsage,
} from '../artifacts/tokenUsageTotals';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import type { ManagedDiagnosticStats } from './managed-agent-provider';
import { managedDiagnosticStatsToUsageSnapshot } from './managed-usage-stats';

describe('managedDiagnosticStatsToUsageSnapshot composer speed', () => {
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

  it('skips zero-request model buckets and keeps the totals fallback', () => {
    const base = diagnosticStats.statistics!;
    const zeroBucket = {
      ...base.totals,
      requests: {
        total: 0,
        success: 0,
        error: 0,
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
      latencyMs: 0,
      timing: {
        ttftCount: 0,
        totalTtftMs: 0,
        generationCount: 0,
        totalGenerationMs: 0,
        throughputOutputTokens: 0,
      },
    };
    const snapshot = managedDiagnosticStatsToUsageSnapshot({
      ...diagnosticStats,
      statistics: {
        ...base,
        models: [
          {
            key: 'z'.repeat(64),
            name: 'idle-model',
            nameTruncated: false,
            metrics: zeroBucket,
          },
        ],
      },
    });
    expect(Object.keys(snapshot.models)).toEqual(['totals']);
    const totals = summarizeSessionUsage(snapshot);
    expect(totals.total).toBe(110);
    expect(resolvePrimaryOutputSpeed(snapshot, totals)?.speed).toBeCloseTo(
      10,
      5,
    );
  });
});
