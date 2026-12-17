// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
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

it('submits the displayed workspace model with the selected reasoning effort', async () => {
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
  act(() => testState.latestChatEditorProps?.onSelectReasoningEffort?.('high'));
  await act(async () => {
    testState.latestChatEditorProps?.onSubmit('first prompt');
    await vi.waitFor(() =>
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
    );
  });
  const options = mockSessionActions.createSession.mock.calls[0][0];
  expect(options.startupConfig).toEqual({
    modelServiceId: 'alpha(openai)',
    reasoningEffort: 'high',
  });
  expect(options).not.toHaveProperty('modelServiceId');
  expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
});

it('keeps an explicit welcome pick matching the default after refreshing the workspace target', async () => {
  mockSessionActions.createSession.mockReset();
  mockSessionActions.createSession.mockImplementation(async () => {
    mockConnection.sessionId = 'session-created';
    return { sessionId: 'session-created', startupConfigApplied: true };
  });
  mockSessionActions.sendPrompt.mockClear();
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
  mockWorkspace.capabilities = {
    features: [],
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  renderApp();
  await flush();
  act(() => testState.latestChatEditorProps?.onSelectModel?.('alpha(openai)'));
  await act(async () => {
    testState.latestChatEditorProps?.onSelectWorkspace?.(undefined);
    await Promise.resolve();
  });
  await flush();
  await act(async () => {
    testState.latestChatEditorProps?.onSubmit('first prompt');
    await vi.waitFor(() =>
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
    );
  });
  const options = mockSessionActions.createSession.mock.calls[0][0];
  expect(options.startupConfig).toEqual({ modelServiceId: 'alpha(openai)' });
  expect(options).not.toHaveProperty('modelServiceId');
});

it('drops an explicit welcome pick when the draft switches to another workspace', async () => {
  mockSessionActions.createSession.mockReset();
  mockSessionActions.createSession.mockImplementation(async () => {
    mockConnection.sessionId = 'session-created';
    return { sessionId: 'session-created', startupConfigApplied: true };
  });
  mockSessionActions.sendPrompt.mockClear();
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
  mockWorkspace.capabilities = {
    features: [],
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      {
        id: 'secondary',
        cwd: '/work/secondary',
        primary: false,
        trusted: true,
      },
    ],
  } as typeof mockWorkspace.capabilities;
  renderApp();
  await flush();
  act(() => testState.latestChatEditorProps?.onSelectModel?.('alpha(openai)'));
  act(() => {
    mockConnection.providers = {
      ...mockConnection.providers,
      workspaceCwd: '/work/secondary',
    };
  });
  await act(async () => {
    testState.latestChatEditorProps?.onSelectWorkspace?.('/work/secondary');
    await Promise.resolve();
  });
  await flush();
  await act(async () => {
    testState.latestChatEditorProps?.onSubmit('first prompt');
    await vi.waitFor(() =>
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
    );
  });
  const options = mockSessionActions.createSession.mock.calls[0][0];
  expect(options.startupConfig).toBeUndefined();
  expect(options).not.toHaveProperty('modelServiceId');
});

it('keeps an explicit welcome pick when re-selecting the primary workspace', async () => {
  mockSessionActions.createSession.mockReset();
  mockSessionActions.createSession.mockImplementation(async () => {
    mockConnection.sessionId = 'session-created';
    return { sessionId: 'session-created', startupConfigApplied: true };
  });
  mockSessionActions.sendPrompt.mockClear();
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
  mockWorkspace.capabilities = {
    features: [],
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  renderApp({ initialSelectedWorkspaceCwd: '/tmp/project' });
  await flush();
  act(() => testState.latestChatEditorProps?.onSelectModel?.('alpha(openai)'));
  await act(async () => {
    testState.latestChatEditorProps?.onSelectWorkspace?.(undefined);
    await Promise.resolve();
  });
  await flush();
  await act(async () => {
    testState.latestChatEditorProps?.onSubmit('first prompt');
    await vi.waitFor(() =>
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
    );
  });
  const options = mockSessionActions.createSession.mock.calls[0][0];
  expect(options.startupConfig).toEqual({ modelServiceId: 'alpha(openai)' });
  expect(options).not.toHaveProperty('modelServiceId');
});

it('drops a stale subscription draft pick when the draft is withdrawn', async () => {
  mockSessionActions.createSession.mockReset();
  mockSessionActions.createSession.mockImplementation(async () => {
    mockConnection.sessionId = 'session-created';
    return { sessionId: 'session-created', startupConfigApplied: true };
  });
  mockSessionActions.sendPrompt.mockClear();
  mockConnection.sessionId = undefined;
  mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
  mockConnection.capabilities = {
    qwenCodeVersion: 'test',
    features: ['session_startup_config'],
  };
  mockConnection.currentModel = 'qwen3.8-max(qwen-subscription)';
  mockConnection.models = [
    {
      id: 'qwen3.8-max(qwen-subscription)',
      label: 'Qwen 3.8 Max',
    },
  ];
  mockConnection.providers = {
    v: 1,
    workspaceCwd: '/tmp/project',
    initialized: true,
    current: { modelId: 'qwen3.8-max(qwen-subscription)' },
    providers: [],
  };
  mockWorkspace.capabilities = {
    features: [],
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
    ],
  } as typeof mockWorkspace.capabilities;
  const { rerender } = renderApp({
    initialSelectedWorkspaceCwd: '/tmp/project',
    subscriptionDraft: { modelId: 'qwen3.8-max' },
  });
  await flush();
  rerender({ initialSelectedWorkspaceCwd: '/tmp/project' });
  await flush();
  await act(async () => {
    testState.latestChatEditorProps?.onSubmit('first prompt');
    await vi.waitFor(() =>
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
    );
  });
  const options = mockSessionActions.createSession.mock.calls[0][0];
  expect(options.startupConfig).toBeUndefined();
  expect(options).not.toHaveProperty('modelServiceId');
});
