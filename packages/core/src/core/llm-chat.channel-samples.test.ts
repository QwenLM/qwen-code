/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import {
  llmPreparedProviderPin,
  StreamEventType,
  type LlmPreparedRequest,
} from './llm-chat.js';
import { StreamContentError } from './openaiContentGenerator/pipeline.js';
import { createRetryRouteState } from './llm-chat-retry.js';
import { AuthType } from './contentGenerator.js';
import { snapshotBoundRoute } from './bound-route.js';
import type { Config } from '../config/config.js';
import {
  collect,
  drain,
  modelChunk,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';
import {
  modelChannelKey,
  type ChannelSample,
} from '../telemetry/model-channel.js';
import {
  collectWithTimerAdvance,
  createHarness,
  endObservation,
  hasChunkText,
  textStream,
} from './llm-chat.retry-backoff.test-helper.js';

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

const sendWithSamples = (
  chat: ReturnType<typeof createHarness>['chat'],
  promptId: string,
  onChannelSample: (sample: ChannelSample) => void,
) =>
  chat.sendMessageStream(
    'test-model',
    { message: 'test' },
    promptId,
    undefined,
    { isSessionTurn: true, onChannelSample },
  );

describe('LlmChat channel samples', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.useRealTimers();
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
    const stream = await sendWithSamples(
      chat,
      'prompt-channel-invalid-retry',
      onChannelSample,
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
    const stream = await sendWithSamples(
      chat,
      'prompt-channel-rate-limit',
      onChannelSample,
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
    const stream = await sendWithSamples(
      chat,
      'prompt-channel-escalation',
      onChannelSample,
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
    const stream = await sendWithSamples(
      chat,
      'prompt-channel-route-switch',
      onChannelSample,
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
    const stream = await sendWithSamples(
      chat,
      'prompt-channel-fallback',
      onChannelSample,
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
    const stream = await sendWithSamples(
      chat,
      'prompt-snapshot',
      onChannelSample,
    );
    expect(hasChunkText(await collect(stream), 'Snapshot response')).toBe(true);
    expect(onChannelSample.mock.calls[0]?.[0]?.channelKey).toBe(
      modelChannelKey('openai', 'test-model', 'a'),
    );
  });
});
