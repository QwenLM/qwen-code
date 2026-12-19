/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { modelCommand, isPickerOnlyModelInvocation } from './modelCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { SettingScope } from '../../config/settings.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import type { ContentGeneratorConfig, Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { LoadedSettings } from '../../config/settings.js';
import { buildAcpModelOptions } from '../../utils/acpModelUtils.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';

// Helper function to create a mock config
function createMockConfig(
  contentGeneratorConfig: ContentGeneratorConfig | null,
): Partial<Config> {
  return {
    getContentGeneratorConfig: vi.fn().mockReturnValue(contentGeneratorConfig),
    getVisionBridgeTimeoutMs: vi.fn().mockReturnValue(undefined),
  };
}

function createMockSettings(setValue = vi.fn()): Partial<LoadedSettings> {
  const user = { settings: {}, originalSettings: {} };
  const workspace = { settings: {}, originalSettings: {} };
  return {
    merged: {},
    user,
    workspace,
    system: { settings: {}, originalSettings: {} },
    systemDefaults: { settings: {}, originalSettings: {} },
    forScope: (scope: SettingScope) =>
      scope === SettingScope.Workspace
        ? workspace
        : scope === SettingScope.User
          ? user
          : { settings: {}, originalSettings: {} },
    recomputeMerged: vi.fn(),
    isTrusted: false,
    setValue,
  } as unknown as Partial<LoadedSettings>;
}

describe('modelCommand', () => {
  let mockContext: CommandContext;

  beforeEach(() => {
    mockContext = createMockCommandContext();
    vi.clearAllMocks();
  });

  it('should have the correct name and description', () => {
    expect(modelCommand.name).toBe('model');
    expect(modelCommand.description).toBe(
      'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --compaction for chat compression model, --image for the image generation model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).',
    );
  });

  it('should complete dual-role models in main and image modes', async () => {
    mockContext.services.config = {
      getAvailableModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-dual-role',
          authType: AuthType.USE_OPENAI,
          supportsImageGeneration: true,
        },
      ]),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-dual-role',
          authType: AuthType.USE_OPENAI,
          supportsImageGeneration: true,
        },
        {
          id: 'qwen-image-2.0',
          authType: AuthType.USE_ANTHROPIC,
          imageOnly: true,
        },
        {
          id: 'qwen-vision-only',
          authType: AuthType.USE_OPENAI,
          visionOnly: true,
          supportsImageGeneration: true,
        },
      ]),
    } as unknown as Config;

    const mainResult = await modelCommand.completion!(mockContext, 'q');
    const imageResult = await modelCommand.completion!(
      mockContext,
      '--image q',
    );

    expect(mainResult).toEqual(['qwen-dual-role']);
    expect(imageResult).toEqual([
      'qwen-dual-role',
      'qwen-image-2.0',
      'qwen-vision-only',
    ]);
  });

  it.each(['fast', 'voice', 'vision', 'compaction'] as const)(
    'should keep dual-role models eligible for --%s completion',
    async (mode) => {
      mockContext.services.config = {
        getAllConfiguredModels: vi.fn().mockReturnValue([
          {
            id: 'qwen-dual-role',
            authType: AuthType.USE_OPENAI,
            supportsImageGeneration: true,
          },
        ]),
      } as unknown as Config;

      const result = await modelCommand.completion!(
        mockContext,
        `--${mode} qwen`,
      );

      expect(result).toEqual(['qwen-dual-role']);
    },
  );

  it.each(['image', 'voice'] as const)(
    'completes subscription %s scenes without exposing them as main models',
    async (scene) => {
      const model = {
        id: `qwen-${scene}`,
        authType: AuthType.QWEN_SUBSCRIPTION,
        subscriptionChatModel: false,
        subscriptionScenes: [scene],
        ...(scene === 'image'
          ? { imageOnly: true, supportsImageGeneration: true }
          : { voiceOnly: true }),
      };
      mockContext.services.config = {
        getAvailableModels: vi.fn().mockReturnValue([]),
        getAllConfiguredModels: vi.fn().mockReturnValue([model]),
      } as unknown as Config;

      expect(
        await modelCommand.completion!(mockContext, `--${scene} qwen`),
      ).toEqual([model.id]);
      expect(await modelCommand.completion!(mockContext, 'qwen')).toEqual([]);
    },
  );

  it('should complete compaction-eligible models for --compaction flag', async () => {
    mockContext.services.config = {
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        },
        {
          id: 'qw-voice-model',
          authType: AuthType.USE_OPENAI,
          voiceOnly: true,
        },
        {
          id: 'qw-image-model',
          authType: AuthType.USE_OPENAI,
          imageOnly: true,
        },
        {
          id: 'qw-vision-model',
          authType: AuthType.USE_OPENAI,
          visionOnly: true,
        },
        {
          id: 'qw-fast-model',
          authType: AuthType.USE_OPENAI,
          fastOnly: true,
        },
      ]),
    } as unknown as Config;

    const result = await modelCommand.completion!(
      mockContext,
      '--compaction qw',
    );

    expect(result).toEqual(['qwen-max']);
  });

  it('should return error when config is not available', async () => {
    mockContext.services.config = null;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Configuration not available.',
    });
  });

  it('opens the model picker without an initialized content generator', async () => {
    const mockConfig = createMockConfig(null);
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  it('opens the model picker after the active authentication was cleared', async () => {
    const mockConfig = createMockConfig({
      model: 'test-model',
      authType: undefined,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  it('should return dialog action for QWEN_OAUTH auth type', async () => {
    const mockConfig = createMockConfig({
      model: 'test-model',
      authType: AuthType.QWEN_OAUTH,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  it('should return dialog action for USE_OPENAI auth type', async () => {
    const mockConfig = createMockConfig({
      model: 'test-model',
      authType: AuthType.USE_OPENAI,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  it('should return dialog action for unsupported auth types', async () => {
    const mockConfig = createMockConfig({
      model: 'test-model',
      authType: 'UNSUPPORTED_AUTH_TYPE' as AuthType,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  it.each([null, { model: '' }])(
    'switches an explicitly qualified provider without active auth (%j)',
    async (generationConfig) => {
      const switchModel = vi.fn().mockResolvedValue(undefined);
      mockContext.services.config = {
        ...createMockConfig(generationConfig),
        getAvailableModelsForAuthType: vi.fn(() => [
          { id: 'qwen3.6-plus', authType: AuthType.USE_OPENAI },
        ]),
        switchModel,
      } as unknown as Config;
      mockContext.services.settings = createMockSettings() as LoadedSettings;

      expect(
        await modelCommand.action!(mockContext, 'qwen3.6-plus(openai)'),
      ).toMatchObject({
        type: 'message',
        messageType: 'info',
      });
      expect(switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'qwen3.6-plus',
        { initializeIfNeeded: true },
      );
    },
  );

  it('requires cached credentials for an explicit OAuth selection without active auth', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext.services.config = {
      ...createMockConfig({ model: '' }),
      getAvailableModelsForAuthType: vi.fn(() => [
        { id: 'coder-model', authType: AuthType.QWEN_OAUTH },
      ]),
      switchModel,
    } as unknown as Config;
    mockContext.services.settings = createMockSettings() as LoadedSettings;
    await modelCommand.action!(mockContext, 'coder-model(qwen-oauth)');
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_OAUTH,
      'coder-model',
      {
        initializeIfNeeded: true,
        requireCachedCredentials: true,
      },
    );
  });

  it('should switch a dual-role model directly in interactive mode', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    mockContext = createMockCommandContext({
      invocation: { raw: '/model qwen-max', name: 'model', args: 'qwen-max' },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'qwen-max',
              label: 'Qwen Max',
              supportsImageGeneration: true,
            },
          ]),
          switchModel,
          getChatRecordingService: vi.fn().mockReturnValue({
            recordSessionModel,
          }),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, 'qwen-max');

    expect(switchModel).toHaveBeenCalledWith(AuthType.QWEN_OAUTH, 'qwen-max', {
      initializeIfNeeded: true,
    });
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'model.name',
      'qwen-max',
    );
    // `/model <id>` is an id-only switch, so any baseUrl disambiguator left by
    // a previous model-picker selection must be cleared (empty-string tombstone)
    // to avoid resolving to a different provider on next launch.
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'model.baseUrl',
      '',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Model: qwen-max',
    });
    expect(recordSessionModel).not.toHaveBeenCalled();
  });

  it.each([
    ['configured model ID', 'coder-model(qwen-oauth)'],
    ['runtime snapshot ID', '$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)'],
  ])(
    'blocks typed selections of discontinued qwen-oauth %s',
    async (_description, modelId) => {
      const setValue = vi.fn();
      const switchModel = vi.fn().mockResolvedValue(undefined);
      const getAvailableModelsForAuthType = vi
        .fn()
        .mockReturnValue([{ id: 'coder-model', label: 'coder-model' }]);
      mockContext = createMockCommandContext({
        invocation: {
          raw: `/model ${modelId}`,
          name: 'model',
          args: modelId,
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType,
            switchModel,
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(mockContext, modelId);

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.',
      });
      expect(getAvailableModelsForAuthType).not.toHaveBeenCalled();
      expect(switchModel).not.toHaveBeenCalled();
      expect(setValue).not.toHaveBeenCalled();
    },
  );

  it('records the session model in ACP mode after switching', async () => {
    const setValue = vi.fn();
    let currentModel = 'old-model';
    const switchModel = vi.fn().mockImplementation(async () => {
      currentModel = 'qwen-max';
    });
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    mockContext = createMockCommandContext({
      executionMode: 'acp',
      invocation: { raw: '/model qwen-max', name: 'model', args: 'qwen-max' },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-max',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
          switchModel,
          getModel: vi.fn(() => currentModel),
          getAuthType: vi.fn().mockReturnValue(AuthType.QWEN_OAUTH),
          getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
          getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
          getChatRecordingService: vi.fn().mockReturnValue({
            recordSessionModel,
          }),
        },
        settings: createMockSettings(setValue),
      },
    });

    await modelCommand.action!(mockContext, 'qwen-max');

    expect(switchModel.mock.invocationCallOrder[0]).toBeLessThan(
      recordSessionModel.mock.invocationCallOrder[0],
    );
    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'qwen-max',
      authType: AuthType.QWEN_OAUTH,
    });
  });

  it('switches the standalone session model without persisting defaults', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext = createMockCommandContext({
      executionMode: 'acp',
      executionPolicy: {
        allowSessionReset: false,
        allowWorkspaceSettingsWrite: false,
        persistModelSelection: false,
        blockedBuiltinCommandNames: [],
      },
      invocation: { raw: '/model qwen-max', name: 'model', args: 'qwen-max' },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
          switchModel,
          getModel: vi.fn().mockReturnValue('qwen-max'),
          getAuthType: vi.fn().mockReturnValue(AuthType.QWEN_OAUTH),
          getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
          getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
          getChatRecordingService: vi.fn().mockReturnValue({
            recordSessionModel: vi.fn().mockResolvedValue(true),
          }),
        },
        settings: createMockSettings(setValue),
      },
    });

    await modelCommand.action!(mockContext, 'qwen-max');

    expect(switchModel).toHaveBeenCalledWith(AuthType.QWEN_OAUTH, 'qwen-max', {
      initializeIfNeeded: true,
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  it('rejects standalone model scope and auxiliary selectors before mutation', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      executionMode: 'acp',
      executionPolicy: {
        allowSessionReset: false,
        allowWorkspaceSettingsWrite: false,
        persistModelSelection: false,
        blockedBuiltinCommandNames: [],
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    await expect(
      modelCommand.action!(mockContext, '--project qwen-max'),
    ).resolves.toMatchObject({ type: 'message', messageType: 'error' });
    await expect(
      modelCommand.action!(mockContext, '--fast qwen-flash'),
    ).resolves.toMatchObject({ type: 'message', messageType: 'error' });
    expect(switchModel).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
  });

  it('runs a trailing prompt on the given model inline without switching or persisting', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model qwen-max explain this code',
        name: 'model',
        args: 'qwen-max explain this code',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'qwen-max explain this code',
    );

    // Inline override is per-turn: no session switch, no persistence.
    expect(switchModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'explain this code',
      modelOverride: 'qwen-max',
    });
  });

  it('rejects an inline prompt when the model id is not available', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model missing-model hello',
        name: 'model',
        args: 'missing-model hello',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'missing-model hello',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
  });

  it('rejects an inline prompt that targets a different provider', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model gpt-4(openai) hello',
        name: 'model',
        args: 'gpt-4(openai) hello',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'gpt-4(openai) hello',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('different provider'),
    });
  });

  it('rejects an inline prompt whose model belongs to a same-auth-type provider with a different endpoint/credentials', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model shared-id hello',
        name: 'model',
        args: 'shared-id hello',
      },
      services: {
        config: {
          // Active provider: one OpenAI-compatible endpoint/credential.
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'shared-id',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-a.example/v1',
            apiKeyEnvKey: 'PROVIDER_A_KEY',
          }),
          switchModel,
          // Same id + auth type, but a different provider's endpoint/credential.
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'shared-id',
              label: 'Shared',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://provider-b.example/v1',
              envKey: 'PROVIDER_B_KEY',
            },
          ]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(mockContext, 'shared-id hello');

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('different provider'),
    });
  });

  it('runs an inline prompt when the model matches the active provider endpoint/credentials', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model shared-id hello there',
        name: 'model',
        args: 'shared-id hello there',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'other',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-a.example/v1',
            apiKeyEnvKey: 'PROVIDER_A_KEY',
          }),
          switchModel,
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'shared-id',
              label: 'Shared',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://provider-a.example/v1',
              envKey: 'PROVIDER_A_KEY',
            },
          ]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'shared-id hello there',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'hello there',
      modelOverride: 'shared-id',
    });
  });

  it('rejects an inline prompt in ACP mode (no per-turn override pipeline)', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      executionMode: 'acp',
      invocation: {
        raw: '/model qwen-max explain this',
        name: 'model',
        args: 'qwen-max explain this',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'qwen-max explain this',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
  });

  it('should not persist the model when direct model validation fails', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model missing-model',
        name: 'model',
        args: 'missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, 'missing-model');

    expect(switchModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Model 'missing-model' is not available for auth type 'qwen-oauth'.\n" +
        "No models are configured for auth type 'qwen-oauth'.\n" +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.',
    });
  });

  it('should not persist the model when direct model switching fails after validation', async () => {
    const setValue = vi.fn();
    const switchError = new Error('Refresh failed');
    const switchModel = vi.fn().mockRejectedValue(switchError);
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model qwen-max',
        name: 'model',
        args: 'qwen-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
        },
        settings: createMockSettings(setValue),
      },
    });

    await expect(modelCommand.action!(mockContext, 'qwen-max')).rejects.toThrow(
      'Refresh failed',
    );

    expect(switchModel).toHaveBeenCalledWith(AuthType.QWEN_OAUTH, 'qwen-max', {
      initializeIfNeeded: true,
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  it('should explain how to configure models when direct switching fails', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model definitely-not-a-model',
        name: 'model',
        args: 'definitely-not-a-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'definitely-not-a-model',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Model 'definitely-not-a-model' is not available for auth type 'openai'.\n" +
        "Available models for 'openai': gpt-4.\n" +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.',
    });
  });

  it('should explain when no models are configured for direct switching', async () => {
    const setValue = vi.fn();
    const switchModel = vi
      .fn()
      .mockRejectedValue(
        new Error("Model 'gpt-4o' not found for authType 'openai'"),
      );
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model gpt-4o',
        name: 'model',
        args: 'gpt-4o',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, 'gpt-4o');

    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Model 'gpt-4o' is not available for auth type 'openai'.\n" +
        "No models are configured for auth type 'openai'.\n" +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.',
    });
  });

  it('should switch provider-qualified models through switchModel', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext = createMockCommandContext({
      invocation: {
        raw: `/model gpt-4(${AuthType.USE_OPENAI})`,
        name: 'model',
        args: `gpt-4(${AuthType.USE_OPENAI})`,
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAuthType: vi.fn().mockReturnValue(AuthType.QWEN_OAUTH),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      `gpt-4(${AuthType.USE_OPENAI})`,
    );

    expect(switchModel).toHaveBeenCalledWith(AuthType.USE_OPENAI, 'gpt-4', {
      initializeIfNeeded: true,
    });
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'security.auth.selectedType',
      AuthType.USE_OPENAI,
    );
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'model.name',
      'gpt-4',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Model: gpt-4',
    });
  });

  it('should set fast models configured under another auth type', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast deepseek-v4-flash',
        name: 'model',
        args: '--fast deepseek-v4-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'deepseek-v4-flash',
              label: 'deepseek-v4-flash',
              authType: AuthType.USE_OPENAI,
            },
            {
              id: 'claude-opus-4-7',
              label: 'claude-opus-4-7',
              authType: AuthType.USE_ANTHROPIC,
            },
          ]),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast deepseek-v4-flash',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      'deepseek-v4-flash',
    );
    expect(setFastModel).toHaveBeenCalledWith('deepseek-v4-flash');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Fast Model: deepseek-v4-flash',
    });
  });

  it('should set authType-qualified fast model selectors', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast openai:deepseek-v4-flash',
        name: 'model',
        args: '--fast openai:deepseek-v4-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          }),
          getAvailableModelsForAuthType: vi.fn((authType: AuthType) =>
            authType === AuthType.USE_OPENAI
              ? [
                  {
                    id: 'deepseek-v4-flash',
                    label: 'deepseek-v4-flash',
                    authType: AuthType.USE_OPENAI,
                  },
                ]
              : [],
          ),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast openai:deepseek-v4-flash',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      'openai:deepseek-v4-flash',
    );
    expect(setFastModel).toHaveBeenCalledWith('openai:deepseek-v4-flash');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Fast Model: openai:deepseek-v4-flash',
    });
  });

  it.each([
    ['--project', SettingScope.Workspace],
    ['--global', SettingScope.User],
  ] as const)(
    'pins an ACP fast-model row at %s and updates the live runtime',
    async (flag, scope) => {
      const privateUrl = 'https://user:secret@second.example/v1?token=value';
      const models = [
        {
          id: 'shared',
          label: 'First',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://first.example/v1',
          registryBaseUrl: 'https://first.example/v1',
        },
        {
          id: 'shared',
          label: 'Second',
          authType: AuthType.USE_OPENAI,
          baseUrl: privateUrl,
          registryBaseUrl: privateUrl,
        },
      ];
      const route = buildAcpModelOptions(models)[1]!.modelId;
      const args = `--fast ${route} ${flag}`;
      const setValue = vi.fn();
      const setFastModel = vi.fn();
      mockContext = createMockCommandContext({
        invocation: { raw: `/model ${args}`, name: 'model', args },
        services: {
          config: {
            getContentGeneratorConfig: vi
              .fn()
              .mockReturnValue({ authType: AuthType.USE_OPENAI }),
            getAllConfiguredModels: vi.fn().mockReturnValue(models),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue(models),
            setFastModel,
          },
          settings: { ...createMockSettings(setValue), isTrusted: true },
        },
      });
      const result = await modelCommand.action!(mockContext, args);
      const pinned = `openai:shared\0${privateUrl}`;
      expect(setValue).toHaveBeenCalledWith(scope, 'fastModel', pinned);
      expect(setFastModel).toHaveBeenCalledWith(pinned);
      expect(result).toMatchObject({ messageType: 'info' });
      expect(JSON.stringify(result)).not.toContain('secret');
      expect(JSON.stringify(result)).not.toContain('token=value');
    },
  );

  it('rejects a stale fast ACP route without persisting it', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: { name: 'model', args: '--fast qwen-route:v1:stale' },
      services: {
        config: {
          getContentGeneratorConfig: vi
            .fn()
            .mockReturnValue({ authType: AuthType.USE_OPENAI }),
          getAllConfiguredModels: vi.fn().mockReturnValue([]),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });
    const result = await modelCommand.action!(
      mockContext,
      '--fast qwen-route:v1:stale',
    );
    expect(result).toMatchObject({ messageType: 'error' });
    expect(setValue).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
  });

  it('keeps the live endpoint pin when --fast re-enters the displayed selector (#12760)', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    const pinned = 'openai:shared-fast\0https://free-quota.example.com/v1';
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast openai:shared-fast',
        name: 'model',
        args: '--fast openai:shared-fast',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-max',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'shared-fast',
              label: 'shared-fast (token plan)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://exhausted-plan.example.com/v1',
            },
            {
              id: 'shared-fast',
              label: 'shared-fast (free quota)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://free-quota.example.com/v1',
            },
          ]),
          setFastModel,
        },
        settings: {
          ...createMockSettings(setValue),
          merged: { fastModel: pinned } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast openai:shared-fast',
    );

    // The bare re-entry must not overwrite the pin and rebind the first
    // same-id entry.
    expect(setValue).not.toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      'openai:shared-fast',
    );
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      pinned,
    );
    expect(setFastModel).toHaveBeenCalledWith(pinned);
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Fast Model: openai:shared-fast',
    });
  });

  it('should reject unavailable fast models across all auth types', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast missing-model',
        name: 'model',
        args: '--fast missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-turbo',
              label: 'Qwen Turbo',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast missing-model',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Fast model 'missing-model' is not configured for any auth type.\n" +
        'Configured models: qwen-turbo.\n' +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --fast without a model to choose from configured models.',
    });
  });

  it('should reject unavailable authType-qualified fast models', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast openai:missing-model',
        name: 'model',
        args: '--fast openai:missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          }),
          getAvailableModelsForAuthType: vi.fn((authType: AuthType) =>
            authType === AuthType.USE_OPENAI
              ? [{ id: 'gpt-4', label: 'GPT-4', authType }]
              : [],
          ),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast openai:missing-model',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Fast model 'missing-model' is not available for auth type 'openai'.\n" +
        "Available models for 'openai': gpt-4.\n" +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --fast without a model to choose from configured models.',
    });
  });

  it('should set the vision bridge model', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen-vl-max',
        name: 'model',
        args: '--vision qwen-vl-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'qwen-vl-max',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://vision.example.com/v1',
            },
          ]),
          isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen-plus',
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen-vl-max',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'visionModel',
      'openai:qwen-vl-max\0https://vision.example.com/v1',
    );
    expect(setVisionModel).toHaveBeenCalledWith(
      'openai:qwen-vl-max\0https://vision.example.com/v1',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Vision Model: qwen-vl-max',
    });
  });

  it('rejects ambiguous same-provider vision model endpoints', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen-vl-max',
        name: 'model',
        args: '--vision qwen-vl-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'token endpoint',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://token.example.com/v1',
            },
            {
              id: 'qwen-vl-max',
              label: 'account endpoint',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://account.example.com/v1',
            },
          ]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen-vl-max',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(setVisionModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('matches multiple configured endpoints'),
    });
  });

  it('suggests an auth-qualified selector for cross-provider vision ambiguity', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen-vl-max',
        name: 'model',
        args: '--vision qwen-vl-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'OpenAI endpoint',
              authType: AuthType.USE_OPENAI,
            },
            {
              id: 'qwen-vl-max',
              label: 'Anthropic endpoint',
              authType: AuthType.USE_ANTHROPIC,
            },
          ]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen-vl-max',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(setVisionModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('openai:qwen-vl-max'),
    });
  });

  it('should set authType-qualified vision model selectors', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision openai:qwen-vl-max',
        name: 'model',
        args: '--vision openai:qwen-vl-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          }),
          getAvailableModelsForAuthType: vi.fn((authType: AuthType) =>
            authType === AuthType.USE_OPENAI
              ? [
                  {
                    id: 'qwen-vl-max',
                    label: 'qwen-vl-max',
                    authType: AuthType.USE_OPENAI,
                  },
                ]
              : [],
          ),
          // The pinned model lives on a different provider than the primary, so
          // the set-time primary guard (config.isCurrentPrimaryModel) never fires.
          isCurrentPrimaryModel: (m: { id: string }) =>
            m.id === 'claude-opus-4-7',
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision openai:qwen-vl-max',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'visionModel',
      'openai:qwen-vl-max',
    );
    expect(setVisionModel).toHaveBeenCalledWith('openai:qwen-vl-max');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Vision Model: openai:qwen-vl-max',
    });
  });

  it('rejects a malformed --vision selector with no model id', async () => {
    // `openai:` is a known authType with no model id — resolveModelId throws.
    // The --vision handler's try/catch must turn that into an error result
    // instead of letting the exception escape or persisting a half-baked pin.
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision openai:',
        name: 'model',
        args: '--vision openai:',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, '--vision openai:');

    expect(setValue).not.toHaveBeenCalled();
    expect(setVisionModel).not.toHaveBeenCalled();
    const msg = result as { messageType: string };
    expect(msg.messageType).toBe('error');
  });

  it('still sets a non-image-capable vision model but warns', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen3.7-max',
        name: 'model',
        args: '--vision qwen3.7-max',
      },
      services: {
        config: {
          // Primary differs from the pinned model so the guard doesn't fire.
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          // qwen3.7-max is text-only (no modalities / isVision) → bridge can't use it.
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3.7-max',
              label: 'qwen3.7-max',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen-plus',
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen3.7-max',
    );

    // The pin is still honored...
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'visionModel',
      'openai:qwen3.7-max',
    );
    expect(setVisionModel).toHaveBeenCalledWith('openai:qwen3.7-max');
    // ...but the confirmation warns it isn't image-capable.
    const msg = result as { messageType: string; content: string };
    expect(msg.messageType).toBe('info');
    expect(msg.content).toContain('Vision Model: qwen3.7-max');
    expect(msg.content).toMatch(/not a known image-capable model/i);
  });

  it('rejects pinning the current primary model as the vision bridge', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen-plus',
        name: 'model',
        args: '--vision qwen-plus',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-plus',
              label: 'qwen-plus',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          // qwen-plus IS the current primary, so it can't double as the vision
          // bridge — the runtime guard would silently ignore the pin.
          isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen-plus',
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen-plus',
    );

    const msg = result as { messageType: string; content: string };
    expect(msg.messageType).toBe('error');
    expect(msg.content).toMatch(/current primary model/i);
    expect(setVisionModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
  });

  it('should reject unavailable vision models across all auth types', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision missing-model',
        name: 'model',
        args: '--vision missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'qwen-vl-max',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision missing-model',
    );

    expect(setVisionModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Vision model 'missing-model' is not configured for any auth type.\n" +
        'Configured models: qwen-vl-max.\n' +
        'Configure an image-capable model in settings.modelProviders and ensure the required environment variables are set. Run /model --vision <model-id> to set it, or leave it unset to auto-pick a same-provider vision model.',
    });
  });

  it('should reject an authType-qualified vision model missing from that provider', async () => {
    // Exercises the `selector.authType` branch: a qualified id absent from that
    // provider's list reports the per-authType message, not the all-providers one.
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision openai:ghost-model',
        name: 'model',
        args: '--vision openai:ghost-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'qwen-vl-max',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision openai:ghost-model',
    );

    expect(setVisionModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Vision model 'ghost-model' is not available for auth type 'openai'.\n" +
        "Available models for 'openai': qwen-vl-max.\n" +
        'Configure an image-capable model in settings.modelProviders and ensure the required environment variables are set. Run /model --vision <model-id> to set it, or leave it unset to auto-pick a same-provider vision model.',
    });
  });

  it('should open the vision model dialog for /model --vision in interactive mode', async () => {
    const mockConfig = createMockConfig({
      model: 'qwen-plus',
      authType: AuthType.USE_OPENAI,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '--vision');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'vision-model',
    });
  });

  it('should return current vision model outside interactive mode', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--vision' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            visionModel: 'qwen-vl-max\0https://vision.example.com/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--vision');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current vision model: qwen-vl-max (https://vision.example.com/v1)\nUse "/model --vision <model-id>" to set the vision bridge model.' +
        '\nVision bridge timeout: 30s (default)\nUse "/model --vision --timeout <seconds>" to change it.',
    });
  });

  it('should redact userinfo from the vision model baseUrl in non-interactive readback', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--vision' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            visionModel:
              'qwen-vl-max\0https://user:sk-secret@vision.example.com/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--vision');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current vision model: qwen-vl-max (https://vision.example.com/v1)\nUse "/model --vision <model-id>" to set the vision bridge model.' +
        '\nVision bridge timeout: 30s (default)\nUse "/model --vision --timeout <seconds>" to change it.',
    });
  });

  it('should redact userinfo from the image model baseUrl in non-interactive readback', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--image' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            imageModel:
              'openai:dall-e\0https://user:sk-secret@image.example.com/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--image');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current image model: openai:dall-e (https://image.example.com/v1)\nUse "/model --image <model-id>" to set the image generation model.',
    });
  });

  it('should show a malformed vision model setting without hiding the empty selector', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--vision' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            visionModel: '\0https://vision.example.com/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--vision');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current vision model: \\0https://vision.example.com/v1\nUse "/model --vision <model-id>" to set the vision bridge model.' +
        '\nVision bridge timeout: 30s (default)\nUse "/model --vision --timeout <seconds>" to change it.',
    });
  });

  describe('--vision --timeout', () => {
    function timeoutContext(
      overrides: {
        executionMode?: CommandContext['executionMode'];
        models?: Array<Record<string, unknown>>;
        higherPriorityTimeoutMs?: number;
      } = {},
    ) {
      const setValue = vi.fn();
      const setTopLevelValues = vi.fn<LoadedSettings['setTopLevelValues']>();
      const setVisionModel = vi.fn();
      let runtimeTimeoutMs: number | undefined =
        overrides.higherPriorityTimeoutMs ?? 45_000;
      const setVisionBridgeTimeoutMs = vi.fn(
        (timeoutMs: number | undefined) => {
          runtimeTimeoutMs = timeoutMs;
        },
      );
      const context = createMockCommandContext({
        executionMode: overrides.executionMode ?? 'interactive',
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-plus',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue(
              overrides.models ?? [
                {
                  id: 'qwen-vl-max',
                  label: 'qwen-vl-max',
                  authType: AuthType.USE_OPENAI,
                  modalities: { image: true },
                },
              ],
            ),
            isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen-plus',
            setVisionModel,
            setVisionBridgeTimeoutMs,
            getVisionBridgeTimeoutMs: vi.fn(() => runtimeTimeoutMs),
            getAvailableModels: vi
              .fn()
              .mockReturnValue([{ id: 'qwen-vl-max' }, { id: 'qwen-plus' }]),
          },
          settings: { ...createMockSettings(setValue), setTopLevelValues },
        },
      });
      setTopLevelValues.mockImplementation((_scope, values) => {
        context.services.settings.merged.visionBridgeTimeoutMs =
          overrides.higherPriorityTimeoutMs ?? values.visionBridgeTimeoutMs;
      });
      return {
        context,
        setValue,
        setTopLevelValues,
        setVisionModel,
        setVisionBridgeTimeoutMs,
      };
    }

    it.each([
      ['--vision --timeout 60', 60_000, '60s'],
      ['--vision --timeout 60s', 60_000, '60s'],
      ['--vision --timeout 90000ms', 90_000, '90s'],
      ['--vision --timeout 1500ms', 1_500, '1500ms'],
      ['--timeout 120 --vision', 120_000, '120s'],
    ])(
      '%j sets only the timeout without opening the picker',
      async (args, timeoutMs, shown) => {
        const {
          context,
          setTopLevelValues,
          setVisionModel,
          setVisionBridgeTimeoutMs,
        } = timeoutContext();

        const result = await modelCommand.action!(context, args);

        expect(setTopLevelValues).toHaveBeenCalledExactlyOnceWith(
          SettingScope.User,
          { visionBridgeTimeoutMs: timeoutMs },
        );
        expect(setVisionBridgeTimeoutMs).toHaveBeenCalledWith(timeoutMs);
        expect(setVisionModel).not.toHaveBeenCalled();
        expect(result).toEqual({
          type: 'message',
          messageType: 'info',
          content: `Vision bridge timeout: ${shown}`,
        });
      },
    );

    it('persists the timeout to the requested scope', async () => {
      const { context, setTopLevelValues } = timeoutContext();

      const result = await modelCommand.action!(
        context,
        '--global --vision --timeout 90',
      );

      expect(setTopLevelValues).toHaveBeenCalledExactlyOnceWith(
        SettingScope.User,
        { visionBridgeTimeoutMs: 90_000 },
      );
      expect(result).toMatchObject({
        content: 'Vision bridge timeout: 90s (global)',
      });
    });

    it('sets the vision model and the timeout together', async () => {
      const {
        context,
        setValue,
        setTopLevelValues,
        setVisionModel,
        setVisionBridgeTimeoutMs,
      } = timeoutContext();

      const result = await modelCommand.action!(
        context,
        '--vision qwen-vl-max --timeout 45',
      );

      expect(setValue).not.toHaveBeenCalled();
      expect(setTopLevelValues).toHaveBeenCalledExactlyOnceWith(
        SettingScope.User,
        {
          visionModel: 'openai:qwen-vl-max',
          visionBridgeTimeoutMs: 45_000,
        },
      );
      expect(setVisionModel).toHaveBeenCalledWith('openai:qwen-vl-max');
      expect(setVisionBridgeTimeoutMs).toHaveBeenCalledWith(45_000);
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Vision Model: qwen-vl-max\nVision bridge timeout: 45s',
      });
    });

    it.each([
      ['--vision --timeout 60 --global', { visionBridgeTimeoutMs: 60_000 }, ''],
      [
        '--vision qwen-vl-max --timeout 60 --global',
        { visionBridgeTimeoutMs: 60_000, visionModel: 'openai:qwen-vl-max' },
        'Vision Model: qwen-vl-max\n',
      ],
    ])(
      'keeps the effective higher-priority timeout for %j',
      async (args, writes, prefix) => {
        const { context, setTopLevelValues, setVisionBridgeTimeoutMs } =
          timeoutContext({ higherPriorityTimeoutMs: 30_000 });

        const result = await modelCommand.action!(context, args);

        expect(setTopLevelValues).toHaveBeenCalledExactlyOnceWith(
          SettingScope.User,
          writes,
        );
        expect(setVisionBridgeTimeoutMs).toHaveBeenCalledExactlyOnceWith(
          30_000,
        );
        expect(result).toMatchObject({
          content:
            prefix +
            'Saved vision bridge timeout 60s (global). A higher-priority setting keeps the effective timeout at 30s.',
        });
      },
    );

    it.each(['--vision --timeout 45', '--vision qwen-vl-max --timeout 45'])(
      'leaves the active model and timeout alone when saving %j fails',
      async (args) => {
        const {
          context,
          setValue,
          setTopLevelValues,
          setVisionModel,
          setVisionBridgeTimeoutMs,
        } = timeoutContext();
        setTopLevelValues.mockImplementation(() => {
          throw new Error('settings write failed');
        });

        await expect(modelCommand.action!(context, args)).rejects.toThrow(
          'settings write failed',
        );

        expect(setValue).not.toHaveBeenCalled();
        expect(setVisionModel).not.toHaveBeenCalled();
        expect(setVisionBridgeTimeoutMs).not.toHaveBeenCalled();
      },
    );

    it('does not write the timeout when the vision model is rejected', async () => {
      const { context, setValue, setTopLevelValues, setVisionBridgeTimeoutMs } =
        timeoutContext();

      const result = await modelCommand.action!(
        context,
        '--vision missing-model --timeout 45',
      );

      expect(result).toMatchObject({ type: 'message', messageType: 'error' });
      expect(setValue).not.toHaveBeenCalled();
      expect(setTopLevelValues).not.toHaveBeenCalled();
      expect(setVisionBridgeTimeoutMs).not.toHaveBeenCalled();
    });

    it.each([
      ['--vision --timeout', ''],
      ['--vision --timeout --global', ''],
      ['--vision --timeout abc', 'abc'],
      ['--vision --timeout 0', '0'],
      ['--vision --timeout 1.5', '1.5'],
      ['--vision --timeout 60m', '60m'],
      ['--vision --timeout 2147484', '2147484'],
      ['--vision qwen-vl-max --timeout -5', '-5'],
    ])('rejects %j without writing anything', async (args, value) => {
      const {
        context,
        setValue,
        setTopLevelValues,
        setVisionModel,
        setVisionBridgeTimeoutMs,
      } = timeoutContext();

      const result = await modelCommand.action!(context, args);

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: `Invalid --timeout value "${value}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.`,
      });
      expect(setValue).not.toHaveBeenCalled();
      expect(setTopLevelValues).not.toHaveBeenCalled();
      expect(setVisionModel).not.toHaveBeenCalled();
      expect(setVisionBridgeTimeoutMs).not.toHaveBeenCalled();
    });

    it.each(['--timeout 60', '--fast --timeout 60', '--global --timeout 60'])(
      'rejects %j without --vision',
      async (args) => {
        const { context, setValue, setTopLevelValues } = timeoutContext();

        const result = await modelCommand.action!(context, args);

        expect(result).toEqual({
          type: 'message',
          messageType: 'error',
          content: '--timeout can only be used with --vision.',
        });
        expect(setValue).not.toHaveBeenCalled();
        expect(setTopLevelValues).not.toHaveBeenCalled();
      },
    );

    it('keeps a literal --timeout inside an inline prompt', async () => {
      mockContext = createMockCommandContext({
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-plus',
              authType: AuthType.QWEN_OAUTH,
            }),
            getAvailableModelsForAuthType: vi
              .fn()
              .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        'qwen-max what does --timeout 60 do',
      );

      expect(result).toEqual({
        type: 'submit_prompt',
        content: 'what does --timeout 60 do',
        modelOverride: 'qwen-max',
      });
    });

    it('reports the current timeout outside interactive mode', async () => {
      const { context } = timeoutContext({ executionMode: 'non_interactive' });

      const result = await modelCommand.action!(context, '--vision');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content:
          'Current vision model: not set\nUse "/model --vision <model-id>" to set the vision bridge model.\nVision bridge timeout: 45s\nUse "/model --vision --timeout <seconds>" to change it.',
      });
    });

    it('completes model ids after a --timeout value', async () => {
      const { context } = timeoutContext();

      const result = await modelCommand.completion!(
        context,
        '--vision --timeout 60 qwen-vl',
      );

      expect(result).toEqual(['qwen-vl-max']);
    });
  });

  it('should open the image model dialog for /model --image', async () => {
    const mockConfig = createMockConfig({
      model: 'qwen-plus',
      authType: AuthType.USE_OPENAI,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '--image');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'image-model',
    });
  });

  it('should return the current image model outside interactive mode', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--image' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            imageModel:
              'openai:qwen-image-2.0\0https://images.example.com/api/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--image');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current image model: openai:qwen-image-2.0 (https://images.example.com/api/v1)\nUse "/model --image <model-id>" to set the image generation model.',
    });
  });

  it.each([
    ['dual-role', { supportsImageGeneration: true }],
    ['legacy image-only', { imageOnly: true }],
    [
      'vision-only dual-role',
      { visionOnly: true, supportsImageGeneration: true },
    ],
    ['legacy image-and-vision-only', { imageOnly: true, visionOnly: true }],
  ] as const)(
    'should set a %s image model and hot-register its tool',
    async (_kind, modelFlags) => {
      const setValue = vi.fn();
      const setImageModel = vi.fn().mockResolvedValue(undefined);
      const baseUrl = 'https://images.example.com/api/v1';
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --image qwen-image-2.0',
          name: 'model',
          args: '--image qwen-image-2.0',
        },
        services: {
          config: {
            getAllConfiguredModels: vi.fn().mockReturnValue([
              {
                id: 'qwen-image-2.0',
                label: 'Qwen Image 2.0',
                authType: AuthType.USE_OPENAI,
                baseUrl,
                registryBaseUrl: baseUrl,
                envKey: 'IMAGE_API_KEY',
                ...modelFlags,
              },
            ]),
            resolveImageGenerationModel: vi.fn().mockReturnValue({
              model: 'qwen-image-2.0',
              baseUrl,
              apiKeyEnv: 'IMAGE_API_KEY',
            }),
            setImageModel,
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--image qwen-image-2.0',
      );

      const persisted = `openai:qwen-image-2.0\0${baseUrl}`;
      expect(setValue).toHaveBeenCalledWith(
        expect.any(String),
        'imageModel',
        persisted,
      );
      expect(setImageModel).toHaveBeenCalledWith(persisted);
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Image Model: qwen-image-2.0',
      });
    },
  );

  it('should reject an image model without valid endpoint credentials', async () => {
    const setValue = vi.fn();
    const setImageModel = vi.fn();
    const resolveImageGenerationModel = vi.fn().mockReturnValue(undefined);
    const baseUrl = 'https://images.example.com/api/v1';
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'dual-role-model',
              authType: AuthType.USE_OPENAI,
              baseUrl,
              supportsImageGeneration: true,
            },
          ]),
          resolveImageGenerationModel,
          setImageModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--image dual-role-model',
    );

    expect(resolveImageGenerationModel).toHaveBeenCalledWith(
      `openai:dual-role-model\0${baseUrl}`,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Image model 'dual-role-model' must declare a valid HTTPS baseUrl and credential environment variable.",
    });
    expect(setValue).not.toHaveBeenCalled();
    expect(setImageModel).not.toHaveBeenCalled();
  });

  it('should reject a chat model from /model --image', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-plus',
              label: 'Qwen Plus',
              authType: AuthType.USE_OPENAI,
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, '--image qwen-plus');

    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining(
        "Image model 'qwen-plus' is not configured",
      ),
    });
  });

  it('should open the voice model dialog for /model --voice in interactive mode', async () => {
    const mockConfig = createMockConfig({
      model: 'qwen-plus',
      authType: AuthType.USE_OPENAI,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '--voice');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'voice-model',
    });
  });

  it('should return current voice model outside interactive mode', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--voice' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: { voiceModel: 'qwen3-asr-flash' } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--voice');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current voice model: qwen3-asr-flash\nUse "/model --voice <model-id>" to set voice model.',
    });
  });

  it('should set voice model without switching the main model', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice qwen3-asr-flash',
        name: 'model',
        args: '--voice qwen3-asr-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-asr-flash',
              label: 'qwen3-asr-flash',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://dashscope.example/v1',
            },
          ]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice qwen3-asr-flash',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'voiceModel',
      'openai:qwen3-asr-flash\0https://dashscope.example/v1',
    );
    expect(switchModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalledWith(
      expect.any(String),
      'model.name',
      expect.any(String),
    );
    expect(setValue).not.toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      expect.any(String),
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Voice Model: openai:qwen3-asr-flash (https://dashscope.example/v1)',
    });
  });

  it('does not write a credential-bearing voice endpoint to project settings', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-asr-flash',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://user:secret@asr.example/v1',
            },
          ]),
        },
        settings: { ...createMockSettings(setValue), isTrusted: true },
      },
    });
    const result = await modelCommand.action!(
      mockContext,
      '--voice --project qwen3-asr-flash',
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'voiceModel',
      'openai:qwen3-asr-flash',
    );
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('should reject unavailable voice models', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice missing-model',
        name: 'model',
        args: '--voice missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-asr-flash',
              label: 'qwen3-asr-flash',
              authType: AuthType.USE_OPENAI,
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice missing-model',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Voice model 'missing-model' is not configured.\n" +
        'Configured models: qwen3-asr-flash.\n' +
        'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.',
    });
  });

  it('should reject voice models that cannot use the transcription endpoint', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice qwen3-coder',
        name: 'model',
        args: '--voice qwen3-coder',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-coder',
              label: 'qwen3-coder',
              authType: AuthType.USE_OPENAI,
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice qwen3-coder',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Voice model 'qwen3-coder' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.",
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  it('should reject non OpenAI-compatible voice models', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice claude-sonnet',
        name: 'model',
        args: '--voice claude-sonnet',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'claude-sonnet',
              label: 'claude-sonnet',
              authType: AuthType.USE_ANTHROPIC,
              baseUrl: 'https://anthropic.example/v1',
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice claude-sonnet',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Voice model 'claude-sonnet' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.",
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  it('should reject duplicate voice model ids as ambiguous', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice qwen3-asr-flash',
        name: 'model',
        args: '--voice qwen3-asr-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-asr-flash',
              label: 'first',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://one.example/v1',
            },
            {
              id: 'qwen3-asr-flash',
              label: 'second',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://two.example/v1',
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice qwen3-asr-flash',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Voice model 'qwen3-asr-flash' is ambiguous. Configure a unique model id before using /model --voice.",
    });
  });

  it('accepts an auth-qualified voice selector', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice openai:qwen3-asr-flash',
        name: 'model',
        args: '--voice openai:qwen3-asr-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-asr-flash',
              label: 'qwen3-asr-flash',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://dashscope.example/v1',
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice openai:qwen3-asr-flash',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'voiceModel',
      'openai:qwen3-asr-flash\0https://dashscope.example/v1',
    );
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('Voice Model: openai:qwen3-asr-flash'),
    });
  });

  it('should not treat model IDs prefixed with --fast as the --fast flag', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast-model',
        name: 'model',
        args: '--fast-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: '--fast-model', label: '--fast-model' }]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, '--fast-model');

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      '--fast-model',
      { initializeIfNeeded: true },
    );
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'model.name',
      '--fast-model',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Model: --fast-model',
    });
  });

  describe('--compaction handler', () => {
    it('should set compaction model', async () => {
      const setValue = vi.fn();
      const setCompactionModel = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --compaction compaction-model',
          name: 'model',
          args: '--compaction compaction-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              {
                id: 'compaction-model',
                label: 'Compaction Model',
                authType: AuthType.USE_OPENAI,
              },
              {
                id: 'gpt-4',
                label: 'GPT-4',
                authType: AuthType.USE_OPENAI,
              },
            ]),
            setCompactionModel,
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--compaction compaction-model',
      );

      expect(setValue).toHaveBeenCalledWith(
        expect.any(String),
        'compactionModel',
        'compaction-model',
      );
      expect(setCompactionModel).toHaveBeenCalledWith('compaction-model');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Compaction Model: compaction-model',
      });
    });

    it('keeps the live endpoint pin when --compaction re-enters the displayed selector (#12760)', async () => {
      const setValue = vi.fn();
      const setCompactionModel = vi.fn();
      const pinned = 'openai:shared-compact\0https://free-quota.example.com/v1';
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --compaction openai:shared-compact',
          name: 'model',
          args: '--compaction openai:shared-compact',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue([
              {
                id: 'shared-compact',
                label: 'shared-compact (token plan)',
                authType: AuthType.USE_OPENAI,
                baseUrl: 'https://exhausted-plan.example.com/v1',
              },
              {
                id: 'shared-compact',
                label: 'shared-compact (free quota)',
                authType: AuthType.USE_OPENAI,
                baseUrl: 'https://free-quota.example.com/v1',
              },
            ]),
            setCompactionModel,
          },
          settings: {
            ...createMockSettings(setValue),
            merged: { compactionModel: pinned } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--compaction openai:shared-compact',
      );

      expect(setValue).not.toHaveBeenCalledWith(
        expect.any(String),
        'compactionModel',
        'openai:shared-compact',
      );
      expect(setValue).toHaveBeenCalledWith(
        expect.any(String),
        'compactionModel',
        pinned,
      );
      expect(setCompactionModel).toHaveBeenCalledWith(pinned);
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Compaction Model: openai:shared-compact',
      });
    });

    it('should reject unavailable compaction models', async () => {
      const setCompactionModel = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --compaction missing-model',
          name: 'model',
          args: '--compaction missing-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi
              .fn()
              .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
            setCompactionModel,
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--compaction missing-model',
      );

      expect(setCompactionModel).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('missing-model'),
      });
    });

    it('should show compaction model info in non-interactive mode', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--compaction' },
        services: {
          config: createMockConfig({
            model: 'gpt-4',
            authType: AuthType.USE_OPENAI,
          }),
          settings: {
            merged: {
              compactionModel: 'compaction-model',
            } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--compaction');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content:
          'Current compaction model: compaction-model\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.',
      });
    });

    it('strips the endpoint disambiguator from a pinned compaction model (#12760)', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--compaction' },
        services: {
          config: createMockConfig({
            model: 'gpt-4',
            authType: AuthType.USE_OPENAI,
          }),
          settings: {
            merged: {
              compactionModel:
                'openai:shared-compact\0https://free-quota.example.com/v1',
            } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--compaction');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringMatching(
          /^Current compaction model: openai:shared-compact\n/,
        ),
      });
      expect((result as { content: string }).content).not.toContain('\0');
    });

    it('reports a non-string compactionModel setting as not set instead of throwing (#12760)', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--compaction' },
        services: {
          config: createMockConfig({
            model: 'gpt-4',
            authType: AuthType.USE_OPENAI,
          }),
          settings: {
            merged: { compactionModel: 5 } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--compaction');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          'Current compaction model: not set (falls back to the main model)',
        ),
      });
    });

    it('should show fallback info when compaction model is not set', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--compaction' },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            getFastModel: vi.fn().mockReturnValue('fast-model'),
            getModel: vi.fn().mockReturnValue('gpt-4'),
          } as unknown as Partial<Config>,
          settings: {
            merged: {} as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--compaction');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content:
          'Current compaction model: not set (falls back to the main model)\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.',
      });
    });

    it('should clear compaction model override with --compaction clear', async () => {
      const setValue = vi.fn();
      const setCompactionModel = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --compaction clear',
          name: 'model',
          args: '--compaction clear',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            setCompactionModel,
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--compaction clear',
      );

      expect(setValue).toHaveBeenCalledWith(
        expect.any(String),
        'compactionModel',
        undefined,
      );
      expect(setCompactionModel).toHaveBeenCalledWith(undefined);
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'info',
      });
    });
  });

  describe('non-interactive mode', () => {
    it('should use interactive-only wording for unavailable direct switches', async () => {
      const setValue = vi.fn();
      const switchModel = vi.fn();
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: {
          raw: '/model missing-model',
          name: 'model',
          args: 'missing-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-plus',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi
              .fn()
              .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
            switchModel,
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(mockContext, 'missing-model');

      expect(switchModel).not.toHaveBeenCalled();
      expect(setValue).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          "Model 'missing-model' is not available for auth type 'openai'.\n" +
          "Available models for 'openai': gpt-4.\n" +
          'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.',
      });
    });

    it('should return current model without triggering dialog when no args', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-max',
              authType: AuthType.QWEN_OAUTH,
            }),
            getModel: vi.fn().mockReturnValue('qwen-max'),
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('qwen-max'),
      });
      expect((result as { type: string }).type).toBe('message');
    });

    it('should return current fast model without triggering dialog for --fast no args', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--fast' },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-max',
              authType: AuthType.QWEN_OAUTH,
            }),
            getModel: vi.fn().mockReturnValue('qwen-max'),
          },
          settings: {
            merged: { fastModel: 'qwen-turbo' } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--fast');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('qwen-turbo'),
      });
    });

    it('strips the endpoint disambiguator from a pinned fast model (#12760)', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--fast' },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-max',
              authType: AuthType.QWEN_OAUTH,
            }),
            getModel: vi.fn().mockReturnValue('qwen-max'),
          },
          settings: {
            merged: {
              // What the picker persists for a same-id endpoint pin.
              fastModel:
                'openai:shared-fast\0https://free-quota.example.com/v1',
            } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--fast');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringMatching(
          /^Current fast model: openai:shared-fast\n/,
        ),
      });
      expect((result as { content: string }).content).not.toContain('\0');
    });

    it('reports a non-string fastModel setting as not set instead of throwing (#12760)', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--fast' },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-max',
              authType: AuthType.QWEN_OAUTH,
            }),
            getModel: vi.fn().mockReturnValue('qwen-max'),
          },
          settings: {
            // A hand-edited settings.json shape the workspace-models routes
            // already test for.
            merged: { fastModel: { id: 'model' } } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--fast');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Current fast model: not set'),
      });
    });
  });

  describe('selector-only model filtering', () => {
    it('should reject fastOnly models from normal /model selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model fast-model',
          name: 'model',
          args: 'fast-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'fast-model', label: 'Fast', fastOnly: true },
            ]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(mockContext, 'fast-model');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('fast-model'),
      });
    });

    it('should reject voiceOnly models from normal /model selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model voice-model',
          name: 'model',
          args: 'voice-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'voice-model', label: 'Voice', voiceOnly: true },
            ]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(mockContext, 'voice-model');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('voice-model'),
      });
    });

    it('should reject image-generation-only models from normal /model selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model qwen-image-2.0',
          name: 'model',
          args: 'qwen-image-2.0',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              {
                id: 'qwen-image-2.0',
                label: 'Image',
                imageOnly: true,
              },
            ]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(mockContext, 'qwen-image-2.0');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('qwen-image-2.0'),
      });
    });

    it('should allow fastOnly models in --fast selection', async () => {
      const setValue = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --fast fast-model',
          name: 'model',
          args: '--fast fast-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'fast-model', label: 'Fast', fastOnly: true },
            ]),
            setFastModel: vi.fn(),
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--fast fast-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('fast-model'),
      });
    });

    it('should reject voiceOnly models from --fast selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --fast voice-model',
          name: 'model',
          args: '--fast voice-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'voice-model', label: 'Voice', voiceOnly: true },
            ]),
            setFastModel: vi.fn(),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--fast voice-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('voice-model'),
      });
    });

    it('should not filter out voiceOnly models from --voice selection', async () => {
      const setValue = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --voice qwen3-asr-flash',
          name: 'model',
          args: '--voice qwen3-asr-flash',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              {
                id: 'main-model',
                label: 'Main',
                authType: AuthType.USE_OPENAI,
              },
              {
                id: 'qwen3-asr-flash',
                label: 'ASR',
                voiceOnly: true,
                authType: AuthType.USE_OPENAI,
                baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              },
            ]),
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--voice qwen3-asr-flash',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('qwen3-asr-flash'),
      });
    });

    it('should reject fastOnly models from --voice selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --voice fast-model',
          name: 'model',
          args: '--voice fast-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'fast-model', label: 'Fast', fastOnly: true },
            ]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--voice fast-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('fast-model'),
      });
    });

    it('should reject fastOnly models from --vision selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --vision fast-model',
          name: 'model',
          args: '--vision fast-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'fast-model', label: 'Fast', fastOnly: true },
            ]),
            setVisionModel: vi.fn(),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--vision fast-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('fast-model'),
      });
    });

    it('should reject voiceOnly models from --vision selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --vision voice-model',
          name: 'model',
          args: '--vision voice-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'voice-model', label: 'Voice', voiceOnly: true },
            ]),
            setVisionModel: vi.fn(),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--vision voice-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('voice-model'),
      });
    });
  });

  describe('scope flags', () => {
    function setupContext() {
      const mockConfig = createMockConfig({
        model: 'test-model',
        authType: AuthType.USE_OPENAI,
      });
      (
        mockConfig as Partial<Config> & { [key: string]: unknown }
      ).getAvailableModelsForAuthType = vi.fn().mockReturnValue([]);
      (
        mockConfig as Partial<Config> & { [key: string]: unknown }
      ).getAllConfiguredModels = vi.fn().mockReturnValue([]);
      mockContext.services.config = mockConfig as Config;
      return mockContext;
    }

    it('should include persistScope in dialog return for /model --project', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--project');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'model',
        persistScope: 'workspace',
      });
    });

    it('should include persistScope in dialog return for /model --global', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--global');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'model',
        persistScope: 'user',
      });
    });

    it('should include persistScope for /model --project --fast dialog', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--project --fast');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'fast-model',
        persistScope: 'workspace',
      });
    });

    it('should include persistScope for /model --global --voice dialog', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--global --voice');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'voice-model',
        persistScope: 'user',
      });
    });

    it('should include persistScope for /model --project --vision dialog', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--project --vision');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'vision-model',
        persistScope: 'workspace',
      });
    });

    it('should include persistScope for /model --global --image dialog', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--global --image');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'image-model',
        persistScope: 'user',
      });
    });

    it('should parse scope flags in any position', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--fast --project');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'fast-model',
        persistScope: 'workspace',
      });
    });

    it('should show scope suffix in fast model confirmation', async () => {
      const setValue = vi.fn();
      const settings = {
        ...createMockSettings(setValue),
        _merged: {},
        computeMergedSettings: vi.fn(),
        isTrusted: true,
      } as unknown as LoadedSettings;
      const ctx = setupContext();
      ctx.services.settings = settings;
      const cfg = ctx.services.config as unknown as Partial<Config> & {
        [key: string]: unknown;
      };
      cfg.getAllConfiguredModels = vi
        .fn()
        .mockReturnValue([
          { id: 'qwen3-coder-flash', voiceOnly: false, fastOnly: true },
        ]);
      cfg.setFastModel = vi.fn();
      const result = await modelCommand.action!(
        ctx,
        '--project --fast qwen3-coder-flash',
      );
      expect(result).toMatchObject({
        type: 'message',
        content: expect.stringContaining('(this project)'),
      });
      expect(setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'fastModel',
        'qwen3-coder-flash',
      );
    });

    it('should persist to global scope with --global', async () => {
      const setValue = vi.fn();
      const settings = {
        ...createMockSettings(setValue),
        _merged: {},
        computeMergedSettings: vi.fn(),
      } as unknown as LoadedSettings;
      const ctx = setupContext();
      ctx.services.settings = settings;
      const cfg = ctx.services.config as unknown as Partial<Config> & {
        [key: string]: unknown;
      };
      cfg.getAllConfiguredModels = vi
        .fn()
        .mockReturnValue([
          { id: 'qwen3-coder-flash', voiceOnly: false, fastOnly: true },
        ]);
      cfg.setFastModel = vi.fn();
      const result = await modelCommand.action!(
        ctx,
        '--global --fast qwen3-coder-flash',
      );
      expect(result).toMatchObject({
        type: 'message',
        content: expect.stringContaining('(global)'),
      });
      expect(setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'fastModel',
        'qwen3-coder-flash',
      );
    });

    it('should reject --project when workspace is untrusted', async () => {
      const setValue = vi.fn();
      const settings = {
        ...createMockSettings(setValue),
        _merged: {},
        computeMergedSettings: vi.fn(),
        isTrusted: false,
      } as unknown as LoadedSettings;
      const ctx = setupContext();
      ctx.services.settings = settings;
      const result = await modelCommand.action!(ctx, '--project qwen-max');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('untrusted'),
      });
      expect(setValue).not.toHaveBeenCalled();
    });

    it('should show scope suffix in main model confirmation', async () => {
      const setValue = vi.fn();
      const settings = {
        ...createMockSettings(setValue),
        _merged: {},
        computeMergedSettings: vi.fn(),
        isTrusted: true,
      } as unknown as LoadedSettings;
      const mockGenerator = {
        authType: AuthType.USE_OPENAI,
        model: 'qwen-max',
      };
      const ctx = setupContext();
      ctx.services.settings = settings;
      const cfg = ctx.services.config as unknown as Partial<Config> & {
        [key: string]: unknown;
      };
      cfg.getAvailableModelsForAuthType = vi
        .fn()
        .mockReturnValue([
          { id: 'qwen-max', voiceOnly: false, fastOnly: false },
        ]);
      cfg.switchModel = vi.fn().mockResolvedValue(mockGenerator);
      const result = await modelCommand.action!(ctx, '--project qwen-max');
      expect(result).toMatchObject({
        type: 'message',
        content: expect.stringContaining('(this project)'),
      });
      expect(setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'model.name',
        'qwen-max',
      );
    });

    it('should not include persistScope when no scope flag is given', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'model',
      });
    });
  });
});

