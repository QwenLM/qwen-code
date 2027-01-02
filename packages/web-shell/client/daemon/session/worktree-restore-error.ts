/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  isRecord,
  isSystemOverloadedError,
  getWorktreeRestoreIntegrityError,
  isWorktreeRestoreIntegrityCode,
  type WorktreeRestoreIntegrityCode,
} from './httpErrors.js';

export class WorktreeSnapshotUnavailableError extends Error {
  constructor() {
    super('Worktree snapshot unavailable');
    this.name = 'WorktreeSnapshotUnavailableError';
  }
}

const RETRYABLE_RESTORE_ERRORS = new Set([
  '409:worktree_restore_unavailable',
  '409:worktree_restore_active',
  '409:restore_in_progress',
  '409:worktree_reset_active',
  '409:session_archiving',
  '409:session_retirement_fenced',
  '404:session_closing',
  '503:system_overloaded',
  '503:session_limit_exceeded',
  '503:acp_child_capacity_exhausted',
  '503:workspace_runtime_unavailable',
  '503:runtime_still_starting',
  '503:runtime_initialization_failed',
]);

const PERMANENT_RESTORE_ERRORS = new Set([
  '400:unsupported_action',
  '501:ssh_workspace_operation_unsupported',
  '403:untrusted_workspace',
  '400:workspace_mismatch',
  '404:workspace_not_found',
  '409:session_workspace_conflict',
  '500:ambiguous_session_owner',
  '409:workspace_changed',
  '409:session_cwd_changed',
  '409:worktree_sidecar_foreign_workspace',
  '409:session_conflict',
  '409:session_archived',
  '404:session_not_found',
  '409:worktree_session_superseded',
  '409:worktree_checkout_missing',
  '409:worktree_marker_missing',
  '409:worktree_reset_interrupted',
  '409:worktree_sidecar_missing',
  '409:worktree_sidecar_invalid',
  '409:worktree_sidecar_path_invalid',
  '409:worktree_marker_invalid',
]);

export function isRetryableWorktreeRestoreFailure(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError)) return true;
  if (error.status === 503 && isSystemOverloadedError(error)) return true;
  if (!isRecord(error.body) || typeof error.body['code'] !== 'string') {
    return error.status >= 500;
  }
  const key = `${error.status}:${error.body['code']}`;
  if (RETRYABLE_RESTORE_ERRORS.has(key)) return true;
  if (PERMANENT_RESTORE_ERRORS.has(key)) return false;
  return error.status >= 500;
}

const RESTORE_INTEGRITY_MESSAGE_KEYS: Record<
  WorktreeRestoreIntegrityCode,
  string
> = {
  worktree_checkout_missing: 'daemon.worktree.restoreCheckoutMissing',
  worktree_sidecar_missing: 'daemon.worktree.restoreSidecarMissing',
  worktree_sidecar_foreign_workspace:
    'daemon.worktree.restoreSidecarForeignWorkspace',
  worktree_sidecar_invalid: 'daemon.worktree.restoreInvalid',
  worktree_sidecar_path_invalid: 'daemon.worktree.restoreInvalid',
  worktree_marker_invalid: 'daemon.worktree.restoreInvalid',
};

export function buildWorktreeRestoreIntegrityNoticeOverride(error: unknown):
  | {
      severity: 'error';
      code: WorktreeRestoreIntegrityCode;
    }
  | undefined {
  const details = getWorktreeRestoreIntegrityError(error);
  if (!details) return undefined;
  return { severity: 'error', code: details.code };
}

type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function worktreeRestoreFailureKey(error: unknown): string {
  if (error instanceof WorktreeSnapshotUnavailableError) {
    return 'worktreeRestore.unavailable';
  }
  if (
    error instanceof DaemonHttpError &&
    error.status === 503 &&
    isSystemOverloadedError(error)
  ) {
    return 'worktreeRestore.overloaded';
  }
  if (
    !(error instanceof DaemonHttpError) ||
    !isRecord(error.body) ||
    typeof error.body['code'] !== 'string'
  ) {
    return 'worktreeRestore.unknown';
  }
  const code = error.body['code'];
  switch (`${error.status}:${code}`) {
    case '409:worktree_restore_unavailable':
      return 'worktreeRestore.unavailable';
    case '409:worktree_restore_active':
    case '409:restore_in_progress':
    case '409:worktree_reset_active':
    case '409:session_archiving':
    case '409:session_retirement_fenced':
    case '404:session_closing':
      return 'worktreeRestore.busy';
    case '503:system_overloaded':
      return 'worktreeRestore.overloaded';
    case '400:unsupported_action':
    case '501:ssh_workspace_operation_unsupported':
      return 'worktreeRestore.unsupported';
    case '503:session_limit_exceeded':
    case '503:acp_child_capacity_exhausted':
      return 'worktreeRestore.capacity';
    case '403:untrusted_workspace':
      return 'worktreeRestore.untrusted';
    case '503:workspace_runtime_unavailable':
    case '503:runtime_still_starting':
    case '503:runtime_initialization_failed':
      return 'worktreeRestore.runtime';
    case '400:workspace_mismatch':
    case '404:workspace_not_found':
    case '409:session_workspace_conflict':
    case '500:ambiguous_session_owner':
    case '409:workspace_changed':
    case '409:session_cwd_changed':
    case '409:worktree_sidecar_foreign_workspace':
      return 'worktreeRestore.workspace';
    case '409:session_conflict':
    case '409:session_archived':
    case '404:session_not_found':
      return 'worktreeRestore.session';
    case '409:worktree_session_superseded':
      return 'worktreeRestore.superseded';
    case '409:worktree_checkout_missing':
      return 'worktreeRestore.checkout';
    case '409:worktree_marker_missing':
    case '409:worktree_reset_interrupted':
      return 'worktreeRestore.integrity';
  }
  return error.status === 409 && isWorktreeRestoreIntegrityCode(code)
    ? 'worktreeRestore.integrity'
    : 'worktreeRestore.unknown';
}

export function formatWorktreeRestoreFailure(
  t: Translator,
  error: unknown,
): string {
  return t(worktreeRestoreFailureKey(error));
}

export function formatWorktreeRestoreIntegrityMessage(
  t: Translator,
  code: string,
): string | undefined {
  if (!isWorktreeRestoreIntegrityCode(code)) return undefined;
  return t(RESTORE_INTEGRITY_MESSAGE_KEYS[code]);
}
