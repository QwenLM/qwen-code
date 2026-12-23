/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorStatus } from './errors.js';
import { isApiError, isStructuredError } from './quotaErrorDetection.js';
import { getRetryDelayMs } from './retryPolicy.js';

// Known rate-limit error codes across providers.
// 429  - Standard HTTP "Too Many Requests" (DashScope TPM, OpenAI, etc.)
// 503  - Provider throttling/overload (treated as rate-limit for retry UI)
// 1302 - Z.AI GLM rate limit (https://docs.z.ai/api-reference/api-code)
// 1305 - DashScope/IdealTalk internal rate limit (issue #1918)
const RATE_LIMIT_ERROR_CODES = new Set([429, 503, 1302, 1305]);

export interface RetryInfo {
  /** Concise error summary for display (retains status code and reason). */
  message?: string;
  /** Current retry attempt (1-based). */
  attempt: number;
  /** Max retries allowed. */
  maxRetries: number;
  /** Delay in milliseconds before the retry happens. */
  delayMs: number;
  /** When called, resolves the delay promise early so the retry happens immediately. */
  skipDelay: () => void;
  /** HTTP status code of the failed attempt, when available. */
  statusCode?: number;
  /** Which retry layer scheduled this wait. */
  phase?: 'http' | 'rate_limit';
}

export interface RateLimitRetryPolicyOptions {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

/**
 * Bounds for a 503 whose upstream account pool cannot answer requests
 * (`auth_unavailable` / nested permanent 4xx). These fail until the gateway
 * rotates credentials, so a full rate-limit ladder only stalls the session.
 */
const AUTH_UNAVAILABLE_MAX_RETRIES = 2;
const AUTH_UNAVAILABLE_INITIAL_DELAY_MS = 15_000;
const AUTH_UNAVAILABLE_MAX_DELAY_MS = 30_000;

const AUTH_UNAVAILABLE_PATTERN = /\bauth_unavailable\b|\bno auth available\b/i;
const NESTED_PERMANENT_4XX_PATTERN =
  /\b(?:401|403|404)\s+(?:NOT_FOUND|UNAUTHORIZED|FORBIDDEN|PERMISSION[_ -]?DENIED|INVALID[_ -]?API[_ -]?KEY)\b|\b(?:upstream|provider)\b[^\n]{0,80}\b(?:401|403|404)\b|"(?:status|status_code|code)"\s*:\s*(?:401|403|404)\b|\bHTTP[_ ]?STATUS\/(?:401|403|404)\b/i;

function getErrorText(error: unknown): string {
  const details = getRateLimitErrorDetails(error);
  return [getRawErrorMessage(error), details.providerMessage]
    .filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    )
    .join('\n');
}

/**
 * Detects a 503 where the proxy itself has no usable upstream credentials or
 * where the 503 wraps a permanent upstream 4xx rejection. Ordinary transient
 * 503 (`UNAVAILABLE` / `overloaded`) and 429 do not match.
 */
export function isAuthUnavailable503Error(error: unknown): boolean {
  const status = getErrorStatus(error);
  if (status !== undefined) {
    if (status !== 503) return false;
  } else if (getErrorCode(error) !== 503) {
    return false;
  }
  const text = getErrorText(error);
  return (
    AUTH_UNAVAILABLE_PATTERN.test(text) ||
    NESTED_PERMANENT_4XX_PATTERN.test(text)
  );
}

/**
 * Narrows the stream-side rate-limit retry policy for proxy 503s that cannot
 * recover by waiting, without loosening any caller-configured shorter bounds.
 */
export function getStreamRateLimitRetryPolicy(
  error: unknown,
  options: RateLimitRetryPolicyOptions,
): RateLimitRetryPolicyOptions {
  if (!isAuthUnavailable503Error(error)) return options;
  return {
    maxRetries: Math.min(options.maxRetries, AUTH_UNAVAILABLE_MAX_RETRIES),
    initialDelayMs: Math.min(
      options.initialDelayMs,
      AUTH_UNAVAILABLE_INITIAL_DELAY_MS,
    ),
    maxDelayMs: Math.min(options.maxDelayMs, AUTH_UNAVAILABLE_MAX_DELAY_MS),
  };
}

