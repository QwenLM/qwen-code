/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  accumulateGenerationTiming,
  aggregatePerRequestTelemetry,
  classifyRequestFailureKind,
  createEmptyRequestGenerationTotals,
  managedModelTelemetryKey,
  type OtelLlmRequestRecord,
} from './request-telemetry-aggregation.js';
import { UiTelemetryService, type UiEvent } from './uiTelemetry.js';
import { UsageHistory } from './usage-history.js';
import { ApiErrorEvent, ApiResponseEvent } from './types.js';
import { EVENT_API_ERROR, EVENT_API_RESPONSE } from './constants.js';

function makeRecord(
  overrides: Partial<OtelLlmRequestRecord> & { executionId: string },
): OtelLlmRequestRecord {
  const { executionId, ...rest } = overrides;
  return {
    v: 1,
    executionId,
    sessionId: 'sess-1',
    promptId: 'prompt-1',
    source: 'main',
    model: 'qwen3-coder-plus',
    startedAt: 1_700_000_000_000,
    at: 1_700_000_000_500,
    durationMs: 500,
    ttftMs: 120,
    generationMs: 380,
    firstVisibleOffsetMs: 120,
    outcome: 'success',
    attempt: 1,
    inputTokens: 1_000,
    outputTokens: 100,
    cachedTokens: 600,
    ...rest,
  };
}

