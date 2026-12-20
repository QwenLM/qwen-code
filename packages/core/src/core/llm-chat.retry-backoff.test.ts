/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { LlmChat, StreamEventType, type StreamEvent } from './llm-chat.js';
import { StreamContentError } from './openaiContentGenerator/pipeline.js';
import {
  createRetryRouteState,
  getOuterRateLimitInnerMaxAttempts,
  HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS,
  HTTP_429_ESTABLISHMENT_MAX_DELAY_MS,
  OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS,
  planStreamRateLimitRetry,
} from './llm-chat-retry.js';
import { AuthType } from './contentGenerator.js';
import type { Config } from '../config/config.js';
import { retryContext } from '../utils/retryContext.js';
import { collect, modelChunk, streamOf } from '../test-utils/model-fixtures.js';

const { mockRetryWithBackoff } = vi.hoisted(() => ({
  mockRetryWithBackoff: vi.fn(),
}));

vi.mock('../utils/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/retry.js')>();
  return {
    ...actual,
    retryWithBackoff: mockRetryWithBackoff,
  };
});

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

vi.mock('../telemetry/loggers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../telemetry/loggers.js')>();
  return {
    ...actual,
    logApiRetry: vi.fn(),
  };
});

function createHarness(generatorConfig: Record<string, unknown> = {}): {
  chat: LlmChat;
  generateContentStream: ReturnType<typeof vi.fn>;
} {
  const generateContentStream = vi.fn();
  const config = {
    getSessionId: () => 'retry-backoff-test',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      authType: AuthType.USE_OPENAI,
      model: 'test-model',
      ...generatorConfig,
    }),
    getModel: () => 'test-model',
    getModelRouteIdentity: () => 'test-model@test',
    setModel: () => {},
    getProjectRoot: () => '/tmp/retry-backoff',
    getTargetDir: () => '/tmp/retry-backoff',
    getCliVersion: () => '1.0.0',
    storage: { getProjectTempDir: () => '/tmp/retry-backoff' },
    getToolRegistry: () => ({ getTool: () => undefined }),
    getContentGenerator: () => ({ generateContentStream }),
    getEffectiveInputModalities: () => ({ image: true }),
    getBaseLlmClient: () => undefined,
    getModelFallbacks: () => [],
    isModelAvailabilityTrackingEnabled: () => false,
    getModelAvailabilityService: () => undefined,
    getChatCompression: () => undefined,
    getClearContextOnIdle: () => ({
      toolResultsThresholdMinutes: 30,
      toolResultsNumToKeep: 1,
    }),
    getAutoCompactThreshold: () => undefined,
    getHookSystem: () => undefined,
    getDebugLogger: () => ({
      debug: () => {},
      warn: () => {},
      info: () => {},
    }),
    getApprovalMode: () => 'default',
    takePendingManualPlanExitNotice: () => undefined,
    restorePendingManualPlanExitNotice: () => {},
    getFileReadCache: () => ({
      clear: () => {},
      markAllReadsEvictedFromHistory: () => {},
    }),
    getRestoreAskUserQuestion: () => false,
    getChatRecordingService: () => undefined,
  } as unknown as Config;
  return { chat: new LlmChat(config, {}, []), generateContentStream };
}

const streamThenThrow = (error: unknown) =>
  (async function* () {
    yield* [] as GenerateContentResponse[];
    throw error;
  })() as AsyncGenerator<GenerateContentResponse>;

const textStream = (text: string) => streamOf(modelChunk([{ text }], 'STOP'));

const send = (chat: LlmChat, promptId: string) =>
  chat.sendMessageStream('test-model', { message: 'test' }, promptId);

const retryInfosOf = (events: StreamEvent[]) =>
  events
    .filter(
      (event): event is Extract<StreamEvent, { type: StreamEventType.RETRY }> =>
        event.type === StreamEventType.RETRY,
    )
    .flatMap((event) => (event.retryInfo ? [event.retryInfo] : []));

const hasChunkText = (events: StreamEvent[], text: string) =>
  events.some(
    (event) =>
      event.type === StreamEventType.CHUNK &&
      event.value.candidates?.[0]?.content?.parts?.[0]?.text === text,
  );

async function collectWithTimerAdvance(
  stream: AsyncGenerator<StreamEvent>,
  steps: number[],
): Promise<{ events: StreamEvent[]; caughtError: unknown }> {
  const events: StreamEvent[] = [];
  let caughtError: unknown;
  const collecting = (async () => {
    try {
      for await (const event of stream) events.push(event);
    } catch (error) {
      caughtError = error;
    }
  })();
  await vi.advanceTimersByTimeAsync(0);
  for (const step of steps) await vi.advanceTimersByTimeAsync(step);
  await collecting;
  return { events, caughtError };
}

