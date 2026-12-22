// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from './i18n';
import {
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';

describe('composer selection receipts', () => {
  let pickerHost: HTMLDivElement | undefined;
  let pickerRoot: Root | undefined;

  afterEach(async () => {
    if (pickerRoot) {
      await act(async () => pickerRoot?.unmount());
      pickerRoot = undefined;
    }
    pickerHost?.remove();
    pickerHost = undefined;
  });

  function renderPickerModelHistory() {
    if (!pickerHost) {
      pickerHost = document.createElement('div');
      document.body.appendChild(pickerHost);
      pickerRoot = createRoot(pickerHost);
    }
    act(() => {
      pickerRoot!.render(
        <I18nProvider language="en">
          {testState.latestChatEditorProps?.modelHistory ?? null}
        </I18nProvider>,
      );
    });
    return pickerHost.querySelector('[data-testid="session-model-history"]');
  }
  function enableModelHistorySetting(effective: boolean) {
    testState.settings = [
      {
        key: 'ui.showModelHistory',
        type: 'boolean',
        label: 'ui.showModelHistory',
        category: 'UI',
        requiresRestart: false,
        default: false,
        values: { effective },
      },
    ];
  }

  function setupSwitchBackHistory() {
    enableModelHistorySetting(true);
    mockConnection.sessionId = 'session-1';
    mockConnection.currentModel = 'qwen';
    mockConnection.status = 'connected';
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
  }

  function reactOnClick(element: Element): (() => void) | undefined {
    const key = Object.keys(element).find((name) =>
      name.startsWith('__reactProps'),
    );
    if (!key) return undefined;
    const props = (
      element as unknown as Record<string, { onClick?: () => void }>
    )[key];
    return props?.onClick;
  }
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
    enableModelHistorySetting(true);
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
    expect(
      container.querySelector('[data-testid="session-model-history"]'),
    ).toBeNull();
    const history = renderPickerModelHistory();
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

  it('ignores a switch-back click from a superseded connection render', async () => {
    setupSwitchBackHistory();
    const { container, rerender } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="session-model-history"]'),
    ).toBeNull();
    const switchBack =
      renderPickerModelHistory()!.querySelectorAll('button')[1]!;
    const staleClick = reactOnClick(switchBack);
    expect(staleClick).toBeTypeOf('function');
    testState.connectionOverride = {
      ...mockConnection,
      sessionId: 'session-2',
      currentModel: 'other-model',
      context: {
        ...mockConnection.context!,
        sessionId: 'session-2',
      },
    };
    rerender();
    await flush();
    await act(async () => {
      staleClick?.();
      await Promise.resolve();
    });
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
  });

  it('disables switch-back for disconnected, refreshing, and errored catalogs', async () => {
    setupSwitchBackHistory();
    mockConnection.capabilities.features = ['workspace_model_reload'];
    const { container, rerender } = renderApp();
    await flush();
    expect(
      container.querySelector('[data-testid="session-model-history"]'),
    ).toBeNull();
    const switchBack = () =>
      renderPickerModelHistory()?.querySelectorAll('button')[1] as
        | HTMLButtonElement
        | undefined;
    expect(switchBack()?.disabled).toBe(false);
    const refresh = (
      testState.latestChatEditorProps as unknown as
        | { modelRefresh?: { refresh?: () => Promise<void> } }
        | null
        | undefined
    )?.modelRefresh?.refresh;
    expect(refresh).toBeTypeOf('function');
    const pending = deferred<void>();
    mockSessionActions.refreshModels.mockReturnValueOnce(pending.promise);
    await act(async () => {
      void refresh?.();
      await Promise.resolve();
    });
    expect(switchBack()?.disabled).toBe(true);
    await act(async () => {
      pending.resolve();
      await flush();
    });
    expect(switchBack()?.disabled).toBe(false);
    mockSessionActions.refreshModels.mockRejectedValueOnce(
      new Error('refresh failed'),
    );
    await act(async () => {
      await refresh?.();
      await flush();
    });
    expect(switchBack()?.disabled).toBe(true);
    mockConnection.status = 'connecting';
    rerender();
    await flush();
    expect(switchBack()?.disabled).toBe(true);
  });

  it('hides model history by default and offers it only once the setting is on', async () => {
    setupSwitchBackHistory();
    enableModelHistorySetting(false);
    const { container, rerender } = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.modelHistory).toBeUndefined();
    expect(
      container.querySelector('[data-testid="session-model-history"]'),
    ).toBeNull();
    enableModelHistorySetting(true);
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.modelHistory).toBeDefined();
    expect(renderPickerModelHistory()).not.toBeNull();
  });

  it('keeps modelHistory referentially stable and interactive across unrelated connection refreshes', async () => {
    setupSwitchBackHistory();
    const { rerender } = renderApp();
    await flush();
    const initialHistory = testState.latestChatEditorProps?.modelHistory;
    expect(initialHistory).toBeDefined();
    testState.connectionOverride = {
      ...mockConnection,
      gitBranch: 'feature/x',
    };
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.modelHistory).toBe(initialHistory);
    const switchBack =
      renderPickerModelHistory()!.querySelectorAll('button')[1]!;
    await act(async () => {
      switchBack.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.setModel).toHaveBeenCalledWith(
      'qwen-route:prev',
      { persistDefault: false },
    );
  });
});
