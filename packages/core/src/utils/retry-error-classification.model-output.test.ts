/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  classifyRetryError,
  isFallbackEligible,
  isRetryableUpstreamError,
  RETRY_DIAGNOSTIC_REASONS,
  toRetryDiagnostics,
} from './retryErrorClassification.js';
import { shouldRetryStreamEstablishmentError } from '../core/llm-chat-retry.js';
import {
  isRetryableStatuslessUpstreamError,
  isRetryableUpstreamModelOutputError,
} from '../core/stream-transport-retry.js';

const MODEL_OUTPUT_ERROR = {
  diagnosis: 'retryable',
  reason: 'upstream-model-output-error',
};

describe('upstream model-output format error classification', () => {
  it('classifies statusless Malformed Qwen4 tool call without request id as retryable', () => {
    const error = new Error(
      'Malformed Qwen4 tool call: text outside a parameter',
    );
    const classification = classifyRetryError(error);

    expect(classification).toMatchObject({
      kind: 'provider',
      ...MODEL_OUTPUT_ERROR,
    });
    expect(isRetryableUpstreamError(error)).toBe(true);
    expect(isRetryableUpstreamModelOutputError(classification)).toBe(true);
    expect(isRetryableStatuslessUpstreamError(classification)).toBe(false);
    expect(isFallbackEligible(classification)).toBe(false);
    expect(RETRY_DIAGNOSTIC_REASONS.has('upstream-model-output-error')).toBe(
      true,
    );
    expect(toRetryDiagnostics(classification)).toEqual({
      kind: 'provider',
      reason: 'upstream-model-output-error',
    });
  });

  it('classifies statusless Malformed Qwen4 tool call even with permanent-looking provider type/code', () => {
    const error = Object.assign(
      new Error('Malformed Qwen4 tool call: text outside a parameter'),
      {
        type: 'invalid_request_error',
        code: 'invalid_parameter',
        requestID: 'req-qwen4-1',
      },
    );

    const classification = classifyRetryError(error);
    expect(classification).toMatchObject({
      kind: 'provider',
      ...MODEL_OUTPUT_ERROR,
      requestId: 'req-qwen4-1',
    });
    expect(isRetryableUpstreamError(error)).toBe(true);
  });

  it('classifies HTTP 400, 422, and 500 Malformed Qwen4 tool call rejections as retryable without triggering fallback', () => {
    for (const status of [400, 422, 500]) {
      const error = Object.assign(
        new Error(
          `${status} Malformed Qwen4 tool call: text outside a parameter`,
        ),
        {
          status,
          type: 'invalid_request_error',
          error: {
            message: 'Malformed Qwen4 tool call: text outside a parameter',
          },
        },
      );

      const classification = classifyRetryError(error);
      expect(classification).toMatchObject({
        kind: 'http',
        statusCode: status,
        ...MODEL_OUTPUT_ERROR,
      });
      expect(isRetryableUpstreamError(error)).toBe(true);
      expect(isFallbackEligible(classification)).toBe(false);
      expect(
        shouldRetryStreamEstablishmentError(
          error,
          { authType: undefined, extraRetryErrorCodes: undefined },
          {
            isSchemaDepthError: () => false,
            isInvalidArgumentError: () => false,
          },
        ),
      ).toBe(true);
    }
  });

  it('classifies llama.cpp peg-native model-output format errors and cause-wrapped variants as retryable', () => {
    const pegError = new Error(
      'The model produced output that does not match the expected peg-native format',
    );
    expect(classifyRetryError(pegError)).toMatchObject({
      kind: 'provider',
      ...MODEL_OUTPUT_ERROR,
    });

    const wrapped = new Error('stream failed', {
      cause: new Error('Malformed Qwen4 tool call: unexpected closing tag'),
    });
    expect(classifyRetryError(wrapped)).toMatchObject({
      kind: 'provider',
      ...MODEL_OUTPUT_ERROR,
    });
  });

  it('keeps generic HTTP 400 malformed tool call client errors, auth errors, and aborts fail-fast', () => {
    const genericClient400 = {
      status: 400,
      code: 'invalid_request_error',
      request_id: 'req-400',
      message: 'malformed tool call',
    };
    expect(classifyRetryError(genericClient400)).toMatchObject({
      kind: 'http',
      diagnosis: 'fail-fast',
      statusCode: 400,
      reason: 'client-error',
    });
    expect(
      shouldRetryStreamEstablishmentError(
        genericClient400,
        { authType: undefined, extraRetryErrorCodes: undefined },
        {
          isSchemaDepthError: () => false,
          isInvalidArgumentError: () => false,
        },
      ),
    ).toBe(false);

    const auth401 = Object.assign(
      new Error('401 Malformed Qwen4 tool call: text outside a parameter'),
      { status: 401 },
    );
    expect(classifyRetryError(auth401)).toMatchObject({
      kind: 'http',
      diagnosis: 'fail-fast',
      statusCode: 401,
      reason: 'auth-error',
    });

    const aborted = Object.assign(
      new Error('Malformed Qwen4 tool call: text outside a parameter'),
      { name: 'AbortError' },
    );
    expect(classifyRetryError(aborted)).toMatchObject({
      kind: 'abort',
      diagnosis: 'fail-fast',
      reason: 'aborted',
    });

    for (const permanentCode of [
      'data_inspection_failed',
      'context_length_exceeded',
      'invalid_api_key',
    ]) {
      const permanentStatusless = Object.assign(
        new Error('Malformed Qwen4 tool call: text outside a parameter'),
        { code: permanentCode, requestID: 'req-perm-1' },
      );
      expect(classifyRetryError(permanentStatusless)).toMatchObject({
        kind: 'provider',
        diagnosis: 'fail-fast',
        reason: 'permanent-provider-code',
      });

      const permanent400 = Object.assign(
        new Error('400 Malformed Qwen4 tool call: text outside a parameter'),
        { status: 400, code: permanentCode },
      );
      expect(classifyRetryError(permanent400)).toMatchObject({
        kind: 'http',
        diagnosis: 'fail-fast',
        statusCode: 400,
        reason: 'client-error',
      });
    }
  });
});
