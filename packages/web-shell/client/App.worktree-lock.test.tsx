/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import {
  editorCommit,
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
  it('surfaces localized actionable toasts for stale and live locks while preserving the draft', async () => {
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
    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'hello',
        undefined,
        undefined,
        editorCommit,
      );
    });
    await flush();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      '残留的 git 锁文件（.git/index.lock，已存在 3h）阻塞了 worktree 创建。请确认没有正在运行的 git 进程后删除该文件，再重试。',
    );
    expect(editorCommit).not.toHaveBeenCalled();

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
        'hello',
        undefined,
        undefined,
        editorCommit,
      );
    });
    await flush();
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      '另一个 git 操作正在锁定 .git/index.lock。请等待其完成后重试。',
    );
  });
});
