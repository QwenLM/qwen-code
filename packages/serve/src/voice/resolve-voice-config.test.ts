/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelsConfig } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadSettings: vi.fn(),
  readSettingsSnapshot: vi.fn(),
  getAuthTypeFromEnv: vi.fn(),
  resolveCliGenerationConfig: vi.fn(),
  resolveVoiceTranscriptionConfig: vi.fn(),
  isStreamingVoiceModel: vi.fn(),
}));

vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: mocks.loadSettings,
  readModelPolicyOptions: () => ({
    allowedModelBaseUrls: undefined,
    qwenOAuthBuiltinsDisabled: false,
    allowedBaseUrlsWorkspaceOnly: false,
  }),
  readSettingsSnapshot: mocks.readSettingsSnapshot,
}));

vi.mock('../support/utils/modelConfigUtils.js', () => ({
  getAuthTypeFromEnv: mocks.getAuthTypeFromEnv,
  resolveCliGenerationConfig: mocks.resolveCliGenerationConfig,
}));

vi.mock('../support/services/voice-transcriber.js', () => ({
  resolveVoiceTranscriptionConfig: mocks.resolveVoiceTranscriptionConfig,
  isStreamingVoiceModel: mocks.isStreamingVoiceModel,
}));

const originalDashscopeApiKey = process.env['DASHSCOPE_API_KEY'];

describe('loadDaemonVoiceContext', () => {
  afterEach(() => {
    if (originalDashscopeApiKey === undefined) {
      delete process.env['DASHSCOPE_API_KEY'];
    } else {
      process.env['DASHSCOPE_API_KEY'] = originalDashscopeApiKey;
    }
    vi.resetModules();
    vi.resetAllMocks();
  });

  it('uses the resolved API auth type instead of the raw OpenAI selection', async () => {
    mocks.readSettingsSnapshot.mockReturnValue({
      merged: { voiceModel: 'qwen3-asr-flash', modelProviders: {} },
    });
    mocks.getAuthTypeFromEnv.mockReturnValue(AuthType.USE_OPENAI);
    mocks.resolveCliGenerationConfig.mockReturnValue({
      authType: AuthType.USE_OPENAI_RESPONSES,
      generationConfig: {},
      sources: {},
    });
    const { loadDaemonVoiceContext } = await import(
      './resolve-voice-config.js'
    );
    const context = loadDaemonVoiceContext('/work/voice', {
      env: {},
      workspaceTrusted: true,
    });
    expect((context.models as ModelsConfig).getCurrentAuthType()).toBe(
      AuthType.USE_OPENAI_RESPONSES,
    );
  });

  it('uses the injected runtime env for voice auth and model config resolution', async () => {
    const injectedEnv = {
      DASHSCOPE_API_KEY: 'runtime-key',
      OPENAI_API_KEY: 'runtime-openai-key',
    };
    process.env['DASHSCOPE_API_KEY'] = 'process-key';
    mocks.readSettingsSnapshot.mockReturnValue({
      merged: {
        voiceModel: 'qwen3-asr-flash',
        modelProviders: {},
      },
    });
    mocks.getAuthTypeFromEnv.mockReturnValue(AuthType.USE_OPENAI);
    mocks.resolveCliGenerationConfig.mockReturnValue({
      generationConfig: {},
      sources: {},
    });
    mocks.isStreamingVoiceModel.mockReturnValue(false);

    const { loadDaemonVoiceContext } = await import(
      './resolve-voice-config.js'
    );
    const context = loadDaemonVoiceContext('/work/voice', {
      env: injectedEnv,
      workspaceTrusted: true,
    });

    expect(context.voiceModel).toBe('qwen3-asr-flash');
    expect(context.env).toBe(injectedEnv);
    expect(mocks.getAuthTypeFromEnv).toHaveBeenCalledWith(injectedEnv);
    expect(mocks.resolveCliGenerationConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedAuthType: AuthType.USE_OPENAI,
        env: injectedEnv,
      }),
    );
    expect(mocks.resolveVoiceTranscriptionConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        env: injectedEnv,
        settings: expect.objectContaining({
          merged: expect.objectContaining({ voiceModel: 'qwen3-asr-flash' }),
        }),
        voiceModel: 'qwen3-asr-flash',
      }),
    );
    expect(mocks.readSettingsSnapshot).toHaveBeenCalledWith('/work/voice', {
      environment: injectedEnv,
      workspaceTrusted: true,
      tolerateUnsupportedVersion: true,
    });
    expect(mocks.loadSettings).not.toHaveBeenCalled();
  });

  it('resolves providerProtocol-mapped custom provider groups for voice', async () => {
    // Managed deployments can place a gateway under a custom provider-group
    // id; the daemon's ModelsConfig must thread providerProtocol through so
    // the voice resolver sees the same configured models the CLI would.
    mocks.readSettingsSnapshot.mockReturnValue({
      merged: {
        voiceModel: 'qwen3-asr-flash',
        modelProviders: {
          'internal-asr': [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
        providerProtocol: { 'internal-asr': 'openai' },
      },
    });
    mocks.getAuthTypeFromEnv.mockReturnValue(AuthType.USE_OPENAI);
    mocks.resolveCliGenerationConfig.mockReturnValue({
      generationConfig: {},
      sources: {},
    });
    mocks.isStreamingVoiceModel.mockReturnValue(false);

    const { loadDaemonVoiceContext } = await import(
      './resolve-voice-config.js'
    );
    loadDaemonVoiceContext('/work/voice', { env: {}, workspaceTrusted: true });

    const modelsArg = mocks.resolveVoiceTranscriptionConfig.mock.calls[0][0]
      .config as { getAllConfiguredModels(): Array<{ id: string }> };
    expect(
      modelsArg.getAllConfiguredModels().map((model) => model.id),
    ).toContain('qwen3-asr-flash');
  });

  it('skips workspace settings when the runtime is untrusted', async () => {
    mocks.readSettingsSnapshot.mockReturnValue({
      merged: {
        voiceModel: 'qwen3-asr-flash',
        modelProviders: {},
      },
    });
    mocks.getAuthTypeFromEnv.mockReturnValue(AuthType.USE_OPENAI);
    mocks.resolveCliGenerationConfig.mockReturnValue({
      generationConfig: {},
      sources: {},
    });
    mocks.isStreamingVoiceModel.mockReturnValue(false);

    const { loadDaemonVoiceContext } = await import(
      './resolve-voice-config.js'
    );
    loadDaemonVoiceContext('/work/voice', {
      env: {},
      workspaceTrusted: false,
    });

    expect(mocks.readSettingsSnapshot).toHaveBeenCalledWith('/work/voice', {
      environment: {},
      workspaceTrusted: false,
      tolerateUnsupportedVersion: true,
    });
    expect(mocks.loadSettings).not.toHaveBeenCalled();
  });
});
