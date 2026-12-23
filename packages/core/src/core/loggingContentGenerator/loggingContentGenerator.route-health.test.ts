/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import { GenerateContentResponse } from '@google/genai';
import type { Config } from '../../config/config.js';
import {
  AuthType,
  type ContentGenerator,
  type ContentGeneratorConfig,
} from '../contentGenerator.js';
import { LoggingContentGenerator } from './loggingContentGenerator.js';
import {
  resolveModelRouteKey,
  subscribeModelRouteHealth,
  type ModelRouteHealthEvent,
} from '../../telemetry/model-route-health.js';
import {
  MODEL_FAILURE_REASON_PERMISSION_DENIED,
  MODEL_FAILURE_REASON_RATE_LIMITED,
} from '../../telemetry/constants.js';
import { retryContext } from '../../utils/retryContext.js';
import { COMPRESS_PROMPT_PREFIX } from '../../utils/internalPromptIds.js';
import { setGenAiUsageProvenance } from '../../telemetry/gen-ai-usage.js';
import { withModelObservationScope } from '../../telemetry/model-observation.js';
import {
  createManagedModelStatistics,
  recordManagedModelObservation,
} from '../../managed-runtime/managed-model-statistics.js';
import {
  collect,
  content,
  streamOf,
  userText,
} from '../../test-utils/model-fixtures.js';

function makeConfig(sessionId = 'sess-route-health'): Config {
  return {
    getSessionId: () => sessionId,
    getTelemetryUserId: () => 'user-1',
    getTelemetryLogPromptsEnabled: () => false,
    getTelemetrySensitiveSpanAttributesEnabled: () => false,
    getTelemetrySensitiveSpanAttributeMaxLength: () => 256,
    getContentGeneratorConfig: () => ({
      authType: AuthType.USE_OPENAI,
      model: 'deepseek-v4.1-flash',
    }),
    getChatRecordingService: () => undefined,
    getUsageStatisticsEnabled: () => false,
  } as unknown as Config;
}

function makeGenerator(
  wrapped: Partial<ContentGenerator>,
  generatorConfig: Partial<ContentGeneratorConfig>,
  sessionId?: string,
): LoggingContentGenerator {
  return new LoggingContentGenerator(
    wrapped as ContentGenerator,
    makeConfig(sessionId),
    {
      authType: AuthType.USE_OPENAI,
      model: 'deepseek-v4.1-flash',
      ...generatorConfig,
    } as ContentGeneratorConfig,
  );
}