describe('isPickerOnlyModelInvocation', () => {
  it.each([
    '',
    '   ',
    '--fast',
    '--voice',
    '--vision',
    '--compaction',
    '--image',
    '--project',
    '--global',
    '--fast --project',
    '--vision --global',
    '  --fast   --voice  ',
  ])('treats %j as picker-only', (args) => {
    expect(isPickerOnlyModelInvocation(args)).toBe(true);
  });

  it.each([
    '--fast qwen3-coder-flash',
    '--vision qwen-vl-max',
    '--project qwen-max',
    '--fast --global qwen-max',
    '--invalid-flag',
    '--fastx',
    'qwen-max',
    'qwen-max write a one-off prompt',
  ])('treats %j as not picker-only', (args) => {
    expect(isPickerOnlyModelInvocation(args)).toBe(false);
  });
});

it('opens subscription model selection after startup failed before generator initialization', async () => {
  const context = createMockCommandContext({
    services: {
      config: {
        getContentGeneratorConfig: vi.fn().mockReturnValue(null),
        refreshSubscriptionModels: vi
          .fn()
          .mockResolvedValue({ models: ['replacement'], cached: false }),
        getModel: vi.fn().mockReturnValue('removed'),
      },
      settings: {
        ...createMockSettings(),
        merged: {
          security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
        },
      },
    },
  });
  const result = await modelCommand.action!(context, '');
  expect(result).toMatchObject({ type: 'dialog', dialog: 'model' });
});

