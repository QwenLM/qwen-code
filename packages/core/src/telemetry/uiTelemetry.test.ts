/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getRequestExecutionIds,
  getSuccessfulRequestExecutionIds,
  MAX_TRACKED_EXECUTION_IDS,
  UiTelemetryService,
  MAIN_SOURCE,
  MAX_FAILURE_SAMPLES,
  MAX_TIMING_SAMPLES,
} from './uiTelemetry.js';
import {
  buildUsageDayTable,
  localDateKey,
} from '../services/usage-dashboard-service.js';
import {
  dedupBySessionId,
  metricsToRunUsageRecord,
} from '../services/usageHistoryService.js';
import { ToolCallDecision } from './tool-call-decision.js';
import type { ApiErrorEvent, ApiResponseEvent } from './types.js';
import { ToolCallEvent } from './types.js';
import {
  EVENT_API_ERROR,
  EVENT_API_RESPONSE,
  EVENT_TOOL_CALL,
} from './constants.js';
import type {
  CancelledToolCall,
  CompletedToolCall,
  ErroredToolCall,
  SuccessfulToolCall,
} from '../core/coreToolScheduler.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { MockTool } from '../test-utils/mock-tool.js';

const createFakeCompletedToolCall = (
  name: string,
  success: boolean | 'cancelled',
  duration = 100,
  outcome?: ToolConfirmationOutcome,
  error?: Error,
): CompletedToolCall => {
  const request = {
    callId: `call_${name}_${Date.now()}`,
    name,
    args: { foo: 'bar' },
    isClientInitiated: false,
    prompt_id: 'prompt-id-1',
  };
  const tool = new MockTool({ name });
  const respond = (
    response: Record<string, unknown>,
    err: Error | undefined,
    errorType: ToolErrorType | undefined,
    resultDisplay: string,
  ) => ({
    callId: request.callId,
    responseParts: [
      { functionResponse: { id: request.callId, name, response } },
    ],
    error: err,
    errorType,
    resultDisplay,
  });

  if (success === true) {
    return {
      status: 'success',
      request,
      tool,
      invocation: tool.build({ param: 'test' }),
      response: respond(
        { output: 'Success!' },
        undefined,
        undefined,
        'Success!',
      ),
      durationMs: duration,
      outcome,
    } as SuccessfulToolCall;
  } else if (success === 'cancelled') {
    return {
      status: 'cancelled',
      request,
      tool,
      invocation: tool.build({ param: 'test' }),
      response: respond(
        { error: 'Tool cancelled' },
        new Error('Tool cancelled'),
        ToolErrorType.UNKNOWN,
        'Cancelled!',
      ),
      durationMs: duration,
      outcome,
    } as CancelledToolCall;
  } else {
    return {
      status: 'error',
      request,
      tool,
      response: respond(
        { error: 'Tool failed' },
        error || new Error('Tool failed'),
        ToolErrorType.UNKNOWN,
        'Failure!',
      ),
      durationMs: duration,
      outcome,
    } as ErroredToolCall;
  }
};

const fakeToolEvent = (
  ...args: Parameters<typeof createFakeCompletedToolCall>
) => new ToolCallEvent(createFakeCompletedToolCall(...args));

/** A ToolCallEvent as the telemetry pipeline delivers it. */
const toolEvent = (event: ToolCallEvent, extra: Record<string, unknown> = {}) =>
  ({
    ...structuredClone(event),
    'event.name': EVENT_TOOL_CALL,
    ...extra,
  }) as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL };

const makeToolEvent = (name: string) =>
  ({
    'event.name': EVENT_TOOL_CALL,
    function_name: name,
    duration_ms: 50,
    success: true,
    decision: ToolCallDecision.AUTO_ACCEPT,
    prompt_id: 'p1',
  }) as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL };

/** An API response event; `tokens` is [input, output, total, cached, thoughts]. */
const apiResponse = (
  model: string,
  duration_ms: number,
  [input, output, total, cached, thoughts]: number[],
  extra: Record<string, unknown> = {},
) =>
  ({
    'event.name': EVENT_API_RESPONSE,
    model,
    duration_ms,
    input_token_count: input,
    output_token_count: output,
    total_token_count: total,
    cached_content_token_count: cached,
    thoughts_token_count: thoughts,
    ...extra,
  }) as ApiResponseEvent & { 'event.name': typeof EVENT_API_RESPONSE };

const proResponse = () =>
  apiResponse('gemini-2.5-pro', 500, [10, 20, 30, 5, 2]);

const makeApiEvent = (
  model: string,
  inputTokens: number,
  extra?: Record<string, unknown>,
) => apiResponse(model, 100, [inputTokens, 10, inputTokens + 10, 0, 0], extra);

const apiError = (
  model: string,
  duration_ms: number,
  error_message: string,
  extra: Record<string, unknown> = {},
) =>
  ({
    'event.name': EVENT_API_ERROR,
    model,
    duration_ms,
    error_message,
    ...extra,
  }) as ApiErrorEvent & { 'event.name': typeof EVENT_API_ERROR };

const decisions = (overrides: Record<string, number> = {}) => ({
  [ToolCallDecision.ACCEPT]: 0,
  [ToolCallDecision.REJECT]: 0,
  [ToolCallDecision.MODIFY]: 0,
  [ToolCallDecision.AUTO_ACCEPT]: 0,
  ...overrides,
});

const skillTotals = (
  totalCalls: number,
  totalSuccess: number,
  totalFail: number,
  byName: Record<string, unknown> = {},
) => ({ totalCalls, totalSuccess, totalFail, byName });

/** Expected model entry when every call came from the main agent. */
const mainOnly = (
  [totalRequests, totalErrors, totalLatencyMs]: number[],
  [prompt, candidates, total, cached, thoughts]: number[],
  errorLatencyMs?: number,
) => {
  const aggregate = {
    api: {
      totalRequests,
      totalErrors,
      totalLatencyMs,
      ...(errorLatencyMs === undefined
        ? {}
        : { totalErrorLatencyMs: errorLatencyMs }),
    },
    tokens: { prompt, candidates, total, cached, thoughts },
  };
  return { ...aggregate, bySource: { [MAIN_SOURCE]: aggregate } };
};

