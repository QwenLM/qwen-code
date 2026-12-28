/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  type Model,
} from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import { buildSessionModesData } from './session-approval-mode.js';
import {
  buildSessionModelsData,
  buildSessionReasoningEffortOption,
  handleSessionContext,
  type SessionContextConfig,
} from './session-context.js';

const ID = '11111111-1111-4111-8111-11111111111a';

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    source: 'qwencloud-token-plan',
    key: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
    displayName: 'DeepSeek V4.1 Flash',
    description: 'Fast coding model',
    enabled: true,
    capabilities: {
      vision: true,
      reasoning: {
        supported: true,
        supportedEfforts: ['none', 'low', 'medium', 'high'],
      },
      contextWindows: [],
    },
    limits: {
      maxContextTokens: 128_000,
    },
    defaultModelConfig: {
      reasoning: { effort: 'medium' },
    },
    ...overrides,
  } as unknown as Model;
}

function makeConfig(
  overrides: Partial<SessionContextConfig> = {},
): SessionContextConfig {
  const model = makeModel();
  return {
    getPermissionMode: () => 'default',
    isPlanMode: () => false,
    getModel: () => model.key,
    getEffectiveContextWindow: (m) => m?.limits?.maxContextTokens ?? 128_000,
    getModelProviderManager: () =>
      ({
        listModels: async () => [model],
        getModel: async (key: string) =>
          key === model.key ? model : undefined,
        getModelConfig: () => ({ reasoning: { effort: 'high' } }),
      }) as unknown as ReturnType<
        NonNullable<SessionContextConfig['getModelProviderManager']>
      >,
    getCustomProviderManager: () =>
      ({
        list: async () => [
          {
            providerId: 'qwencloud-token-plan',
            protocol: 'openai',
            baseUrl: 'https://user:secret@example.com/v1',
          },
        ],
      }) as unknown as ReturnType<
        NonNullable<SessionContextConfig['getCustomProviderManager']>
      >,
    ...overrides,
  };
}

describe('buildSessionModesData', () => {
  it.each([
    ['default', false, 'default', undefined],
    ['acceptEdits', false, 'auto-edit', undefined],
    ['auto', false, 'auto', undefined],
    ['yolo', false, 'yolo', undefined],
    ['dontAsk', false, 'default', undefined],
    ['acceptEdits', true, 'plan', 'auto-edit'],
    ['default', true, 'plan', 'default'],
  ] as const)(
    'maps kernel mode=%s plan=%s to daemon currentModeId=%s',
    (kernelMode, plan, expectedMode, expectedPlanExec) => {
      const modes = buildSessionModesData({
        getPermissionMode: () => kernelMode,
        isPlanMode: () => plan,
      });
      expect(modes.currentModeId).toBe(expectedMode);
      expect(modes.availableModes.map((m) => m.id)).toEqual([
        'plan',
        'default',
        'auto-edit',
        'auto',
        'yolo',
      ]);
      if (expectedPlanExec) {
        expect(modes._meta).toEqual({ planExecutionMode: expectedPlanExec });
      } else {
        expect(modes._meta).toBeUndefined();
      }
    },
  );
});

