/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RetryStatusNotification } from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { RETRY_STATUS_NOTIFICATION_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { redactSensitiveText } from '../../ui/utils/textUtils.js';
import { notifyDaemon } from '../child-protocol.js';

export { RETRY_STATUS_NOTIFICATION_METHOD };

export interface RetryInfoLike {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  message?: string;
  errorMessage?: string;
  statusCode?: number;
  phase?: string;
  skipDelay?: () => void;
}

const MAX_ERROR_MESSAGE_LENGTH = 160;
const HTTP_STATUS_PATTERN = /\b(4\d{2}|5\d{2})\b/;

function toNonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : 0;
}

function normalizeStatusCode(value: unknown): number | undefined {
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  ) {
    return value;
  }
  return undefined;
}

export function extractRetryStatusCode(
  message: string | undefined,
): number | undefined {
  if (!message) return undefined;
  const match = HTTP_STATUS_PATTERN.exec(message);
  if (!match) return undefined;
  return normalizeStatusCode(Number(match[1]));
}

export function sanitizeRetryErrorMessage(
  message: unknown,
): string | undefined {
  if (typeof message !== 'string') return undefined;
  const collapsed = redactSensitiveText(message).replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= MAX_ERROR_MESSAGE_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1).trimEnd()}…`;
}

export function buildRetryStatusNotification(
  sessionId: string,
  retryInfo: RetryInfoLike,
  now: number = Date.now(),
): Extract<RetryStatusNotification, { active: true }> {
  const rawMessage =
    typeof retryInfo.message === 'string'
      ? retryInfo.message
      : typeof retryInfo.errorMessage === 'string'
        ? retryInfo.errorMessage
        : undefined;
  const statusCode =
    normalizeStatusCode(retryInfo.statusCode) ??
    extractRetryStatusCode(rawMessage);
  const phase =
    retryInfo.phase === 'http' || retryInfo.phase === 'rate_limit'
      ? retryInfo.phase
      : undefined;
  const errorMessage = sanitizeRetryErrorMessage(rawMessage);
  const delayMs = toNonNegativeInteger(retryInfo.delayMs);
  return {
    v: 1,
    sessionId,
    active: true,
    attempt: toNonNegativeInteger(retryInfo.attempt),
    maxRetries: toNonNegativeInteger(retryInfo.maxRetries),
    delayMs,
    retryAt: now + delayMs,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  };
}

export function createSessionRetryNotifier(
  sessionId: string,
  client: Pick<AgentSideConnection, 'extNotification'>,
): RetryStatusNotifier {
  return new RetryStatusNotifier({
    sessionId,
    notify: (method, payload) => {
      void notifyDaemon(client, method, payload).catch(() => undefined);
    },
  });
}

export class RetryStatusNotifier {
  private active = false;
  private activeSkipDelay: (() => void) | undefined;
  private readonly modelSendOverrides = new Map<symbol, string | undefined>();

  constructor(
    private readonly options: {
      sessionId: string;
      notify: (
        method: typeof RETRY_STATUS_NOTIFICATION_METHOD,
        payload: RetryStatusNotification,
      ) => void;
      now?: () => number;
    },
  ) {}

  get isActive(): boolean {
    return this.active;
  }

  beginModelSend(modelOverride: string | undefined): () => void {
    const token = Symbol('session-model-send');
    this.modelSendOverrides.set(token, modelOverride);
    return () => {
      this.modelSendOverrides.delete(token);
    };
  }

  hasLockedModelOverride(): boolean {
    for (const override of this.modelSendOverrides.values()) {
      if (override) return true;
    }
    return false;
  }

  skipIfModelUnlocked(): boolean {
    return this.hasLockedModelOverride() ? false : this.skipRetryDelay();
  }

  skipIfModelChanged(changed: boolean): boolean {
    return changed ? this.skipIfModelUnlocked() : false;
  }

  observeLlmEvent(event: { type: string; retryInfo?: RetryInfoLike }): void {
    if (event.type === 'retry') {
      this.onRetry(event.retryInfo);
    } else if (
      event.type === 'content' ||
      event.type === 'thought' ||
      event.type === 'tool_call_request' ||
      event.type === 'model_fallback'
    ) {
      this.clear();
    }
  }

  onRetry(retryInfo: RetryInfoLike | undefined): void {
    if (!retryInfo) {
      this.clear();
      return;
    }
    this.activeSkipDelay = retryInfo.skipDelay;
    const payload = buildRetryStatusNotification(
      this.options.sessionId,
      retryInfo,
      this.options.now?.() ?? Date.now(),
    );
    this.active = true;
    this.options.notify(RETRY_STATUS_NOTIFICATION_METHOD, payload);
  }

  skipRetryDelay(): boolean {
    const skipDelay = this.activeSkipDelay;
    this.activeSkipDelay = undefined;
    if (!skipDelay) return false;
    this.clear();
    skipDelay();
    return true;
  }

  clear(): void {
    this.activeSkipDelay = undefined;
    if (!this.active) return;
    this.active = false;
    this.options.notify(RETRY_STATUS_NOTIFICATION_METHOD, {
      v: 1,
      sessionId: this.options.sessionId,
      active: false,
    });
  }
}
