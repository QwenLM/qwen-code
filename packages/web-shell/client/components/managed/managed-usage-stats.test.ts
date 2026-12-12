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
import { activityStatistics } from './managed-activity.test-fixtures';
import {
  managedDiagnosticStatsToUsageSnapshot,
  managedDiagnosticsToUsagePanelSnapshot,
} from './managed-usage-stats';

describe('managedDiagnosticsToUsagePanelSnapshot', () => {
  const t = (key: string) => key;
  const snapshot = diagnosticStats.statistics!;
  const bucket = snapshot.totals;
  const activity = activityStatistics.statistics!;
  const header = {
    scope: 'subtree',
    availability: 'partial',
    coverageReasons: ['child_session_unavailable'],
    childSessionsIncluded: 1,
    childSessionsOmitted: 1,
    truncated: true,
  } as const;
  it('uses subtree totals once and matches recent samples by model key, including overflow', () => {
    const sample = {
      executionId: 'req',
      source: 'main',
      modelKey: snapshot.models[0]!.key,
      at: 100,
      outcome: 'success',
      durationMs: 1000,
      ttftMs: 100,
      generationMs: 900,
      outputTokens: 10,
      failureKind: null,
      statusCode: null,
      backoffRetryOrdinal: 0,
    } as const;
    const result = managedDiagnosticsToUsagePanelSnapshot(
      {
        ...diagnosticStats,
        rollup: {
          ...header,
          coverageReasons: [],
          statistics: {
            ...snapshot,
            totals: { ...bucket, tokens: { ...bucket.tokens, total: 220 } },
            overflow: {
              ...bucket,
              requests: { ...bucket.requests, success: 0, error: 1 },
              failures: { ...bucket.failures, http: 1 },
            },
            recent: [
              sample,
              {
                ...sample,
                executionId: 'req2',
                modelKey: 'unknown',
                at: 110,
                outcome: 'error',
                failureKind: 'http',
                statusCode: 429,
              },
            ],
            samplesTruncated: true,
          },
          sources: [
            {
              id: 'child',
              taskId: 'task',
              name: 'research',
              type: 'child_agent',
              depth: 1,
              sessionId: 'child',
              availability: 'available',
              tokens: bucket.tokens,
              usageKnown: bucket.usageKnown,
              latencyMs: 1000,
            },
          ],
        },
      },
      undefined,
      t,
    );
    expect(summarizeSessionUsage(result).total).toBe(220);
    expect(result.mainTokens?.total).toBe(110);
    expect(result.sources).toMatchObject([
      { id: 'child', name: 'research', tokens: { total: 110 } },
    ]);
    expect(result.models['model-a']?.timingSamples).toEqual([
      { at: 100, ttftMs: 100, generationMs: 900, outputTokens: 10 },
    ]);
    expect(result.models['tokenUsage.otherModels']?.failures).toEqual({
      byKind: { http: 1 },
      recent: [{ at: 110, kind: '429' }],
    });
    expect(result.notices).toEqual(
      expect.arrayContaining([
        'tokenUsage.omittedChildren',
        'tokenUsage.partial',
        'tokenUsage.recentOnly',
      ]),
    );
  });
  it('keeps totals without treating missing child input as output or a cache denominator', () => {
    const metrics = {
      ...bucket,
      requests: { ...bucket.requests, total: 2, success: 2 },
      tokens: { ...bucket.tokens, total: 220, candidates: 20 },
      usageKnown: { ...bucket.usageKnown, total: 2, candidates: 2 },
    };
    const result = managedDiagnosticsToUsagePanelSnapshot(
      {
        ...diagnosticStats,
        statistics: null,
        rollup: {
          ...header,
          coverageReasons: [],
          statistics: {
            ...snapshot,
            totals: metrics,
            models: [{ ...snapshot.models[0]!, metrics }],
          },
          sources: [
            {
              id: 'child',
              taskId: 'task',
              name: 'research',
              type: 'child_agent',
              depth: 1,
              sessionId: 'child',
              availability: 'available',
              tokens: metrics.tokens,
              usageKnown: metrics.usageKnown,
              latencyMs: 2000,
            },
          ],
        },
      },
      undefined,
      t,
    );
    expect(summarizeSessionUsage(result).total).toBe(220);
    const partial = {
      tokens: { splitUnknown: true, total: 220 },
      cacheHitUnknown: true,
    };
    expect(result.models['model-a']).toMatchObject(partial);
    expect(result.sources).toMatchObject([partial]);
  });

  it.each([
    [2, 2, 2, false, false],
    [3, 3, 2, true, true],
    [3, 2, 2, true, true],
    [2, 2, 1, false, true],
  ] as const)(
    'requires subtree coverage for child breakdowns (%i requests, %i successes, %i totals)',
    (total, success, totals, unknown, splitUnknown) => {
      const metrics = {
        ...bucket,
        requests: {
          ...bucket.requests,
          total,
          success,
          error: total - success,
        },
        usageKnown: {
          prompt: 2,
          candidates: 2,
          total: totals,
          cached: 2,
          thoughts: 1,
        },
        tokens: {
          prompt: 200,
          candidates: 20,
          total: totals * 110,
          cached: 40,
          thoughts: 0,
        },
      };
      const result = managedDiagnosticsToUsagePanelSnapshot(
        {
          ...diagnosticStats,
          rollup: {
            ...header,
            availability: 'available',
            coverageReasons: [],
            childSessionsOmitted: 0,
            truncated: false,
            statistics: {
              ...snapshot,
              totals: metrics,
              models: [{ ...snapshot.models[0]!, metrics }],
            },
            sources: [
              {
                id: 'child',
                taskId: 'task',
                name: 'research',
                type: 'child_agent',
                depth: 1,
                sessionId: 'child',
                availability: 'available',
                tokens: bucket.tokens,
                usageKnown: { ...bucket.usageKnown, thoughts: 1 },
                latencyMs: 1000,
              },
            ],
          },
        },
        undefined,
        t,
      );
      expect(result.sources).toMatchObject([
        {
          cacheHitUnknown: unknown,
          tokens: { splitUnknown, thoughtsUnknown: true },
        },
      ]);
      expect(result.cacheHitUnknown).toBe(unknown);
      expect(result.models['model-a']?.cacheHitUnknown).toBe(unknown);
    },
  );

  it('does not subtract input from a different failed request’s total', () => {
    const metrics = {
      ...bucket,
      requests: { ...bucket.requests, total: 2, success: 1, error: 1 },
      tokens: {
        prompt: 100,
        candidates: 0,
        total: 150,
        cached: 0,
        thoughts: 0,
      },
      usageKnown: {
        prompt: 1,
        candidates: 0,
        total: 1,
        cached: 0,
        thoughts: 0,
      },
    };
    const stats = {
      ...diagnosticStats,
      statistics: {
        ...snapshot,
        totals: metrics,
        models: [{ ...snapshot.models[0]!, metrics }],
      },
    };
    const panel = managedDiagnosticsToUsagePanelSnapshot(stats, undefined, t);
    const partial = { total: 150, splitUnknown: true };
    expect(panel.mainTokens).toMatchObject(partial);
    expect(panel.models['model-a']?.tokens).toMatchObject(partial);
    expect(
      managedDiagnosticStatsToUsageSnapshot(stats).models.totals?.tokens,
    ).toMatchObject(partial);
  });

  it('does not count reasoning twice when only output was reported', () => {
    const metrics = {
      ...bucket,
      usageKnown: {
        prompt: 0,
        candidates: 1,
        total: 0,
        cached: 0,
        thoughts: 1,
      },
      tokens: { prompt: 0, candidates: 100, total: 0, cached: 0, thoughts: 30 },
    };
    const stats = {
      ...diagnosticStats,
      statistics: {
        ...snapshot,
        totals: metrics,
        models: [{ ...snapshot.models[0]!, metrics }],
      },
    };
    const panel = managedDiagnosticsToUsagePanelSnapshot(stats, undefined, t);
    expect(summarizeSessionUsage(panel).total).toBe(100);
    expect(panel.mainTokens?.total).toBe(100);
  });

  it.each([
    // prompt, candidates, total, cached, splitUnknown, cacheHitUnknown
    [1, 2, 2, 1, true, true],
    [1, 2, 2, 2, true, true],
    [2, 2, 2, 1, false, true],
    [2, 2, 1, 2, true, false],
    [2, 1, 0, 2, true, false],
    [2, 2, 0, 2, false, false],
    [1, 1, 1, 1, true, true],
  ] as const)(
    'checks input/output and cache coverage independently (%i/%i/%i/%i)',
    (prompt, candidates, total, cached, splitUnknown, cacheHitUnknown) => {
      const metrics = {
        ...bucket,
        requests: { ...bucket.requests, total: 2, success: 2 },
        usageKnown: { prompt, candidates, total, cached, thoughts: 1 },
        tokens: {
          prompt: prompt * 100,
          candidates: candidates * 10,
          total: total * 110,
          cached: cached * 20,
          thoughts: 0,
        },
      };
      const stats = {
        ...diagnosticStats,
        statistics: {
          ...snapshot,
          totals: metrics,
          models: [{ ...snapshot.models[0]!, metrics }],
        },
      };
      const result = managedDiagnosticsToUsagePanelSnapshot(
        stats,
        activityStatistics,
        t,
      );
      expect(result.mainTokens).toMatchObject({
        splitUnknown,
        thoughtsUnknown: true,
      });
      expect(result.models['model-a']).toMatchObject({
        tokens: { splitUnknown },
        cacheHitUnknown,
      });
      expect(result.cacheHitUnknown).toBe(cacheHitUnknown);
      expect(managedDiagnosticStatsToUsageSnapshot(stats).cacheHitUnknown).toBe(
        cacheHitUnknown,
      );
      if (splitUnknown) expect(result.notices).toContain('tokenUsage.partial');
      else expect(summarizeSessionUsage(result).output).toBe(20);
    },
  );

  it.each(['partial', 'available'] as const)(
    'distinguishes an empty %s activity rollup from missing measurements',
    (availability) => {
      const rebuilding = availability === 'partial';
      const coverageReasons = rebuilding ? ['rebuilding'] : [];
      const result = managedDiagnosticsToUsagePanelSnapshot(
        diagnosticStats,
        {
          ...activityStatistics,
          availability,
          coverageReasons,
          statistics: rebuilding ? null : activity,
          rollup: {
            scope: 'subtree',
            availability,
            coverageReasons,
            childSessionsIncluded: 0,
            childSessionsOmitted: 0,
            truncated: false,
            tools: [],
            totalCalls: '0',
            totalSuccess: '0',
            totalFail: '0',
            totalDurationMs: '0',
            totalAttributedMs: '0',
            totalOverlapMs: '0',
          },
        },
        t,
      );
      expect(result.tools.byName).toEqual(rebuilding ? undefined : {});
      expect(!!result.tools.timingIncomplete).toBe(rebuilding);
      expect(result.notices?.includes('tokenUsage.incompleteTiming')).toBe(
        rebuilding,
      );
    },
  );
  it('uses rollup timing and does not lose colliding tool labels or otherTools', () => {
    const tool = {
      key: 'hosted:agent',
      name: 'agent',
      count: '2',
      success: '1',
      fail: '1',
      durationMs: '1200',
      measuredCount: '1',
      attributedMs: '200',
      overlapMs: '700',
      timingComplete: false,
    };
    const result = managedDiagnosticsToUsagePanelSnapshot(
      diagnosticStats,
      {
        ...activityStatistics,
        rollup: {
          ...header,
          coverageReasons: [],
          tools: [tool, { ...tool, key: 'mcp:agent' }],
          otherTools: { ...tool, key: 'other' },
          totalCalls: '6',
          totalSuccess: '3',
          totalFail: '3',
          totalDurationMs: '3600',
          totalAttributedMs: '600',
          totalOverlapMs: '2100',
        },
      },
      t,
    );
    expect(result.tools).toMatchObject({
      totalCalls: 6,
      totalSuccess: 3,
      totalFail: 3,
      totalDurationMs: 3600,
      timingIncomplete: true,
    });
    expect(Object.keys(result.tools.byName!)).toEqual([
      'agent',
      'agent (2)',
      'tokenUsage.otherTools',
    ]);
    expect(result.tools.byName!.agent).toMatchObject({
      measuredCount: 1,
      timing: { attributedMs: 200, overlapMs: 700 },
    });
    expect(result.notices).toContain('tokenUsage.incompleteTiming');
  });
  it.each(['unknown', 'running', 'not_started'] as const)(
    'checks timing coverage for a legacy %s call',
    (state) => {
      const result = managedDiagnosticsToUsagePanelSnapshot(
        diagnosticStats,
        {
          ...activityStatistics,
          statistics: {
            ...activity,
            toolBuckets: [],
            otherTools: {
              ...activity.tools,
              execution: {
                ...activity.tools.execution,
                success: 0,
                [state]: 1,
              },
            },
          },
        },
        t,
      );
      expect(!!result.tools.timingIncomplete).toBe(state !== 'not_started');
    },
  );
  it('keeps legacy calls without inventing measurements and counts admission failures', () => {
    const result = managedDiagnosticsToUsagePanelSnapshot(
      {
        ...diagnosticStats,
        statistics: { ...snapshot, models: [], modelBreakdownOmitted: true },
      },
      {
        ...activityStatistics,
        statistics: {
          ...activity,
          otherTools: {
            ...activity.tools,
            requested: 3,
            admission: { ...activity.tools.admission, denied: 1, invalid: 1 },
            timing: {
              executionDurationMs: '500',
              executionDurationSamples: '1',
              attributedMs: '500',
              overlapMs: '0',
            },
          },
        },
      },
      t,
    );
    expect(result.tools.byName?.read_file).toMatchObject({
      measuredCount: 0,
      count: 1,
    });
    expect(result.tools.byName?.['tokenUsage.otherTools']).toMatchObject({
      count: 3,
      fail: 2,
      measuredCount: 1,
      durationMs: 500,
    });
    expect(result.models['tokenUsage.otherModels']?.tokens.total).toBe(110);
    expect(result.notices).toContain('tokenUsage.selfOnly');
    expect(result.toolTimeNote).toBe('executionOnly');
  });
  it('ignores activity from another session and suppresses unknown cache and reasoning', () => {
    const metrics = {
      ...bucket,
      usageKnown: { ...bucket.usageKnown, cached: 0 },
    };
    const result = managedDiagnosticsToUsagePanelSnapshot(
      {
        ...diagnosticStats,
        statistics: {
          ...snapshot,
          totals: metrics,
          models: [{ ...snapshot.models[0]!, metrics }],
        },
      },
      { ...activityStatistics, sessionId: 'other' },
      t,
    );
    expect(result.tools.byName).toBeUndefined();
    expect(result.cacheHitUnknown).toBe(true);
    expect(result.models['model-a']).toMatchObject({
      cacheHitUnknown: true,
      tokens: { thoughtsUnknown: true, cached: 0 },
    });
  });
});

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
