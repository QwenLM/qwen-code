/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  MODEL_FAILURE_REASON_OVERLOADED,
  MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
  MODEL_FAILURE_REASON_RATE_LIMITED,
  type ModelFailureReason,
} from '../telemetry/constants.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage, getErrorStatus } from '../utils/errors.js';
import { isQuotaExhaustedError } from '../utils/quotaErrorDetection.js';
import { subscriptionQuotaFromError } from '../utils/subscription-quota.js';

const debugLogger = createDebugLogger('QUOTA_WINDOW_TRACKER');
const USAGE_DIR_NAME = 'usage';
const STATE_FILENAME = 'quota-windows.json';
const SCHEMA_VERSION = 1;
const MAX_STORED_WINDOWS = 64;
const UNBOUNDED_OBSERVATION_TTL_MS = 24 * 60 * 60 * 1000;
const EXPIRED_RETENTION_GRACE_MS = 24 * 60 * 60 * 1000;
// Longest realistic provider quota window (monthly) with a day of slack;
// rejects bogus far-future resets that would keep a window active for a year.
const MAX_FUTURE_RESET_MS = 31 * 24 * 60 * 60 * 1000;

export type UsageQuotaWindowStatus =
  | 'normal'
  | 'warning'
  | 'critical'
  | 'exhausted'
  | 'throttled';

export type UsageQuotaWindowSource =
  | 'subscription_quota'
  | 'quota_error_message'
  | 'ratelimit_headers'
  | 'retry_after';

export interface UsageQuotaWindow {
  id: string;
  provider: string;
  model?: string;
  tier?: string;
  window: string;
  label?: string;
  utilization?: number;
  remaining?: number;
  limit?: number;
  unit?: 'requests' | 'tokens';
  status: UsageQuotaWindowStatus;
  resetAt?: string;
  observedAt: string;
  source: UsageQuotaWindowSource;
}

interface QuotaWindowsFile {
  schemaVersion: 1;
  updatedAt: string;
  windows: UsageQuotaWindow[];
}

export type HeadersLike =
  | Headers
  | Record<string, string | string[] | number | undefined>;

export interface QuotaHeaderContext {
  provider: string;
  model?: string;
  observedAt?: Date;
}

export interface QuotaErrorContext {
  provider: string;
  model?: string;
  failureReason?: ModelFailureReason;
  observedAt?: Date;
}

const VALID_STATUSES = new Set<UsageQuotaWindowStatus>([
  'normal',
  'warning',
  'critical',
  'exhausted',
  'throttled',
]);

const VALID_SOURCES = new Set<UsageQuotaWindowSource>([
  'subscription_quota',
  'quota_error_message',
  'ratelimit_headers',
  'retry_after',
]);

const STATUS_SEVERITY: Record<UsageQuotaWindowStatus, number> = {
  exhausted: 5,
  critical: 4,
  throttled: 3,
  warning: 2,
  normal: 1,
};

const writeChainsByPath = new Map<string, Promise<void>>();

export function getQuotaWindowsFilePath(): string {
  return path.join(Storage.getRuntimeBaseDir(), USAGE_DIR_NAME, STATE_FILENAME);
}

export function classifyQuotaUtilizationStatus(
  utilization: number,
): UsageQuotaWindowStatus {
  if (utilization >= 1) return 'exhausted';
  if (utilization >= 0.9) return 'critical';
  if (utilization >= 0.7) return 'warning';
  return 'normal';
}

function buildWindowId(
  provider: string,
  model: string | undefined,
  window: string,
): string {
  return `${provider}|${model ?? ''}|${window}`;
}

function normalizeHeaders(headers: HeadersLike): Map<string, string> {
  const normalized = new Map<string, string>();
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, key) => {
      if (typeof value === 'string') {
        normalized.set(key.toLowerCase(), value.trim());
      }
    });
    return normalized;
  }
  for (const [key, rawValue] of Object.entries(headers)) {
    if (typeof rawValue === 'string') {
      normalized.set(key.toLowerCase(), rawValue.trim());
    } else if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
      normalized.set(key.toLowerCase(), String(rawValue));
    } else if (Array.isArray(rawValue) && typeof rawValue[0] === 'string') {
      normalized.set(key.toLowerCase(), rawValue[0].trim());
    }
  }
  return normalized;
}

function parseFiniteNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function parseRelativeDurationMs(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  const tokenPattern = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  let totalMs = 0;
  let matchedLength = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(trimmed)) !== null) {
    if (match.index !== matchedLength) return undefined;
    matchedLength = match.index + match[0].length;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value < 0) return undefined;
    switch (match[2]) {
      case 'ms':
        totalMs += value;
        break;
      case 's':
        totalMs += value * 1000;
        break;
      case 'm':
        totalMs += value * 60_000;
        break;
      case 'h':
        totalMs += value * 3_600_000;
        break;
      case 'd':
        totalMs += value * 86_400_000;
        break;
      default:
        return undefined;
    }
  }
  return matchedLength === trimmed.length && totalMs > 0
    ? Math.round(totalMs)
    : undefined;
}

function parseResetTimestamp(
  raw: string | undefined,
  observedAtMs: number,
): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
    // Distinguish Unix epoch timestamps (seconds or ms) from small relative
    // second offsets. Values >= 1e12 are Unix ms; values >= 1e9 are Unix s.
    const targetMs =
      numeric >= 1e12
        ? numeric
        : numeric >= 1e9
          ? numeric * 1000
          : observedAtMs + numeric * 1000;
    if (
      !Number.isFinite(targetMs) ||
      targetMs - observedAtMs > MAX_FUTURE_RESET_MS
    ) {
      return undefined;
    }
    return new Date(Math.round(targetMs)).toISOString();
  }

  const relativeMs = parseRelativeDurationMs(trimmed);
  if (relativeMs !== undefined && relativeMs <= MAX_FUTURE_RESET_MS) {
    return new Date(observedAtMs + relativeMs).toISOString();
  }

  const parsedMs = Date.parse(trimmed);
  if (
    Number.isFinite(parsedMs) &&
    parsedMs - observedAtMs <= MAX_FUTURE_RESET_MS
  ) {
    return new Date(parsedMs).toISOString();
  }
  return undefined;
}

function parseRetryAfterHeaderMs(
  headers: Map<string, string>,
  observedAtMs: number,
): number | undefined {
  const msRaw = headers.get('retry-after-ms');
  if (msRaw) {
    const ms = Number(msRaw);
    if (Number.isFinite(ms) && ms > 0 && ms <= MAX_FUTURE_RESET_MS) {
      return Math.round(ms);
    }
  }
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) {
      const ms = Math.round(seconds * 1000);
      return ms <= MAX_FUTURE_RESET_MS ? ms : undefined;
    }
    return undefined;
  }
  const targetMs = Date.parse(raw);
  if (Number.isFinite(targetMs) && targetMs > observedAtMs) {
    const delta = targetMs - observedAtMs;
    return delta <= MAX_FUTURE_RESET_MS ? delta : undefined;
  }
  return undefined;
}

