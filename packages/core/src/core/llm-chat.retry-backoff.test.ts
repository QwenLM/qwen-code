/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { FinishReason, type GenerateContentResponse } from '@google/genai';
import {
  LlmChat,
  llmPreparedProviderPin,
  StreamEventType,
  type LlmPreparedRequest,
  type StreamEvent,
} from './llm-chat.js';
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
import { snapshotBoundRoute } from './bound-route.js';
import type { Config } from '../config/config.js';
import { retryContext } from '../utils/retryContext.js';
import { ResponsesHttpError } from '../utils/responses-http-error.js';
import {
  collect,
  drain,
  modelChunk,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';
import { startModelInvocationObservation } from '../telemetry/model-observation.js';
import {
  modelChannelKey,
  type ChannelSample,
} from '../telemetry/model-channel.js';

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

function createHarness(
  generatorConfig: Record<string, unknown> = {},
  configOverrides:
    | Record<string, unknown>
    | ((
        generateContentStream: ReturnType<typeof vi.fn>,
      ) => Record<string, unknown>) = {},
): {
  chat: LlmChat;
  generateContentStream: ReturnType<typeof vi.fn>;
} {
  const generateContentStream = vi.fn();
  const overrides =
    typeof configOverrides === 'function'
      ? configOverrides(generateContentStream)
      : configOverrides;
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
    getAllConfiguredModels: () => [
      { authType: AuthType.USE_OPENAI, id: 'test-model' },
    ],
    getCurrentModelRegistryBaseUrl: () => undefined,
    getActiveRuntimeModelSnapshot: () => undefined,
    ...overrides,
  } as unknown as Config;
  return { chat: new LlmChat(config, {}, []), generateContentStream };
}

