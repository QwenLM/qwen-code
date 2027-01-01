// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import {
  clickSubmit,
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
import type { createPrSuggestionFillHost } from './components/status-actions/pr-suggestion-fill';

it('does not retry a failed prompt behind the table paste dialog', async () => {
  const { container, rerender } = renderApp({});
  await flush();
  testState.prompt = 'previous prompt';
  await clickSubmit(container);
  act(() => {
    testState.streamingState = 'responding';
    rerender({});
  });
  act(() => {
    testState.blocks = [
      { kind: 'error', source: 'turn_error', id: 'failed', text: 'error' },
    ];
    testState.streamingState = 'idle';
    rerender({});
  });
  expect(container.querySelector('[data-testid="retry"]')).not.toBeNull();
  const dialog = document.createElement('div');
  dialog.dataset.slot = 'dialog-content';
  dialog.dataset.state = 'open';
  document.body.append(dialog);
  const retry = () =>
    act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }),
      );
    });
  try {
    await retry();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(1);
    dialog.dataset.state = 'closed';
    await retry();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledTimes(2);
  } finally {
    dialog.remove();
  }
});

const captured = vi.hoisted(() => ({
  host: null as ReturnType<typeof createPrSuggestionFillHost> | null,
}));

vi.mock(
  './components/status-actions/pr-suggestion-fill',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('./components/status-actions/pr-suggestion-fill')
      >();
    return {
      ...original,
      createPrSuggestionFillHost: (
        ...args: Parameters<typeof original.createPrSuggestionFillHost>
      ) => {
        const host = original.createPrSuggestionFillHost(...args);
        captured.host = host;
        return host;
      },
    };
  },
);

it('retains the PR fill commit across a failed first send and runs it on resend admission', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const workspaceCwd = mockConnection.workspaceCwd ?? '/tmp/project';
  const sessionId = mockConnection.sessionId ?? 'session-1';
  const prUrl = 'https://github.com/org/repo/pull/42';
  const headSha = 'a'.repeat(40);
  const prompt = `Fix CI & push\nCheck the current state and head branch of ${prUrl}\nCommit and push necessary changes to that branch only after verification passes.`;

  renderApp();
  await flush();
  const host = captured.host!;
  expect(host).toBeTruthy();
  const listener = vi.fn();
  host.tracker.subscribeHandled(listener);
  expect(
    host.tracker.fill(
      {
        getText: () => '',
        insertText: () => undefined,
        isShellMode: () => false,
        focus: () => undefined,
      } as never,
      {
        owner: JSON.stringify([workspaceCwd, sessionId, prUrl]),
        key: 'k-ci',
        kind: 'ci',
        prompt,
        sessionId,
        workspaceCwd,
        prUrl,
        prHeadSha: headSha,
      },
    ),
  ).toBe(true);

  // First prompt POST rejects (HTTP 400) before daemon admission.
  const firstSend = deferred<void>();
  mockSessionActions.sendPrompt.mockImplementationOnce((_text, options) => {
    testState.blocks = [{ id: 'u1', kind: 'user', text: prompt }];
    testState.messages = [{ id: 'u1', role: 'user', content: prompt }];
    options?.onAdmissionStarted?.();
    return firstSend.promise;
  });
  act(() => {
    testState.latestChatEditorProps?.onSubmit(prompt);
  });
  await act(async () => {
    firstSend.reject(new Error('400 Bad Request'));
    await Promise.resolve();
  });
  await flush();
  expect(listener).not.toHaveBeenCalled();

  // User clicks Resend; second POST stays open until admission callback.
  const secondSend = deferred<void>();
  let capturedRetryOptions:
    | Parameters<typeof mockSessionActions.sendPrompt>[1]
    | undefined;
  mockSessionActions.sendPrompt.mockImplementationOnce((_text, options) => {
    capturedRetryOptions = options;
    testState.blocks = [{ id: 'u1', kind: 'user', text: prompt }];
    testState.messages = [{ id: 'u1', role: 'user', content: prompt }];
    options?.onAdmissionStarted?.();
    return secondSend.promise;
  });
  const retry = document.querySelector<HTMLButtonElement>(
    '[data-testid="failed-prompt-retry"]',
  );
  const resend = retry ?? null;
  act(() => {
    if (resend) resend.click();
    else testState.latestMessageListProps?.onRetryFailedPrompt?.();
  });
  await flush();
  expect(
    mockSessionActions.sendPrompt.mock.calls.length,
  ).toBeGreaterThanOrEqual(2);
  expect(listener).not.toHaveBeenCalled();

  act(() => {
    capturedRetryOptions?.onAdmitted?.();
    capturedRetryOptions?.onAdmitted?.();
  });
  expect(listener).toHaveBeenCalledTimes(1);
  expect(listener).toHaveBeenCalledWith(
    expect.objectContaining({
      prUrl,
      prHeadSha: headSha,
      workspaceCwd,
      sessionId,
    }),
  );
});