function clampUtilization(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function extractUnifiedHeaderWindow(
  headers: Map<string, string>,
  suffix: '5h' | '7d',
  label: string,
  provider: string,
  model: string | undefined,
  observedAtMs: number,
  observedAtIso: string,
): UsageQuotaWindow | undefined {
  const prefix = `anthropic-ratelimit-unified-${suffix}`;
  const rawUtil = parseFiniteNumber(headers.get(`${prefix}-utilization`));
  const resetAt = parseResetTimestamp(
    headers.get(`${prefix}-reset`),
    observedAtMs,
  );
  const rawStatus = headers.get(`${prefix}-status`)?.toLowerCase();

  if (rawUtil === undefined && !resetAt && !rawStatus) {
    return undefined;
  }

  const utilization =
    rawUtil !== undefined ? clampUtilization(rawUtil) : undefined;
  let status: UsageQuotaWindowStatus;
  if (rawStatus === 'rejected' || rawStatus === 'over_limit') {
    status = 'exhausted';
  } else if (utilization !== undefined) {
    status = classifyQuotaUtilizationStatus(utilization);
  } else if (rawStatus === 'allowed_warning') {
    status = 'warning';
  } else {
    status = 'normal';
  }

  return {
    id: buildWindowId(provider, model, suffix),
    provider,
    ...(model ? { model } : {}),
    window: suffix,
    label,
    ...(utilization !== undefined ? { utilization } : {}),
    status,
    ...(resetAt ? { resetAt } : {}),
    observedAt: observedAtIso,
    source: 'ratelimit_headers',
  };
}

function extractQuotaBucketFromHeaders(
  headers: Map<string, string>,
  spec: {
    window: string;
    label: string;
    unit?: 'requests' | 'tokens';
    limitHeader: string;
    remainingHeader: string;
    resetHeader: string;
  },
  provider: string,
  model: string | undefined,
  observedAtMs: number,
  observedAtIso: string,
  fallbackStatus?: UsageQuotaWindowStatus,
): UsageQuotaWindow | undefined {
  const limit = parseFiniteNumber(headers.get(spec.limitHeader));
  const remaining = parseFiniteNumber(headers.get(spec.remainingHeader));
  const resetAt = parseResetTimestamp(
    headers.get(spec.resetHeader),
    observedAtMs,
  );

  const hasValidRatio =
    limit !== undefined &&
    limit > 0 &&
    remaining !== undefined &&
    remaining >= 0 &&
    remaining <= limit;

  if (!hasValidRatio && (!resetAt || !fallbackStatus)) {
    return undefined;
  }

  const utilization = hasValidRatio
    ? clampUtilization((limit - remaining) / limit)
    : undefined;
  const status =
    utilization !== undefined
      ? classifyQuotaUtilizationStatus(utilization)
      : fallbackStatus!;

  return {
    id: buildWindowId(provider, model, spec.window),
    provider,
    ...(model ? { model } : {}),
    window: spec.window,
    label: spec.label,
    ...(utilization !== undefined ? { utilization } : {}),
    ...(hasValidRatio ? { remaining, limit } : {}),
    ...(spec.unit ? { unit: spec.unit } : {}),
    status,
    ...(resetAt ? { resetAt } : {}),
    observedAt: observedAtIso,
    source: 'ratelimit_headers',
  };
}

function hasCoveringThrottleWindow(
  windows: readonly UsageQuotaWindow[],
  retryResetMs: number,
): boolean {
  return windows.some((window) => {
    if (window.status !== 'throttled' && window.status !== 'exhausted') {
      return false;
    }
    if (!window.resetAt) return false;
    const resetMs = Date.parse(window.resetAt);
    return Number.isFinite(resetMs) && resetMs >= retryResetMs;
  });
}

function pickLaterResetAt(
  existingResetAt?: string,
  incomingResetAt?: string,
): string | undefined {
  if (!existingResetAt) return incomingResetAt;
  if (!incomingResetAt) return existingResetAt;
  const existingMs = Date.parse(existingResetAt);
  const incomingMs = Date.parse(incomingResetAt);
  if (!Number.isFinite(existingMs)) return incomingResetAt;
  if (!Number.isFinite(incomingMs)) return existingResetAt;
  return incomingMs > existingMs ? incomingResetAt : existingResetAt;
}

function mergeQuotaWindowById(
  windows: readonly UsageQuotaWindow[],
): UsageQuotaWindow[] {
  const merged = new Map<string, UsageQuotaWindow>();
  for (const window of windows) {
    const existing = merged.get(window.id);
    if (!existing) {
      merged.set(window.id, window);
      continue;
    }
    const incomingWinsSeverity =
      STATUS_SEVERITY[window.status] > STATUS_SEVERITY[existing.status];
    const status = incomingWinsSeverity ? window.status : existing.status;
    const useIncomingFields =
      window.utilization !== undefined &&
      (existing.utilization === undefined ||
        window.utilization > existing.utilization);
    const primary = useIncomingFields ? window : existing;
    const resetAt = pickLaterResetAt(existing.resetAt, window.resetAt);
    const label = existing.label ?? window.label;
    const tier = existing.tier ?? window.tier;
    merged.set(window.id, {
      ...primary,
      status,
      ...(resetAt ? { resetAt } : {}),
      ...(primary.utilization !== undefined
        ? { utilization: primary.utilization }
        : {}),
      ...(primary.remaining !== undefined
        ? { remaining: primary.remaining }
        : {}),
      ...(primary.limit !== undefined ? { limit: primary.limit } : {}),
      ...(primary.unit !== undefined ? { unit: primary.unit } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(tier !== undefined ? { tier } : {}),
    });
  }
  return [...merged.values()];
}

function extractHeaderWindows(
  headers: Map<string, string>,
  provider: string,
  model: string | undefined,
  observedAtMs: number,
  observedAtIso: string,
  fallbackStatus?: UsageQuotaWindowStatus,
): UsageQuotaWindow[] {
  const windows: UsageQuotaWindow[] = [];

  for (const [suffix, label] of [
    ['5h', '5-hour'],
    ['7d', '7-day'],
  ] as const) {
    const unified = extractUnifiedHeaderWindow(
      headers,
      suffix,
      label,
      provider,
      model,
      observedAtMs,
      observedAtIso,
    );
    if (unified) windows.push(unified);
  }

  const bucketSpecs: Array<{
    window: string;
    label: string;
    unit?: 'requests' | 'tokens';
    limitHeader: string;
    remainingHeader: string;
    resetHeader: string;
  }> = [
    {
      window: 'requests',
      label: 'Requests',
      unit: 'requests',
      limitHeader: 'anthropic-ratelimit-requests-limit',
      remainingHeader: 'anthropic-ratelimit-requests-remaining',
      resetHeader: 'anthropic-ratelimit-requests-reset',
    },
    {
      window: 'tokens',
      label: 'Tokens',
      unit: 'tokens',
      limitHeader: 'anthropic-ratelimit-tokens-limit',
      remainingHeader: 'anthropic-ratelimit-tokens-remaining',
      resetHeader: 'anthropic-ratelimit-tokens-reset',
    },
    {
      window: 'input_tokens',
      label: 'Input tokens',
      unit: 'tokens',
      limitHeader: 'anthropic-ratelimit-input-tokens-limit',
      remainingHeader: 'anthropic-ratelimit-input-tokens-remaining',
      resetHeader: 'anthropic-ratelimit-input-tokens-reset',
    },
    {
      window: 'output_tokens',
      label: 'Output tokens',
      unit: 'tokens',
      limitHeader: 'anthropic-ratelimit-output-tokens-limit',
      remainingHeader: 'anthropic-ratelimit-output-tokens-remaining',
      resetHeader: 'anthropic-ratelimit-output-tokens-reset',
    },
    {
      window: 'requests',
      label: 'Requests',
      unit: 'requests',
      limitHeader: 'x-ratelimit-limit-requests',
      remainingHeader: 'x-ratelimit-remaining-requests',
      resetHeader: 'x-ratelimit-reset-requests',
    },
    {
      window: 'tokens',
      label: 'Tokens',
      unit: 'tokens',
      limitHeader: 'x-ratelimit-limit-tokens',
      remainingHeader: 'x-ratelimit-remaining-tokens',
      resetHeader: 'x-ratelimit-reset-tokens',
    },
    {
      window: 'rate_limit',
      label: 'Rate limit',
      limitHeader: 'x-ratelimit-limit',
      remainingHeader: 'x-ratelimit-remaining',
      resetHeader: 'x-ratelimit-reset',
    },
  ];

  for (const spec of bucketSpecs) {
    const bucket = extractQuotaBucketFromHeaders(
      headers,
      spec,
      provider,
      model,
      observedAtMs,
      observedAtIso,
      fallbackStatus,
    );
    if (bucket) windows.push(bucket);
  }

  return windows;
}

function extractRetryAfterCooldownWindow(
  headers: Map<string, string>,
  provider: string,
  model: string | undefined,
  observedAtMs: number,
  observedAtIso: string,
  fallbackStatus: UsageQuotaWindowStatus | undefined,
  coveringWindows: readonly UsageQuotaWindow[],
): UsageQuotaWindow | undefined {
  if (fallbackStatus !== 'throttled' && fallbackStatus !== 'exhausted') {
    return undefined;
  }
  const retryAfterMs = parseRetryAfterHeaderMs(headers, observedAtMs);
  if (retryAfterMs === undefined) return undefined;
  const retryResetMs = observedAtMs + retryAfterMs;
  if (hasCoveringThrottleWindow(coveringWindows, retryResetMs)) {
    return undefined;
  }
  return {
    id: buildWindowId(provider, model, 'cooldown'),
    provider,
    ...(model ? { model } : {}),
    window: 'cooldown',
    label: 'Rate limit cooldown',
    status: fallbackStatus,
    resetAt: new Date(retryResetMs).toISOString(),
    observedAt: observedAtIso,
    source: 'retry_after',
  };
}

export function extractQuotaWindowSignalsFromHeaders(
  rawHeaders: HeadersLike,
  ctx: QuotaHeaderContext,
): UsageQuotaWindow[] {
  const provider = ctx.provider.trim() || 'unknown';
  const model = ctx.model?.trim() || undefined;
  const observedAt = ctx.observedAt ?? new Date();
  const observedAtMs = observedAt.getTime();
  const observedAtIso = observedAt.toISOString();
  const headers = normalizeHeaders(rawHeaders);
  return mergeQuotaWindowById(
    extractHeaderWindows(headers, provider, model, observedAtMs, observedAtIso),
  );
}

function getHeadersFromError(error: unknown): HeadersLike | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as {
    headers?: unknown;
    response?: { headers?: unknown };
  };
  if (candidate.headers && typeof candidate.headers === 'object') {
    return candidate.headers as HeadersLike;
  }
  if (
    candidate.response?.headers &&
    typeof candidate.response.headers === 'object'
  ) {
    return candidate.response.headers as HeadersLike;
  }
  return undefined;
}

function parseQuotaMessageResetAndWindow(
  message: string,
  observedAt: Date,
): { resetAt?: string; window?: string; label?: string } {
  let window: string | undefined;
  let label: string | undefined;
  if (/\b(?:7-day|7d)\b/i.test(message)) {
    window = '7d';
    label = '7-day quota';
  } else if (/\b(?:1-week|weekly)\b/i.test(message)) {
    window = 'weekly';
    label = 'Weekly quota';
  } else if (/\b(?:5-hour|5h)\b/i.test(message)) {
    window = '5h';
    label = '5-hour quota';
  } else if (/\b(?:daily|24-hour|1-day)\b/i.test(message)) {
    window = 'daily';
    label = 'Daily quota';
  } else if (/\b(?:monthly|30-day)\b/i.test(message)) {
    window = 'monthly';
    label = 'Monthly quota';
  }

  const isoMatch =
    /\breset(?:s)?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z| ?UTC|[+-]\d{2}:?\d{2}))/i.exec(
      message,
    );
  if (isoMatch) {
    const normalized = isoMatch[1]!.replace(/ ?UTC$/i, 'Z').replace(' ', 'T');
    const parsedMs = Date.parse(normalized);
    if (
      Number.isFinite(parsedMs) &&
      parsedMs - observedAt.getTime() <= MAX_FUTURE_RESET_MS
    ) {
      return {
        resetAt: new Date(parsedMs).toISOString(),
        window,
        label,
      };
    }
  }

  // Matches e.g. "The quota will reset at 07-27 09:25:00 UTC."
  const mdUtcMatch =
    /\breset(?:s)?\s+(?:at\s+)?(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s*UTC\b/i.exec(
      message,
    );
  if (mdUtcMatch) {
    const month = Number(mdUtcMatch[1]);
    const day = Number(mdUtcMatch[2]);
    const hour = Number(mdUtcMatch[3]);
    const minute = Number(mdUtcMatch[4]);
    const second = Number(mdUtcMatch[5] ?? '0');
    if (
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      hour <= 23 &&
      minute <= 59 &&
      second <= 59
    ) {
      const obsYear = observedAt.getUTCFullYear();
      let candidateMs = Date.UTC(obsYear, month - 1, day, hour, minute, second);
      // Roll forward across year-end if the month/day is more than 180d behind.
      if (candidateMs < observedAt.getTime() - 180 * 86_400_000) {
        candidateMs = Date.UTC(
          obsYear + 1,
          month - 1,
          day,
          hour,
          minute,
          second,
        );
      }
      const check = new Date(candidateMs);
      if (
        check.getUTCMonth() === month - 1 &&
        check.getUTCDate() === day &&
        candidateMs - observedAt.getTime() <= MAX_FUTURE_RESET_MS
      ) {
        return {
          resetAt: check.toISOString(),
          window,
          label,
        };
      }
    }
  }

  return { window, label };
}