function endObservation(
  executionId: string,
  outcome: 'success' | 'error',
  error?: unknown,
) {
  const observation = startModelInvocationObservation({
    sessionId: 'retry-backoff-test',
    executionId,
    model: 'test-model',
    startedAt: Date.now(),
    retryAttempt: 1,
  });
  if (outcome === 'success') {
    observation?.update(undefined, undefined, { ttftMs: 42 });
  }
  observation?.finish(outcome, error);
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
): Promise<{ events: StreamEvent[]; caughtError: unknown; elapsedMs: number }> {
  const startedAt = Date.now();
  let settledAt = startedAt;
  let settled = false;
  const events: StreamEvent[] = [];
  let caughtError: unknown;
  const collecting = (async () => {
    try {
      for await (const event of stream) events.push(event);
    } catch (error) {
      caughtError = error;
    } finally {
      settled = true;
      settledAt = Date.now();
    }
  })();
  await vi.advanceTimersByTimeAsync(0);
  for (const step of steps) {
    if (settled) break;
    await vi.advanceTimersByTimeAsync(step);
  }
  await collecting;
  return { events, caughtError, elapsedMs: settledAt - startedAt };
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

  it('defers long server Retry-After on outer 429 rounds instead of multiplying 300s across the 4-attempt burst', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);

    // Case A: Continuous 429 with Retry-After: 300 matches baseline (17 calls, 16 * 300s = 80m).
    const retryAfter300 = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
      headers: { 'retry-after': '300' },
    });
    const harnessA = createHarness();
    harnessA.generateContentStream.mockRejectedValue(retryAfter300);
    const streamA = await send(harnessA.chat, 'prompt-continuous-ra-300');
    const resultA = await collectWithTimerAdvance(
      streamA,
      Array.from({ length: 20 }, () => 300_000),
    );
    expect(resultA.caughtError).toBe(retryAfter300);
    expect(harnessA.generateContentStream).toHaveBeenCalledTimes(17);
    expect(resultA.elapsedMs).toBe(16 * 300_000);

    // Case B: Requests 1..7 have no Retry-After (76.5s); request #8 is the first
    // to return Retry-After: 300. Outer rounds must exit inner burst immediately
    // with zero inner 300s waits -> 17 calls total, 76.5s + 15s + 9 * 300s wait.
    const plain429 = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
    });
    const harnessB = createHarness();
    let callsB = 0;
    harnessB.generateContentStream.mockImplementation(async () => {
      callsB++;
      throw callsB <= 7 ? plain429 : retryAfter300;
    });
    const streamB = await send(harnessB.chat, 'prompt-8th-call-ra-300');
    const resultB = await collectWithTimerAdvance(streamB, [
      120_000,
      30_000,
      ...Array.from({ length: 12 }, () => 300_000),
    ]);
    expect(resultB.caughtError).toBe(retryAfter300);
    expect(harnessB.generateContentStream).toHaveBeenCalledTimes(17);
    // 76.5s (round 0) + 15s (outer #1 before 8th request) + 9 * 300s (outer #2..#10)
    expect(resultB.elapsedMs).toBe(76_500 + 15_000 + 9 * 300_000);

    // Case C: Short Retry-After (2s) on outer round 1 stays inside the 4-attempt burst.
    const retryAfter2 = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
      headers: { 'retry-after': '2' },
    });
    const harnessC = createHarness();
    let callsC = 0;
    harnessC.generateContentStream.mockImplementation(async () => {
      callsC++;
      if (callsC <= 7) throw plain429;
      if (callsC === 8) throw retryAfter2;
      return textStream('Recovered after short Retry-After inside burst');
    });
    const streamC = await send(harnessC.chat, 'prompt-short-ra-2');
    const resultC = await collectWithTimerAdvance(streamC, [120_000, 30_000]);
    expect(resultC.caughtError).toBeUndefined();
    expect(harnessC.generateContentStream).toHaveBeenCalledTimes(9);
    expect(
      retryInfosOf(resultC.events).filter((i) => i.phase === 'rate_limit'),
    ).toHaveLength(1);
    expect(
      hasChunkText(
        resultC.events,
        'Recovered after short Retry-After inside burst',
      ),
    ).toBe(true);
  });

  it('restarts a fresh round 0 when hot-switching models during an outer 4-attempt inner wait', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);

    const err429 = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
    });
    const err500 = Object.assign(new Error('500 Internal Server Error'), {
      status: 500,
    });
    const genA = vi.fn().mockRejectedValue(err429);
    const modelBAttempts: Array<number | undefined> = [];
    let callsB = 0;
    const genB = vi.fn().mockImplementation(async () => {
      modelBAttempts.push(retryContext.getStore()?.attempt);
      callsB++;
      if (callsB === 1) throw err500;
      return textStream('Model B recovered on fresh attempt 2');
    });

    let activeModel = 'model-a';
    let activeGen = genA;
    let activeConfig: Record<string, unknown> = {
      authType: AuthType.USE_OPENAI,
      model: 'model-a',
      baseUrl: 'https://route-a.example/v1',
    };
    const config = {
      getSessionId: () => 'retry-hot-switch-mid-burst',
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

    const chat = new LlmChat(config, {}, []);
    const stream = await chat.sendMessageStream(
      'model-a',
      { message: 'test' },
      'prompt-hot-switch-http-3-of-4',
    );

    const events: StreamEvent[] = [];
    let switched = false;
    const collecting = (async () => {
      for await (const event of stream) {
        events.push(event);
        if (
          !switched &&
          event.type === StreamEventType.RETRY &&
          event.retryInfo?.phase === 'http' &&
          event.retryInfo.attempt === 3 &&
          event.retryInfo.maxRetries ===
            OUTER_RATE_LIMIT_CONTENTION_MAX_ATTEMPTS
        ) {
          switched = true;
          activeModel = 'model-b';
          activeGen = genB;
          activeConfig = {
            authType: AuthType.USE_OPENAI,
            model: 'model-b',
            baseUrl: 'https://route-b.example/v1',
          };
          event.retryInfo.skipDelay();
        }
      }
    })();

    // Advance through round 0 (76.5s) + outer #1 (15s) + burst attempts 1..3 (4.5s)
    // and then Model B's fresh retry of its first 500 (1.5s).
    await vi.advanceTimersByTimeAsync(76_500);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await collecting;

    expect(switched).toBe(true);
    // Model A ran 7 (round 0) + 3 (before switch during http 3/4 wait) = 10 calls.
    expect(genA).toHaveBeenCalledTimes(10);
    // Model B started a brand-new round 0 at attempt 1, retried its 500 at attempt 2.
    expect(modelBAttempts).toEqual([1, 2]);
    expect(genB).toHaveBeenCalledTimes(2);
    expect(hasChunkText(events, 'Model B recovered on fresh attempt 2')).toBe(
      true,
    );
  });

  it('admits default establishment HTTP 529 into outer capacity retries while preserving mid-stream 529 fast replay and fallback', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);

    const err529 = Object.assign(new Error('529 Overloaded'), { status: 529 });

    // A: Default route (no retryErrorCodes: [529]) enters outer 15s..60s ladder + 4-attempt burst.
    const harnessEst = createHarness();
    let estCalls = 0;
    harnessEst.generateContentStream.mockImplementation(async () => {
      estCalls++;
      if (estCalls <= 9) throw err529;
      return textStream('Recovered from establishment 529');
    });
    const streamEst = await send(harnessEst.chat, 'prompt-default-529-est');
    const resEst = await collectWithTimerAdvance(
      streamEst,
      [120_000, 30_000, 30_000],
    );
    expect(resEst.caughtError).toBeUndefined();
    expect(harnessEst.generateContentStream).toHaveBeenCalledTimes(10);
    const estRl = retryInfosOf(resEst.events).filter(
      (info) => info.phase === 'rate_limit',
    );
    expect(estRl).toHaveLength(1);
    expect(estRl[0]).toMatchObject({
      statusCode: 529,
      delayMs: HTTP_429_ESTABLISHMENT_INITIAL_DELAY_MS,
      maxRetries: 10,
    });
    expect(
      hasChunkText(resEst.events, 'Recovered from establishment 529'),
    ).toBe(true);

    // B: Mid-stream 529 (streamEstablished === true) stays on fast server-stream replay (0 rate_limit events).
    const harnessMid = createHarness();
    harnessMid.generateContentStream
      .mockResolvedValueOnce(streamThenThrow(err529))
      .mockResolvedValueOnce(
        textStream('Recovered via fast mid-stream replay'),
      );
    const streamMid = await send(harnessMid.chat, 'prompt-mid-stream-529');
    const resMid = await collectWithTimerAdvance(streamMid, [5_000]);
    expect(resMid.caughtError).toBeUndefined();
    expect(harnessMid.generateContentStream).toHaveBeenCalledTimes(2);
    expect(
      retryInfosOf(resMid.events).filter((info) => info.phase === 'rate_limit'),
    ).toHaveLength(0);
    expect(
      hasChunkText(resMid.events, 'Recovered via fast mid-stream replay'),
    ).toBe(true);

    // C: With maxRetries: 0 and configured fallback, establishment 529 falls back immediately after round 0.
    const fallbackGen = vi
      .fn()
      .mockResolvedValue(textStream('Recovered on fallback after 529'));
    const primaryGen = vi.fn().mockRejectedValue(err529);
    const fbConfig = {
      getSessionId: () => 'retry-529-fallback',
      getTelemetryLogPromptsEnabled: () => false,
      getUsageStatisticsEnabled: () => false,
      getDebugMode: () => false,
      getContentGeneratorConfig: () => ({
        authType: AuthType.USE_OPENAI,
        model: 'primary-model',
        maxRetries: 0,
      }),
      getModel: () => 'primary-model',
      getModelRouteIdentity: (m: string) => `${m}@route`,
      setModel: () => {},
      getProjectRoot: () => '/tmp/retry-backoff',
      getTargetDir: () => '/tmp/retry-backoff',
      getCliVersion: () => '1.0.0',
      storage: { getProjectTempDir: () => '/tmp/retry-backoff' },
      getToolRegistry: () => ({ getTool: () => undefined }),
      getContentGenerator: () => ({ generateContentStream: primaryGen }),
      getEffectiveInputModalities: () => ({ image: true }),
      getBaseLlmClient: () => ({
        resolveForModel: vi.fn().mockResolvedValue({
          model: 'backup-model',
          contentGenerator: { generateContentStream: fallbackGen },
          contentGeneratorConfig: {
            authType: AuthType.USE_OPENAI,
            model: 'backup-model',
          },
          retryAuthType: AuthType.USE_OPENAI,
          retryErrorCodes: undefined,
        }),
      }),
      getModelFallbacks: () => ['backup-model'],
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
    const fbChat = new LlmChat(fbConfig, {}, []);
    const fbStream = await fbChat.sendMessageStream(
      'primary-model',
      { message: 'test' },
      'prompt-529-fallback',
    );
    const fbRes = await collectWithTimerAdvance(fbStream, [120_000]);
    expect(fbRes.caughtError).toBeUndefined();
    expect(primaryGen).toHaveBeenCalledTimes(7);
    expect(fallbackGen).toHaveBeenCalledTimes(1);
    expect(hasChunkText(fbRes.events, 'Recovered on fallback after 529')).toBe(
      true,
    );
  });

  it('prefers HTTP 503 status over a conflicting body code 429 so 503 stays single-probe (17 requests)', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);

    const mixed503 = new ResponsesHttpError(
      503,
      '{"error":{"code":429,"message":"overloaded"}}',
    );
    expect(getOuterRateLimitInnerMaxAttempts(1, mixed503)).toBe(1);
    expect(getOuterRateLimitInnerMaxAttempts(1, mixed503, 503)).toBe(1);

    const { chat, generateContentStream } = createHarness();
    generateContentStream.mockRejectedValue(mixed503);
    const stream = await send(chat, 'prompt-mixed-503-body-429');
    const { events, caughtError } = await collectWithTimerAdvance(stream, [
      120_000,
      ...Array.from({ length: 12 }, () => 300_000),
    ]);

    expect(caughtError).toBe(mixed503);
    // 7 inner attempts in round 0 + 10 single-probe outer rounds = 17 requests (not 47).
    expect(generateContentStream).toHaveBeenCalledTimes(17);
    const rlInfos = retryInfosOf(events).filter(
      (info) => info.phase === 'rate_limit',
    );
    expect(rlInfos).toHaveLength(10);
    expect(rlInfos[0]).toMatchObject({ statusCode: 503, delayMs: 60_000 });
    expect(rlInfos[1]).toMatchObject({ statusCode: 503, delayMs: 120_000 });
  });

  it('preserves #9026 quiet tool-result acceptance when hot-switching models during the final retry in both main and MAX_TOKENS loops', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);

    const stopEmpty = () =>
      streamOf({
        candidates: [
          {
            content: { role: 'model', parts: [] },
            finishReason: FinishReason.STOP,
          },
        ],
      } as unknown as GenerateContentResponse);

    const maxTokensPartial = () =>
      streamOf({
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'partial output...' }] },
            finishReason: FinishReason.MAX_TOKENS,
          },
        ],
      } as unknown as GenerateContentResponse);

    const err429 = Object.assign(new Error('429 Too Many Requests'), {
      status: 429,
    });

    const toolCallHistory = [
      { role: 'user', parts: [{ text: 'Read foo.ts' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-read-1',
              name: 'read_file',
              args: { absolute_path: '/tmp/foo.ts' },
            },
          },
        ],
      },
    ];
    const toolResultMessage = [
      {
        functionResponse: {
          id: 'call-read-1',
          name: 'read_file',
          response: { output: 'file contents' },
        },
      },
    ];

    const makeSwitchableChat = (
      genA: ReturnType<typeof vi.fn>,
      genB: ReturnType<typeof vi.fn>,
    ) => {
      let activeModel = 'model-a';
      let activeGen = genA;
      let activeConfig: Record<string, unknown> = {
        authType: AuthType.USE_OPENAI,
        model: 'model-a',
        baseUrl: 'https://route-a.example/v1',
      };
      const config = {
        getSessionId: () => 'retry-9026-switch',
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
      const switchToB = () => {
        activeModel = 'model-b';
        activeGen = genB;
        activeConfig = {
          authType: AuthType.USE_OPENAI,
          model: 'model-b',
          baseUrl: 'https://route-b.example/v1',
        };
      };
      return {
        chat: new LlmChat(config, {}, structuredClone(toolCallHistory)),
        switchToB,
      };
    };

    // Path A: Main loop (#9026). Model A returns empty STOP 4 times, then 429
    // on attempt 5; hot-switch to Model B during HTTP retry wait; Model B
    // returns empty STOP and completes cleanly instead of throwing NO_TOOL_RESULT_PROGRESS.
    let mainCallsA = 0;
    const mainGenA = vi.fn().mockImplementation(async () => {
      mainCallsA++;
      if (mainCallsA <= 4) return stopEmpty();
      if (mainCallsA === 5) {
        mainSwitchToB();
      }
      throw err429;
    });
    const mainGenB = vi.fn().mockImplementation(async () => stopEmpty());
    const { chat: mainChat, switchToB: mainSwitchToB } = makeSwitchableChat(
      mainGenA,
      mainGenB,
    );
    const mainStream = await mainChat.sendMessageStream(
      'model-a',
      { message: toolResultMessage },
      'prompt-9026-main-switch',
    );
    const mainRes = await collectWithTimerAdvance(
      mainStream,
      [30_000, 30_000, 30_000],
    );
    expect(mainRes.caughtError).toBeUndefined();
    expect(mainGenA).toHaveBeenCalledTimes(5);
    expect(mainGenB).toHaveBeenCalledTimes(1);
    expect(mainChat.getHistory().at(-1)).toEqual({
      role: 'model',
      parts: [{ text: '(empty content)' }],
    });

    // Path B: MAX_TOKENS recovery loop (`streamWithInvalidStreamRetries`).
    // Call 1 hits MAX_TOKENS to enter escalation; calls 2..5 return empty STOP;
    // call 6 hits 429 and switches to Model B during HTTP retry wait; Model B
    // returns empty STOP and completes cleanly.
    let mtCallsA = 0;
    const mtGenA = vi.fn().mockImplementation(async () => {
      mtCallsA++;
      if (mtCallsA === 1) return maxTokensPartial();
      if (mtCallsA <= 5) return stopEmpty();
      if (mtCallsA === 6) {
        mtSwitchToB();
      }
      throw err429;
    });
    const mtGenB = vi.fn().mockImplementation(async () => stopEmpty());
    const { chat: mtChat, switchToB: mtSwitchToB } = makeSwitchableChat(
      mtGenA,
      mtGenB,
    );
    const mtStream = await mtChat.sendMessageStream(
      'model-a',
      { message: toolResultMessage },
      'prompt-9026-max-tokens-switch',
    );
    const mtRes = await collectWithTimerAdvance(
      mtStream,
      [30_000, 30_000, 30_000],
    );
    expect(mtRes.caughtError).toBeUndefined();
    expect(mtGenA).toHaveBeenCalledTimes(6);
    expect(mtGenB).toHaveBeenCalledTimes(1);
    expect(mtChat.getHistory().at(-1)).toEqual({
      role: 'model',
      parts: [{ text: '(empty content)' }],
    });
  });

  it('honors short server Retry-After (<10s) on non-ResponsesHttpError HTTP 529 (Anthropic APIError) during outer 4-attempt burst', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);

    const err529Plain = Anthropic.APIError.generate(
      529,
      {
        type: 'error',
        error: { type: 'overloaded_error', message: 'Overloaded' },
      },
      undefined,
      {},
    );
    const err529RetryAfter8 = Anthropic.APIError.generate(
      529,
      {
        type: 'error',
        error: { type: 'overloaded_error', message: 'Overloaded' },
      },
      undefined,
      { 'retry-after': '8' },
    );

    const { chat, generateContentStream } = createHarness();
    const callTimestamps: number[] = [];
    generateContentStream.mockImplementation(async () => {
      callTimestamps.push(Date.now());
      const n = callTimestamps.length;
      if (n <= 7) throw err529Plain;
      if (n <= 10) throw err529RetryAfter8;
      return textStream('Recovered after honoring 529 Retry-After: 8');
    });

    const stream = await send(chat, 'prompt-anthropic-529-ra-8');
    const res = await collectWithTimerAdvance(stream, [
      120_000,
      30_000,
      ...Array.from({ length: 10 }, () => 10_000),
    ]);

    expect(res.caughtError).toBeUndefined();
    expect(generateContentStream).toHaveBeenCalledTimes(11);
    expect(
      hasChunkText(res.events, 'Recovered after honoring 529 Retry-After: 8'),
    ).toBe(true);
    // Requests #8 -> #9 -> #10 -> #11 must each wait the full 8,000ms server
    // Retry-After instead of firing early at 1,500ms / 3,000ms / 6,000ms.
    expect(callTimestamps[8]! - callTimestamps[7]!).toBe(8_000);
    expect(callTimestamps[9]! - callTimestamps[8]!).toBe(8_000);
    expect(callTimestamps[10]! - callTimestamps[9]!).toBe(8_000);
  });

  it('gives 503 auth_unavailable with numeric upstream 401/403/404 body codes its 2 outer recovery probes while honoring x-should-retry: false and maxRetries: 0', async () => {
    vi.useFakeTimers();
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);

    for (const code of [401, 403, 404]) {
      const err = new ResponsesHttpError(
        503,
        JSON.stringify({ error: { code, message: 'auth_unavailable' } }),
      );

      // Recovery on 2nd call (after 15s outer wait).
      const recHarness = createHarness();
      recHarness.generateContentStream
        .mockRejectedValueOnce(err)
        .mockResolvedValueOnce(textStream(`Recovered after 503/${code}`));
      const recStream = await send(
        recHarness.chat,
        `prompt-auth-unavail-num-${code}-rec`,
      );
      const recRes = await collectWithTimerAdvance(recStream, [15_000]);
      expect(recRes.caughtError).toBeUndefined();
      expect(recHarness.generateContentStream).toHaveBeenCalledTimes(2);
      expect(
        retryInfosOf(recRes.events).map((i) => [
          i.phase,
          i.attempt,
          i.maxRetries,
          i.delayMs,
          i.statusCode,
        ]),
      ).toEqual([['rate_limit', 1, 2, 15_000, 503]]);
      expect(hasChunkText(recRes.events, `Recovered after 503/${code}`)).toBe(
        true,
      );

      // Exhaustion runs exactly 3 calls (initial + 15s + 30s = 45s).
      const exhHarness = createHarness();
      exhHarness.generateContentStream.mockRejectedValue(err);
      const exhStream = await send(
        exhHarness.chat,
        `prompt-auth-unavail-num-${code}-exh`,
      );
      const exhRes = await collectWithTimerAdvance(
        exhStream,
        [15_000, 30_000, 60_000],
      );
      expect(exhRes.caughtError).toBe(err);
      expect(exhHarness.generateContentStream).toHaveBeenCalledTimes(3);
      expect(exhRes.elapsedMs).toBe(45_000);
    }

    // Explicit x-should-retry: false still fails fast on attempt 1.
    const noRetryErr = new ResponsesHttpError(
      503,
      '{"error":{"code":401,"message":"auth_unavailable"}}',
      new Headers({ 'x-should-retry': 'false' }),
    );
    const noRetryHarness = createHarness();
    noRetryHarness.generateContentStream.mockRejectedValue(noRetryErr);
    const noRetryStream = await send(
      noRetryHarness.chat,
      'prompt-auth-unavail-no-retry-hdr',
    );
    const noRetryRes = await collectWithTimerAdvance(noRetryStream, [60_000]);
    expect(noRetryRes.caughtError).toBe(noRetryErr);
    expect(noRetryHarness.generateContentStream).toHaveBeenCalledTimes(1);

    // Caller maxRetries: 0 still fails fast on attempt 1.
    const zeroRetryErr = new ResponsesHttpError(
      503,
      '{"error":{"code":401,"message":"auth_unavailable"}}',
    );
    const zeroHarness = createHarness({ maxRetries: 0 });
    zeroHarness.generateContentStream.mockRejectedValue(zeroRetryErr);
    const zeroStream = await send(
      zeroHarness.chat,
      'prompt-auth-unavail-max-0',
    );
    const zeroRes = await collectWithTimerAdvance(zeroStream, [60_000]);
    expect(zeroRes.caughtError).toBe(zeroRetryErr);
    expect(zeroHarness.generateContentStream).toHaveBeenCalledTimes(1);
  });
  it('records failed and successful samples across an invalid-stream retry', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    const onChannelSample = vi.fn<(sample: ChannelSample) => void>();
    generateContentStream
      .mockImplementationOnce(async () => {
        endObservation('invalid-stream-attempt', 'success');
        return streamOf(modelChunk([], 'STOP'));
      })
      .mockImplementationOnce(async () => {
        endObservation('valid-stream-attempt', 'success');
        return textStream('Recovered from invalid stream');
      });
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test' },
      'prompt-channel-invalid-retry',
      undefined,
      { isSessionTurn: true, onChannelSample },
    );
    const { events, caughtError } = await collectWithTimerAdvance(
      stream,
      [10_000, 10_000],
    );
    expect(caughtError).toBeUndefined();
    expect(hasChunkText(events, 'Recovered from invalid stream')).toBe(true);
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    const samples = onChannelSample.mock.calls.map(([sample]) => sample);
    expect(samples).toHaveLength(2);
    expect(samples.map((sample) => sample.success)).toEqual([false, true]);
    expect(new Set(samples.map((sample) => sample.executionId)).size).toBe(2);
    expect(samples[1]?.ttftMs).toBe(42);
    for (const sample of samples) {
      expect(sample.channelKey).toMatch(/^[a-f0-9]{64}$/);
    }
  });
  it('records failed and successful samples across a rate-limit retry', async () => {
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
    const onChannelSample = vi.fn<(sample: ChannelSample) => void>();
    generateContentStream
      .mockImplementationOnce(async () => {
        endObservation('rate-limit-attempt', 'error', error);
        throw error;
      })
      .mockImplementationOnce(async () => {
        endObservation('rate-limit-recovered', 'success');
        return textStream('Recovered after channel failure');
      });
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test' },
      'prompt-channel-rate-limit',
      undefined,
      { isSessionTurn: true, onChannelSample },
    );
    const { events, caughtError } = await collectWithTimerAdvance(stream, [
      10_000,
    ]);
    expect(caughtError).toBeUndefined();
    expect(hasChunkText(events, 'Recovered after channel failure')).toBe(true);
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    const samples = onChannelSample.mock.calls.map(([sample]) => sample);
    expect(samples.map((sample) => sample.success)).toEqual([false, true]);
    expect(samples[0]!.executionId).not.toBe(samples[1]!.executionId);
  });
  it('forwards onChannelSample through a prepared resume', async () => {
    const routeConfig = {
      authType: AuthType.USE_OPENAI,
      model: 'test-model',
    };
    const { chat, generateContentStream } = createHarness({}, (generator) => ({
      getBaseLlmClient: () => ({
        resolveForModel: vi.fn().mockResolvedValue({
          model: 'test-model',
          contentGenerator: { generateContentStream: generator },
          contentGeneratorConfig: routeConfig,
        }),
      }),
    }));
    const onChannelSample = vi.fn<(sample: ChannelSample) => void>();
    generateContentStream.mockImplementationOnce(async () => {
      endObservation('prepared-attempt', 'success');
      return textStream('Recovered from prepared');
    });
    const saved: LlmPreparedRequest = {
      request: {
        model: 'test-model',
        contents: [userText('resume')],
        config: {},
      },
      history: [userText('resume')],
      completedToolCallIds: [],
      routeSelector: `${AuthType.USE_OPENAI}:test-model`,
      providerPin: llmPreparedProviderPin(routeConfig),
      promptTokensForClamp: 15,
    };
    const stream = await chat.sendPreparedMessageStream(
      saved,
      'prepared-prompt',
      new AbortController().signal,
      undefined,
      onChannelSample,
    );
    const events = await collect(stream);
    expect(hasChunkText(events, 'Recovered from prepared')).toBe(true);
    expect(onChannelSample).toHaveBeenCalledWith(
      expect.objectContaining({
        executionId: 'prepared-attempt',
        success: true,
        ttftMs: 42,
      }),
    );
    expect(onChannelSample.mock.calls[0]?.[0]?.channelKey).toMatch(
      /^[a-f0-9]{64}$/,
    );
  });
  it('records samples when MAX_TOKENS escalation retries through continuation recovery', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    const onChannelSample = vi.fn<(sample: ChannelSample) => void>();
    generateContentStream
      .mockImplementationOnce(async () => {
        endObservation('truncated-attempt', 'success');
        return streamOf(modelChunk([{ text: 'cut off' }], 'MAX_TOKENS'));
      })
      .mockImplementationOnce(async () => {
        endObservation('escalated-attempt', 'success');
        return textStream('Completed answer');
      });
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test' },
      'prompt-channel-escalation',
      undefined,
      { isSessionTurn: true, onChannelSample },
    );
    const { events, caughtError } = await collectWithTimerAdvance(stream, [
      10_000,
    ]);
    expect(caughtError).toBeUndefined();
    expect(hasChunkText(events, 'Completed answer')).toBe(true);
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    const samples = onChannelSample.mock.calls.map(([sample]) => sample);
    expect(samples).toHaveLength(2);
    expect(samples.map((sample) => sample.executionId)).toEqual([
      'truncated-attempt',
      'escalated-attempt',
    ]);
  });
  it('drops channel samples when the send is aborted mid-stream', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    const onChannelSample = vi.fn<(sample: ChannelSample) => void>();
    const controller = new AbortController();
    generateContentStream.mockImplementationOnce(async () => {
      endObservation('cancelled-attempt', 'success');
      return (async function* () {
        controller.abort();
        yield* [] as GenerateContentResponse[];
        throw new DOMException('aborted', 'AbortError');
      })();
    });
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test', config: { abortSignal: controller.signal } },
      'prompt-channel-cancel',
      undefined,
      { isSessionTurn: true, onChannelSample },
    );
    await expect(drain(stream)).rejects.toThrow();
    expect(onChannelSample).not.toHaveBeenCalled();
  });
  it('attaches channel snapshots to initial and refreshed retry route overrides', () => {
    let routeConfig = {
      authType: AuthType.USE_OPENAI,
      model: 'test-model',
      baseUrl: 'https://a.example/v1',
    };
    const generator = { generateContentStream: vi.fn() };
    const config = {
      getModel: () => 'test-model',
      getContentGenerator: () => generator,
      getContentGeneratorConfig: () => routeConfig,
      getModelRouteIdentity: (_m: string, cfg?: { baseUrl?: string }) =>
        cfg?.baseUrl ?? '',
    } as unknown as Config;
    const state = createRetryRouteState({
      config,
      initialModel: 'test-model',
      exactRoute: undefined,
      boundRoute: snapshotBoundRoute(config),
      routeConfig,
      initialRouteKey: 'test-model@https://a.example/v1',
      allowPersistentRetry: false,
      preparedRequestPresent: false,
      buildChannelSnapshot: (cfg) => ({
        routes: [],
        request: { baseUrl: cfg?.baseUrl },
      }),
      defaults: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1 },
    });
    expect(state.requestOverrides?.channelSnapshot?.request?.baseUrl).toBe(
      'https://a.example/v1',
    );
    routeConfig = { ...routeConfig, baseUrl: 'https://b.example/v1' };
    expect(
      state.refresh(() => {})?.overrides?.channelSnapshot?.request?.baseUrl,
    ).toBe('https://b.example/v1');
  });
  it('attributes a refreshed retry route to its own channel key', async () => {
    vi.useFakeTimers();
    const { retryWithBackoff } =
      await vi.importActual<typeof import('../utils/retry.js')>(
        '../utils/retry.js',
      );
    mockRetryWithBackoff.mockImplementation(retryWithBackoff);
    let baseUrl = 'https://a.example/v1';
    const routes = ['a', 'b'].map((name) => ({
      authType: AuthType.USE_OPENAI,
      id: 'test-model',
      baseUrl: `https://${name}.example/v1`,
    }));
    const { chat, generateContentStream } = createHarness(
      {},
      {
        getContentGeneratorConfig: () => ({
          authType: AuthType.USE_OPENAI,
          model: 'test-model',
          baseUrl,
          maxRetries: 1,
          retryInitialDelayMs: 1_000,
          retryMaxDelayMs: 2_000,
        }),
        getModelRouteIdentity: (_m: string, cfg?: { baseUrl?: string }) =>
          cfg?.baseUrl ?? '',
        getAllConfiguredModels: () => routes,
      },
    );
    const error = Object.assign(
      new Error('503 UNAVAILABLE: service overloaded'),
      { status: 503, headers: { 'retry-after': '5' } },
    );
    const onChannelSample = vi.fn<(sample: ChannelSample) => void>();
    generateContentStream
      .mockImplementationOnce(async () => {
        endObservation('route-a-attempt', 'error', error);
        baseUrl = 'https://b.example/v1';
        throw error;
      })
      .mockImplementationOnce(async () => {
        endObservation('route-b-attempt', 'success');
        return textStream('Routed response');
      });
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test' },
      'prompt-channel-route-switch',
      undefined,
      { isSessionTurn: true, onChannelSample },
    );
    const first = await stream.next();
    expect(first.value.type).toBe(StreamEventType.RETRY);
    if (first.value.type === StreamEventType.RETRY)
      first.value.retryInfo?.skipDelay();
    const events = [first.value, ...(await collect(stream))];
    expect(hasChunkText(events, 'Routed response')).toBe(true);
    const samples = onChannelSample.mock.calls.map(([sample]) => sample);
    expect(samples.map((s) => s.success)).toEqual([false, true]);
    expect(samples.map((s) => s.channelKey)).toEqual(
      ['a', 'b'].map((n) =>
        modelChannelKey(
          'openai',
          'test-model',
          `https://${n}.example/v1`,
          undefined,
        ),
      ),
    );
  });
  it('excludes fallback model sends from channel samples', async () => {
    const fallback = vi.fn(async () => {
      endObservation('fallback-attempt', 'success');
      return textStream('Fallback answered');
    });
    const { chat, generateContentStream } = createHarness(
      { maxRetries: 0 },
      {
        getModelFallbacks: () => ['fallback-model'],
        getAllConfiguredModels: () =>
          ['test-model', 'fallback-model'].map((id) => ({
            authType: AuthType.USE_OPENAI,
            id,
          })),
        getBaseLlmClient: () => ({
          resolveForModel: vi.fn().mockResolvedValue({
            model: 'fallback-model',
            contentGenerator: { generateContentStream: fallback },
            contentGeneratorConfig: {
              authType: AuthType.USE_OPENAI,
              model: 'fallback-model',
            },
          }),
        }),
      },
    );
    const onChannelSample = vi.fn<(sample: ChannelSample) => void>();
    const error = Object.assign(
      new StreamContentError(
        '{"error":{"code":"429","message":"Throttling: TPM(1/1)"}}',
      ),
      { status: 429 },
    );
    generateContentStream.mockRejectedValueOnce(error);
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test' },
      'prompt-channel-fallback',
      undefined,
      { isSessionTurn: true, onChannelSample },
    );
    const events = await collect(stream);
    expect(hasChunkText(events, 'Fallback answered')).toBe(true);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(onChannelSample).not.toHaveBeenCalled();
  });
  it('pins channel identity to the request snapshot when the live catalog differs', async () => {
    let runtimeReads = 0;
    const route = { authType: AuthType.USE_OPENAI, id: 'test-model' };
    const { chat, generateContentStream } = createHarness(
      { baseUrl: 'a' },
      {
        // Snapshot reads runtime first; live tracker reads catalog first.
        getActiveRuntimeModelSnapshot: () => (runtimeReads++, undefined),
        getAllConfiguredModels: () => [
          { ...route, baseUrl: runtimeReads ? 'a' : 'b' },
        ],
      },
    );
    generateContentStream.mockImplementationOnce(async () => {
      endObservation('snapshot-attempt', 'success');
      return textStream('Snapshot response');
    });
    const onChannelSample = vi.fn<(sample: ChannelSample) => void>();
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test' },
      'prompt-snapshot',
      undefined,
      { isSessionTurn: true, onChannelSample },
    );
    expect(hasChunkText(await collect(stream), 'Snapshot response')).toBe(true);
    expect(onChannelSample.mock.calls[0]?.[0]?.channelKey).toBe(
      modelChannelKey('openai', 'test-model', 'a'),
    );
  });
});
