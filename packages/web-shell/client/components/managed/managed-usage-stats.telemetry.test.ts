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
import type { ManagedDiagnosticStats } from './managed-agent-provider';
import {
  managedBucketOutputSpeed,
  managedDiagnosticStatsToPanelSnapshot,
  managedDiagnosticStatsToUsageSnapshot,
} from './managed-usage-stats';

const MODEL_KEY = 'a'.repeat(64);

function makeStats(
  overrides: Partial<ManagedDiagnosticStats> = {},
): ManagedDiagnosticStats {
  return {
    schemaVersion: 1,
    sessionId: 's1',
    readRevision: '10',
    sourceSequence: '10',
    availability: 'available',
    coverageReasons: [],
    statistics: null,
    ...overrides,
  };
}

function makeV2Bucket(overrides: {
  requests?: number;
  ttftCount?: number;
  totalTtftMs?: number;
  generationCount?: number;
  totalGenerationMs?: number;
  throughputOutputTokens?: number;
  totalTimedGenerationMs?: number;
  totalOutputSpeedTokens?: number;
  totalOutputSpeedDurationMs?: number;
}) {
  const requests = overrides.requests ?? 10;
  return {
    requests: {
      total: requests,
      success: requests,
      error: 0,
      cancelled: 0,
      interrupted: 0,
    },
    tokens: {
      prompt: requests * 1_000,
      candidates: overrides.totalOutputSpeedTokens ?? 2_000,
      total: requests * 1_000 + (overrides.totalOutputSpeedTokens ?? 2_000),
      cached: requests * 500,
      thoughts: 0,
    },
    usageKnown: {
      prompt: requests,
      candidates: requests,
      total: requests,
      cached: requests,
      thoughts: requests,
    },
    latencyMs: overrides.totalOutputSpeedDurationMs ?? 20_000,
    timing: {
      ttftCount: overrides.ttftCount ?? requests,
      totalTtftMs: overrides.totalTtftMs ?? 4_000,
      generationCount: overrides.generationCount ?? 6,
      totalGenerationMs: overrides.totalGenerationMs ?? 12_000,
      throughputOutputTokens: overrides.throughputOutputTokens ?? 1_500,
      totalTimedGenerationMs: overrides.totalTimedGenerationMs ?? 16_000,
      totalOutputSpeedTokens: overrides.totalOutputSpeedTokens ?? 2_000,
      totalOutputSpeedDurationMs:
        overrides.totalOutputSpeedDurationMs ?? 20_000,
    },
    failures: { http: 0, transport: 0, timeout: 0, other: 0 },
    backoffRetries: 0,
  };
}