describe('UiTelemetryService', () => {
  let service: UiTelemetryService;
  const addToolCall = (
    ...args: Parameters<typeof createFakeCompletedToolCall>
  ) => service.addEvent(toolEvent(fakeToolEvent(...args)));

  beforeEach(() => {
    service = new UiTelemetryService();
  });

  it('should have correct initial metrics', () => {
    const metrics = service.getMetrics();
    expect(metrics).toEqual({
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: decisions(),
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
      skills: skillTotals(0, 0, 0),
    });
    expect(service.getLastPromptTokenCount()).toBe(0);
  });

  it('should emit an update event when an event is added', () => {
    const spy = vi.fn();
    service.on('update', spy);

    service.addEvent(proResponse());

    expect(spy).toHaveBeenCalledOnce();
    const { metrics, lastPromptTokenCount } = spy.mock.calls[0][0];
    expect(metrics).toBeDefined();
    expect(lastPromptTokenCount).toBe(0);
  });

  it('passes the added event to update listeners', () => {
    const spy = vi.fn();
    service.on('update', spy);
    const event = proResponse();

    service.addEvent(event);

    expect(spy.mock.calls[0][0].event).toBe(event);
  });

  describe('API Response Event Processing', () => {
    it('applies cached-input fallback per session event without changing global metrics', () => {
      const sessionId = 'session-mixed-cache';
      const add = (tokens: number[]) =>
        service.addEvent(apiResponse('qwen', 1, tokens), sessionId);

      add([100, 20, 120, 80, 0]);
      add([0, 20, 220, 200, 0]);

      expect(
        service.getMetricsForSession(sessionId).models['qwen'].tokens.prompt,
      ).toBe(100);
      expect(
        service.getMetricsForSession(sessionId).statsModels?.['qwen'].tokens
          .prompt,
      ).toBe(300);
      expect(service.getMetrics().models['qwen'].tokens.prompt).toBe(100);
    });

    it('should process a single ApiResponseEvent', () => {
      service.addEvent(proResponse());

      expect(service.getMetrics().models['gemini-2.5-pro']).toEqual(
        mainOnly([1, 0, 500], [10, 20, 30, 5, 2]),
      );
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should aggregate multiple ApiResponseEvents for the same model', () => {
      service.addEvent(proResponse());
      service.addEvent(apiResponse('gemini-2.5-pro', 600, [15, 25, 40, 10, 4]));

      expect(service.getMetrics().models['gemini-2.5-pro']).toEqual(
        mainOnly([2, 0, 1100], [25, 45, 70, 15, 6]),
      );
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should handle ApiResponseEvents for different models', () => {
      service.addEvent(proResponse());
      service.addEvent(
        apiResponse('gemini-2.5-flash', 1000, [100, 200, 300, 50, 20]),
      );

      const metrics = service.getMetrics();
      expect(metrics.models['gemini-2.5-pro']).toBeDefined();
      expect(metrics.models['gemini-2.5-flash']).toBeDefined();
      expect(metrics.models['gemini-2.5-pro'].api.totalRequests).toBe(1);
      expect(metrics.models['gemini-2.5-flash'].api.totalRequests).toBe(1);
      expect(service.getLastPromptTokenCount()).toBe(0);
    });
  });

  describe('Per-event billable output', () => {
    it.each([
      { auth: 'openai', output: 150_000 },
      { auth: 'openai-responses', output: 150_000 },
      { auth: 'qwen-oauth', output: 150_000 },
      { auth: 'gemini', output: 270_000 },
      { auth: undefined, output: 270_000 },
    ])(
      'uses the $auth convention when total is missing',
      ({ auth, output }) => {
        service.addEvent(
          apiResponse('model', 1, [100_000, 150_000, 0, 0, 120_000], {
            auth_type: auth,
            subagent_name: 'researcher',
          }),
          'session-a',
        );
        for (const metrics of [
          service.getMetrics(),
          service.getMetricsForSession('session-a'),
        ]) {
          expect(metrics.billableOutputTokens?.['model']).toEqual({
            total: output,
            bySource: { researcher: output },
          });
          expect(metrics.models['model'].tokens).toEqual({
            prompt: 100_000,
            candidates: 150_000,
            total: 0,
            cached: 0,
            thoughts: 120_000,
          });
        }
      },
    );

    it('clones billing on rollback, isolates sessions, and resets it with usage', () => {
      const response = apiResponse('model', 1, [10, 20, 30, 0, 5], {
        auth_type: 'openai',
        subagent_name: '__proto__',
      });
      service.addEvent(response, 'session-a');
      const snapshot = service.snapshotForReplay('session-a');
      service.addEvent(response, 'session-a');
      service.addEvent(response, 'session-b');
      expect(snapshot.metrics.billableOutputTokens?.['model'].total).toBe(20);
      service.restoreFromReplaySnapshot(snapshot);
      service.addEvent(response, 'session-a');
      const billable =
        service.getMetricsForSession('session-a').billableOutputTokens?.[
          'model'
        ];
      expect(billable?.total).toBe(40);
      expect(billable?.bySource['__proto__']).toBe(40);
      expect(Object.getPrototypeOf(billable!.bySource)).toBeNull();
      expect(
        service.getMetricsForSession('session-b').billableOutputTokens?.[
          'model'
        ].total,
      ).toBe(20);
      expect(
        snapshot.sessionMetrics?.billableOutputTokens?.['model'].total,
      ).toBe(20);
      service.resetSession('session-a');
      expect(
        service.getMetricsForSession('session-a').billableOutputTokens,
      ).toBeUndefined();
      service.addEvent(response, 'session-a');
      expect(
        service.getMetricsForSession('session-a').billableOutputTokens?.[
          'model'
        ].total,
      ).toBe(20);
      service.reset();
      expect(service.getMetrics().billableOutputTokens).toBeUndefined();
    });
  });

  describe('Generation Timing Metrics', () => {
    const timedResponse = (overrides: Partial<ApiResponseEvent> = {}) =>
      apiResponse('qwen3-coder', 500, [10, 20, 30, 0, 0], {
        prompt_id: 'user-query',
        ttft_ms: 100,
        generation_ms: 400,
        ...overrides,
      });

    it('aggregates timed streaming responses and keeps the latest sample', () => {
      service.addEvent(timedResponse());
      service.addEvent(
        timedResponse({
          model: 'qwen-plus',
          duration_ms: 800,
          ttft_ms: 200,
          generation_ms: 600,
          output_token_count: 30,
        }),
      );

      expect(service.getMetrics().generation).toEqual({
        timedRequests: 2,
        totalTtftMs: 300,
        totalGenerationDurationMs: 1000,
        totalThroughputOutputTokens: 50,
        totalTimedGenerationDurationMs: 1000,
        totalOutputSpeedTokens: 50,
        totalOutputSpeedDurationMs: 1300,
        last: {
          model: 'qwen-plus',
          ttftMs: 200,
          generationDurationMs: 600,
          outputTokens: 30,
        },
      });
    });

    it('does not create samples for missing TTFT or internal/auxiliary prompts', () => {
      service.addEvent(timedResponse({ ttft_ms: undefined }));
      service.addEvent(timedResponse({ prompt_id: 'prompt_suggestion' }));
      service.addEvent(timedResponse({ prompt_id: 'generation:req-1' }));
      service.addEvent(timedResponse({ prompt_id: 'compress-1700000000000' }));

      expect(service.getMetrics().generation).toBeUndefined();
      // Tokens and request counts are still accounted for.
      expect(
        service.getMetrics().models['qwen3-coder']?.api.totalRequests,
      ).toBe(4);
      expect(
        service.getMetrics().models['qwen3-coder']?.tokens.candidates,
      ).toBe(80);
    });

    it('keeps auto-compaction requests under the turn id out of timing when marked', () => {
      service.addEvent(
        timedResponse({
          prompt_id: 'session-1########2',
          timing_excluded: true,
        }),
        'session-1',
      );

      const metrics = service.getMetricsForSession('session-1');
      expect(metrics.generation).toBeUndefined();
      expect(metrics.statsModels?.['qwen3-coder']?.generation).toBeUndefined();
      expect(
        metrics.statsModels?.['qwen3-coder']?.timingSamples,
      ).toBeUndefined();
      expect(metrics.models['qwen3-coder']?.api.totalRequests).toBe(1);
      expect(metrics.models['qwen3-coder']?.tokens.candidates).toBe(20);
    });

    it('measures generation time from generation_ms when the event has it', () => {
      service.addEvent(timedResponse({ generation_ms: 300 }));
      service.addEvent(timedResponse({ generation_ms: 0 }));

      expect(service.getMetrics().generation).toEqual({
        timedRequests: 2,
        totalTtftMs: 200,
        totalGenerationDurationMs: 300,
        totalThroughputOutputTokens: 20,
        totalTimedGenerationDurationMs: 300,
        totalOutputSpeedTokens: 40,
        totalOutputSpeedDurationMs: 500,
        last: {
          model: 'qwen3-coder',
          ttftMs: 100,
          generationDurationMs: 0,
          outputTokens: 20,
        },
      });
    });

    it('aggregates generation per model for the stats route only', () => {
      const add = (overrides: Partial<ApiResponseEvent>) =>
        service.addEvent(timedResponse(overrides), 'session-a');
      add({ generation_ms: 200 });
      add({ ttft_ms: 50, generation_ms: 100, output_token_count: 10 });
      add({ model: 'qwen-plus', ttft_ms: 300, generation_ms: 0 });
      add({ model: 'qwen-plus', prompt_id: 'prompt_suggestion' });

      const metrics = service.getMetricsForSession('session-a');
      expect(metrics.statsModels?.['qwen3-coder'].generation).toEqual({
        timedRequests: 2,
        totalTtftMs: 150,
        totalGenerationDurationMs: 300,
        totalThroughputOutputTokens: 30,
        totalTimedGenerationDurationMs: 300,
        totalOutputSpeedTokens: 30,
        totalOutputSpeedDurationMs: 450,
      });
      expect(metrics.statsModels?.['qwen-plus'].generation).toEqual({
        timedRequests: 1,
        totalTtftMs: 300,
        totalGenerationDurationMs: 0,
        totalThroughputOutputTokens: 0,
        totalTimedGenerationDurationMs: 0,
        totalOutputSpeedTokens: 20,
        totalOutputSpeedDurationMs: 300,
      });
      expect(metrics.models['qwen3-coder']).not.toHaveProperty('generation');
    });

    it('keeps a capped per-model timeline of timed responses', () => {
      vi.useFakeTimers();
      vi.setSystemTime(9_000);
      try {
        const add = (overrides: Partial<ApiResponseEvent>) =>
          service.addEvent(timedResponse(overrides), 'session-a');
        add({ 'event.timestamp': '2026-11-02T00:00:01.000Z' });
        add({
          'event.timestamp': '2026-11-02T00:00:02.000Z',
          subagent_name: 'explorer',
          generation_ms: 50,
        });
        // Untimed, internal, auxiliary, and timestamp-less events.
        add({ ttft_ms: undefined });
        add({ prompt_id: 'prompt_suggestion' });
        add({ prompt_id: 'generation:req-1' });
        add({ prompt_id: 'compress-1700000000000' });
        add({ 'event.timestamp': 'not a date', model: 'qwen-plus' });
        // Without a session id the stats route has no model buckets.
        service.addEvent(timedResponse());

        const metrics = service.getMetricsForSession('session-a');
        expect(metrics.statsModels?.['qwen3-coder'].timingSamples).toEqual([
          {
            at: Date.parse('2026-11-02T00:00:01.000Z'),
            ttftMs: 100,
            generationMs: 400,
            outputTokens: 20,
          },
          {
            at: Date.parse('2026-11-02T00:00:02.000Z'),
            ttftMs: 100,
            generationMs: 50,
            outputTokens: 20,
            source: 'explorer',
          },
        ]);
        expect(metrics.statsModels?.['qwen-plus'].timingSamples).toEqual([
          { at: 9_000, ttftMs: 100, generationMs: 400, outputTokens: 20 },
        ]);
        expect(metrics.models['qwen3-coder']).not.toHaveProperty(
          'timingSamples',
        );

        for (let i = 0; i < MAX_TIMING_SAMPLES + 5; i++) {
          add({ output_token_count: i });
        }
        const samples =
          service.getMetricsForSession('session-a').statsModels?.['qwen3-coder']
            .timingSamples ?? [];
        expect(samples).toHaveLength(MAX_TIMING_SAMPLES);
        expect(samples[0]?.outputTokens).toBe(5);
        expect(samples.at(-1)?.outputTokens).toBe(MAX_TIMING_SAMPLES + 4);
      } finally {
        vi.useRealTimers();
      }
    });

    it('records failures per model by status code, then error type', () => {
      const fail = (extra: Record<string, unknown>) =>
        service.addEvent(
          apiError('qwen3-coder', 10, 'boom', {
            'event.timestamp': '2026-11-02T00:00:03.000Z',
            ...extra,
          }),
          'session-a',
        );
      fail({ status_code: 429 });
      fail({ status_code: 429, subagent_name: 'explorer' });
      fail({ error_type: 'TimeoutError' });
      fail({ status_code: '', error_type: '__proto__' });
      fail({});

      const model =
        service.getMetricsForSession('session-a').statsModels?.['qwen3-coder'];
      expect(model?.api.totalErrors).toBe(5);
      expect({ ...model?.failures?.byKind }).toEqual({
        '429': 2,
        TimeoutError: 1,
        ['__proto__']: 1,
        unknown: 1,
      });
      expect(Object.getPrototypeOf(model?.failures?.byKind)).toBeNull();
      expect(model?.failures?.recent.map((f) => [f.kind, f.source])).toEqual([
        ['429', undefined],
        ['429', 'explorer'],
        ['TimeoutError', undefined],
        ['__proto__', undefined],
        ['unknown', undefined],
      ]);
      expect(model?.failures?.recent[0]?.at).toBe(
        Date.parse('2026-11-02T00:00:03.000Z'),
      );

      for (let i = 0; i < MAX_FAILURE_SAMPLES; i++) fail({ status_code: 500 });
      const failures =
        service.getMetricsForSession('session-a').statsModels?.['qwen3-coder']
          .failures;
      expect(failures?.recent).toHaveLength(MAX_FAILURE_SAMPLES);
      expect(failures?.byKind['500']).toBe(MAX_FAILURE_SAMPLES);
      expect(failures?.byKind['429']).toBe(2);
    });

    it('keeps failure kinds prototype-free after snapshot restore', () => {
      service.addEvent(
        apiError('qwen3-coder', 10, 'boom', { status_code: 503 }),
        'session-a',
      );
      service.restoreFromReplaySnapshot(service.snapshotForReplay('session-a'));

      const byKind =
        service.getMetricsForSession('session-a').statsModels?.['qwen3-coder']
          .failures?.byKind;
      expect(byKind?.['503']).toBe(1);
      expect(Object.getPrototypeOf(byKind)).toBeNull();
    });

    it('leaves events recorded without generation_ms out of timing', () => {
      service.addEvent(
        timedResponse({ ttft_ms: 1_500, generation_ms: undefined }),
      );

      expect(service.getMetrics().generation).toBeUndefined();
      expect(service.getMetrics().models['qwen3-coder'].tokens.candidates).toBe(
        20,
      );
    });

    it('counts every timed request towards output speed, short windows included', () => {
      service.addEvent(
        timedResponse({ generation_ms: 0, output_token_count: 95 }),
      );
      service.addEvent(
        timedResponse({ generation_ms: 99, output_token_count: 10 }),
      );

      // TTFT keeps the time of a burst above zero: 105 tokens over 299 ms.
      // The legacy generation-window sums still leave both windows out.
      expect(service.getMetrics().generation).toMatchObject({
        timedRequests: 2,
        totalTtftMs: 200,
        totalGenerationDurationMs: 0,
        totalThroughputOutputTokens: 0,
        totalTimedGenerationDurationMs: 99,
        totalOutputSpeedTokens: 105,
        totalOutputSpeedDurationMs: 299,
        last: { generationDurationMs: 99, outputTokens: 10 },
      });
    });

    it('keeps requests without reported output tokens out of output speed', () => {
      service.addEvent(
        timedResponse({ generation_ms: 900, output_token_count: 100 }),
      );
      service.addEvent(
        timedResponse({
          ttft_ms: 2_000,
          generation_ms: 1_000,
          output_token_count: 0,
        }),
      );

      // Both count towards TTFT and generation time; only the first has a
      // rate, so output speed stays 100 tokens over 1 s.
      expect(service.getMetrics().generation).toMatchObject({
        timedRequests: 2,
        totalTtftMs: 2_100,
        totalTimedGenerationDurationMs: 1_900,
        totalOutputSpeedTokens: 100,
        totalOutputSpeedDurationMs: 1_000,
      });
    });

    it('counts reasoning reported apart from the output in output speed', () => {
      // Gemini reports 800 hidden reasoning tokens apart from 200 visible
      // ones; the 8 s before the first visible output went to the reasoning.
      service.addEvent(
        apiResponse('gemini-2.5-pro', 10_000, [10, 200, 1_010, 0, 800], {
          auth_type: 'gemini',
          prompt_id: 'user-query',
          ttft_ms: 8_000,
          generation_ms: 2_000,
        }),
        'session-a',
      );

      const metrics = service.getMetricsForSession('session-a');
      expect(metrics.generation).toMatchObject({
        totalGenerationDurationMs: 2_000,
        totalThroughputOutputTokens: 200,
        totalOutputSpeedTokens: 1_000,
        totalOutputSpeedDurationMs: 10_000,
        last: { outputTokens: 1_000 },
      });
      expect(
        metrics.statsModels?.['gemini-2.5-pro'].timingSamples?.[0]
          ?.outputTokens,
      ).toBe(1_000);
    });

    it('keeps generation metrics isolated per session', () => {
      service.addEvent(timedResponse(), 'session-a');
      service.addEvent(
        timedResponse({ model: 'qwen-plus', ttft_ms: 250 }),
        'session-b',
      );

      expect(
        service.getMetricsForSession('session-a').generation?.last?.model,
      ).toBe('qwen3-coder');
      expect(
        service.getMetricsForSession('session-b').generation?.last?.model,
      ).toBe('qwen-plus');
    });

    it('clears generation metrics when the service resets', () => {
      service.addEvent(timedResponse());
      expect(service.getMetrics().generation).toBeDefined();

      service.reset();

      expect(service.getMetrics().generation).toBeUndefined();
    });
  });

  describe('API Error Event Processing', () => {
    it('should process a single ApiErrorEvent', () => {
      service.addEvent(apiError('gemini-2.5-pro', 300, 'Something went wrong'));

      expect(service.getMetrics().models['gemini-2.5-pro']).toEqual(
        mainOnly([1, 1, 300], [0, 0, 0, 0, 0], 300),
      );
    });

    it('should aggregate ApiErrorEvents and ApiResponseEvents', () => {
      service.addEvent(proResponse());
      service.addEvent(apiError('gemini-2.5-pro', 300, 'Something went wrong'));

      expect(service.getMetrics().models['gemini-2.5-pro']).toEqual(
        mainOnly([2, 1, 800], [10, 20, 30, 5, 2], 300),
      );
    });
  });

  describe('Subagent Source Attribution', () => {
    const SID = '11111111-1111-1111-1111-111111111111';

    it('attributes API calls without subagent_name to MAIN_SOURCE', () => {
      service.addEvent(apiResponse('glm-5', 100, [10, 5, 15, 0, 0]));

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(Object.keys(modelMetrics.bySource)).toEqual([MAIN_SOURCE]);
      expect(modelMetrics.bySource[MAIN_SOURCE].api.totalRequests).toBe(1);
      expect(modelMetrics.api.totalRequests).toBe(1);
    });

    it('splits a single model between main and a subagent', () => {
      service.addEvent(apiResponse('glm-5', 200, [100, 50, 150, 20, 0]));
      service.addEvent(
        apiResponse('glm-5', 80, [40, 10, 50, 0, 0], {
          subagent_name: 'echoer',
        }),
      );

      const modelMetrics = service.getMetrics().models['glm-5'];
      // Aggregate spans both main and subagent calls
      expect(modelMetrics.api.totalRequests).toBe(2);
      expect(modelMetrics.api.totalLatencyMs).toBe(280);
      expect(modelMetrics.tokens.prompt).toBe(140);
      expect(modelMetrics.tokens.total).toBe(200);
      // Per-source breakdown isolates each contributor
      expect(new Set(Object.keys(modelMetrics.bySource))).toEqual(
        new Set([MAIN_SOURCE, 'echoer']),
      );
      expect(modelMetrics.bySource[MAIN_SOURCE].api.totalRequests).toBe(1);
      expect(modelMetrics.bySource[MAIN_SOURCE].tokens.prompt).toBe(100);
      expect(modelMetrics.bySource['echoer'].api.totalRequests).toBe(1);
      expect(modelMetrics.bySource['echoer'].tokens.prompt).toBe(40);
    });

    it('splits two subagents sharing a model into distinct source buckets', () => {
      const makeEvent = (subagent_name: string, duration: number) =>
        apiResponse('glm-5', duration, [10, 5, 15, 0, 0], { subagent_name });

      service.addEvent(makeEvent('alpha', 50));
      service.addEvent(makeEvent('bravo', 70));

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(modelMetrics.api.totalRequests).toBe(2);
      expect(Object.keys(modelMetrics.bySource).sort()).toEqual([
        'alpha',
        'bravo',
      ]);
      expect(modelMetrics.bySource['alpha'].api.totalRequests).toBe(1);
      expect(modelMetrics.bySource['bravo'].api.totalRequests).toBe(1);
      // Main bucket should NOT be created when no main-origin event arrived
      expect(modelMetrics.bySource[MAIN_SOURCE]).toBeUndefined();
    });

    it('preserves name buckets and records metrics by invocation id', () => {
      const makeEvent = (subagent_id: string, prompt: number) =>
        apiResponse('glm-5', 10, [prompt, 0, prompt, 0, 0], {
          subagent_name: 'general-purpose',
          subagent_id,
          subagent_type: 'general-purpose',
          subagent_task_name: 'query weather',
        });

      service.addEvent(makeEvent('id-1', 40), SID);
      service.addEvent(makeEvent('id-2', 60), SID);

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(Object.keys(modelMetrics.bySource)).toEqual(['general-purpose']);
      expect(modelMetrics.bySource['general-purpose'].tokens.prompt).toBe(100);
      expect(service.getMetrics().sourceMetrics).toBeUndefined();
      const sessionMetrics = service.getMetricsForSession(SID);
      expect(sessionMetrics.sourceMetrics?.['id-1'].tokens.prompt).toBe(40);
      expect(sessionMetrics.sourceMetrics?.['id-2'].tokens.prompt).toBe(60);
      expect(sessionMetrics.sourceMeta).toEqual({
        'id-1': { name: 'query weather', type: 'general-purpose' },
        'id-2': { name: 'query weather', type: 'general-purpose' },
      });
    });

    it('keeps invocation maps prototype-free after snapshot restore', () => {
      const sessionId = 'session-snapshot';
      const event = apiResponse('qwen', 1, [1, 0, 1, 0, 0], {
        subagent_id: 'constructor',
        subagent_type: 'Explore',
        subagent_task_name: 'inspect',
      });

      service.addEvent(event, sessionId);
      const snapshot = service.snapshotForReplay(sessionId);
      service.restoreFromReplaySnapshot(snapshot);
      service.addEvent(event, sessionId);

      const metrics = service.getMetricsForSession(sessionId);
      expect(metrics.sourceMetrics?.['constructor'].tokens.prompt).toBe(2);
      expect(Object.getPrototypeOf(metrics.sourceMetrics)).toBeNull();
      expect(Object.getPrototypeOf(metrics.sourceMeta)).toBeNull();
      expect(Object.getPrototypeOf(metrics.statsModels)).toBeNull();
    });

    it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
      'preserves model %s after cloning and replay restore',
      (modelName) => {
        const service = new UiTelemetryService();
        const event = apiResponse(modelName, 10, [100, 20, 120, 0, 0]);
        service.addEvent(event, 'session-a');
        const snapshot = service.snapshotForReplay('session-a');
        service.addEvent(event, 'session-a');

        expect(
          service.getMetricsForSession('session-a').models[modelName],
        ).toMatchObject({
          api: { totalRequests: 2 },
          tokens: { prompt: 200, candidates: 40, total: 240 },
        });
        expect(Object.getPrototypeOf(snapshot.metrics.models)).toBeNull();

        service.restoreFromReplaySnapshot(snapshot);
        service.addEvent(event, 'session-a');

        expect(
          service.getMetricsForSession('session-a').models[modelName],
        ).toMatchObject({
          api: { totalRequests: 2 },
          tokens: { prompt: 200, candidates: 40, total: 240 },
        });
        expect(
          Object.getPrototypeOf(
            service.getMetricsForSession('session-a').models,
          ),
        ).toBeNull();
        expect(service.getLiveMetrics().models[modelName].tokens.total).toBe(
          240,
        );
      },
    );

    it('restores legacy invocation ids from session-scoped prompt ids', () => {
      const addResponse = (
        subagentId: string,
        round: number,
        prompt: number,
        subagentName = 'general-purpose',
      ) =>
        service.addEvent(
          apiResponse('glm-5', 10, [prompt, 0, prompt, 0, 0], {
            prompt_id: `${SID}#${subagentId}#${round}`,
            subagent_name: subagentName,
          }),
          SID,
        );

      addResponse('general-purpose-a83536b9', 1, 40);
      addResponse('general-purpose-a83536b9', 2, 60);
      addResponse('Explore-8384d783', 1, 20, 'query weather');
      service.addEvent(
        apiError('glm-5', 10, 'boom', {
          prompt_id: `${SID}#Explore-8384d783#2`,
          subagent_name: 'query weather',
        }),
        SID,
      );

      const metrics = service.getMetricsForSession(SID);
      expect(metrics.sourceMetrics?.['general-purpose-a83536b9']).toMatchObject(
        {
          api: { totalRequests: 2, totalErrors: 0 },
          tokens: { prompt: 100, total: 100 },
        },
      );
      expect(metrics.sourceMetrics?.['Explore-8384d783']).toMatchObject({
        api: { totalRequests: 2, totalErrors: 1 },
        tokens: { prompt: 20, total: 20 },
      });
      expect(metrics.sourceMeta).toEqual({
        'general-purpose-a83536b9': {
          name: 'general-purpose',
          type: 'general-purpose',
        },
        'Explore-8384d783': {
          name: 'query weather',
          type: 'query weather',
        },
      });
      expect(service.getMetrics().sourceMetrics).toBeUndefined();
    });

    it('prefers an explicit invocation id over the legacy prompt id', () => {
      service.addEvent(
        apiResponse('glm-5', 10, [40, 0, 40, 0, 0], {
          prompt_id: `${SID}#legacy-id#1`,
          subagent_name: 'general-purpose',
          subagent_id: 'explicit-id',
        }),
        SID,
      );

      expect(
        Object.keys(service.getMetricsForSession(SID).sourceMetrics ?? {}),
      ).toEqual(['explicit-id']);
    });

    it.each([
      { promptId: '11111111-1111-1111-1111-111111111111#agent-id#1' },
      { promptId: 'other-session#agent-id#1', subagentName: 'agent' },
      {
        promptId: '11111111-1111-1111-1111-111111111111##1',
        subagentName: 'agent',
      },
      {
        promptId: '11111111-1111-1111-1111-111111111111#agent-id#x',
        subagentName: 'agent',
      },
      { promptId: 'prompt_suggestion', subagentName: 'agent' },
    ])(
      'does not infer an invocation id from unrelated prompt id $promptId',
      ({ promptId, subagentName }) => {
        service.addEvent(
          apiResponse('glm-5', 10, [40, 0, 40, 0, 0], {
            prompt_id: promptId,
            subagent_name: subagentName,
          }),
          SID,
        );

        expect(service.getMetricsForSession(SID).sourceMetrics).toBeUndefined();
      },
    );

    it.each([
      { prompt: 40, cached: 5, candidates: 10, thoughts: 2, expected: 52 },
      { prompt: 40, cached: 5, candidates: 10, thoughts: 20, expected: 70 },
      { prompt: 0, cached: 40, candidates: 10, thoughts: 2, expected: 52 },
    ])(
      'falls back when total tokens are omitted ($candidates candidates, $thoughts thoughts)',
      ({ prompt, cached, candidates, thoughts, expected }) => {
        service.addEvent(
          apiResponse('glm-5', 10, [prompt, candidates, 0, cached, thoughts], {
            subagent_name: 'general-purpose',
            subagent_id: 'id-1',
          }),
          SID,
        );

        const metrics = service.getMetrics();
        const session = service.getMetricsForSession(SID);
        expect(metrics.models['glm-5'].tokens.total).toBe(0);
        expect(
          metrics.models['glm-5'].bySource['general-purpose'].tokens.total,
        ).toBe(0);
        expect(metrics.sourceMetrics).toBeUndefined();
        expect(session.models['glm-5'].tokens.total).toBe(0);
        expect(
          session.models['glm-5'].bySource['general-purpose'].tokens.total,
        ).toBe(0);
        expect(session.statsModels?.['glm-5'].tokens.total).toBe(expected);
        expect(session.sourceMetrics?.['id-1'].tokens.total).toBe(expected);
      },
    );

    it.each(['openai', 'openai-responses', 'qwen-oauth'])(
      'does not double-count reasoning for %s events',
      (authType) => {
        service.addEvent(
          apiResponse('openai-model', 10, [40, 10, 0, 0, 2], {
            auth_type: authType,
          }),
          SID,
        );

        expect(service.getMetrics().models['openai-model'].tokens.total).toBe(
          0,
        );
        expect(
          service.getMetricsForSession(SID).statsModels?.['openai-model'].tokens
            .total,
        ).toBe(50);
      },
    );

    it('preserves richer invocation metadata from earlier events', () => {
      const event = (extra: Record<string, unknown> = {}) =>
        apiResponse('glm-5', 10, [10, 0, 10, 0, 0], {
          subagent_name: 'general-purpose',
          subagent_id: 'id-1',
          ...extra,
        });

      service.addEvent(
        event({
          subagent_type: 'code-reviewer',
          subagent_task_name: 'review the diff',
        }),
        SID,
      );
      service.addEvent(event(), SID);

      expect(service.getMetricsForSession(SID).sourceMeta?.['id-1']).toEqual({
        name: 'review the diff',
        type: 'code-reviewer',
      });
    });

    it('keeps API error invocation details scoped to the session', () => {
      service.addEvent(
        apiError('glm-5', 10, 'failed', {
          subagent_name: 'general-purpose',
          subagent_id: 'error-id',
        }),
        SID,
      );

      expect(service.getMetrics().sourceMetrics).toBeUndefined();
      expect(service.getMetrics().sourceMeta).toBeUndefined();
      expect(
        service.getMetricsForSession(SID).sourceMetrics?.['error-id'].api,
      ).toMatchObject({ totalRequests: 1, totalErrors: 1 });

      service.removeSession(SID);
      expect(service.getMetricsForSession(SID).sourceMetrics).toBeUndefined();
    });

    it('handles a subagent named after an Object.prototype member without crashing', () => {
      // `constructor` is a valid subagent name. A plain-object `bySource`
      // would find `Object.prototype.constructor` on the truthiness check,
      // skip bucket creation and crash aggregation; the prototype-free map
      // prevents this.
      const event = apiResponse('glm-5', 100, [10, 5, 15, 0, 0], {
        subagent_name: 'constructor',
      });

      expect(() => service.addEvent(event)).not.toThrow();

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(modelMetrics.bySource['constructor']).toBeDefined();
      expect(modelMetrics.bySource['constructor'].api.totalRequests).toBe(1);
      expect(modelMetrics.bySource['constructor'].tokens.prompt).toBe(10);
      // Sanity: the Object prototype member was not actually mutated.
      expect(typeof modelMetrics.bySource['constructor']).toBe('object');
    });

    it('attributes API errors to the subagent source bucket', () => {
      service.addEvent(
        apiError('glm-5', 150, 'boom', { subagent_name: 'alpha' }),
      );

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(modelMetrics.api.totalErrors).toBe(1);
      expect(modelMetrics.bySource['alpha'].api.totalErrors).toBe(1);
      expect(modelMetrics.bySource[MAIN_SOURCE]).toBeUndefined();
    });
  });

  describe('Tool Call Event Processing', () => {
    it.each([
      [
        'should process a single successful ToolCallEvent',
        true,
        150,
        ToolConfirmationOutcome.ProceedOnce,
        ToolCallDecision.ACCEPT,
        1,
      ],
      [
        'should process a single failed ToolCallEvent',
        false,
        200,
        ToolConfirmationOutcome.Cancel,
        ToolCallDecision.REJECT,
        0,
      ],
      [
        'should process a single cancelled ToolCallEvent',
        'cancelled',
        180,
        ToolConfirmationOutcome.Cancel,
        ToolCallDecision.REJECT,
        0,
      ],
    ] as const)(
      '%s',
      (_title, status, duration, outcome, decision, success) => {
        addToolCall('test_tool', status, duration, outcome);
        const { tools } = service.getMetrics();

        expect(tools.totalCalls).toBe(1);
        expect(tools.totalSuccess).toBe(success);
        expect(tools.totalFail).toBe(1 - success);
        expect(tools.totalDurationMs).toBe(duration);
        expect(tools.totalDecisions[decision]).toBe(1);
        expect(tools.byName['test_tool']).toEqual({
          count: 1,
          success,
          fail: 1 - success,
          durationMs: duration,
          decisions: decisions({ [decision]: 1 }),
        });
      },
    );

    it('should process a ToolCallEvent with modify decision', () => {
      addToolCall(
        'test_tool',
        true,
        250,
        ToolConfirmationOutcome.ModifyWithEditor,
      );
      const { tools } = service.getMetrics();

      expect(tools.totalDecisions[ToolCallDecision.MODIFY]).toBe(1);
      expect(tools.byName['test_tool'].decisions[ToolCallDecision.MODIFY]).toBe(
        1,
      );
    });

    it('should process a ToolCallEvent without a decision', () => {
      addToolCall('test_tool', true, 100);
      const { tools } = service.getMetrics();

      expect(tools.totalDecisions).toEqual(decisions());
      expect(tools.byName['test_tool'].decisions).toEqual(decisions());
    });

    it('should aggregate multiple ToolCallEvents for the same tool', () => {
      addToolCall('test_tool', true, 100, ToolConfirmationOutcome.ProceedOnce);
      addToolCall('test_tool', false, 150, ToolConfirmationOutcome.Cancel);
      const { tools } = service.getMetrics();

      expect(tools.totalCalls).toBe(2);
      expect(tools.totalSuccess).toBe(1);
      expect(tools.totalFail).toBe(1);
      expect(tools.totalDurationMs).toBe(250);
      expect(tools.totalDecisions[ToolCallDecision.ACCEPT]).toBe(1);
      expect(tools.totalDecisions[ToolCallDecision.REJECT]).toBe(1);
      expect(tools.byName['test_tool']).toEqual({
        count: 2,
        success: 1,
        fail: 1,
        durationMs: 250,
        decisions: decisions({
          [ToolCallDecision.ACCEPT]: 1,
          [ToolCallDecision.REJECT]: 1,
        }),
      });
    });

    it('should handle ToolCallEvents for different tools', () => {
      addToolCall('tool_A', true, 100);
      addToolCall('tool_B', false, 200);
      const { tools } = service.getMetrics();

      expect(tools.totalCalls).toBe(2);
      expect(tools.totalSuccess).toBe(1);
      expect(tools.totalFail).toBe(1);
      expect(tools.byName['tool_A']).toBeDefined();
      expect(tools.byName['tool_B']).toBeDefined();
      expect(tools.byName['tool_A'].count).toBe(1);
      expect(tools.byName['tool_B'].count).toBe(1);
    });

    it('redacts function_args for structured_output calls while preserving metrics', () => {
      const toolCall = createFakeCompletedToolCall(
        'structured_output',
        true,
        250,
        ToolConfirmationOutcome.ProceedOnce,
      );
      // The fake hardcodes args to { foo: 'bar' }; in the real structured-output
      // flow this is the user's extracted payload, which ToolCallEvent must not
      // pass through to telemetry.
      (toolCall.request as { args: Record<string, unknown> }).args = {
        secret: 'extracted private value',
      };

      const event = new ToolCallEvent(toolCall);

      expect(event.function_name).toBe('structured_output');
      expect(event.function_args).not.toHaveProperty('secret');
      expect(event.function_args).toEqual({
        __redacted: 'structured_output payload (see stdout result)',
      });

      // Metrics still flow through normally — duration, success, decision.
      service.addEvent(toolEvent(event));

      const { tools } = service.getMetrics();
      expect(tools.totalCalls).toBe(1);
      expect(tools.totalSuccess).toBe(1);
      expect(tools.totalDurationMs).toBe(250);
      expect(tools.byName['structured_output']).toMatchObject({
        count: 1,
        success: 1,
        durationMs: 250,
      });
    });

    it('does not redact function_args for non-structured_output tools', () => {
      const toolCall = createFakeCompletedToolCall(
        'write_file',
        true,
        100,
        ToolConfirmationOutcome.ProceedOnce,
      );
      (toolCall.request as { args: Record<string, unknown> }).args = {
        path: '/tmp/x',
        content: 'hello',
      };

      expect(new ToolCallEvent(toolCall).function_args).toEqual({
        path: '/tmp/x',
        content: 'hello',
      });
    });
  });

  describe('Skill Invocation Metrics', () => {
    it('aggregates successful and failed skill invocations by name', () => {
      service.recordSkillInvocation('review', true);
      service.recordSkillInvocation('review', false);
      service.recordSkillInvocation('testing', true);

      expect(service.getMetrics().skills).toEqual(
        skillTotals(3, 2, 1, {
          review: { count: 2, success: 1, fail: 1 },
          testing: { count: 1, success: 1, fail: 0 },
        }),
      );
    });

    it('handles skill names that collide with object prototype keys', () => {
      service.recordSkillInvocation('constructor', true);
      service.recordSkillInvocation('__proto__', false);

      expect(service.getMetrics().skills?.byName['constructor']).toEqual({
        count: 1,
        success: 1,
        fail: 0,
      });
      expect(service.getMetrics().skills?.byName['__proto__']).toEqual({
        count: 1,
        success: 0,
        fail: 1,
      });
    });
  });

  describe('resetLastPromptTokenCount', () => {
    const addInitialEvent = () =>
      service.addEvent(
        apiResponse('gemini-2.5-pro', 500, [100, 200, 300, 50, 20]),
      );

    it('should reset the last prompt token count to 0', () => {
      addInitialEvent();
      expect(service.getLastPromptTokenCount()).toBe(0);

      service.setLastPromptTokenCount(0);
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should emit an update event when resetLastPromptTokenCount is called', () => {
      const spy = vi.fn();
      service.on('update', spy);
      addInitialEvent();
      spy.mockClear(); // focus on the reset call

      service.setLastPromptTokenCount(0);

      expect(spy).toHaveBeenCalledOnce();
      const { metrics, lastPromptTokenCount } = spy.mock.calls[0][0];
      expect(metrics).toBeDefined();
      expect(lastPromptTokenCount).toBe(0);
    });

    it('should not affect other metrics when resetLastPromptTokenCount is called', () => {
      addInitialEvent();
      const metricsBefore = service.getMetrics();

      service.setLastPromptTokenCount(0);

      expect(service.getMetrics()).toEqual(metricsBefore);
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should work correctly when called multiple times', () => {
      const spy = vi.fn();
      service.on('update', spy);
      addInitialEvent();
      expect(service.getLastPromptTokenCount()).toBe(0);

      service.setLastPromptTokenCount(0);
      expect(service.getLastPromptTokenCount()).toBe(0);

      // Reset again - should still be 0 and still emit event
      spy.mockClear();
      service.setLastPromptTokenCount(0);
      expect(service.getLastPromptTokenCount()).toBe(0);
      expect(spy).toHaveBeenCalledOnce();
    });

    it('should correctly set status field for success/error/cancelled calls', () => {
      const successEvent = fakeToolEvent('success_tool', true, 100);
      const errorEvent = fakeToolEvent('error_tool', false, 150);
      const cancelledEvent = fakeToolEvent('cancelled_tool', 'cancelled', 200);

      expect(successEvent.status).toBe('success');
      expect(errorEvent.status).toBe('error');
      expect(cancelledEvent.status).toBe('cancelled');

      // Backward compatibility with the success field
      expect(successEvent.success).toBe(true);
      expect(errorEvent.success).toBe(false);
      expect(cancelledEvent.success).toBe(false);
    });
  });

  describe('Tool Call Event with Line Count Metadata', () => {
    const addWithMetadata = (metadata: Record<string, unknown>) =>
      service.addEvent(
        toolEvent(fakeToolEvent('test_tool', true, 100), { metadata }),
      );

    it('should aggregate valid line count metadata', () => {
      addWithMetadata({ model_added_lines: 10, model_removed_lines: 5 });

      const metrics = service.getMetrics();
      expect(metrics.files.totalLinesAdded).toBe(10);
      expect(metrics.files.totalLinesRemoved).toBe(5);
    });

    it('should ignore null/undefined values in line count metadata', () => {
      addWithMetadata({
        model_added_lines: null,
        model_removed_lines: undefined,
      });

      const metrics = service.getMetrics();
      expect(metrics.files.totalLinesAdded).toBe(0);
      expect(metrics.files.totalLinesRemoved).toBe(0);
    });
  });

  describe('Per-Session Metrics Isolation', () => {
    const SESSION_A = 'session-aaa';
    const SESSION_B = 'session-bbb';

    it('should isolate metrics by sessionId', () => {
      service.addEvent(makeApiEvent('model-a', 100), SESSION_A);
      service.addEvent(makeApiEvent('model-b', 200), SESSION_B);

      const metricsA = service.getMetricsForSession(SESSION_A);
      const metricsB = service.getMetricsForSession(SESSION_B);

      expect(metricsA.models['model-a']?.tokens.prompt).toBe(100);
      expect(metricsA.models['model-b']).toBeUndefined();

      expect(metricsB.models['model-b']?.tokens.prompt).toBe(200);
      expect(metricsB.models['model-a']).toBeUndefined();
    });

    it('should still accumulate to global metrics', () => {
      service.addEvent(makeApiEvent('model-x', 100), SESSION_A);
      service.addEvent(makeApiEvent('model-x', 200), SESSION_B);

      expect(service.getMetrics().models['model-x']?.tokens.prompt).toBe(300);
    });

    it('should return empty metrics for unknown session', () => {
      const metrics = service.getMetricsForSession('unknown');
      expect(metrics.models).toEqual({});
      expect(metrics.tools.totalCalls).toBe(0);
    });

    it('should handle events without sessionId (global only)', () => {
      service.addEvent(makeApiEvent('model-z', 50));

      expect(service.getMetrics().models['model-z']?.tokens.prompt).toBe(50);
      expect(service.getMetricsForSession('any-session').models).toEqual({});
    });

    it('resetSession should clear only that session', () => {
      service.addEvent(makeApiEvent('m', 100), SESSION_A);
      service.addEvent(makeApiEvent('m', 200), SESSION_B);

      service.resetSession(SESSION_A);

      expect(service.getMetricsForSession(SESSION_A).models).toEqual({});
      expect(
        service.getMetricsForSession(SESSION_B).models['m']?.tokens.prompt,
      ).toBe(200);
      // Global should not be affected
      expect(service.getMetrics().models['m']?.tokens.prompt).toBe(300);
    });

    it('resetSession should clear the cached-content mirror', () => {
      service.setLastCachedContentTokenCount(42);
      service.resetSession(SESSION_A);
      expect(service.getLastCachedContentTokenCount()).toBe(0);
    });

    it('removeSession should prevent late events from recreating bucket', () => {
      service.addEvent(makeApiEvent('m', 100), SESSION_A);
      service.removeSession(SESSION_A);

      // Late event after removal must not recreate the session bucket...
      service.addEvent(makeApiEvent('m', 50), SESSION_A);
      expect(service.getMetricsForSession(SESSION_A).models).toEqual({});

      // ...but global should still accumulate
      expect(service.getMetrics().models['m']?.tokens.prompt).toBe(150);
    });

    it('resetSession should re-enable a closed session', () => {
      service.addEvent(makeApiEvent('m', 100), SESSION_A);
      service.removeSession(SESSION_A);

      service.resetSession(SESSION_A); // re-open
      service.addEvent(makeApiEvent('m', 50), SESSION_A);

      expect(
        service.getMetricsForSession(SESSION_A).models['m']?.tokens.prompt,
      ).toBe(50);
    });

    it('should isolate tool call metrics by session', () => {
      service.addEvent(makeToolEvent('Read'), SESSION_A);
      service.addEvent(makeToolEvent('Write'), SESSION_B);
      service.addEvent(makeToolEvent('Read'), SESSION_B);

      const metricsA = service.getMetricsForSession(SESSION_A);
      const metricsB = service.getMetricsForSession(SESSION_B);

      expect(metricsA.tools.totalCalls).toBe(1);
      expect(metricsA.tools.byName['Read']?.count).toBe(1);
      expect(metricsA.tools.byName['Write']).toBeUndefined();

      expect(metricsB.tools.totalCalls).toBe(2);
      expect(metricsB.tools.byName['Write']?.count).toBe(1);
      expect(metricsB.tools.byName['Read']?.count).toBe(1);
    });

    it('keeps unknown wrapper time separate from classified tool durations', () => {
      const exec = fakeToolEvent('exec', true, 5_000);
      service.addReplayedEvent(toolEvent(exec), SESSION_A);
      service.addReplayedEvent(
        toolEvent(exec, { duration_overlap_ms: 4_000 }),
        SESSION_A,
      );
      service.addEvent(toolEvent(exec, { duration_overlap_ms: 0 }), SESSION_A);
      service.addEvent(
        toolEvent(exec, { duration_overlap_ms: 6_000 }),
        SESSION_A,
      );
      service.addEvent(
        toolEvent(exec, { duration_attributed_ms: 2_000 }),
        SESSION_A,
      );
      service.addReplayedEvent(
        toolEvent(exec, {
          duration_attributed_ms: 1_000,
          duration_overlap_ms: 3_000,
        }),
        SESSION_A,
      );
      service.addEvent(
        toolEvent(exec, {
          duration_attributed_ms: 3_000,
          duration_overlap_ms: 3_000,
        }),
        SESSION_A,
      );

      expect(service.getMetricsForSession(SESSION_A).tools).toMatchObject({
        totalCalls: 7,
        totalDurationMs: 35_000,
        byName: {
          exec: {
            count: 7,
            durationMs: 35_000,
            timing: { attributedMs: 9_000, overlapMs: 7_000 },
          },
        },
      });
    });

    it('should isolate skill invocation metrics by session', () => {
      service.recordSkillInvocation('review', true, SESSION_A);
      service.recordSkillInvocation('review', false, SESSION_B);
      service.recordSkillInvocation('testing', true, SESSION_B);

      expect(service.getMetricsForSession(SESSION_A).skills).toEqual(
        skillTotals(1, 1, 0, { review: { count: 1, success: 1, fail: 0 } }),
      );
      expect(service.getMetricsForSession(SESSION_B).skills).toEqual(
        skillTotals(2, 1, 1, {
          review: { count: 1, success: 0, fail: 1 },
          testing: { count: 1, success: 1, fail: 0 },
        }),
      );
    });

    it('removeSession should prevent late skill metrics from recreating bucket', () => {
      service.recordSkillInvocation('review', true, SESSION_A);
      service.removeSession(SESSION_A);

      service.recordSkillInvocation('review', false, SESSION_A);

      expect(service.getMetricsForSession(SESSION_A).skills).toEqual(
        skillTotals(0, 0, 0),
      );
      expect(service.getMetrics().skills?.byName['review']).toEqual({
        count: 2,
        success: 1,
        fail: 1,
      });
    });

    it('resetSession should not clear global metrics (replay scenario)', () => {
      const prompt = (sessionId?: string) =>
        (sessionId
          ? service.getMetricsForSession(sessionId)
          : service.getMetrics()
        ).models['m']?.tokens.prompt;
      // Session A active, session B being resumed
      service.addEvent(makeApiEvent('m', 100), SESSION_A);
      service.addEvent(makeApiEvent('m', 200), SESSION_B);

      // Resume session B: resetSession only clears B's bucket
      service.resetSession(SESSION_B);

      expect(prompt(SESSION_A)).toBe(100);
      expect(service.getMetricsForSession(SESSION_B).models).toEqual({});
      // Global NOT cleared (still has both sessions' original data)
      expect(prompt()).toBe(300);

      // Replay events into session B: B holds only replayed data, global
      // accumulates the replay too
      service.addEvent(makeApiEvent('m', 50), SESSION_B);
      expect(prompt(SESSION_B)).toBe(50);
      expect(prompt()).toBe(350);
    });

    it('#closedSessions should be bounded', () => {
      // Add more than MAX_CLOSED_SESSIONS
      for (let i = 0; i < 1005; i++) {
        service.addEvent(makeApiEvent('m', 1), `session-${i}`);
        service.removeSession(`session-${i}`);
      }
      // The oldest session was evicted from closedSessions, so a late event
      // to it creates a new bucket
      service.addEvent(makeApiEvent('m', 99), 'session-0');
      expect(
        service.getMetricsForSession('session-0').models['m']?.tokens.prompt,
      ).toBe(99);
    });
  });

  it('replays the overlap correction together with late API timing', () => {
    const sessionId = 'late-api-session';
    service.addReplayedEvent(
      toolEvent(fakeToolEvent('shell', true, 1_000)),
      sessionId,
    );
    service.addReplayedEvent(
      toolEvent(fakeToolEvent('read_file', true, 500)),
      sessionId,
    );
    const tool = () =>
      service.getMetricsForSession(sessionId).tools.byName['shell'];
    expect(tool()?.timing).toBeUndefined();
    service.addReplayedEvent(
      apiResponse('model', 400, [100, 0, 100, 0, 0], {
        tool_api_overlap_adjustment: {
          functionName: 'shell',
          promptId: 'turn',
          callId: 'call',
          overlapMs: 250,
          attributedDeltaMs: 750,
          additional: [
            {
              functionName: 'read_file',
              overlapMs: 200,
              attributedDeltaMs: 300,
            },
          ],
        },
      }),
      sessionId,
    );
    expect(tool()).toMatchObject({
      count: 1,
      durationMs: 1_000,
      timing: { attributedMs: 750, overlapMs: 250 },
    });
    expect(
      service.getMetricsForSession(sessionId).tools.byName['read_file'],
    ).toMatchObject({
      count: 1,
      durationMs: 500,
      timing: { attributedMs: 300, overlapMs: 200 },
    });
  });

  describe('Replay snapshot / restore (session-swap undo, #9833)', () => {
    const SESSION_A = 'session-aaa';
    const SESSION_B = 'session-bbb';
    const SESSION_C = 'session-ccc';

    const replayEvent = (
      model: string,
      inputTokens: number,
      subagent?: string,
    ) => makeApiEvent(model, inputTokens, { subagent_name: subagent });

    it('round-trips the whole observable surface', () => {
      // Rich pre-swap state: two models, a per-source breakdown, tool and
      // skill calls, two live buckets, token counts.
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      service.addEvent(replayEvent('model-b', 200, 'sub-1'), SESSION_A);
      service.addEvent(makeToolEvent('read_file'), SESSION_A);
      service.recordSkillInvocation('skill-a', true, SESSION_A);
      service.addEvent(replayEvent('model-a', 300), SESSION_B);
      service.setLastPromptTokenCount(42);
      service.setLastCachedContentTokenCount(7);
      const preGlobal = structuredClone(service.getMetrics());
      const preA = structuredClone(service.getMetricsForSession(SESSION_A));
      const preB = structuredClone(service.getMetricsForSession(SESSION_B));

      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);

      // The replay + its fallout: new events into the aggregate and both
      // buckets, token counts moved, the outgoing bucket wiped by the
      // rollback's resetSession, a replay-created phantom state.
      service.resetSession(SESSION_B);
      service.addEvent(replayEvent('model-c', 999), SESSION_B);
      service.resetSession(SESSION_A);
      service.addEvent(replayEvent('model-c', 111), SESSION_A);
      service.setLastPromptTokenCount(999);
      service.setLastCachedContentTokenCount(999);

      service.restoreFromReplaySnapshot(snapshot);

      expect(service.getMetrics()).toEqual(preGlobal);
      expect(service.getMetricsForSession(SESSION_A)).toEqual(preA);
      expect(service.getMetricsForSession(SESSION_B)).toEqual(preB);
      expect(service.getLastPromptTokenCount()).toBe(42);
      expect(service.getLastCachedContentTokenCount()).toBe(7);
    });

    it('drops a bucket the replay created and restores the closed flag', () => {
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      // SESSION_B has no bucket yet and is marked closed — exactly the state
      // a resume of a finished session starts from.
      service.removeSession(SESSION_B);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);

      // The replay creates B's bucket and reopens it.
      service.resetSession(SESSION_B);
      service.addEvent(replayEvent('model-a', 50), SESSION_B);
      expect(service.getMetricsForSession(SESSION_B).models).not.toEqual({});

      service.restoreFromReplaySnapshot(snapshot);

      // No leftover bucket reading as a live session; closed flag restored —
      // a fresh event for B must NOT land in a per-session bucket (closed
      // sessions are excluded from per-session accumulation).
      expect(service.getMetricsForSession(SESSION_B).models).toEqual({});
      service.addEvent(replayEvent('model-a', 77), SESSION_B);
      expect(service.getMetricsForSession(SESSION_B).models).toEqual({});
      // ...but the aggregate still counts it.
      expect(service.getMetrics().models['model-a']?.api.totalRequests).toBe(2);
    });

    it('keeps the bySource null prototype across restore', () => {
      // The bySource maps are prototype-free (crash guard for subagent names
      // like "constructor"); structuredClone silently re-arms the prototype,
      // so snapshot/restore must re-null it.
      service.addEvent(replayEvent('model-a', 100, 'constructor'), SESSION_A);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);
      service.addEvent(replayEvent('model-a', 100), SESSION_B);
      service.restoreFromReplaySnapshot(snapshot);

      const bySource =
        service.getMetrics().models['model-a']?.bySource ??
        service.getMetricsForSession(SESSION_A).models['model-a']?.bySource;
      expect(bySource).toBeDefined();
      expect(Object.getPrototypeOf(bySource)).toBeNull();
      expect(bySource!['constructor']?.api.totalRequests).toBe(1);
      // The live accumulation path must keep working after the restore.
      service.addEvent(replayEvent('model-a', 5, 'constructor'), SESSION_A);
      expect(bySource!['constructor']?.api.totalRequests).toBe(2);
    });

    it('does not touch unrelated sessions', () => {
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      service.addEvent(replayEvent('model-a', 55), SESSION_C);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);
      service.addEvent(replayEvent('model-a', 999), SESSION_B);

      service.restoreFromReplaySnapshot(snapshot);

      expect(
        service.getMetricsForSession(SESSION_C).models['model-a']?.tokens
          .prompt,
      ).toBe(55);
    });

    it('emits update so keyed displays re-render', () => {
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);
      service.addEvent(replayEvent('model-a', 999), SESSION_B);

      const spy = vi.fn();
      service.on('update', spy);
      service.restoreFromReplaySnapshot(snapshot);

      expect(spy).toHaveBeenCalledOnce();
      expect(
        spy.mock.calls[0][0].metrics.models['model-a']?.tokens.prompt,
      ).toBe(100);
    });

    it('restore is overwrite-safe after another replay landed on top', () => {
      // The /branch rollback re-initializes the parent BEFORE the undo runs:
      // restore must supersede that second replay, not subtract from it.
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);

      // Forward replay of the abandoned session...
      service.addEvent(replayEvent('model-a', 200), SESSION_B);
      // ...then the rollback's own replay of the parent on top.
      service.resetSession(SESSION_A);
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      service.addEvent(replayEvent('model-a', 100), SESSION_A);

      service.restoreFromReplaySnapshot(snapshot);

      expect(service.getMetrics().models['model-a']?.tokens.prompt).toBe(100);
      expect(
        service.getMetricsForSession(SESSION_A).models['model-a']?.tokens
          .prompt,
      ).toBe(100);
    });
  });
});

