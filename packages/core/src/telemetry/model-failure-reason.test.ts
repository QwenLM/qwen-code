/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { InvalidStreamError } from '../core/invalid-stream-error.js';
import {
  StreamInactivityTimeoutError,
  StreamLifetimeExceededError,
} from '../core/stream-guards.js';
import { AuthType } from '../utils/auth-type.js';
import { ResponsesHttpError } from '../utils/responses-http-error.js';
import {
  MODEL_FAILURE_REASONS,
  isModelFailureReason,
  sanitizeModelFailureReason,
  type ModelFailureReason,
} from './constants.js';
import { classifyModelFailureReason } from './model-failure-reason.js';

class RateLimitError extends Error {
  readonly status = 429;
  constructor(
    message: string,
    readonly code?: string,
    readonly type?: string,
  ) {
    super(message);
    this.name = 'RateLimitError';
  }
}

class APIUserAbortError extends Error {
  constructor(message = 'Request was aborted.') {
    super(message);
  }
}

class APIConnectionTimeoutError extends Error {
  constructor(message = 'Request timed out.') {
    super(message);
    this.name = 'APIConnectionTimeoutError';
  }
}

class APIConnectionError extends Error {
  constructor(message = 'Connection error.', cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'APIConnectionError';
  }
}

function httpError(
  status: number,
  message: string,
  extra?: Record<string, unknown>,
): Error {
  return Object.assign(new Error(message), { status, ...extra });
}

