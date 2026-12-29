/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  GenerateContentResponse,
  type GenerateContentParameters,
} from '@google/genai';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import {
  BasicTracerProvider,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import type { Config } from '../../config/config.js';
import {
  MODEL_FAILURE_REASON_ATTRIBUTE,
  SPAN_LLM_REQUEST,
} from '../../telemetry/constants.js';
import { LogToSpanProcessor } from '../../telemetry/log-to-span-processor.js';
import { logApiRetry } from '../../telemetry/loggers.js';
import { QwenLogger } from '../../telemetry/qwen-logger/qwen-logger.js';
import * as sdk from '../../telemetry/sdk-state.js';
import { clearSessionTracingForTesting } from '../../telemetry/session-tracing.js';
import { ApiRetryEvent } from '../../telemetry/types.js';
import { AuthType } from '../../utils/auth-type.js';
import { retryWithBackoff } from '../../utils/retry.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import { LoggingContentGenerator } from './loggingContentGenerator.js';

const DEFAULT_GENERATOR_CONFIG: ContentGeneratorConfig = {
  model: 'qwen3-coder',
  authType: AuthType.USE_OPENAI,
};

class RateLimitError extends Error {
  readonly status = 429;
  constructor(
    message: string,
    readonly code = 'rate_limit_exceeded',
  ) {
    super(message);
    this.name = 'RateLimitError';
  }
}

class AuthenticationError extends Error {
  readonly status = 401;
  constructor(message: string) {
    super(message);
    this.name = 'AuthenticationError';
  }
}

class ServiceUnavailableError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = 'ServiceUnavailableError';
  }
}

class APIUserAbortError extends Error {
  constructor(message = 'Request was aborted.') {
    super(message);
  }
}

function createConfig(sessionId = 'hosted-retry-session'): Config {
  const configContent = {
    authType: AuthType.USE_OPENAI,
    enableOpenAILogging: false,
  };
  return {
    getContentGeneratorConfig: () => configContent,
    getAuthType: () => AuthType.USE_OPENAI,
    getWorkingDir: () => process.cwd(),
    // Default telemetry configuration: sensitive span attributes disabled.
    getTelemetryIncludeSensitiveSpanAttributes: () => false,
    getTelemetryLogPromptsEnabled: () => false,
    getTelemetrySensitiveSpanAttributeMaxLength: () => 1024 * 1024,
    getUsageStatisticsEnabled: () => false,
    getChatRecordingService: () => undefined,
    notifyRequestLifecycle: vi.fn(),
    getSessionId: () => sessionId,
    getTelemetryUserId: () => undefined,
    getUserMemory: () => '',
    getAutoMemoryPrompt: () => '',
    getAutoCompactThreshold: () => undefined,
    getToolRegistry: () => ({ getTool: () => undefined }),
    getSkillManager: () => null,
  } as unknown as Config;
}

function createResponse(text = 'ok'): GenerateContentResponse {
  const response = new GenerateContentResponse();
  response.responseId = 'resp-ok';
  response.modelVersion = 'qwen3-coder';
  response.candidates = [
    {
      content: {
        role: 'model',
        parts: [{ text }],
      },
      finishReason: 'STOP' as never,
    },
  ];
  return response;
}

function makeRequest(abortSignal?: AbortSignal): GenerateContentParameters {
  return {
    model: 'qwen3-coder',
    contents: [{ role: 'user', parts: [{ text: 'secret user prompt' }] }],
    ...(abortSignal ? { config: { abortSignal } } : {}),
  };
}

