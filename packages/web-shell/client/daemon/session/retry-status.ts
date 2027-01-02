/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionRetryStatus } from '@qwen-code/sdk/daemon';

export type DaemonConnectionRetryStatus = DaemonSessionRetryStatus | null;

export type ParsedRetryStatusEvent =
  | { active: false }
  | { active: true; status: DaemonSessionRetryStatus };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

export function parseDaemonRetryStatusEvent(
  data: unknown,
): ParsedRetryStatusEvent | undefined {
  if (!isRecord(data)) return undefined;
  const active = data['active'];
  if (active === false) return { active: false };
  if (active !== true) return undefined;

  const attempt = data['attempt'];
  const maxRetries = data['maxRetries'];
  const delayMs = data['delayMs'];
  const retryAt = data['retryAt'];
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
  const statusCode = parseStatusCode(data['statusCode']);
  const phase =
    data['phase'] === 'http' || data['phase'] === 'rate_limit'
      ? data['phase']
      : undefined;
  const errorMessage = sanitizeErrorMessage(data['errorMessage']);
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

export function resolveSessionRetryStatus(
  connectionStatus: DaemonConnectionRetryStatus | undefined,
  snapshotStatus?: DaemonSessionRetryStatus,
): DaemonSessionRetryStatus | undefined {
  if (connectionStatus === null) return undefined;
  return connectionStatus ?? snapshotStatus;
}
