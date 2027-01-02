/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  MODEL_FAILURE_REASON_ATTRIBUTE,
  MODEL_FAILURE_REASON_CANCELLED,
  MODEL_FAILURE_REASON_RATE_LIMITED,
  MODEL_FAILURE_REASON_UNKNOWN,
  type ModelFailureReason,
} from './constants.js';

const mockState = vi.hoisted(() => ({
  sdkInitialized: true,
}));

vi.mock('./sdk-state.js', () => ({
  isTelemetrySdkInitialized: () => mockState.sdkInitialized,
}));

interface MockSpanRecord {
  name: string;
  attributes: Record<string, unknown>;
  statuses: Array<{ code: number; message?: string }>;
  ended: boolean;
}

const mockSpans: MockSpanRecord[] = [];

vi.mock('@opentelemetry/api', async () => {
  const actual =
    await vi.importActual<typeof import('@opentelemetry/api')>(
      '@opentelemetry/api',
    );
  let seq = 0;

  function createMockSpan(
    name: string,
    opts?: { attributes?: Record<string, unknown> },
  ) {
    const id = String(++seq).padStart(16, '0');
    const record: MockSpanRecord = {
      name,
      attributes: { ...(opts?.attributes ?? {}) },
      statuses: [],
      ended: false,
    };
    mockSpans.push(record);
    return {
      ...record,
      spanContext: () => ({
        traceId: '1'.repeat(32),
        spanId: id,
        traceFlags: 1,
      }),
      setAttributes(attrs: Record<string, unknown>) {
        Object.assign(record.attributes, attrs);
      },
      setAttribute(key: string, value: unknown) {
        record.attributes[key] = value;
      },
      setStatus(status: { code: number; message?: string }) {
        record.statuses.push(status);
      },
      end() {
        record.ended = true;
      },
    };
  }

  return {
    ...actual,
    trace: {
      ...actual.trace,
      getTracer: () => ({
        startSpan: (
          name: string,
          opts?: { attributes?: Record<string, unknown> },
        ) => createMockSpan(name, opts),
      }),
    },
  };
});

import {
  clearSessionTracingForTesting,
  endLLMRequestSpan,
  startLLMRequestSpan,
} from './session-tracing.js';

describe('session-tracing LLM failure_reason metadata', () => {
  beforeEach(() => {
    mockState.sdkInitialized = true;
    mockSpans.length = 0;
    clearSessionTracingForTesting();
  });

  afterEach(() => {
    clearSessionTracingForTesting();
  });

  it('emits allowlisted failure_reason alongside error_type and error_status_code on failed LLM spans', () => {
    const span = startLLMRequestSpan('qwen3-coder', 'prompt-1');
    endLLMRequestSpan(span, {
      success: false,
      error: 'API call failed',
      errorType: 'RateLimitError',
      errorStatusCode: 429,
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    });

    expect(mockSpans).toHaveLength(1);
    const record = mockSpans[0]!;
    expect(record.attributes).toMatchObject({
      success: false,
      error: 'API call failed',
      error_type: 'RateLimitError',
      'error.type': 'RateLimitError',
      error_status_code: 429,
      [MODEL_FAILURE_REASON_ATTRIBUTE]: 'rate_limited',
    });
    expect(record.statuses).toEqual([
      { code: SpanStatusCode.ERROR, message: 'API call failed' },
    ]);
  });

  it('defaults failure_reason to unknown when omitted on a failed LLM span', () => {
    const span = startLLMRequestSpan('qwen3-coder', 'prompt-2');
    endLLMRequestSpan(span, {
      success: false,
      error: 'API call failed',
    });

    const record = mockSpans[0]!;
    expect(record.attributes['error.type']).toBe('llm_error');
    expect(record.attributes[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe(
      MODEL_FAILURE_REASON_UNKNOWN,
    );
    expect(record.statuses[0]?.code).toBe(SpanStatusCode.ERROR);
  });

  it('fails closed to unknown if an unallowlisted failureReason string is supplied', () => {
    const rawSecret = 'raw upstream error sk-secret-12345';
    const span = startLLMRequestSpan('qwen3-coder', 'prompt-3');
    endLLMRequestSpan(span, {
      success: false,
      error: 'API call failed',
      failureReason: rawSecret as unknown as ModelFailureReason,
    });

    const record = mockSpans[0]!;
    expect(record.attributes[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe(
      MODEL_FAILURE_REASON_UNKNOWN,
    );
    expect(JSON.stringify(record.attributes)).not.toContain(rawSecret);
  });

  it('emits failure_reason=cancelled and leaves status UNSET on cancelled LLM spans', () => {
    const span = startLLMRequestSpan('qwen3-coder', 'prompt-4');
    endLLMRequestSpan(span, {
      success: false,
      cancelled: true,
      error: 'API call aborted',
      errorType: 'APIUserAbortError',
    });

    const record = mockSpans[0]!;
    expect(record.statuses).toHaveLength(0);
    expect(record.attributes[MODEL_FAILURE_REASON_ATTRIBUTE]).toBe(
      MODEL_FAILURE_REASON_CANCELLED,
    );
    expect(record.attributes['error_type']).toBeUndefined();
    expect(record.attributes['error.type']).toBeUndefined();
  });

  it('omits failure_reason on successful LLM spans even if provided', () => {
    const span = startLLMRequestSpan('qwen3-coder', 'prompt-5');
    endLLMRequestSpan(span, {
      success: true,
      failureReason: MODEL_FAILURE_REASON_RATE_LIMITED,
    });

    const record = mockSpans[0]!;
    expect(record.attributes).not.toHaveProperty(
      MODEL_FAILURE_REASON_ATTRIBUTE,
    );
    expect(record.statuses).toHaveLength(0);
  });
});
