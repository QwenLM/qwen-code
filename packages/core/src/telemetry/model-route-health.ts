/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getModelPreferenceKey } from '../models/model-preferences.js';
import {
  sanitizeModelFailureReason,
  type ModelFailureReason,
} from './constants.js';

export type ModelRouteHealthSource = 'provider' | 'local';

export type ModelRouteHealthStatus =
  | 'healthy'
  | 'degraded'
  | 'unhealthy'
  | 'unknown';

export interface ModelRouteHealthError {
  at: number;
  statusCode?: number;
  failureReason?: ModelFailureReason;
  errorType?: string;
  message?: string;
}

export interface ModelRouteHealthMetrics {
  source: ModelRouteHealthSource;
  status: ModelRouteHealthStatus;
  outputTokensPerSec?: number;
  generationTokensPerSec?: number;
  ttftP50Ms?: number;
  ttftP95Ms?: number;
  errorRate?: number;
  retryRate?: number;
  cacheReadRate?: number;
  requests?: number;
  errors?: number;
  retries?: number;
  consecutiveErrors?: number;
  sampleCount?: number;
  lastError?: ModelRouteHealthError;
  updatedAt: number;
  note?: string;
}

export interface ModelRouteHealthBaseline {
  windowMs: number;
  updatedAt: number;
  outputTokensPerSec?: number;
  generationTokensPerSec?: number;
  ttftP50Ms?: number;
  ttftP95Ms?: number;
  errorRate?: number;
  retryRate?: number;
  cacheReadRate?: number;
  requests: number;
  sampleCount: number;
}

export interface ModelRouteHealthEvent {
  kind: 'success' | 'error';
  routeKey: string;
  authType: string;
  modelId: string;
  endpointHost?: string;
  sessionId?: string;
  timestamp: number;
  durationMs: number;
  ttftMs?: number;
  generationMs?: number;
  outputTokens?: number;
  promptTokens?: number;
  cachedTokens?: number;
  statusCode?: number;
  failureReason?: ModelFailureReason;
  errorType?: string;
  isRetry?: boolean;
}

export interface ProviderModelHealthReport {
  routeKey?: string;
  authType?: string;
  modelId?: string;
  baseUrl?: string;
  endpointHost?: string;
  status?: ModelRouteHealthStatus;
  outputTokensPerSec?: number;
  generationTokensPerSec?: number;
  ttftP50Ms?: number;
  ttftP95Ms?: number;
  errorRate?: number;
  retryRate?: number;
  cacheReadRate?: number;
  requests?: number;
  errors?: number;
  retries?: number;
  consecutiveErrors?: number;
  sampleCount?: number;
  lastError?: ModelRouteHealthError;
  updatedAt?: number;
  ttlMs?: number;
  note?: string;
}

export type ModelRouteHealthListener = (event: ModelRouteHealthEvent) => void;

const listeners = new Set<ModelRouteHealthListener>();

const VALID_STATUSES = new Set<ModelRouteHealthStatus>([
  'healthy',
  'degraded',
  'unhealthy',
  'unknown',
]);

const MAX_NOTE_LENGTH = 160;
const MAX_ERROR_MESSAGE_LENGTH = 160;
const MAX_ERROR_TYPE_LENGTH = 80;
const MAX_PROVIDER_TOKENS_PER_SEC = 1_000_000;
const MAX_PROVIDER_LATENCY_MS = 86_400_000;
const MAX_PROVIDER_COUNT = 1_000_000_000;
const MAX_ROUTE_KEY_LENGTH = 512;

export function subscribeModelRouteHealth(
  listener: ModelRouteHealthListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function hasModelRouteHealthListeners(): boolean {
  return listeners.size > 0;
}

export function emitModelRouteHealthEvent(event: ModelRouteHealthEvent): void {
  if (listeners.size === 0) return;
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // Telemetry listeners must never interfere with model execution.
    }
  }
}

