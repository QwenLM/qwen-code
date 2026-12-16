// @vitest-environment jsdom
import {
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

describe('App first prompt optimistic commit', () => {
  it('restores an optimistically committed first prompt when creation is cancelled', async () => {
    mockConnection.sessionId = undefined;
    const callbackStarted = deferred<void>();
    const callbackFinished = deferred<void>();
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      mockConnection.workspaceCwd = '/workspace';
      testState.ownerVersion += 1;
      return { sessionId: 'session-created' };
    });
    const onSessionCreated = vi.fn(async () => {
      callbackStarted.resolve();
      await callbackFinished.promise;
    });
    const onSessionChange = vi.fn();
    const { rerender } = renderApp({ onSessionChange, onSessionCreated });
    await flush();
    const commit = vi.fn(() => {
      testState.prompt = '';
    });

    act(() => {
      testState.latestChatEditorProps?.onSubmit(
        'first',
        undefined,
        undefined,
        commit,
      );
    });
    await callbackStarted.promise;
    expect(commit).toHaveBeenCalledOnce();
    expect(testState.prompt).toBe('');
    act(() => {
      mockConnection.loadingTranscript = true;
      rerender({ onSessionChange, onSessionCreated });
    });
    act(() => {
      mockConnection.loadingTranscript = false;
      rerender({ onSessionChange, onSessionCreated });
    });
    await act(async () => {
      callbackFinished.resolve();
      await callbackFinished.promise;
    });
    await flush();

    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('first');
  });
});
