/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  addModelStatisticsGap,
  boundManagedCommittedContext,
  boundManagedModelStatistics,
  createManagedModelStatistics,
  MANAGED_MODEL_STATISTICS_KINDS,
  type ManagedModelStatistics,
  parseManagedStatisticsEnvelope,
  recordManagedModelObservation,
  upgradeManagedModelStatisticsToV2,
  validateManagedStatisticsEnvelope,
} from './managed-model-statistics.js';
import type { ModelInvocationObservation } from '../telemetry/model-observation.js';
import { setGenAiUsageProvenance } from '../telemetry/gen-ai-usage.js';

const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-model-statistics-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  valid: Array<{ name: string; kind: string; body: unknown }>;
  invalid: Array<{ name: string; kind: string; body: unknown }>;
};

const fixturesV2 = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-model-statistics-v2.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  valid: Array<{ name: string; kind: string; body: unknown }>;
  invalid: Array<{ name: string; kind: string; body: unknown }>;
};

const observation = (
  fields: Partial<ModelInvocationObservation> = {},
): ModelInvocationObservation => ({
  executionId: randomUUID(),
  source: 'main',
  model: 'qwen-test',
  at: 10,
  outcome: 'success',
  durationMs: 200,
  failureKind: null,
  statusCode: null,
  backoffRetryOrdinal: 0,
  ...fields,
});