it('opens the model picker after subscription expiry so other providers remain selectable', async () => {
  const context = createMockCommandContext({
    services: {
      config: {
        getContentGeneratorConfig: vi.fn().mockReturnValue(null),
        refreshSubscriptionModels: vi
          .fn()
          .mockRejectedValue(new SubscriptionOAuthError('session_changed')),
      },
      settings: {
        ...createMockSettings(),
        merged: {
          security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
        },
      },
    },
  });
  expect(await modelCommand.action!(context, '')).toMatchObject({
    type: 'dialog',
    dialog: 'model',
  });
});

it('reports catalog permission failures when explicitly selecting a subscription model', async () => {
  const context = createMockCommandContext({
    services: {
      config: {
        getContentGeneratorConfig: vi.fn().mockReturnValue(null),
        refreshSubscriptionModels: vi
          .fn()
          .mockRejectedValue(
            new SubscriptionOAuthError(
              'request_failed',
              403,
              'Your account cannot access this model catalog.',
            ),
          ),
      },
      settings: {
        ...createMockSettings(),
        merged: {
          security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
        },
      },
    },
  });
  expect(
    await modelCommand.action!(context, 'replacement(qwen-subscription)'),
  ).toMatchObject({
    type: 'message',
    messageType: 'error',
    content: 'Your account cannot access this model catalog.',
  });
});

