/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { MISSING_SESSION_HTTP_STATUSES } from './status.js';

export function extractHttpStatus(error: unknown): number | undefined {
  if (error instanceof DaemonHttpError) return error.status;
  if (isRecord(error) && typeof error['status'] === 'number') {
    return error['status'];
  }
  return undefined;
}

export function isInvalidClientIdError(error: unknown): boolean {
  return (
    error instanceof DaemonHttpError &&
    error.status === 400 &&
    isRecord(error.body) &&
    error.body['code'] === 'invalid_client_id'
  );
}

export function isAcpChildCapacityError(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || !isRecord(error.body))
    return false;
  const body = error.body;
  const data = isRecord(body['data']) ? body['data'] : undefined;
  const capacity = isRecord(body['capacity']) ? body['capacity'] : undefined;
  const rpcCapacity = isRecord(data?.['capacity'])
    ? data['capacity']
    : undefined;
  return [
    body['code'],
    data?.['errorKind'],
    data?.['code'],
    capacity?.['code'],
    rpcCapacity?.['code'],
  ].includes('acp_child_capacity_exhausted');
}

export function isModelAuthRequired(error: unknown): boolean {
  return (
    error instanceof DaemonHttpError &&
    error.status === 500 &&
    isRecord(error.body) &&
    error.body['code'] === -32000 &&
    typeof error.body['error'] === 'string' &&
    error.body['error'].endsWith(
      'Use /auth to sign in or configure a model first.',
    ) &&
    isRecord(error.body['data']) &&
    Array.isArray(error.body['data']['authMethods'])
  );
}

export function isSessionLimitExceededError(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || !isRecord(error.body))
    return false;
  const body = error.body;
  const data = isRecord(body['data']) ? body['data'] : undefined;
  return [body['code'], data?.['errorKind'], data?.['code']].includes(
    'session_limit_exceeded',
  );
}