describe('LoggingContentGenerator model failure_reason end-to-end (default redaction)', () => {
  let nativeSpans: ReadableSpan[];
  let bridgedSpans: ReadableSpan[];
  let tracerProvider: BasicTracerProvider;
  let logToSpanProcessor: LogToSpanProcessor;
  let loggerProvider: LoggerProvider;

  beforeEach(() => {
    nativeSpans = [];
    bridgedSpans = [];
    clearSessionTracingForTesting();

    const nativeExporter: SpanExporter = {
      export: (spans, cb) => {
        nativeSpans.push(...spans);
        cb({ code: 0 });
      },
      shutdown: async () => undefined,
      forceFlush: async () => undefined,
    };
    const bridgedExporter: SpanExporter = {
      export: (spans, cb) => {
        bridgedSpans.push(...spans);
        cb({ code: 0 });
      },
      shutdown: async () => undefined,
      forceFlush: async () => undefined,
    };

    tracerProvider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(nativeExporter)],
    });
    trace.setGlobalTracerProvider(tracerProvider);

    // Default telemetry configuration: includeSensitiveSpanAttributes is false.
    logToSpanProcessor = new LogToSpanProcessor(bridgedExporter, {
      flushIntervalMs: 60_000,
    });
    loggerProvider = new LoggerProvider({ processors: [logToSpanProcessor] });
    logs.setGlobalLoggerProvider(loggerProvider);

    vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(true);
    vi.spyOn(QwenLogger, 'getInstance').mockReturnValue(undefined);
  });

  afterEach(async () => {
    vi.useRealTimers();
    clearSessionTracingForTesting();
    trace.disable();
    logs.disable();
    await tracerProvider.shutdown();
    await loggerProvider.shutdown();
    vi.restoreAllMocks();
  });

  it('exports display-safe failure_reason on llm_request, api_error, and api_retry across a controlled retry without leaking raw errors or prompts', async () => {
    const rawSecret = 'sk-live-secret-key-999 rate limit for private-org';
    const config = createConfig();
    let calls = 0;

    const wrapped: ContentGenerator = {
      generateContent: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          throw new RateLimitError(rawSecret);
        }
        return createResponse('recovered');
      }),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    const generator = new LoggingContentGenerator(
      wrapped,
      config,
      DEFAULT_GENERATOR_CONFIG,
    );

    const result = await retryWithBackoff(
      () => generator.generateContent(makeRequest(), 'prompt-retry-1'),
      {
        maxAttempts: 2,
        initialDelayMs: 1,
        maxDelayMs: 1,
        onRetry: (info) => {
          logApiRetry(
            config,
            new ApiRetryEvent({
              model: 'qwen3-coder',
              promptId: 'prompt-retry-1',
              attemptNumber: info.attempt,
              error: info.error,
              statusCode: info.errorStatus,
              retryDelayMs: info.delayMs,
            }),
          );
        },
      },
    );

    expect(result.responseId).toBe('resp-ok');
    await logToSpanProcessor.forceFlush();

    const llmSpans = nativeSpans.filter((s) => s.name === SPAN_LLM_REQUEST);
    expect(llmSpans).toHaveLength(2);

    const failedAttempt = llmSpans[0]!;
    expect(failedAttempt.attributes).toMatchObject({
      attempt: 1,
      success: false,
      error: 'API call failed',
      error_type: 'RateLimitError',
      'error.type': 'RateLimitError',
      error_status_code: 429,
      [MODEL_FAILURE_REASON_ATTRIBUTE]: 'rate_limited',
    });
    expect(failedAttempt.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'API call failed',
    });
    expect(failedAttempt.attributes).not.toHaveProperty(
      'gen_ai.input.messages',
    );

    const succeededAttempt = llmSpans[1]!;
    expect(succeededAttempt.attributes['attempt']).toBe(2);
    expect(succeededAttempt.attributes['success']).toBe(true);
    expect(succeededAttempt.attributes).not.toHaveProperty(
      MODEL_FAILURE_REASON_ATTRIBUTE,
    );
    expect(succeededAttempt.attributes).not.toHaveProperty('error_type');
    expect(succeededAttempt.attributes).not.toHaveProperty('error_status_code');

    const apiErrorSpan = bridgedSpans.find(
      (s) => s.name === 'qwen-code.api_error',
    );
    expect(apiErrorSpan).toBeDefined();
    expect(apiErrorSpan!.attributes).toMatchObject({
      prompt_id: 'prompt-retry-1',
      error_type: 'RateLimitError',
      'error.type': 'RateLimitError',
      status_code: 429,
      'http.status_code': 429,
      [MODEL_FAILURE_REASON_ATTRIBUTE]: 'rate_limited',
    });
    expect(apiErrorSpan!.attributes).not.toHaveProperty('error_message');
    expect(apiErrorSpan!.attributes).not.toHaveProperty('error.message');

    const apiRetrySpan = bridgedSpans.find(
      (s) => s.name === 'qwen-code.api_retry',
    );
    expect(apiRetrySpan).toBeDefined();
    expect(apiRetrySpan!.attributes).toMatchObject({
      prompt_id: 'prompt-retry-1',
      attempt_number: 1,
      error_type: 'RateLimitError',
      status_code: 429,
      [MODEL_FAILURE_REASON_ATTRIBUTE]: 'rate_limited',
    });
    expect(apiRetrySpan!.attributes).not.toHaveProperty('error_message');

    for (const span of [...nativeSpans, ...bridgedSpans]) {
      const serialized = JSON.stringify({
        attributes: span.attributes,
        status: span.status,
      });
      expect(serialized).not.toContain(rawSecret);
      expect(serialized).not.toContain('secret user prompt');
    }
  });

  it('classifies streaming setup (401) and mid-stream (503) failures with safe failure_reason', async () => {
    const authSecret = 'Invalid key sk-secret-auth-401';
    const unavailableSecret = 'Internal backend shard-7 down';
    const config = createConfig();

    const wrapped: ContentGenerator = {
      generateContent: vi.fn(),
      generateContentStream: vi
        .fn()
        .mockRejectedValueOnce(new AuthenticationError(authSecret))
        .mockResolvedValueOnce(
          (async function* () {
            yield createResponse('partial');
            throw new ServiceUnavailableError(unavailableSecret);
          })(),
        ),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    const generator = new LoggingContentGenerator(
      wrapped,
      config,
      DEFAULT_GENERATOR_CONFIG,
    );

    await expect(
      generator.generateContentStream(makeRequest(), 'prompt-stream-setup'),
    ).rejects.toThrow(AuthenticationError);

    const stream = await generator.generateContentStream(
      makeRequest(),
      'prompt-stream-mid',
    );
    await expect(async () => {
      for await (const _chunk of stream) {
        // consume until mid-stream error
      }
    }).rejects.toThrow(ServiceUnavailableError);

    await logToSpanProcessor.forceFlush();

    const llmSpans = nativeSpans.filter((s) => s.name === SPAN_LLM_REQUEST);
    expect(llmSpans).toHaveLength(2);
    expect(llmSpans[0]!.attributes).toMatchObject({
      error_type: 'AuthenticationError',
      error_status_code: 401,
      [MODEL_FAILURE_REASON_ATTRIBUTE]: 'authentication_failed',
    });
    expect(llmSpans[1]!.attributes).toMatchObject({
      error_type: 'ServiceUnavailableError',
      error_status_code: 503,
      [MODEL_FAILURE_REASON_ATTRIBUTE]: 'service_unavailable',
    });

    const apiErrorSpans = bridgedSpans.filter(
      (s) => s.name === 'qwen-code.api_error',
    );
    expect(apiErrorSpans).toHaveLength(2);
    expect(apiErrorSpans[0]!.attributes[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe(
      'authentication_failed',
    );
    expect(apiErrorSpans[1]!.attributes[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe(
      'service_unavailable',
    );

    for (const span of [...nativeSpans, ...bridgedSpans]) {
      const serialized = JSON.stringify({
        attributes: span.attributes,
        status: span.status,
      });
      expect(serialized).not.toContain(authSecret);
      expect(serialized).not.toContain(unavailableSecret);
    }
  });

  it('records failure_reason=timeout when a streaming span hits the idle watchdog', async () => {
    vi.useFakeTimers();
    const config = createConfig();
    let releaseStream: (() => void) | undefined;
    const streamBlocker = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const wrapped: ContentGenerator = {
      generateContent: vi.fn(),
      generateContentStream: vi.fn(async () =>
        (async function* () {
          await streamBlocker;
          yield createResponse('late');
        })(),
      ),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    const generator = new LoggingContentGenerator(
      wrapped,
      config,
      DEFAULT_GENERATOR_CONFIG,
    );
    const stream = await generator.generateContentStream(
      makeRequest(),
      'prompt-idle-timeout',
    );
    const nextPromise = stream.next();

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);

    const llmSpan = nativeSpans.find((s) => s.name === SPAN_LLM_REQUEST);
    expect(llmSpan).toBeDefined();
    expect(llmSpan!.attributes).toMatchObject({
      success: false,
      'stream.timed_out': true,
      error: 'Stream span timed out (idle)',
      'error.type': 'llm_error',
      [MODEL_FAILURE_REASON_ATTRIBUTE]: 'timeout',
    });
    expect(llmSpan!.status.code).toBe(SpanStatusCode.ERROR);

    releaseStream?.();
    await nextPromise;
    await stream.return?.(undefined);
  });

  it('times a streaming span out 5 minutes after the last chunk with one timer per stream', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    let releaseStream: (() => void) | undefined;
    const streamBlocker = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const wrapped: ContentGenerator = {
      generateContent: vi.fn(),
      generateContentStream: vi.fn(async () =>
        (async function* () {
          yield createResponse('first');
          await new Promise((resolve) => setTimeout(resolve, 4 * 60_000));
          yield createResponse('second');
          await new Promise((resolve) => setTimeout(resolve, 4 * 60_000));
          yield createResponse('third');
          await streamBlocker;
        })(),
      ),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;
    const generator = new LoggingContentGenerator(
      wrapped,
      createConfig(),
      DEFAULT_GENERATOR_CONFIG,
    );
    const llmSpan = () => nativeSpans.find((s) => s.name === SPAN_LLM_REQUEST);

    try {
      const stream = await generator.generateContentStream(
        makeRequest(),
        'prompt-idle-after-last-chunk',
      );
      expect((await stream.next()).done).toBe(false);
      const second = stream.next();
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect((await second).done).toBe(false);
      const third = stream.next();
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect((await third).done).toBe(false);
      const end = stream.next();

      // The last chunk arrived at 8 minutes, so the span stays open until 13.
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(llmSpan()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(llmSpan()?.attributes).toMatchObject({
        'stream.timed_out': true,
      });
      expect(
        setTimeoutSpy.mock.calls.filter(([, ms]) => ms === 5 * 60_000),
      ).toHaveLength(1);

      releaseStream?.();
      await end;
      await stream.return?.(undefined);
    } finally {
      // Restore before afterEach swaps the fake timers back out.
      setTimeoutSpy.mockRestore();
    }
  });

  it('records failure_reason=cancelled without error status or api_error on user abort', async () => {
    const config = createConfig();
    const wrapped: ContentGenerator = {
      generateContent: vi.fn(async () => {
        throw new APIUserAbortError();
      }),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    const generator = new LoggingContentGenerator(
      wrapped,
      config,
      DEFAULT_GENERATOR_CONFIG,
    );

    await expect(
      generator.generateContent(
        makeRequest(AbortSignal.abort()),
        'prompt-user-abort',
      ),
    ).rejects.toBeInstanceOf(APIUserAbortError);

    await logToSpanProcessor.forceFlush();

    const llmSpan = nativeSpans.find((s) => s.name === SPAN_LLM_REQUEST);
    expect(llmSpan).toBeDefined();
    expect(llmSpan!.attributes).toMatchObject({
      success: false,
      error: 'API call aborted',
      [MODEL_FAILURE_REASON_ATTRIBUTE]: 'cancelled',
    });
    expect(llmSpan!.attributes).not.toHaveProperty('error_type');
    expect(llmSpan!.attributes).not.toHaveProperty('error.type');
    expect(llmSpan!.status.code).toBe(SpanStatusCode.UNSET);
    expect(
      bridgedSpans.filter((s) => s.name === 'qwen-code.api_error'),
    ).toHaveLength(0);
  });
});
