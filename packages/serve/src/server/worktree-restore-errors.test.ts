/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  formatSafeWorktreePath,
  WorktreeCheckoutMissingError,
  WorktreeRestoreIntegrityError,
  WorktreeSidecarForeignWorkspaceError,
  WorktreeSidecarMissingError,
} from './worktree-restore-errors.js';

describe('worktree restore integrity errors', () => {
  it('returns workspace-relative paths only when contained in a root', () => {
    expect(
      formatSafeWorktreePath('/work/repo/.qwen/worktrees/task', [
        '/work/repo/',
        '/work/repo/.qwen',
      ]),
    ).toBe('worktrees/task');
    expect(
      formatSafeWorktreePath('C:\\repo\\.qwen\\worktrees\\task', ['C:\\repo']),
    ).toBe('.qwen/worktrees/task');
    expect(formatSafeWorktreePath('/etc/passwd', ['/work/repo'])).toBe(
      undefined,
    );
    expect(formatSafeWorktreePath('/work/repo/../secret', ['/work/repo'])).toBe(
      undefined,
    );
    expect(formatSafeWorktreePath('/work/repo', ['/work/repo'])).toBe(
      undefined,
    );
  });

  it('keeps absolute paths off the error and exposes session, code, and safe path', () => {
    const checkout = new WorktreeCheckoutMissingError(
      'session-1',
      '.qwen/worktrees/task',
    );
    expect(checkout).toBeInstanceOf(WorktreeRestoreIntegrityError);
    expect(checkout.code).toBe('worktree_checkout_missing');
    expect(checkout.sessionId).toBe('session-1');
    expect(checkout.path).toBe('.qwen/worktrees/task');
    expect(checkout.message).toContain('session-1');
    expect(checkout.message).toContain('.qwen/worktrees/task');
    expect(checkout.message).toContain('Archive or delete the session');
    expect(checkout.message).not.toContain('/work/repo');

    const sidecarMissing = new WorktreeSidecarMissingError('session-2');
    expect(sidecarMissing.code).toBe('worktree_sidecar_missing');
    expect(sidecarMissing.path).toBeUndefined();
    expect(sidecarMissing.message).not.toContain('(');

    const foreign = new WorktreeSidecarForeignWorkspaceError('session-3');
    expect(foreign.code).toBe('worktree_sidecar_foreign_workspace');
    expect(foreign.message).toContain('another workspace');
  });
});