describe('UiTelemetryService.getTotalOutputTokens', () => {
  const response = (model: string, outputTokens: number) =>
    apiResponse(model, 10, [5, outputTokens, 5 + outputTokens, 0, 0], {
      prompt_id: 'p1',
    });

  // The workflow turn budget reads this: every model the session used, the
  // main loop's and the subagents' alike, and nothing from another session.
  it("sums output tokens across the session's models only", () => {
    const service = new UiTelemetryService();
    service.addEvent(response('qwen-a', 120), 'session-a');
    service.addEvent(response('qwen-b', 30), 'session-a');
    service.addEvent(response('qwen-a', 999), 'session-b');

    expect(service.getTotalOutputTokens('session-a')).toBe(150);
    expect(service.getTotalOutputTokens('session-b')).toBe(999);
    expect(service.getTotalOutputTokens('never-seen')).toBe(0);
  });

  it('keeps replayed voice and live output in model totals and out of the workflow count', () => {
    const service = new UiTelemetryService();
    const sessionId = 'session-a';
    service.addEvent(
      apiResponse('shared-model', 10, [5, 120, 125, 0, 0], {
        prompt_id: 'voice',
        response_id: 'provider-response',
      }),
      sessionId,
    );
    service.addReplayedEvent(
      apiResponse('shared-model', 10, [5, 30, 35, 0, 0], {
        prompt_id: 'voice',
        response_id: 'voice-2ce2a22d-4079-46ea-93e4-350242173bc5',
      }),
      sessionId,
    );
    service.addReplayedEvent(
      apiResponse('live-model', 10, [5, 40, 45, 0, 0], {
        prompt_id: 'live',
        response_id: 'live-8238d2d5-5b9c-4c22-a129-2a0bd5598fa0',
      }),
      sessionId,
    );

    expect(service.getTotalOutputTokens(sessionId)).toBe(120);
    expect(service.getMetricsForSession(sessionId).statsModels).toMatchObject({
      'shared-model': { tokens: { candidates: 150, total: 160 } },
      'live-model': { tokens: { candidates: 40, total: 45 } },
    });
  });

  it('starts again from zero after the session is reset', () => {
    const service = new UiTelemetryService();
    service.addEvent(response('qwen-a', 120), 'session-a');
    service.resetSession('session-a');
    expect(service.getTotalOutputTokens('session-a')).toBe(0);
  });

  it('restores fractional raw output without rounding or charging it twice', () => {
    const service = new UiTelemetryService();
    service.addEvent(response('main', 11.25), 'session-a');
    service.restoreSessionOutputTokensBaseline('session-a', 38.25);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.25);
    service.restoreSessionOutputTokensBaseline('session-a', 38.25);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.25);
    service.addEvent(response('main', 0.5), 'session-a');
    service.restoreSessionOutputTokensBaseline('session-a', 38.25);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.75);
    expect(service.getMetrics().models['main'].tokens.candidates).toBe(11.75);
    service.resetSession('session-a');
    service.restoreSessionOutputTokensBaseline('session-a', 38.75);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.75);
    for (const invalid of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      service.restoreSessionOutputTokensBaseline('session-a', invalid);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.75);
  });

  it.each([false, true])(
    'restores replay output baselines with incoming metrics=%s',
    (incomingMetrics) => {
      const service = new UiTelemetryService();
      service.addEvent(response('outgoing', 100), 'session-a');
      service.restoreSessionOutputTokensBaseline('session-a', 1000.25);
      if (incomingMetrics)
        service.addEvent(response('incoming', 10), 'session-b');
      service.restoreSessionOutputTokensBaseline('session-b', 200.5);
      service.restoreSessionOutputTokensBaseline('unrelated', 50.75);
      const processMetrics = structuredClone(service.getMetrics());
      const beforeIncoming = structuredClone(
        service.getMetricsForSession('session-b'),
      );
      const snapshot = service.snapshotForReplay('session-b', 'session-a');
      service.resetSession('session-a');
      service.resetSession('session-b');
      service.addEvent(response('replay', 7), 'session-a');
      service.restoreSessionOutputTokensBaseline('session-a', 9000);
      service.restoreSessionOutputTokensBaseline('session-b', 8000);
      service.restoreSessionOutputTokensBaseline('unrelated', 77.75);

      service.restoreFromReplaySnapshot(snapshot);
      service.restoreFromReplaySnapshot(snapshot);

      expect(service.getTotalOutputTokens('session-a')).toBe(1000.25);
      expect(service.getTotalOutputTokens('session-b')).toBe(200.5);
      expect(service.getMetricsForSession('session-b')).toEqual(beforeIncoming);
      expect(service.getTotalOutputTokens('unrelated')).toBe(77.75);
      expect(service.getMetrics()).toEqual(processMetrics);
    },
  );

  it('removes output baselines created by an abandoned replay', () => {
    const service = new UiTelemetryService();
    service.addEvent(response('outgoing', 12), 'session-a');
    const snapshot = service.snapshotForReplay('session-b', 'session-a');
    service.restoreSessionOutputTokensBaseline('session-a', 1000);
    service.restoreSessionOutputTokensBaseline('session-b', 2000);

    service.restoreFromReplaySnapshot(snapshot);

    expect(service.getTotalOutputTokens('session-a')).toBe(12);
    expect(service.getTotalOutputTokens('session-b')).toBe(0);
    expect(service.getMetricsForSession('session-b').models).toEqual({});
  });

  it('restores a durable Session model ledger once without resetting warm usage or charging process totals', () => {
    const service = new UiTelemetryService();
    service.addEvent(response('main', 120), 'session-a');
    service.addEvent(response('hook', 30), 'session-a');
    const saved = structuredClone(
      service.getMetricsForSession('session-a').models,
    );
    service.reset();
    service.addEvent(response('other', 9), 'session-b');
    service.restoreSessionModelMetrics('session-a', saved);
    expect(service.getTotalOutputTokens('session-a')).toBe(150);
    expect(Object.keys(service.getMetrics().models)).toEqual(['other']);
    service.addEvent(response('hook', 20), 'session-a');
    service.restoreSessionModelMetrics('session-a', saved);
    expect(service.getTotalOutputTokens('session-a')).toBe(170);
    expect(
      service.getMetricsForSession('session-a').billableOutputTokens,
    ).toBeUndefined();
    service.addEvent(response('new-model', 7), 'session-a');
    expect(
      service.getMetricsForSession('session-a').billableOutputTokens,
    ).toEqual({
      'new-model': { total: 7, bySource: { main: 7 } },
    });
    expect(service.getTotalOutputTokens('session-b')).toBe(9);
  });

  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    'accumulates source %s after restoring a JSON model ledger',
    (source) => {
      const service = new UiTelemetryService();
      service.addEvent(response('main', 120), 'session-a');
      const saved = JSON.parse(
        JSON.stringify(service.getMetricsForSession('session-a').models),
      );
      service.reset();

      service.restoreSessionModelMetrics('session-a', saved);
      expect(() =>
        service.addEvent(
          apiResponse('main', 10, [5, 20, 25, 0, 0], {
            subagent_name: source,
          }),
          'session-a',
        ),
      ).not.toThrow();

      const restored = service.getMetricsForSession('session-a').models;
      expect(Object.getPrototypeOf(restored['main'].bySource)).toBeNull();
      expect(restored['main'].bySource[source].api.totalRequests).toBe(1);
      expect(restored['main'].bySource[source].tokens.candidates).toBe(20);
      expect(service.getTotalOutputTokens('session-a')).toBe(140);
      expect(service.getMetrics().models['main'].tokens.candidates).toBe(20);
      expect(Object.hasOwn(saved['main'].bySource, source)).toBe(false);
    },
  );
});