describe('model-failure-reason', () => {
  describe('allowlist helpers', () => {
    it('accepts every documented ModelFailureReason and rejects arbitrary strings', () => {
      for (const reason of MODEL_FAILURE_REASONS) {
        expect(isModelFailureReason(reason)).toBe(true);
        expect(sanitizeModelFailureReason(reason)).toBe(reason);
      }

      expect(isModelFailureReason('raw provider error sk-secret')).toBe(false);
      expect(isModelFailureReason('')).toBe(false);
      expect(isModelFailureReason(429)).toBe(false);
      expect(isModelFailureReason(undefined)).toBe(false);

      expect(sanitizeModelFailureReason('raw provider error sk-secret')).toBe(
        'unknown',
      );
      expect(sanitizeModelFailureReason(null)).toBe('unknown');
      expect(sanitizeModelFailureReason(undefined)).toBe('unknown');
    });
  });

  describe('classifyModelFailureReason', () => {
    it.each<[string, unknown, ModelFailureReason]>([
      [
        'DOMException AbortError',
        new DOMException('Aborted', 'AbortError'),
        'cancelled',
      ],
      [
        'Node ABORT_ERR',
        Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' }),
        'cancelled',
      ],
      ['SDK APIUserAbortError', new APIUserAbortError(), 'cancelled'],
      [
        'CanceledError',
        Object.assign(new Error('Canceled'), { name: 'CanceledError' }),
        'cancelled',
      ],
      [
        'HTTP 401 unauthorized',
        httpError(401, 'Unauthorized'),
        'authentication_failed',
      ],
      [
        'status-less invalid_api_key',
        { code: 'invalid_api_key', message: 'sk-secret-key invalid' },
        'authentication_failed',
      ],
      [
        'status-less authentication_error',
        { type: 'authentication_error', message: 'bad token' },
        'authentication_failed',
      ],
      ['HTTP 403 forbidden', httpError(403, 'Forbidden'), 'permission_denied'],
      [
        'status-less model_access_denied',
        { code: 'model_access_denied', message: 'no entitlement' },
        'permission_denied',
      ],
      [
        'HTTP 402 payment required',
        httpError(402, 'Insufficient balance'),
        'payment_required',
      ],
      [
        'Anthropic 400 billing_error',
        httpError(400, 'Credit balance too low', { type: 'billing_error' }),
        'payment_required',
      ],
      [
        'DashScope arrearage',
        { code: 'Arrearage', message: 'Account overdue' },
        'payment_required',
      ],
      [
        'DashScope 429 Throttling.AllocationQuota',
        httpError(429, 'Quota exhausted', {
          code: 'Throttling.AllocationQuota',
        }),
        'quota_exceeded',
      ],
      [
        'OpenAI 429 insufficient_quota',
        new RateLimitError(
          'You exceeded your current quota',
          'insufficient_quota',
        ),
        'quota_exceeded',
      ],
      [
        'Bailian quota exhausted with reset time',
        httpError(
          429,
          'Your 1-week quota has been exhausted. It will reset at 2026-12-19 00:00:00.',
        ),
        'quota_exceeded',
      ],
      [
        'HTTP 429 rate limit',
        new RateLimitError('Too many requests', 'rate_limit_exceeded'),
        'rate_limited',
      ],
      [
        'status-less rate_limit_error',
        { type: 'rate_limit_error', message: 'slow down' },
        'rate_limited',
      ],
      [
        'DashScope internal 1305 throttle',
        { error: { code: 1305, message: 'Too many requests' } },
        'rate_limited',
      ],
      [
        'HTTP 413 payload too large',
        httpError(413, 'Request entity too large'),
        'context_length_exceeded',
      ],
      [
        'OpenAI 400 context_length_exceeded code',
        httpError(400, 'Too many tokens', { code: 'context_length_exceeded' }),
        'context_length_exceeded',
      ],
      [
        'DashScope 400 input length range error',
        httpError(400, 'Range of input length should be [1, 196608]'),
        'context_length_exceeded',
      ],
      [
        'status-less request_too_large',
        { code: 'request_too_large', message: 'too large' },
        'context_length_exceeded',
      ],
      [
        'DashScope 400 data_inspection_failed',
        httpError(400, 'Input data may contain inappropriate content', {
          code: 'data_inspection_failed',
        }),
        'content_filtered',
      ],
      [
        'status-less SSE ResponseDataInspectionFailed',
        {
          code: 'ResponseDataInspectionFailed',
          message: 'Output blocked by moderation',
        },
        'content_filtered',
      ],
      [
        'status-less content_filter',
        { type: 'content_filter', message: 'filtered' },
        'content_filtered',
      ],
      ['HTTP 404 not found', httpError(404, 'Model not found'), 'not_found'],
      [
        'status-less model_not_found',
        { code: 'model_not_found', message: 'no such model' },
        'not_found',
      ],
      [
        'HTTP 400 invalid_request_error',
        httpError(400, 'Invalid schema', { type: 'invalid_request_error' }),
        'invalid_request',
      ],
      [
        'HTTP 422 unprocessable entity',
        httpError(422, 'Validation error'),
        'invalid_request',
      ],
      [
        'status-less invalid_parameter_error',
        { code: 'invalid_parameter_error', message: 'bad param' },
        'invalid_request',
      ],
      [
        'HTTP 408 request timeout',
        httpError(408, 'Request Timeout'),
        'timeout',
      ],
      [
        'HTTP 504 gateway timeout',
        httpError(504, 'Gateway Timeout'),
        'timeout',
      ],
      [
        'ResponsesHttpError 408',
        new ResponsesHttpError(408, 'Request timeout', new Headers()),
        'timeout',
      ],
      [
        'socket ETIMEDOUT',
        Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        'timeout',
      ],
      [
        'undici UND_ERR_CONNECT_TIMEOUT',
        new APIConnectionError(
          'fetch failed',
          Object.assign(new Error('connect timeout'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        ),
        'timeout',
      ],
      [
        'undici UND_ERR_HEADERS_TIMEOUT',
        new APIConnectionError(
          'fetch failed',
          Object.assign(new Error('headers timeout'), {
            code: 'UND_ERR_HEADERS_TIMEOUT',
          }),
        ),
        'timeout',
      ],
      [
        'undici UND_ERR_BODY_TIMEOUT',
        new APIConnectionError(
          'fetch failed',
          Object.assign(new Error('body timeout'), {
            code: 'UND_ERR_BODY_TIMEOUT',
          }),
        ),
        'timeout',
      ],
      [
        'APIConnectionTimeoutError without socket code',
        new APIConnectionTimeoutError(),
        'timeout',
      ],
      [
        'DOMException TimeoutError',
        new DOMException('The operation timed out', 'TimeoutError'),
        'timeout',
      ],
      [
        'wrapped cause TimeoutError',
        new APIConnectionError(
          'fetch failed',
          new DOMException('The operation timed out', 'TimeoutError'),
        ),
        'timeout',
      ],
      [
        'StreamInactivityTimeoutError',
        new StreamInactivityTimeoutError(60_000, 0, 60_000),
        'timeout',
      ],
      [
        'StreamLifetimeExceededError',
        new StreamLifetimeExceededError(300_000, 3, 300_000),
        'timeout',
      ],
      ['HTTP 529 overloaded', httpError(529, 'Overloaded'), 'overloaded'],
      [
        'Anthropic overloaded_error',
        { type: 'overloaded_error', message: 'Overloaded' },
        'overloaded',
      ],
      [
        'HTTP 503 service unavailable',
        httpError(503, 'Service Unavailable'),
        'service_unavailable',
      ],
      [
        'HTTP 500 internal server error',
        httpError(500, 'Internal Server Error'),
        'server_error',
      ],
      ['HTTP 502 bad gateway', httpError(502, 'Bad Gateway'), 'server_error'],
      [
        'ResponsesHttpError 500 with x-should-retry',
        new ResponsesHttpError(
          500,
          'Internal error',
          new Headers({ 'x-should-retry': 'true' }),
        ),
        'server_error',
      ],
      [
        'status-less upstream error carrying request_id',
        {
          code: 'KeyError',
          message: "'id'",
          request_id: 'req-upstream-123',
        },
        'server_error',
      ],
      [
        'ECONNRESET transport error',
        new APIConnectionError(
          'fetch failed',
          Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        ),
        'network_error',
      ],
      [
        'HTTP 500 caused by ECONNRESET prefers network_error',
        Object.assign(httpError(500, 'socket reset'), {
          cause: Object.assign(new Error('socket reset'), {
            code: 'ECONNRESET',
          }),
        }),
        'network_error',
      ],
      [
        '400 wrapped network error without provider body',
        httpError(
          400,
          '400 network error for request https://example.com: EOF',
        ),
        'network_error',
      ],
      [
        'APIConnectionError without socket code',
        new APIConnectionError('Connection error.'),
        'network_error',
      ],
      [
        'InvalidStreamError',
        new InvalidStreamError('Empty stream', 'NO_RESPONSE_TEXT'),
        'invalid_response',
      ],
      [
        'bodyless transient 400',
        httpError(400, '400 status code (no body)'),
        'invalid_response',
      ],
      ['generic Error without signals', new Error('boom'), 'unknown'],
      ['null input', null, 'unknown'],
      ['undefined input', undefined, 'unknown'],
    ])('classifies %s as %s', (_label, error, expected) => {
      expect(classifyModelFailureReason(error)).toBe(expected);
    });

    it('classifies Qwen OAuth free-tier quota exceeded when authType is QWEN_OAUTH', () => {
      const error = httpError(429, 'Free allocated quota exceeded', {
        code: 'insufficient_quota',
      });
      expect(
        classifyModelFailureReason(error, { authType: AuthType.QWEN_OAUTH }),
      ).toBe('quota_exceeded');
    });

    it('uses context.statusCode fallback when error carries no status', () => {
      expect(
        classifyModelFailureReason(new Error('upstream failed'), {
          statusCode: 429,
        }),
      ).toBe('rate_limited');
      expect(
        classifyModelFailureReason(new Error('upstream failed'), {
          statusCode: 503,
        }),
      ).toBe('service_unavailable');
      expect(
        classifyModelFailureReason(new Error('upstream failed'), {
          statusCode: 408,
        }),
      ).toBe('timeout');
    });

    it('maps upstream model-output format errors to server_error even on HTTP 400', () => {
      expect(
        classifyModelFailureReason(
          new Error('Malformed Qwen4 tool call: text outside a parameter'),
        ),
      ).toBe('server_error');
      expect(
        classifyModelFailureReason(
          httpError(
            400,
            '400 Malformed Qwen4 tool call: text outside a parameter',
            { type: 'invalid_request_error' },
          ),
        ),
      ).toBe('server_error');
    });

    it('keeps definitive 401 auth errors from being overridden by a nested timeout cause', () => {
      const error = Object.assign(httpError(401, 'Invalid API key'), {
        cause: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
      });
      expect(classifyModelFailureReason(error)).toBe('authentication_failed');
    });

    it('never leaks raw provider messages, keys, or arbitrary codes and survives hostile objects', () => {
      const secret = 'sk-live-super-secret-token-999';
      const cases: unknown[] = [
        httpError(500, `DB error with ${secret}`, {
          code: `custom_${secret}`,
          type: `type_${secret}`,
        }),
        { code: secret, message: `Prompt leaked: ${secret}` },
        new Proxy(
          {},
          {
            get() {
              throw new Error(`getter exploded with ${secret}`);
            },
          },
        ),
      ];

      const cyclic: { message: string; cause?: unknown } = {
        message: secret,
      };
      cyclic.cause = cyclic;
      cases.push(cyclic);

      for (const candidate of cases) {
        const reason = classifyModelFailureReason(candidate);
        expect(MODEL_FAILURE_REASONS.has(reason)).toBe(true);
        expect(reason).not.toContain(secret);
      }
    });
  });
});