describe('managed-usage-stats v2 output speed and promptCount', () => {
  it('uses v2 bucket output speed accumulators even when recent samples are truncated', () => {
    const bucket = makeV2Bucket({
      requests: 40,
      ttftCount: 40,
      totalTtftMs: 9_000,
      generationCount: 25,
      totalGenerationMs: 36_000,
      throughputOutputTokens: 7_200,
      totalTimedGenerationMs: 41_000,
      totalOutputSpeedTokens: 9_000,
      totalOutputSpeedDurationMs: 50_000,
    });
    const stats = makeStats({
      promptCount: 12,
      statistics: {
        version: 2,
        snapshotRevision: 40,
        observedAt: 1_766_000_040_000,
        coverage: { gaps: [] },
        totals: bucket,
        sources: {
          main: bucket,
          hook: makeV2Bucket({
            requests: 0,
            ttftCount: 0,
            totalTtftMs: 0,
            generationCount: 0,
            totalGenerationMs: 0,
            throughputOutputTokens: 0,
            totalTimedGenerationMs: 0,
            totalOutputSpeedTokens: 0,
            totalOutputSpeedDurationMs: 0,
          }),
          compression: makeV2Bucket({
            requests: 0,
            ttftCount: 0,
            totalTtftMs: 0,
            generationCount: 0,
            totalGenerationMs: 0,
            throughputOutputTokens: 0,
            totalTimedGenerationMs: 0,
            totalOutputSpeedTokens: 0,
            totalOutputSpeedDurationMs: 0,
          }),
        },
        models: [
          {
            key: MODEL_KEY,
            name: 'qwen3.8-max',
            nameTruncated: false,
            metrics: bucket,
          },
        ],
        overflow: makeV2Bucket({
          requests: 0,
          ttftCount: 0,
          totalTtftMs: 0,
          generationCount: 0,
          totalGenerationMs: 0,
          throughputOutputTokens: 0,
          totalTimedGenerationMs: 0,
          totalOutputSpeedTokens: 0,
          totalOutputSpeedDurationMs: 0,
        }),
        recent: [],
        modelBreakdownOmitted: false,
        samplesTruncated: true,
      },
    } as Partial<ManagedDiagnosticStats>);

    const composer = managedDiagnosticStatsToUsageSnapshot(stats);
    const panel = managedDiagnosticStatsToPanelSnapshot(stats);
    expect(composer.promptCount).toBe(12);
    expect(panel.promptCount).toBe(12);

    const totals = summarizeSessionUsage(panel);
    expect(totals.generation.totalTimedGenerationDurationMs).toBe(41_000);
    expect(totals.generation.totalOutputSpeedTokens).toBe(9_000);
    expect(totals.generation.totalOutputSpeedDurationMs).toBe(50_000);
    // Effective output speed comes directly from v2 totals (9000 / 50s = 180 tok/s),
    // not the v1 >=100ms generation-only fallback (7200 / 36s = 200 tok/s).
    expect(outputSpeed(totals.generation)).toBeCloseTo(180, 5);
    expect(managedBucketOutputSpeed(bucket, [], () => true, true)).toBeCloseTo(
      180,
      5,
    );
  });

  it('keeps v1 heuristic fallback intact when v2 timing fields are absent', () => {
    const base = makeV2Bucket({
      requests: 30,
      ttftCount: 30,
      totalTtftMs: 3_000,
      generationCount: 20,
      totalGenerationMs: 10_000,
      throughputOutputTokens: 2_500,
    });
    const {
      totalTimedGenerationMs: _a,
      totalOutputSpeedTokens: _b,
      totalOutputSpeedDurationMs: _c,
      ...v1Timing
    } = base.timing;
    const v1Bucket = { ...base, timing: v1Timing };

    // Truncated v1 with ttftCount !== generationCount falls back to generation-only speed.
    expect(
      managedBucketOutputSpeed(v1Bucket, [], () => true, true),
    ).toBeCloseTo(250, 5);
  });

  it('preserves authoritative promptCount across zero-request and missing-usage envelopes', () => {
    const zeroStats = makeStats({
      availability: 'not_recorded',
      promptCount: 4,
      statistics: null,
    } as Partial<ManagedDiagnosticStats>);
    expect(managedDiagnosticStatsToUsageSnapshot(zeroStats).promptCount).toBe(
      4,
    );
    expect(managedDiagnosticStatsToPanelSnapshot(zeroStats)).toMatchObject({
      promptCount: 4,
      unavailable: true,
    });

    const zeroBucket = makeV2Bucket({
      requests: 1,
      ttftCount: 0,
      totalTtftMs: 0,
      generationCount: 0,
      totalGenerationMs: 0,
      throughputOutputTokens: 0,
      totalTimedGenerationMs: 0,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
    });
    zeroBucket.usageKnown = {
      prompt: 0,
      candidates: 0,
      total: 0,
      cached: 0,
      thoughts: 0,
    };
    const noUsage = makeStats({
      promptCount: 2,
      statistics: {
        version: 2,
        snapshotRevision: 1,
        observedAt: 1_766_000_000_000,
        coverage: { gaps: ['missing_usage'] },
        totals: zeroBucket,
        sources: {
          main: zeroBucket,
          hook: zeroBucket,
          compression: zeroBucket,
        },
        models: [],
        overflow: zeroBucket,
        recent: [],
        modelBreakdownOmitted: false,
        samplesTruncated: false,
      },
    } as Partial<ManagedDiagnosticStats>);
    expect(managedDiagnosticStatsToUsageSnapshot(noUsage)).toEqual({
      sessionId: 's1',
      promptCount: 2,
      models: {},
    });
    expect(managedDiagnosticStatsToPanelSnapshot(noUsage).promptCount).toBe(2);
  });

  it('rejects negative or non-integer promptCount values defensively', () => {
    for (const bad of [-1, 1.5, Number.NaN, undefined]) {
      const stats = makeStats({
        promptCount: bad as number | undefined,
      } as Partial<ManagedDiagnosticStats>);
      expect(managedDiagnosticStatsToUsageSnapshot(stats).promptCount).toBe(0);
      expect(managedDiagnosticStatsToPanelSnapshot(stats).promptCount).toBe(0);
    }
  });
});
