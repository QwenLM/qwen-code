/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRecord } from './httpErrors.js';
import { isSessionDisconnectedError } from '../../utils/sessionErrors.js';

export type WorkflowStartError =
  | 'startFailed'
  | 'startInvalid'
  | 'startBusy'
  | 'startAccess'
  | 'startSession'
  | 'startUnsupported'
  | 'startTimeout'
  | 'startUnknown';

export class WorkflowStartUnsupportedError extends Error {}

export function classifyWorkflowStartError(error: unknown): WorkflowStartError {
  if (error instanceof WorkflowStartUnsupportedError) return 'startUnsupported';
  if (isSessionDisconnectedError(error)) return 'startSession';
  if (!isRecord(error)) return 'startUnknown';
  const { status, body: rawBody } = error;
  const body = isRecord(rawBody) ? rawBody : undefined;
  const data = body?.['data'];
  const code =
    body?.['code'] ?? (isRecord(data) ? data['errorKind'] : undefined);
  if (
    status === 504 ||
    status === 408 ||
    error['name'] === 'TimeoutError' ||
    (error instanceof Error &&
      /^Run saved workflow timed out after \d+ms$/.test(error.message))
  ) {
    return 'startTimeout';
  }
  if (status === 400 && code === 'workflow_invalid_params')
    return 'startInvalid';
  if (status === 401 || status === 403) return 'startAccess';
  if (
    status === 404 &&
    (code === 'session_not_found' || code === 'session_closing')
  )
    return 'startSession';
  if (
    (status === 409 && code === 'session_busy') ||
    (status === 503 &&
      (code === 'system_overloaded' || code === 'acp_child_capacity_exhausted'))
  ) {
    return 'startBusy';
  }
  return 'startUnknown';
}
