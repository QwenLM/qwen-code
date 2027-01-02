/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RestrictedTurnFailureCode } from './families/turn-control.js';

function readNumericStatus(error: unknown, depth = 0): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const obj = error as Record<string, unknown>;
  for (const key of ['status', 'statusCode']) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isInteger(val)) return val;
  }
  const code = obj['code'];
  if (
    typeof code === 'number' &&
    Number.isInteger(code) &&
    code >= 400 &&
    code <= 599
  ) {
    return code;
  }
  const data = obj['data'];
  if (data && typeof data === 'object') {
    const dataObj = data as Record<string, unknown>;
    for (const key of ['status', 'statusCode']) {
      const val = dataObj[key];
      if (
        typeof val === 'number' &&
        Number.isInteger(val) &&
        val >= 400 &&
        val <= 599
      ) {
        return val;
      }
    }
    if (typeof dataObj['details'] === 'string') {
      const match = /^\s*(?:HTTP\s+)?(\d{3})\b/i.exec(dataObj['details']);
      const parsed = match ? Number(match[1]) : undefined;
      if (parsed !== undefined && parsed >= 400 && parsed <= 599) {
        return parsed;
      }
    }
  }
  const response = obj['response'];
  if (response && typeof response === 'object') {
    const status = (response as Record<string, unknown>)['status'];
    if (typeof status === 'number' && Number.isInteger(status)) return status;
  }
  if (obj['cause'] && depth < 3)
    return readNumericStatus(obj['cause'], depth + 1);
  return undefined;
}

function readErrorKindOrCode(error: unknown, depth = 0): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const obj = error as Record<string, unknown>;
  const data = obj['data'];
  if (data && typeof data === 'object') {
    const dataObj = data as Record<string, unknown>;
    if (typeof dataObj['errorKind'] === 'string') return dataObj['errorKind'];
    if (typeof dataObj['code'] === 'string') return dataObj['code'];
  }
  if (typeof obj['errorKind'] === 'string') return obj['errorKind'];
  if (typeof obj['code'] === 'string') return obj['code'];
  if (obj['cause'] && depth < 3)
    return readErrorKindOrCode(obj['cause'], depth + 1);
  return undefined;
}

function readErrorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (error && typeof error === 'object') {
    const name = (error as Record<string, unknown>)['name'];
    if (typeof name === 'string') return name;
  }
  return '';
}

function collectErrorText(error: unknown, depth = 0): string {
  if (depth > 3 || error === undefined || error === null) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error || typeof error === 'object') {
    const obj = error as unknown as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof obj['message'] === 'string') parts.push(obj['message']);
    const data = obj['data'];
    if (typeof data === 'string') {
      parts.push(data);
    } else if (data && typeof data === 'object') {
      const dataObj = data as Record<string, unknown>;
      for (const key of ['details', 'message', 'description', 'reason']) {
        if (typeof dataObj[key] === 'string') parts.push(dataObj[key]);
      }
    }
    const causeText = collectErrorText(obj['cause'], depth + 1);
    if (causeText) parts.push(causeText);
    return parts.join(' ');
  }
  return '';
}

const NON_RETRYABLE_ERROR_NAMES = new Set([
  'AbortError',
  'TurnModelOverrideRestoreError',
  'WorkspaceGenerationClosedError',
  'DaemonDrainingError',
  'PromptQueueFullError',
  'InvalidClientIdError',
  'SessionNotFoundError',
  'SessionBusyError',
  'SessionClosedError',
]);

const NON_RETRYABLE_CODES = new Set([
  'abort_err',
  'workspace_generation_closed',
  'daemon_draining',
  'prompt_queue_full',
  'prompt_deadline_exceeded',
  'workspace_change_in_progress',
  'session_busy',
  'session_closed',
  'session_not_found',
]);

const QUOTA_RE =
  /insufficient[_ ]quota|\bquota[_ ]?(?:exceeded|exhausted|limit)\b|allocationquota|exceeded your current quota|billing[_ ]?(hard[_ ]?limit|not[_ ]?active)|out of (credits|quota)|credit balance|token[_ ]?plan.*quota|额度/i;
