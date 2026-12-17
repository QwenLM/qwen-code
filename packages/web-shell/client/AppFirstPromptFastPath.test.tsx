// @vitest-environment jsdom
import {
  clickSubmit,
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  sessionCatalogController,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

describe('App first-prompt fast path (S3)', () => {
  it('folds initial auto title into POST /session, skips PATCH metadata, and defers catalog refresh until after sendPrompt starts', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const updateMetadata = vi.fn(async () => ({
      displayName: 'Fix mobile header',
    }));
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-fast-1',
      displayName: 'Fix mobile header',
      updateMetadata,
    });

    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('Fix mobile header');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Fix mobile header',
        titleSource: 'auto',
      }),
    );
    expect(
      sessionCatalogController.setPendingSessionTitle,
    ).toHaveBeenCalledWith(
      expect.any(String),
      'session-fast-1',
      'Fix mobile header',
    );
    expect(updateMetadata).not.toHaveBeenCalled();
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      expect.any(String),
      'session-fast-1',
    );
    expect(
      mockSessionActions.sendPrompt.mock.invocationCallOrder[0],
    ).toBeLessThan(
      sessionCatalogController.sessionCreated.mock.invocationCallOrder[0],
    );
  });

  it('folds carried /clear manual title into POST /session and skips renameSession when daemon echoes displayName', async () => {
    mockWorkspace.client.listWorkspaceSessions.mockResolvedValue([
      {
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Carried Manual Title',
        titleSource: 'manual',
      },
    ]);
    const updateMetadata = vi.fn(async () => ({
      displayName: 'Carried Manual Title',
    }));
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-fast-2',
      displayName: 'Carried Manual Title',
      updateMetadata,
    });

    const { container, rerender } = renderApp();
    await flush();
    await flush();

    testState.prompt = '/clear';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    });

    act(() => {
      mockConnection.sessionId = undefined;
      mockConnection.displayName = undefined;
      rerender();
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('follow-up prompt');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });

    expect(mockSessionActions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'Carried Manual Title',
        titleSource: 'manual',
      }),
    );
    expect(updateMetadata).not.toHaveBeenCalled();
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      expect.any(String),
      'session-fast-2',
      'Carried Manual Title',
    );
    expect(
      mockSessionActions.sendPrompt.mock.invocationCallOrder[0],
    ).toBeLessThan(
      sessionCatalogController.sessionCreated.mock.invocationCallOrder[0],
    );
  });

  it('does not block attachSession or sendPrompt when an older daemon omits displayName and fallback rename is slow', async () => {
    mockConnection.titleSource = 'manual';
    mockConnection.displayName = 'Slow Legacy Rename';
    const slowRename = deferred<void>();
    mockSessionActions.renameSession.mockReturnValueOnce(slowRename.promise);
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-legacy-1',
    });

    const { container, rerender } = renderApp();
    await flush();

    testState.prompt = '/clear';
    await clickSubmit(container);
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    });

    act(() => {
      mockConnection.sessionId = undefined;
      mockConnection.displayName = undefined;
      mockConnection.titleSource = undefined;
      rerender();
    });
    act(() => {
      testState.latestChatEditorProps?.onSubmit('hello legacy daemon');
    });

    // sendPrompt must fire even though slowRename has NOT resolved yet.
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    expect(mockSessionActions.attachSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.renameSession).toHaveBeenCalledWith(
      'Slow Legacy Rename',
    );
    expect(sessionCatalogController.renamed).not.toHaveBeenCalledWith(
      expect.any(String),
      'session-legacy-1',
      'Slow Legacy Rename',
    );

    await act(async () => {
      slowRename.resolve();
      await slowRename.promise;
    });
    expect(sessionCatalogController.renamed).toHaveBeenCalledWith(
      expect.any(String),
      'session-legacy-1',
      'Slow Legacy Rename',
    );
  });

  it('still awaits external onSessionCreated prop and rolls back without firing fallback metadata when it rejects', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const hostCallback = deferred<void>();
    const onSessionCreated = vi.fn(() => hostCallback.promise);
    const updateMetadata = vi.fn(async () => ({
      displayName: 'Host gated prompt',
    }));
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-ext-1',
      updateMetadata,
    });

    renderApp({ onSessionCreated });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('Host gated prompt');
    });
    await vi.waitFor(() => {
      expect(onSessionCreated).toHaveBeenCalledExactlyOnceWith('session-ext-1');
    });
    expect(mockSessionActions.attachSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(updateMetadata).not.toHaveBeenCalled();

    await act(async () => {
      hostCallback.reject(new Error('host blocked session'));
      await flush();
    });

    expect(mockSessionActions.releaseSession).toHaveBeenCalledWith(
      'session-ext-1',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(updateMetadata).not.toHaveBeenCalled();
    expect(sessionCatalogController.sessionCreated).not.toHaveBeenCalled();
  });
});
