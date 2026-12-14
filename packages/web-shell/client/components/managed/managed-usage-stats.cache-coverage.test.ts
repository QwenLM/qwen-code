/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { summarizeSessionUsage } from '../artifacts/tokenUsageTotals';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import type { ManagedDiagnosticStats } from './managed-agent-provider';
import {
  managedDiagnosticStatsToPanelSnapshot,
  managedDiagnosticStatsToUsageSnapshot,
} from './managed-usage-stats';

describe('Managed cache coverage projection', () => {
  const base = diagnosticStats.statistics!;
  const bucket = base.totals;
  const modelKey = 'a'.repeat(64);
  const labels = { aggregate: 'All models', overflow: 'Other models' };

  it('marks composer cacheHitUnknown on mixed-cache sessions so composer and panel agree', () => {
    const knownBucket = {
      ...bucket,
      requests: { ...bucket.requests, total: 2, success: 2, error: 0 },
      tokens: {
        prompt: 100_000,
        candidates: 10_000,
        total: 110_000,
        cached: 40_000,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 2,
        candidates: 2,
        total: 2,
        cached: 2,
        thoughts: 2,
      },
    };
    const unknownBucket = {
      ...bucket,
      requests: { ...bucket.requests, total: 2, success: 2, error: 0 },
      tokens: {
        prompt: 100_000,
        candidates: 5_000,
        total: 105_000,
        cached: 0,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 2,
        candidates: 2,
        total: 2,
        cached: 0,
        thoughts: 2,
      },
    };
    const mixed: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: {
          ...bucket,
          requests: { ...bucket.requests, total: 4, success: 4, error: 0 },
          tokens: {
            prompt: 200_000,
            candidates: 15_000,
            total: 215_000,
            cached: 40_000,
            thoughts: 0,
          },
          usageKnown: {
            prompt: 4,
            candidates: 4,
            total: 4,
            cached: 2,
            thoughts: 4,
          },
        },
        models: [
          {
            key: 'a'.repeat(64),
            displayName: 'model-known',
            displayNameTruncated: false,
            metrics: knownBucket,
          },
          {
            key: 'b'.repeat(64),
            displayName: 'model-unknown',
            displayNameTruncated: false,
            metrics: unknownBucket,
          },
        ],
      },
    };
    const composer = managedDiagnosticStatsToUsageSnapshot(mixed);
    expect(composer.cacheHitUnknown).toBe(true);
    const panel = managedDiagnosticStatsToPanelSnapshot(mixed, labels);
    expect(panel.models['a'.repeat(64)]?.cacheHitUnknown).toBeUndefined();
    expect(panel.models['b'.repeat(64)]?.cacheHitUnknown).toBe(true);
  });

  // usageKnown counts requests, so `cached: 1` on a two-request bucket means
  // one request reported cache and the other did not — not full coverage.
  function partialBucket(requests: number, cachedReports: number) {
    return {
      ...bucket,
      requests: {
        ...bucket.requests,
        total: requests,
        success: requests,
        error: 0,
      },
      tokens: {
        prompt: 100_000 * requests,
        candidates: 10_000 * requests,
        total: 110_000 * requests,
        cached: 40_000 * cachedReports,
        thoughts: 0,
      },
      usageKnown: {
        prompt: requests,
        candidates: requests,
        total: requests,
        cached: cachedReports,
        thoughts: requests,
      },
    };
  }

  it.each([
    { label: 'aggregate row', breakdown: false },
    { label: 'per-model row', breakdown: true },
  ])(
    'withholds the rate when only part of a $label reported cache',
    ({ breakdown }) => {
      const partial = partialBucket(2, 1);
      const stats: ManagedDiagnosticStats = {
        ...diagnosticStats,
        statistics: {
          ...base,
          totals: partial,
          models: breakdown
            ? [
                {
                  key: modelKey,
                  name: 'model-a',
                  nameTruncated: false,
                  metrics: partial,
                },
              ]
            : [],
          overflow: {
            ...bucket,
            requests: {
              total: 0,
              success: 0,
              error: 0,
              cancelled: 0,
              interrupted: 0,
            },
          },
          modelBreakdownOmitted: !breakdown,
        },
      };
      const rowKey = breakdown ? modelKey : 'totals';
      const panel = managedDiagnosticStatsToPanelSnapshot(stats, labels);
      expect(panel.models[rowKey]!.cacheHitUnknown).toBe(true);
      const totals = summarizeSessionUsage(panel);
      expect(totals.cachedKnownPrompt).toBe(0);
      expect(totals.prompt).toBe(200_000);
      expect(managedDiagnosticStatsToUsageSnapshot(stats).cacheHitUnknown).toBe(
        true,
      );
    },
  );

  it('withholds the rate when per-bucket gaps cancel out in the session totals', () => {
    // model-a reports prompt twice and cache once; model-b reports prompt once
    // and cache twice. The totals balance at 3/3, so only the per-bucket scan
    // can tell that neither model's ratio is exact.
    const short = partialBucket(2, 1);
    const over = {
      ...partialBucket(1, 1),
      requests: {
        total: 2,
        success: 2,
        error: 0,
        cancelled: 0,
        interrupted: 0,
      },
      tokens: {
        prompt: 100_000,
        candidates: 10_000,
        total: 110_000,
        cached: 70_000,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 1,
        candidates: 1,
        total: 1,
        cached: 2,
        thoughts: 1,
      },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: {
          ...bucket,
          requests: {
            total: 4,
            success: 4,
            error: 0,
            cancelled: 0,
            interrupted: 0,
          },
          tokens: {
            prompt: 300_000,
            candidates: 30_000,
            total: 330_000,
            cached: 110_000,
            thoughts: 0,
          },
          usageKnown: {
            prompt: 3,
            candidates: 3,
            total: 3,
            cached: 3,
            thoughts: 3,
          },
        },
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: short,
          },
          {
            key: 'b'.repeat(64),
            name: 'model-b',
            nameTruncated: false,
            metrics: over,
          },
        ],
      },
    };
    expect(managedDiagnosticStatsToUsageSnapshot(stats).cacheHitUnknown).toBe(
      true,
    );
    const panel = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(panel.models[modelKey]!.cacheHitUnknown).toBe(true);
    expect(panel.models['b'.repeat(64)]!.cacheHitUnknown).toBe(true);
    expect(summarizeSessionUsage(panel).cachedKnownPrompt).toBe(0);
  });

  it('withholds the rate when cache came from requests that reported no input', () => {
    // One request reported both fields, a second reported cache alone, so the
    // cached sum covers input the envelope never measured.
    const overReported = {
      ...partialBucket(1, 1),
      requests: {
        total: 2,
        success: 2,
        error: 0,
        cancelled: 0,
        interrupted: 0,
      },
      tokens: {
        prompt: 100_000,
        candidates: 10_000,
        total: 110_000,
        cached: 70_000,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 1,
        candidates: 1,
        total: 1,
        cached: 2,
        thoughts: 1,
      },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: overReported,
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: overReported,
          },
        ],
      },
    };
    const panel = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(panel.models[modelKey]!.cacheHitUnknown).toBe(true);
    expect(summarizeSessionUsage(panel).cachedKnownPrompt).toBe(0);
    expect(managedDiagnosticStatsToUsageSnapshot(stats).cacheHitUnknown).toBe(
      true,
    );
  });

  it('withholds the rate for a model whose requests all failed without usage', () => {
    // Equal zero counts are not coverage: nothing measured this model's input,
    // so its row has no rate even though the session's measured model does.
    const measured = partialBucket(2, 2);
    const failedOnly = {
      ...bucket,
      requests: {
        total: 2,
        success: 0,
        error: 2,
        cancelled: 0,
        interrupted: 0,
      },
      tokens: {
        prompt: 0,
        candidates: 0,
        total: 0,
        cached: 0,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 0,
        candidates: 0,
        total: 0,
        cached: 0,
        thoughts: 0,
      },
      failures: { http: 2, transport: 0, timeout: 0, other: 0 },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: {
          ...bucket,
          requests: {
            total: 4,
            success: 2,
            error: 2,
            cancelled: 0,
            interrupted: 0,
          },
          tokens: measured.tokens,
          usageKnown: measured.usageKnown,
        },
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: measured,
          },
          {
            key: 'b'.repeat(64),
            name: 'model-b',
            nameTruncated: false,
            metrics: failedOnly,
          },
        ],
      },
    };
    const panel = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(panel.models['b'.repeat(64)]!.cacheHitUnknown).toBe(true);
    expect(panel.models[modelKey]!.cacheHitUnknown).toBeUndefined();
    const totals = summarizeSessionUsage(panel);
    expect(totals.cachedKnownPrompt).toBe(200_000);
    expect(totals.cached).toBe(80_000);
    expect(managedDiagnosticStatsToUsageSnapshot(stats).cacheHitUnknown).toBe(
      false,
    );
  });

  it('certifies against the prompt-reporting population, not the total-reporting one', () => {
    // Both requests reported prompt and cache; only the second carried
    // totalTokenCount, so usageKnown.total trails the population the ratio
    // divides by. Reading total here would withhold an exact rate.
    const uneven = {
      ...partialBucket(2, 2),
      tokens: {
        prompt: 200_000,
        candidates: 0,
        total: 220_000,
        cached: 80_000,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 2,
        candidates: 0,
        total: 1,
        cached: 2,
        thoughts: 0,
      },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: uneven,
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: uneven,
          },
        ],
      },
    };
    const panel = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(panel.models[modelKey]!.cacheHitUnknown).toBeUndefined();
    const totals = summarizeSessionUsage(panel);
    expect(totals.cachedKnownPrompt).toBe(200_000);
    expect(totals.cached).toBe(80_000);
    expect(managedDiagnosticStatsToUsageSnapshot(stats).cacheHitUnknown).toBe(
      false,
    );
  });

  it('keeps the rate when every prompt-reporting request also reported cache', () => {
    // Three successes reported both fields; a fourth request failed without
    // usage, so requests.total exceeds both counts while the ratio stays exact.
    const complete = {
      ...partialBucket(3, 3),
      requests: {
        total: 4,
        success: 3,
        error: 1,
        cancelled: 0,
        interrupted: 0,
      },
      failures: { http: 1, transport: 0, timeout: 0, other: 0 },
    };
    const stats: ManagedDiagnosticStats = {
      ...diagnosticStats,
      statistics: {
        ...base,
        totals: complete,
        models: [
          {
            key: modelKey,
            name: 'model-a',
            nameTruncated: false,
            metrics: complete,
          },
        ],
      },
    };
    const panel = managedDiagnosticStatsToPanelSnapshot(stats, labels);
    expect(panel.models[modelKey]!.cacheHitUnknown).toBeUndefined();
    const totals = summarizeSessionUsage(panel);
    expect(totals.cachedKnownPrompt).toBe(300_000);
    expect(totals.cached).toBe(120_000);
    expect(managedDiagnosticStatsToUsageSnapshot(stats).cacheHitUnknown).toBe(
      false,
    );
  });
});
