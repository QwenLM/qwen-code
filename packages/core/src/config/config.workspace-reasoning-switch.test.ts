/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  AuthType,
  resolveContentGeneratorConfigWithSources,
  type ContentGeneratorConfig,
} from '../core/contentGenerator.js';
import { Config, type ConfigParameters } from './config.js';
import { DEFAULT_QWEN_MODEL } from './models.js';

vi.mock('../core/contentGenerator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../core/contentGenerator.js')>();
  return {
    ...actual,
    createContentGenerator: vi.fn().mockResolvedValue({
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      countTokens: vi.fn(),
      embedContent: vi.fn(),
    }),
    resolveContentGeneratorConfigWithSources: vi.fn(),
  };
});

type ModelRoute = NonNullable<
  ConfigParameters['modelProvidersConfig']
>[string][number];

function route(
  id: string,
  baseUrl: string,
  envKey: string,
  extra: Partial<ModelRoute> = {},
): ModelRoute {
  return { id, name: id, baseUrl, envKey, ...extra };
}

function workspaceConfig(
  authType: AuthType,
  model: string,
  baseUrl: string,
  models: ModelRoute[],
  extra: Partial<ConfigParameters> = {},
): Config {
  return new Config({
    sessionId: 'workspace-reasoning-switch',
    targetDir: process.cwd(),
    cwd: process.cwd(),
    debugMode: false,
    model,
    authType,
    workspaceModelPreferences: true,
    modelPreferences: {},
    initialModelRegistryBaseUrl: baseUrl,
    modelProvidersConfig: { [authType]: models },
    ...extra,
  });
}

function stubResolver(baseUrl: string): void {
  vi.mocked(resolveContentGeneratorConfigWithSources).mockImplementation(
    (_config, authType, generationConfig, sources) => ({
      config: {
        ...generationConfig,
        authType,
        model: generationConfig?.model ?? 'model-a',
        apiKey: 'test-key',
        baseUrl,
      } as ContentGeneratorConfig,
      sources: { ...sources },
    }),
  );
}