export function extractSanitizedEndpointHost(
  baseUrl: string | undefined,
): string | undefined {
  if (typeof baseUrl !== 'string') return undefined;
  const trimmed = baseUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.host || undefined;
  } catch {
    return undefined;
  }
}

export function resolveModelRouteKey(
  authType: string,
  modelId: string,
  baseUrl: string | undefined,
): string {
  return getModelPreferenceKey(authType, modelId, baseUrl);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function readFiniteNonNegativeNumber(
  value: unknown,
  max = Number.POSITIVE_INFINITY,
): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= max
    ? value
    : undefined;
}

function readFinitePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_PROVIDER_COUNT
    ? value
    : undefined;
}

function readTrimmedString(
  value: unknown,
  maxLength?: number,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return maxLength !== undefined && trimmed.length > maxLength
    ? trimmed.slice(0, maxLength)
    : trimmed;
}

export function isModelRouteHealthStatus(
  value: unknown,
): value is ModelRouteHealthStatus {
  return (
    typeof value === 'string' &&
    VALID_STATUSES.has(value as ModelRouteHealthStatus)
  );
}

function normalizeProviderStatus(
  value: unknown,
): ModelRouteHealthStatus | undefined {
  if (typeof value !== 'string') return undefined;
  const lower = value.trim().toLowerCase();
  if (isModelRouteHealthStatus(lower)) return lower;
  if (lower === 'ok' || lower === 'up' || lower === 'available') {
    return 'healthy';
  }
  if (lower === 'slow' || lower === 'warn' || lower === 'warning') {
    return 'degraded';
  }
  if (
    lower === 'down' ||
    lower === 'error' ||
    lower === 'unavailable' ||
    lower === 'outage' ||
    lower === 'circuit_open'
  ) {
    return 'unhealthy';
  }
  return undefined;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function parseLastError(
  value: unknown,
  fallbackAt: number,
): ModelRouteHealthError | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const at = parseTimestamp(record['at'] ?? record['timestamp']) ?? fallbackAt;
  const rawStatus = record['statusCode'] ?? record['status_code'];
  const statusCode =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
      ? rawStatus
      : undefined;
  const rawReason = record['failureReason'] ?? record['failure_reason'];
  const failureReason =
    typeof rawReason === 'string' && rawReason.trim()
      ? sanitizeModelFailureReason(rawReason)
      : undefined;
  const errorType = readTrimmedString(
    record['errorType'] ?? record['error_type'],
    MAX_ERROR_TYPE_LENGTH,
  );
  const message = readTrimmedString(
    record['message'],
    MAX_ERROR_MESSAGE_LENGTH,
  );
  if (
    statusCode === undefined &&
    failureReason === undefined &&
    errorType === undefined &&
    message === undefined
  ) {
    return undefined;
  }
  return {
    at,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
    ...(errorType !== undefined ? { errorType } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function readRateMetric(
  source: Record<string, unknown>,
  ratioKeys: readonly string[],
  percentKeys: readonly string[],
): number | undefined {
  for (const key of ratioKeys) {
    if (source[key] !== undefined) {
      return readFiniteNonNegativeNumber(source[key], 1);
    }
  }
  for (const key of percentKeys) {
    if (source[key] !== undefined) {
      const percent = readFiniteNonNegativeNumber(source[key], 100);
      return percent !== undefined ? percent / 100 : undefined;
    }
  }
  return undefined;
}

export function parseProviderModelHealthEntry(
  raw: unknown,
  defaults?: {
    authType?: string;
    baseUrl?: string;
    modelId?: string;
    routeKey?: string;
    now?: number;
  },
): ProviderModelHealthReport | undefined {
  const outer = asRecord(raw);
  if (!outer) return undefined;

  // Support both flat route reports and `/v1/models`-style items with a nested
  // `health` or `metrics` object.
  const nestedHealth = asRecord(outer['health']) ?? asRecord(outer['metrics']);
  const source = nestedHealth ? { ...outer, ...nestedHealth } : outer;

  const now = defaults?.now ?? Date.now();
  const defaultRouteKey = defaults?.routeKey?.trim();
  const routeKey =
    readTrimmedString(
      source['routeKey'] ?? source['route_key'] ?? source['preferenceKey'],
      MAX_ROUTE_KEY_LENGTH,
    ) ??
    (defaultRouteKey && defaultRouteKey.length <= MAX_ROUTE_KEY_LENGTH
      ? defaultRouteKey
      : undefined);
  const authType =
    readTrimmedString(source['authType'] ?? source['auth_type'], 128) ??
    defaults?.authType;
  const modelId =
    readTrimmedString(
      source['modelId'] ?? source['model_id'] ?? outer['id'],
      256,
    ) ??
    (defaults?.modelId ? readTrimmedString(defaults.modelId, 256) : undefined);
  const baseUrl =
    readTrimmedString(source['baseUrl'] ?? source['base_url'], 1024) ??
    defaults?.baseUrl;

  if (!routeKey && !modelId) {
    return undefined;
  }

  const status = normalizeProviderStatus(source['status'] ?? source['state']);
  const rawOutputTokensPerSec = readFiniteNonNegativeNumber(
    source['outputTokensPerSec'] ??
      source['output_tokens_per_sec'] ??
      source['tokensPerSecond'] ??
      source['tokens_per_second'] ??
      source['tps'],
    MAX_PROVIDER_TOKENS_PER_SEC,
  );
  const outputTokensPerSec =
    rawOutputTokensPerSec !== undefined && rawOutputTokensPerSec > 0
      ? rawOutputTokensPerSec
      : undefined;
  const rawGenerationTokensPerSec = readFiniteNonNegativeNumber(
    source['generationTokensPerSec'] ?? source['generation_tokens_per_sec'],
    MAX_PROVIDER_TOKENS_PER_SEC,
  );
  const generationTokensPerSec =
    rawGenerationTokensPerSec !== undefined && rawGenerationTokensPerSec > 0
      ? rawGenerationTokensPerSec
      : undefined;
  const ttftP50Ms = readFiniteNonNegativeNumber(
    source['ttftP50Ms'] ??
      source['ttft_p50_ms'] ??
      source['ttftMs'] ??
      source['ttft_ms'],
    MAX_PROVIDER_LATENCY_MS,
  );
  const ttftP95Ms = readFiniteNonNegativeNumber(
    source['ttftP95Ms'] ?? source['ttft_p95_ms'],
    MAX_PROVIDER_LATENCY_MS,
  );
  const errorRate = readRateMetric(
    source,
    ['errorRate', 'error_rate'],
    ['errorRatePercent', 'error_rate_percent'],
  );
  const retryRate = readRateMetric(
    source,
    ['retryRate', 'retry_rate'],
    ['retryRatePercent', 'retry_rate_percent'],
  );
  const cacheReadRate = readRateMetric(
    source,
    ['cacheReadRate', 'cache_read_rate'],
    ['cacheReadRatePercent', 'cache_read_rate_percent'],
  );
  const requests = readFinitePositiveInt(source['requests']);
  const errors = readFinitePositiveInt(source['errors']);
  const retries = readFinitePositiveInt(source['retries']);
  const consecutiveErrors = readFinitePositiveInt(
    source['consecutiveErrors'] ?? source['consecutive_errors'],
  );
  const sampleCount = readFinitePositiveInt(
    source['sampleCount'] ?? source['sample_count'],
  );
  const updatedAt =
    parseTimestamp(source['updatedAt'] ?? source['updated_at']) ?? now;
  const ttlMs = readFiniteNonNegativeNumber(
    source['ttlMs'] ?? source['ttl_ms'],
  );
  const note = readTrimmedString(
    source['note'] ?? source['reason'],
    MAX_NOTE_LENGTH,
  );
  const lastError = parseLastError(
    source['lastError'] ?? source['last_error'],
    updatedAt,
  );

  // Require at least one health/performance signal so arbitrary `/v1/models`
  // listings without health fields are not misclassified as provider health.
  const hasSignal =
    status !== undefined ||
    outputTokensPerSec !== undefined ||
    generationTokensPerSec !== undefined ||
    ttftP50Ms !== undefined ||
    ttftP95Ms !== undefined ||
    errorRate !== undefined ||
    retryRate !== undefined ||
    cacheReadRate !== undefined ||
    requests !== undefined ||
    errors !== undefined ||
    consecutiveErrors !== undefined ||
    lastError !== undefined;
  if (!hasSignal) {
    return undefined;
  }

  const endpointHost =
    readTrimmedString(source['endpointHost'] ?? source['endpoint_host'], 256) ??
    extractSanitizedEndpointHost(baseUrl);

  return {
    ...(routeKey ? { routeKey } : {}),
    ...(authType ? { authType } : {}),
    ...(modelId ? { modelId } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(endpointHost ? { endpointHost } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
    ...(generationTokensPerSec !== undefined ? { generationTokensPerSec } : {}),
    ...(ttftP50Ms !== undefined ? { ttftP50Ms } : {}),
    ...(ttftP95Ms !== undefined ? { ttftP95Ms } : {}),
    ...(errorRate !== undefined ? { errorRate } : {}),
    ...(retryRate !== undefined ? { retryRate } : {}),
    ...(cacheReadRate !== undefined ? { cacheReadRate } : {}),
    ...(requests !== undefined ? { requests } : {}),
    ...(errors !== undefined ? { errors } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(consecutiveErrors !== undefined ? { consecutiveErrors } : {}),
    ...(sampleCount !== undefined ? { sampleCount } : {}),
    ...(lastError ? { lastError } : {}),
    updatedAt,
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    ...(note ? { note } : {}),
  };
}

/**
 * Parse a provider health payload in any of the common shapes:
 * - `{ routes: [...] }` or `{ models: [...] }` or `{ data: [...] }`
 * - `{ models: { "<modelId>": { ... } } }` or `{ routes: { "<routeKey>": { ... } } }`
 * - Array of route health items
 * - Single route health object
 */
export function parseProviderModelHealthPayload(
  payload: unknown,
  defaults?: {
    authType?: string;
    baseUrl?: string;
    modelId?: string;
    now?: number;
    maxItems?: number;
  },
): ProviderModelHealthReport[] {
  const maxItems = defaults?.maxItems ?? 128;
  const results: ProviderModelHealthReport[] = [];

  const pushEntry = (
    item: unknown,
    entryDefaults?: { modelId?: string; routeKey?: string },
  ) => {
    if (results.length >= maxItems) return;
    const parsed = parseProviderModelHealthEntry(item, {
      ...defaults,
      ...(entryDefaults?.modelId ? { modelId: entryDefaults.modelId } : {}),
      ...(entryDefaults?.routeKey ? { routeKey: entryDefaults.routeKey } : {}),
    });
    if (!parsed) return;
    results.push(parsed);
  };

  if (Array.isArray(payload)) {
    for (const item of payload) {
      pushEntry(item);
      if (results.length >= maxItems) break;
    }
    return results;
  }

  const root = asRecord(payload);
  if (!root) return results;

  const listField = root['routes'] ?? root['models'] ?? root['data'];
  if (Array.isArray(listField)) {
    for (const item of listField) {
      pushEntry(item);
      if (results.length >= maxItems) break;
    }
    return results;
  }

  const mapField = asRecord(listField);
  if (mapField) {
    const isRouteMap = listField === root['routes'];
    for (const [key, entry] of Object.entries(mapField)) {
      pushEntry(entry, isRouteMap ? { routeKey: key } : { modelId: key });
      if (results.length >= maxItems) break;
    }
    return results;
  }

  pushEntry(root);
  return results;
}
