// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import {
  mockConnection,
  mockSessionActions,
  testState,
  renderApp,
  flush,
} from './test/app-fixture';

it.each([false, true])(
  'distinguishes an explicit welcome pick matching the agent default (%s) from an omitted model',
  async (explicit) => {
    mockConnection.sessionId = undefined;
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.capabilities = {
      qwenCodeVersion: 'test',
      features: ['session_startup_config'],
    };
    mockConnection.currentModel = 'alpha(openai)';
    mockConnection.models = [{ id: 'alpha(openai)', label: 'Alpha' }];
    mockConnection.providers = {
      v: 1,
      workspaceCwd: '/tmp/project',
      initialized: true,
      current: { modelId: 'alpha(openai)' },
      providers: [],
    };
    mockSessionActions.createSession.mockImplementation(async () => {
      mockConnection.sessionId = 'session-created';
      return { sessionId: 'session-created', startupConfigApplied: true };
    });
    renderApp();
    await flush();
    if (explicit)
      act(() =>
        testState.latestChatEditorProps?.onSelectModel?.('alpha(openai)'),
      );
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('first prompt');
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
      );
    });
    const options = mockSessionActions.createSession.mock.calls[0][0];
    expect(options.startupConfig).toEqual(
      explicit ? { modelServiceId: 'alpha(openai)' } : undefined,
    );
    expect(options).not.toHaveProperty('modelServiceId');
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
  },
);

async function submitWorkspaceFirstPrompt(
  selectReasoning: boolean,
  selectDefaultModel: boolean,
) {
  mockSessionActions.createSession.mockReset();
  mockSessionActions.createSession.mockImplementation(async () => {
    mockConnection.sessionId = 'session-created';
    return { sessionId: 'session-created', startupConfigApplied: true };
  });
  mockSessionActions.sendPrompt.mockClear();
  mockSessionActions.setModel.mockClear();
  mockSessionActions.setReasoningEffort.mockClear();
  mockConnection.sessionId = undefined;
  mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
  mockConnection.capabilities = {
    qwenCodeVersion: 'test',
    features: ['session_startup_config'],
  };
  mockConnection.currentModel = 'alpha(openai)';
  mockConnection.models = [
    {
      id: 'alpha(openai)',
      label: 'Alpha',
      reasoningPreview: {
        enabled: true,
        effort: 'low',
        efforts: ['low', 'high'],
        defaultEffort: 'low',
        canDisable: true,
      },
    },
  ];
  mockConnection.providers = {
    v: 1,
    workspaceCwd: '/tmp/project',
    initialized: true,
    current: { modelId: 'alpha(openai)' },
    providers: [],
  };
  renderApp();
  await flush();
  if (selectDefaultModel) {
    act(() =>
      testState.latestChatEditorProps?.onSelectModel?.('alpha(openai)'),
    );
  }
  if (selectReasoning) {
    act(() =>
      testState.latestChatEditorProps?.onSelectReasoningEffort?.('high'),
    );
  }
  await act(async () => {
    testState.latestChatEditorProps?.onSubmit('first prompt');
    await vi.waitFor(() =>
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
    );
  });
  return mockSessionActions.createSession.mock.calls[0][0];
}

it('omits an unselected workspace default model when only reasoning changes', async () => {
  const options = await submitWorkspaceFirstPrompt(true, false);
  expect(options).not.toHaveProperty('startupConfig');
  expect(options).not.toHaveProperty('modelServiceId');
  expect(mockSessionActions.setModel).not.toHaveBeenCalled();
});

it('keeps an explicitly picked default model when reasoning changes', async () => {
  const options = await submitWorkspaceFirstPrompt(true, true);
  expect(options.startupConfig).toEqual({
    modelServiceId: 'alpha(openai)',
    reasoningEffort: 'high',
  });
  expect(options).not.toHaveProperty('modelServiceId');
});
