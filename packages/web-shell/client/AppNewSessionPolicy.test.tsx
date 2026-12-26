/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceNewSessionPolicyPreview } from '@qwen-code/sdk/daemon';
import type { WebShellApi } from './App';
import {
  clickSubmit,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { modelRouteKeys } from './components/model-shortcuts';
import {
  newSessionLastUsedStorageKey,
  readLastUsedSessionSelection,
  recordLastUsedSessionSelection,
} from './utils/new-session-policy';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function configureWelcomeWithPolicy(
  newSessionPolicy?: DaemonWorkspaceNewSessionPolicyPreview,
  options?: {
    betaMandatory?: boolean;
    connectionCurrentModel?: string;
  },
) {
  mockConnection.sessionId = undefined;
  mockConnection.context = undefined;
  mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
  mockConnection.workspaceCwd = '/tmp/project';
  mockConnection.capabilities = {
    qwenCodeVersion: 'test',
    features: ['session_startup_config'],
  };
  mockConnection.currentModel =
    options?.connectionCurrentModel ?? 'alpha(openai)';
  mockConnection.models = [
    {
      id: 'alpha(openai)',
      label: 'Alpha',
      reasoningPreview: {
        enabled: true,
        effort: 'low',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'low',
        canDisable: true,
      },
    },
    {
      id: 'beta(openai)',
      label: 'Beta',
      reasoningPreview: {
        enabled: true,
        effort: 'low',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'low',
        canDisable: !options?.betaMandatory,
      },
    },
    {
      id: 'gamma(openai)',
      label: 'Gamma',
      reasoningPreview: {
        enabled: true,
        effort: 'medium',
        efforts: ['low', 'medium'],
        defaultEffort: 'medium',
        canDisable: true,
      },
    },
  ];
  mockConnection.newSessionPolicy = newSessionPolicy;
  mockConnection.providers = {
    v: 1,
    workspaceCwd: '/tmp/project',
    initialized: true,
    current: { modelId: 'alpha(openai)' },
    ...(newSessionPolicy ? { newSessionPolicy } : {}),
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'openai',
        current: true,
        models: [
          {
            modelId: 'alpha(openai)',
            baseModelId: 'alpha',
            name: 'Alpha',
            isCurrent: true,
          },
          {
            modelId: 'beta(openai)',
            baseModelId: 'beta',
            name: 'Beta',
            isCurrent: false,
          },
          {
            modelId: 'gamma(openai)',
            baseModelId: 'gamma',
            name: 'Gamma',
            isCurrent: false,
          },
        ],
      },
    ],
  };
  mockSessionActions.createSession.mockReset();
  mockSessionActions.createSession.mockImplementation(async () => {
    mockConnection.sessionId = 'session-created';
    return { sessionId: 'session-created', startupConfigApplied: true };
  });
  mockSessionActions.sendPrompt.mockClear();
  mockSessionActions.setModel.mockClear();
  mockSessionActions.setReasoningEffort.mockClear();
}

function pinnedPolicy(
  effortMode: DaemonWorkspaceNewSessionPolicyPreview['effortMode'],
  overrides: Partial<DaemonWorkspaceNewSessionPolicyPreview> = {},
): DaemonWorkspaceNewSessionPolicyPreview {
  return {
    modelMode: 'pinned',
    modelId: 'beta(openai)',
    modelScope: 'workspace',
    effortMode,
    ...overrides,
  };
}

const PINNED_HIGH = pinnedPolicy('high', {
  reasoningEffort: 'high',
  effortScope: 'workspace',
});