it.each(['image', 'voice'] as const)(
  'saves the selected subscription %s route alongside its selector',
  async (scene) => {
    const setValue = vi.fn();
    const id =
      scene === 'image' ? 'qwen-image-3.0' : 'qwen-audio-3.0-asr-flash';
    const model = {
      id,
      label: id,
      authType: AuthType.QWEN_SUBSCRIPTION,
      baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
      subscriptionScenes: [scene],
      subscriptionChatModel: false,
      ...(scene === 'image'
        ? { imageOnly: true, supportsImageGeneration: true }
        : { voiceOnly: true }),
    };
    const config = {
      getAllConfiguredModels: vi.fn().mockReturnValue([model]),
      getAvailableModelsForAuthType: vi.fn().mockReturnValue([model]),
      refreshSubscriptionScenes: vi
        .fn()
        .mockResolvedValue({ scenes: { [scene]: [{ id }] }, cached: false }),
      resolveImageGenerationModel: vi.fn().mockReturnValue({
        model: id,
        authType: AuthType.QWEN_SUBSCRIPTION,
        baseUrl: 'https://api.qwen.ai/api/v1',
      }),
      setImageModel: vi.fn().mockResolvedValue(undefined),
    };
    const context = createMockCommandContext({
      services: { config, settings: createMockSettings(setValue) },
    });
    const result = await modelCommand.action!(
      context,
      `--${scene} qwen-subscription:${id}`,
    );
    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'modelProviders.qwen-subscription',
      [
        expect.objectContaining({
          id,
          subscriptionScenes: [scene],
          subscriptionChatModel: false,
        }),
      ],
    );
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      `${scene === 'image' ? 'image' : 'voice'}Model`,
      `qwen-subscription:${id}`,
    );
  },
);

