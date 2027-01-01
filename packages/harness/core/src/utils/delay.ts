/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { isMainQuery, type QueryInput } from '../event-bus/state.js';
import type { SessionState } from '../thread-manager/session/sessionState.js';
import { getErrorStatus } from './httpErrors.js';

/**
 * Factory to create a standard abort error for delay helpers.
 */
export function createAbortError(): Error {
  const abortError = new Error('Aborted');
  abortError.name = 'AbortError';
  return abortError;
}

/**
 * Returns a promise that resolves after the provided duration unless aborted.
 *
 * @param ms Delay duration in milliseconds.
 * @param signal Optional abort signal to cancel the wait early.
 */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  // If no abort signal is provided, set simple delay
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Immediately reject if signal has already been aborted
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }

  // remove abort and timeout listeners to prevent memory-leaks
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeoutId);
      signal.removeEventListener('abort', onAbort);
      reject(createAbortError());
    };

    const timeoutId = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ModelRetry {
  delayMs: number;
  attempt: number;
  maxRetries: number;
  error: unknown;
}

export type RetryDelay = (
  retry: ModelRetry,
  signal: AbortSignal,
) => Promise<void>;

/**
 * 每个会话只保留一个跳过回调。只允许本会话的主对话注册，
 * 避免并发的子 Agent 或旁路提问覆盖主对话的回调。
 */
export function getRetrySession(input: QueryInput) {
  if (!isMainQuery(input) || input.params.querySource === 'side_question') {
    return;
  }
  const session = input.config.getSessionState?.();
  return session?.sessionId === input.sessionId ? session : undefined;
}

/** 原请求重试和流中断后的续接共用同一种通知，界面据此显示重试原因和倒计时。 */
export function createRetryMessage(
  sessionId: string,
  { delayMs, attempt, maxRetries, error }: ModelRetry,
  reason: string,
) {
  return {
    type: 'system',
    subtype: 'api_retry',
    level: 'info',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    content: `Retrying model request in ${delayMs}ms (${attempt}/${maxRetries}).`,
    sessionId,
    attempt,
    max_retries: maxRetries,
    retry_delay_ms: Math.round(delayMs),
    error_status: getErrorStatus(error) ?? null,
    error: reason,
  } as const;
}

export async function waitForRetry(
  delayMs: number,
  signal: AbortSignal,
  session?: SessionState,
): Promise<void> {
  signal.throwIfAborted();
  if (delayMs <= 0) return;
  let waitSignal = signal;
  let unregister: (() => void) | undefined;
  if (session) {
    // 单独控制倒计时，让“立即重试”只中断等待，后续请求仍可使用原来的取消信号。
    const skip = new AbortController();
    waitSignal = AbortSignal.any([signal, skip.signal]);
    unregister = session.registerRetrySkip(() => {
      if (waitSignal.aborted) return false;
      skip.abort();
      return true;
    });
  }
  try {
    // 分段等待，避免过长的 Retry-After 超出定时器上限。
    // 所有分段共用一个信号，用户点一次就能跳过全部剩余时间。
    for (let remaining = delayMs; remaining > 0; remaining -= 30_000) {
      await delay(Math.min(remaining, 30_000), waitSignal);
    }
  } catch (error) {
    // 只有主动跳过才按等待完成处理。若用户同时取消了请求，优先响应取消。
    if (signal.aborted || !waitSignal.aborted) throw error;
  } finally {
    unregister?.();
  }
}