export function extractQuotaWindowSignalsFromError(
  error: unknown,
  ctx: QuotaErrorContext,
): UsageQuotaWindow[] {
  const provider = ctx.provider.trim() || 'unknown';
  const model = ctx.model?.trim() || undefined;
  const observedAt = ctx.observedAt ?? new Date();
  const observedAtMs = observedAt.getTime();
  const observedAtIso = observedAt.toISOString();
  const windows: UsageQuotaWindow[] = [];

  const subscriptionQuota = subscriptionQuotaFromError(error);
  if (subscriptionQuota) {
    const tier = subscriptionQuota.memberType;
    const isWeeklyTier = tier === 'lite' || tier === 'plus' || tier === 'pro';
    const windowName = isWeeklyTier ? 'weekly' : 'subscription';
    const subscriptionResetAtMs =
      subscriptionQuota.resetAt !== undefined
        ? subscriptionQuota.resetAt * 1000
        : undefined;
    const resetAt =
      subscriptionResetAtMs !== undefined &&
      subscriptionResetAtMs - observedAtMs <= MAX_FUTURE_RESET_MS
        ? new Date(subscriptionResetAtMs).toISOString()
        : undefined;
    windows.push({
      id: buildWindowId(provider, undefined, windowName),
      provider,
      ...(tier ? { tier } : {}),
      window: windowName,
      label: isWeeklyTier ? 'Weekly quota' : 'Subscription quota',
      utilization: 1,
      status: 'exhausted',
      ...(resetAt ? { resetAt } : {}),
      observedAt: observedAtIso,
      source: 'subscription_quota',
    });
  }

  const statusCode = getErrorStatus(error);
  const isThrottleLike =
    ctx.failureReason === MODEL_FAILURE_REASON_RATE_LIMITED ||
    ctx.failureReason === MODEL_FAILURE_REASON_QUOTA_EXCEEDED ||
    ctx.failureReason === MODEL_FAILURE_REASON_OVERLOADED ||
    statusCode === 429 ||
    statusCode === 402 ||
    statusCode === 529;

  let quotaMessageWindow: UsageQuotaWindow | undefined;
  if (
    !subscriptionQuota &&
    (ctx.failureReason === MODEL_FAILURE_REASON_QUOTA_EXCEEDED ||
      isQuotaExhaustedError(error))
  ) {
    const parsed = parseQuotaMessageResetAndWindow(
      getErrorMessage(error),
      observedAt,
    );
    if (parsed.resetAt || parsed.window) {
      const windowName = parsed.window ?? 'quota';
      quotaMessageWindow = {
        id: buildWindowId(provider, model, windowName),
        provider,
        ...(model ? { model } : {}),
        window: windowName,
        label: parsed.label ?? 'Quota',
        utilization: 1,
        status: 'exhausted',
        ...(parsed.resetAt ? { resetAt: parsed.resetAt } : {}),
        observedAt: observedAtIso,
        source: 'quota_error_message',
      };
    }
  }

  const headers = getHeadersFromError(error);
  const fallbackStatus = isThrottleLike ? 'throttled' : undefined;
  if (headers) {
    const normalizedHeaders = normalizeHeaders(headers);
    const headerWindows = extractHeaderWindows(
      normalizedHeaders,
      provider,
      model,
      observedAtMs,
      observedAtIso,
      fallbackStatus,
    );
    const merged = mergeQuotaWindowById([
      ...windows,
      ...headerWindows,
      ...(quotaMessageWindow ? [quotaMessageWindow] : []),
    ]);
    const cooldown = extractRetryAfterCooldownWindow(
      normalizedHeaders,
      provider,
      model,
      observedAtMs,
      observedAtIso,
      fallbackStatus,
      merged,
    );
    if (cooldown) merged.push(cooldown);
    return merged;
  }

  return mergeQuotaWindowById([
    ...windows,
    ...(quotaMessageWindow ? [quotaMessageWindow] : []),
  ]);
}

