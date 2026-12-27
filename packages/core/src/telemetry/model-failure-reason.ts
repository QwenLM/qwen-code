/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { InvalidStreamError } from '../core/invalid-stream-error.js';
import { isContextLengthExceededError } from '../utils/contextLengthError.js';
import { isQuotaExhaustedError } from '../utils/quotaErrorDetection.js';
import { getRateLimitErrorDetails } from '../utils/rateLimit.js';
import {
  classifyRetryError,
  toRetryDiagnostics,
} from '../utils/retryErrorClassification.js';
import {
  MODEL_FAILURE_REASON_AUTHENTICATION_FAILED,
  MODEL_FAILURE_REASON_CANCELLED,
  MODEL_FAILURE_REASON_CONTENT_FILTERED,
  MODEL_FAILURE_REASON_CONTEXT_LENGTH_EXCEEDED,
  MODEL_FAILURE_REASON_INVALID_REQUEST,
  MODEL_FAILURE_REASON_INVALID_RESPONSE,
  MODEL_FAILURE_REASON_NETWORK_ERROR,
  MODEL_FAILURE_REASON_NOT_FOUND,
  MODEL_FAILURE_REASON_OVERLOADED,
  MODEL_FAILURE_REASON_PAYMENT_REQUIRED,
  MODEL_FAILURE_REASON_PERMISSION_DENIED,
  MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
  MODEL_FAILURE_REASON_RATE_LIMITED,
  MODEL_FAILURE_REASON_SERVER_ERROR,
  MODEL_FAILURE_REASON_SERVICE_UNAVAILABLE,
  MODEL_FAILURE_REASON_TIMEOUT,
  MODEL_FAILURE_REASON_UNKNOWN,
  sanitizeModelFailureReason,
  type ModelFailureReason,
} from './constants.js';

export interface ModelFailureReasonContext {
  authType?: string;
  statusCode?: number;
}

const MAX_CAUSE_DEPTH = 4;

const TIMEOUT_TRANSPORT_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
]);

const TIMEOUT_ERROR_NAME_PATTERN =
  /^(?:TimeoutError|APIConnectionTimeoutError|StreamInactivityTimeoutError|StreamLifetimeExceededError)$|TimeoutError$/;

const CONNECTION_ERROR_NAME_PATTERN = /^APIConnectionError$/;

const TIMEOUT_PROVIDER_PATTERN = /^(?:timeout[_-]?error|request[_-]?timeout)$/i;
const QUOTA_PROVIDER_PATTERN =
  /^(?:insufficient[_-]?quota|quota[_-]?exceeded|throttling\.allocationquota)$/i;
const OVERLOADED_PROVIDER_PATTERN = /^(?:overloaded|overloaded[_-]?error)$/i;
const RATE_LIMIT_PROVIDER_PATTERN =
  /^(?:rate[_-]?limit(?:[_-]?(?:error|exceeded))?|too[_-]?many[_-]?requests)$/i;
const AUTH_PROVIDER_PATTERN =
  /^(?:invalid[_-]?api[_-]?key|authentication[_-]?error|unauthorized)$/i;
const PERMISSION_PROVIDER_PATTERN =
  /^(?:permission[_-]?error|model[._-]?access[_-]?denied|forbidden|access[_-]?denied)$/i;
const PAYMENT_PROVIDER_PATTERN =
  /^(?:billing[_-]?error|arrearage|payment[_-]?required)$/i;
const CONTENT_FILTER_PROVIDER_PATTERN =
  /^(?:response[_-]?data[_-]?inspection[_-]?failed|data[_-]?inspection[_-]?failed|content[_-]?filter(?:ed)?)$/i;
const CONTEXT_LENGTH_PROVIDER_PATTERN =
  /^(?:context[_-]?length[_-]?exceeded|request[_-]?too[_-]?large)$/i;
const NOT_FOUND_PROVIDER_PATTERN =
  /^(?:not[_-]?found[_-]?error|model[_-]?not[_-]?found)$/i;

function isHttpStatusCode(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  );
}

function hasErrorName(error: unknown, pattern: RegExp): boolean {
  let current: unknown = error;
  const seen = new Set<object>();
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) {
      return false;
    }
    if (seen.has(current)) {
      return false;
    }
    seen.add(current);
    const candidate = current as {
      name?: unknown;
      constructor?: { name?: unknown };
      cause?: unknown;
    };
    if (typeof candidate.name === 'string' && pattern.test(candidate.name)) {
      return true;
    }
    if (
      typeof candidate.constructor?.name === 'string' &&
      pattern.test(candidate.constructor.name)
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function collectProviderTokens(
  error: unknown,
  classifiedProviderCode?: string,
): string[] {
  const tokens: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) {
        tokens.push(trimmed);
      }
    }
  };

  add(classifiedProviderCode);

  const rateLimitDetails = getRateLimitErrorDetails(error);
  add(rateLimitDetails.providerCode);
  add(rateLimitDetails.providerType);

  if (typeof error === 'object' && error !== null) {
    const source = error as {
      code?: unknown;
      type?: unknown;
      error?: unknown;
    };
    add(source.code);
    add(source.type);
    if (typeof source.error === 'object' && source.error !== null) {
      const nested = source.error as { code?: unknown; type?: unknown };
      add(nested.code);
      add(nested.type);
    }
  }

  return tokens;
}

function matchesToken(tokens: readonly string[], pattern: RegExp): boolean {
  return tokens.some((token) => pattern.test(token));
}