export function isSystemOverloadedError(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || !isRecord(error.body))
    return false;
  const body = error.body;
  const data = isRecord(body['data']) ? body['data'] : undefined;
  return [body['code'], data?.['errorKind'], data?.['code']].includes(
    'system_overloaded',
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRecoverableAcpCapacityError(error: unknown): boolean {
  if (
    !isAcpChildCapacityError(error) ||
    !(error instanceof DaemonHttpError) ||
    !isRecord(error.body)
  )
    return false;
  const body = error.body;
  const payload = isRecord(body['data']) ? body['data'] : body;
  const code =
    typeof body['code'] === 'string'
      ? body['code']
      : (payload['errorKind'] ?? payload['code']);
  return (
    code === 'acp_child_capacity_exhausted' ||
    (code === 'standalone_creation_rolled_back' &&
      payload['retryable'] === true)
  );
}

// Cap the daemon-advertised restore retry delay: an unbounded value overflows
// setTimeout's 2^31-1 ms limit (firing instantly, retry storm) or leaves the
// UI stuck connecting for hours.
const RESTORE_IN_PROGRESS_RETRY_MAX_MS = 60_000;

/**
 * Subset of TERMINAL_SESSION_HTTP_STATUSES that represent **credential
 * failures** (vs session-not-found 404/410). Auth failures should NOT enter
 * the reconnect loop even when `autoReconnect: true` — retrying with the
 * same bad token loops forever, hammering the server with bad credentials
 * and risking transcript wipes if reconnect later attaches a different
 * session and hits the sessionId-change `store.reset()` branch.
 *
 * 404/410 (session-not-found) leave the requested session disconnected instead
 * of silently creating a replacement empty session.
 *
 * Most 413 responses will not resolve on their own; blindly retrying loops
 * forever, clears the visible error, and repeatedly cold-spawn ACP
 * workers. An explicitly retryable memory-pressure error is the exception:
 * reopening after the daemon has headroom is safe, while the deterministic
 * oversized-input cases remain terminal.
 */
export const AUTH_FAILURE_HTTP_STATUSES = new Set([401, 403]);
const TERMINAL_SESSION_HTTP_STATUSES = new Set([
  ...AUTH_FAILURE_HTTP_STATUSES,
  ...MISSING_SESSION_HTTP_STATUSES,
  413,
]);

export function isRetryablePayloadTooLargeHttpError(error: unknown): boolean {
  const status = extractHttpStatus(error);
  return (
    status === 413 &&
    error instanceof DaemonHttpError &&
    isRecord(error.body) &&
    error.body['retryable'] === true
  );
}

export function isTerminalSessionHttpError(error: unknown): boolean {
  if (
    isSessionArchivedHttpError(error) ||
    isWorkspaceChangedHttpError(error) ||
    getWorktreeRestoreIntegrityError(error)
  ) {
    return true;
  }
  if (isRetryablePayloadTooLargeHttpError(error)) return false;
  const status = extractHttpStatus(error);
  return status !== undefined && TERMINAL_SESSION_HTTP_STATUSES.has(status);
}

function conflictCode(error: unknown): unknown {
  if (!(error instanceof DaemonHttpError) || error.status !== 409) return;
  return isRecord(error.body) ? error.body['code'] : undefined;
}

/**
 * The daemon answers 409 `{ code: 'session_archived' }` for every active-route
 * load/resume/attach of an archived session. A plain 409 (for example a
 * session-writer conflict) stays retriable: that conflict can clear on its own.
 * An archived session will not, so retrying loops forever on an empty
 * transcript — treat the error as terminal and park with a visible error
 * instead of reconnecting.
 */
export function isSessionArchivedHttpError(error: unknown): boolean {
  return conflictCode(error) === 'session_archived';
}

/** The workspace was registered again; the expected generation never returns. */
export function isWorkspaceChangedHttpError(error: unknown): boolean {
  return conflictCode(error) === 'workspace_changed';
}

export function isAuthFailureHttpError(error: unknown): boolean {
  const status = extractHttpStatus(error);
  return status !== undefined && AUTH_FAILURE_HTTP_STATUSES.has(status);
}

export function isClosingSessionLoadError(
  error: unknown,
  allowLegacyMessage = false,
): boolean {
  if (!(error instanceof DaemonHttpError) || error.status !== 404) return false;
  const body = isRecord(error.body) ? error.body : undefined;
  return (
    body?.['code'] === 'session_closing' ||
    (allowLegacyMessage &&
      typeof body?.['error'] === 'string' &&
      body['error'].endsWith(
        'The session is closing; retry after close completes',
      ))
  );
}

export function isRestoreInProgressLoadError(
  error: unknown,
): error is DaemonHttpError {
  if (!(error instanceof DaemonHttpError) || error.status !== 409) return false;
  const body = isRecord(error.body) ? error.body : undefined;
  return body?.['code'] === 'restore_in_progress';
}

export type WorktreeRestoreIntegrityCode =
  | 'worktree_checkout_missing'
  | 'worktree_sidecar_missing'
  | 'worktree_sidecar_foreign_workspace'
  | 'worktree_sidecar_invalid'
  | 'worktree_sidecar_path_invalid'
  | 'worktree_marker_invalid';

const WORKTREE_RESTORE_INTEGRITY_CODES: readonly WorktreeRestoreIntegrityCode[] =
  [
    'worktree_checkout_missing',
    'worktree_sidecar_missing',
    'worktree_sidecar_foreign_workspace',
    'worktree_sidecar_invalid',
    'worktree_sidecar_path_invalid',
    'worktree_marker_invalid',
  ];

export function isWorktreeRestoreIntegrityCode(
  code: string,
): code is WorktreeRestoreIntegrityCode {
  return WORKTREE_RESTORE_INTEGRITY_CODES.includes(
    code as WorktreeRestoreIntegrityCode,
  );
}

export interface WorktreeRestoreIntegrityErrorDetails {
  code: WorktreeRestoreIntegrityCode;
  sessionId?: string;
  path?: string;
}

export function getWorktreeRestoreIntegrityError(
  error: unknown,
): WorktreeRestoreIntegrityErrorDetails | undefined {
  if (!(error instanceof DaemonHttpError) || error.status !== 409) {
    return undefined;
  }
  const body = isRecord(error.body) ? error.body : undefined;
  const code = body?.['code'];
  if (typeof code !== 'string' || !isWorktreeRestoreIntegrityCode(code)) {
    return undefined;
  }
  const sessionId = body?.['sessionId'];
  const path = body?.['path'];
  return {
    code,
    ...(typeof sessionId === 'string' && sessionId.length > 0
      ? { sessionId }
      : {}),
    ...(typeof path === 'string' && path.length > 0 ? { path } : {}),
  };
}

export interface WorktreeGitLockedErrorDetails {
  stale: boolean;
  lockPath: string;
  ageMs?: number;
}

export function getWorktreeGitLockedError(
  error: unknown,
): WorktreeGitLockedErrorDetails | undefined {
  if (!(error instanceof DaemonHttpError) || error.status !== 409) {
    return undefined;
  }
  const body = isRecord(error.body) ? error.body : undefined;
  if (body?.['code'] !== 'worktree_git_locked') return undefined;
  const rawLockPath =
    typeof body['lockPath'] === 'string' && body['lockPath'].trim().length > 0
      ? body['lockPath'].trim()
      : '.git/index.lock';
  const rawAgeMs = body['ageMs'];
  const ageMs =
    typeof rawAgeMs === 'number' && Number.isFinite(rawAgeMs) && rawAgeMs >= 0
      ? Math.floor(rawAgeMs)
      : undefined;
  return {
    stale: body['stale'] === true,
    lockPath: rawLockPath,
    ...(ageMs !== undefined ? { ageMs } : {}),
  };
}

export function getRestoreInProgressRetryDelayMs(
  error: unknown,
): number | undefined {
  if (!isRestoreInProgressLoadError(error)) return undefined;
  const body = isRecord(error.body) ? error.body : undefined;
  if (
    body?.['retryable'] !== true ||
    body['reason'] === 'awaiting_abandoned_cleanup'
  ) {
    return undefined;
  }
  const retryAfterSeconds = body['retryAfterSeconds'];
  return typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
    ? Math.min(
        Math.ceil(retryAfterSeconds * 1000),
        RESTORE_IN_PROGRESS_RETRY_MAX_MS,
      )
    : 5000;
}
