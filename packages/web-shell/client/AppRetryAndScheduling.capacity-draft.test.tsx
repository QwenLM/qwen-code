// @vitest-environment jsdom
import {
  deferred,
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

  it('does not restore the draft into another session when canceling capacity recovery', async () => {
    mockConnection.sessionId = undefined;
    mockRuntimeStopChoice();
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        503,
        { code: 'acp_child_capacity_exhausted' },
        'capacity reached',
      ),
    );
    const { rerender } = renderApp({ language: 'en' });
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
    const cancel = [...document.querySelectorAll('button')].find(
      (node) => node.textContent === 'cancel',
    );
    expect(cancel).toBeDefined();
    act(() => {
      mockConnection.sessionId = 'other-session';
      rerender({ language: 'en' });
    });
    await act(async () => {
      cancel!.click();
    });
    await flush();
    expect(testState.prompt).toBe('');
  });

  it('restores the draft when capacity recovery fails after allocating a session', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = undefined;
    mockRuntimeStopChoice();
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        503,
        { code: 'acp_child_capacity_exhausted' },
        'capacity reached',
      ),
    );
    mockSessionActions.createSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'session-created';
      testState.ownerVersion += 1;
      return { sessionId: 'session-created' };
    });
    mockSessionActions.sendPrompt.mockRejectedValueOnce(
      new TypeError('network unavailable'),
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
    await act(async () => {
      (document.querySelector('[role="radio"]') as HTMLElement).click();
    });
    await act(async () => {
      [...document.querySelectorAll('button')]
        .find(
          (node) => node.textContent === 'Stop these sessions and continue',
        )!
        .click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    await flush();
    expect(testState.prompt).toBe('hello capacity');
  });

  it('does not restore the draft when canceling after capacity recovery resumed', async () => {
    mockConnection.sessionId = undefined;
    mockRuntimeStopChoice();
    mockSessionActions.createSession.mockRejectedValueOnce(
      new DaemonHttpError(
        503,
        { code: 'acp_child_capacity_exhausted' },
        'capacity reached',
      ),
    );
    const retryCreate = deferred<{ sessionId: string }>();
    mockSessionActions.createSession.mockImplementationOnce(
      () => retryCreate.promise,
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
    await act(async () => {
      (document.querySelector('[role="radio"]') as HTMLElement).click();
    });
    await act(async () => {
      [...document.querySelectorAll('button')]
        .find(
          (node) => node.textContent === 'Stop these sessions and continue',
        )!
        .click();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledTimes(2);
    });

    const cancel = [...document.querySelectorAll('button')].find(
      (node) => node.textContent === 'cancel',
    );
    expect(cancel).toBeDefined();
    await act(async () => {
      cancel!.click();
    });
    await flush();
    expect(testState.prompt).toBe('');

    await act(async () => {
      retryCreate.resolve({ sessionId: 'session-created' });
      await retryCreate.promise;
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    expect(testState.prompt).toBe('');
  });
});