describe('App Welcome newSessionPolicy WYSIWYG and submission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('displays the pinned policy model and policy reasoning effort on Welcome and delegates default submission to backend policy', async () => {
    configureWelcomeWithPolicy(PINNED_HIGH);

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('beta(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'high',
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('start with policy');
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
      );
    });

    const createOptions = mockSessionActions.createSession.mock.calls[0][0];
    expect(createOptions.startupConfig).toBeUndefined();
    expect(createOptions).not.toHaveProperty('modelServiceId');
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
  });

  it('preserves the pinned policy model when the user only adjusts effort on Welcome', async () => {
    configureWelcomeWithPolicy(PINNED_HIGH);

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('beta(openai)');

    act(() => {
      testState.latestChatEditorProps?.onSelectReasoningEffort?.('medium');
    });

    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'medium',
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('adjust effort only');
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
      );
    });

    const createOptions = mockSessionActions.createSession.mock.calls[0][0];
    expect(createOptions.startupConfig).toEqual({
      modelServiceId: 'beta(openai)',
      reasoningEffort: 'medium',
    });
    expect(createOptions.persistReasoningPreference).toBe(true);
    expect(createOptions).not.toHaveProperty('modelServiceId');
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
  });

  it('keeps an explicit switch back to the agent default model so backend pinned policy does not overwrite it', async () => {
    configureWelcomeWithPolicy(PINNED_HIGH);

    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSelectModel?.('alpha(openai)');
    });

    expect(testState.latestChatEditorProps?.currentModel).toBe('alpha(openai)');
    // Agent default model shows its own preview, not beta's policy effort.
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'low',
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        'explicitly pick agent default',
      );
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
      );
    });

    const createOptions = mockSessionActions.createSession.mock.calls[0][0];
    expect(createOptions.startupConfig).toEqual({
      modelServiceId: 'alpha(openai)',
    });
    expect(createOptions).not.toHaveProperty('modelServiceId');
  });

  it('does not leak the pinned model policy effort when the user explicitly selects another model', async () => {
    configureWelcomeWithPolicy(
      pinnedPolicy('highest', {
        reasoningEffort: 'xhigh',
        effortScope: 'workspace',
      }),
    );

    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSelectModel?.('gamma(openai)');
    });

    expect(testState.latestChatEditorProps?.currentModel).toBe('gamma(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'medium',
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        'pick gamma without effort change',
      );
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
      );
    });

    const createOptions = mockSessionActions.createSession.mock.calls[0][0];
    expect(createOptions.modelServiceId).toBe('gamma(openai)');
    expect(createOptions.startupConfig).toBeUndefined();
  });

  it('keeps an explicit re-selection of the pinned policy model and effort via startupConfig', async () => {
    configureWelcomeWithPolicy(
      pinnedPolicy('high', {
        reasoningEffort: 'high',
        effortScope: 'workspace',
      }),
    );

    renderApp();
    await flush();

    act(() => {
      testState.latestChatEditorProps?.onSelectModel?.('beta(openai)');
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('explicitly re-pick beta');
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
      );
    });

    const createOptions = mockSessionActions.createSession.mock.calls[0][0];
    expect(createOptions.startupConfig).toEqual({
      modelServiceId: 'beta(openai)',
      reasoningEffort: 'high',
    });
    expect(createOptions).not.toHaveProperty('persistReasoningPreference');
    expect(createOptions).not.toHaveProperty('modelServiceId');
  });

  it('previews effort-only policy on the default model (including none) and allows overriding effort', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'default',
      effortMode: 'none',
      reasoningEffort: 'none',
      effortScope: 'user',
    });

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('alpha(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: false,
    });

    // Overriding policy 'none' back to 'high' sends explicit startupConfig.
    act(() => {
      testState.latestChatEditorProps?.onSelectReasoningEffort?.('high');
    });
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'high',
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('override none policy');
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce(),
      );
    });

    const createOptions = mockSessionActions.createSession.mock.calls[0][0];
    expect(createOptions.startupConfig).toEqual({
      modelServiceId: 'alpha(openai)',
      reasoningEffort: 'high',
    });
  });

  it('ignores unsupported policy reasoningEffort on the target preview model', async () => {
    configureWelcomeWithPolicy(
      pinnedPolicy('none', {
        reasoningEffort: 'none',
        effortScope: 'workspace',
      }),
      { betaMandatory: true },
    );

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('beta(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'low',
      canDisable: false,
    });
  });

  it('keeps Settings -> Model currentModelId aligned to providers.current rather than the Welcome pinned policy model', async () => {
    configureWelcomeWithPolicy(pinnedPolicy('default'));
    testState.providers = mockConnection.providers!.providers;

    const { container } = renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('beta(openai)');

    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    expect(testState.latestModelManagement?.currentModelId).toBe(
      'alpha(openai)',
    );
  });

  it('does not apply newSessionPolicy to an active session', async () => {
    configureWelcomeWithPolicy(PINNED_HIGH);
    mockConnection.sessionId = 'active-session-1';
    mockConnection.currentModel = 'alpha(openai)';
    mockConnection.context = {
      v: 1,
      sessionId: 'active-session-1',
      workspaceCwd: '/tmp/project',
      state: {},
    };
    mockConnection.reasoning = {
      enabled: true,
      effort: 'low',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'low',
      canDisable: true,
    };

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('alpha(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'low',
    });
  });

  it('reverts Welcome model to providers.current when a pinned policy is cleared on providers refresh', async () => {
    configureWelcomeWithPolicy(PINNED_HIGH, {
      connectionCurrentModel: 'beta(openai)',
    });

    const { rerender } = renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('beta(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'high',
    });

    // Simulate a non-readOnly providers refresh clearing the policy while
    // connection.currentModel still holds the old pinned model.
    mockConnection.newSessionPolicy = undefined;
    mockConnection.providers = {
      ...mockConnection.providers!,
      newSessionPolicy: undefined,
    };
    rerender();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('alpha(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'low',
    });
  });

  it('exposes Welcome modelPolicyHint for pinned workspace policy and clears it once the user overrides', async () => {
    configureWelcomeWithPolicy(
      pinnedPolicy('lowest', {
        reasoningEffort: 'none',
        effortScope: 'workspace',
      }),
    );

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('beta(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: false,
    });
    expect(testState.latestChatEditorProps?.modelPolicyHint).toBe(
      'Workspace default · Effort: Lowest',
    );

    act(() => {
      testState.latestChatEditorProps?.onSelectReasoningEffort?.('high');
    });
    await flush();

    expect(testState.latestChatEditorProps?.modelPolicyHint).toBeUndefined();
  });

  it('applies last-used model and effort on Welcome, displays provenance hint, and submits non-persisting startupConfig', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'last-used',
      modelScope: 'workspace',
      effortMode: 'last-used',
      effortScope: 'workspace',
    });
    const storageKey = newSessionLastUsedStorageKey({
      daemonBaseUrl: '',
      workspaceCwd: '/tmp/project',
    });
    const routes = modelRouteKeys(mockConnection.models);
    recordLastUsedSessionSelection(storageKey, {
      modelId: 'beta(openai)',
      modelRouteDigest: routes.get('beta(openai)'),
      reasoningEffort: 'xhigh',
    });

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('beta(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'xhigh',
    });
    expect(testState.latestChatEditorProps?.modelPolicyHint).toBe(
      'Last used model · Effort: Extra High',
    );

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('continue last used');
      await vi.waitFor(() =>
        expect(mockSessionActions.createSession).toHaveBeenCalledTimes(1),
      );
    });
    await flush();

    expect(mockSessionActions.createSession.mock.calls[0][0]).toMatchObject({
      startupConfig: {
        modelServiceId: 'beta(openai)',
        reasoningEffort: 'xhigh',
      },
    });
    expect(
      mockSessionActions.createSession.mock.calls[0][0],
    ).not.toHaveProperty('persistReasoningPreference');
    expect(
      mockSessionActions.createSession.mock.calls[0][0],
    ).not.toHaveProperty('modelServiceId');
  });

  it('does not persist an effort-only last-used policy applied to the default model', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'default',
      effortMode: 'last-used',
      effortScope: 'workspace',
    });
    const storageKey = newSessionLastUsedStorageKey({
      daemonBaseUrl: '',
      workspaceCwd: '/tmp/project',
    });
    recordLastUsedSessionSelection(storageKey, {
      modelId: 'beta(openai)',
      modelRouteDigest: modelRouteKeys(mockConnection.models).get(
        'beta(openai)',
      ),
      reasoningEffort: 'high',
    });

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('alpha(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'high',
    });

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('policy effort on default');
      await vi.waitFor(() =>
        expect(mockSessionActions.createSession).toHaveBeenCalledTimes(1),
      );
    });
    await flush();

    const createOptions = mockSessionActions.createSession.mock.calls[0][0];
    expect(createOptions.startupConfig).toEqual({
      modelServiceId: 'alpha(openai)',
      reasoningEffort: 'high',
    });
    expect(createOptions).not.toHaveProperty('persistReasoningPreference');
  });

  it('persists explicit Welcome effort alongside a policy-resolved startup model', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'last-used',
      modelScope: 'workspace',
      effortMode: 'default',
    });
    const storageKey = newSessionLastUsedStorageKey({
      daemonBaseUrl: '',
      workspaceCwd: '/tmp/project',
    });
    recordLastUsedSessionSelection(storageKey, {
      modelId: 'beta(openai)',
      modelRouteDigest: modelRouteKeys(mockConnection.models).get(
        'beta(openai)',
      ),
    });

    renderApp();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('beta(openai)');
    act(() => {
      testState.latestChatEditorProps?.onSelectReasoningEffort?.('high');
    });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('last-used model with effort');
      await vi.waitFor(() =>
        expect(mockSessionActions.createSession).toHaveBeenCalledTimes(1),
      );
    });
    await flush();

    const createOptions = mockSessionActions.createSession.mock.calls[0][0];
    expect(createOptions.startupConfig).toEqual({
      modelServiceId: 'beta(openai)',
      reasoningEffort: 'high',
    });
    expect(createOptions.persistReasoningPreference).toBe(true);
  });

  it('records last-used model and effort on active-session switches', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'last-used',
      modelScope: 'user',
      effortMode: 'last-used',
      effortScope: 'user',
    });
    mockConnection.sessionId = 'active-session-2';
    mockConnection.currentModel = 'alpha(openai)';
    mockConnection.context = {
      v: 1,
      sessionId: 'active-session-2',
      workspaceCwd: '/tmp/project',
      state: {},
    };
    mockConnection.reasoning = {
      enabled: true,
      effort: 'low',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'low',
      canDisable: true,
    };
    mockSessionActions.setModel.mockResolvedValue({ ok: true });
    mockSessionActions.setReasoningEffort.mockResolvedValue(undefined);

    renderApp();
    await flush();

    await act(async () => {
      await testState.latestChatEditorProps?.onSelectModel?.('beta(openai)');
    });
    await act(async () => {
      await testState.latestChatEditorProps?.onSelectReasoningEffort?.('high');
    });

    const storageKey = newSessionLastUsedStorageKey({
      daemonBaseUrl: '',
      workspaceCwd: '/tmp/project',
    });
    const stored = readLastUsedSessionSelection(storageKey);
    expect(stored?.modelId).toBe('beta(openai)');
    expect(stored?.reasoningEffort).toBe('high');
    expect(stored?.modelRouteDigest).toBe(
      modelRouteKeys(mockConnection.models).get('beta(openai)'),
    );
  });

  it('does not persist a queued switch into the last-used record', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'last-used',
      modelScope: 'user',
      effortMode: 'last-used',
      effortScope: 'user',
    });
    mockConnection.sessionId = 'active-session-queued';
    mockConnection.currentModel = 'alpha(openai)';
    mockConnection.context = {
      v: 1,
      sessionId: 'active-session-queued',
      workspaceCwd: '/tmp/project',
      state: {},
    };
    mockSessionActions.setModel.mockResolvedValueOnce({
      _meta: {
        modelBoundary: {
          revision: 1,
          id: 'intent-1',
          modelId: 'beta(openai)',
        },
      },
    });

    const { rerender } = renderApp();
    await flush();

    await act(async () => {
      await testState.latestChatEditorProps?.onSelectModel?.('beta(openai)');
    });

    const storageKey = newSessionLastUsedStorageKey({
      daemonBaseUrl: '',
      workspaceCwd: '/tmp/project',
    });
    expect(readLastUsedSessionSelection(storageKey)).toBeUndefined();

    mockConnection.modelBoundary = {
      sessionId: 'active-session-queued',
      revision: 2,
    };
    rerender();
    await flush();
    expect(readLastUsedSessionSelection(storageKey)).toBeUndefined();

    mockConnection.currentModel = 'beta(openai)';
    rerender();
    await flush();
    expect(readLastUsedSessionSelection(storageKey)).toMatchObject({
      modelId: 'beta(openai)',
    });
  });

  it('captures active session model and effort on createNewSession for inherit policy and submits startupConfig', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'inherit',
      modelScope: 'workspace',
      effortMode: 'inherit',
      effortScope: 'workspace',
    });
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaces: [
        {
          id: 'ws-project',
          cwd: '/tmp/project',
          label: 'project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockConnection.sessionId = 'active-session-3';
    mockConnection.currentModel = 'beta(openai)';
    mockConnection.context = {
      v: 1,
      sessionId: 'active-session-3',
      workspaceCwd: '/tmp/project',
      state: {},
    };
    mockConnection.reasoning = {
      enabled: true,
      effort: 'xhigh',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'low',
      canDisable: true,
    };
    mockSessionActions.clearSession.mockImplementation(async () => {
      mockConnection.sessionId = undefined;
      mockConnection.context = undefined;
      mockConnection.reasoning = undefined;
      mockConnection.currentModel = 'alpha(openai)';
    });

    const shellRef = createRef<WebShellApi>();
    const { rerender } = renderApp({ shellRef });
    await flush();

    await act(async () => {
      await shellRef.current?.createNewSession();
    });
    rerender();
    await flush();

    expect(testState.latestChatEditorProps?.currentModel).toBe('beta(openai)');
    expect(testState.latestChatEditorProps?.reasoning).toMatchObject({
      enabled: true,
      effort: 'xhigh',
    });
    expect(testState.latestChatEditorProps?.modelPolicyHint).toBe(
      'From active session · Effort: Extra High',
    );

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('inherit from previous chat');
      await vi.waitFor(() =>
        expect(mockSessionActions.createSession).toHaveBeenCalledTimes(1),
      );
    });
    await flush();

    expect(mockSessionActions.createSession.mock.calls[0][0]).toMatchObject({
      startupConfig: {
        modelServiceId: 'beta(openai)',
        reasoningEffort: 'xhigh',
      },
    });
    expect(
      mockSessionActions.createSession.mock.calls[0][0],
    ).not.toHaveProperty('modelServiceId');
  });
});
