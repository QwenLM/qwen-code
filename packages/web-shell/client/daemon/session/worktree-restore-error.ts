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

export function isWorktreeRestoreUnavailableError(error: unknown): boolean {
  return (
    error instanceof WorktreeSnapshotUnavailableError ||
    (error instanceof DaemonHttpError &&
      error.status === 409 &&
      isRecord(error.body) &&
      error.body['code'] === 'worktree_restore_unavailable')
  );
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

export function formatWorktreeRestoreFailure(
  t: Translator,
  error: unknown,
): string {
  if (isWorktreeRestoreUnavailableError(error)) {
    return t('worktreeRestore.unavailable');
  }
  if (
    error instanceof DaemonHttpError &&
    error.status === 503 &&
    isSystemOverloadedError(error)
  ) {
    return t('worktreeRestore.overloaded');
  }
  if (
    !(error instanceof DaemonHttpError) ||
    !isRecord(error.body) ||
    typeof error.body['code'] !== 'string'
  ) {
    return t('worktreeRestore.unknown');
  }
  const code = error.body['code'];
  switch (`${error.status}:${code}`) {
    case '409:worktree_restore_active':
    case '409:restore_in_progress':
    case '409:worktree_reset_active':
    case '409:session_archiving':
    case '409:session_retirement_fenced':
    case '404:session_closing':
      return t('worktreeRestore.busy');
    case '503:system_overloaded':
      return t('worktreeRestore.overloaded');
    case '400:unsupported_action':
    case '501:ssh_workspace_operation_unsupported':
      return t('worktreeRestore.unsupported');
    case '503:session_limit_exceeded':
    case '503:acp_child_capacity_exhausted':
      return t('worktreeRestore.capacity');
    case '403:untrusted_workspace':
      return t('worktreeRestore.untrusted');
    case '503:workspace_runtime_unavailable':
    case '503:runtime_still_starting':
    case '503:runtime_initialization_failed':
      return t('worktreeRestore.runtime');
    case '400:workspace_mismatch':
    case '404:workspace_not_found':
    case '409:session_workspace_conflict':
    case '500:ambiguous_session_owner':
    case '409:workspace_changed':
    case '409:session_cwd_changed':
    case '409:worktree_sidecar_foreign_workspace':
      return t('worktreeRestore.workspace');
    case '409:session_conflict':
    case '409:session_archived':
    case '404:session_not_found':
      return t('worktreeRestore.session');
    case '409:worktree_session_superseded':
      return t('worktreeRestore.superseded');
    case '409:worktree_checkout_missing':
      return t('worktreeRestore.checkout');
    case '409:worktree_marker_missing':
    case '409:worktree_reset_interrupted':
      return t('worktreeRestore.integrity');
  }
  return error.status === 409 && isWorktreeRestoreIntegrityCode(code)
    ? t('worktreeRestore.integrity')
    : t('worktreeRestore.unknown');
}

export function formatWorktreeRestoreIntegrityMessage(
  t: Translator,
  code: string,
): string | undefined {
  if (!isWorktreeRestoreIntegrityCode(code)) return undefined;
  return t(RESTORE_INTEGRITY_MESSAGE_KEYS[code]);
}
