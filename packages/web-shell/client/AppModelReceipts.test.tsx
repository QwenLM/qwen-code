// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import {
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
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

  it('switches back session-only and rejects when the session disappears', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.currentModel = 'qwen';
    mockConnection.catchingUp = true;
    mockConnection.models = [
      { id: 'qwen-route:prev', label: 'Previous' },
      { id: 'qwen', label: 'Current' },
    ];
    mockConnection.context = {
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      state: {
        models: {
          currentModelId: 'qwen',
          availableModels: [
            { modelId: 'qwen-route:prev', name: 'Previous' },
            { modelId: 'qwen', name: 'Current' },
          ],
          _meta: {
            modelHistory: [
              { id: 'qwen-route:prev', name: 'Previous' },
              { id: 'qwen', name: 'Current' },
            ],
          },
        },
      },
    };
    const { container } = renderApp();
    await flush();
    const history = container.querySelector(
      '[data-testid="session-model-history"]',
    );
    expect(history).not.toBeNull();
    const switchBack = history!.querySelectorAll('button')[1]!;
    expect(switchBack.disabled).toBe(false);
    const beforeModel = testState.latestChatEditorProps?.currentModel;
    mockConnection.sessionId = undefined;
    await act(async () => {
      switchBack.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(testState.latestChatEditorProps?.currentModel).toBe(beforeModel);
    mockConnection.sessionId = 'session-1';
    await act(async () => {
      switchBack.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.setModel).toHaveBeenCalledWith(
      'qwen-route:prev',
      { persistDefault: false },
    );
    mockConnection.catchingUp = false;
  });
});
