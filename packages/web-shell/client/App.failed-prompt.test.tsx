// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  deferred,
  flush,
  mockSessionActions,
  mockStore,
  notifyTranscriptUpdate,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App failed-prompt retry and transcript advancement', () => {
  it('clears a failed prompt when the transcript advances through the store subscription', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSend = deferred<void>();
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      testState.blocks = [
        {
          id: 'clear-u1',
          kind: 'user',
          text: 'recover after this action arrives',
          clientReceivedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ];
      return firstSend.promise;
    });
    renderApp();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'recover after this action arrives',
      );
    });
    testState.messages = [
      {
        id: 'clear-u1',
        role: 'user',
        content: 'recover after this action arrives',
      },
    ];
    await act(async () => {
      firstSend.reject(new Error('simulated transport failure'));
      await Promise.resolve();
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).not.toBeNull();
    expect(mockStore.subscribe).toHaveBeenCalled();

    testState.messages = [
      ...(testState.messages as Array<Record<string, unknown>>),
      { id: 'clear-a1', role: 'assistant', content: 'Recovered' },
    ];
    act(() => {
      notifyTranscriptUpdate([
        ...(testState.blocks as Array<Record<string, unknown>>),
        {
          id: 'clear-a1',
          kind: 'assistant',
          text: 'Recovered',
          streaming: false,
          clientReceivedAt: 2,
          createdAt: 2,
          updatedAt: 2,
        },
      ]);
    });
    expect(
      document.querySelector('[data-testid="failed-prompt-retry"]'),
    ).toBeNull();
  });
});
