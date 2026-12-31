/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EventBus } from '../eventBus.js';
import type { SessionRetryStatus } from '../bridgeTypes.js';

export { RETRY_STATUS_NOTIFICATION_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
export const RETRY_STATUS_EVENT_TYPE = 'retry_status';

export type ParsedRetryStatusNotification =
  | { active: false }
  | { active: true; status: SessionRetryStatus };

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseStatusCode(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : undefined;
}

function sanitizeErrorMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length <= 160
    ? collapsed
    : `${collapsed.slice(0, 159).trimEnd()}…`;
}

export function parseRetryStatusNotification(
  params: Record<string, unknown>,
): ParsedRetryStatusNotification | undefined {
  const sessionId = params['sessionId'];
  if (
    params['v'] !== 1 ||
    typeof sessionId !== 'string' ||
    sessionId.length === 0
  ) {
    return undefined;
  }
  const active = params['active'];
  if (active === false) return { active: false };
  if (active !== true) return undefined;

  const attempt = params['attempt'];
  const maxRetries = params['maxRetries'];
  const delayMs = params['delayMs'];
  const retryAt = params['retryAt'];
  if (
    !isNonNegativeInteger(attempt) ||
    !isNonNegativeInteger(maxRetries) ||
    !isNonNegativeInteger(delayMs) ||
    typeof retryAt !== 'number' ||
    !Number.isFinite(retryAt) ||
    retryAt <= 0
  ) {
    return undefined;
  }
  const statusCode = parseStatusCode(params['statusCode']);
  const phase =
    params['phase'] === 'http' || params['phase'] === 'rate_limit'
      ? params['phase']
      : undefined;
  const errorMessage = sanitizeErrorMessage(params['errorMessage']);
  return {
    active: true,
    status: {
      attempt,
      maxRetries,
      delayMs,
      retryAt,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(phase !== undefined ? { phase } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    },
  };
}

export interface RetryStatusEntry {
  sessionId: string;
  retryStatus?: SessionRetryStatus;
  events: Pick<EventBus, 'publish'>;
}

type PublishRetryStatusData = (data: Record<string, unknown>) => void;

function defaultPublishRetryStatusData(
  entry: RetryStatusEntry,
): PublishRetryStatusData {
  return (data) => {
    entry.events.publish({ type: RETRY_STATUS_EVENT_TYPE, data });
  };
}

export function updateSessionRetryStatus(
  entry: RetryStatusEntry,
  parsed: ParsedRetryStatusNotification,
  publish: PublishRetryStatusData = defaultPublishRetryStatusData(entry),
): void {
  if (!parsed.active) {
    clearSessionRetryStatus(entry, publish);
    return;
  }
  entry.retryStatus = parsed.status;
  publish({
    sessionId: entry.sessionId,
    active: true,
    ...parsed.status,
  });
}

export function clearSessionRetryStatus(
  entry: RetryStatusEntry,
  publish: PublishRetryStatusData = defaultPublishRetryStatusData(entry),
): void {
  if (entry.retryStatus === undefined) return;
  delete entry.retryStatus;
  publish({ sessionId: entry.sessionId, active: false });
}