/**
 * Builds a single-line, bounded error summary for retry UI/telemetry while
 * keeping the HTTP status code and the upstream reason readable.
 */
export function formatRetryErrorSummary(
  error: unknown,
  statusCode?: number,
): string {
  const resolvedStatus = statusCode ?? getErrorStatus(error);
  const details = getRateLimitErrorDetails(error);
  const raw =
    details.providerMessage ??
    getRawErrorMessage(error) ??
    (error instanceof Error ? error.message : String(error ?? ''));
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return resolvedStatus !== undefined
      ? `HTTP ${resolvedStatus}`
      : 'Unknown error';
  }
  const bounded =
    collapsed.length > 200 ? `${collapsed.slice(0, 200)}…` : collapsed;
  if (
    resolvedStatus !== undefined &&
    !new RegExp(`\\b${resolvedStatus}\\b`).test(bounded)
  ) {
    return `HTTP ${resolvedStatus}: ${bounded}`;
  }
  return bounded;
}

export interface RateLimitErrorDetails {
  statusCode?: number;
  providerCode?: string;
  /**
   * The provider body's `type`, kept separate from `providerCode` rather than
   * folded into it. `providerCode` is compared by exact equality elsewhere
   * (`isAllocatedQuotaExceeded`) and is what the collapsed `code ?? type`
   * spelling has always produced, so it cannot carry both; a body with a
   * specific `code` beside a class-naming `type` needs the second value on its
   * own field to be readable at all.
   */
  providerType?: string;
  providerMessage?: string;
  requestId?: string;
  transport: 'http' | 'sse' | 'unknown';
}

export interface RateLimitRetryDelayOptions {
  initialDelayMs: number;
  maxDelayMs: number;
  error?: unknown;
  retryAfterMaxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

/**
 * Resolves the authoritative numeric error code for retry-budget and
 * outer-delay decisions: prefers an already-resolved or HTTP transport status
 * (`statusCode ?? getErrorStatus(error)`), falling back to response-body
 * parsing (`getErrorCode(error)`) only when no HTTP status is present.
 */
function getEffectiveRateLimitCode(
  error: unknown,
  statusCode?: number,
): number | null {
  const httpStatus = statusCode ?? getErrorStatus(error);
  if (httpStatus !== undefined) return httpStatus;
  return getErrorCode(error);
}

/**
 * Detects transient rate-limit / capacity-contention errors (HTTP 429, HTTP 529,
 * provider throttling codes 1302/1305, or statusless provider throttle frames),
 * excluding HTTP 503 (both `auth_unavailable` and ordinary `503 UNAVAILABLE`)
 * and non-contention `extraRetryErrorCodes` (e.g. 500/502/504).
 */
export function isRateLimitContentionError(
  error: unknown,
  statusCode?: number,
): boolean {
  if (isAuthUnavailable503Error(error)) return false;
  const code = getEffectiveRateLimitCode(error, statusCode);
  if (code !== null) {
    return code === 429 || code === 529 || code === 1302 || code === 1305;
  }
  return isStatuslessThrottle(error);
}

/**
 * Returns true when an error carries an HTTP capacity-contention status code
 * (429 Too Many Requests or 529 Overloaded), preferring the resolved/HTTP
 * status over any conflicting body code.
 */
export function isHttpCapacityContentionError(
  error: unknown,
  statusCode?: number,
): boolean {
  if (isAuthUnavailable503Error(error)) return false;
  const code = getEffectiveRateLimitCode(error, statusCode);
  return code === 429 || code === 529;
}

/**
 * Detects rate-limit / throttling errors and returns retry info.
 *
 * @param error - The error to check.
 * @param extraCodes - Additional error codes to treat as rate-limit errors,
 *   merged with the built-in set at call time (not mutating the default set).
 */
export function isRateLimitError(
  error: unknown,
  extraCodes?: readonly number[],
): boolean {
  const code = getErrorCode(error);
  if (code === null) return isStatuslessThrottle(error);
  if (RATE_LIMIT_ERROR_CODES.has(code)) return true;
  if (extraCodes && extraCodes.includes(code)) return true;
  return false;
}

function isStatuslessThrottle(error: unknown): boolean {
  for (const payload of [error, ...getJsonPayloads(error)]) {
    const selected = providerErrorSource(payload);
    if (!selected) continue;
    const { source } = selected;
    const { type, message } = source as { type?: unknown; message?: unknown };
    if (type === 'rate_limit_error' || type === 'overloaded_error') return true;
    if (type !== 'invalid_request_error' || typeof message !== 'string')
      continue;

    // Some gateways put a temporary throttle inside invalid_request_error,
    // with another JSON-encoded message instead of a numeric status.
    const detail = decodeProviderMessage(message)?.['message'] ?? message;
    if (
      typeof detail === 'string' &&
      /^too many requests\b/i.test(detail.trim()) &&
      /\b(?:wait|try(?:ing)? again)\b/i.test(detail)
    ) {
      return true;
    }
  }
  return false;
}

type ProviderErrorSource = Record<string, unknown>;

function providerErrorSource(
  payload: unknown,
): { source: ProviderErrorSource; direct: ProviderErrorSource } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const direct = payload as ProviderErrorSource;
  const nested = direct['error'];
  const source =
    typeof nested === 'object' && nested !== null
      ? (nested as ProviderErrorSource)
      : direct;
  return { source, direct };
}

