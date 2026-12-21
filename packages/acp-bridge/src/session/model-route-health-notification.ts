/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sanitizeModelFailureReason } from '@qwen-code/qwen-code-core/telemetry/constants.js';
import type { ModelRouteHealthEvent } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';

export const MODEL_ROUTE_HEALTH_NOTIFICATION_METHOD =
  'qwen/notify/daemon/model-route-health' as const;

export function parseModelRouteHealthNotification(
  raw: unknown,
): ModelRouteHealthEvent | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const params = raw as Record<string, unknown>;
  const kind = params['kind'];
  if (kind !== 'success' && kind !== 'error') return undefined;
  const routeKey = params['routeKey'];
  const authType = params['authType'];
  const modelId = params['modelId'];
  if (
    typeof routeKey !== 'string' ||
    routeKey.length === 0 ||
    routeKey.length > 512 ||
    typeof authType !== 'string' ||
    authType.length === 0 ||
    authType.length > 128 ||
    typeof modelId !== 'string' ||
    modelId.length === 0 ||
    modelId.length > 256
  ) {
    return undefined;
  }
  const timestamp = params['timestamp'];
  const durationMs = params['durationMs'];
  if (
    typeof timestamp !== 'number' ||
    !Number.isFinite(timestamp) ||
    timestamp <= 0 ||
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return undefined;
  }
  const readOptNonNeg = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  const endpointHost =
    typeof params['endpointHost'] === 'string' &&
    params['endpointHost'].length > 0 &&
    params['endpointHost'].length <= 256
      ? params['endpointHost']
      : undefined;
  const sessionId =
    typeof params['sessionId'] === 'string' &&
    params['sessionId'].length > 0 &&
    params['sessionId'].length <= 256
      ? params['sessionId']
      : undefined;
  const ttftMs = readOptNonNeg(params['ttftMs']);
  const generationMs = readOptNonNeg(params['generationMs']);
  const outputTokens = readOptNonNeg(params['outputTokens']);
  const rawPromptTokens = readOptNonNeg(params['promptTokens']);
  const promptTokens =
    rawPromptTokens !== undefined ? Math.floor(rawPromptTokens) : undefined;
  const rawCachedTokens = readOptNonNeg(params['cachedTokens']);
  const normalizedCachedTokens =
    rawCachedTokens !== undefined ? Math.floor(rawCachedTokens) : undefined;
  const cachedTokens =
    normalizedCachedTokens !== undefined && promptTokens !== undefined
      ? Math.min(normalizedCachedTokens, promptTokens)
      : normalizedCachedTokens;
  const rawStatus = params['statusCode'];
  const statusCode =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
      ? rawStatus
      : undefined;
  const failureReason =
    typeof params['failureReason'] === 'string' &&
    params['failureReason'].trim()
      ? sanitizeModelFailureReason(params['failureReason'])
      : undefined;
  const errorType =
    typeof params['errorType'] === 'string' &&
    params['errorType'].length > 0 &&
    params['errorType'].length <= 80
      ? params['errorType']
      : undefined;
  const isRetry = params['isRetry'] === true ? true : undefined;

  return {
    kind,
    routeKey,
    authType,
    modelId,
    ...(endpointHost ? { endpointHost } : {}),
    ...(sessionId ? { sessionId } : {}),
    timestamp,
    durationMs,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(generationMs !== undefined ? { generationMs } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
    ...(errorType ? { errorType } : {}),
    ...(isRetry ? { isRetry } : {}),
  };
}
