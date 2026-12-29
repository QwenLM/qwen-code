/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxAnalysis } from '@qwen-code/sdk/daemon';

type InboxAnalyzer = {
  analyzeInbox(
    request: { modelServiceId: string; question?: string },
    signal?: AbortSignal,
  ): Promise<DaemonInboxAnalysis>;
};

export const INBOX_BUSY_RETRY_DELAYS_MS = [50, 100, 200, 400, 800] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isInboxAnalysisBusyError(error: unknown): boolean {
  if (!isRecord(error) || error['status'] !== 429) return false;
  const body = error['body'];
  if (isRecord(body) && 'error' in body) {
    return body['error'] === 'Inbox analysis in progress';
  }
  return (
    typeof error['message'] === 'string' &&
    error['message'].includes('Inbox analysis in progress')
  );
}

function cancelledError(): Error {
  return new Error('Inbox analysis cancelled');
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function analyzeInboxWithBusyRetry(
  client: InboxAnalyzer,
  request: { modelServiceId: string; question?: string },
  signal: AbortSignal,
  options: { canRetry?: () => boolean } = {},
): Promise<DaemonInboxAnalysis> {
  let attempt = 0;
  for (;;) {
    if (signal.aborted) throw cancelledError();
    try {
      return await client.analyzeInbox(request, signal);
    } catch (error) {
      if (
        signal.aborted ||
        !isInboxAnalysisBusyError(error) ||
        attempt >= INBOX_BUSY_RETRY_DELAYS_MS.length ||
        options.canRetry?.() === false
      ) {
        throw error;
      }
      const delay = INBOX_BUSY_RETRY_DELAYS_MS[attempt]!;
      attempt += 1;
      await waitForRetry(delay, signal);
      if (signal.aborted || options.canRetry?.() === false) throw error;
    }
  }
}