function parseStoredWindow(raw: unknown): UsageQuotaWindow | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const c = raw as Record<string, unknown>;
  if (
    typeof c['id'] !== 'string' ||
    !c['id'] ||
    typeof c['provider'] !== 'string' ||
    !c['provider'] ||
    typeof c['window'] !== 'string' ||
    !c['window'] ||
    typeof c['observedAt'] !== 'string' ||
    !Number.isFinite(Date.parse(c['observedAt']))
  ) {
    return undefined;
  }
  const status = c['status'] as UsageQuotaWindowStatus;
  const source = c['source'] as UsageQuotaWindowSource;
  if (!VALID_STATUSES.has(status) || !VALID_SOURCES.has(source)) {
    return undefined;
  }
  const utilization =
    typeof c['utilization'] === 'number' && Number.isFinite(c['utilization'])
      ? clampUtilization(c['utilization'])
      : undefined;
  const remaining =
    typeof c['remaining'] === 'number' &&
    Number.isFinite(c['remaining']) &&
    c['remaining'] >= 0
      ? c['remaining']
      : undefined;
  const limit =
    typeof c['limit'] === 'number' &&
    Number.isFinite(c['limit']) &&
    c['limit'] > 0
      ? c['limit']
      : undefined;
  const unit =
    c['unit'] === 'requests' || c['unit'] === 'tokens' ? c['unit'] : undefined;
  const resetAt =
    typeof c['resetAt'] === 'string' &&
    Number.isFinite(Date.parse(c['resetAt']))
      ? c['resetAt']
      : undefined;

  return {
    id: c['id'],
    provider: c['provider'],
    ...(typeof c['model'] === 'string' && c['model']
      ? { model: c['model'] }
      : {}),
    ...(typeof c['tier'] === 'string' && c['tier'] ? { tier: c['tier'] } : {}),
    window: c['window'],
    ...(typeof c['label'] === 'string' && c['label']
      ? { label: c['label'] }
      : {}),
    ...(utilization !== undefined ? { utilization } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(unit ? { unit } : {}),
    status,
    ...(resetAt ? { resetAt } : {}),
    observedAt: c['observedAt'],
    source,
  };
}

