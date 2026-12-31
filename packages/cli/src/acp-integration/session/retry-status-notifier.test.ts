/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildRetryStatusNotification,
  extractRetryStatusCode,
  sanitizeRetryErrorMessage,
  RetryStatusNotifier,
  RETRY_STATUS_NOTIFICATION_METHOD,
} from './retry-status-notifier.js';

describe('retry-status-notifier', () => {
  it('builds a normalized payload including retryAt and extracted status code', () => {
    const info = {
      attempt: 3,
      maxRetries: 10,
      delayMs: 30_000,
      message: 'HTTP 503 Service Unavailable\n  retry after 30s\n{"attempt":3}',
      skipDelay: vi.fn(),
    };
    const payload = buildRetryStatusNotification('session-1', info, 1_000_000);
    expect(payload).toEqual({
      v: 1,
      sessionId: 'session-1',
      active: true,
      attempt: 3,
      maxRetries: 10,
      delayMs: 30_000,
      retryAt: 1_030_000,
      statusCode: 503,
      errorMessage:
        'HTTP 503 Service Unavailable retry after 30s {"attempt":3}',
    });
  });

  it('prefers explicit statusCode/phase and truncates long messages to 160 chars', () => {
    const longMessage = `prefix ${'x'.repeat(400)}`;
    const payload = buildRetryStatusNotification(
      'session-2',
      {
        attempt: 1,
        maxRetries: 5,
        delayMs: 1_000,
        message: longMessage,
        statusCode: 429,
        phase: 'rate_limit',
      },
      10,
    );
    expect(payload.statusCode).toBe(429);
    expect(payload.phase).toBe('rate_limit');
    expect(payload.errorMessage).toHaveLength(160);
    expect(payload.errorMessage?.endsWith('…')).toBe(true);
  });

  it('extracts common HTTP codes safely and returns undefined for unclear messages', () => {
    expect(extractRetryStatusCode('gateway 502 bad')).toBe(502);
    expect(extractRetryStatusCode('quota exceeded: 429')).toBe(429);
    expect(extractRetryStatusCode('upstream returned 504')).toBe(504);
    expect(extractRetryStatusCode('plain failure')).toBeUndefined();
  });

  it('normalizes empty messages to undefined', () => {
    expect(sanitizeRetryErrorMessage('  \n\t ')).toBeUndefined();
    expect(sanitizeRetryErrorMessage(undefined)).toBeUndefined();
  });

  it('redacts API keys and bearer tokens before the message leaves the daemon', () => {
    expect(
      sanitizeRetryErrorMessage(
        'upstream rejected key sk-abcdefghijklmnopqrstuvwxyz123456 with Authorization: Bearer secret-token-value',
      ),
    ).toBe(
      'upstream rejected key sk-***REDACTED*** with Authorization: Bearer ***REDACTED***',
    );
  });

  it('sends active=true per retry and emits active=false once when clearing', () => {
    const notify = vi.fn();
    const notifier = new RetryStatusNotifier({
      sessionId: 'session-3',
      notify,
      now: () => 5_000,
    });

    notifier.onRetry({
      attempt: 1,
      maxRetries: 3,
      delayMs: 2_000,
      message: '503 busy',
    });
    notifier.onRetry({
      attempt: 2,
      maxRetries: 3,
      delayMs: 4_000,
      message: '503 still busy',
    });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0]?.[0]).toBe(RETRY_STATUS_NOTIFICATION_METHOD);
    expect(notify.mock.calls[0]?.[1]).toMatchObject({
      active: true,
      attempt: 1,
      retryAt: 7_000,
      statusCode: 503,
    });
    expect(notify.mock.calls[1]?.[1]).toMatchObject({
      active: true,
      attempt: 2,
      retryAt: 9_000,
    });

    notifier.clear();
    notifier.clear();
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify.mock.calls[2]?.[1]).toEqual({
      v: 1,
      sessionId: 'session-3',
      active: false,
    });
  });

  it('skips the active delay at most once and clears it with the retry', () => {
    const notify = vi.fn();
    const skipDelay = vi.fn();
    const notifier = new RetryStatusNotifier({
      sessionId: 'session-5',
      notify,
    });
    notifier.onRetry({
      attempt: 1,
      maxRetries: 3,
      delayMs: 2_000,
      skipDelay,
    });
    expect(notifier.skipRetryDelay()).toBe(true);
    expect(notifier.isActive).toBe(false);
    expect(notify).toHaveBeenLastCalledWith(RETRY_STATUS_NOTIFICATION_METHOD, {
      v: 1,
      sessionId: 'session-5',
      active: false,
    });
    expect(notifier.skipRetryDelay()).toBe(false);
    expect(skipDelay).toHaveBeenCalledOnce();

    const nextSkip = vi.fn();
    notifier.onRetry({
      attempt: 2,
      maxRetries: 3,
      delayMs: 4_000,
      skipDelay: nextSkip,
    });
    notifier.clear();
    expect(notifier.skipRetryDelay()).toBe(false);
    expect(nextSkip).not.toHaveBeenCalled();
  });

  it('clears an active retry when a retry event carries no retryInfo', () => {
    const notify = vi.fn();
    const notifier = new RetryStatusNotifier({
      sessionId: 'session-4',
      notify,
    });
    notifier.onRetry({ attempt: 1, maxRetries: 2, delayMs: 1_000 });
    notifier.onRetry(undefined);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]?.[1]).toMatchObject({ active: false });
  });
});
