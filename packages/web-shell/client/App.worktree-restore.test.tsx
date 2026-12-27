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

describe('App — worktree restore integrity toast surfacing', () => {
  it('surfaces localized actionable toasts from the production notice effect', async () => {
    const onToast = vi.fn();
    testState.notices = [
      {
        id: 'notice-checkout-missing',
        severity: 'error',
        category: 'user_action',
        operation: 'load_session',
        code: 'worktree_checkout_missing',
        message: 'Load session failed: raw server English message',
        createdAt: Date.now(),
      },
      {
        id: 'notice-sidecar-foreign',
        severity: 'error',
        category: 'user_action',
        operation: 'load_session',
        code: 'worktree_sidecar_foreign_workspace',
        message: 'Load session failed: raw server English message',
        createdAt: Date.now() + 1,
      },
    ];

    renderApp({ language: 'zh-CN', onToast });
    await flush();

    expect(onToast).toHaveBeenCalledWith(
      'error',
      '该会话的 worktree 已不存在。请归档或删除该会话，或重建 worktree 后重试。',
    );
    expect(onToast).toHaveBeenCalledWith(
      'error',
      '该会话的 worktree 属于另一个工作区。请归档或删除该会话，或从其原始工作区打开。',
    );
  });

  it('surfaces localized actionable toasts from reportError', async () => {
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          error: 'The worktree checkout is missing or inaccessible',
          code: 'worktree_checkout_missing',
          sessionId: 'session-1',
          path: '.qwen/worktrees/task',
        },
        'worktree checkout missing',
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
      '该会话的 worktree 已不存在。请归档或删除该会话，或重建 worktree 后重试。',
    );
    expect(commit).toHaveBeenCalledOnce();
    expect(testState.prompt).toBe(prompt);
  });
});