export function isQuotaWindowActive(
  window: UsageQuotaWindow,
  nowMs: number,
): boolean {
  const observedMs = Date.parse(window.observedAt);
  if (window.resetAt) {
    const resetMs = Date.parse(window.resetAt);
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) return false;
    return (
      !Number.isFinite(observedMs) ||
      resetMs - observedMs <= MAX_FUTURE_RESET_MS
    );
  }
  return (
    Number.isFinite(observedMs) &&
    nowMs - observedMs <= UNBOUNDED_OBSERVATION_TTL_MS
  );
}

export function sortQuotaWindows(
  windows: readonly UsageQuotaWindow[],
): UsageQuotaWindow[] {
  return [...windows].sort((a, b) => {
    const severityDelta = STATUS_SEVERITY[b.status] - STATUS_SEVERITY[a.status];
    if (severityDelta !== 0) return severityDelta;
    if (a.resetAt && b.resetAt) {
      const resetDelta = Date.parse(a.resetAt) - Date.parse(b.resetAt);
      if (resetDelta !== 0) return resetDelta;
    } else if (a.resetAt) {
      return -1;
    } else if (b.resetAt) {
      return 1;
    }
    return Date.parse(b.observedAt) - Date.parse(a.observedAt);
  });
}

export function filterActiveQuotaWindows(
  windows: readonly UsageQuotaWindow[] | undefined,
  nowMs = Date.now(),
): UsageQuotaWindow[] {
  if (!windows || windows.length === 0) return [];
  return sortQuotaWindows(
    windows.filter((window) => isQuotaWindowActive(window, nowMs)),
  );
}