function classifyInternal(
  error: unknown,
  context: ModelFailureReasonContext,
): ModelFailureReason {
  if (
    error instanceof InvalidStreamError ||
    hasErrorName(error, /^InvalidStreamError$/)
  ) {
    return MODEL_FAILURE_REASON_INVALID_RESPONSE;
  }

  const classification = classifyRetryError(error, {
    authType: context.authType,
  });
  const diagnostics = toRetryDiagnostics(classification);
  const statusCode =
    diagnostics.statusCode ??
    (isHttpStatusCode(context.statusCode) ? context.statusCode : undefined);

  if (diagnostics.reason === 'aborted') {
    return MODEL_FAILURE_REASON_CANCELLED;
  }

  const providerTokens = collectProviderTokens(
    error,
    classification.providerCode,
  );

  if (
    (diagnostics.transportCode !== undefined &&
      TIMEOUT_TRANSPORT_CODES.has(diagnostics.transportCode)) ||
    statusCode === 408 ||
    statusCode === 504 ||
    matchesToken(providerTokens, TIMEOUT_PROVIDER_PATTERN) ||
    ((statusCode === undefined || statusCode === 408 || statusCode === 504) &&
      hasErrorName(error, TIMEOUT_ERROR_NAME_PATTERN))
  ) {
    return MODEL_FAILURE_REASON_TIMEOUT;
  }

  if (
    diagnostics.reason === 'qwen-oauth-free-tier-quota' ||
    diagnostics.reason === 'allocated-quota-exceeded' ||
    isQuotaExhaustedError(error) ||
    matchesToken(providerTokens, QUOTA_PROVIDER_PATTERN)
  ) {
    return MODEL_FAILURE_REASON_QUOTA_EXCEEDED;
  }

  if (
    diagnostics.reason === 'transport-error' ||
    diagnostics.reason === 'network-error'
  ) {
    return MODEL_FAILURE_REASON_NETWORK_ERROR;
  }

  if (diagnostics.reason === 'empty-body-4xx') {
    return MODEL_FAILURE_REASON_INVALID_RESPONSE;
  }

  if (
    diagnostics.reason === 'capacity-overload' ||
    statusCode === 529 ||
    matchesToken(providerTokens, OVERLOADED_PROVIDER_PATTERN)
  ) {
    return MODEL_FAILURE_REASON_OVERLOADED;
  }

  if (statusCode === 503) {
    return MODEL_FAILURE_REASON_SERVICE_UNAVAILABLE;
  }

  if (
    diagnostics.reason === 'rate-limit' ||
    statusCode === 429 ||
    matchesToken(providerTokens, RATE_LIMIT_PROVIDER_PATTERN)
  ) {
    return MODEL_FAILURE_REASON_RATE_LIMITED;
  }

  if (
    statusCode === 401 ||
    matchesToken(providerTokens, AUTH_PROVIDER_PATTERN)
  ) {
    return MODEL_FAILURE_REASON_AUTHENTICATION_FAILED;
  }

  if (
    statusCode === 403 ||
    matchesToken(providerTokens, PERMISSION_PROVIDER_PATTERN)
  ) {
    return MODEL_FAILURE_REASON_PERMISSION_DENIED;
  }

  if (
    statusCode === 402 ||
    matchesToken(providerTokens, PAYMENT_PROVIDER_PATTERN)
  ) {
    return MODEL_FAILURE_REASON_PAYMENT_REQUIRED;
  }

  if (matchesToken(providerTokens, CONTENT_FILTER_PROVIDER_PATTERN)) {
    return MODEL_FAILURE_REASON_CONTENT_FILTERED;
  }

  if (
    statusCode === 413 ||
    matchesToken(providerTokens, CONTEXT_LENGTH_PROVIDER_PATTERN) ||
    ((statusCode === undefined ||
      statusCode === 400 ||
      statusCode === 413 ||
      statusCode === 422) &&
      isContextLengthExceededError(error))
  ) {
    return MODEL_FAILURE_REASON_CONTEXT_LENGTH_EXCEEDED;
  }

  if (
    statusCode === 404 ||
    matchesToken(providerTokens, NOT_FOUND_PROVIDER_PATTERN)
  ) {
    return MODEL_FAILURE_REASON_NOT_FOUND;
  }

  if (diagnostics.reason === 'upstream-model-output-error') {
    return MODEL_FAILURE_REASON_SERVER_ERROR;
  }

  if (
    diagnostics.reason === 'client-error' ||
    diagnostics.reason === 'permanent-provider-code' ||
    (statusCode !== undefined && statusCode >= 400 && statusCode < 500)
  ) {
    return MODEL_FAILURE_REASON_INVALID_REQUEST;
  }

  if (
    diagnostics.reason === 'server-error' ||
    diagnostics.reason === 'upstream-error-without-status' ||
    (statusCode !== undefined && statusCode >= 500 && statusCode < 600)
  ) {
    return MODEL_FAILURE_REASON_SERVER_ERROR;
  }

  if (hasErrorName(error, CONNECTION_ERROR_NAME_PATTERN)) {
    return MODEL_FAILURE_REASON_NETWORK_ERROR;
  }

  return MODEL_FAILURE_REASON_UNKNOWN;
}

/**
 * Classifies a model-attempt error into a closed, display-safe reason code.
 * Never throws and never echoes raw provider messages, keys, or arbitrary codes.
 */
export function classifyModelFailureReason(
  error: unknown,
  context: ModelFailureReasonContext = {},
): ModelFailureReason {
  try {
    return sanitizeModelFailureReason(classifyInternal(error, context));
  } catch {
    return MODEL_FAILURE_REASON_UNKNOWN;
  }
}
