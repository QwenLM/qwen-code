// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  clickSubmit,
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('composer selection receipts', () => {
  it.each(['setModel', 'setReasoningEffort'] as const)(
    'confirms %s only for successful writes by the current owner',
    async (action) => {
      mockConnection.context = {
        v: 1,
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        state: {},
      };
      renderApp();
      await flush();
      const select = () =>
        action === 'setModel'
          ? testState.latestChatEditorProps?.onSelectModel?.('next-model')
          : testState.latestChatEditorProps?.onSelectReasoningEffort?.('low');
      await act(async () => {
        expect(await select()).toBe(true);
      });
      mockSessionActions[action].mockRejectedValueOnce(new Error('failed'));
      await act(async () => {
        expect(await select()).toBe(false);
      });
      const pending = deferred<void>();
      mockSessionActions[action].mockReturnValueOnce(pending.promise);
      await act(async () => {
        const receipt = select();
        testState.ownerVersion += 1;
        pending.resolve();
        expect(await receipt).toBe(false);
      });
    },
  );

  it('rejects a reasoning receipt when the model changed mid-write', async () => {
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: {},
    };
    mockConnection.currentModel = 'model-a';
    renderApp();
    await flush();
    mockSessionActions.setReasoningEffort.mockImplementationOnce(async () => {
      mockConnection.currentModel = 'model-b';
    });
    await act(async () => {
      expect(
        await testState.latestChatEditorProps?.onSelectReasoningEffort?.('low'),
      ).toBe(false);
    });
  });

  it('returns false without writing while session writes are blocked', async () => {
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: {},
    };
    mockConnection.loadingTranscript = true;
    renderApp();
    await flush();
    await act(async () => {
      expect(
        await testState.latestChatEditorProps?.onSelectModel?.('next-model'),
      ).toBe(false);
      expect(
        await testState.latestChatEditorProps?.onSelectReasoningEffort?.('low'),
      ).toBe(false);
    });
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
  });

  it('confirms draft choices only when the preview supports them', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.models = [
      {
        id: 'draft-model',
        label: 'Draft',
        reasoningPreview: {
          enabled: true,
          effort: 'high',
          efforts: ['low', 'high'],
          defaultEffort: 'high',
          canDisable: false,
        },
      },
      {
        id: 'draft-locked',
        label: 'Locked',
        reasoningPreview: {
          enabled: false,
          effort: 'none',
          efforts: ['low'],
          canEnable: false,
        },
      },
      {
        id: 'draft-fixed',
        label: 'Fixed',
        reasoningPreview: {
          enabled: true,
          effort: 'high',
          efforts: ['low', 'high'],
          enableValue: 'default',
        },
      },
    ];
    renderApp();
    await flush();
    act(() => {
      expect(
        testState.latestChatEditorProps?.onSelectModel?.('draft-model'),
      ).toBe(true);
    });
    act(() => {
      const select = testState.latestChatEditorProps?.onSelectReasoningEffort;
      expect(select?.('low')).toBe(true);
      expect(select?.('none')).toBe(false);
      expect(select?.('max')).toBe(false);
    });
    expect(testState.latestChatEditorProps?.reasoning?.effort).toBe('low');
    for (const modelId of ['draft-locked', 'draft-fixed']) {
      act(() => {
        expect(testState.latestChatEditorProps?.onSelectModel?.(modelId)).toBe(
          true,
        );
      });
      act(() => {
        expect(
          testState.latestChatEditorProps?.onSelectReasoningEffort?.('low'),
        ).toBe(false);
      });
    }
    expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
  });

  it('returns queued without marking a next-turn switch current', async () => {
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: {},
    };
    mockConnection.currentModel = 'model-a';
    mockSessionActions.setModel.mockResolvedValueOnce({
      _meta: {
        modelBoundary: {
          revision: 1,
          id: 'pending-1',
          modelId: 'model-b',
        },
      },
    });
    renderApp();
    await flush();

    await act(async () => {
      expect(
        await testState.latestChatEditorProps?.onSelectModel?.('model-b'),
      ).toBe('queued');
    });
    expect(mockSessionActions.setModel).toHaveBeenLastCalledWith('model-b', {});
    expect(testState.latestChatEditorProps?.currentModel).toBe('model-a');
  });

  it('routes a /model argument command through the session-only boundary request', async () => {
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: {},
    };
    mockConnection.currentModel = 'model-a';
    renderApp();
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/model model-b');
      await flush();
    });
    expect(mockSessionActions.setModel).toHaveBeenCalledWith('model-b', {});
    expect(testState.latestChatEditorProps?.currentModel).toBe('model-a');
  });

  it('activates a subscription model through the session-scoped request', async () => {
    mockConnection.status = 'connected';
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      testState.latestModelManagement?.onAddModel?.();
    });
    await flush();
    const activate =
      testState.latestAuthMessageProps?.activateSessionSubscriptionModel;
    expect(activate).toBeTypeOf('function');
    mockSessionActions.setModel.mockClear();
    await act(async () => {
      await activate!('/tmp/project', 'session-1', 'model-b');
    });
    expect(mockSessionActions.setModel).toHaveBeenCalledWith('model-b', {});

    const setSessionModel = vi.fn().mockResolvedValue({});
    Object.assign(mockWorkspace.client, { setSessionModel });
    mockSessionActions.setModel.mockClear();
    Object.assign(window, { __TAURI__: { core: { invoke: vi.fn() } } });
    await act(async () => {
      await activate!('/tmp/project', 'session-1', 'model-b');
    });
    expect(setSessionModel).toHaveBeenCalledWith(
      'session-1',
      'model-b',
      'client-1',
      { persistDefault: false, atTurnBoundary: true },
    );
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    delete (window as { __TAURI__?: unknown }).__TAURI__;

    setSessionModel.mockClear();
    mockConnection.status = 'connecting';
    await act(async () => {
      await activate!('/tmp/project', 'session-1', 'model-b');
    });
    expect(setSessionModel).toHaveBeenCalledWith(
      'session-1',
      'model-b',
      'client-1',
      { persistDefault: false, atTurnBoundary: true },
    );
    mockConnection.status = 'connected';
  });

  it('forwards the session model boundary and busy state to the composer scope', async () => {
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: {},
    };
    mockConnection.modelBoundary = {
      sessionId: 'session-1',
      revision: 2,
      epoch: 'e1',
      id: 'pending-1',
      modelId: 'model-b',
    };
    testState.sessionHasActivePrompt = true;
    const { rerender } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.modelScope).toEqual({
      busy: true,
      pending: mockConnection.modelBoundary,
    });
    expect(testState.latestChatEditorProps?.modelControlsDisabled).toBe(false);

    mockConnection.loadingTranscript = true;
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.modelControlsDisabled).toBe(true);
    expect(testState.latestChatEditorProps?.modelScope?.busy).toBe(true);

    mockConnection.sessionId = undefined;
    mockConnection.context = undefined;
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.modelScope).toBeUndefined();
  });
});
