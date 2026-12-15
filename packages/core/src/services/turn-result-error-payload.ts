/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  classifyRetryError,
  type RetryErrorClassificationContext,
} from '../utils/retryErrorClassification.js';

export const TURN_RESULT_ERROR_MESSAGE_MAX_CHARS = 4_096;
export const TURN_RESULT_ERROR_CODE_MAX_CHARS = 256;

export interface TurnResultErrorPayload {
  message: string;
  /** Whether an explicit Continue can retry this error after a session reload. */
  canManuallyRetry?: boolean;
  code?: string;
  messageTruncated?: boolean;
  codeTruncated?: boolean;
}

function readTurnResultErrorField(
  error: unknown,
  field:
    | 'message'
    | 'code'
    | 'rpcCode'
    | 'name'
    | 'type'
    | 'status'
    | 'statusCode',
): unknown {
  if (
    (typeof error !== 'object' || error === null) &&
    typeof error !== 'function'
  ) {
    return undefined;
  }
  try {
    return Reflect.get(error, field);
  } catch {
    return undefined;
  }
}

function truncateTurnResultErrorField(
  value: string,
  maxChars: number,
): { value: string; truncated: boolean } {
  return value.length > maxChars
    ? { value: value.slice(0, maxChars), truncated: true }
    : { value, truncated: false };
}

export function normalizeTurnResultError(
  error: unknown,
  recoveryContext?: RetryErrorClassificationContext,
): TurnResultErrorPayload {
  const rawMessage = readTurnResultErrorField(error, 'message');
  let message =
    typeof rawMessage === 'string' && rawMessage.length > 0
      ? rawMessage
      : undefined;
  if (message === undefined) {
    try {
      const converted = String(error);
      if (converted.length > 0) message = converted;
    } catch {
      // Use the stable fallback below.
    }
  }
  const boundedMessage = truncateTurnResultErrorField(
    message ?? 'Unknown error',
    TURN_RESULT_ERROR_MESSAGE_MAX_CHARS,
  );

  const status =
    readTurnResultErrorField(error, 'status') ??
    readTurnResultErrorField(error, 'statusCode');
  const rawCode =
    readTurnResultErrorField(error, 'code') ??
    readTurnResultErrorField(error, 'rpcCode') ??
    (readTurnResultErrorField(error, 'name') === 'InvalidStreamError' &&
    readTurnResultErrorField(error, 'type') === 'NO_RESPONSE_TEXT'
      ? 'NO_RESPONSE_TEXT'
      : undefined) ??
    (typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
      ? status
      : undefined);
  const code =
    typeof rawCode === 'string' && rawCode.length > 0
      ? rawCode
      : typeof rawCode === 'number'
        ? String(rawCode)
        : undefined;
  const boundedCode =
    code === undefined
      ? undefined
      : truncateTurnResultErrorField(code, TURN_RESULT_ERROR_CODE_MAX_CHARS);

  let canManuallyRetry: boolean | undefined;
  if (recoveryContext) {
    // Classify before reducing an SDK error to its bounded transcript fields.
    // Reading a provider error can throw (for example a hostile getter).
    try {
      const { diagnosis, reason } = classifyRetryError(error, recoveryContext);
      canManuallyRetry =
        diagnosis === 'retryable' ||
        reason === 'auth-error' ||
        reason === 'allocated-quota-exceeded' ||
        reason === 'qwen-oauth-free-tier-quota' ||
        (diagnosis === 'unknown' && code === undefined);
    } catch {
      canManuallyRetry = false;
    }
  }

  return {
    message: boundedMessage.value,
    ...(canManuallyRetry !== undefined ? { canManuallyRetry } : {}),
    ...(boundedMessage.truncated ? { messageTruncated: true } : {}),
    ...(boundedCode ? { code: boundedCode.value } : {}),
    ...(boundedCode?.truncated ? { codeTruncated: true } : {}),
  };
}

export function isTurnResultErrorPayload(
  error: unknown,
): error is TurnResultErrorPayload {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const fields = error as Record<string, unknown>;
  return (
    typeof fields['message'] === 'string' &&
    fields['message'].length > 0 &&
    fields['message'].length <= TURN_RESULT_ERROR_MESSAGE_MAX_CHARS &&
    (fields['code'] === undefined ||
      (typeof fields['code'] === 'string' &&
        fields['code'].length > 0 &&
        fields['code'].length <= TURN_RESULT_ERROR_CODE_MAX_CHARS)) &&
    (fields['messageTruncated'] === undefined ||
      typeof fields['messageTruncated'] === 'boolean') &&
    (fields['canManuallyRetry'] === undefined ||
      typeof fields['canManuallyRetry'] === 'boolean') &&
    (fields['codeTruncated'] === undefined ||
      typeof fields['codeTruncated'] === 'boolean')
  );
}
