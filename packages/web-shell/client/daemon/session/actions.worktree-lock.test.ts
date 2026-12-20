/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import { createActionsHarness } from '../../test/daemon-session-actions';

describe('createDaemonSessionActions — worktree_git_locked notices', () => {
  it('dispatches structured error for stale lock and warning for live lock on createSession 409', async () => {
    const staleAddNotice = vi.fn((notice) => notice);
    const staleError = new DaemonHttpError(
      409,
      {
        error: 'Git index lock (.git/index.lock, 3h old) appears to be stale',
        code: 'worktree_git_locked',
        stale: true,
        lockPath: '.git/index.lock',
        ageMs: 3 * 3_600_000,
      },
      'Git index lock (.git/index.lock, 3h old) appears to be stale',
    );
    const staleHarness = createActionsHarness({
      addNotice: staleAddNotice,
      createDetachedSession: vi.fn(async () => {
        throw staleError;
      }),
    });
    await expect(staleHarness.actions.createSession()).rejects.toBe(staleError);
    expect(staleAddNotice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: 'create_session',
        code: 'worktree_git_locked',
        severity: 'error',
        gitLock: {
          stale: true,
          lockPath: '.git/index.lock',
          ageMs: 3 * 3_600_000,
        },
      }),
    );

    const liveAddNotice = vi.fn((notice) => notice);
    const liveError = new DaemonHttpError(
      409,
      {
        error: 'Git index lock (.git/index.lock) is currently held',
        code: 'worktree_git_locked',
        stale: false,
        lockPath: '.git/index.lock',
        ageMs: 2_000,
      },
      'Git index lock (.git/index.lock) is currently held',
    );
    const liveHarness = createActionsHarness({
      addNotice: liveAddNotice,
      createDetachedSession: vi.fn(async () => {
        throw liveError;
      }),
    });
    await expect(liveHarness.actions.createSession()).rejects.toBe(liveError);
    expect(liveAddNotice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: 'create_session',
        code: 'worktree_git_locked',
        severity: 'warning',
        gitLock: {
          stale: false,
          lockPath: '.git/index.lock',
          ageMs: 2_000,
        },
      }),
    );
  });
});