const RATE_LIMIT_RE =
  /\bhttp\s*429\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|\b429\s+too\s+many\s+requests\b|rate[_ -]?limit|too many requests|throttl(ed|ing)|requests per minute|\brpm\b|\btpm\b|concurrency limit/i;
const CONFIG_INVALID_RE =
  /model_not_found|\bunknown model\b|\bno such model\b|unknown or stale model route|invalid[_ ]api[_ ]key|invalidapi[_ ]?key|incorrect[_ ]api[_ ]key|authentication[_ ]?(failed|error)|unauthorized|not authorized|forbidden|permission[_ ]denied|access denied|authType cannot be determined|\bnot registered\b|\bnot configured\b|restricted by policy|\bthe model\b[\s\S]{0,80}\b(?:does not exist|not found)\b|\bhttp\s*(401|403|404)\b|\bstatus(?:\s+code)?\s*[:=]?\s*(401|403|404)\b|(?:^|\s)404\s+not\s+found\b/i;
const CONTEXT_INCOMPATIBLE_RE =
  /reasoning effort cannot be applied|reasoning is not supported|reasoning selection was not applied|unknown reasoning effort|unsupported reasoning effort|context[_ ]length[_ ]exceeded|maximum context length/i;
const SERVICE_UNAVAILABLE_RE =
  /\bhttp\s*(500|502|503|504|529)\b|\bstatus(?:\s+code)?\s*[:=]?\s*(500|502|503|504|529)\b|service[_ ]?unavailable|overloaded|temporarily unavailable|bad gateway|gateway timeout|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i;

export function classifyRestrictedTurnFailure(
  error: unknown,
): RestrictedTurnFailureCode | undefined {
  const name = readErrorName(error);
  const code = readErrorKindOrCode(error)?.toLowerCase();
  if (
    NON_RETRYABLE_ERROR_NAMES.has(name) ||
    (code !== undefined && NON_RETRYABLE_CODES.has(code))
  ) {
    return undefined;
  }

  const status = readNumericStatus(error);
  const text = collectErrorText(error);

  if (code === 'model_context_incompatible' || code === 'context_incompatible')
    return 'context_incompatible';
  if (
    code === 'model_config_invalid' ||
    code === 'config_invalid' ||
    code === 'auth_type_enforced'
  ) {
    return 'config_invalid';
  }
  if (code === 'quota') return 'quota';
  if (code === 'rate_limit') return 'rate_limit';
  if (code === 'service_unavailable') return 'service_unavailable';

  // Structured status/code signals outrank provider prose. Quota exhaustion
  // still wins over generic 429 rate-limit signals when structurally encoded.
  if (
    status === 402 ||
    code === 'insufficient_quota' ||
    code === 'quota_exceeded' ||
    code === 'billing_hard_limit_reached' ||
    code === 'throttling.allocationquota'
  ) {
    return 'quota';
  }

  if (
    status === 401 ||
    status === 403 ||
    status === 404 ||
    code === 'model_not_found' ||
    code === 'invalid_api_key' ||
    code === 'authentication_error' ||
    code === 'permission_error'
  ) {
    return 'config_invalid';
  }

  if (code === 'rate_limit_exceeded' || code === 'too_many_requests') {
    return 'rate_limit';
  }

  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529 ||
    code === 'overloaded' ||
    code === 'econnrefused' ||
    code === 'econnreset' ||
    code === 'etimedout' ||
    code === 'enotfound' ||
    code === 'eai_again'
  ) {
    return 'service_unavailable';
  }

  if (status === 429) {
    return QUOTA_RE.test(text) ? 'quota' : 'rate_limit';
  }

  if (CONFIG_INVALID_RE.test(text)) {
    return 'config_invalid';
  }

  if (QUOTA_RE.test(text)) {
    return 'quota';
  }

  if (CONTEXT_INCOMPATIBLE_RE.test(text)) {
    return 'context_incompatible';
  }

  if (RATE_LIMIT_RE.test(text)) {
    return 'rate_limit';
  }

  if (SERVICE_UNAVAILABLE_RE.test(text)) {
    return 'service_unavailable';
  }

  return undefined;
}
