// @vitest-environment jsdom
import {
  flush,
  mockConnection,
  mockRuntimeStopChoice,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';

describe('App capacity recovery draft restoration', () => {
  it('restores the first prompt draft when canceling capacity recovery', async () => {
    mockConnection.sessionId = undefined;
    mockRuntimeStopChoice();
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        503,
        { code: 'acp_child_capacity_exhausted' },
        'capacity reached',
      ),
    );
    renderApp({ language: 'en' });
    await flush();
    const commit = vi.fn(() => {
      testState.prompt = '';
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'hello capacity',
        undefined,
        undefined,
        commit,
        { isCurrentDraft: () => true },
      );
    });
    await flush();
    expect(commit).toHaveBeenCalledOnce();
    expect(testState.prompt).toBe('');
    expect(
      document.querySelector('[data-testid="capacity-recovery-dialog"]'),
    ).not.toBeNull();

    const dialog = document.querySelector(
      '[data-testid="capacity-recovery-dialog"]',
    );
    const cancel = [...(dialog?.querySelectorAll('button') ?? [])].find(
      (node) => node.textContent === 'cancel',
    );
    expect(cancel).toBeDefined();
    await act(async () => {
      cancel!.click();
    });
    await flush();

    expect(
      document.querySelector('[data-testid="capacity-recovery-dialog"]'),
    ).toBeNull();
    expect(testState.prompt).toBe('hello capacity');
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });
});