describe('request-telemetry-aggregation', () => {
  it('matches UiTelemetryService generation timing and failure kind semantics', () => {
    const ui = new UiTelemetryService();
    const shared = createEmptyRequestGenerationTotals();

    const samples = [
      { ttftMs: 100, generationMs: 50, outputTokens: 20 },
      { ttftMs: 150, generationMs: 250, outputTokens: 80 },
      { ttftMs: 80, generationMs: 40, outputTokens: 0 },
    ];

    for (const [index, sample] of samples.entries()) {
      const event = new ApiResponseEvent(
        `resp-${index}`,
        'qwen3-coder-plus',
        sample.ttftMs + sample.generationMs,
        `prompt-${index}`,
        'openai',
        {
          promptTokenCount: 100,
          candidatesTokenCount: sample.outputTokens,
          totalTokenCount: 100 + sample.outputTokens,
        },
        undefined,
        undefined,
        sample.ttftMs,
        `exec-${index}`,
        sample.generationMs,
      );
      ui.addEvent(
        {
          ...event,
          'event.name': EVENT_API_RESPONSE,
        } as unknown as UiEvent,
        'sess-1',
      );
      accumulateGenerationTiming(shared, {
        ttftMs: sample.ttftMs,
        generationMs: sample.generationMs,
        throughputOutputTokens: sample.outputTokens,
        outputSpeedTokens: sample.outputTokens,
      });
    }

    const uiGen = ui.getMetricsForSession('sess-1').generation;
    expect(uiGen).toMatchObject(shared);
    expect(shared.timedRequests).toBe(3);
    expect(shared.totalTimedGenerationDurationMs).toBe(340);
    expect(shared.totalGenerationDurationMs).toBe(250);
    expect(shared.totalThroughputOutputTokens).toBe(80);
    expect(shared.totalOutputSpeedTokens).toBe(100);
    expect(shared.totalOutputSpeedDurationMs).toBe(550);

    const errEvent = new ApiErrorEvent({
      model: 'qwen3-coder-plus',
      errorMessage: 'rate limited',
      durationMs: 100,
      promptId: 'prompt-err',
      authType: 'openai',
      errorType: 'RateLimitError',
      statusCode: 429,
    });
    ui.addEvent(
      { ...errEvent, 'event.name': EVENT_API_ERROR } as unknown as UiEvent,
      'sess-1',
    );
    expect(classifyRequestFailureKind(429, 'RateLimitError')).toBe('429');
    expect(classifyRequestFailureKind(undefined, 'TimeoutError')).toBe(
      'TimeoutError',
    );
    expect(classifyRequestFailureKind(undefined, undefined)).toBe('unknown');
    expect(
      ui.getMetricsForSession('sess-1').statsModels?.['qwen3-coder-plus']
        ?.failures?.byKind['429'],
    ).toBe(1);
  });

  it('aggregates minutes, turns, retries, compressions, model changes, failures, and timing samples', () => {
    const baseMinute = 1_700_000_040_000; // aligned to minute boundary
    const aggregate = aggregatePerRequestTelemetry(
      [
        // Out-of-order attempts to test sorting
        makeRecord({
          executionId: 'exec-retry-ok',
          promptId: 'p-1',
          startedAt: baseMinute + 2_000,
          at: baseMinute + 2_400,
          durationMs: 400,
          attempt: 2,
          inputTokens: 2_000,
          outputTokens: 120,
          cachedTokens: 1_500,
          ttftMs: 100,
          generationMs: 300,
        }),
        makeRecord({
          executionId: 'exec-1-429',
          promptId: 'p-1',
          startedAt: baseMinute + 1_000,
          at: baseMinute + 1_200,
          durationMs: 200,
          outcome: 'error',
          attempt: 1,
          errorStatusCode: 429,
          errorType: 'RateLimitError',
          inputTokens: undefined,
          outputTokens: undefined,
          cachedTokens: undefined,
          ttftMs: undefined,
          generationMs: undefined,
        }),
        // Cancelled request stays in attempts but not failures or usageHistory
        makeRecord({
          executionId: 'exec-cancel',
          promptId: 'p-cancel',
          startedAt: baseMinute + 3_000,
          at: baseMinute + 3_100,
          durationMs: 100,
          outcome: 'cancelled',
          failureReason: 'cancelled',
          inputTokens: undefined,
          outputTokens: undefined,
          cachedTokens: undefined,
          ttftMs: undefined,
          generationMs: undefined,
        }),
        // Compression attempts keep UsageHistory request/timing parity with Daemon while compression mark dedupes
        makeRecord({
          executionId: 'exec-comp-1',
          promptId: 'compression-1',
          source: 'compression',
          startedAt: baseMinute + 4_000,
          at: baseMinute + 4_300,
          durationMs: 300,
          outcome: 'success',
          inputTokens: 150,
          outputTokens: 50,
          cachedTokens: undefined,
        }),
        makeRecord({
          executionId: 'exec-comp-1-dup-prompt',
          promptId: 'compression-1',
          source: 'compression',
          startedAt: baseMinute + 4_400,
          at: baseMinute + 4_600,
          durationMs: 200,
          outcome: 'success',
          inputTokens: 150,
          outputTokens: 50,
        }),
        // Second turn with different model and unreported cache
        makeRecord({
          executionId: 'exec-turn-2',
          promptId: 'p-2',
          model: 'qwen3-max',
          startedAt: baseMinute + 65_000,
          at: baseMinute + 65_500,
          durationMs: 500,
          inputTokens: 5_000,
          outputTokens: 200,
          cachedTokens: undefined,
          ttftMs: 150,
          generationMs: 50,
        }),
      ],
      {
        sessionId: 'sess-1',
      },
    );

    expect(aggregate.recordCount).toBe(6);
    expect(aggregate.truncated).toBe(false);
    expect(aggregate.attempts.map((a) => a.executionId)).toEqual([
      'exec-1-429',
      'exec-retry-ok',
      'exec-cancel',
      'exec-comp-1',
      'exec-comp-1-dup-prompt',
      'exec-turn-2',
    ]);

    const coderKey = managedModelTelemetryKey('qwen3-coder-plus');
    const maxKey = managedModelTelemetryKey('qwen3-max');
    expect(aggregate.failuresByModel[coderKey]).toEqual({
      byKind: { '429': 1 },
      recent: [
        { executionId: 'exec-1-429', at: baseMinute + 1_200, kind: '429' },
      ],
    });
    expect(aggregate.timingSamplesByModel[coderKey]).toHaveLength(3);
    expect(aggregate.timingSamplesByModel[maxKey]).toHaveLength(1);
    expect(aggregate.generationByModel[maxKey]?.totalOutputSpeedTokens).toBe(
      200,
    );
    expect(
      aggregate.generationByModel[maxKey]?.totalOutputSpeedDurationMs,
    ).toBe(200);

    expect(aggregate.usageHistory.minutes).toHaveLength(2);
    expect(aggregate.usageHistory.minutes[0]).toMatchObject({
      requests: 4,
      errors: 1,
      retry: 1,
      compression: 1,
      modelChange: 0,
      contextTokens: 150,
      cacheInput: 2_000,
      cached: 1_500,
    });
    expect(aggregate.usageHistory.minutes[1]).toMatchObject({
      requests: 1,
      errors: 0,
      modelChange: 1,
      contextTokens: 5_000,
      cacheInput: 0,
      cached: 0,
    });
    expect(aggregate.usageHistory.turns).toEqual([
      {
        turnId: 'p-1',
        daemonPromptId: 'p-1',
        startMs: baseMinute + 1_000,
        requests: 2,
        errors: 1,
        slowestMs: 400,
      },
      {
        turnId: 'p-2',
        daemonPromptId: 'p-2',
        startMs: baseMinute + 65_000,
        requests: 1,
        errors: 0,
        slowestMs: 500,
      },
    ]);
    expect(aggregate.usageHistory.turns[0]).not.toHaveProperty('tools');
  });

  it('mirrors Local Daemon internal-prompt and auxiliary-timing filters', () => {
    const base = 1_700_000_040_000;
    const key = managedModelTelemetryKey('qwen3-coder-plus');
    const baseRecord = {
      startedAt: base + 1_000,
      at: base + 1_400,
      durationMs: 400,
      ttftMs: 100,
      generationMs: 200,
      inputTokens: 1_000,
      outputTokens: 10,
      cachedTokens: undefined,
    };
    const run = (
      overrides: Partial<OtelLlmRequestRecord> & { executionId: string },
    ) =>
      aggregatePerRequestTelemetry(
        [makeRecord({ ...baseRecord, ...overrides })],
        { sessionId: 'sess-1' },
      );

    const classifier = run({
      executionId: 'exec-classifier',
      promptId: 'side-query:permission_classifier_stage1',
    });
    expect(classifier.usageHistory.minutes).toEqual([]);
    expect(classifier.usageHistory.turns).toEqual([]);
    expect(classifier.timingSamplesByModel[key] ?? []).toHaveLength(0);
    expect(classifier.generationByModel[key]).toBeUndefined();

    const forked = run({
      executionId: 'exec-forked',
      promptId: 'forked_query',
    });
    expect(forked.usageHistory.minutes).toEqual([]);
    expect(forked.usageHistory.turns).toEqual([]);
    expect(forked.timingSamplesByModel[key] ?? []).toHaveLength(0);

    const mainWithClassifier = aggregatePerRequestTelemetry(
      [
        makeRecord({
          ...baseRecord,
          executionId: 'exec-main',
          promptId: 'prompt-main',
        }),
        makeRecord({
          ...baseRecord,
          executionId: 'exec-side',
          promptId: 'side-query:permission_classifier_stage1',
          startedAt: base + 1_500,
          at: base + 1_900,
          inputTokens: 2_500,
        }),
      ],
      { sessionId: 'sess-1' },
    );
    expect(mainWithClassifier.usageHistory.minutes).toMatchObject([
      { requests: 1, contextTokens: 1_000 },
    ]);
    expect(mainWithClassifier.usageHistory.turns).toHaveLength(1);
    expect(mainWithClassifier.usageHistory.turns[0]?.requests).toBe(1);
    expect(mainWithClassifier.timingSamplesByModel[key]).toHaveLength(1);

    const compression = run({
      executionId: 'exec-compression',
      promptId: 'operation-uuid-compress',
      source: 'compression',
      inputTokens: 5_000,
    });
    expect(compression.usageHistory.minutes).toMatchObject([
      { requests: 1, compression: 1, contextTokens: 5_000 },
    ]);
    expect(compression.usageHistory.turns).toEqual([]);
    expect(compression.timingSamplesByModel[key]).toHaveLength(1);

    const excludedCompression = run({
      executionId: 'exec-compression-excluded',
      promptId: 'operation-uuid-compress',
      source: 'compression',
      inputTokens: 5_000,
      timingExcluded: true,
    });
    expect(excludedCompression.usageHistory.minutes).toMatchObject([
      { requests: 1, compression: 1, contextTokens: 5_000 },
    ]);
    expect(excludedCompression.timingSamplesByModel[key] ?? []).toHaveLength(0);

    const compressCommand = run({
      executionId: 'exec-compress-command',
      promptId: 'compress-123',
      source: 'compression',
      inputTokens: 5_000,
    });
    expect(compressCommand.usageHistory.minutes).toMatchObject([
      { requests: 1, compression: 1, contextTokens: 5_000 },
    ]);
    expect(compressCommand.timingSamplesByModel[key] ?? []).toHaveLength(0);

    const hook = run({
      executionId: 'exec-hook',
      promptId: 'prompt_hook',
      source: 'hook',
      inputTokens: 800,
    });
    expect(hook.usageHistory.minutes).toMatchObject([
      { requests: 1, contextTokens: 800 },
    ]);
    expect(hook.usageHistory.turns).toEqual([]);
    expect(hook.timingSamplesByModel[key]).toHaveLength(1);
  });

  it('caps timing samples, failure samples, and attempts and marks truncation', () => {
    const records: OtelLlmRequestRecord[] = [];
    for (let i = 0; i < 6; i++) {
      records.push(
        makeRecord({
          executionId: `ok-${i}`,
          startedAt: 1_700_000_000_000 + i * 1_000,
          at: 1_700_000_000_500 + i * 1_000,
        }),
      );
      records.push(
        makeRecord({
          executionId: `err-${i}`,
          startedAt: 1_700_000_000_600 + i * 1_000,
          at: 1_700_000_000_800 + i * 1_000,
          outcome: 'error',
          errorStatusCode: 500,
          ttftMs: undefined,
          generationMs: undefined,
        }),
      );
    }

    const aggregate = aggregatePerRequestTelemetry(records, {
      sessionId: 'sess-1',
      maxTimingSamples: 3,
      maxFailureSamples: 2,
      maxAttempts: 4,
    });

    const coderKey = managedModelTelemetryKey('qwen3-coder-plus');
    expect(aggregate.timingSamplesTruncated).toBe(true);
    expect(
      aggregate.timingSamplesByModel[coderKey]?.map((sample) => sample.at),
    ).toEqual([1_700_000_003_500, 1_700_000_004_500, 1_700_000_005_500]);
    expect(aggregate.failuresByModel[coderKey]?.byKind['500']).toBe(6);
    expect(
      aggregate.failuresByModel[coderKey]?.recent.map(
        (failure) => failure.executionId,
      ),
    ).toEqual(['err-4', 'err-5']);
    expect(aggregate.attempts.map((attempt) => attempt.executionId)).toEqual([
      'ok-4',
      'err-4',
      'ok-5',
      'err-5',
    ]);
    expect(aggregate.truncated).toBe(true);
  });

  it('keys model maps with the stable model key matching ManagedModelStatistics for long model names', () => {
    const longModel = 'm'.repeat(130);
    const aggregate = aggregatePerRequestTelemetry(
      [
        makeRecord({
          executionId: 'exec-long-1',
          model: longModel,
          startedAt: 1_700_000_000_000,
          at: 1_700_000_000_500,
        }),
        makeRecord({
          executionId: 'exec-long-err',
          model: longModel,
          startedAt: 1_700_000_001_000,
          at: 1_700_000_001_200,
          outcome: 'error',
          errorStatusCode: 500,
          ttftMs: undefined,
          generationMs: undefined,
        }),
      ],
      { sessionId: 'sess-long' },
    );

    const key = managedModelTelemetryKey(longModel);
    expect(key).toHaveLength(64);
    expect(key).not.toBe(longModel);
    expect(aggregate.timingSamplesByModel).toHaveProperty([key]);
    expect(aggregate.failuresByModel).toHaveProperty([key]);
    expect(aggregate.generationByModel).toHaveProperty([key]);
  });

  it('uses raw candidates tokens for throughput while keeping normalized output for speed', () => {
    const ui = new UiTelemetryService();
    const event = new ApiResponseEvent(
      'resp-gemini',
      'qwen3-coder-plus',
      300,
      'prompt-gemini',
      'gemini',
      {
        promptTokenCount: 100,
        candidatesTokenCount: 100,
        thoughtsTokenCount: 50,
        totalTokenCount: 250,
      },
      undefined,
      undefined,
      100,
      'exec-gemini',
      200,
    );
    ui.addEvent(
      { ...event, 'event.name': EVENT_API_RESPONSE } as unknown as UiEvent,
      'sess-1',
    );
    const uiGeneration = ui.getMetricsForSession('sess-1').generation;

    const aggregate = aggregatePerRequestTelemetry(
      [
        makeRecord({
          executionId: 'exec-gemini',
          startedAt: 1_700_000_000_000,
          at: 1_700_000_000_300,
          durationMs: 300,
          ttftMs: 100,
          generationMs: 200,
          inputTokens: 100,
          outputTokens: 150,
          candidatesTokens: 100,
          thoughtsTokens: 50,
        }),
      ],
      { sessionId: 'sess-1' },
    );
    const key = managedModelTelemetryKey('qwen3-coder-plus');
    expect(aggregate.generationByModel[key]).toMatchObject({
      timedRequests: 1,
      totalTtftMs: 100,
      totalTimedGenerationDurationMs: 200,
      totalGenerationDurationMs: 200,
      totalThroughputOutputTokens: 100,
      totalOutputSpeedTokens: 150,
      totalOutputSpeedDurationMs: 300,
    });
    expect(aggregate.generationByModel[key]).toMatchObject({
      timedRequests: uiGeneration!.timedRequests,
      totalThroughputOutputTokens: uiGeneration!.totalThroughputOutputTokens,
      totalOutputSpeedTokens: uiGeneration!.totalOutputSpeedTokens,
      totalOutputSpeedDurationMs: uiGeneration!.totalOutputSpeedDurationMs,
    });
    expect(aggregate.timingSamplesByModel[key]?.[0]?.outputTokens).toBe(150);

    const ev2 = new ApiResponseEvent(
      'r2',
      'm2',
      300,
      'p2',
      'gemini',
      { promptTokenCount: 10, thoughtsTokenCount: 40, totalTokenCount: 50 },
      undefined,
      undefined,
      100,
      'e2',
      200,
    );
    const ui2 = new UiTelemetryService();
    ui2.addEvent(
      { ...ev2, 'event.name': EVENT_API_RESPONSE } as unknown as UiEvent,
      's2',
    );
    const g2 = aggregatePerRequestTelemetry(
      [
        makeRecord({
          model: 'm2',
          executionId: 'e2',
          sessionId: 's2',
          durationMs: 300,
          ttftMs: 100,
          generationMs: 200,
          inputTokens: 10,
          outputTokens: 40,
          thoughtsTokens: 40,
        }),
      ],
      { sessionId: 's2' },
    ).generationByModel[managedModelTelemetryKey('m2')];
    const u2 = ui2.getMetricsForSession('s2').generation;
    expect(g2).toMatchObject({
      totalThroughputOutputTokens: 0,
      totalOutputSpeedTokens: 40,
    });
    expect(g2?.totalThroughputOutputTokens).toBe(
      u2?.totalThroughputOutputTokens,
    );
  });

  it('keeps interrupted attempts out of usage, failures and timing while honoring modelKey', () => {
    const requestKey = managedModelTelemetryKey('requested-model');
    const aggregate = aggregatePerRequestTelemetry(
      [
        makeRecord({
          executionId: 'exec-interrupted',
          outcome: 'interrupted',
          modelKey: requestKey,
          errorStatusCode: 429,
        }),
        makeRecord({
          executionId: 'exec-alias-success',
          model: 'resolved-model',
          modelKey: requestKey,
          startedAt: 1_700_000_001_000,
          at: 1_700_000_001_500,
        }),
      ],
      { sessionId: 'sess-interrupted' },
    );
    expect(aggregate.attempts.map(({ outcome }) => outcome)).toEqual([
      'interrupted',
      'success',
    ]);
    expect(aggregate.usageHistory.minutes[0]).toMatchObject({ requests: 1 });
    expect(aggregate.timingSamplesByModel).toHaveProperty([requestKey]);
    expect(aggregate.failuresByModel).toEqual({});
  });

  it('deduplicates duplicate executionIds with last-wins before aggregation', () => {
    const base = 1_700_000_040_000;
    const aggregate = aggregatePerRequestTelemetry(
      [
        makeRecord({
          executionId: 'exec-dup',
          promptId: 'p-dup',
          startedAt: base,
          at: base + 100,
          durationMs: 100,
        }),
        makeRecord({
          executionId: 'exec-dup',
          promptId: 'p-dup',
          startedAt: base,
          at: base + 200,
          durationMs: 200,
          outcome: 'error',
          errorStatusCode: 429,
          errorType: 'RateLimitError',
          ttftMs: undefined,
          generationMs: undefined,
        }),
      ],
      { sessionId: 'sess-dedup' },
    );

    expect(aggregate.recordCount).toBe(1);
    expect(aggregate.attempts).toHaveLength(1);
    expect(aggregate.attempts[0]).toMatchObject({
      executionId: 'exec-dup',
      outcome: 'error',
      errorStatusCode: 429,
      durationMs: 200,
    });
    expect(aggregate.usageHistory.minutes[0]).toMatchObject({
      requests: 1,
      errors: 1,
    });
    expect(
      aggregate.failuresByModel[managedModelTelemetryKey('qwen3-coder-plus')]
        ?.byKind['429'],
    ).toBe(1);
    expect(aggregate.timingSamplesByModel).toEqual({});
  });

  it('propagates reader truncation into timing and usageHistory', () => {
    const aggregate = aggregatePerRequestTelemetry(
      [makeRecord({ executionId: 'exec-truncated' })],
      { sessionId: 'sess-truncated', truncated: true },
    );
    expect(aggregate.truncated).toBe(true);
    expect(aggregate.timingSamplesTruncated).toBe(true);
    expect(aggregate.usageHistory.truncated).toBe(true);
  });

  it('attributes in-turn auto-compression requests sharing the turn promptId to the turn like UsageHistory', () => {
    const promptId = 'sess-in-turn########1';
    const base = 1_700_000_000_000;
    const history = new UsageHistory(undefined, 'sess-in-turn');
    history.beginTurn(promptId, promptId, base);
    history.mark('compression', base + 100);
    history.request(base, 100, promptId, false, { promptTokenCount: 5000 });
    history.request(base + 150, 120, promptId, false, {
      promptTokenCount: 1000,
    });
    const daemonTurns = history
      .snapshot()
      .usageHistory.turns.map(({ tools: _t, ...turn }) => turn);

    const aggregate = aggregatePerRequestTelemetry(
      [
        makeRecord({
          executionId: 'exec-auto-comp',
          sessionId: 'sess-in-turn',
          promptId,
          source: 'compression',
          timingExcluded: true,
          startedAt: base,
          at: base + 100,
          durationMs: 100,
          inputTokens: 5000,
          outputTokens: 40,
        }),
        makeRecord({
          executionId: 'exec-turn-main',
          sessionId: 'sess-in-turn',
          promptId,
          source: 'main',
          startedAt: base + 150,
          at: base + 270,
          durationMs: 120,
          inputTokens: 1000,
          outputTokens: 60,
        }),
      ],
      { sessionId: 'sess-in-turn' },
    );
    const key = managedModelTelemetryKey('qwen3-coder-plus');
    expect(aggregate.usageHistory.turns).toEqual(daemonTurns);
    expect(aggregate.usageHistory.minutes[0]).toMatchObject({
      requests: 2,
      compression: 1,
      contextTokens: 1000,
    });
    expect(aggregate.timingSamplesByModel[key]).toHaveLength(1);
  });
});