async function readQuotaWindowsFile(
  filePath: string,
): Promise<UsageQuotaWindow[]> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(content) as Partial<QuotaWindowsFile> | null;
    if (
      !parsed ||
      parsed.schemaVersion !== SCHEMA_VERSION ||
      !Array.isArray(parsed.windows)
    ) {
      return [];
    }
    const out: UsageQuotaWindow[] = [];
    for (const item of parsed.windows) {
      const valid = parseStoredWindow(item);
      if (valid) out.push(valid);
    }
    return out;
  } catch {
    return [];
  }
}

function shouldRetainStoredWindow(
  window: UsageQuotaWindow,
  nowMs: number,
): boolean {
  if (window.resetAt) {
    const resetMs = Date.parse(window.resetAt);
    return (
      Number.isFinite(resetMs) && resetMs + EXPIRED_RETENTION_GRACE_MS > nowMs
    );
  }
  return isQuotaWindowActive(window, nowMs);
}

function mergeStoredQuotaWindow(
  current: UsageQuotaWindow,
  incoming: UsageQuotaWindow,
  nowMs: number,
): UsageQuotaWindow {
  const storedResetMs = current.resetAt ? Date.parse(current.resetAt) : NaN;
  if (
    current.resetAt &&
    Number.isFinite(storedResetMs) &&
    storedResetMs <= nowMs
  ) {
    return { ...incoming };
  }
  const carriedResetAt =
    Number.isFinite(storedResetMs) && storedResetMs > nowMs
      ? current.resetAt
      : undefined;
  const resetAt = incoming.resetAt ?? carriedResetAt;
  const merged: UsageQuotaWindow = {
    ...current,
    ...incoming,
    ...(resetAt ? { resetAt } : {}),
  };
  if (!resetAt) delete merged.resetAt;
  if (incoming.utilization === undefined && current.utilization !== undefined)
    merged.utilization = current.utilization;
  if (incoming.remaining === undefined && current.remaining !== undefined)
    merged.remaining = current.remaining;
  if (incoming.limit === undefined && current.limit !== undefined)
    merged.limit = current.limit;
  if (incoming.unit === undefined && current.unit !== undefined)
    merged.unit = current.unit;
  if (incoming.tier === undefined && current.tier !== undefined)
    merged.tier = current.tier;
  if (incoming.label === undefined && current.label !== undefined)
    merged.label = current.label;
  return merged;
}

