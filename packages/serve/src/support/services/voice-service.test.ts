/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { modelChannelKey } from '@qwen-code/qwen-code-core/telemetry/model-channel.js';
import {
  LoadedSettings,
  SettingScope,
  type SettingsFile,
} from '@qwen-code/settings/config/settings.js';
import type { Settings } from '@qwen-code/settings/config/settingsSchema.js';
import {
  buildWorkspaceVoiceSettingsWrites,
  buildWorkspaceVoiceStatus,
  createVoiceModelSource,
  hasConfiguredBatchVoiceTranscriptionModel,
  listAvailableVoiceModels,
  transcribeWorkspaceVoiceAudio,
  validateWorkspaceVoiceConfig,
  validateWorkspaceVoiceModel,
  validateWorkspaceVoiceState,
  WorkspaceVoiceError,
} from './voice-service.js';

function settingsFile(settings: Settings): SettingsFile {
  return {
    settings,
    originalSettings: structuredClone(settings),
    path: '/settings.json',
  };
}

function makeSettings(opts: {
  user?: Settings;
  workspace?: Settings;
  isTrusted?: boolean;
}): LoadedSettings {
  return new LoadedSettings(
    settingsFile({}),
    settingsFile({}),
    settingsFile(opts.user ?? {}),
    settingsFile(opts.workspace ?? {}),
    opts.isTrusted ?? true,
    new Set(),
  );
}

function expectWorkspaceVoiceError(action: () => unknown, code: string): void {
  let caught: unknown;
  try {
    action();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WorkspaceVoiceError);
  expect(caught).toMatchObject({ code });
}

