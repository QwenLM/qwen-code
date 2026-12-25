/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonLogger } from '../daemon-logger.js';
import { sendTypedWorktreeCreateError } from './session-worktree-create-error.js';

function createMockResponse() {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  return {
    res: { status } as unknown as Response,
    status,
    json,
  };
}

describe('sendTypedWorktreeCreateError', () => {
  it('maps invalid_worktree_root to 400 with optional sessionId', () => {
    const { res, status, json } = createMockResponse();
    const handled = sendTypedWorktreeCreateError(
      res,
      { code: 'invalid_worktree_root', error: 'Outside repo' },
      {
        route: 'POST /session/:id/worktree-handoff',
        workspaceCwd: '/ws/app',
        slug: 'wt-1',
        sessionId: 'sess-1',
      },
    );
    expect(handled).toBe(true);
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'Outside repo',
      code: 'invalid_worktree_root',
      sessionId: 'sess-1',
    });
  });

  it('maps worktree_merge_in_progress to 409', () => {
    const { res, status, json } = createMockResponse();
    const handled = sendTypedWorktreeCreateError(
      res,
      { code: 'worktree_merge_in_progress', error: 'Merge active' },
      {
        route: 'POST /session',
        workspaceCwd: '/ws/app',
        slug: 'wt-1',
      },
    );
    expect(handled).toBe(true);
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({
      error: 'Merge active',
      code: 'worktree_merge_in_progress',
    });
  });

  it('maps stale worktree_git_locked to 409, redacts host paths on the wire, and logs full path server-side', () => {
    const { res, status, json } = createMockResponse();
    const warn = vi.fn();
    const daemonLog = { warn } as unknown as DaemonLogger;
    const absolutePath = '/Users/secret/private-repo/.git/index.lock';

    const handled = sendTypedWorktreeCreateError(
      res,
      {
        code: 'worktree_git_locked',
        error: `Raw leak ${absolutePath}`,
        gitLock: {
          lockPath: absolutePath,
          absoluteLockPath: absolutePath,
          stale: true,
          ageMs: 3_600_000,
        },
      },
      {
        daemonLog,
        route: 'POST /session',
        workspaceCwd: '/Users/secret/private-repo',
        slug: 'wt-1',
      },
    );

    expect(handled).toBe(true);
    expect(status).toHaveBeenCalledWith(409);
    const payload = json.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      code: 'worktree_git_locked',
      stale: true,
      lockPath: '.git/index.lock',
      ageMs: 3_600_000,
    });
    expect(String(payload['error'])).not.toContain('/Users/secret');
    expect(String(payload['error'])).toContain('.git/index.lock');
    expect(String(payload['error'])).toContain('remove the lock file');

    expect(warn).toHaveBeenCalledWith(
      'worktree creation blocked by git index lock',
      expect.objectContaining({
        route: 'POST /session',
        code: 'worktree_git_locked',
        stale: true,
        lockPath: absolutePath,
        ageMs: 3_600_000,
      }),
    );
  });

  it('maps live worktree_git_locked to 409 with wait-and-retry guidance and sessionId on handoff', () => {
    const { res, status, json } = createMockResponse();
    const handled = sendTypedWorktreeCreateError(
      res,
      {
        code: 'worktree_git_locked',
        gitLock: {
          lockPath: '.git/worktrees/feat/index.lock',
          stale: false,
          ageMs: 1_500,
        },
      },
      {
        route: 'POST /session/:id/worktree-handoff',
        workspaceCwd: '/ws/app',
        slug: 'wt-2',
        sessionId: 'sess-2',
      },
    );
    expect(handled).toBe(true);
    expect(status).toHaveBeenCalledWith(409);
    const payload = json.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      code: 'worktree_git_locked',
      stale: false,
      lockPath: '.git/worktrees/feat/index.lock',
      ageMs: 1_500,
      sessionId: 'sess-2',
    });
    expect(String(payload['error'])).toContain('Wait for it to finish');
  });

  it('uses an honest daemon-log locator when lockPath collapses to bare index.lock (R1-9)', () => {
    const { res, status, json } = createMockResponse();
    const absBareLock = '/srv/bare.git/worktrees/feat/index.lock';
    const handled = sendTypedWorktreeCreateError(
      res,
      {
        code: 'worktree_git_locked',
        error: 'Git index lock (index.lock) appears to be stale.',
        gitLock: {
          lockPath: 'index.lock',
          absoluteLockPath: absBareLock,
          stale: true,
          ageMs: 2 * 3_600_000,
        },
      },
      {
        route: 'POST /session',
        workspaceCwd: '/srv/worktrees/feat',
        slug: 'wt-bare',
      },
    );
    expect(handled).toBe(true);
    expect(status).toHaveBeenCalledWith(409);
    const payload = json.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      code: 'worktree_git_locked',
      stale: true,
      lockPath: 'index.lock',
    });
    expect(String(payload['error'])).toContain(
      'index.lock (see daemon log for full path)',
    );
    expect(JSON.stringify(payload)).not.toContain('/srv/bare.git');
  });

  it('returns false for untyped errors so callers fall through to 500', () => {
    const { res, status } = createMockResponse();
    const handled = sendTypedWorktreeCreateError(
      res,
      { error: 'Unexpected git failure' },
      {
        route: 'POST /session',
        workspaceCwd: '/ws/app',
        slug: 'wt-3',
      },
    );
    expect(handled).toBe(false);
    expect(status).not.toHaveBeenCalled();
  });
});
