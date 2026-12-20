/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { LlmChat, StreamEventType, type StreamEvent } from './llm-chat.js';
import { AuthType } from './contentGenerator.js';
import type { Config } from '../config/config.js';
import { collect, modelChunk, streamOf } from '../test-utils/model-fixtures.js';

const { mockRetryWithBackoff, mockDebugLoggerWarn } = vi.hoisted(() => ({
  mockRetryWithBackoff: vi.fn(),
  mockDebugLoggerWarn: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockDebugLoggerWarn,
      error: vi.fn(),
    }),
  };
});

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

  it('probes once per outer rate-limit round after the first attempt', async () => {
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
    const boundedRetriesFlags: Array<boolean | undefined> = [];
    let innerAttempts = 0;
    mockRetryWithBackoff.mockImplementation(async (apiCall, options) => {
      singleAttemptFlags.push(options?.singleAttempt);
      boundedRetriesFlags.push(options?.boundedRetries);
      const attempts = options?.singleAttempt ? 1 : 7;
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
    expect(singleAttemptFlags).toEqual([undefined, true, true]);
    // Provider SDK retries stay disabled on every LlmChat attempt; this ladder
    // owns the whole request budget.
    expect(boundedRetriesFlags).toEqual([true, true, true]);
    // First round keeps the 7-attempt ladder; each outer round adds one probe.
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

describe('LlmChat mid-stream retry budget', () => {
  // The canonical retryable UND_ERR_SOCKET cut.
  const socketCut = () =>
    Object.assign(new TypeError('terminated'), {
      cause: Object.assign(new Error('other side closed'), {
        code: 'UND_ERR_SOCKET',
      }),
    });

  /** A stream that yields `chunks`, then dies from a socket cut. */
  const cutAfter = (chunks: GenerateContentResponse[]) =>
    (async function* () {
      yield* chunks;
      throw socketCut();
    })() as AsyncGenerator<GenerateContentResponse>;

  const scheduledDelays = (message: string) =>
    mockDebugLoggerWarn.mock.calls
      .filter(([logged]) => logged === message)
      .map(([, fields]) => (fields as { retryDelayMs: number }).retryDelayMs);

  const notTaken = () =>
    mockDebugLoggerWarn.mock.calls.find(
      ([logged]) => logged === 'Transport stream retry not taken',
    )?.[1];

  beforeEach(() => {
    vi.clearAllMocks();
    mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it.each([
    ['the built-in budget', undefined, 3],
    ['a budget of zero', 0, 1],
    ['a budget of one', 1, 2],
    ['a budget of four', 4, 5],
  ] as const)(
    'replays a cut before any content within %s',
    async (_label, streamReplayMaxRetries, calls) => {
      const { chat, generateContentStream } = createHarness(
        streamReplayMaxRetries === undefined ? {} : { streamReplayMaxRetries },
      );
      generateContentStream.mockImplementation(() =>
        Promise.resolve(cutAfter([])),
      );

      const stream = await send(chat, `prompt-replay-budget-${calls}`);
      // A replay is silent to the caller: it yields no RETRY event, so the
      // request count and the diagnostics are the witnesses.
      const { caughtError } = await collectWithTimerAdvance(stream, [60_000]);

      expect((caughtError as Error).message).toContain('terminated');
      expect(generateContentStream).toHaveBeenCalledTimes(calls);
      // The diagnostics report the budget of the route, not a fixed number.
      expect(notTaken()).toMatchObject({
        attempts: calls - 1,
        maxRetries: streamReplayMaxRetries ?? 2,
      });
    },
  );

  it.each([
    ['the built-in budget', undefined, 4],
    ['a budget of zero', 0, 1],
    ['a budget of one', 1, 2],
  ] as const)(
    'continues a cut after delivered text within %s',
    async (_label, streamContinuationMaxRetries, calls) => {
      const { chat, generateContentStream } = createHarness(
        streamContinuationMaxRetries === undefined
          ? {}
          : { streamContinuationMaxRetries },
      );
      let cut = 0;
      generateContentStream.mockImplementation(() =>
        Promise.resolve(
          cutAfter([modelChunk([{ text: `fragment ${cut++} ` }])]),
        ),
      );

      const stream = await send(chat, `prompt-continuation-budget-${calls}`);
      const { events, caughtError } = await collectWithTimerAdvance(stream, [
        60_000,
      ]);

      expect((caughtError as Error).message).toContain('terminated');
      expect(generateContentStream).toHaveBeenCalledTimes(calls);
      // Each continuation tells the caller to keep its text buffer.
      expect(
        events.filter(
          (event) =>
            event.type === StreamEventType.RETRY && event.isContinuation,
        ),
      ).toHaveLength(calls - 1);
    },
  );

  it('spaces replays exponentially with jitter, capped by the route', async () => {
    const { chat, generateContentStream } = createHarness({
      streamRetryInitialDelayMs: 1_000,
      streamRetryMaxDelayMs: 2_000,
    });
    generateContentStream.mockImplementation(() =>
      Promise.resolve(cutAfter([])),
    );
    // A jitter of +15%: Math.random() at three quarters of its range.
    vi.spyOn(Math, 'random').mockReturnValue(0.75);

    const stream = await send(chat, 'prompt-replay-delays');
    await collectWithTimerAdvance(stream, [10_000]);

    expect(scheduledDelays('Transport stream retry scheduled')).toEqual([
      1_150, 2_000,
    ]);
  });

  it('spaces continuations exponentially with jitter, capped by the route', async () => {
    const { chat, generateContentStream } = createHarness({
      streamRetryInitialDelayMs: 1_000,
      streamRetryMaxDelayMs: 2_000,
      streamContinuationMaxRetries: 4,
    });
    let cut = 0;
    generateContentStream.mockImplementation(() =>
      Promise.resolve(cutAfter([modelChunk([{ text: `fragment ${cut++} ` }])])),
    );
    vi.spyOn(Math, 'random').mockReturnValue(0.75);

    const stream = await send(chat, 'prompt-continuation-delays');
    await collectWithTimerAdvance(stream, [20_000]);

    // 1 s and 2 s, then the route's cap of 2 s for every later step.
    expect(scheduledDelays('Transport stream continuation scheduled')).toEqual([
      1_150, 2_000, 2_000, 2_000,
    ]);
  });
});
