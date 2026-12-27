/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model } from '@qwen-code/core';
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

  it('synthesizes currentModelId with effective context window when unlisted or catalog fails', async () => {
    const config = makeConfig({
      getModel: () => 'custom/unlisted-model',
      getEffectiveContextWindow: () => 128_000,
      getModelProviderManager: () =>
        ({
          listModels: async () => {
            throw new Error('catalog unavailable');
          },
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
            contextLimit: 128_000,
            baseModelId: 'custom/unlisted-model',
            isRuntime: true,
          },
        },
      ],
    });
  });

  it('builds reasoning effort option only when active model supports reasoning', async () => {
    const config = makeConfig();
    expect(await buildSessionReasoningEffortOption(config)).toMatchObject({
      id: 'reasoning_effort',
      currentValue: 'high',
    });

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

  it('derives canAcceptBackgroundNotifications from getSessionPersistence and avoids re-fetching model catalog for reasoning option', async () => {
    const getModel = vi.fn(async () => makeModel());
    const config = makeConfig({
      getSessionPersistence: () => false,
      getModelProviderManager: () =>
        ({
          listModels: async () => [makeModel()],
          getModel,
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
    expect(result['canAcceptBackgroundNotifications']).toBe(false);
    expect(getModel).not.toHaveBeenCalled();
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
      canAcceptBackgroundNotifications: true,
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
          expect.objectContaining({ id: 'mode', currentValue: 'default' }),
          expect.objectContaining({
            id: 'model',
            currentValue: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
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
