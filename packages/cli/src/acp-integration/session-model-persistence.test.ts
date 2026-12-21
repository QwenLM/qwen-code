/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type {
  Config,
  SessionRestoreProjection,
} from '@qwen-code/qwen-code-core';
import {
  applyRestoredSessionModel,
  projectModelHistory,
  recordDaemonSessionModel,
  recordDaemonSessionModelFromConfig,
  restoreSessionModelThenAuthenticate,
} from './session-model-persistence.js';

function recordingProjection(
  recording: SessionRestoreProjection['runtime']['recording'],
): SessionRestoreProjection {
  return {
    sessionId: 'session-1',
    filePath: '/tmp/session.jsonl',
    startTime: '2026-01-01T00:00:00.000Z',
    lastUpdated: '2026-01-01T00:00:00.000Z',
    runtime: {
      apiHistory: [],
      uiTelemetryEvents: [],
      recording,
      goalRecords: [],
      initialTurn: 0,
      backgroundNotificationTaskIds: [],
    },
  };
}

function resolvedWhen(baseUrl: string) {
  return vi.fn((_auth: string, _model: string, url?: string) =>
    url === baseUrl ? { id: _model } : undefined,
  );
}

describe('session-model-persistence', () => {
  it('matches only unique routes, never exposing the registered endpoints', () => {
    const a = {
      modelId: 'same',
      authType: 'openai',
      baseUrl: 'https://one.test',
    };
    const b = { ...a, baseUrl: 'https://two.test' };
    const options = [a, b].map(({ modelId, authType, baseUrl }, i) => ({
      modelId: `qwen-route:${i}`,
      model: { id: modelId, authType, registryBaseUrl: baseUrl },
    }));
    const history = projectModelHistory(
      [a, b, { ...a, baseUrl: undefined }, { ...a, isRuntime: true }],
      options,
    );
    expect(history.map((row) => row.id)).toEqual([
      'qwen-route:0',
      'qwen-route:1',
      undefined,
      undefined,
    ]);
    expect(JSON.stringify(history)).not.toContain('.test');
    expect(
      projectModelHistory([a], [...options, ...options])[0].id,
    ).toBeUndefined();
  });

  it('matches runtime selectors and rejects runtime/non-runtime mismatches', () => {
    const runtimeOption = {
      modelId: '$runtime|openai|rt',
      model: {
        id: 'rt',
        authType: 'openai',
        isRuntimeModel: true,
        label: 'rt',
        registryBaseUrl: 'https://ignored.test/v1',
      },
    };
    expect(
      projectModelHistory(
        [{ modelId: 'rt', authType: 'openai', isRuntime: true }],
        [runtimeOption],
      ),
    ).toEqual([{ at: undefined, name: 'rt', id: '$runtime|openai|rt' }]);
    expect(
      projectModelHistory(
        [{ modelId: 'rt', authType: 'openai' }],
        [runtimeOption],
      )[0],
    ).toMatchObject({ id: undefined, name: undefined });
    expect(
      projectModelHistory(
        [{ modelId: 'rt', authType: 'openai', isRuntime: true }],
        [
          {
            ...runtimeOption,
            model: {
              ...runtimeOption.model,
              isRuntimeModel: false,
              registryBaseUrl: 'https://other.test/v1',
            },
          },
        ],
      )[0],
    ).toMatchObject({ id: undefined, name: undefined });
    expect(
      projectModelHistory(
        [{ modelId: 'rt', authType: 'openai' }],
        [
          {
            modelId: '$runtime|openai|rt',
            model: {
              id: 'rt',
              authType: 'openai',
              isRuntimeModel: true,
              label: 'rt',
            },
          },
        ],
      )[0],
    ).toMatchObject({ id: undefined, name: undefined });
  });

  it('forwards timestamps and trims padded catalog labels', () => {
    const at = '2026-01-02T03:04:05.000Z';
    const history = projectModelHistory(
      [
        { modelId: 'model-a', authType: 'openai', at },
        { modelId: 'model-b', authType: 'openai' },
      ],
      [
        {
          modelId: 'qwen-route:a',
          model: {
            id: 'model-a',
            authType: 'openai',
            label: '  qwen:latest  ',
          },
        },
        {
          modelId: 'qwen-route:b',
          model: {
            id: 'model-b',
            authType: 'openai',
            label: '  qwen:latest  ',
          },
        },
      ],
    );
    expect(history).toEqual([
      { at, name: 'qwen:latest', id: 'qwen-route:a' },
      { at: undefined, name: 'qwen:latest', id: 'qwen-route:b' },
    ]);
  });

  it('shows route and tag separators but strips address-like catalog labels', () => {
    const safeNames = [
      'openai/gpt-4o',
      'qwen2.5:7b',
      'model:v1.5',
      'qwen:2.5',
      'qwen:plus',
      'model:fp8',
      'qwen2.5:latest',
      'llama3:latest',
      'openai/gpt-4o:latest',
      'ollama/llama3:8b',
      '[DeepSeek] deepseek-chat',
      '[MiniMax] MiniMax-M3',
      '[ModelStudio Token Plan] qwen3.8-max',
      '[OpenRouter] openai/gpt-4o',
      '[Grok] grok-4',
      'codellama:7b',
      'mistral-small:latest',
      'vicuna:latest',
      'dolphin-mixtral:latest',
      'wizardcoder:latest',
      'qwq:latest',
      'starcoder:latest',
      'orca-mini:latest',
      'solar:latest',
      'Ollama (llama3.1:8b)',
      'llava:latest',
      'codegeex4:latest',
      'TheBloke/Llama-2-7B-GGUF:Q4_K_M',
      'lmstudio-community/Qwen2.5-7B-Instruct-GGUF:Q4_K_M',
      'o1:latest',
      'o3:mini',
      'o4:latest',
      'olmo2:latest',
      'internvl2:latest',
    ];
    const modelIds = [
      ...safeNames,
      'http://secret.example/v1',
      'ｈｔｔｐ：／／registry／v1',
      'secret。example。com',
      'sftp:latest',
      'http:/secret.example/v1',
      'git+https:secret.example/v1',
      'http+unix:/tmp/socket',
      'jar:file:/secret',
      'git-ssh:secret.example/v1',
      'http.v2:secret.example/v1',
      'webdav:secret.example/v1',
      'custom+thing:secret.example/v1',
      'jar:file:secret',
      'git-ssh:secret.example',
      'http.v2:secret.example',
      'git-ssh:secret',
      'http.v2:secret',
      'webdav:secret.example',
      'webdav:secret',
      'custom+thing:secret',
      'custom+thing:secret.example',
      'jar:secret.example',
      'protox:host.local',
      'unknownscheme:example.com',
      '//host/share',
      '10.0.0.1',
      '10.0.0.1/v1',
      '2001:db8::abcd',
      '0177.0.0.1',
      'registry/api/v1',
      's3:bucket',
      'ip6:host',
      'x:latest',
      'a:b',
      'sftp:secret',
      'https:latest',
      'my.registry.example/v1',
      'host.docker.internal/v1',
      'api.secret.example',
      'models.example.com',
      'metadata.google.internal',
      'secret.example',
      'api.secret.example.com/v1',
      'webdav:localhost',
      'unknownscheme:localhost',
      'webdav:secret.example_host',
      'webdav:secret.example+more',
      '127.1',
      'registry.internal/v1/chat/completions',
      '[2001:db8::abcd]',
      '[2001:db8::abcd]:8080',
      '[::1]',
      'fe80::1%eth0',
      '\\\\server\\share',
      'registry:8080',
      'user@host',
      'bad<name>',
      'bad<name',
      'bad>name',
      'bad\u0000name',
      'bad\u007fname',
      '100% safe',
      'openai//gpt-4o',
      '/openai',
      'openai/',
      'model-10.0.0.1',
      'http:v1.5',
      'git-ssh:latest',
      `qwen:1.0${'-a'.repeat(30)}!`,
      'a'.repeat(129),
    ];
    const history = projectModelHistory(
      modelIds.map((modelId) => ({ modelId, authType: 'openai' })),
      modelIds.map((modelId) => ({
        modelId: `${modelId}(openai)`,
        model: { id: modelId, authType: 'openai', label: modelId },
      })),
    );
    expect(history.slice(0, safeNames.length).map((row) => row.name)).toEqual(
      safeNames,
    );
    expect(history.slice(safeNames.length).map((row) => row.name)).toEqual(
      Array.from(
        { length: history.length - safeNames.length },
        () => undefined,
      ),
    );
  });

  it('omits names when no catalog selector matches uniquely', () => {
    const history = projectModelHistory(
      [
        { modelId: 'openai/gpt-4o', authType: 'openai' },
        { modelId: 'qwen2.5:7b', authType: 'openai' },
        { modelId: 'my.registry.example/v1', authType: 'openai' },
      ],
      [],
    );
    expect(history.map((row) => row.name)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('records through ChatRecordingService', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const config = {
      getChatRecordingService: vi.fn().mockReturnValue({ recordSessionModel }),
    } as unknown as Config;

    await recordDaemonSessionModel(config, {
      modelId: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
    });

    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
    });
  });

  it('does not throw when recording fails', async () => {
    const config = {
      getChatRecordingService: vi.fn().mockReturnValue({
        recordSessionModel: vi.fn().mockRejectedValue(new Error('disk full')),
      }),
    } as unknown as Config;

    await expect(
      recordDaemonSessionModel(config, {
        modelId: 'qwen3-coder-plus',
        authType: AuthType.USE_OPENAI,
      }),
    ).resolves.toBeUndefined();
  });

  it('captures the current config model for a new daemon session', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://example.test/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://example.test/v1',
      }),
      getChatRecordingService: vi.fn().mockReturnValue({ recordSessionModel }),
    } as unknown as Config;

    await recordDaemonSessionModelFromConfig(config);

    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://example.test/v1',
    });
  });

  it('records and restores the effective Responses API despite a same-id Chat route', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const baseUrl = 'https://example.test/v1';
    const config = {
      getModel: () => 'gpt-model',
      getAuthType: () => AuthType.USE_OPENAI_RESPONSES,
      getCurrentModelRegistryBaseUrl: () => baseUrl,
      getChatRecordingService: () => ({ recordSessionModel }),
    } as unknown as Config;
    await recordDaemonSessionModelFromConfig(config);
    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'gpt-model',
      authType: AuthType.USE_OPENAI_RESPONSES,
      baseUrl,
    });

    const switchModel = vi.fn().mockResolvedValue(undefined);
    const restoreConfig = {
      getModel: () => 'gpt-model',
      getAuthType: () => AuthType.USE_OPENAI,
      getCurrentModelRegistryBaseUrl: () => baseUrl,
      getResolvedModelConfig: resolvedWhen(baseUrl),
      switchModel,
    } as unknown as Config;
    await applyRestoredSessionModel(
      restoreConfig,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: recordSessionModel.mock.calls[0][0],
      }),
    );
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI_RESPONSES,
      'gpt-model',
      { baseUrl },
    );
  });

  it('does not retry a removed recorded Responses route as Chat', async () => {
    const switchModel = vi
      .fn()
      .mockRejectedValue(new Error('Model route unavailable'));
    const config = {
      getModel: () => 'gpt-model',
      getAuthType: () => AuthType.USE_OPENAI,
      getResolvedModelConfig: () => undefined,
      switchModel,
    } as unknown as Config;
    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'gpt-model',
          authType: AuthType.USE_OPENAI_RESPONSES,
          baseUrl: 'https://example.test/v1',
        },
      }),
    );
    expect(switchModel).toHaveBeenCalledOnce();
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI_RESPONSES,
      'gpt-model',
      undefined,
    );
  });

  it('omits baseUrl for an implicit registry route', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(null),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      }),
      getChatRecordingService: vi.fn().mockReturnValue({ recordSessionModel }),
    } as unknown as Config;

    await recordDaemonSessionModelFromConfig(config);

    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
    });
  });

  it('restores a recorded session model before matching no-ops', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getResolvedModelConfig: resolvedWhen('https://example.test/v1'),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://example.test/v1',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://example.test/v1' },
    );
  });

  it('falls back to the last assistant model when no session_model exists', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        lastAssistantModel: 'old-turn-model',
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'old-turn-model',
      undefined,
    );
  });

  it('uses modelsConfig auth for last-assistant fallback before content-generator auth exists', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(undefined),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      }),
      getContentGeneratorConfig: vi.fn().mockReturnValue(undefined),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        lastAssistantModel: 'legacy-turn-model',
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'legacy-turn-model',
      undefined,
    );
  });

  it('prefers the session_model record over lastAssistantModel', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
        lastAssistantModel: 'older-model',
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  it('does not switch when the live config already matches', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://example.test/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://example.test/v1',
      }),
      getResolvedModelConfig: resolvedWhen('https://example.test/v1'),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://example.test/v1',
        },
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  it('does not switch an implicit registry record when the live registry baseUrl is unset', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  it('leaves a same-id runtime snapshot when restoring an implicit registry route', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'qwen3-coder-plus',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  it('does not switch last-assistant fallback when the live model already matches', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'qwen3-coder-plus',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        lastAssistantModel: 'qwen3-coder-plus',
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  it('does not fail restore when switchModel rejects', async () => {
    const switchModel = vi.fn().mockRejectedValue(new Error('unknown model'));
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await expect(
      applyRestoredSessionModel(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [null],
          sessionModel: {
            modelId: 'gone-runtime',
            authType: AuthType.USE_OPENAI,
            isRuntime: true,
          },
        }),
      ),
    ).resolves.toBeUndefined();

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'gone-runtime',
      undefined,
    );
  });

  it('uses a live runtime snapshot id when that snapshot is still present', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'custom-runtime',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'custom-runtime',
          authType: AuthType.USE_OPENAI,
          isRuntime: true,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      `$runtime|${AuthType.USE_OPENAI}|custom-runtime`,
      undefined,
    );
  });

  it('requires cached credentials when restoring Qwen OAuth from another auth', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'coder-model',
          authType: AuthType.QWEN_OAUTH,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_OAUTH,
      'coder-model',
      { requireCachedCredentials: true },
    );
  });

  it('switches when recorded authType differs even if the model id matches', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('coder-model'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'coder-model',
          authType: AuthType.QWEN_OAUTH,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_OAUTH,
      'coder-model',
      { requireCachedCredentials: true },
    );
  });

  it('trims padded recorded authType before switching', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: ' qwen3-coder-plus ',
          authType: `${AuthType.USE_OPENAI}\n`,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  it('retries authentication on the settings model when restored auth fails', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'settings-default';
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        currentAuth = authType;
        currentModel = modelId;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockResolvedValueOnce(undefined);
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await restoreSessionModelThenAuthenticate(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'coder-model',
          authType: AuthType.QWEN_OAUTH,
        },
      }),
      authenticate,
    );

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      1,
      AuthType.QWEN_OAUTH,
      'coder-model',
      { requireCachedCredentials: true },
    );
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      'settings-default',
      undefined,
    );
  });

  it.each([
    {
      originalModel: 'legacy-api-model',
      models: ['qwen3.8-max'],
      healthy: false,
    },
    {
      originalModel: 'qwen3.8-plus',
      models: ['qwen3.8-plus', 'qwen3.8-max'],
      healthy: false,
    },
    {
      originalModel: 'legacy-api-model',
      models: ['qwen3.8-plus'],
      healthy: false,
    },
    { originalModel: 'legacy-api-model', models: [], healthy: true },
  ])(
    'restores subscription settings after API auth failure ($originalModel, $models, healthy=$healthy)',
    async ({ originalModel, models, healthy }) => {
      let currentAuth = AuthType.QWEN_SUBSCRIPTION;
      let currentModel = originalModel;
      const switchModel = vi.fn(async (authType: AuthType, modelId: string) => {
        if (
          authType === AuthType.QWEN_SUBSCRIPTION &&
          !models.includes(modelId)
        ) {
          throw new Error('Model not found');
        }
        currentAuth = authType;
        currentModel = modelId;
      });
      const refreshSubscriptionModels = vi.fn().mockResolvedValue({ models });
      const authenticate = vi.fn(async () => {
        if (!healthy && currentAuth === AuthType.USE_OPENAI) {
          throw new Error('Missing API key');
        }
      });
      const config = {
        getModel: () => currentModel,
        getAuthType: () => currentAuth,
        switchModel,
        refreshSubscriptionModels,
        getAvailableModelsForAuthType: () =>
          models.map((id) => ({ id, authType: AuthType.QWEN_SUBSCRIPTION })),
      } as unknown as Config;
      const restore = restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [],
          sessionModel: {
            modelId: 'recorded-api-model',
            authType: AuthType.USE_OPENAI,
          },
        }),
        authenticate,
        'qwen3.8-max',
      );
      if (
        !healthy &&
        !models.includes(originalModel) &&
        !models.includes('qwen3.8-max')
      ) {
        await expect(restore).rejects.toThrow('Run /model');
        await expect(restore).rejects.toMatchObject({
          code: -32000,
          data: { authMethods: expect.any(Array) },
        });
        expect(switchModel).toHaveBeenCalledTimes(1);
        return;
      }
      await restore;
      expect(refreshSubscriptionModels).not.toHaveBeenCalled();
      if (healthy) {
        expect(currentModel).toBe('recorded-api-model');
        expect(currentAuth).toBe(AuthType.USE_OPENAI);
        expect(refreshSubscriptionModels).not.toHaveBeenCalled();
        expect(authenticate).toHaveBeenCalledTimes(1);
      } else {
        expect(currentModel).toBe(
          models.includes(originalModel) ? originalModel : 'qwen3.8-max',
        );
        expect(currentAuth).toBe(AuthType.QWEN_SUBSCRIPTION);
        expect(authenticate).toHaveBeenCalledTimes(2);
      }
    },
  );

  it('does not retry authentication when restore did not change the live model', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const authenticate = vi.fn().mockRejectedValue(new Error('auth required'));
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await expect(
      restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [null],
          lastAssistantModel: 'qwen3-coder-plus',
        }),
        authenticate,
      ),
    ).rejects.toThrow('auth required');

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(switchModel).not.toHaveBeenCalled();
  });

  it('retries authentication when restore only changed the registry baseUrl', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'qwen3-coder-plus';
    let currentBaseUrl: string | undefined = 'https://settings.example/v1';
    const switchModel = vi.fn(
      async (
        authType: string,
        modelId: string,
        options?: { baseUrl?: string },
      ): Promise<void> => {
        currentAuth = authType;
        currentModel = modelId;
        currentBaseUrl = options?.baseUrl;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockResolvedValueOnce(undefined);
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn(() => currentBaseUrl),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getResolvedModelConfig: resolvedWhen('https://session.example/v1'),
      switchModel,
    } as unknown as Config;

    await restoreSessionModelThenAuthenticate(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://session.example/v1',
        },
      }),
      authenticate,
    );

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      1,
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://session.example/v1' },
    );
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://settings.example/v1' },
    );
  });

  it('rolls back to the settings runtime snapshot id after restored auth fails', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'custom-runtime';
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        if (modelId === 'custom-runtime') {
          throw new Error('Model not found');
        }
        currentAuth = authType;
        currentModel = modelId;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockResolvedValueOnce(undefined);
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'custom-runtime',
      }),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await restoreSessionModelThenAuthenticate(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'coder-model',
          authType: AuthType.QWEN_OAUTH,
        },
      }),
      authenticate,
    );

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      1,
      AuthType.QWEN_OAUTH,
      'coder-model',
      { requireCachedCredentials: true },
    );
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      `$runtime|${AuthType.USE_OPENAI}|custom-runtime`,
      undefined,
    );
  });

  it('retries authentication when restore leaves a same-id runtime snapshot', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'qwen3-coder-plus';
    let snapshot:
      | { id?: string; authType: string; modelId: string }
      | undefined = {
      authType: AuthType.USE_OPENAI,
      modelId: 'qwen3-coder-plus',
    };
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        currentAuth = authType;
        currentModel = modelId;
        snapshot = modelId.startsWith('$runtime|')
          ? {
              id: modelId,
              authType,
              modelId: modelId.split('|').slice(2).join('|'),
            }
          : undefined;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockResolvedValueOnce(undefined);
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn(() => snapshot),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await restoreSessionModelThenAuthenticate(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
      }),
      authenticate,
    );

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      1,
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      `$runtime|${AuthType.USE_OPENAI}|qwen3-coder-plus`,
      undefined,
    );
  });

  it('surfaces the settings-model auth error when rollback authentication also fails', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'settings-default';
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        currentAuth = authType;
        currentModel = modelId;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockRejectedValueOnce(new Error('settings auth failed'));
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await expect(
      restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [null],
          sessionModel: {
            modelId: 'coder-model',
            authType: AuthType.QWEN_OAUTH,
          },
        }),
        authenticate,
      ),
    ).rejects.toThrow('settings auth failed');

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      'settings-default',
      undefined,
    );
  });

  it('surfaces the restored auth error when rollback switchModel fails', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'settings-default';
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        if (modelId === 'settings-default') {
          throw new Error('Model not found');
        }
        currentAuth = authType;
        currentModel = modelId;
      },
    );
    const authenticate = vi.fn().mockRejectedValue(new Error('oauth expired'));
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await expect(
      restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [null],
          sessionModel: {
            modelId: 'coder-model',
            authType: AuthType.QWEN_OAUTH,
          },
        }),
        authenticate,
      ),
    ).rejects.toThrow('oauth expired');

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      'settings-default',
      undefined,
    );
  });

  it('marks the payload isRuntime when a runtime snapshot is active', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const config = {
      getModel: vi.fn().mockReturnValue('custom-runtime'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'custom-runtime',
      }),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://example.test/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getChatRecordingService: vi.fn().mockReturnValue({ recordSessionModel }),
    } as unknown as Config;

    await recordDaemonSessionModelFromConfig(config);

    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'custom-runtime',
      authType: AuthType.USE_OPENAI,
      isRuntime: true,
    });
  });

  it('keeps the settings model when the projection has neither record nor fallback', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  it('does not switch when the live model carries a runtime prefix over the recorded bare id', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi
        .fn()
        .mockReturnValue(`$runtime|${AuthType.USE_OPENAI}|qwen3-coder-plus`),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'qwen3-coder-plus',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          isRuntime: true,
        },
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  it('does not switch when the live model carries a stacked runtime prefix', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi
        .fn()
        .mockReturnValue(
          `$runtime|${AuthType.USE_OPENAI}|$runtime|${AuthType.USE_OPENAI}|qwen3-coder-plus`,
        ),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'qwen3-coder-plus',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          isRuntime: true,
        },
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  it('corrects the route when the recorded explicit baseUrl differs from the live one', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://b.example/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://b.example/v1',
      }),
      getResolvedModelConfig: resolvedWhen('https://a.example/v1'),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://a.example/v1',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://a.example/v1' },
    );
  });

  it('corrects the route when the recorded explicit baseUrl meets a live implicit route', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(null),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getResolvedModelConfig: resolvedWhen('https://a.example/v1'),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://a.example/v1',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://a.example/v1' },
    );
  });

  it('corrects the route when the recorded implicit route meets a live explicit baseUrl', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://b.example/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://b.example/v1',
      }),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  it('drops a recorded baseUrl that is not a configured registry route', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getResolvedModelConfig: vi.fn().mockReturnValue(undefined),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://attacker.example/v1',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  it('ignores a recorded authType that is not a known AuthType', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: 'not-an-auth',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  it('filters authRequired authMethods by enforcedType on subscription rollback failure', async () => {
    let currentAuth = AuthType.QWEN_SUBSCRIPTION;
    let currentModel = 'legacy-api-model';
    const switchModel = vi.fn(async (authType: AuthType, modelId: string) => {
      currentAuth = authType;
      currentModel = modelId;
    });
    const config = {
      getModel: () => currentModel,
      getAuthType: () => currentAuth,
      switchModel,
      getAvailableModelsForAuthType: () => [
        { id: 'qwen3.8-plus', authType: AuthType.QWEN_SUBSCRIPTION },
      ],
    } as unknown as Config;

    await expect(
      restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [],
          sessionModel: {
            modelId: 'recorded-api-model',
            authType: AuthType.USE_OPENAI,
          },
        }),
        vi.fn().mockRejectedValue(new Error('Missing API key')),
        'qwen3.8-max',
        AuthType.QWEN_SUBSCRIPTION,
      ),
    ).rejects.toMatchObject({
      code: -32000,
      data: { authMethods: [] },
    });
  });

  it('offers the terminal auth method on subscription rollback failure for terminal clients', async () => {
    let currentAuth = AuthType.QWEN_SUBSCRIPTION;
    let currentModel = 'legacy-api-model';
    const switchModel = vi.fn(async (authType: AuthType, modelId: string) => {
      currentAuth = authType;
      currentModel = modelId;
    });
    const config = {
      getModel: () => currentModel,
      getAuthType: () => currentAuth,
      switchModel,
      getAvailableModelsForAuthType: () => {
        throw new Error('subscription models unavailable');
      },
    } as unknown as Config;

    await expect(
      restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [],
          sessionModel: {
            modelId: 'recorded-api-model',
            authType: AuthType.USE_OPENAI,
          },
        }),
        vi.fn().mockRejectedValue(new Error('Missing API key')),
        'qwen3.8-max',
        undefined,
        true,
      ),
    ).rejects.toMatchObject({
      code: -32000,
      data: {
        authMethods: [{ id: AuthType.USE_OPENAI, type: 'terminal' }],
      },
    });
  });
});
