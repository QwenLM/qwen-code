/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getWorktreeRestoreIntegrityError,
  isWorktreeRestoreIntegrityCode,
  type WorktreeRestoreIntegrityCode,
} from './httpErrors.js';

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

export function formatWorktreeRestoreIntegrityMessage(
  t: Translator,
  code: string,
): string | undefined {
  if (!isWorktreeRestoreIntegrityCode(code)) return undefined;
  return t(RESTORE_INTEGRITY_MESSAGE_KEYS[code]);
}
