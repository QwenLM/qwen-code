/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SpanStatusCode } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import type { Config } from '../config/config.js';
import {
  MODEL_FAILURE_REASON_ATTRIBUTE,
  MODEL_FAILURE_REASON_RATE_LIMITED,
  MODEL_FAILURE_REASON_UNKNOWN,
  type ModelFailureReason,
} from './constants.js';
import { LogToSpanProcessor } from './log-to-span-processor.js';
import { logApiError, logApiRetry } from './loggers.js';
import { QwenLogger } from './qwen-logger/qwen-logger.js';
import * as sdk from './sdk.js';
import { ApiErrorEvent, ApiRetryEvent } from './types.js';

class RateLimitError extends Error {
  readonly status = 429;
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitError';
  }
}

class ServiceUnavailableError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = 'ServiceUnavailableError';
  }
}

function makeFakeConfig(sessionId = 'hosted-session-1'): Config {
  return {
    getSessionId: () => sessionId,
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getChatRecordingService: () => undefined,
  } as unknown as Config;
}

describe('LogToSpanProcessor default redaction with model failure_reason', () => {
  let exportedSpans: ReadableSpan[];
  let processor: LogToSpanProcessor;
  let loggerProvider: LoggerProvider;

  beforeEach(() => {
    exportedSpans = [];
    const exporter: SpanExporter = {
      export: (spans, resultCallback) => {
        exportedSpans.push(...spans);
        resultCallback({ code: 0 });
      },
      shutdown: async () => undefined,
      forceFlush: async () => undefined,
    };
    // Default configuration: includeSensitiveSpanAttributes defaults to false.
    processor = new LogToSpanProcessor(exporter, { flushIntervalMs: 60_000 });
    loggerProvider = new LoggerProvider({ processors: [processor] });
    logs.setGlobalLoggerProvider(loggerProvider);
    vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(true);
    vi.spyOn(QwenLogger, 'getInstance').mockReturnValue(undefined);
  });

  afterEach(async () => {
    logs.disable();
    await loggerProvider.shutdown();
    vi.restoreAllMocks();
  });

  it('strips raw error_message/error.message from bridged api_error spans while preserving failure_reason, error.type, and status_code', async () => {
    const rawProviderSecret =
      'Bearer sk-secret-12345 quota details for internal-tenant';
    logApiError(
      makeFakeConfig(),
      new ApiErrorEvent({
        executionId: 'exec-1',
        model: 'qwen3-coder',
        durationMs: 120,
        promptId: 'prompt-1',
        errorMessage: rawProviderSecret,
        errorType: 'RateLimitError',
        statusCode: 429,
        failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
      }),
    );

    await processor.forceFlush();
    expect(exportedSpans).toHaveLength(1);
    const span = exportedSpans[0]!;

    expect(span.name).toBe('qwen-code.api_error');
    expect(span.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'Log event recorded error',
    });
    expect(span.attributes[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe(
      'rate_limited',
    );
    expect(span.attributes['error_type']).toBe('RateLimitError');
    expect(span.attributes['error.type']).toBe('RateLimitError');
    expect(span.attributes['status_code']).toBe(429);
    expect(span.attributes['http.status_code']).toBe(429);

    expect(span.attributes).not.toHaveProperty('error');
    expect(span.attributes).not.toHaveProperty('error_message');
    expect(span.attributes).not.toHaveProperty('error.message');
    expect(JSON.stringify(span.attributes)).not.toContain(rawProviderSecret);
    expect(JSON.stringify(span.status)).not.toContain(rawProviderSecret);
  });

  it('strips raw error_message from bridged api_retry spans while preserving failure_reason, error_type, and status_code', async () => {
    const rawProviderSecret =
      'upstream backend 10.0.0.42 overloaded for tenant-secret';
    logApiRetry(
      makeFakeConfig(),
      new ApiRetryEvent({
        model: 'qwen3-coder',
        promptId: 'prompt-2',
        attemptNumber: 1,
        error: new ServiceUnavailableError(rawProviderSecret),
        statusCode: 503,
        retryDelayMs: 1500,
      }),
    );

    await processor.forceFlush();
    expect(exportedSpans).toHaveLength(1);
    const span = exportedSpans[0]!;

    expect(span.name).toBe('qwen-code.api_retry');
    expect(span.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'Log event recorded error',
    });
    expect(span.attributes['attempt_number']).toBe(1);
    expect(span.attributes[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe(
      'service_unavailable',
    );
    expect(span.attributes['error_type']).toBe('ServiceUnavailableError');
    expect(span.attributes['status_code']).toBe(503);
    expect(span.attributes['retry_delay_ms']).toBe(1500);

    expect(span.attributes).not.toHaveProperty('error_message');
    expect(span.attributes).not.toHaveProperty('error.message');
    expect(JSON.stringify(span.attributes)).not.toContain(rawProviderSecret);
  });

  it('derives failure_reason from numeric string statusCode on ApiRetryEvent when error carries no status', async () => {
    logApiRetry(
      makeFakeConfig(),
      new ApiRetryEvent({
        model: 'qwen3-coder',
        promptId: 'prompt-2b',
        attemptNumber: 1,
        error: new Error('upstream gateway failed'),
        statusCode: '503',
        retryDelayMs: 500,
      }),
    );

    await processor.forceFlush();
    expect(exportedSpans).toHaveLength(1);
    expect(exportedSpans[0]!.attributes[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe(
      'service_unavailable',
    );
  });

  it('fails closed to unknown when failure_reason is mutated to an unallowlisted string before emit', async () => {
    const rawSecret = 'raw secret leaked via mutation';
    const errorEvent = new ApiErrorEvent({
      model: 'qwen3-coder',
      durationMs: 50,
      promptId: 'prompt-3',
      errorMessage: rawSecret,
      errorType: 'RateLimitError',
      statusCode: 429,
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    });
    errorEvent.failure_reason = rawSecret as unknown as ModelFailureReason;

    const retryEvent = new ApiRetryEvent({
      model: 'qwen3-coder',
      promptId: 'prompt-3',
      attemptNumber: 1,
      error: new RateLimitError(rawSecret),
      statusCode: 429,
      retryDelayMs: 500,
    });
    retryEvent.failure_reason = rawSecret as unknown as ModelFailureReason;

    logApiError(makeFakeConfig(), errorEvent);
    logApiRetry(makeFakeConfig(), retryEvent);

    await processor.forceFlush();
    expect(exportedSpans).toHaveLength(2);
    for (const span of exportedSpans) {
      expect(span.attributes[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe(
        MODEL_FAILURE_REASON_UNKNOWN,
      );
      expect(JSON.stringify(span.attributes)).not.toContain(rawSecret);
    }
  });

  it('keeps prompts, request/response text, tool arguments, and raw errors excluded by default', async () => {
    const logger = loggerProvider.getLogger('qwen-code');
    logger.emit({
      body: 'synthetic sensitive payload test',
      attributes: {
        'event.name': 'qwen-code.api_error',
        prompt: 'secret user prompt',
        function_args: '{"token":"secret-arg"}',
        request_text: 'secret request text',
        response_text: 'secret response text',
        error: 'secret raw error',
        error_message: 'secret raw error_message',
        'error.message': 'secret raw error.message',
        error_type: 'RateLimitError',
        status_code: 429,
        [MODEL_FAILURE_REASON_ATTRIBUTE]: 'rate_limited',
      },
    });

    await processor.forceFlush();
    expect(exportedSpans).toHaveLength(1);
    const attrs = exportedSpans[0]!.attributes;

    expect(attrs).not.toHaveProperty('prompt');
    expect(attrs).not.toHaveProperty('function_args');
    expect(attrs).not.toHaveProperty('request_text');
    expect(attrs).not.toHaveProperty('response_text');
    expect(attrs).not.toHaveProperty('error');
    expect(attrs).not.toHaveProperty('error_message');
    expect(attrs).not.toHaveProperty('error.message');
    expect(attrs[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe('rate_limited');
    expect(attrs['error_type']).toBe('RateLimitError');
    expect(attrs['status_code']).toBe(429);
  });
});
