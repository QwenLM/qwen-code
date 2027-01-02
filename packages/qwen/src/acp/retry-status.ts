/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RETRY_STATUS_NOTIFICATION_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import {
  CoreEvent,
  coreEvents,
  type RetryAttemptPayload,
} from '@qwen-code/core';
import type { DaemonNotificationSender } from './child-protocol.js';
import { normalizeSessionId } from './session-id.js';

export interface RetryStatusThreadEvent {
  kind: string;
  commandUuid?: string;
  state?: string;
  message?: unknown;
}

export interface RetryStatusHost {
  isDaemonChild(): boolean;
  isLive(sessionId: string): boolean;
  isTurnCommand?(sessionId: string, commandUuid?: string): boolean;
  extNotification?: DaemonNotificationSender;
  now?: () => number;
}

interface RetrySignalInput {
  readonly attempt: unknown;
  readonly maxRetries: unknown;
  readonly delayMs: unknown;
  readonly statusCode?: unknown;
  readonly error?: unknown;
  readonly phase?: unknown;
}

const MAX_ERROR_MESSAGE_LENGTH = 160;
const HTTP_STATUS_PATTERN = /\b(4\d{2}|5\d{2})\b/;
const RATE_LIMIT_PATTERN = /rate[\s_-]?limit|too many requests|quota/i;

/**
 * Emits `qwen/notify/session/retry-status` notifications to the daemon bridge
 * whenever a live session enters or leaves API retry backoff, fed by both
 * `CoreEvent.RetryAttempt` and `system/api_retry` thread messages.
 */
export class RetryStatusTracker {
  private readonly activeSessions = new Map<string, string>();
  private readonly onRetryAttempt: (payload: RetryAttemptPayload) => void;
  private disposed = false;

  constructor(private readonly host: RetryStatusHost) {
    this.onRetryAttempt = (payload) => {
      if (this.disposed) return;
      if (typeof payload.sessionId !== 'string' || !payload.sessionId) return;
      if (!this.host.isLive(payload.sessionId)) return;
      this.emitActive(payload.sessionId, {
        attempt: payload.attempt,
        maxRetries: payload.maxAttempts,
        delayMs: payload.delayMs,
        error: payload.error,
      });
    };
    coreEvents.on(CoreEvent.RetryAttempt, this.onRetryAttempt);
  }

  onThreadEvent(sessionId: string, event: RetryStatusThreadEvent): void {
    if (this.disposed) return;

    if (event.kind === 'commandLifecycle') {
      if (
        (event.state === 'started' ||
          event.state === 'completed' ||
          event.state === 'cancelled' ||
          event.state === 'discarded') &&
        (this.host.isTurnCommand?.(sessionId, event.commandUuid) ?? true)
      ) {
        this.clear(sessionId);
      }
      return;
    }

    if (event.kind === 'turnFailed') {
      this.clear(sessionId);
      return;
    }

    if (event.kind !== 'threadMessage') return;

    const message = event.message as
      | {
          type?: string;
          subtype?: string;
          attempt?: unknown;
          max_retries?: unknown;
          retry_delay_ms?: unknown;
          error_status?: unknown;
          error?: unknown;
          isApiErrorMessage?: boolean;
        }
      | undefined;
    if (!message) return;

    if (message.type === 'system' && message.subtype === 'api_retry') {
      if (!this.host.isLive(sessionId)) return;
      this.emitActive(sessionId, {
        attempt: message.attempt,
        maxRetries: message.max_retries,
        delayMs: message.retry_delay_ms,
        statusCode: message.error_status,
        error: message.error,
      });
      return;
    }

    if (
      message.type === 'stream_event' ||
      message.type === 'result' ||
      (message.type === 'assistant' && message.isApiErrorMessage !== true)
    ) {
      this.clear(sessionId);
    }
  }

  clear(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    const rawSessionId = this.activeSessions.get(key);
    if (rawSessionId === undefined) return;
    this.activeSessions.delete(key);
    if (
      !this.host.isDaemonChild() ||
      typeof this.host.extNotification !== 'function'
    ) {
      return;
    }
    void this.host
      .extNotification(RETRY_STATUS_NOTIFICATION_METHOD, {
        v: 1,
        sessionId: rawSessionId,
        active: false,
      })
      .catch(() => {});
  }

  clearSession(sessionId: string): void {
    this.clear(sessionId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    coreEvents.off(CoreEvent.RetryAttempt, this.onRetryAttempt);
    this.activeSessions.clear();
  }

  private emitActive(sessionId: string, signal: RetrySignalInput): void {
    if (
      !this.host.isDaemonChild() ||
      typeof this.host.extNotification !== 'function'
    ) {
      return;
    }
    const now = (this.host.now ?? Date.now)();
    const delayMs = toNonNegativeInteger(signal.delayMs);
    const retryAt = Math.max(1, now + delayMs);
    const rawError =
      typeof signal.error === 'string' ? signal.error : undefined;
    const errorMessage = sanitizeRetryErrorMessage(rawError);
    const statusCode =
      normalizeStatusCode(signal.statusCode) ??
      extractRetryStatusCode(errorMessage);
    const phase = resolveRetryPhase(signal.phase, statusCode, errorMessage);

    this.activeSessions.set(normalizeSessionId(sessionId), sessionId);

    void this.host
      .extNotification(RETRY_STATUS_NOTIFICATION_METHOD, {
        v: 1,
        sessionId,
        active: true,
        attempt: toNonNegativeInteger(signal.attempt),
        maxRetries: toNonNegativeInteger(signal.maxRetries),
        delayMs,
        retryAt,
        ...(statusCode !== undefined ? { statusCode } : {}),
        ...(phase !== undefined ? { phase } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      })
      .catch(() => {});
  }
}

function toNonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : 0;
}

function normalizeStatusCode(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : undefined;
}

function extractRetryStatusCode(
  message: string | undefined,
): number | undefined {
  if (!message) return undefined;
  const match = HTTP_STATUS_PATTERN.exec(message);
  return match ? normalizeStatusCode(Number(match[1])) : undefined;
}

function resolveRetryPhase(
  explicitPhase: unknown,
  statusCode: number | undefined,
  errorText: string | undefined,
): 'http' | 'rate_limit' | undefined {
  if (explicitPhase === 'http' || explicitPhase === 'rate_limit') {
    return explicitPhase;
  }
  if (
    statusCode === 429 ||
    errorText === 'rate_limit' ||
    (errorText !== undefined && RATE_LIMIT_PATTERN.test(errorText))
  ) {
    return 'rate_limit';
  }
  if (statusCode !== undefined || errorText === 'server_error') {
    return 'http';
  }
  return undefined;
}

function sanitizeRetryErrorMessage(
  message: string | undefined,
): string | undefined {
  if (!message) return undefined;
  const redacted = message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/([?&](?:api_?key|token|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@');
  const collapsed = redacted.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length <= MAX_ERROR_MESSAGE_LENGTH
    ? collapsed
    : `${collapsed.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1).trimEnd()}…`;
}