describe('buildSessionModelsData', () => {
  it('projects enabled models with effective contextLimit, sanitized baseUrl, and reasoning preview', async () => {
    const disabled = makeModel({
      key: 'qwencloud-token-plan/disabled-model',
      enabled: false,
    });
    const active = makeModel();
    const config = makeConfig({
      getEffectiveContextWindow: vi.fn(() => 96_000),
      getModelProviderManager: () =>
        ({
          listModels: async () => [disabled, active],
          getModelConfig: () => ({ reasoning: { effort: 'high' } }),
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
    });

    const result = await buildSessionModelsData(config);
    expect(result.currentModelId).toBe(active.key);
    const expectedDigest = `sha256:${createHash('sha256').update('https://example.com/v1').digest('hex')}`;
    expect(result.availableModels).toEqual([
      {
        modelId: active.key,
        name: 'DeepSeek V4.1 Flash',
        description: 'Fast coding model',
        _meta: {
          contextLimit: 96_000,
          authType: 'openai',
          baseModelId: 'deepseek-v4.1-flash-1017',
          modalities: { image: true },
          baseUrl: 'https://example.com/v1',
          channelBaseUrlDigest: expectedDigest,
          isRuntime: false,
          configOptions: [
            {
              type: 'select',
              id: 'reasoning_effort',
              name: 'Reasoning effort',
              category: 'thought_level',
              currentValue: 'high',
              options: [
                { value: 'none', name: 'None' },
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
              _meta: {
                'qwenCode/reasoning': {
                  defaultEffort: 'medium',
                },
              },
            },
          ],
        },
      },
    ]);
  });

  it('emits envKey and channelBaseUrlDigest matching daemon channel hashing for envKey providers and subscriptions', async () => {
    const channelHash = (
      authType: string,
      baseModelId: string,
      digest: string | undefined,
      envKey: string | undefined,
    ) =>
      createHash('sha256')
        .update(JSON.stringify([authType, baseModelId, digest, envKey]))
        .digest('hex');

    const dashscopeBaseUrl =
      'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const dashscopeDigest = `sha256:${createHash('sha256').update(dashscopeBaseUrl).digest('hex')}`;
    const subscriptionDigest = `sha256:${createHash('sha256').update(QWEN_SUBSCRIPTION_BASE_URL).digest('hex')}`;

    const envKeyModelA = makeModel({
      source: 'openai',
      key: 'openai/qwen3-coder',
      displayName: 'Qwen3 Coder A',
    });
    const envKeyModelB = makeModel({
      source: 'openai-2',
      key: 'openai-2/qwen3-coder',
      displayName: 'Qwen3 Coder B',
    });
    const noEnvKeyModel = makeModel({
      source: 'openai-3',
      key: 'openai-3/gpt-4o',
      displayName: 'GPT-4o',
    });
    const subModel = makeModel({
      source: QWEN_SUBSCRIPTION_PROVIDER_ID,
      key: `${QWEN_SUBSCRIPTION_PROVIDER_ID}/qwen3.6-plus`,
      displayName: 'Qwen3.6 Plus',
    });

    const config = makeConfig({
      getModel: () => envKeyModelA.key,
      getLoadedSettings: () =>
        ({
          merged: {
            modelProviders: {
              openai: [
                {
                  id: 'qwen3-coder',
                  baseUrl: dashscopeBaseUrl,
                  envKey: 'DASHSCOPE_API_KEY',
                },
                {
                  id: 'qwen3-coder',
                  baseUrl: dashscopeBaseUrl,
                  envKey: 'ALT_DASHSCOPE_KEY',
                },
                {
                  id: 'gpt-4o',
                  baseUrl: 'https://api.openai.com/v1',
                },
              ],
            },
          },
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getLoadedSettings']>
        >,
      getModelProviderManager: () =>
        ({
          listModels: async () => [
            envKeyModelA,
            envKeyModelB,
            noEnvKeyModel,
            subModel,
          ],
          getModelConfig: () => undefined,
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
      getCustomProviderManager: () =>
        ({
          list: async () => [
            {
              providerId: 'openai',
              protocol: 'openai',
              baseUrl: dashscopeBaseUrl,
            },
            {
              providerId: 'openai-2',
              protocol: 'openai',
              baseUrl: dashscopeBaseUrl,
            },
            {
              providerId: 'openai-3',
              protocol: 'openai',
              baseUrl: 'https://api.openai.com/v1',
            },
          ],
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getCustomProviderManager']>
        >,
    });

    const result = await buildSessionModelsData(config);
    const metaA = result.availableModels.find(
      (m) => m.modelId === envKeyModelA.key,
    )?._meta;
    const metaB = result.availableModels.find(
      (m) => m.modelId === envKeyModelB.key,
    )?._meta;
    const metaNoEnv = result.availableModels.find(
      (m) => m.modelId === noEnvKeyModel.key,
    )?._meta;
    const metaSub = result.availableModels.find(
      (m) => m.modelId === subModel.key,
    )?._meta;

    expect(metaA).toMatchObject({
      authType: 'openai',
      baseModelId: 'qwen3-coder',
      baseUrl: dashscopeBaseUrl,
      channelBaseUrlDigest: dashscopeDigest,
      envKey: 'DASHSCOPE_API_KEY',
    });
    expect(
      channelHash(
        metaA?.['authType'] as string,
        metaA?.['baseModelId'] as string,
        metaA?.['channelBaseUrlDigest'] as string | undefined,
        metaA?.['envKey'] as string | undefined,
      ),
    ).toBe(
      channelHash(
        'openai',
        'qwen3-coder',
        dashscopeDigest,
        'DASHSCOPE_API_KEY',
      ),
    );

    // Distinct envKeys sharing model id and baseUrl stay disambiguated.
    expect(metaB?.['envKey']).toBe('ALT_DASHSCOPE_KEY');
    // Entries without explicit envKey must not synthesize OPENAI_API_KEY.
    expect(metaNoEnv).not.toHaveProperty('envKey');
    // Subscription models emit the fixed subscription endpoint digest and no envKey.
    expect(metaSub).toMatchObject({
      authType: QWEN_SUBSCRIPTION_PROVIDER_ID,
      baseModelId: 'qwen3.6-plus',
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      channelBaseUrlDigest: subscriptionDigest,
    });
    expect(metaSub).not.toHaveProperty('envKey');
  });

  it('omits contextLimit when unlisted model cannot be resolved instead of falling back to DEFAULT_TOKEN_LIMIT', async () => {
    const getEffectiveContextWindow = vi.fn(
      (m?: Model) => m?.limits?.maxContextTokens ?? 1_048_576,
    );
    const config = makeConfig({
      getModel: () => 'custom/unlisted-model',
      getEffectiveContextWindow,
      getModelProviderManager: () =>
        ({
          listModels: async () => {
            throw new Error('catalog unavailable');
          },
          getModel: async () => undefined,
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
    });

    const result = await buildSessionModelsData(config);
    expect(result).toEqual({
      currentModelId: 'custom/unlisted-model',
      availableModels: [
        {
          modelId: 'custom/unlisted-model',
          name: 'custom/unlisted-model',
          _meta: {
            baseModelId: 'custom/unlisted-model',
            isRuntime: true,
          },
        },
      ],
    });
    expect(getEffectiveContextWindow).not.toHaveBeenCalled();
  });

  it('resolves unlisted model via getModel when excluded from a non-empty catalog', async () => {
    const listed = makeModel({
      key: 'qwencloud-token-plan/listed-model',
      displayName: 'Listed Model',
      limits: { maxContextTokens: 64_000 },
    });
    const unlisted = makeModel({
      source: 'qwencloud-token-plan',
      key: 'qwencloud-token-plan/runtime-only',
      displayName: 'Runtime Only',
      limits: { maxContextTokens: 200_000 },
      defaultModelConfig: undefined,
      capabilities: {
        vision: false,
        reasoning: {
          supported: true,
          supportedEfforts: ['low', 'medium', 'high'],
        },
        contextWindows: [],
      } as Model['capabilities'],
    });
    const getModelConfig = vi.fn((m: Model) =>
      m.key === listed.key
        ? { reasoning: { effort: 'low' as const } }
        : { reasoning: { effort: 'high' as const } },
    );
    const config = makeConfig({
      getModel: () => unlisted.key,
      getEffectiveContextWindow: (m) =>
        m?.limits?.maxContextTokens ?? 1_048_576,
      getModelProviderManager: () =>
        ({
          listModels: async () => [listed],
          getModel: async (key: string) =>
            key === unlisted.key ? unlisted : undefined,
          getModelConfig,
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
    });

    const result = await buildSessionModelsData(config);
    expect(result.currentModelId).toBe(unlisted.key);
    expect(result.availableModels).toHaveLength(2);
    expect(result.availableModels[0]).toMatchObject({
      modelId: unlisted.key,
      name: 'Runtime Only',
      _meta: {
        contextLimit: 200_000,
        authType: 'openai',
        isRuntime: true,
        configOptions: [
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'high',
            _meta: { 'qwenCode/reasoning': { thinkingMandatory: true } },
          }),
        ],
      },
    });
    expect(result.availableModels[1]).toMatchObject({
      modelId: listed.key,
      _meta: {
        contextLimit: 64_000,
        configOptions: [
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'low',
          }),
        ],
      },
    });
    expect(getModelConfig).toHaveBeenCalledWith(listed);
    expect(getModelConfig).toHaveBeenCalledWith(unlisted);
  });

  it('builds reasoning effort option matching kernel medium fallback, mandatory thinking, and out-of-range effort handling', async () => {
    const config = makeConfig();
    expect(await buildSessionReasoningEffortOption(config)).toMatchObject({
      id: 'reasoning_effort',
      currentValue: 'high',
    });

    // No stored or default effort: prefers 'medium' when supported (matching resolveSelectedModelConfig).
    const noDefaultWithMedium = makeModel({
      defaultModelConfig: undefined,
      capabilities: {
        vision: false,
        reasoning: {
          supported: true,
          supportedEfforts: ['none', 'low', 'medium', 'high'],
        },
        contextWindows: [],
      } as Model['capabilities'],
    });
    const noDefaultOption = await buildSessionReasoningEffortOption(
      makeConfig({
        getModelProviderManager: () =>
          ({
            getModel: async () => noDefaultWithMedium,
            getModelConfig: () => undefined,
          }) as unknown as ReturnType<
            NonNullable<SessionContextConfig['getModelProviderManager']>
          >,
      }),
    );
    expect(noDefaultOption).toMatchObject({
      id: 'reasoning_effort',
      currentValue: 'medium',
    });
    expect(noDefaultOption?._meta).toEqual({ 'qwenCode/reasoning': {} });

    // When 'medium' is not in supportedEfforts, falls back to the first non-'none' tier.
    const noMedium = makeModel({
      defaultModelConfig: undefined,
      capabilities: {
        vision: false,
        reasoning: {
          supported: true,
          supportedEfforts: ['none', 'low', 'high'],
        },
        contextWindows: [],
      } as Model['capabilities'],
    });
    expect(
      await buildSessionReasoningEffortOption(
        makeConfig({
          getModelProviderManager: () =>
            ({
              getModel: async () => noMedium,
              getModelConfig: () => ({ reasoning: { effort: 'max' as never } }),
            }) as unknown as ReturnType<
              NonNullable<SessionContextConfig['getModelProviderManager']>
            >,
        }),
      ),
    ).toMatchObject({
      id: 'reasoning_effort',
      currentValue: 'low',
    });

    // Out-of-range configured effort falls back to defaultEffort, and omitting 'none' sets thinkingMandatory.
    const mandatoryThinking = makeModel({
      defaultModelConfig: { reasoning: { effort: 'low' } },
      capabilities: {
        vision: false,
        reasoning: {
          supported: true,
          supportedEfforts: ['low', 'medium', 'high'],
        },
        contextWindows: [],
      } as Model['capabilities'],
    });
    expect(
      await buildSessionReasoningEffortOption(
        makeConfig({
          getModelProviderManager: () =>
            ({
              getModel: async () => mandatoryThinking,
              getModelConfig: () => ({ reasoning: { effort: 'max' as never } }),
            }) as unknown as ReturnType<
              NonNullable<SessionContextConfig['getModelProviderManager']>
            >,
        }),
      ),
    ).toMatchObject({
      id: 'reasoning_effort',
      currentValue: 'low',
      _meta: {
        'qwenCode/reasoning': {
          defaultEffort: 'low',
          thinkingMandatory: true,
        },
      },
    });

    // Empty supportedEfforts returns null even if supported is true.
    const emptyEfforts = makeModel({
      capabilities: {
        vision: false,
        reasoning: { supported: true, supportedEfforts: [] },
        contextWindows: [],
      } as Model['capabilities'],
    });
    expect(
      await buildSessionReasoningEffortOption(
        makeConfig({
          getModelProviderManager: () =>
            ({
              getModel: async () => emptyEfforts,
            }) as unknown as ReturnType<
              NonNullable<SessionContextConfig['getModelProviderManager']>
            >,
        }),
      ),
    ).toBeNull();

    const nonReasoning = makeModel({
      capabilities: {
        vision: false,
        reasoning: { supported: false, supportedEfforts: [] },
        contextWindows: [],
      } as Model['capabilities'],
    });
    const configNoReasoning = makeConfig({
      getModelProviderManager: () =>
        ({
          getModel: async () => nonReasoning,
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
    });
    expect(
      await buildSessionReasoningEffortOption(configNoReasoning),
    ).toBeNull();
  });

  it('deduplicates repeated model keys and resolves reasoning_effort for empty or suffix config.getModel()', async () => {
    const model = makeModel();
    const duplicate = makeModel({ displayName: 'Duplicate Entry' });
    const config = makeConfig({
      getModel: () => 'deepseek-v4.1-flash-1017',
      getModelProviderManager: () =>
        ({
          listModels: async () => [model, duplicate],
          getModel: async (key: string) =>
            key === model.key ? model : undefined,
          getModelConfig: () => ({ reasoning: { effort: 'high' } }),
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
    });

    const result = await handleSessionContext(
      { sessionId: ID },
      {
        isLive: () => true,
        getConfig: () => config,
        getWorkspaceCwd: () => '/work/repo',
      },
    );
    const state = result['state'] as {
      models: { currentModelId: string; availableModels: unknown[] };
      configOptions: Array<{ id: string; currentValue?: string }>;
    };
    expect(state.models.currentModelId).toBe(model.key);
    expect(state.models.availableModels).toHaveLength(1);
    expect(state.configOptions).toContainEqual(
      expect.objectContaining({ id: 'reasoning_effort', currentValue: 'high' }),
    );
  });

  it('avoids re-fetching model catalog when building configOptions for listed or unlisted models', async () => {
    const listedListModels = vi.fn(async () => [makeModel()]);
    const listedGetModel = vi.fn(async () => makeModel());
    const listedConfig = makeConfig({
      getModelProviderManager: () =>
        ({
          listModels: listedListModels,
          getModel: listedGetModel,
          getModelConfig: () => ({ reasoning: { effort: 'high' } }),
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
    });

    const listedResult = await handleSessionContext(
      { sessionId: ID },
      {
        isLive: () => true,
        getConfig: () => listedConfig,
        getWorkspaceCwd: () => '/work/repo',
      },
    );
    expect(listedResult['canAcceptBackgroundNotifications']).toBe(false);
    expect(listedListModels).toHaveBeenCalledTimes(1);
    expect(listedGetModel).not.toHaveBeenCalled();

    const unlistedListModels = vi.fn(async () => [makeModel()]);
    const unlistedGetModel = vi.fn(async () => undefined);
    const unlistedConfig = makeConfig({
      getModel: () => 'custom/unlisted-model',
      getModelProviderManager: () =>
        ({
          listModels: unlistedListModels,
          getModel: unlistedGetModel,
          getModelConfig: () => ({ reasoning: { effort: 'high' } }),
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
    });

    const unlistedResult = await handleSessionContext(
      { sessionId: ID },
      {
        isLive: () => true,
        getConfig: () => unlistedConfig,
        getWorkspaceCwd: () => '/work/repo',
      },
    );
    expect(unlistedResult['canAcceptBackgroundNotifications']).toBe(false);
    expect(unlistedListModels).toHaveBeenCalledTimes(1);
    expect(unlistedGetModel).toHaveBeenCalledTimes(1);
  });
});

describe('handleSessionContext', () => {
  it('returns live models, daemon modes, and configOptions for a live session', async () => {
    const config = makeConfig({
      getPermissionMode: () => 'default',
      isPlanMode: () => false,
    });
    const result = await handleSessionContext(
      { sessionId: ID.toUpperCase() },
      {
        isLive: (id) => id === ID,
        getConfig: () => config,
        getWorkspaceCwd: () => '/work/repo',
      },
    );

    expect(result).toMatchObject({
      v: 1,
      sessionId: ID,
      workspaceCwd: '/work/repo',
      canAcceptBackgroundNotifications: false,
      state: {
        _meta: { authType: 'openai' },
        modes: {
          currentModeId: 'default',
        },
        models: {
          currentModelId: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
          availableModels: [
            expect.objectContaining({
              modelId: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
              _meta: expect.objectContaining({ contextLimit: 128_000 }),
            }),
          ],
        },
        configOptions: [
          expect.objectContaining({
            id: 'mode',
            currentValue: 'default',
            options: [
              expect.objectContaining({ value: 'plan', name: 'Plan' }),
              expect.objectContaining({ value: 'default', name: 'Default' }),
              expect.objectContaining({
                value: 'auto-edit',
                name: 'Auto Edit',
              }),
              expect.objectContaining({ value: 'auto', name: 'Auto' }),
              expect.objectContaining({ value: 'yolo', name: 'YOLO' }),
            ],
          }),
          expect.objectContaining({
            id: 'model',
            currentValue: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
            options: [
              {
                value: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
                name: 'DeepSeek V4.1 Flash',
                description: 'Fast coding model',
              },
            ],
          }),
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue: 'high',
          }),
        ],
      },
    });
  });

  it.each([{}, { sessionId: '' }, { sessionId: 42 }, { sessionId: ID }])(
    'rejects missing or non-live session %j',
    async (params) => {
      await expect(
        handleSessionContext(params, {
          isLive: () => false,
          getConfig: () => makeConfig(),
          getWorkspaceCwd: () => '/work/repo',
        }),
      ).rejects.toMatchObject({ code: -32602 });
    },
  );
});