it.each(['image', 'voice'] as const)(
  'does not select a saved subscription %s model absent from fresh discovery',
  async (scene) => {
    const id =
      scene === 'image' ? 'qwen-image-3.0' : 'qwen-audio-3.0-asr-flash';
    const model = {
      id,
      label: id,
      authType: AuthType.QWEN_SUBSCRIPTION,
      subscriptionScenes: [scene],
      subscriptionChatModel: false,
      ...(scene === 'image'
        ? { imageOnly: true, supportsImageGeneration: true }
        : { voiceOnly: true }),
    };
    const setValue = vi.fn();
    const setImageModel = vi.fn();
    const config = {
      getAllConfiguredModels: vi.fn(() => [model]),
      getAvailableModelsForAuthType: vi.fn(() => [model]),
      getSubscriptionModelIds: vi.fn(() => []),
      setImageModel,
    };
    const context = createMockCommandContext({
      services: { config, settings: createMockSettings(setValue) },
    });
    for (let i = 0; i < 2; i++) {
      expect(
        await modelCommand.action!(
          context,
          `--${scene} qwen-subscription:${id}`,
        ),
      ).toMatchObject({ type: 'message', messageType: 'error' });
    }
    expect(setValue).not.toHaveBeenCalled();
    expect(setImageModel).not.toHaveBeenCalled();
  },
);