export async function recordQuotaWindowSignals(
  signals: readonly UsageQuotaWindow[],
  now = new Date(),
): Promise<void> {
  if (signals.length === 0) return;
  const filePath = getQuotaWindowsFilePath();
  const prev = writeChainsByPath.get(filePath) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      const nowMs = now.getTime();
      const existing = await readQuotaWindowsFile(filePath);
      const byId = new Map<string, UsageQuotaWindow>();
      for (const item of existing) {
        if (shouldRetainStoredWindow(item, nowMs)) {
          byId.set(item.id, item);
        }
      }
      for (const incoming of signals) {
        const current = byId.get(incoming.id);
        if (!current) {
          byId.set(incoming.id, incoming);
        } else if (
          Date.parse(incoming.observedAt) >= Date.parse(current.observedAt)
        ) {
          byId.set(
            incoming.id,
            mergeStoredQuotaWindow(current, incoming, nowMs),
          );
        }
      }
      const retained = [...byId.values()]
        .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))
        .slice(0, MAX_STORED_WINDOWS);

      await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const payload: QuotaWindowsFile = {
        schemaVersion: SCHEMA_VERSION,
        updatedAt: now.toISOString(),
        windows: retained,
      };
      await atomicWriteJSON(filePath, payload, { mode: 0o600 });
    });

  writeChainsByPath.set(filePath, next);
  try {
    await next;
  } finally {
    if (writeChainsByPath.get(filePath) === next) {
      writeChainsByPath.delete(filePath);
    }
  }
}

export function recordQuotaWindowSignalsFromErrorBestEffort(
  config: Config,
  error: unknown,
  ctx: QuotaErrorContext,
): void {
  try {
    if (!config.getUsageStatisticsEnabled()) return;
    const signals = extractQuotaWindowSignalsFromError(error, ctx);
    if (signals.length === 0) return;
    void recordQuotaWindowSignals(signals).catch((err) => {
      debugLogger.warn(
        `Failed to persist quota window signal: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  } catch (err) {
    debugLogger.warn(
      `Failed to extract quota window signal: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

export async function loadActiveQuotaWindows(
  now = new Date(),
): Promise<UsageQuotaWindow[]> {
  const stored = await readQuotaWindowsFile(getQuotaWindowsFilePath());
  return filterActiveQuotaWindows(stored, now.getTime());
}

export async function loadActiveQuotaWindowsAcrossRoots(
  roots: readonly string[],
  now = new Date(),
): Promise<UsageQuotaWindow[]> {
  if (roots.length === 0) return [];
  const perRoot = await Promise.all(
    roots.map((root) =>
      Storage.runWithResolvedRuntimeBaseDir(root, () =>
        readQuotaWindowsFile(getQuotaWindowsFilePath()),
      ),
    ),
  );
  const byId = new Map<string, UsageQuotaWindow>();
  for (const list of perRoot) {
    for (const item of list) {
      const current = byId.get(item.id);
      if (
        !current ||
        Date.parse(item.observedAt) >= Date.parse(current.observedAt)
      ) {
        byId.set(item.id, item);
      }
    }
  }
  return filterActiveQuotaWindows([...byId.values()], now.getTime());
}
