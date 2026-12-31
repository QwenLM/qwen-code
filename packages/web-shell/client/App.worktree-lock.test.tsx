/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

describe('App — worktree_git_locked toast surfacing', () => {
  it('surfaces localized actionable toasts from the production notice effect for stale and live locks (R1-4)', async () => {
    const onToast = vi.fn();
    testState.notices = [
      {
        id: 'notice-stale-lock',
        severity: 'error',
        category: 'user_action',
        operation: 'create_session',
        code: 'worktree_git_locked',
        message: 'Create session failed: raw server English message',
        gitLock: {
          stale: true,
          lockPath: '.git/worktrees/wt/index.lock',
          ageMs: 3 * 3_600_000,
        },
        createdAt: Date.now(),
      },
      {
        id: 'notice-live-lock',
        severity: 'warning',
        category: 'user_action',
        operation: 'create_session',
        code: 'worktree_git_locked',
        message: 'Create session failed: raw server English live message',
        gitLock: {
          stale: false,
          lockPath: '.git/index.lock',
          ageMs: 2_000,
        },
        createdAt: Date.now() + 1,
      },
    ];

    renderApp({ language: 'zh-CN', onToast });
    await flush();

    expect(onToast).toHaveBeenCalledWith(
      'error',
      'git 锁文件（.git/worktrees/wt/index.lock，已存在 3h）疑似已过期并阻塞了 worktree 创建。请确认没有 git 进程或其他工具正在使用它，再删除该锁文件并重试。',
    );
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      '另一个 git 操作正在锁定 .git/index.lock。请等待其完成后重试。',
    );
  });

  it('surfaces localized actionable toasts from reportError while preserving the draft', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'Git index lock (.git/index.lock, 3h old) appears to be stale',
          code: 'worktree_git_locked',
          stale: true,
          lockPath: '.git/index.lock',
          ageMs: 3 * 3_600_000,
        },
        'stale lock',
      ),
    );
    const onToast = vi.fn();
    renderApp({ language: 'zh-CN', onToast });
    await flush();
    const prompt = 'hello from welcome';
    testState.prompt = prompt;
    const commit = vi.fn(() => {
      testState.prompt = '';
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        prompt,
        undefined,
        undefined,
        commit,
      );
    });
    await flush();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'git 锁文件（.git/index.lock，已存在 3h）疑似已过期并阻塞了 worktree 创建。请确认没有 git 进程或其他工具正在使用它，再删除该锁文件并重试。',
    );
    expect(commit).toHaveBeenCalledOnce();
    expect(testState.prompt).toBe(prompt);

    onToast.mockClear();
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'Git index lock (.git/index.lock) is currently held',
          code: 'worktree_git_locked',
          stale: false,
          lockPath: '.git/index.lock',
          ageMs: 2_000,
        },
        'live lock',
      ),
    );
    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        prompt,
        undefined,
        undefined,
        commit,
      );
    });
    await flush();
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      '另一个 git 操作正在锁定 .git/index.lock。请等待其完成后重试。',
    );
    expect(commit).toHaveBeenCalledTimes(2);
    expect(testState.prompt).toBe(prompt);
  });
});
