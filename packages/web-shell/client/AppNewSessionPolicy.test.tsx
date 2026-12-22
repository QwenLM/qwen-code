/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceNewSessionPolicyPreview } from '@qwen-code/sdk/daemon';
import {
  clickSubmit,
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';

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

describe('App Welcome newSessionPolicy WYSIWYG and submission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('displays the pinned policy model and policy reasoning effort on Welcome and delegates default submission to backend policy', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'pinned',
      modelId: 'beta(openai)',
      modelScope: 'workspace',
      effortMode: 'high',
      reasoningEffort: 'high',
      effortScope: 'workspace',
    });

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
    configureWelcomeWithPolicy({
      modelMode: 'pinned',
      modelId: 'beta(openai)',
      modelScope: 'workspace',
      effortMode: 'high',
      reasoningEffort: 'high',
      effortScope: 'workspace',
    });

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
    expect(createOptions).not.toHaveProperty('modelServiceId');
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.setReasoningEffort).not.toHaveBeenCalled();
  });

  it('keeps an explicit switch back to the agent default model so backend pinned policy does not overwrite it', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'pinned',
      modelId: 'beta(openai)',
      modelScope: 'workspace',
      effortMode: 'high',
      reasoningEffort: 'high',
      effortScope: 'workspace',
    });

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
    configureWelcomeWithPolicy({
      modelMode: 'pinned',
      modelId: 'beta(openai)',
      modelScope: 'workspace',
      effortMode: 'highest',
      reasoningEffort: 'xhigh',
      effortScope: 'workspace',
    });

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

  it('keeps an explicit re-selection of the pinned policy model via startupConfig', async () => {
    configureWelcomeWithPolicy({
      modelMode: 'pinned',
      modelId: 'beta(openai)',
      modelScope: 'workspace',
      effortMode: 'default',
    });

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
    });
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
      {
        modelMode: 'pinned',
        modelId: 'beta(openai)',
        modelScope: 'workspace',
        effortMode: 'none',
        reasoningEffort: 'none',
        effortScope: 'workspace',
      },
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
    configureWelcomeWithPolicy({
      modelMode: 'pinned',
      modelId: 'beta(openai)',
      modelScope: 'workspace',
      effortMode: 'default',
    });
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
    configureWelcomeWithPolicy({
      modelMode: 'pinned',
      modelId: 'beta(openai)',
      modelScope: 'workspace',
      effortMode: 'high',
      reasoningEffort: 'high',
      effortScope: 'workspace',
    });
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
    configureWelcomeWithPolicy(
      {
        modelMode: 'pinned',
        modelId: 'beta(openai)',
        modelScope: 'workspace',
        effortMode: 'high',
        reasoningEffort: 'high',
        effortScope: 'workspace',
      },
      { connectionCurrentModel: 'beta(openai)' },
    );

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
});
