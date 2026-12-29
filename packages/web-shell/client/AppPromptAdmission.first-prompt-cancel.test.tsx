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

  it('restores the first prompt draft when admission fails after session creation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnection.sessionId = undefined;
    mockSessionActions.createSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'session-created';
      mockConnection.workspaceCwd = '/workspace';
      testState.ownerVersion += 1;
      return { sessionId: 'session-created' };
    });
    mockSessionActions.sendPrompt.mockRejectedValueOnce(
      new TypeError('network unavailable'),
    );
    renderApp();
    await flush();
    const prompt = 'first after create';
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

    expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    expect(mockConnection.sessionId).toBe('session-created');
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
    expect(testState.prompt).toBe(prompt);
  });

  it('does not restore a cancelled first prompt into another session', async () => {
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
    act(() => {
      mockConnection.sessionId = 'other-session';
      rerender({ onSessionChange, onSessionCreated });
    });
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
    expect(testState.prompt).toBe('');
  });
});
