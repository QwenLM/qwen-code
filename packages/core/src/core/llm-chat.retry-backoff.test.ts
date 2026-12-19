/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import {
  LlmChat,
  llmPreparedProviderPin,
  StreamEventType,
  type LlmPreparedRequest,
  type StreamEvent,
} from './llm-chat.js';
import { AuthType } from './contentGenerator.js';
import { snapshotBoundRoute } from './bound-route.js';
import { createRetryRouteState } from './llm-chat-retry.js';
import { StreamContentError } from './openaiContentGenerator/pipeline.js';
import type { Config } from '../config/config.js';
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