it.each(['fast', 'compaction'] as const)(
  'stores the current subscription %s definition for a bare ID shared with an API Key provider',
  async (scene) => {
    const setValue = vi.fn();
    const model = {
      id: 'shared',
      label: 'Shared',
      authType: AuthType.QWEN_SUBSCRIPTION,
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      subscriptionChatModel: false,
      subscriptionScenes: [scene],
    };
    const models = [model, { ...model, authType: AuthType.USE_OPENAI }];
    const config = {
      getContentGeneratorConfig: () => ({
        authType: AuthType.QWEN_SUBSCRIPTION,
        model: 'main',
      }),
      getAllConfiguredModels: () => models,
      getAvailableModelsForAuthType: (auth: AuthType) =>
        models.filter((m) => m.authType === auth),
      getSubscriptionModelIds: () => ['shared'],
      setFastModel: vi.fn(),
      setCompactionModel: vi.fn(),
    };
    const context = createMockCommandContext({
      services: { config, settings: createMockSettings(setValue) },
    });
    expect(
      await modelCommand.action!(context, `--${scene} shared`),
    ).toMatchObject({ messageType: 'info' });
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'modelProviders.qwen-subscription',
      [expect.objectContaining({ id: 'shared', subscriptionScenes: [scene] })],
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      `${scene}Model`,
      'shared',
    );
  },
);