describe('LlmChat retry backoff governance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it('probes once per outer 503 round via maxAttempts without setting singleAttempt', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness({
      maxRetries: 2,
      retryInitialDelayMs: 2_000,
      retryMaxDelayMs: 4_000,
    });
    const error = Object.assign(
      new Error('503 UNAVAILABLE: service overloaded'),
      { status: 503 },
    );
    const singleAttemptFlags: Array<boolean | undefined> = [];
    const maxAttemptsFlags: Array<number | undefined> = [];
    const boundedRetriesFlags: Array<boolean | undefined> = [];
    let innerAttempts = 0;
    mockRetryWithBackoff.mockImplementation(async (apiCall, options) => {
      singleAttemptFlags.push(options?.singleAttempt);
      maxAttemptsFlags.push(options?.maxAttempts);
      boundedRetriesFlags.push(options?.boundedRetries);
      const attempts = options?.singleAttempt ? 1 : (options?.maxAttempts ?? 7);
      let lastError: unknown;
      for (let i = 0; i < attempts; i++) {
        innerAttempts++;
        try {
          return await apiCall();
        } catch (caught) {
          lastError = caught;
        }
      }
      throw lastError;
    });
    generateContentStream.mockRejectedValue(error);

    const stream = await send(chat, 'prompt-single-attempt-probe');
    const { events, caughtError } = await collectWithTimerAdvance(stream, [
      10_000,
    ]);

    expect(caughtError).toBe(error);
    expect(singleAttemptFlags).toEqual([undefined, undefined, undefined]);
    expect(maxAttemptsFlags).toEqual([undefined, 1, 1]);
    // Provider SDK retries stay disabled on every LlmChat attempt; this ladder
    // owns the whole request budget without setting singleAttempt wire flags.
    expect(boundedRetriesFlags).toEqual([true, true, true]);
    // First round keeps the 7-attempt ladder; each outer 503 round adds one probe.
    expect(innerAttempts).toBe(7 + 1 + 1);
    expect(generateContentStream).toHaveBeenCalledTimes(7 + 1 + 1);
    expect(
      retryInfosOf(events).map((info) => [
        info.phase,
        info.statusCode,
        info.maxRetries,
      ]),
    ).toEqual([
      ['rate_limit', 503, 2],
      ['rate_limit', 503, 2],
    ]);
  });

  it('gives outer HTTP 429 rounds a bounded 4-attempt burst, narrowed jittered outer delay, and clean retryContext', async () => {
    vi.useFakeTimers();
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);
    const { chat, generateContentStream } = createHarness();
    const error = Object.assign(
      new Error(
        'HTTP 429: An error occurred in model serving, error message is: [Too many requests.]',
      ),
      { status: 429 },
    );
    const observedContexts: Array<{
      singleAttempt?: boolean;
      boundedRetries?: boolean;
    }> = [];
    let callCount = 0;
    generateContentStream.mockImplementation(async () => {
      const store = retryContext.getStore();
      observedContexts.push({
        singleAttempt: store?.singleAttempt,
        boundedRetries: store?.boundedRetries,
      });
      callCount++;
      // Fail all 7 attempts of round 0 + first 2 attempts of outer round 1;
      // succeed on attempt 3 of outer round 1's 4-attempt burst.
      if (callCount <= 9) throw error;
      return textStream('Recovered inside outer 429 burst');
    });

    const stream = await send(chat, 'prompt-outer-429-burst');
    const { events, caughtError } = await collectWithTimerAdvance(
      stream,
      [120_000, 30_000, 30_000],
    );

    expect(caughtError).toBeUndefined();
    expect(hasChunkText(events, 'Recovered inside outer 429 burst')).toBe(true);
    expect(generateContentStream).toHaveBeenCalledTimes(10);
    // Normal turns must never set retryContext.singleAttempt on outer retries,
    // while keeping boundedRetries enabled to suppress provider SDK retries.
    expect(
      observedContexts.every((ctx) => ctx.singleAttempt === undefined),
    ).toBe(true);
    expect(observedContexts.every((ctx) => ctx.boundedRetries === true)).toBe(
      true,
    );

    const infos = retryInfosOf(events);
    const rateLimitInfos = infos.filter((info) => info.phase === 'rate_limit');
    expect(rateLimitInfos).toHaveLength(1);
    expect(rateLimitInfos[0]).toMatchObject({
      attempt: 1,
      maxRetries: 10,
      statusCode: 429,
      phase: 'rate_limit',
    });
    // Default stream-establishment 429 outer delay starts at 15s ±25% (never 60s).
    expect(rateLimitInfos[0]!.delayMs).toBeGreaterThanOrEqual(
      HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS * 0.75,
    );
    expect(rateLimitInfos[0]!.delayMs).toBeLessThanOrEqual(
      HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS * 1.25,
    );

    // Outer round 1 inner HTTP retries report maxRetries = 4 (not 7 or 1).
    const outerInnerHttpInfos = infos.slice(
      infos.findIndex((info) => info.phase === 'rate_limit') + 1,
    );
    expect(outerInnerHttpInfos.length).toBeGreaterThanOrEqual(1);
    expect(
      outerInnerHttpInfos.every(
        (info) =>
          info.phase === 'http' &&
          info.maxRetries === OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS &&
          info.statusCode === 429,
      ),
    ).toBe(true);
  });

  it('skips round-0 inner retries for 503 auth_unavailable even with real retryWithBackoff', async () => {
    vi.useFakeTimers();
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);
    const { chat, generateContentStream } = createHarness();
    const error = Object.assign(
      new Error(
        '503 auth_unavailable: no auth available (providers=antigravity; last upstream error: 404 NOT_FOUND)',
      ),
      { status: 503 },
    );
    generateContentStream.mockRejectedValue(error);

    const stream = await send(chat, 'prompt-auth-unavailable-real-retry');
    const { events, caughtError } = await collectWithTimerAdvance(
      stream,
      [15_000, 30_000, 120_000],
    );

    expect(caughtError).toBe(error);
    expect(generateContentStream).toHaveBeenCalledTimes(3);
    const infos = retryInfosOf(events);
    expect(infos.some((info) => info.phase === 'http')).toBe(false);
    expect(
      infos.map((info) => [
        info.attempt,
        info.maxRetries,
        info.delayMs,
        info.phase,
        info.statusCode,
      ]),
    ).toEqual([
      [1, 2, 15_000, 'rate_limit', 503],
      [2, 2, 30_000, 'rate_limit', 503],
    ]);
  });

  it('classifies outer inner maxAttempts across 429, 529, statusless throttle, 503, JSON-coded 503/502, and auth_unavailable', () => {
    const http429 = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
    });
    const json429NoStatus = new Error(
      '{"error":{"code":"429","message":"Too many requests"}}',
    );
    const http529 = Object.assign(new Error('529 Overloaded'), { status: 529 });
    const http503 = Object.assign(new Error('503 UNAVAILABLE'), {
      status: 503,
    });
    const json503NoStatus = new Error(
      '{"error":{"code":"503","message":"Service Unavailable"}}',
    );
    const auth503 = Object.assign(
      new Error('503 auth_unavailable: no auth available'),
      { status: 503 },
    );
    const glm1302 = new StreamContentError(
      '{"error":{"code":"1302","message":"您的账户已达到速率限制"}}',
    );
    const statuslessAnthropicThrottle = new Error(
      JSON.stringify({
        type: 'error',
        error: { type: 'rate_limit_error', message: 'Rate limited' },
      }),
    );
    const json502NoStatus = new Error(
      '{"error":{"code":"502","message":"Bad Gateway"}}',
    );

    expect(getOuterRateLimitInnerMaxAttempts(0, http429)).toBeUndefined();
    expect(getOuterRateLimitInnerMaxAttempts(1, http429)).toBe(
      OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS,
    );
    expect(getOuterRateLimitInnerMaxAttempts(1, json429NoStatus)).toBe(
      OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS,
    );
    expect(getOuterRateLimitInnerMaxAttempts(1, http529)).toBe(
      OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS,
    );
    expect(getOuterRateLimitInnerMaxAttempts(1, glm1302)).toBe(
      OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS,
    );
    expect(
      getOuterRateLimitInnerMaxAttempts(1, statuslessAnthropicThrottle),
    ).toBe(OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS);
    expect(getOuterRateLimitInnerMaxAttempts(1, http503)).toBe(1);
    expect(getOuterRateLimitInnerMaxAttempts(1, json503NoStatus)).toBe(1);
    expect(getOuterRateLimitInnerMaxAttempts(1, auth503)).toBe(1);
    expect(getOuterRateLimitInnerMaxAttempts(1, json502NoStatus)).toBe(1);
    expect(getOuterRateLimitInnerMaxAttempts(1, undefined)).toBe(1);
  });

  it('narrows default stream-establishment 429 outer delays to 15s..60s with jitter while preserving Retry-After, mid-stream SSE, and explicit config', () => {
    const defaults = {
      maxRetries: 10,
      initialDelayMs: 60_000,
      maxDelayMs: 300_000,
    };
    const makeRoute = (cgConfig: Record<string, unknown> = {}) => {
      const config = {
        getModel: () => 'test-model',
        getContentGeneratorConfig: () => ({
          authType: AuthType.USE_OPENAI,
          model: 'test-model',
          ...cgConfig,
        }),
        getContentGenerator: () => undefined,
        getModelRouteIdentity: () => 'test-model@test',
      } as unknown as Config;
      return createRetryRouteState({
        config,
        initialModel: 'test-model',
        exactRoute: undefined,
        boundRoute: undefined,
        routeConfig: config.getContentGeneratorConfig(),
        initialRouteKey: 'test-model@test',
        allowPersistentRetry: false,
        preparedRequestPresent: false,
        defaults,
      });
    };

    const http429 = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
    });
    const defaultRoute = makeRoute();

    // Stream establishment 429: 15s -> 30s -> 60s cap (midpoint random=0.5).
    expect(
      [0, 1, 2, 3, 9].map(
        (attemptCount) =>
          planStreamRateLimitRetry({
            error: http429,
            attemptCount,
            retryRoute: defaultRoute,
            defaults,
            statusCode: 429,
            streamEstablished: false,
            random: () => 0.5,
          }).delayMs,
      ),
    ).toEqual([
      HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS,
      30_000,
      HTTP_429_ESTABLISHMENT_MAX_DELAY_MS,
      HTTP_429_ESTABLISHMENT_MAX_DELAY_MS,
      HTTP_429_ESTABLISHMENT_MAX_DELAY_MS,
    ]);

    // Jitter spreads attempts around 15s (`±25%`), breaking lockstep herds.
    expect(
      planStreamRateLimitRetry({
        error: http429,
        attemptCount: 0,
        retryRoute: defaultRoute,
        defaults,
        statusCode: 429,
        streamEstablished: false,
        random: () => 0,
      }).delayMs,
    ).toBe(11_250);
    expect(
      planStreamRateLimitRetry({
        error: http429,
        attemptCount: 0,
        retryRoute: defaultRoute,
        defaults,
        statusCode: 429,
        streamEstablished: false,
        random: () => 1,
      }).delayMs,
    ).toBe(18_750);

    // Server Retry-After is still honored up to the 300s ceiling without jitter.
    const retryAfter429 = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
      headers: { 'retry-after': '180' },
    });
    expect(
      planStreamRateLimitRetry({
        error: retryAfter429,
        attemptCount: 0,
        retryRoute: defaultRoute,
        defaults,
        statusCode: 429,
        streamEstablished: false,
        random: () => 0,
      }).delayMs,
    ).toBe(180_000);

    // Mid-stream SSE 429 keeps the 60s -> 300s per-minute quota ladder.
    expect(
      [0, 1, 4].map(
        (attemptCount) =>
          planStreamRateLimitRetry({
            error: http429,
            attemptCount,
            retryRoute: defaultRoute,
            defaults,
            statusCode: 429,
            streamEstablished: true,
            random: () => 0,
          }).delayMs,
      ),
    ).toEqual([60_000, 120_000, 300_000]);

    // JSON-coded 429 without `.status` and HTTP 529 establishment also use narrowed defaults.
    const json429NoStatus = new Error(
      '{"error":{"code":"429","message":"Too many requests"}}',
    );
    const http529 = Object.assign(new Error('529 Overloaded'), { status: 529 });
    expect(
      planStreamRateLimitRetry({
        error: json429NoStatus,
        attemptCount: 0,
        retryRoute: defaultRoute,
        defaults,
        statusCode: undefined,
        streamEstablished: false,
        random: () => 0.5,
      }).delayMs,
    ).toBe(HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS);
    expect(
      planStreamRateLimitRetry({
        error: http529,
        attemptCount: 0,
        retryRoute: defaultRoute,
        defaults,
        statusCode: 529,
        streamEstablished: false,
        random: () => 0.5,
      }).delayMs,
    ).toBe(HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS);

    // Ordinary HTTP 503 keeps the full default outer ladder (60s -> 300s).
    const http503 = Object.assign(new Error('503 UNAVAILABLE'), {
      status: 503,
    });
    expect(
      planStreamRateLimitRetry({
        error: http503,
        attemptCount: 0,
        retryRoute: defaultRoute,
        defaults,
        statusCode: 503,
        streamEstablished: false,
        random: () => 0.5,
      }).delayMs,
    ).toBe(60_000);

    // Explicit route delay config is respected verbatim.
    const explicitRoute = makeRoute({
      retryInitialDelayMs: 60_000,
      retryMaxDelayMs: 120_000,
    });
    expect(
      planStreamRateLimitRetry({
        error: http429,
        attemptCount: 0,
        retryRoute: explicitRoute,
        defaults,
        statusCode: 429,
        streamEstablished: false,
        random: () => 0,
      }).delayMs,
    ).toBe(60_000);
  });

  it('resets outer 429 inner-attempt cap after a hot route switch', async () => {
    vi.useFakeTimers();
    let activeModel = 'model-a';
    const genA = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('429 Too Many Requests'), { status: 429 }),
      );
    const genB = vi.fn().mockResolvedValue(textStream('Recovered on model-b'));
    let activeGen = genA;
    let activeConfig: Record<string, unknown> = {
      authType: AuthType.USE_OPENAI,
      model: 'model-a',
      baseUrl: 'https://route-a.example/v1',
    };
    const config = {
      getSessionId: () => 'retry-hot-switch',
      getTelemetryLogPromptsEnabled: () => false,
      getUsageStatisticsEnabled: () => false,
      getDebugMode: () => false,
      getContentGeneratorConfig: () => activeConfig,
      getModel: () => activeModel,
      getModelRouteIdentity: (m: string) => `${m}@route`,
      setModel: () => {},
      getProjectRoot: () => '/tmp/retry-backoff',
      getTargetDir: () => '/tmp/retry-backoff',
      getCliVersion: () => '1.0.0',
      storage: { getProjectTempDir: () => '/tmp/retry-backoff' },
      getToolRegistry: () => ({ getTool: () => undefined }),
      getContentGenerator: () => ({ generateContentStream: activeGen }),
      getEffectiveInputModalities: () => ({ image: true }),
      getBaseLlmClient: () => undefined,
      getModelFallbacks: () => [],
      isModelAvailabilityTrackingEnabled: () => false,
      getModelAvailabilityService: () => undefined,
      getChatCompression: () => undefined,
      getClearContextOnIdle: () => ({
        toolResultsThresholdMinutes: 30,
        toolResultsNumToKeep: 1,
      }),
      getAutoCompactThreshold: () => undefined,
      getHookSystem: () => undefined,
      getDebugLogger: () => ({
        debug: () => {},
        warn: () => {},
        info: () => {},
      }),
      getApprovalMode: () => 'default',
      takePendingManualPlanExitNotice: () => undefined,
      restorePendingManualPlanExitNotice: () => {},
      getFileReadCache: () => ({
        clear: () => {},
        markAllReadsEvictedFromHistory: () => {},
      }),
      getRestoreAskUserQuestion: () => false,
      getChatRecordingService: () => undefined,
    } as unknown as Config;

    const observedMaxAttempts: Array<number | undefined> = [];
    mockRetryWithBackoff.mockImplementation(async (apiCall, options) => {
      observedMaxAttempts.push(options?.maxAttempts);
      return apiCall();
    });

    const chat = new LlmChat(config, {}, []);
    const stream = await chat.sendMessageStream(
      'model-a',
      { message: 'test' },
      'prompt-hot-switch-429',
    );
    const first = await stream.next();
    expect(first.done).toBe(false);
    expect(first.value.type).toBe(StreamEventType.RETRY);

    // Switch route while sleeping in outer 429 backoff and wake immediately.
    activeModel = 'model-b';
    activeGen = genB;
    activeConfig = {
      authType: AuthType.USE_OPENAI,
      model: 'model-b',
      baseUrl: 'https://route-b.example/v1',
    };
    if (first.value.type === StreamEventType.RETRY) {
      first.value.retryInfo?.skipDelay();
    }
    const rest = await collect(stream);
    expect(hasChunkText(rest, 'Recovered on model-b')).toBe(true);
    // Route A initial attempt (undefined) -> hot switch resets retry state so
    // Route B also starts with the full default inner budget (undefined).
    expect(observedMaxAttempts).toEqual([undefined, undefined]);
  });

  it('bounds auth-unavailable 503 retries and reports retry metadata', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    const error = Object.assign(
      new Error(
        '503 auth_unavailable: no auth available (providers=antigravity; last upstream error: 404 NOT_FOUND)',
      ),
      { status: 503 },
    );
    generateContentStream.mockRejectedValue(error);

    const stream = await send(chat, 'prompt-auth-unavailable-503');
    const { events, caughtError } = await collectWithTimerAdvance(
      stream,
      [15_000, 30_000],
    );

    expect(caughtError).toBe(error);
    expect(generateContentStream).toHaveBeenCalledTimes(3);
    const infos = retryInfosOf(events);
    expect(
      infos.map((info) => [
        info.attempt,
        info.maxRetries,
        info.delayMs,
        info.phase,
        info.statusCode,
      ]),
    ).toEqual([
      [1, 2, 15_000, 'rate_limit', 503],
      [2, 2, 30_000, 'rate_limit', 503],
    ]);
    expect(infos[0]!.message).toContain('503');
    expect(infos[0]!.message).toContain('auth_unavailable');
  });

  it('keeps the normal retry budget for a transient 503', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness({
      maxRetries: 2,
      retryInitialDelayMs: 1_000,
      retryMaxDelayMs: 2_000,
    });
    const error = Object.assign(
      new Error('503 UNAVAILABLE: service overloaded'),
      { status: 503 },
    );
    generateContentStream
      .mockResolvedValueOnce(streamThenThrow(error))
      .mockResolvedValueOnce(textStream('Recovered from 503'));

    const stream = await send(chat, 'prompt-transient-503');
    const { events } = await collectWithTimerAdvance(stream, [10_000]);

    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(hasChunkText(events, 'Recovered from 503')).toBe(true);
    expect(retryInfosOf(events)[0]).toMatchObject({
      phase: 'rate_limit',
      statusCode: 503,
      maxRetries: 2,
      delayMs: 1_000,
    });
  });

  it('keeps the normal retry budget for an outer 429', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness({
      maxRetries: 10,
      retryInitialDelayMs: 1_000,
      retryMaxDelayMs: 2_000,
    });
    const error = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
    });
    generateContentStream
      .mockResolvedValueOnce(streamThenThrow(error))
      .mockResolvedValueOnce(textStream('Recovered from 429'));

    const stream = await send(chat, 'prompt-outer-429');
    const { events } = await collectWithTimerAdvance(stream, [10_000]);

    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(hasChunkText(events, 'Recovered from 429')).toBe(true);
    expect(retryInfosOf(events)[0]).toMatchObject({
      phase: 'rate_limit',
      statusCode: 429,
      maxRetries: 10,
      delayMs: 1_000,
    });
  });

  it('emits inner HTTP retry progress and honors skipDelay', async () => {
    vi.useFakeTimers();
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);
    const { chat, generateContentStream } = createHarness();
    const error = Object.assign(
      new Error('503 UNAVAILABLE: upstream overloaded'),
      {
        status: 503,
        headers: { 'retry-after': '5' },
      },
    );
    generateContentStream
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(textStream('Recovered after inner retry'));

    const stream = await send(chat, 'prompt-inner-http-retry-progress');
    const first = await stream.next();
    expect(first.done).toBe(false);
    expect(first.value.type).toBe(StreamEventType.RETRY);
    const info =
      first.value.type === StreamEventType.RETRY
        ? first.value.retryInfo
        : undefined;
    expect(info).toMatchObject({
      phase: 'http',
      statusCode: 503,
      attempt: 1,
      maxRetries: 7,
      delayMs: 5_000,
    });
    expect(info?.message).toContain('503');
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    info!.skipDelay();
    const events = [first.value, ...(await collect(stream))];
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(hasChunkText(events, 'Recovered after inner retry')).toBe(true);
  });

  it('aborts an inner HTTP retry wait without another request', async () => {
    vi.useFakeTimers();
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);
    const { chat, generateContentStream } = createHarness();
    const error = Object.assign(
      new Error('503 UNAVAILABLE: upstream overloaded'),
      {
        status: 503,
        headers: { 'retry-after': '5' },
      },
    );
    generateContentStream.mockRejectedValue(error);
    const controller = new AbortController();
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test', config: { abortSignal: controller.signal } },
      'prompt-inner-abort',
    );

    const first = await stream.next();
    expect(first.value.type).toBe(StreamEventType.RETRY);
    const nextPromise = stream.next();
    controller.abort();
    await expect(nextPromise).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(generateContentStream).toHaveBeenCalledTimes(1);
  });
});
