/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Model } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import { buildSessionModesData } from './session-approval-mode.js';
import {
  buildSessionModelsData,
  buildSessionReasoningEffortOption,
  findRecordedModel,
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
    const expectedChannelKey = createHash('sha256')
      .update(
        JSON.stringify([
          'openai',
          'deepseek-v4.1-flash-1017',
          'https://user:secret@example.com/v1',
          undefined,
        ]),
      )
      .digest('hex');
    expect(result.availableModels).toEqual([
      {
        modelId: active.key,
        name: 'DeepSeek V4.1 Flash',
        description: 'Fast coding model',
        _meta: {
          channelKey: expectedChannelKey,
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

describe('findRecordedModel', () => {
  // Every recorded model goes through a real catalog of these providers.
  const providers = {
    openai: ['openai', 'https://api.openai.com/v1', ['gpt', 'only-openai']],
    gateway: ['openai', 'https://gateway.test/v1', ['gpt', 'vendor/gpt']],
    claude: ['anthropic', 'https://claude.test', ['gpt', 'sonnet']],
    responses: ['openai-responses', 'https://resp.test/v1', ['r1']],
    'qwen-subscription': [undefined, undefined, ['coder', 'member']],
    bailian: ['openai', 'https://bailian.test/v1', ['coder']],
  } as const;

  async function find(recorded: Parameters<typeof findRecordedModel>[1]) {
    const config = makeConfig({
      getModelProviderManager: () =>
        ({
          listModels: async () =>
            Object.entries(providers).flatMap(([source, [, , models]]) =>
              models.map((id) => makeModel({ source, key: `${source}/${id}` })),
            ),
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
      getCustomProviderManager: () =>
        ({
          list: async () =>
            Object.entries(providers).map(
              ([providerId, [protocol, baseUrl]]) => ({
                providerId,
                protocol,
                baseUrl,
              }),
            ),
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getCustomProviderManager']>
        >,
    });
    const { availableModels } = await buildSessionModelsData(config);
    return findRecordedModel(availableModels, recorded, config);
  }

  it.each([
    [
      'the recorded endpoint',
      {
        modelId: 'gpt',
        authType: 'openai',
        baseUrl: 'https://gateway.test/v1',
      },
      'gateway/gpt',
    ],
    [
      'the recorded type',
      { modelId: 'gpt', authType: 'anthropic', baseUrl: 'https://claude.test' },
      'claude/gpt',
    ],
    [
      'a recorded endpoint without an auth type',
      { modelId: 'sonnet', baseUrl: 'https://claude.test' },
      'claude/sonnet',
    ],
    [
      'an id that looks like the key of another provider',
      {
        modelId: 'vendor/gpt',
        authType: 'openai',
        baseUrl: 'https://gateway.test/v1',
      },
      'gateway/vendor/gpt',
    ],
    [
      'a model on the Responses API, which 0.x records as openai',
      { modelId: 'r1', authType: 'openai', baseUrl: 'https://resp.test/v1' },
      'responses/r1',
    ],
    [
      'the membership, not the same model of a service with a key',
      { modelId: 'coder', authType: 'qwen-subscription' },
      'qwen-subscription/coder',
    ],
    [
      'a runtime model id',
      {
        modelId: '$runtime|openai|only-openai',
        authType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
      },
      'openai/only-openai',
    ],
  ])('finds %s', async (_, recorded, expected) => {
    expect(await find(recorded)).toBe(expected);
  });

  it.each([
    ['several providers fit', { modelId: 'gpt', authType: 'openai' }],
    [
      'only one provider fits the id and type but the endpoint is missing',
      { modelId: 'sonnet', authType: 'anthropic' },
    ],
    ['the id alone fits several', { modelId: 'coder' }],
    [
      'the endpoint is gone',
      { modelId: 'gpt', authType: 'openai', baseUrl: 'https://gone.test/v1' },
    ],
    [
      'only another service has the model',
      {
        modelId: 'sonnet',
        authType: 'vertex-ai',
        baseUrl: 'https://claude.test',
      },
    ],
    [
      'the free login no longer exists',
      { modelId: 'member', authType: 'qwen-oauth' },
    ],
    ['the model is unknown', { modelId: 'nope' }],
  ])('does not guess when %s', async (_, recorded) => {
    expect(await find(recorded)).toBeUndefined();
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
        canAcceptBackgroundNotifications: () => true,
      },
    );

    expect(result).toMatchObject({
      v: 1,
      sessionId: ID,
      workspaceCwd: '/work/repo',
      canAcceptBackgroundNotifications: true,
      recovery: { kind: 'clean', canContinue: false },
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
              expect.objectContaining({
                value: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
                name: 'DeepSeek V4.1 Flash',
                description: 'Fast coding model',
                _meta: { channelKey: expect.stringMatching(/^[a-f0-9]{64}$/) },
              }),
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
