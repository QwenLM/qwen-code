/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
import { createFirstPromptPostCreateController } from './utils/first-prompt-fast-path';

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
      { displayName: 'Fix mobile header' },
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
    expect(
      sessionCatalogController.clearPendingSessionTitle,
    ).toHaveBeenCalledWith(expect.any(String), 'session-fast-2');
    expect(sessionCatalogController.renamed).not.toHaveBeenCalled();
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      expect.any(String),
      'session-fast-2',
      { displayName: 'Carried Manual Title' },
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
    const updateMetadata = vi.fn(() => slowRename.promise);
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-legacy-1',
      updateMetadata,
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
    expect(updateMetadata).toHaveBeenCalledWith({
      displayName: 'Slow Legacy Rename',
    });
    expect(mockSessionActions.renameSession).not.toHaveBeenCalled();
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

  it('invokes the latest external onSessionCreated prop when it changes during create', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const created = deferred<{ sessionId: string }>();
    mockSessionActions.createSession.mockReturnValueOnce(created.promise);
    const first = vi.fn();
    const latest = vi.fn();
    const { rerender } = renderApp({ onSessionCreated: first });
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('Latest host callback');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    });
    act(() => {
      rerender({ onSessionCreated: latest });
    });
    await act(async () => {
      created.resolve({ sessionId: 'session-latest-callback' });
      await flush();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledExactlyOnceWith('session-latest-callback');
  });

  it('flushes catalog creation when a host onSessionChange throws during submit dispatch', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-host-throw',
    });
    renderApp({
      onSessionChange: (event) => {
        if (event.type === 'submit') throw new Error('host submit blocked');
      },
    });
    await flush();

    try {
      act(() => {
        testState.latestChatEditorProps?.onSubmit('Host throws on submit');
      });
    } catch {
      // React may surface the event-handler rejection; the catalog assertion
      // below is the contract under test.
    }
    await vi.waitFor(() => {
      expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
        expect.any(String),
        'session-host-throw',
        { displayName: 'Host throws on submit' },
      );
    });
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledOnce();
  });

  it('flushes catalog creation on the unmounted early return after allocation', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const created = deferred<{ sessionId: string }>();
    mockSessionActions.createSession.mockReturnValueOnce(created.promise);
    const { unmount } = renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('Unmounted early return');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    });
    unmount();
    await act(async () => {
      created.resolve({ sessionId: 'session-unmounted' });
      await flush();
    });
    await vi.waitFor(() => {
      expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
        expect.any(String),
        'session-unmounted',
        { displayName: 'Unmounted early return' },
      );
    });
  });

  it('flushes catalog creation when a detached send rejects synchronously', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const detached = {
      sessionId: 'session-detached-throw',
      detach: vi.fn(async () => undefined),
      updateMetadata: vi.fn(async () => ({})),
    };
    mockSessionActions.createSession.mockImplementationOnce(async (opts) => {
      if (opts?.navigationOutcome) opts.navigationOutcome.bound = false;
      return detached;
    });
    mockSessionActions.sendDetachedPrompt.mockImplementationOnce(() => {
      throw new Error('sync detached failure');
    });
    renderApp();
    await flush();

    try {
      act(() => {
        testState.latestChatEditorProps?.onSubmit('Detached sync failure');
      });
    } catch {
      // Detached errors are reported through the toast path.
    }
    await vi.waitFor(() => {
      expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
        expect.any(String),
        'session-detached-throw',
        { displayName: 'Detached sync failure' },
      );
    });
  });

  it('flushes and cancels a retainOnNavigation:false create after detach', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const detach = vi.fn(async () => undefined);
    mockSessionActions.createSession.mockImplementationOnce(async (opts) => {
      if (opts?.navigationOutcome) opts.navigationOutcome.bound = false;
      return {
        sessionId: 'session-background-abort',
        detach,
        updateMetadata: vi.fn(async () => ({})),
      };
    });
    let composerApi:
      | {
          ensureSession: () => Promise<string>;
        }
      | undefined;
    renderApp({
      onComposerReady: (api) => {
        composerApi = api as unknown as typeof composerApi;
      },
    });
    await flush();

    await expect(composerApi!.ensureSession()).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(detach).toHaveBeenCalledOnce();
    expect(sessionCatalogController.sessionCreated).toHaveBeenCalledWith(
      expect.any(String),
      'session-background-abort',
    );
  });

  it('propagates deferPostCreateEffects and prompt title through an in-flight create join', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const created = deferred<{ sessionId: string }>();
    mockSessionActions.createSession.mockReturnValueOnce(created.promise);
    let composerApi:
      | {
          ensureSession: () => Promise<string>;
        }
      | undefined;
    renderApp({
      onComposerReady: (api) => {
        composerApi = api as unknown as typeof composerApi;
      },
    });
    await flush();

    const ensurePromise = composerApi!.ensureSession();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onSubmit('Joined prompt title');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.createSession).toHaveBeenCalledOnce();
    });
    await act(async () => {
      created.resolve({ sessionId: 'session-joined' });
      await flush();
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    await ensurePromise;

    expect(
      sessionCatalogController.setPendingSessionTitle,
    ).toHaveBeenCalledWith(
      expect.any(String),
      'session-joined',
      'Joined prompt title',
    );
    expect(
      mockSessionActions.sendPrompt.mock.invocationCallOrder[0],
    ).toBeLessThan(
      sessionCatalogController.sessionCreated.mock.invocationCallOrder[0],
    );
  });

  it('clears the provisional title when the automatic initial fallback rename rejects', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    const updateMetadata = vi.fn(async () => {
      throw new Error('rename rejected');
    });
    mockSessionActions.createSession.mockResolvedValueOnce({
      sessionId: 'session-fallback-reject',
      updateMetadata,
    });
    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSubmit('Fix fallback title');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
    });
    await vi.waitFor(() => {
      expect(
        sessionCatalogController.clearPendingSessionTitle,
      ).toHaveBeenCalledWith(expect.any(String), 'session-fallback-reject');
    });
    expect(updateMetadata).toHaveBeenCalledWith({
      initialDisplayName: 'Fix fallback title',
    });
  });

  it('createFlush is idempotent and notifies the catalog once', () => {
    const sessionCreated = vi.fn();
    const renamed = vi.fn();
    const controller = createFirstPromptPostCreateController({
      pendingManualTitle: undefined,
      pendingManualTitleRef: { current: undefined },
      initialTitle: 'Idempotent title',
      catalogWorkspaceCwd: '/workspace',
      isStandaloneContext: false,
      externalOnSessionCreated: undefined,
      sessionActions: { renameSession: vi.fn() },
      sessionCatalogController: { renamed, sessionCreated },
      reloadStandaloneSessions: vi.fn(),
    });
    const flush = controller.createFlush('session-once');
    flush();
    flush();
    expect(sessionCreated).toHaveBeenCalledExactlyOnceWith(
      '/workspace',
      'session-once',
      { displayName: 'Idempotent title' },
    );
    expect(renamed).not.toHaveBeenCalled();
  });

  it('seeds the catalog with the daemon-applied manual title instead of a separate rename', () => {
    const sessionCreated = vi.fn();
    const renamed = vi.fn();
    const clearPendingSessionTitle = vi.fn();
    const pendingManualTitle = { displayName: 'M'.repeat(250) };
    const controller = createFirstPromptPostCreateController({
      pendingManualTitle,
      pendingManualTitleRef: { current: pendingManualTitle },
      initialTitle: undefined,
      catalogWorkspaceCwd: '/workspace',
      isStandaloneContext: false,
      externalOnSessionCreated: undefined,
      sessionActions: { renameSession: vi.fn() },
      sessionCatalogController: {
        renamed,
        sessionCreated,
        clearPendingSessionTitle,
      },
      reloadStandaloneSessions: vi.fn(),
    });
    const applied = 'M'.repeat(200);
    controller.createSessionOptions.onSessionMetadataFallback(
      'session-truncated',
      undefined,
      { sessionId: 'session-truncated', displayName: applied },
    );
    controller.createFlush('session-truncated')();
    expect(clearPendingSessionTitle).toHaveBeenCalledWith(
      '/workspace',
      'session-truncated',
    );
    expect(renamed).not.toHaveBeenCalled();
    expect(sessionCreated).toHaveBeenCalledExactlyOnceWith(
      '/workspace',
      'session-truncated',
      { displayName: applied },
    );
  });
});