it('rejects a shadowed subscription primary definition before switching the runtime', async () => {
  const model = {
    id: 'selected',
    label: 'Selected',
    authType: AuthType.QWEN_SUBSCRIPTION,
    baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
    subscriptionChatModel: true,
  };
  const switchModel = vi.fn();
  const setValue = vi.fn();
  const settings = createMockSettings(setValue) as LoadedSettings;
  const forScope = settings.forScope;
  settings.forScope = (scope) =>
    scope === SettingScope.System
      ? ({
          settings: { modelProviders: { 'qwen-subscription': [] } },
          originalSettings: {},
          path: '/mock/settings.json',
        } as ReturnType<LoadedSettings['forScope']>)
      : forScope(scope);
  const config = {
    getAllConfiguredModels: () => [model],
    getAvailableModelsForAuthType: () => [model],
    getSubscriptionModelIds: () => [model.id],
    refreshSubscriptionModels: vi
      .fn()
      .mockResolvedValue({ models: [model.id] }),
    getContentGeneratorConfig: () => ({
      authType: AuthType.USE_OPENAI,
      model: 'previous',
    }),
    switchModel,
  };
  const context = createMockCommandContext({ services: { config, settings } });
  await expect(
    modelCommand.action!(context, 'selected(qwen-subscription)'),
  ).rejects.toThrow('higher-precedence');
  expect(switchModel).not.toHaveBeenCalled();
  expect(setValue).not.toHaveBeenCalled();
});