describe('Config workspace reasoning preference on model switch', () => {
  it('uses the target model default after a full-refresh switch with empty preferences', async () => {
    const baseUrl = 'https://workspace.example.com/v1';
    const config = workspaceConfig(AuthType.USE_OPENAI, 'model-a', baseUrl, [
      route('model-a', baseUrl, 'API_KEY_A', {
        generationConfig: { reasoning: { effort: 'xhigh' } },
      }),
      route('model-b', baseUrl, 'API_KEY_B', {
        generationConfig: { reasoning: { effort: 'low' } },
      }),
    ]);
    stubResolver(baseUrl);

    await config.refreshAuth(AuthType.USE_OPENAI);
    expect(config.getReasoningEffort()).toBe('xhigh');

    await config.switchModel(AuthType.USE_OPENAI, 'model-b');

    expect(config.getContentGeneratorConfig().model).toBe('model-b');
    expect(config.getReasoningEffort()).toBe('low');
  });

  it('clears the previous effort when the target model has no built-in default', async () => {
    const baseUrl = 'https://workspace.example.com/v1';
    const config = workspaceConfig(AuthType.USE_OPENAI, 'model-a', baseUrl, [
      route('model-a', baseUrl, 'API_KEY_A', {
        generationConfig: { reasoning: { effort: 'xhigh' } },
      }),
      route('model-b', baseUrl, 'API_KEY_B'),
    ]);
    stubResolver(baseUrl);

    await config.refreshAuth(AuthType.USE_OPENAI);
    expect(config.getReasoningEffort()).toBe('xhigh');

    await config.switchModel(AuthType.USE_OPENAI, 'model-b');

    expect(config.getContentGeneratorConfig().model).toBe('model-b');
    expect(config.getContentGeneratorConfig().reasoning).toBeUndefined();
  });

  it.each<{
    legacy: 'low' | 'medium';
    targetDefault: 'low';
    expected: 'low' | 'medium';
  }>([
    { legacy: 'low', targetDefault: 'low', expected: 'low' },
    { legacy: 'medium', targetDefault: 'low', expected: 'medium' },
  ])(
    'uses the target default or legacy fallback on a full-refresh switch (legacy=$legacy, target=$targetDefault)',
    async ({ legacy, targetDefault, expected }) => {
      const baseUrl = 'https://workspace.example.com/v1';
      const config = workspaceConfig(
        AuthType.USE_OPENAI,
        'model-a',
        baseUrl,
        [
          route('model-a', baseUrl, 'API_KEY_A', {
            generationConfig: { reasoning: { effort: 'xhigh' } },
          }),
          route('model-b', baseUrl, 'API_KEY_B', {
            generationConfig: { reasoning: { effort: targetDefault } },
          }),
        ],
        { modelPreferenceDefaultEffort: legacy },
      );
      stubResolver(baseUrl);

      await config.refreshAuth(AuthType.USE_OPENAI);
      expect(config.getReasoningEffort()).toBe('xhigh');

      await config.switchModel(AuthType.USE_OPENAI, 'model-b');

      expect(config.getContentGeneratorConfig().model).toBe('model-b');
      expect(config.getReasoningEffort()).toBe(expected);
    },
  );

  it('uses the target model default on the OAuth hot switch with empty preferences', async () => {
    let resolved: ContentGeneratorConfig = {
      authType: AuthType.QWEN_OAUTH,
      model: 'model-a',
      apiKey: 'test-key',
      reasoning: { effort: 'xhigh' },
    };
    vi.mocked(resolveContentGeneratorConfigWithSources).mockImplementation(
      (_config, authType, generationConfig, sources) => ({
        config: {
          ...generationConfig,
          ...resolved,
          authType,
        } as ContentGeneratorConfig,
        sources: { ...sources },
      }),
    );
    const config = new Config({
      sessionId: 'workspace-reasoning-switch',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'model-a',
      workspaceModelPreferences: true,
      modelPreferences: {},
    });

    await config.refreshAuth(AuthType.QWEN_OAUTH);
    expect(config.getReasoningEffort()).toBe('xhigh');

    resolved = {
      authType: AuthType.QWEN_OAUTH,
      model: 'model-b',
      apiKey: 'test-key',
      reasoning: { effort: 'low' },
    };
    await (
      config as unknown as {
        handleModelChange(
          authType: AuthType,
          requiresRefresh: boolean,
        ): Promise<void>;
      }
    ).handleModelChange(AuthType.QWEN_OAUTH, false);

    expect(config.getContentGeneratorConfig().model).toBe('model-b');
    expect(config.getReasoningEffort()).toBe('low');
  });

  it('uses the target default on the OAuth hot switch when a legacy global effort exists', async () => {
    let resolved: ContentGeneratorConfig = {
      authType: AuthType.QWEN_OAUTH,
      model: 'model-a',
      apiKey: 'test-key',
      reasoning: { effort: 'xhigh' },
    };
    vi.mocked(resolveContentGeneratorConfigWithSources).mockImplementation(
      (_config, authType, generationConfig, sources) => ({
        config: {
          ...generationConfig,
          ...resolved,
          authType,
        } as ContentGeneratorConfig,
        sources: { ...sources },
      }),
    );
    const config = new Config({
      sessionId: 'workspace-reasoning-switch',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'model-a',
      workspaceModelPreferences: true,
      modelPreferences: {},
      modelPreferenceDefaultEffort: 'low',
    });

    await config.refreshAuth(AuthType.QWEN_OAUTH);
    expect(config.getReasoningEffort()).toBe('xhigh');

    resolved = {
      authType: AuthType.QWEN_OAUTH,
      model: 'model-b',
      apiKey: 'test-key',
      reasoning: { effort: 'low' },
    };
    await (
      config as unknown as {
        handleModelChange(
          authType: AuthType,
          requiresRefresh: boolean,
        ): Promise<void>;
      }
    ).handleModelChange(AuthType.QWEN_OAUTH, false);

    expect(config.getContentGeneratorConfig().model).toBe('model-b');
    expect(config.getReasoningEffort()).toBe('low');
  });

  it('clears stale reasoning when switching to a raw model id', async () => {
    const baseUrl = 'https://workspace.example.com/v1';
    const config = new Config({
      sessionId: 'workspace-reasoning-switch',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'model-a',
      authType: AuthType.USE_OPENAI,
      workspaceModelPreferences: true,
      modelPreferences: {},
      generationConfig: {
        model: 'model-a',
        baseUrl,
        apiKey: 'test-key',
        reasoning: { effort: 'xhigh' },
      },
    });
    stubResolver(baseUrl);

    await config.refreshAuth(AuthType.USE_OPENAI);
    expect(config.getReasoningEffort()).toBe('xhigh');

    await config.setModel('raw-model-b');

    expect(config.getContentGeneratorConfig().model).toBe('raw-model-b');
    expect(config.getContentGeneratorConfig().reasoning).toBeUndefined();
    expect(config.getReasoningEffort()).toBeUndefined();

    config.setReasoningEffort('medium');
    await config.refreshAuth(AuthType.USE_OPENAI);
    expect(config.getReasoningEffort()).toBe('medium');
  });

  it('clears stale reasoning when switching to the OAuth coder model', async () => {
    vi.mocked(resolveContentGeneratorConfigWithSources).mockImplementation(
      (_config, authType, generationConfig, sources) => ({
        config: {
          ...generationConfig,
          authType,
          model: generationConfig?.model ?? 'oauth-preset-model',
          apiKey: 'test-key',
        } as ContentGeneratorConfig,
        sources: { ...sources },
      }),
    );
    const config = new Config({
      sessionId: 'workspace-reasoning-switch',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'oauth-preset-model',
      authType: AuthType.QWEN_OAUTH,
      workspaceModelPreferences: true,
      modelPreferences: {},
      generationConfig: {
        model: 'oauth-preset-model',
        baseUrl: 'DYNAMIC_QWEN_OAUTH_BASE_URL',
        apiKey: 'QWEN_OAUTH_DYNAMIC_TOKEN',
        reasoning: { effort: 'xhigh' },
      },
    });

    await config.refreshAuth(AuthType.QWEN_OAUTH);
    expect(config.getReasoningEffort()).toBe('xhigh');

    await config.setModel(DEFAULT_QWEN_MODEL);

    expect(config.getContentGeneratorConfig().model).toBe(DEFAULT_QWEN_MODEL);
    expect(config.getContentGeneratorConfig().reasoning).toBeUndefined();
    expect(config.getReasoningEffort()).toBeUndefined();
  });

  it('clears the previous effort when switching back to a runtime snapshot without reasoning', async () => {
    const baseUrl = 'https://workspace.example.com/v1';
    const config = new Config({
      sessionId: 'workspace-reasoning-switch',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'raw-model',
      authType: AuthType.USE_OPENAI,
      workspaceModelPreferences: true,
      modelPreferences: {},
      generationConfig: {
        model: 'raw-model',
        baseUrl,
        apiKey: 'raw-key',
      },
      modelProvidersConfig: {
        [AuthType.USE_OPENAI]: [
          route('model-b', baseUrl, 'API_KEY_B', {
            generationConfig: { reasoning: { effort: 'xhigh' } },
          }),
        ],
      },
    });
    const snapshotId = config.getModelsConfig().detectAndCaptureRuntimeModel();
    expect(snapshotId).toBe('$runtime|openai|raw-model');
    stubResolver(baseUrl);

    await config.refreshAuth(AuthType.USE_OPENAI);
    expect(config.getReasoningEffort()).toBeUndefined();

    await config.switchModel(AuthType.USE_OPENAI, 'model-b');
    expect(config.getReasoningEffort()).toBe('xhigh');

    await config.switchModel(AuthType.USE_OPENAI, snapshotId!);

    expect(config.getContentGeneratorConfig().model).toBe('raw-model');
    expect(config.getReasoningEffort()).toBeUndefined();
  });

  it('preserves a runtime snapshot own reasoning across a registry round-trip', async () => {
    const baseUrl = 'https://workspace.example.com/v1';
    const config = new Config({
      sessionId: 'workspace-reasoning-switch',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'raw-model',
      authType: AuthType.USE_OPENAI,
      modelPreferences: {},
      generationConfig: {
        model: 'raw-model',
        baseUrl,
        apiKey: 'raw-key',
        reasoning: { effort: 'high' },
      },
      modelProvidersConfig: {
        [AuthType.USE_OPENAI]: [
          route('model-b', baseUrl, 'API_KEY_B', {
            generationConfig: { reasoning: { effort: 'xhigh' } },
          }),
        ],
      },
    });
    const snapshotId = config.getModelsConfig().detectAndCaptureRuntimeModel();
    expect(snapshotId).toBe('$runtime|openai|raw-model');
    stubResolver(baseUrl);

    await config.refreshAuth(AuthType.USE_OPENAI);
    expect(config.getReasoningEffort()).toBe('high');

    await config.switchModel(AuthType.USE_OPENAI, 'model-b');
    expect(config.getReasoningEffort()).toBe('xhigh');

    await config.switchModel(AuthType.USE_OPENAI, snapshotId!);

    expect(config.getContentGeneratorConfig().model).toBe('raw-model');
    expect(config.getReasoningEffort()).toBe('high');
  });

  it('keeps a session reasoning effort when preferences reapply over a default-off baseline', async () => {
    const baseUrl = 'https://workspace.example.com/v1';
    const config = new Config({
      sessionId: 'session-effort-default-off',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'model-a',
      authType: AuthType.USE_OPENAI,
      modelPreferences: {},
      initialModelRegistryBaseUrl: baseUrl,
      modelProvidersConfig: {
        [AuthType.USE_OPENAI]: [
          route('model-a', baseUrl, 'API_KEY_A', {
            generationConfig: { reasoning: false },
          }),
        ],
      },
    });
    vi.mocked(resolveContentGeneratorConfigWithSources).mockImplementation(
      (_config, authType, generationConfig, sources) => ({
        config: {
          ...generationConfig,
          authType,
          model: generationConfig?.model ?? 'model-a',
          apiKey: 'test-key',
          baseUrl,
          reasoning: false,
        } as ContentGeneratorConfig,
        sources: { ...sources },
      }),
    );

    await config.refreshAuth(AuthType.USE_OPENAI);
    expect(config.getContentGeneratorConfig().reasoning).toBe(false);

    config.getContentGeneratorConfig().reasoning = { effort: 'high' };
    config.setReasoningEffort('high');
    expect(config.getReasoningEffort()).toBe('high');

    config.setModelPreferences({}, 'contextWindow');

    expect(config.getReasoningEffort()).toBe('high');
  });

  it('reapplies a changed legacy default effort to workspace sessions without per-model preferences', async () => {
    const baseUrl = 'https://workspace.example.com/v1';
    const config = workspaceConfig(
      AuthType.USE_OPENAI,
      'model-a',
      baseUrl,
      [route('model-a', baseUrl, 'API_KEY_A')],
      {
        generationConfig: {
          model: 'model-a',
          baseUrl,
          apiKey: 'test-key',
          reasoning: { effort: 'low' },
        },
      },
    );
    stubResolver(baseUrl);

    await config.refreshAuth(AuthType.USE_OPENAI);
    expect(config.getReasoningEffort()).toBe('low');

    config.setWorkspaceModelPreferences({}, 'high');

    expect(config.getReasoningEffort()).toBe('high');
  });

  it('resets reasoning cleanly when switching cross-provider from anthropic to gemini-4-neon-xhigh', async () => {
    const anthropicUrl = 'https://anthropic.example.com';
    const geminiUrl = 'https://gemini.example.com';
    const config = new Config({
      sessionId: 'cross-provider-gemini-switch',
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_ANTHROPIC,
      workspaceModelPreferences: true,
      modelPreferences: {},
      initialModelRegistryBaseUrl: anthropicUrl,
      modelProvidersConfig: {
        [AuthType.USE_ANTHROPIC]: [
          route('gpt-6.3-astra', anthropicUrl, 'ANTHROPIC_KEY', {
            generationConfig: { reasoning: { effort: 'xhigh' } },
          }),
          route('claude-off', anthropicUrl, 'ANTHROPIC_KEY', {
            generationConfig: { reasoning: false },
          }),
        ],
        [AuthType.USE_GEMINI]: [
          route('gemini-4-neon-xhigh', geminiUrl, 'GEMINI_KEY'),
          route('gemini-4-neon-xhigh-preset', geminiUrl, 'GEMINI_KEY', {
            generationConfig: { reasoning: { effort: 'xhigh' } },
          }),
        ],
      },
    });
    vi.mocked(resolveContentGeneratorConfigWithSources).mockImplementation(
      (_cfg, authType, generationConfig, sources) => ({
        config: {
          ...generationConfig,
          authType,
          model: generationConfig?.model ?? 'gpt-6.3-astra',
          apiKey: 'test-key',
          baseUrl: authType === AuthType.USE_GEMINI ? geminiUrl : anthropicUrl,
        } as ContentGeneratorConfig,
        sources: { ...sources },
      }),
    );

    await config.refreshAuth(AuthType.USE_ANTHROPIC);
    expect(config.getReasoningEffort()).toBe('xhigh');

    // Switching to gemini-4-neon-xhigh without a model-level preset clears the
    // prior Anthropic override so Gemini's built-in default (HIGH) applies.
    await config.switchModel(AuthType.USE_GEMINI, 'gemini-4-neon-xhigh');
    expect(config.getContentGeneratorConfig().authType).toBe(
      AuthType.USE_GEMINI,
    );
    expect(config.getContentGeneratorConfig().model).toBe(
      'gemini-4-neon-xhigh',
    );
    expect(config.getContentGeneratorConfig().reasoning).toBeUndefined();

    // Switching from an Anthropic route with reasoning disabled to a Gemini
    // route with explicit xhigh preset preserves the target xhigh preset and
    // does not leak `reasoning: false`.
    await config.switchModel(AuthType.USE_ANTHROPIC, 'claude-off');
    expect(config.getContentGeneratorConfig().reasoning).toBe(false);

    await config.switchModel(AuthType.USE_GEMINI, 'gemini-4-neon-xhigh-preset');
    expect(config.getContentGeneratorConfig().reasoning).toEqual({
      effort: 'xhigh',
    });
    expect(config.getReasoningEffort()).toBe('xhigh');
  });
});