function decodeProviderMessage(message: string): ProviderErrorSource | null {
  try {
    const selected = providerErrorSource(JSON.parse(message) as unknown);
    if (!selected || typeof selected.source['message'] !== 'string') {
      return null;
    }
    return { ...selected.direct, ...selected.source };
  } catch {
    return null;
  }
}

/**
 * Extracts structured diagnostic fields from known HTTP and SSE rate-limit
 * error shapes without changing retryability decisions.
 */
export function getRateLimitErrorDetails(
  error: unknown,
): RateLimitErrorDetails {
  const statusCode = getErrorStatus(error);
  const payload = getProviderErrorPayload(error);
  const message = getRawErrorMessage(error);
  const transport =
    message?.includes('event:error') || message?.includes('HTTP_STATUS/')
      ? 'sse'
      : statusCode !== undefined
        ? 'http'
        : 'unknown';

  return {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(payload?.code !== undefined || payload?.type !== undefined
      ? { providerCode: String(payload.code ?? payload.type) }
      : {}),
    ...(payload?.type !== undefined ? { providerType: payload.type } : {}),
    ...(payload?.message !== undefined
      ? { providerMessage: payload.message }
      : {}),
    ...(payload?.requestId !== undefined
      ? { requestId: payload.requestId }
      : {}),
    transport,
  };
}

/**
 * Calculates the stream-side rate-limit retry delay.
 *
 * Retry-After is treated as a provider-supplied minimum wait, but the final
 * delay is still capped by maxDelayMs so an interactive session cannot be
 * parked indefinitely by an oversized header.
 */
export function getRateLimitRetryDelayMs(
  attempt: number,
  options: RateLimitRetryDelayOptions,
): number {
  return getRetryDelayMs({
    attempt,
    initialDelayMs: options.initialDelayMs,
    maxDelayMs: options.maxDelayMs,
    retryAfterMode: 'minimum',
    retryAfterMaxDelayMs: options.retryAfterMaxDelayMs ?? options.maxDelayMs,
    error: options.error,
    ...(options.jitterRatio !== undefined
      ? { jitterRatio: options.jitterRatio }
      : {}),
    ...(options.random !== undefined ? { random: options.random } : {}),
  });
}

/**
 * Extracts the numeric error code from various error shapes.
 * Mirrors the same parsing patterns used by parseAndFormatApiError.
 */