describe('LoggingContentGenerator model-route-health emission', () => {
  const unsubs: Array<() => void> = [];

  afterEach(() => {
    while (unsubs.length > 0) {
      unsubs.pop()?.();
    }
  });

  it('emits route-keyed success using requested model id rather than echoed modelVersion and separates same-id endpoints', async () => {
    const events: ModelRouteHealthEvent[] = [];
    unsubs.push(subscribeModelRouteHealth((event) => events.push(event)));

    const makeStreamChunk = (text: string, withUsage: boolean) =>
      Object.assign(new GenerateContentResponse(), {
        responseId: 'resp-1',
        modelVersion: 'deepseek-v4.1-flash-20261214-backend-alias',
        candidates: [{ content: content('model', { text }) }],
        ...(withUsage
          ? {
              usageMetadata: {
                promptTokenCount: 100,
                candidatesTokenCount: 80,
                totalTokenCount: 180,
              },
            }
          : {}),
      });

    const genA = makeGenerator(
      {
        generateContentStream: vi.fn(async () =>
          streamOf(
            makeStreamChunk('hi ', false),
            makeStreamChunk('there', true),
          ),
        ),
      },
      {
        authType: AuthType.USE_OPENAI,
        model: 'deepseek-v4.1-flash',
        baseUrl: 'https://provider-a.example/v1',
      },
      'sess-a',
    );
    const genB = makeGenerator(
      {
        generateContentStream: vi.fn(async () =>
          streamOf(makeStreamChunk('fast', true)),
        ),
      },
      {
        authType: AuthType.USE_OPENAI,
        model: 'deepseek-v4.1-flash',
        baseUrl: 'https://provider-b.example/v1',
      },
      'sess-b',
    );

    const req: GenerateContentParameters = {
      model: 'deepseek-v4.1-flash',
      contents: [userText('hello')],
    };

    await collect(await genA.generateContentStream(req, 'prompt-1'));
    await collect(await genB.generateContentStream(req, 'prompt-2'));

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: 'success',
      routeKey: resolveModelRouteKey(
        AuthType.USE_OPENAI,
        'deepseek-v4.1-flash',
        'https://provider-a.example/v1',
      ),
      authType: AuthType.USE_OPENAI,
      modelId: 'deepseek-v4.1-flash',
      endpointHost: 'provider-a.example',
      sessionId: 'sess-a',
      outputTokens: 80,
    });
    expect(events[1]).toMatchObject({
      kind: 'success',
      routeKey: resolveModelRouteKey(
        AuthType.USE_OPENAI,
        'deepseek-v4.1-flash',
        'https://provider-b.example/v1',
      ),
      endpointHost: 'provider-b.example',
      sessionId: 'sess-b',
    });
    expect(events[0].routeKey).not.toBe(events[1].routeKey);
  });

  it('emits immediate error events with statusCode, failureReason, and retry flag on 403/429 failures', async () => {
    const events: ModelRouteHealthEvent[] = [];
    unsubs.push(subscribeModelRouteHealth((event) => events.push(event)));

    const err403 = Object.assign(new Error('Forbidden: quota exhausted'), {
      status: 403,
    });
    const err429 = Object.assign(new Error('Too many requests'), {
      status: 429,
    });

    const gen403 = makeGenerator(
      {
        generateContentStream: vi.fn(async () => {
          throw err403;
        }),
      },
      {
        authType: AuthType.USE_ANTHROPIC,
        model: 'DeepSeek/deepseek-v4.1-flash',
        baseUrl: 'https://idealab.example/v1',
      },
      'sess-err-1',
    );
    const gen429 = makeGenerator(
      {
        generateContent: vi.fn(async () => {
          throw err429;
        }),
      },
      {
        authType: AuthType.USE_OPENAI,
        model: 'deepseek-v4.1-flash-1214',
        baseUrl: 'https://dashscope.example/v1',
      },
      'sess-err-2',
    );

    await expect(
      gen403.generateContentStream(
        { model: 'DeepSeek/deepseek-v4.1-flash', contents: [userText('hi')] },
        'prompt-403',
      ),
    ).rejects.toThrow('Forbidden');

    await expect(
      retryContext.run(
        { attempt: 2, retryTotalDelayMs: 500, requestSetupMs: 600 },
        () =>
          gen429.generateContent(
            { model: 'deepseek-v4.1-flash-1214', contents: [userText('hi')] },
            'prompt-429',
          ),
      ),
    ).rejects.toThrow('Too many requests');

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: 'error',
      modelId: 'DeepSeek/deepseek-v4.1-flash',
      endpointHost: 'idealab.example',
      statusCode: 403,
      failureReason: MODEL_FAILURE_REASON_PERMISSION_DENIED,
    });
    expect(events[0].isRetry).toBeUndefined();
    expect(events[1]).toMatchObject({
      kind: 'error',
      modelId: 'deepseek-v4.1-flash-1214',
      endpointHost: 'dashscope.example',
      statusCode: 429,
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      isRetry: true,
    });
  });

  it('skips internal prompts and user-cancelled aborts', async () => {
    const events: ModelRouteHealthEvent[] = [];
    unsubs.push(subscribeModelRouteHealth((event) => events.push(event)));

    const abortController = new AbortController();
    abortController.abort();
    const abortErr = Object.assign(new Error('Aborted'), {
      name: 'AbortError',
    });

    const gen = makeGenerator(
      {
        generateContent: vi.fn(async (req) => {
          if (req.config?.abortSignal?.aborted) {
            throw abortErr;
          }
          return Object.assign(new GenerateContentResponse(), {
            responseId: 'resp-internal',
            candidates: [{ content: content('model', { text: 'title' }) }],
          });
        }),
      },
      {
        authType: AuthType.USE_OPENAI,
        model: 'deepseek-v4.1-flash',
      },
    );

    await gen.generateContent(
      { model: 'deepseek-v4.1-flash', contents: [userText('summarize')] },
      'side-query:summary-1',
    );
    await gen.generateContent(
      { model: 'deepseek-v4.1-flash', contents: [userText('compress')] },
      `${COMPRESS_PROMPT_PREFIX}turn-1`,
    );
    await expect(
      gen.generateContent(
        {
          model: 'deepseek-v4.1-flash',
          contents: [userText('cancelled')],
          config: { abortSignal: abortController.signal },
        },
        'prompt-cancel',
      ),
    ).rejects.toThrow('Aborted');

    expect(events).toHaveLength(0);
  });

  it('excludes auxiliary timing prompt errors (compress/generation) consistently with successes', async () => {
    const events: ModelRouteHealthEvent[] = [];
    unsubs.push(subscribeModelRouteHealth((event) => events.push(event)));

    const err429 = Object.assign(new Error('Too many requests'), {
      status: 429,
    });
    const gen = makeGenerator(
      {
        generateContent: vi.fn(async () => {
          throw err429;
        }),
      },
      {
        authType: AuthType.USE_OPENAI,
        model: 'deepseek-v4.1-flash',
      },
    );

    await expect(
      gen.generateContent(
        { model: 'deepseek-v4.1-flash', contents: [userText('compress')] },
        `${COMPRESS_PROMPT_PREFIX}turn-1`,
      ),
    ).rejects.toThrow('Too many requests');
    await expect(
      gen.generateContent(
        { model: 'deepseek-v4.1-flash', contents: [userText('gen')] },
        'generation:req-1',
      ),
    ).rejects.toThrow('Too many requests');
    expect(events).toHaveLength(0);

    await expect(
      gen.generateContent(
        { model: 'deepseek-v4.1-flash', contents: [userText('normal')] },
        'prompt-normal',
      ),
    ).rejects.toThrow('Too many requests');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'error',
      statusCode: 429,
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    });
  });

  it('records Managed health under the requested model id across an echoed alias and a pre-response failure', async () => {
    const statistics = createManagedModelStatistics();
    const observe = vi.fn(
      (event: Parameters<typeof recordManagedModelObservation>[1]) =>
        recordManagedModelObservation(statistics, event),
    );
    const err503 = Object.assign(new Error('Service unavailable'), {
      status: 503,
    });
    const makeSuccess = () =>
      Object.assign(new GenerateContentResponse(), {
        responseId: 'resp-alias',
        modelVersion: 'test-model-2026',
        candidates: [{ content: content('model', { text: 'ok' }) }],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 20,
          totalTokenCount: 120,
        },
      });
    const gen = makeGenerator(
      {
        generateContent: vi
          .fn()
          .mockRejectedValueOnce(err503)
          .mockResolvedValueOnce(makeSuccess())
          .mockResolvedValueOnce(makeSuccess()),
      },
      { authType: AuthType.USE_OPENAI, model: 'test-model' },
      'sess-managed-alias',
    );
    const call = (promptId: string) =>
      gen.generateContent(
        { model: 'test-model', contents: [userText('hi')] },
        promptId,
      );

    await withModelObservationScope(
      {
        sessionId: 'sess-managed-alias',
        source: 'main',
        observe,
        observationFailed: vi.fn(),
      },
      async () => {
        await expect(call('prompt-fail')).rejects.toThrow(
          'Service unavailable',
        );
        await call('prompt-ok-1');
        await call('prompt-ok-2');
      },
    );

    expect(statistics.models).toHaveLength(1);
    expect(statistics.models[0]?.name).toBe('test-model');
    expect(statistics.models[0]?.metrics.requests).toMatchObject({
      total: 3,
      success: 2,
      error: 1,
    });
    expect(statistics.recent.map((sample) => sample.modelKey)).toEqual(
      Array(3).fill(statistics.models[0]?.key),
    );
  });

  it('keeps the requested model id for streamed responses echoing an alias', async () => {
    const statistics = createManagedModelStatistics();
    const observe = vi.fn(
      (event: Parameters<typeof recordManagedModelObservation>[1]) =>
        recordManagedModelObservation(statistics, event),
    );
    const gen = makeGenerator(
      {
        generateContentStream: vi.fn(async () =>
          streamOf(
            Object.assign(new GenerateContentResponse(), {
              responseId: 'resp-stream-alias',
              modelVersion: 'test-model-2026',
              candidates: [{ content: content('model', { text: 'ok' }) }],
              usageMetadata: {
                promptTokenCount: 100,
                candidatesTokenCount: 20,
                totalTokenCount: 120,
              },
            }),
          ),
        ),
      },
      { authType: AuthType.USE_OPENAI, model: 'test-model' },
      'sess-managed-stream-alias',
    );

    await withModelObservationScope(
      {
        sessionId: 'sess-managed-stream-alias',
        source: 'main',
        observe,
        observationFailed: vi.fn(),
      },
      async () => {
        await collect(
          await gen.generateContentStream(
            { model: 'test-model', contents: [userText('hi')] },
            'prompt-stream-alias',
          ),
        );
      },
    );

    expect(statistics.models).toHaveLength(1);
    expect(statistics.models[0]?.name).toBe('test-model');
    expect(statistics.models[0]?.metrics.requests.total).toBe(1);
  });

  it('forwards promptTokens and clamped cachedTokens while ignoring unreported default cache zeros', async () => {
    const events: ModelRouteHealthEvent[] = [];
    unsubs.push(subscribeModelRouteHealth((event) => events.push(event)));

    const reportedUsage = {
      promptTokenCount: 1000,
      cachedContentTokenCount: 1200,
      candidatesTokenCount: 50,
      totalTokenCount: 1050,
    };
    setGenAiUsageProvenance(reportedUsage, { cachedInputTokensReported: true });

    const unreportedUsage = {
      promptTokenCount: 500,
      cachedContentTokenCount: 0,
      candidatesTokenCount: 40,
      totalTokenCount: 540,
    };
    setGenAiUsageProvenance(unreportedUsage, {
      cachedInputTokensReported: false,
    });

    const gen = makeGenerator(
      {
        generateContent: vi
          .fn()
          .mockResolvedValueOnce(
            Object.assign(new GenerateContentResponse(), {
              responseId: 'resp-cache-1',
              candidates: [{ content: content('model', { text: 'ok' }) }],
              usageMetadata: reportedUsage,
            }),
          )
          .mockResolvedValueOnce(
            Object.assign(new GenerateContentResponse(), {
              responseId: 'resp-cache-2',
              candidates: [{ content: content('model', { text: 'ok' }) }],
              usageMetadata: unreportedUsage,
            }),
          ),
      },
      {
        authType: AuthType.USE_OPENAI,
        model: 'deepseek-v4.1-flash',
        baseUrl: 'https://cache.example/v1',
      },
    );

    await gen.generateContent(
      { model: 'deepseek-v4.1-flash', contents: [userText('first')] },
      'prompt-cache-1',
    );
    await gen.generateContent(
      { model: 'deepseek-v4.1-flash', contents: [userText('second')] },
      'prompt-cache-2',
    );

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: 'success',
      promptTokens: 1000,
      cachedTokens: 1000,
    });
    expect(events[1]).toMatchObject({
      kind: 'success',
      promptTokens: 500,
    });
    expect(events[1]?.cachedTokens).toBeUndefined();
  });
});