describe('voice service', () => {
  it.each([SettingScope.User, SettingScope.Workspace])(
    'keeps provider placeholders and inherited routes in voice writes to %s',
    (scope) => {
      const rawModel = {
        id: 'saved-main',
        baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
        subscriptionChatModel: true,
        generationConfig: {
          customHeaders: { 'X-Private': '${VOICE_PRIVATE_HEADER}' },
        },
      };
      const settings = makeSettings({
        user: { modelProviders: { 'qwen-subscription': [rawModel] } },
      });
      settings.user.settings.modelProviders![
        'qwen-subscription'
      ]![0]!.generationConfig!.customHeaders!['X-Private'] =
        'private-voice-fixture';
      settings.recomputeMerged();
      const writes = buildWorkspaceVoiceSettingsWrites(
        settings,
        { voiceModel: 'qwen-subscription:new-asr' },
        {
          scopeOverride: scope,
          modelSource: {
            getAllConfiguredModels: () => [
              {
                id: 'new-asr',
                label: 'New ASR',
                authType: AuthType.QWEN_SUBSCRIPTION,
                baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
                subscriptionScenes: ['voice'],
                voiceOnly: true,
                subscriptionChatModel: false,
              },
            ],
          },
        },
      );
      const providerWrite = writes.find(
        (write) => write.key === 'modelProviders.qwen-subscription',
      )!;
      expect(providerWrite.scope).toBe(scope);
      expect(JSON.stringify(providerWrite.value)).toContain(
        '${VOICE_PRIVATE_HEADER}',
      );
      expect(JSON.stringify(providerWrite.value)).not.toContain(
        'private-voice-fixture',
      );
      expect(providerWrite.value).toEqual([
        expect.objectContaining({ id: 'saved-main' }),
        expect.objectContaining({ id: 'new-asr' }),
      ]);
    },
  );

  it.each(['openai:', 'qwen-subscription:'])(
    'treats malformed selector %s as an unknown voice model',
    (selector) => {
      const settings = makeSettings({});
      expectWorkspaceVoiceError(
        () => validateWorkspaceVoiceConfig(settings, selector),
        'unknown_voice_model',
      );
      expect(() => validateWorkspaceVoiceConfig(settings, selector)).toThrow(
        expect.objectContaining({ status: 400 }),
      );
    },
  );
  const originalDashscopeKey = process.env['DASHSCOPE_API_KEY'];

  afterEach(() => {
    if (originalDashscopeKey === undefined) {
      delete process.env['DASHSCOPE_API_KEY'];
    } else {
      process.env['DASHSCOPE_API_KEY'] = originalDashscopeKey;
    }
  });

  it('builds the voice registry under the full model policy (R5-1)', () => {
    // A workspace-only allowlist narrows providers but keeps the built-in
    // Qwen OAuth models — the same registry a session builds (issue #12805).
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [{ id: 'ext', baseUrl: 'https://external-llm.example/v1' }],
        },
      },
      workspace: { model: { allowedBaseUrls: ['https://corp.example'] } },
    });
    const ids = (
      createVoiceModelSource(settings) as {
        getAllConfiguredModels(): Array<{ id: string }>;
      }
    )
      .getAllConfiguredModels()
      .map((model) => model.id);
    expect(ids).toContain('coder-model');
    expect(ids).not.toContain('ext');
  });

  it('builds settings writes using voice and model persistence scopes', () => {
    const settings = makeSettings({
      workspace: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
        general: { voice: { enabled: false } },
      },
    });

    expect(
      buildWorkspaceVoiceSettingsWrites(settings, {
        enabled: true,
        mode: 'tap',
        language: 'english',
        voiceModel: 'qwen3-asr-flash',
      }),
    ).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'voiceModel',
        value: 'qwen3-asr-flash',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.mode',
        value: 'tap',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.language',
        value: 'english',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.enabled',
        value: true,
      },
    ]);
  });

  it('uses user scope for voice settings when workspace trust is not explicit', () => {
    const settings = makeSettings({
      workspace: {
        general: { voice: { enabled: false } },
      },
    });

    expect(
      buildWorkspaceVoiceSettingsWrites(
        settings,
        {
          mode: 'tap',
          language: 'english',
          enabled: true,
        },
        { workspaceTrusted: false },
      ),
    ).toEqual([
      {
        scope: SettingScope.User,
        key: 'general.voice.mode',
        value: 'tap',
      },
      {
        scope: SettingScope.User,
        key: 'general.voice.language',
        value: 'english',
      },
      {
        scope: SettingScope.User,
        key: 'general.voice.enabled',
        value: true,
      },
    ]);
  });

  it('uses user scope when a trusted workspace does not own voice enabled', () => {
    const settings = makeSettings({
      workspace: {
        general: { voice: { mode: 'hold' } },
      },
    });

    expect(
      buildWorkspaceVoiceSettingsWrites(
        settings,
        { mode: 'tap' },
        { workspaceTrusted: true },
      ),
    ).toEqual([
      {
        scope: SettingScope.User,
        key: 'general.voice.mode',
        value: 'tap',
      },
    ]);
  });

  it('applies a workspace scope override to every voice setting', () => {
    const settings = makeSettings({ user: {} });

    expect(
      buildWorkspaceVoiceSettingsWrites(
        settings,
        {
          voiceModel: 'qwen3-asr-flash',
          mode: 'tap',
          language: 'english',
          enabled: true,
        },
        { scopeOverride: SettingScope.Workspace },
      ),
    ).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'voiceModel',
        value: 'qwen3-asr-flash',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.mode',
        value: 'tap',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.language',
        value: 'english',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.enabled',
        value: true,
      },
    ]);
  });

  it('requires an effective voice model before enabling voice', () => {
    const settings = makeSettings({ user: {} });

    expect(() =>
      validateWorkspaceVoiceState(settings, { enabled: true }),
    ).toThrowError(WorkspaceVoiceError);
  });

  it('allows disabling voice without a configured voice model', () => {
    const settings = makeSettings({ user: {} });

    expect(() =>
      validateWorkspaceVoiceState(settings, { enabled: false }),
    ).not.toThrow();
  });

  it('detects configured batch transcription models', () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
        env: { DASHSCOPE_API_KEY: 'sk-secret' },
      },
    });

    expect(hasConfiguredBatchVoiceTranscriptionModel(settings)).toBe(true);
  });

  it('resolves voice models in providerProtocol-mapped custom provider groups', () => {
    // Managed deployments can place a gateway under a custom provider-group
    // id; with a providerProtocol mapping the voice surface must see the
    // model exactly like the rest of the CLI model surface does.
    const settings = makeSettings({
      user: {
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
        env: { DASHSCOPE_API_KEY: 'sk-secret' },
      },
    });

    expect(hasConfiguredBatchVoiceTranscriptionModel(settings)).toBe(true);
    expect(
      listAvailableVoiceModels(settings).map((model) => model.id),
    ).toContain('qwen3-asr-flash');
  });

  it('lists voice model metadata without leaking URL secrets', () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              name: 'Private transcription',
              baseUrl:
                'https://private-user:private-password@voice.example/v1?token=private-query#private-fragment',
              voiceOnly: true,
              envKey: 'DASHSCOPE_API_KEY',
              generationConfig: { contextWindowSize: 65536 },
            },
          ],
        },
      },
    });

    const models = listAvailableVoiceModels(settings);
    expect(models).toEqual([
      {
        id: 'qwen3-asr-flash',
        name: 'Private transcription',
        baseUrl: 'https://voice.example/v1',
        contextWindow: 65536,
        channelKey: modelChannelKey(
          'openai',
          'qwen3-asr-flash',
          'https://private-user:private-password@voice.example/v1?token=private-query#private-fragment',
          'DASHSCOPE_API_KEY',
        ),
        transport: 'qwen-asr-chat',
      },
    ]);
    expect(JSON.stringify(models)).not.toMatch(
      /private-user|private-password|private-query|private-fragment/,
    );
  });

  it.each(['user:pass@voice.example/v1', 'https:/user:pass@voice.example/v1'])(
    'omits malformed endpoint metadata (%s)',
    (baseUrl) => {
      const settings = makeSettings({
        user: {
          modelProviders: {
            openai: [
              { id: 'qwen3-asr-flash', baseUrl, envKey: 'DASHSCOPE_API_KEY' },
            ],
          },
        },
      });
      const models = listAvailableVoiceModels(settings);
      expect(models).toHaveLength(1);
      expect(models[0]?.baseUrl).toBeUndefined();
      expect(JSON.stringify(models)).not.toContain('pass@');
    },
  );

  it('rejects unknown, duplicate, and unsupported voice model selections', () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
            {
              id: 'gpt-4o-mini',
              baseUrl: 'https://api.openai.example/v1',
              envKey: 'OPENAI_API_KEY',
            },
          ],
        },
      },
    });

    expectWorkspaceVoiceError(
      () => validateWorkspaceVoiceModel(settings, 'not-configured'),
      'unknown_voice_model',
    );
    expectWorkspaceVoiceError(
      () => validateWorkspaceVoiceModel(settings, 'qwen3-asr-flash'),
      'ambiguous_voice_model',
    );
    expectWorkspaceVoiceError(
      () => validateWorkspaceVoiceModel(settings, 'gpt-4o-mini'),
      'unsupported_voice_model',
    );

    const candidates = listAvailableVoiceModels(settings);
    expect(candidates).toHaveLength(2);
    expect(candidates.map((model) => model.id)).toEqual([
      'openai:qwen3-asr-flash\0https://dashscope.aliyuncs.com/compatible-mode/v1',
      'openai:qwen3-asr-flash\0https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    ]);
    for (const candidate of candidates) {
      expect(validateWorkspaceVoiceModel(settings, candidate.id)).toMatchObject(
        {
          id: 'qwen3-asr-flash',
          transport: 'qwen-asr-chat',
        },
      );
    }
  });

  it('wraps invalid voice model configuration errors', () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
      },
    });

    expectWorkspaceVoiceError(
      () => validateWorkspaceVoiceConfig(settings, 'qwen3-asr-flash'),
      'invalid_voice_model',
    );
  });

  it('uses the supplied runtime environment for validation and transcription', async () => {
    process.env['DASHSCOPE_API_KEY'] = 'process-secret';
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
      },
    });
    const runtimeEnv = { DASHSCOPE_API_KEY: undefined };

    expectWorkspaceVoiceError(
      () =>
        validateWorkspaceVoiceState(
          settings,
          { enabled: true, voiceModel: 'qwen3-asr-flash' },
          { env: runtimeEnv },
        ),
      'invalid_voice_model',
    );
    await expect(
      transcribeWorkspaceVoiceAudio({
        workspaceCwd: '/workspace',
        settings,
        voiceModel: 'qwen3-asr-flash',
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
        env: runtimeEnv,
      }),
    ).rejects.toThrow('requires DASHSCOPE_API_KEY');
  });

  it('rejects realtime-only models for batch daemon transcription', async () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash-realtime',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
        env: { DASHSCOPE_API_KEY: 'sk-secret' },
      },
    });

    await expect(
      transcribeWorkspaceVoiceAudio({
        workspaceCwd: '/workspace',
        settings,
        voiceModel: 'qwen3-asr-flash-realtime',
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
      }),
    ).rejects.toMatchObject({
      code: 'unsupported_voice_model',
    });
  });

  it('skipUnchanged skips matching target-scope values while preserving inherited, default, placeholder, and untrimmed writes', () => {
    const rawUserSettings = {
      voiceModel: '  qwen3-asr-flash  ',
      general: {
        voice: {
          enabled: false,
          mode: 'tap',
          language: '${VOICE_LANG_ENV}',
        },
      },
    } as unknown as Settings;
    const settings = makeSettings({ user: rawUserSettings });
    (settings.user.settings.general!.voice as Record<string, unknown>)[
      'language'
    ] = 'english';
    settings.recomputeMerged();

    // Same-scope equal values (`enabled: false`, `mode: 'tap'`) are skipped;
    // raw placeholder (`${VOICE_LANG_ENV}`) and untrimmed `voiceModel` are kept.
    expect(
      buildWorkspaceVoiceSettingsWrites(
        settings,
        {
          enabled: false,
          mode: 'tap',
          language: 'english',
          voiceModel: 'qwen3-asr-flash',
        },
        { skipUnchanged: true },
      ),
    ).toEqual([
      {
        scope: SettingScope.User,
        key: 'voiceModel',
        value: 'qwen3-asr-flash',
      },
      {
        scope: SettingScope.User,
        key: 'general.voice.language',
        value: 'english',
      },
    ]);

    // Default-but-absent value (`mode: 'hold'` when `general.voice.mode` is absent) is kept.
    const defaultOnly = makeSettings({
      user: { general: { voice: { enabled: false } } },
    });
    expect(
      buildWorkspaceVoiceSettingsWrites(
        defaultOnly,
        { enabled: false, mode: 'hold' },
        { skipUnchanged: true },
      ),
    ).toEqual([
      {
        scope: SettingScope.User,
        key: 'general.voice.mode',
        value: 'hold',
      },
    ]);

    // Inherited-but-not-explicit workspace override is kept when targeting Workspace scope.
    expect(
      buildWorkspaceVoiceSettingsWrites(
        settings,
        { enabled: false, mode: 'tap' },
        { scopeOverride: SettingScope.Workspace, skipUnchanged: true },
      ),
    ).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.mode',
        value: 'tap',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.enabled',
        value: false,
      },
    ]);
  });

  it('buildWorkspaceVoiceStatus skips model catalog enumeration when includeModels is false', () => {
    const settings = makeSettings({
      user: {
        voiceModel: 'qwen3-asr-flash',
        general: { voice: { enabled: true, mode: 'tap', language: 'en' } },
      } as unknown as Settings,
    });
    const getAllConfiguredModels = vi.fn(() => []);

    const basic = buildWorkspaceVoiceStatus(
      '/workspace',
      settings,
      { getAllConfiguredModels },
      { includeModels: false },
    );

    expect(basic).toEqual({
      v: 1,
      workspaceCwd: '/workspace',
      enabled: true,
      mode: 'tap',
      language: 'en',
      voiceModel: 'qwen3-asr-flash',
      availableVoiceModels: [],
    });
    expect(getAllConfiguredModels).not.toHaveBeenCalled();
  });
});
