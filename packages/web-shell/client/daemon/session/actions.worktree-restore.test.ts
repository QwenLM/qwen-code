/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { describe, expect, it, vi } from 'vitest';
import { createActionsHarness } from '../../test/daemon-session-actions';

describe('createDaemonSessionActions — worktree restore integrity notices', () => {
  it('dispatches a structured error notice when load returns a typed restore-integrity 409', async () => {
    const addNotice = vi.fn((notice) => notice);
    const { actions, pendingSessionLoadRef } = createActionsHarness({
      connection: { status: 'connected', sessionId: 'session-a' },
      addNotice,
    });
    const load = actions.loadSession('session-b');
    const pending = pendingSessionLoadRef.current;
    pendingSessionLoadRef.current = undefined;
    clearTimeout(pending?.timeout);
    const error = new DaemonHttpError(
      409,
      {
        error:
          'The worktree checkout for session session-b is missing or inaccessible (.qwen/worktrees/task). Archive or delete the session, or recreate the worktree and try again.',
        code: 'worktree_checkout_missing',
        sessionId: 'session-b',
        path: '.qwen/worktrees/task',
      },
      'worktree checkout missing',
    );
    pending?.reject(error);

    await expect(load).rejects.toBe(error);
    expect(addNotice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: 'load_session',
        code: 'worktree_checkout_missing',
        severity: 'error',
      }),
    );
  });
});