function getErrorCode(error: unknown): number | null {
  // ApiError (.error.code) — fall through when the code is not a finite number
  // (e.g. DashScope `"code":"Throttling.AllocationQuota"`) so later handlers
  // can still recover a status from `.status` or the message.
  if (isApiError(error)) {
    const n = Number(error.error.code);
    if (Number.isFinite(n) && n > 0) return n;
  }

  // JSON in string / Error.message — check BEFORE isStructuredError because
  // Error instances also satisfy isStructuredError (both have .message).
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : null;
  if (msg) {
    const i = msg.indexOf('{');
    if (i !== -1) {
      try {
        const p = JSON.parse(msg.substring(i)) as unknown;
        if (isApiError(p)) {
          const n = Number(p.error.code);
          if (Number.isFinite(n) && n > 0) return n;
        }
      } catch {
        /* not valid JSON */
      }
    }
  }

  // StructuredError (.status) — plain objects from Gemini SDK.
  // Fall through when .status is missing so the getErrorStatus fallback
  // below can still recover a status from streamed SSE error frames.
  if (isStructuredError(error) && typeof error.status === 'number') {
    return error.status;
  }

  // HttpError (.status on Error)
  if (error instanceof Error && 'status' in error) {
    const s = (error as { status?: unknown }).status;
    if (typeof s === 'number') return s;
  }

  // Final fallback: delegate to getErrorStatus which also parses
  // `HTTP_STATUS/NNN` out of streamed SSE error frames (e.g. DashScope
  // `Throttling.AllocationQuota` where the SDK never surfaces a real HTTP
  // status because the stream opened with 200 OK).
  return getErrorStatus(error) ?? null;
}

interface ProviderErrorPayload {
  code?: string | number;
  type?: string;
  message?: string;
  requestId?: string;
}

function getProviderErrorPayload(error: unknown): ProviderErrorPayload | null {
  for (const payload of getJsonPayloads(error)) {
    const selected = providerErrorSource(payload);
    if (!selected) continue;
    const { source, direct } = selected;
    const decoded =
      typeof source['message'] === 'string'
        ? decodeProviderMessage(source['message'])
        : null;
    const code =
      typeof source['code'] === 'string' || typeof source['code'] === 'number'
        ? source['code']
        : typeof decoded?.['code'] === 'string' ||
            typeof decoded?.['code'] === 'number'
          ? decoded['code']
          : undefined;
    const type =
      typeof source['type'] === 'string'
        ? source['type']
        : typeof decoded?.['type'] === 'string'
          ? decoded['type']
          : undefined;
    const message =
      typeof decoded?.['message'] === 'string'
        ? decoded['message']
        : typeof source['message'] === 'string'
          ? source['message']
          : undefined;
    const requestId =
      typeof source['request_id'] === 'string'
        ? source['request_id']
        : typeof source['requestId'] === 'string'
          ? source['requestId']
          : typeof direct['request_id'] === 'string'
            ? direct['request_id']
            : typeof direct['requestId'] === 'string'
              ? direct['requestId']
              : typeof decoded?.['request_id'] === 'string'
                ? decoded['request_id']
                : typeof decoded?.['requestId'] === 'string'
                  ? decoded['requestId']
                  : undefined;

    if (
      code !== undefined ||
      type !== undefined ||
      message !== undefined ||
      requestId !== undefined
    ) {
      return { code, type, message, requestId };
    }
  }

  if (isApiError(error)) {
    const decoded = decodeProviderMessage(error.error.message);
    return {
      code: error.error.code,
      ...(typeof decoded?.['type'] === 'string'
        ? { type: decoded['type'] }
        : {}),
      message:
        typeof decoded?.['message'] === 'string'
          ? decoded['message']
          : error.error.message,
    };
  }

  return null;
}

function getJsonPayloads(error: unknown): unknown[] {
  const message = getRawErrorMessage(error);
  if (!message) return [];

  const payloads: unknown[] = [];
  for (const line of message.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice('data:'.length).trim();
    if (!data || data === '[DONE]') continue;
    try {
      payloads.push(JSON.parse(data) as unknown);
    } catch {
      /* ignore invalid SSE data */
    }
  }

  if (payloads.length > 0) return payloads;

  const jsonStart = message.indexOf('{');
  const jsonEnd = message.lastIndexOf('}');
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    try {
      payloads.push(
        JSON.parse(message.slice(jsonStart, jsonEnd + 1)) as unknown,
      );
    } catch {
      /* ignore non-JSON message fragments */
    }
  }

  return payloads;
}

function getRawErrorMessage(error: unknown): string | null {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return null;
}