describe('bounded Managed model statistics', () => {
  it.each(fixtures.valid)('accepts shared $name', ({ kind, body }) => {
    expect(() => validateManagedStatisticsEnvelope(kind, body)).not.toThrow();
    expect(parseManagedStatisticsEnvelope(kind, body)).toEqual(body);
  });
  it.each(fixtures.invalid)('rejects shared $name', ({ kind, body }) => {
    expect(() => validateManagedStatisticsEnvelope(kind, body)).toThrow();
    expect(() => parseManagedStatisticsEnvelope(kind, body)).toThrow();
  });
  it.each(fixturesV2.valid)('accepts shared v2 $name', ({ kind, body }) => {
    expect(parseManagedStatisticsEnvelope(kind, body)).toEqual(body);
  });
  it.each(fixturesV2.invalid)('rejects shared v2 $name', ({ kind, body }) => {
    expect(() => parseManagedStatisticsEnvelope(kind, body)).toThrow();
  });

  it('returns copies that share no object with their input', () => {
    const { kind, body } = fixtures.valid.find(
      ({ name }) => name === 'main-zero',
    )!;
    const original = structuredClone(body);
    const parsed = parseManagedStatisticsEnvelope(kind, body);
    const statistics = boundManagedModelStatistics(parsed.statistics);
    const context = boundManagedCommittedContext(parsed.context!);
    statistics.totals.requests.total = 7;
    context.breakdown.messages = 7;
    expect(parsed).toEqual(original);
    parsed.statistics.totals.requests.total = 7;
    parsed.context!.breakdown.messages = 7;
    expect(body).toEqual(original);
  });

  it.each([-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid raw budget values %s',
    (value) => {
      const statistics = createManagedModelStatistics();
      statistics.snapshotRevision = 1;
      const budget = {
        sessionId: 'session-1',
        promptId: 'turn-1',
        budget: 5000,
        outputTokensAtTurnStart: 0,
      };
      const body = { version: 1, statistics, budget, context: null };
      statistics.rawOutputTokensTotal = value;
      expect(() =>
        parseManagedStatisticsEnvelope('managed-session-model-stats', body),
      ).toThrow('rawOutputTokensTotal');
      statistics.rawOutputTokensTotal = 0;
      budget.outputTokensAtTurnStart = value;
      expect(() =>
        parseManagedStatisticsEnvelope('managed-session-model-stats', body),
      ).toThrow('outputTokensAtTurnStart');
    },
  );

  it('keeps normalized counters and revisions integral with fractional raw usage', () => {
    const statistics = createManagedModelStatistics();
    statistics.snapshotRevision = 1;
    statistics.rawOutputTokensTotal = 38.25;
    const body = { version: 1, statistics, budget: null, context: null };
    statistics.totals.tokens.candidates = 11.25;
    expect(() =>
      parseManagedStatisticsEnvelope('managed-session-model-stats', body),
    ).toThrow('tokens.candidates');
    statistics.totals.tokens.candidates = 0;
    statistics.snapshotRevision = 1.5;
    expect(() =>
      parseManagedStatisticsEnvelope('managed-session-model-stats', body),
    ).toThrow('snapshotRevision');
  });

  it('counts invocations independently of business parsing, and preserves unknown token fields', () => {
    const statistics = createManagedModelStatistics();
    recordManagedModelObservation(
      statistics,
      observation({
        source: 'hook',
        usage: { promptTokenCount: 10, candidatesTokenCount: 4 },
        ttftMs: 20,
        generationMs: 120,
      }),
    );
    recordManagedModelObservation(
      statistics,
      observation({
        source: 'compression',
        outcome: 'error',
        failureKind: 'http',
        statusCode: 429,
        backoffRetryOrdinal: 2,
      }),
    );
    expect(statistics.totals.requests).toEqual({
      total: 2,
      success: 1,
      error: 1,
      cancelled: 0,
      interrupted: 0,
    });
    expect(statistics.sources.hook.requests.success).toBe(1);
    expect(statistics.sources.compression.backoffRetries).toBe(1);
    expect(statistics.totals.usageKnown).toEqual({
      prompt: 1,
      candidates: 1,
      total: 1,
      cached: 0,
      thoughts: 0,
    });
    expect(statistics.totals.tokens.total).toBe(14);
    expect(statistics.totals.timing.throughputOutputTokens).toBe(4);
    expect(statistics.coverage.gaps).toContain('missing_usage');
  });

  it('keeps 16 model buckets, one overflow and 20 samples over a long session', () => {
    const statistics = createManagedModelStatistics();
    for (let i = 0; i < 1000; i++)
      recordManagedModelObservation(
        statistics,
        observation({ model: `model-${i}` + '界'.repeat(200), at: i }),
      );
    const bounded = boundManagedModelStatistics(statistics);
    expect(bounded.models).toHaveLength(16);
    expect(
      bounded.models.every((model) => Buffer.byteLength(model.name!) <= 128),
    ).toBe(true);
    expect(bounded.overflow.requests.total).toBe(984);
    expect(bounded.recent).toHaveLength(20);
    expect(bounded.samplesTruncated).toBe(true);
    expect(bounded.totals.requests.total).toBe(1000);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(
      40 * 1024,
    );
  });

  it.each([
    { authType: 'gemini-api-key', candidates: 10, expected: 30 },
    { authType: 'openai', candidates: 30, expected: 30 },
  ])(
    'counts reasoning once for $authType without changing raw budget counters',
    ({ authType, candidates, expected }) => {
      const statistics = createManagedModelStatistics();
      recordManagedModelObservation(
        statistics,
        observation({
          authType,
          usage: {
            promptTokenCount: 100,
            candidatesTokenCount: candidates,
            thoughtsTokenCount: 20,
            totalTokenCount: 130,
          },
          generationMs: 200,
        }),
      );
      expect(statistics.totals.tokens.candidates).toBe(expected);
      expect(statistics.totals.tokens.total).toBe(130);
      expect(statistics.recent[0].outputTokens).toBe(expected);
      expect(statistics.totals.timing.throughputOutputTokens).toBe(expected);
      expect(statistics.rawOutputTokensTotal).toBe(0);
      expect(statistics.totals.usageKnown.cached).toBe(0);
    },
  );

  it('keeps missing output unknown when only total and reasoning are reported', () => {
    const statistics = createManagedModelStatistics();
    recordManagedModelObservation(
      statistics,
      observation({
        usage: {
          totalTokenCount: 130,
          promptTokenCount: 100,
          thoughtsTokenCount: 20,
        },
      }),
    );
    expect(statistics.totals.usageKnown.candidates).toBe(0);
    expect(statistics.recent[0].outputTokens).toBeNull();
  });

  it('does not turn cached input into a known complete prompt count', () => {
    const statistics = createManagedModelStatistics();
    recordManagedModelObservation(
      statistics,
      observation({
        usage: {
          cachedContentTokenCount: 100,
          candidatesTokenCount: 10,
          thoughtsTokenCount: 0,
        },
      }),
    );
    expect(statistics.totals.usageKnown.prompt).toBe(0);
    expect(statistics.totals.usageKnown.total).toBe(0);
    expect(statistics.totals.tokens.prompt).toBe(0);
    expect(statistics.totals.tokens.cached).toBe(100);
  });

  it('retains gaps and aggregate counters under overflow and bounded degradation', () => {
    const statistics = createManagedModelStatistics();
    addModelStatisticsGap(statistics, 'unclosed_turn');
    for (let i = 0; i < 16; i++)
      recordManagedModelObservation(
        statistics,
        observation({
          model: '界'.repeat(100) + i,
          durationMs: Number.MAX_SAFE_INTEGER,
          usage: {
            promptTokenCount: Number.MAX_SAFE_INTEGER,
            candidatesTokenCount: Number.MAX_SAFE_INTEGER,
            cachedContentTokenCount: Number.MAX_SAFE_INTEGER,
            thoughtsTokenCount: Number.MAX_SAFE_INTEGER,
          },
        }),
      );
    recordManagedModelObservation(statistics, observation());
    const bounded = boundManagedModelStatistics(statistics);
    expect(bounded.coverage.gaps).toEqual([
      'unclosed_turn',
      'missing_usage',
      'counter_overflow',
    ]);
    expect(bounded.totals.tokens.prompt).toBe(Number.MAX_SAFE_INTEGER);
    expect(bounded.totals.requests.total).toBe(17);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(
      40 * 1024,
    );
  });

  it('accumulates v2 full-window output speed and enriched per-request sample fields', () => {
    const statistics = createManagedModelStatistics();
    recordManagedModelObservation(
      statistics,
      observation({
        startedAt: 1000,
        at: 3450,
        durationMs: 2450,
        ttftMs: 420,
        generationMs: 2030,
        firstVisibleOffsetMs: 460,
        usage: {
          promptTokenCount: 18420,
          candidatesTokenCount: 612,
          totalTokenCount: 19032,
          cachedContentTokenCount: 14200,
          thoughtsTokenCount: 180,
        },
      }),
      { turnId: 'turn-42', attemptId: 'attempt-9' },
    );
    expect(statistics.version).toBe(2);
    expect(statistics.totals.timing).toEqual({
      ttftCount: 1,
      totalTtftMs: 420,
      generationCount: 1,
      totalGenerationMs: 2030,
      throughputOutputTokens: 612,
      totalTimedGenerationMs: 2030,
      totalOutputSpeedTokens: 612,
      totalOutputSpeedDurationMs: 2450,
    });
    expect(statistics.recent[0]).toMatchObject({
      startedAt: 1000,
      at: 3450,
      model: 'qwen-test',
      turnId: 'turn-42',
      attemptId: 'attempt-9',
      firstVisibleOffsetMs: 460,
      inputTokens: 18420,
      cachedTokens: 14200,
      thoughtsTokens: 180,
      totalTokens: 19032,
      outputTokens: 612,
    });
  });

  it('upgrades restored v1 statistics cleanly to v2', () => {
    const v1Body = structuredClone(fixtures.valid[0].body) as {
      statistics: ReturnType<typeof createManagedModelStatistics>;
    };
    const upgraded = upgradeManagedModelStatisticsToV2(v1Body.statistics);
    expect(upgraded.version).toBe(2);
    expect(upgraded.totals.timing.totalTimedGenerationMs).toBe(0);
    expect(upgraded.totals.timing.totalOutputSpeedTokens).toBe(0);
    expect(upgraded.totals.timing.totalOutputSpeedDurationMs).toBe(0);
    expect(() =>
      parseManagedStatisticsEnvelope(fixtures.valid[0].kind, v1Body),
    ).not.toThrow();
  });

  it('backfills v1 recent samples with startedAt, resolved model name, and nullable v2 keys', () => {
    const statistics = createManagedModelStatistics();
    recordManagedModelObservation(
      statistics,
      observation({
        model: 'qwen-v1',
        startedAt: 100,
        at: 350,
        durationMs: 250,
        usage: { promptTokenCount: 20, candidatesTokenCount: 10 },
      }),
    );
    const knownKey = statistics.models[0]!.key;
    const unknownKey = 'f'.repeat(64);
    const v1Sample = (modelKey: string, at: number, durationMs: number) => ({
      executionId: randomUUID(),
      source: 'main' as const,
      modelKey,
      at,
      outcome: 'success' as const,
      durationMs,
      ttftMs: 50,
      generationMs: 200,
      outputTokens: 10,
      failureKind: null,
      statusCode: null,
      backoffRetryOrdinal: 0,
    });
    statistics.version = 1;
    statistics.recent = [
      v1Sample(knownKey, 350, 250),
      v1Sample(unknownKey, 100, 250),
    ] as unknown as typeof statistics.recent;

    upgradeManagedModelStatisticsToV2(statistics);

    expect(statistics.recent[0]).toMatchObject({
      startedAt: 100,
      model: 'qwen-v1',
      turnId: null,
      attemptId: null,
      firstVisibleOffsetMs: null,
      inputTokens: null,
      cachedTokens: null,
      thoughtsTokens: null,
      totalTokens: null,
    });
    expect(statistics.recent[1]).toMatchObject({
      startedAt: 0,
      model: null,
      turnId: null,
    });
    expect(() =>
      parseManagedStatisticsEnvelope(MANAGED_MODEL_STATISTICS_KINDS.snapshot, {
        version: 1,
        budget: null,
        statistics,
        context: null,
      }),
    ).not.toThrow();
  });

  describe('v1 output-speed history on upgrade', () => {
    type Timing = ManagedModelStatistics['totals']['timing'];
    const SPEED_FIELDS = [
      'totalTimedGenerationMs',
      'totalOutputSpeedTokens',
      'totalOutputSpeedDurationMs',
    ] as const;
    const V2_SAMPLE_FIELDS = [
      'startedAt',
      'model',
      'turnId',
      'attemptId',
      'firstVisibleOffsetMs',
      'inputTokens',
      'cachedTokens',
      'thoughtsTokens',
      'totalTokens',
    ];
    const speedSums = (timing: Timing) => ({
      totalTimedGenerationMs: timing.totalTimedGenerationMs,
      totalOutputSpeedTokens: timing.totalOutputSpeedTokens,
      totalOutputSpeedDurationMs: timing.totalOutputSpeedDurationMs,
    });
    // Records a history with the current recorder, then reduces it to what a v1
    // snapshot held: no v2 sums and no v2 sample fields.
    const legacy = (
      calls: Array<Partial<ModelInvocationObservation>>,
      recentLimit = Infinity,
    ) => {
      const statistics = createManagedModelStatistics();
      for (const call of calls)
        recordManagedModelObservation(statistics, observation(call));
      const recorded = structuredClone(statistics);
      const buckets = [
        statistics.totals,
        statistics.overflow,
        ...Object.values(statistics.sources),
        ...statistics.models.map((model) => model.metrics),
      ];
      for (const { timing } of buckets)
        for (const field of SPEED_FIELDS) delete timing[field];
      statistics.version = 1;
      statistics.recent = statistics.recent
        .slice(-recentLimit)
        .map((sample) => {
          const v1Sample: Record<string, unknown> = { ...sample };
          for (const key of V2_SAMPLE_FIELDS) delete v1Sample[key];
          return v1Sample as unknown as typeof sample;
        });
      return { statistics, recorded };
    };
    const call = (
      generationMs: number,
      outputTokens: number | undefined,
    ): Partial<ModelInvocationObservation> => ({
      ttftMs: 300,
      generationMs,
      ...(outputTokens === undefined
        ? {}
        : { usage: { candidatesTokenCount: outputTokens } }),
    });

    it.each([
      ['aligned', [call(700, 200), call(700, 200), call(700, 200)]],
      ['a short reply', [call(700, 200), call(700, 200), call(60, 200)]],
      ['only short replies', [call(60, 200), call(60, 200), call(60, 200)]],
      ['a single short reply', [call(60, 200)]],
      [
        'a success without output usage',
        [call(700, 200), call(700, undefined)],
      ],
      ['zero output', [call(700, 0), call(700, 0)]],
    ])('rebuilds the exact v2 sums from retained samples: %s', (_, calls) => {
      const { statistics, recorded } = legacy(calls);
      upgradeManagedModelStatisticsToV2(statistics);
      expect(speedSums(statistics.totals.timing)).toEqual(
        speedSums(recorded.totals.timing),
      );
      expect(speedSums(statistics.sources.main.timing)).toEqual(
        speedSums(recorded.sources.main.timing),
      );
      expect(speedSums(statistics.models[0]!.metrics.timing)).toEqual(
        speedSums(recorded.models[0]!.metrics.timing),
      );
    });

    it('rebuilds each source, model and overflow bucket from its own samples', () => {
      // Sources and models differ in generation windows; 17 models push the
      // last one, a short reply, into the overflow bucket while every sample is
      // still retained.
      const calls: Array<Partial<ModelInvocationObservation>> = [
        { ...call(700, 200), source: 'main', model: 'model-0' },
        { ...call(60, 100), source: 'hook', model: 'model-0' },
        { ...call(300, 50), source: 'compression', model: 'model-1' },
        ...Array.from({ length: 15 }, (_, index) => ({
          ...call(index === 14 ? 60 : 120 + index * 10, 40),
          source: 'main' as const,
          model: `model-${index + 2}`,
        })),
      ];
      const { statistics, recorded } = legacy(calls);
      expect(recorded.overflow.requests.total).toBe(1);
      upgradeManagedModelStatisticsToV2(statistics);
      for (const source of ['main', 'hook', 'compression'] as const)
        expect(speedSums(statistics.sources[source].timing)).toEqual(
          speedSums(recorded.sources[source].timing),
        );
      expect(speedSums(statistics.overflow.timing)).toEqual(
        speedSums(recorded.overflow.timing),
      );
      expect(statistics.models).toHaveLength(16);
      statistics.models.forEach((model, index) =>
        expect(speedSums(model.metrics.timing)).toEqual(
          speedSums(recorded.models[index]!.metrics.timing),
        ),
      );
    });

    it('carries the v1 sums over when samples no longer cover the bucket', () => {
      // 21 aligned requests keep 20 samples; with one short reply among them the
      // short reply's generation window is unknown, so its time to first token
      // is the average one credited to the others.
      const { statistics, recorded } = legacy(
        Array.from({ length: 21 }, () => call(700, 200)),
        20,
      );
      upgradeManagedModelStatisticsToV2(statistics);
      expect(speedSums(statistics.totals.timing)).toEqual(
        speedSums(recorded.totals.timing),
      );

      const mixed = legacy(
        [...Array.from({ length: 20 }, () => call(700, 200)), call(60, 200)],
        20,
      );
      upgradeManagedModelStatisticsToV2(mixed.statistics);
      expect(mixed.statistics.totals.timing).toMatchObject({
        totalTimedGenerationMs: 14000,
        totalOutputSpeedTokens: 4000,
        totalOutputSpeedDurationMs: 14000 + 20 * 300,
      });
    });

    it('keeps the credited time to first token a whole number', () => {
      const { statistics } = legacy(
        [
          { ...call(700, 200), ttftMs: 100 },
          { ...call(700, 200), ttftMs: 100 },
          { ...call(60, 200), ttftMs: 101 },
        ],
        2,
      );
      upgradeManagedModelStatisticsToV2(statistics);
      // average (100 + 100 + 101) / 3 = 100.33; two generation windows.
      expect(statistics.totals.timing.totalOutputSpeedDurationMs).toBe(
        1400 + 201,
      );
    });

    it('carries generation time without output speed for zero-output buckets', () => {
      const zeroOutput = legacy([call(700, 0), call(700, 0), call(700, 0)], 2);
      upgradeManagedModelStatisticsToV2(zeroOutput.statistics);
      expect(zeroOutput.statistics.totals.timing).toMatchObject({
        totalTimedGenerationMs: 2100,
        totalOutputSpeedTokens: 0,
        totalOutputSpeedDurationMs: 0,
      });
      expect(speedSums(zeroOutput.statistics.totals.timing)).toEqual(
        speedSums(zeroOutput.recorded.totals.timing),
      );

      const untimed = legacy([{ ttftMs: 300 }, { ttftMs: 300 }], 1);
      upgradeManagedModelStatisticsToV2(untimed.statistics);
      expect(speedSums(untimed.statistics.totals.timing)).toEqual({
        totalTimedGenerationMs: 0,
        totalOutputSpeedTokens: 0,
        totalOutputSpeedDurationMs: 0,
      });
    });
  });

  it('stores null cachedTokens when provenance marks cache input unreported while preserving explicit zeros', () => {
    const statistics = createManagedModelStatistics();
    const unreported = {
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      cachedContentTokenCount: 0,
    };
    setGenAiUsageProvenance(unreported, { cachedInputTokensReported: false });
    const explicitZero = {
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      cachedContentTokenCount: 0,
    };
    setGenAiUsageProvenance(explicitZero, { cachedInputTokensReported: true });
    const hit = {
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      cachedContentTokenCount: 80,
    };
    setGenAiUsageProvenance(hit, { cachedInputTokensReported: true });

    recordManagedModelObservation(
      statistics,
      observation({ usage: unreported }),
    );
    recordManagedModelObservation(
      statistics,
      observation({ usage: explicitZero }),
    );
    recordManagedModelObservation(statistics, observation({ usage: hit }));

    expect(statistics.recent.map((s) => s.cachedTokens)).toEqual([null, 0, 80]);
    expect(statistics.totals.tokens.cached).toBe(80);
    expect(statistics.totals.usageKnown.cached).toBe(2);
  });
});