describe('UiTelemetryService live usage accounting', () => {
  let service: UiTelemetryService;
  const requests = (m: ReturnType<UiTelemetryService['getMetrics']>) =>
    Object.values(m.models).reduce((sum, x) => sum + x.api.totalRequests, 0);
  const prompt = (m: ReturnType<UiTelemetryService['getMetrics']>) =>
    Object.values(m.models).reduce((sum, x) => sum + x.tokens.prompt, 0);

  beforeEach(() => {
    service = new UiTelemetryService();
  });

  it('keeps replayed history in the display aggregate but out of live usage', () => {
    service.addReplayedEvent(apiResponse('m', 10, [100, 10, 110, 0, 0]), 's');
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 's');

    expect(requests(service.getMetrics())).toBe(2);
    expect(prompt(service.getMetrics())).toBe(105);
    expect(requests(service.getLiveMetrics())).toBe(1);
    expect(prompt(service.getLiveMetrics())).toBe(5);
    // The session bucket still carries the whole conversation for /stats.
    expect(requests(service.getMetricsForSession('s'))).toBe(2);
  });

  it('matches the display aggregate field-for-field when nothing was replayed', () => {
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 's');
    service.addEvent(apiError('m', 3, 'boom'), 's');
    service.addEvent(toolEvent(fakeToolEvent('read_file', true, 100)), 's');
    // Skills reach the metrics through their own entry point, not #record, and
    // are never replayed — they must land in the persisted counters too.
    service.recordSkillInvocation('review', true, 's');

    expect(service.getLiveMetrics()).toEqual(service.getMetrics());
    expect(service.getLiveMetrics().skills?.totalCalls).toBe(1);
    expect(service.getLiveMetrics().skills?.byName['review']).toEqual({
      count: 1,
      success: 1,
      fail: 0,
    });
  });

  it('tracks live execution identities through replay snapshots and reset', () => {
    service.addEvent(
      apiResponse('m', 10, [5, 2, 7, 0, 0], { execution_id: 'live-call' }),
      's',
    );
    service.addEvent(
      apiError('m', 20, 'failed', { execution_id: 'failed-call' }),
      's',
    );
    service.addReplayedEvent(
      apiResponse('m', 10, [5, 2, 7, 0, 0], { execution_id: 'old-call' }),
      's',
    );
    const snapshot = service.snapshotForReplay('other');

    expect(getRequestExecutionIds(snapshot.liveMetrics)).toEqual(
      new Set(['live-call', 'failed-call']),
    );
    expect(getSuccessfulRequestExecutionIds(snapshot.liveMetrics)).toEqual(
      new Set(['live-call']),
    );
    expect(service.getLiveMetrics()).not.toHaveProperty('requestExecutionIds');
    expect(
      getRequestExecutionIds(service.getLiveMetrics())?.has('old-call'),
    ).toBe(false);
    service.addEvent(
      apiResponse('m', 10, [0, 0, 0, 0, 0], {
        execution_id: 'not-in-snapshot',
      }),
      's',
    );
    expect(
      getRequestExecutionIds(snapshot.liveMetrics)?.has('not-in-snapshot'),
    ).toBe(false);
    service.resetLiveMetrics();
    expect(getRequestExecutionIds(service.getLiveMetrics())?.size ?? 0).toBe(0);
    expect(
      getSuccessfulRequestExecutionIds(service.getLiveMetrics())?.size ?? 0,
    ).toBe(0);

    service.restoreFromReplaySnapshot(snapshot);
    expect(getRequestExecutionIds(service.getLiveMetrics())).toEqual(
      new Set(['live-call', 'failed-call']),
    );
    expect(getSuccessfulRequestExecutionIds(service.getLiveMetrics())).toEqual(
      new Set(['live-call']),
    );
  });

  it('changes the restored conversation clock without moving the run clock', () => {
    const runStart = service.getRunStartTime().getTime();
    service.setSessionStartTime(new Date('2019-01-02T03:04:05Z'));

    expect(service.getSessionStartTime()).toEqual(
      new Date('2019-01-02T03:04:05Z'),
    );
    expect(service.getRunStartTime().getTime()).toBe(runStart);
  });

  it('preserves a provider-supplied "__proto__" model key in a persisted run', () => {
    const service = new UiTelemetryService();
    service.addEvent(apiResponse('__proto__', 10, [100, 20, 120, 0, 0]), 's');

    const record = metricsToRunUsageRecord(
      's',
      '/project',
      1000,
      2000,
      service.getMetricsForSession('s'),
    );

    expect(
      Object.prototype.hasOwnProperty.call(record.models, '__proto__'),
    ).toBe(true);
    expect(record.models['__proto__']).toMatchObject({
      requests: 1,
      totalTokens: 120,
    });
  });

  it('keeps two independent failed runs by their execution identities', () => {
    const firstService = new UiTelemetryService();
    firstService.addEvent(
      apiError('gemini', 40, 'limited', { execution_id: 'failure-a' }),
    );
    const secondService = new UiTelemetryService();
    secondService.addEvent(
      apiError('gemini', 60, 'limited', { execution_id: 'failure-b' }),
    );
    const first = metricsToRunUsageRecord(
      'failed-run',
      '/project',
      1000,
      2000,
      firstService.getLiveMetrics(),
    );
    const second = metricsToRunUsageRecord(
      'failed-run',
      '/project',
      1000,
      2000,
      secondService.getLiveMetrics(),
    );

    const records = dedupBySessionId([first, second]);

    expect(first.requestExecutionIds).toEqual(['failure-a']);
    expect(second.requestExecutionIds).toEqual(['failure-b']);
    expect(records).toHaveLength(2);
    expect(
      records.reduce(
        (sum, record) => sum + record.models['gemini']!.errorLatencyMs!,
        0,
      ),
    ).toBe(100);
  });

  it('does not replace a failed run with a transcript replay missing that failure', () => {
    const success = apiResponse('gemini', 50, [50, 0, 50, 0, 0], {
      execution_id: 'shared-response',
    });
    service.addEvent(success);
    service.addEvent(
      apiError('gemini', 100, 'failed', { execution_id: 'shared-failure' }),
    );
    const live = metricsToRunUsageRecord(
      'shared-run',
      '/project',
      1000,
      2000,
      service.getLiveMetrics(),
    );
    const partial = new UiTelemetryService();
    partial.addReplayedEvent(success, 'shared-run');
    const reconstructed = {
      ...metricsToRunUsageRecord(
        'shared-run',
        '/project',
        1000,
        2000,
        partial.getMetrics(),
      ),
      runScoped: false,
      transcriptRebuild: true,
    };
    const reduced = dedupBySessionId([reconstructed, live]);
    const day = localDateKey(live.timestamp);
    const ledger = new Map([
      [
        day,
        new Map([
          [
            'gemini',
            {
              requests: 1,
              inputTokens: 50,
              outputTokens: 0,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: 50,
              apiDurationMs: 50,
            },
          ],
        ]),
      ],
    ]);

    const table = buildUsageDayTable(reduced, ledger);

    expect(reduced).toHaveLength(1);
    expect(table.get(day)?.get('gemini')).toMatchObject({
      requests: 2,
      apiDurationMs: 150,
      totalTokens: 50,
    });
  });

  it('does not discard known tools and files when an identical API replay is incomplete', () => {
    const response = apiResponse('gemini', 50, [50, 0, 50, 0, 0], {
      execution_id: 'same-api-call',
    });
    service.addEvent(response);
    const tool = new ToolCallEvent(createFakeCompletedToolCall('edit', true));
    tool.metadata = {
      model_added_lines: 7,
      model_removed_lines: 3,
    };
    service.addEvent(toolEvent(tool));
    const live = metricsToRunUsageRecord(
      'tool-and-file-run',
      '/project',
      1000,
      2000,
      service.getLiveMetrics(),
    );
    const partial = new UiTelemetryService();
    partial.addReplayedEvent(response, 'tool-and-file-run');
    const reconstructed = {
      ...metricsToRunUsageRecord(
        'tool-and-file-run',
        '/project',
        1000,
        2000,
        partial.getMetrics(),
      ),
      runScoped: false,
      transcriptRebuild: true,
    };

    const records = dedupBySessionId([reconstructed, live]);

    expect(records).toHaveLength(1);
    expect(records[0]!.tools.totalCalls).toBe(1);
    expect(records[0]!.files.linesAdded).toBe(7);
    expect(records[0]!.files.linesRemoved).toBe(3);
  });

  it('clears live usage on reset', () => {
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 's');
    service.reset();

    expect(requests(service.getLiveMetrics())).toBe(0);
    expect(requests(service.getMetrics())).toBe(0);
  });

  it('tags a restored clock with its owner and preserves legacy updates', () => {
    const owners: Array<string | undefined> = [];
    const capture = (event: { clockSessionId?: string }) => {
      owners.push(event.clockSessionId);
    };
    service.on('update', capture);

    service.setSessionStartTime(
      new Date('2019-01-02T03:04:05.000Z'),
      'target-session',
    );
    service.setSessionStartTime(new Date('2019-01-03T03:04:05.000Z'));

    service.off('update', capture);
    expect(owners).toEqual(['target-session', undefined]);
    expect(service.getSessionStartTime()).toEqual(
      new Date('2019-01-03T03:04:05.000Z'),
    );
  });

  it('notifies a new clock owner at the same timestamp', () => {
    const owners: Array<string | undefined> = [];
    const capture = (event: { clockSessionId?: string }) => {
      owners.push(event.clockSessionId);
    };
    service.on('update', capture);
    const start = new Date('2020-01-01T00:00:00.000Z');
    try {
      service.setSessionStartTime(start, 'session-a');
      service.setSessionStartTime(new Date(start), 'session-b');
      expect(owners).toEqual(['session-a', 'session-b']);
    } finally {
      service.off('update', capture);
    }
  });

  it('resets a completed run and its start time without clearing the display', () => {
    service.addReplayedEvent(apiResponse('m', 10, [100, 10, 110, 0, 0]), 'b');
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 'b');
    const previousStart = service.getSessionStartTime().getTime();
    vi.useFakeTimers();
    vi.setSystemTime(previousStart + 60_000);
    try {
      service.resetLiveMetrics();

      expect(requests(service.getLiveMetrics())).toBe(0);
      expect(requests(service.getMetrics())).toBe(2);
      expect(prompt(service.getMetrics())).toBe(105);
      expect(requests(service.getMetricsForSession('b'))).toBe(2);
      expect(service.getSessionStartTime().getTime()).toBe(previousStart);
      expect(service.getRunStartTime().getTime()).toBe(previousStart + 60_000);
    } finally {
      vi.useRealTimers();
    }
    vi.useFakeTimers();
    vi.setSystemTime(previousStart + 120_000);
    try {
      service.reset();
      expect(service.getSessionStartTime().getTime()).toBe(
        previousStart + 120_000,
      );
      expect(service.getRunStartTime().getTime()).toBe(previousStart + 120_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores live usage when an abandoned swap is undone', () => {
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 'a');
    const snapshot = service.snapshotForReplay('b', 'a');
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    service.resetLiveMetrics();
    service.setSessionStartTime(
      new Date(snapshot.sessionStartTime.getTime() + 60_000),
    );
    try {
      // The abandoned swap replays history and accrues a live turn of its own.
      service.addReplayedEvent(apiResponse('m', 10, [900, 9, 909, 0, 0]), 'b');
      service.addEvent(apiResponse('m', 10, [7, 1, 8, 0, 0]), 'b');
      expect(prompt(service.getLiveMetrics())).toBe(7);

      service.restoreFromReplaySnapshot(snapshot);

      expect(prompt(service.getLiveMetrics())).toBe(5);
      expect(prompt(service.getMetrics())).toBe(5);
      expect(service.getRunStartTime()).toEqual(snapshot.runStartTime);
      expect(service.getRunStartTime()).not.toBe(snapshot.runStartTime);
      expect(service.getSessionStartTime()).toEqual(snapshot.sessionStartTime);
      expect(service.getSessionStartTime()).not.toBe(snapshot.sessionStartTime);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps tracked execution id sets at MAX_TRACKED_EXECUTION_IDS and preserves overflow across replay snapshots', () => {
    for (let i = 0; i < MAX_TRACKED_EXECUTION_IDS; i++) {
      service.addEvent(
        apiResponse('m', 1, [1, 1, 2, 0, 0], { execution_id: `exec-${i}` }),
        'long-session',
      );
    }
    // Re-recording an already-tracked id does not trigger overflow.
    service.addEvent(
      apiResponse('m', 1, [1, 1, 2, 0, 0], { execution_id: 'exec-0' }),
      'long-session',
    );
    expect(getRequestExecutionIds(service.getLiveMetrics())?.size).toBe(
      MAX_TRACKED_EXECUTION_IDS,
    );
    expect(
      getSuccessfulRequestExecutionIds(service.getLiveMetrics())?.size,
    ).toBe(MAX_TRACKED_EXECUTION_IDS);

    // One additional distinct id overflows and drops both sets cleanly.
    service.addEvent(
      apiResponse('m', 1, [1, 1, 2, 0, 0], { execution_id: 'exec-overflow' }),
      'long-session',
    );
    expect(getRequestExecutionIds(service.getLiveMetrics())).toBeUndefined();
    expect(
      getSuccessfulRequestExecutionIds(service.getLiveMetrics()),
    ).toBeUndefined();
    expect(getRequestExecutionIds(service.getMetrics())).toBeUndefined();
    expect(
      getRequestExecutionIds(service.getMetricsForSession('long-session')),
    ).toBeUndefined();

    // Snapshot/restore preserves overflowed state so clones never resurrect a partial set.
    const snapshot = service.snapshotForReplay('other', 'long-session');
    service.restoreFromReplaySnapshot(snapshot);
    service.addEvent(
      apiResponse('m', 1, [1, 1, 2, 0, 0], {
        execution_id: 'exec-after-restore',
      }),
      'long-session',
    );
    expect(getRequestExecutionIds(service.getLiveMetrics())).toBeUndefined();
    expect(
      getSuccessfulRequestExecutionIds(service.getLiveMetrics()),
    ).toBeUndefined();

    // Resetting live metrics starts a fresh bounded bucket.
    service.resetLiveMetrics();
    service.addEvent(
      apiResponse('m', 1, [1, 1, 2, 0, 0], { execution_id: 'exec-fresh' }),
      'long-session',
    );
    expect(getRequestExecutionIds(service.getLiveMetrics())).toEqual(
      new Set(['exec-fresh']),
    );
    expect(getSuccessfulRequestExecutionIds(service.getLiveMetrics())).toEqual(
      new Set(['exec-fresh']),
    );
  });

  it('tracks per-session live metrics and run start time separately from replayed and restored history', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-25T10:00:00.000Z'));

      // Replayed and restored historical metrics must not enter live buckets.
      service.addReplayedEvent(
        apiResponse('m', 50, [1000, 200, 1200, 0, 0], {
          execution_id: 'replayed-1',
        }),
        'sess-a',
      );
      service.restoreSessionModelMetrics('sess-b', {
        m: {
          api: { totalRequests: 5, totalErrors: 0, totalLatencyMs: 500 },
          tokens: {
            prompt: 5000,
            candidates: 500,
            total: 5500,
            cached: 0,
            thoughts: 0,
          },
          bySource: {},
        },
      });
      expect(service.getLiveMetricsForSession('sess-a')).toBeUndefined();
      expect(service.getRunStartTimeForSession('sess-a')).toBeUndefined();
      expect(service.getLiveMetricsForSession('sess-b')).toBeUndefined();

      // Live API response and skill invocation populate only the owning session.
      vi.setSystemTime(new Date('2026-11-25T10:05:00.000Z'));
      service.addEvent(
        apiResponse('m', 10, [40, 20, 60, 0, 0], { execution_id: 'live-a-1' }),
        'sess-a',
      );
      service.recordSkillInvocation('review', true, 'sess-a');

      vi.setSystemTime(new Date('2026-11-25T10:06:00.000Z'));
      service.addEvent(
        apiResponse('m', 20, [70, 30, 100, 0, 0], { execution_id: 'live-b-1' }),
        'sess-b',
      );

      const liveA = service.getLiveMetricsForSession('sess-a');
      expect(liveA?.models['m']?.api.totalRequests).toBe(1);
      expect(liveA?.models['m']?.tokens.total).toBe(60);
      expect(liveA?.skills?.totalCalls).toBe(1);
      expect(getRequestExecutionIds(liveA!)).toEqual(new Set(['live-a-1']));
      expect(service.getRunStartTimeForSession('sess-a')?.toISOString()).toBe(
        '2026-11-25T10:05:00.000Z',
      );

      const liveB = service.getLiveMetricsForSession('sess-b');
      expect(liveB?.models['m']?.api.totalRequests).toBe(1);
      expect(liveB?.models['m']?.tokens.total).toBe(100);
      expect(service.getRunStartTimeForSession('sess-b')?.toISOString()).toBe(
        '2026-11-25T10:06:00.000Z',
      );

      // Snapshot and restore round-trips per-session live metrics and clock.
      const snapshot = service.snapshotForReplay('sess-c', 'sess-a');
      service.resetSession('sess-a');
      expect(service.getLiveMetricsForSession('sess-a')).toBeUndefined();
      service.restoreFromReplaySnapshot(snapshot);
      expect(
        service.getLiveMetricsForSession('sess-a')?.models['m']?.tokens.total,
      ).toBe(60);
      expect(service.getRunStartTimeForSession('sess-a')?.toISOString()).toBe(
        '2026-11-25T10:05:00.000Z',
      );

      // Removing sess-a clears only sess-a, leaving sess-b untouched.
      service.removeSession('sess-a');
      expect(service.getLiveMetricsForSession('sess-a')).toBeUndefined();
      expect(service.getRunStartTimeForSession('sess-a')).toBeUndefined();
      expect(
        service.getLiveMetricsForSession('sess-b')?.models['m']?.tokens.total,
      ).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });
});
