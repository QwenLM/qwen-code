/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Config,
  ContentGeneratorConfig,
  ContentGeneratorConfigSources,
} from '@qwen-code/qwen-code-core';
import {
  REASONING_EFFORT_TIERS,
  parseModelReasoningCapabilities,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { findProviderById } from '@qwen-code/qwen-code-core/providers/all-providers.js';
import {
  buildInstallPlan,
  resolveBaseUrl,
} from '@qwen-code/qwen-code-core/providers/provider-config.js';
import {
  resolveReasoningCapabilities,
  resolveReasoningForModel,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { describe, expect, it, vi } from 'vitest';
import {
  applyReasoningSelection,
  buildModelReasoningConfigOption,
  buildModelReasoningConfigPreview,
  clearReasoningRequestOverrides,
  getConfiguredModelReasoning,
  getReasoningForDisplay,
  buildModelReasoningRoutePreview,
  getDefaultReasoningConfig,
  getModelConfiguration,
  getGptReasoningOverrideState,
  getReasoningEffortsForConfig,
  getThinkingStrengthForConfig,
  getReasoningEffortForDisplay,
  type ModelReasoningConfiguration,
  isReasoningSelectionSupported,
  resolvePersistedReasoningConfigState,
  restoreFixedReasoningSelection,
} from './model-configuration.js';

describe('default reasoning configuration', () => {
  it.each([
    [{ reasoning: false }, { effort: 'high' }, false, false],
    [{}, false, false, undefined],
    [undefined, false, false, false],
    [{ reasoning: { effort: 'max' } }, false, true, false],
  ] as const)(
    'resolves model defaults %j with legacy default %j and runtime %s',
    (generationConfig, legacyDefault, runtime, expected) => {
      const resolve = vi.fn(() =>
        generationConfig ? { generationConfig } : undefined,
      );
      const config = {
        getAuthType: () => 'openai',
        getModel: () => 'gpt-5.5',
        getCurrentModelRegistryBaseUrl: () => 'https://selected.example/v1',
        getActiveRuntimeModelSnapshot: () => (runtime ? {} : undefined),
        getResolvedModelConfig: resolve,
      } as unknown as Config;
      const settings = {
        merged: { model: { generationConfig: { reasoning: legacyDefault } } },
      } as unknown as LoadedSettings;
      expect(getDefaultReasoningConfig(config, settings)).toEqual(expected);
      if (runtime) {
        expect(resolve).not.toHaveBeenCalled();
      } else {
        expect(resolve).toHaveBeenCalledWith(
          'openai',
          'gpt-5.5',
          'https://selected.example/v1',
        );
      }
    },
  );
});

describe('model configuration manifest', () => {
  it.each([
    [{ samplingParams: { model: 'deepseek-v4-pro' } }, ['high', 'max'], 'high'],
    [{ extra_body: { model: 'deepseek-v4-pro' } }, ['high', 'max'], 'high'],
    [
      {
        samplingParams: { model: 'deepseek-v4-pro' },
        extra_body: { model: 'deepseek-v4.1-flash-1017' },
      },
      ['low', 'high', 'max'],
      'low',
    ],
    [
      {
        samplingParams: { model: 'deepseek-v4.1-flash-1017' },
        extra_body: { model: 'deepseek-v4-pro' },
      },
      ['high', 'max'],
      'high',
    ],
  ] as const)(
    'matches DeepSeek options, validation and display to final model in %j',
    (overrides, efforts, currentValue) => {
      const generation = {
        model: 'deepseek-v4.1-flash-1017',
        authType: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        reasoning: { effort: 'low' },
        ...overrides,
      } as ContentGeneratorConfig;
      const config = {
        getModel: () => generation.model,
        getContentGeneratorConfig: () => generation,
      } as unknown as Config;
      const reasoning = resolveReasoningForModel(config, generation);
      expect(getConfiguredModelReasoning(config)).toEqual(reasoning);
      expect(reasoning).toMatchObject({ efforts });
      expect(
        isReasoningSelectionSupported(
          generation.model,
          'low',
          false,
          reasoning,
        ),
      ).toBe(currentValue === 'low');
      expect(
        buildModelReasoningRoutePreview(generation, reasoning, 'low')?.[0],
      ).toMatchObject({
        currentValue,
        options: [{ value: 'none' }, ...efforts.map((value) => ({ value }))],
      });
      expect(getReasoningForDisplay(config, generation)).toEqual({
        effort: currentValue,
      });
    },
  );

  it('keeps the final model declaration ahead of the configured DeepSeek declaration', () => {
    const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const generation = {
      model: 'deepseek-v4.1-flash-1017',
      authType: 'openai',
      baseUrl,
      thinkingMandatory: true,
      extra_body: { model: 'deepseek-v4-pro' },
      reasoningSnapshot: [
        {
          id: 'deepseek-v4.1-flash-1017',
          authType: 'openai',
          baseUrl,
          reasoning: {
            thinking: true,
            disableField: 'enable_thinking',
            efforts: ['low'],
            defaultEffort: 'low',
          },
        },
        {
          id: 'deepseek-v4-pro',
          authType: 'openai',
          baseUrl,
          reasoning: {
            thinking: true,
            disableField: 'enable_thinking',
            efforts: ['max'],
            defaultEffort: 'max',
          },
        },
      ],
    } as ContentGeneratorConfig;
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
    } as unknown as Config;
    const reasoning = resolveReasoningForModel(config, generation);
    expect(getConfiguredModelReasoning(config)).toEqual(reasoning);
    expect(reasoning).toMatchObject({ efforts: ['max'], defaultEffort: 'max' });
    expect(
      buildModelReasoningRoutePreview(generation, reasoning, undefined)?.[0],
    ).toMatchObject({
      currentValue: 'max',
      options: [{ value: 'none' }, { value: 'max' }],
    });
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'max',
    });
  });

  it('does not restore the configured model manifest after a static model override', () => {
    const generation = {
      model: 'gpt-5.5',
      authType: 'openai',
      extra_body: { model: 'unknown-target' },
    } as ContentGeneratorConfig;
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
    } as unknown as Config;
    expect(getConfiguredModelReasoning(config)).toBeUndefined();
    expect(
      buildModelReasoningRoutePreview(generation, undefined, 'high'),
    ).toBeUndefined();
    expect(
      getGptReasoningOverrideState({
        ...generation,
        samplingParams: { reasoning_effort: 'high' },
      }),
    ).toBeUndefined();
  });

  it.each([
    ['deepseek-flash', 'https://api.deepseek.com/v1', ['low', 'high', 'max']],
    [
      'deepseek-v4.1-flash',
      'https://model-proxy.alibaba-inc.com/v1',
      ['low', 'high', 'max'],
    ],
    [
      'deepseek-v4.1-flash',
      'https://model-proxy.aliyun-inc.com/v1',
      ['low', 'high', 'max'],
    ],
    [
      'deepseek-v4.1-flash',
      'https://model-proxy.alicloudapi.com/v1',
      ['low', 'high', 'max'],
    ],
    [
      'deepseek-v4.1-flash-1017',
      'https://gateway.cn-shanghai.pai-eas.aliyuncs.com/api/predict/demo/v1',
      ['low', 'high', 'max'],
    ],
    [
      'DeepSeek-V4-Pro',
      'https://gateway.cn-shanghai.pai-eas.aliyuncs.com/api/predict/demo/v1',
      ['high', 'max'],
    ],
    [
      'deepseek-v4.1-flash-1017',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ['low', 'high', 'max'],
    ],
    [
      'deepseek-v4-pro',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ['high', 'max'],
    ],
  ] as const)(
    'resolves built-in DeepSeek controls for %s on %s',
    (model, baseUrl, efforts) => {
      const generation = {
        model,
        baseUrl,
        authType: 'openai',
      } as ContentGeneratorConfig;
      const reasoning = resolveReasoningCapabilities(generation, undefined);
      expect(
        buildModelReasoningRoutePreview(
          generation,
          reasoning,
          undefined,
          true,
        )?.[0],
      ).toMatchObject({
        currentValue: 'high',
        options: [{ value: 'none' }, ...efforts.map((value) => ({ value }))],
        _meta: { 'qwenCode/reasoning': { defaultEffort: 'high' } },
      });
    },
  );

  it.each([
    [{ reasoning: { effort: 'low' } }, undefined, 'low'],
    [{ reasoning: { effort: 'max' } }, 'medium', 'high'],
    [{ extra_body: { reasoning_effort: 'max' } }, undefined, 'max'],
    [{ samplingParams: { reasoning: { effort: 'max' } } }, undefined, 'max'],
    [{ extra_body: { thinking: { type: 'disabled' } } }, undefined, 'none'],
    [{ extra_body: { thinking: { type: 'disabled' } } }, 'max', 'max'],
    [
      { reasoning: { effort: 'low' }, extra_body: { reasoning_effort: 'max' } },
      'medium',
      'max',
    ],
  ] as const)(
    'projects effective DeepSeek defaults %j with persisted %s',
    (configured, selection, currentValue) => {
      const generation = {
        model: 'deepseek-flash',
        authType: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        ...configured,
      } as ContentGeneratorConfig;
      const reasoning = resolveReasoningCapabilities(generation, undefined);
      expect(
        buildModelReasoningRoutePreview(generation, reasoning, selection)?.[0]
          ?.currentValue,
      ).toBe(currentValue);
    },
  );

  it('uses declared legacy DeepSeek capabilities for opaque previews and static overrides', () => {
    const generation = {
      model: 'deepseek-flash',
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      extra_body: {
        thinking: { type: 'disabled' },
        reasoning: { effort: 'max', budget_tokens: 8192 },
      },
      reasoningSnapshot: [
        {
          id: 'deepseek-flash',
          authType: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          reasoning: {
            thinking: true,
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'high',
            disableField: 'thinking',
          },
        },
      ],
    } as ContentGeneratorConfig;
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
    } as unknown as Config;
    const reasoning = resolveReasoningForModel(config, generation);
    expect(getConfiguredModelReasoning(config)).toEqual(reasoning);
    expect(reasoning?.profile).toBeUndefined();
    expect(
      buildModelReasoningRoutePreview(
        generation,
        reasoning,
        undefined,
        true,
      )?.[0]?.currentValue,
    ).toBe('none');
    expect(getReasoningForDisplay(config, generation)).toBe(false);
    clearReasoningRequestOverrides(generation);
    expect(generation.extra_body).toEqual({
      reasoning: { budget_tokens: 8192 },
    });
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'high',
    });
  });

  it('keeps an explicit DeepSeek profile declaration ahead of the built-in capability', () => {
    const generation = {
      model: 'deepseek-flash',
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
    } as ContentGeneratorConfig;
    const reasoning = resolveReasoningCapabilities(generation, {
      profile: 'openai-effort',
      efforts: ['medium', 'high'],
      defaultEffort: 'medium',
    });
    expect(
      buildModelReasoningRoutePreview(generation, reasoning, undefined)?.[0],
    ).toMatchObject({
      currentValue: 'medium',
      options: [{ value: 'none' }, { value: 'medium' }, { value: 'high' }],
    });
  });

  it('shows provider default for a legacy DeepSeek declaration without a default tier', () => {
    const generation = {
      model: 'deepseek-flash',
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      reasoningSnapshot: [
        {
          id: 'deepseek-flash',
          authType: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          reasoning: {
            thinking: true,
            efforts: ['low', 'max'],
            disableField: 'thinking',
          },
        },
      ],
    } as ContentGeneratorConfig;
    const config = {} as Config;
    const reasoning = resolveReasoningForModel(config, generation);
    expect(
      buildModelReasoningRoutePreview(
        generation,
        reasoning,
        undefined,
        true,
      )?.[0]?.currentValue,
    ).toBe('default');
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: undefined,
    });
  });

  it('clears DeepSeek request overrides without dropping nested siblings', () => {
    const generation = {
      model: 'deepseek-flash',
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      extra_body: {
        thinking: { type: 'disabled' },
        reasoning: { effort: 'max', budget_tokens: 8192 },
      },
      samplingParams: {
        reasoning_effort: 'low',
        reasoning: { effort: 'low' },
        seed: 7,
      },
    } as ContentGeneratorConfig;
    clearReasoningRequestOverrides(generation);
    expect(generation.extra_body).toEqual({
      reasoning: { budget_tokens: 8192 },
    });
    expect(generation.samplingParams).toEqual({ seed: 7 });
  });

  it('clears explicit DeepSeek off provenance when restoring an off preset', () => {
    const live: ContentGeneratorConfig = {
      model: 'deepseek-flash',
      authType: 'openai' as ContentGeneratorConfig['authType'],
      baseUrl: 'https://api.deepseek.com/v1',
      reasoning: false,
    };
    const rebuildable = { ...live };
    const sources: ContentGeneratorConfigSources = {
      reasoning: { kind: 'settings', settingsPath: 'model.reasoningEffort' },
    };
    const rebuildableSources = { ...sources };
    const config = {
      getContentGeneratorConfig: () => live,
      getContentGeneratorConfigSources: () => sources,
      getModelsConfig: () => ({
        getGenerationConfig: () => rebuildable,
        getGenerationConfigSources: () => rebuildableSources,
      }),
    } as unknown as Config;
    applyReasoningSelection(config, 'none');
    expect(sources['reasoning']).toEqual({
      kind: 'programmatic',
      detail: 'reasoning selection',
    });
    applyReasoningSelection(config, 'default', false);
    expect(live.reasoning).toBe(false);
    expect(rebuildable.reasoning).toBe(false);
    expect(sources['reasoning']).toBeUndefined();
    expect(rebuildableSources['reasoning']).toBeUndefined();
  });

  it.each([
    ['moonshot', 'kimi-k3', ['low', 'high', 'max'], 'max'],
    ['moonshot', 'kimi-k2.7-code', ['default'], 'default'],
    ['moonshot', 'kimi-k2.7-code-highspeed', ['default'], 'default'],
    ['moonshot', 'kimi-k2.6', ['none', 'default'], 'default'],
    ['deepseek', 'deepseek-v4-pro', ['none', 'low', 'high', 'max'], 'high'],
    ['deepseek', 'deepseek-flash', ['none', 'low', 'high', 'max'], 'high'],
    [
      'alibabaStandard',
      'qwen3.8-max',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    [
      'alibabaStandard',
      'qwen3.8-max-0902',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    [
      'alibabaStandard',
      'qwen3.8-flash',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    ['alibabaStandard', 'deepseek-v4-pro', ['none', 'high', 'max'], 'high'],
    [
      'alibabaStandard',
      'deepseek-v4-pro-0813',
      ['none', 'low', 'high', 'max'],
      'high',
    ],
    ['alibabaStandard', 'kimi-k3', ['low', 'high', 'max'], 'max'],
    [
      'token-plan',
      'qwen3.8-max',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    [
      'token-plan',
      'qwen3.8-flash',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    [
      'token-plan',
      'deepseek-v4-flash-0731',
      ['none', 'low', 'high', 'max'],
      'high',
    ],
    ['coding-plan', 'qwen3.5-plus', ['none', 'default'], 'default'],
    ['coding-plan', 'kimi-k2.5', ['none', 'default'], 'default'],
  ] as const)(
    'projects installed %s / %s native choices',
    (providerId, model, values, currentValue) => {
      const preset = findProviderById(providerId)!;
      const installed = buildInstallPlan(preset, {
        baseUrl: resolveBaseUrl(preset),
        apiKey: 'test-key',
        modelIds: [model],
      }).modelProviders![0].models[0];
      const reasoning = parseModelReasoningCapabilities(
        installed.capabilities?.reasoning,
      );
      expect(reasoning).toBeDefined();
      const option = buildModelReasoningConfigOption(model, {}, reasoning);
      expect(
        option?.options.map((item) =>
          'value' in item ? item.value : undefined,
        ),
      ).toEqual(values);
      expect(option?.currentValue).toBe(currentValue);
      const restored = buildModelReasoningConfigOption(
        model,
        { effort: 'high' },
        reasoning,
      );
      expect(restored?.currentValue).toBe(
        values.some((value) => value === 'high') ? 'high' : currentValue,
      );
    },
  );
  it.each([
    ['gpt-5.1', ['none', 'low', 'medium', 'high'], 'none'],
    ['gpt-5.4', ['none', 'low', 'medium', 'high', 'xhigh'], 'none'],
    ['gpt-5.5', ['none', 'low', 'medium', 'high', 'xhigh'], 'medium'],
    ['gpt-5.6', ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 'medium'],
    ['gpt-6-astra', ['low', 'medium', 'high', 'xhigh', 'max'], 'medium'],
    ['gpt-5.3-codex', ['low', 'medium', 'high', 'xhigh'], 'medium'],
    ['gpt-5-pro', ['high'], 'high'],
  ] as const)(
    'previews the supported efforts and default for %s',
    (model, values, currentValue) => {
      const option = buildModelReasoningConfigOption(model);
      expect(option?.currentValue).toBe(currentValue);
      expect(
        option?.options.map((choice) =>
          'value' in choice ? choice.value : undefined,
        ),
      ).toEqual(values);
      expect(buildModelReasoningConfigPreview(model)).toEqual([option]);
    },
  );

  it.each([
    ['gpt-5.4', 'max', 'xhigh'],
    ['gpt-5.1', 'max', 'high'],
    ['gpt-5-pro', 'low', 'high'],
  ] as const)(
    'displays the same clamped %s tier as the provider',
    (model, effort, expected) => {
      expect(buildModelReasoningConfigOption(model, { effort })).toMatchObject({
        currentValue: expected,
      });
      expect(resolvePersistedReasoningConfigState(model, effort)).toEqual({
        enabled: true,
        effort: expected,
        thinkingMandatory: model === 'gpt-5-pro',
      });
    },
  );

  it('shows a selected effort when a GPT model defaults to thinking off', () => {
    expect(
      buildModelReasoningConfigOption('gpt-5.4', { effort: 'high' }),
    ).toMatchObject({ currentValue: 'high' });
    expect(
      buildModelReasoningConfigOption('gpt-5.4', {
        enabled: false,
        effort: 'high',
      }),
    ).toMatchObject({ currentValue: 'none' });
  });

  it.each(['gpt-5.3-codex', 'gpt-6-astra'])(
    'advertises mandatory thinking for %s even when the state does not require it',
    (model) => {
      expect(
        buildModelReasoningConfigOption(model, {
          enabled: false,
          thinkingMandatory: false,
        }),
      ).toMatchObject({
        currentValue: 'medium',
        _meta: { 'qwenCode/reasoning': { thinkingMandatory: true } },
      });
      expect(isReasoningSelectionSupported(model, 'none')).toBe(false);
      expect(resolvePersistedReasoningConfigState(model, 'none')).toEqual({
        thinkingMandatory: true,
      });
    },
  );

  it('validates persisted GPT tiers against model capabilities', () => {
    expect(isReasoningSelectionSupported('gpt-5.1', 'xhigh')).toBe(false);
    expect(isReasoningSelectionSupported('gpt-5.4', 'max')).toBe(false);
    expect(isReasoningSelectionSupported('gpt-5.6', 'max')).toBe(true);
    expect(isReasoningSelectionSupported('gpt-6-astra', 'max')).toBe(true);
    expect(resolvePersistedReasoningConfigState('gpt-5.4', 'high')).toEqual({
      thinkingMandatory: false,
      enabled: true,
      effort: 'high',
    });
  });

  it.each(['gpt-5.4', 'gpt-6-astra'])(
    'preserves explicit %s reasoning overrides',
    (model) => {
      const generation = {
        model,
        samplingParams: {
          max_completion_tokens: 1024,
          reasoning_effort: 'low',
        },
        extra_body: { reasoning: { effort: 'high' } },
      } as ContentGeneratorConfig;
      const original = structuredClone(generation);
      clearReasoningRequestOverrides(generation);
      expect(generation).toEqual(original);
    },
  );
  it('keeps configured GPT tiers and defaults ahead of the built-in fallback', () => {
    const reasoning = {
      thinking: true,
      efforts: ['medium', 'max'],
      defaultEffort: 'max',
      disableField: 'reasoning_effort',
    } as const;
    expect(
      buildModelReasoningConfigOption('gpt-5.4', {}, reasoning),
    ).toMatchObject({
      currentValue: 'max',
      options: [{ value: 'none' }, { value: 'medium' }, { value: 'max' }],
    });
    expect(
      resolvePersistedReasoningConfigState('gpt-5.4', 'max', false, reasoning),
    ).toEqual({ thinkingMandatory: false, enabled: true, effort: 'max' });
    expect(
      isReasoningSelectionSupported('gpt-5.4', 'low', false, reasoning),
    ).toBe(false);
    expect(
      buildModelReasoningConfigOption(
        'gpt-6-astra',
        { enabled: false },
        reasoning,
      ),
    ).toMatchObject({
      currentValue: 'max',
      options: [{ value: 'medium' }, { value: 'max' }],
      _meta: { 'qwenCode/reasoning': { thinkingMandatory: true } },
    });
  });

  it('projects reasoning declared by the resolved provider model', () => {
    const reasoning = {
      thinking: true,
      efforts: ['high', 'max'],
      defaultEffort: 'high',
      disableField: 'thinking',
    } as const;
    const config = {
      getModel: () => 'deepseek-v4-pro',
      getAuthType: () => 'openai',
      getContentGeneratorConfig: () => ({
        model: 'deepseek-v4-pro',
        authType: 'openai',
        baseUrl: 'https://api.deepseek.com',
      }),
      getResolvedModelConfig: () => ({ capabilities: { reasoning } }),
    } as unknown as Config;

    expect(getConfiguredModelReasoning(config)).toBe(reasoning);
    for (const guarded of [
      { getActiveRuntimeModelSnapshot: () => ({ id: 'runtime-model' }) },
      { getModel: () => 'qwen-route:v1:opaque' },
    ]) {
      expect(
        getConfiguredModelReasoning({
          ...config,
          ...guarded,
        } as unknown as Config),
      ).toBeUndefined();
    }
    expect(
      buildModelReasoningConfigOption('deepseek-v4-pro', {}, reasoning),
    ).toMatchObject({
      currentValue: 'high',
      options: [{ value: 'none' }, { value: 'high' }, { value: 'max' }],
    });
    expect(
      isReasoningSelectionSupported('deepseek-v4-pro', 'low', false, reasoning),
    ).toBe(false);

    expect(
      buildModelReasoningConfigOption(
        'deepseek-v4-pro',
        {},
        {
          ...reasoning,
          canDisable: false,
        },
      )?.options,
    ).toMatchObject([{ value: 'high' }, { value: 'max' }]);
  });

  it('ignores an incomplete user-provided reasoning capability', () => {
    const config = {
      getModel: () => 'custom-model',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => ({
        capabilities: { reasoning: { thinking: true } },
      }),
    } as unknown as Config;
    expect(getConfiguredModelReasoning(config)).toBeUndefined();
  });

  it.each(['qwen3.8-max', 'qwen3.8-flash'])(
    'registers the exact stable %s reasoning controls',
    (modelId) => {
      expect(getModelConfiguration(modelId)).toEqual({
        reasoning: {
          thinking: true,
          efforts: ['low', 'medium', 'xhigh'],
          defaultEffort: 'xhigh',
        },
      });
    },
  );

  it.each([
    'qwen-latest-series-invite-202610-m6',
    'QWEN-LATEST-SERIES-INVITE-202610-m6',
    'qwen4',
    'qwen4-plus',
  ])('registers the stable tiered controls for %s', (modelId) => {
    expect(getModelConfiguration(modelId)).toEqual(
      getModelConfiguration('qwen3.8-max'),
    );
    expect(buildModelReasoningConfigOption(modelId)).toMatchObject({
      id: 'reasoning_effort',
      currentValue: 'xhigh',
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'xhigh' },
      ],
      _meta: {
        'qwenCode/reasoning': { defaultEffort: 'xhigh' },
      },
    });
  });

  it.each([
    'qwen4-max',
    'Qwen4-Max-2026-10-01',
    'qwen4-35b-a3b',
    'Qwen4-35B-A3B-Q4_K_M',
  ])('registers the qwen4 native controls for %s', (modelId) => {
    expect(getModelConfiguration(modelId)).toEqual(
      getModelConfiguration('qwen4-max'),
    );
    expect(buildModelReasoningConfigOption(modelId)).toMatchObject({
      id: 'reasoning_effort',
      currentValue: 'high',
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'high' },
        { value: 'xhigh' },
      ],
      _meta: {
        'qwenCode/reasoning': { defaultEffort: 'high' },
      },
    });
  });

  it.each(['qwen-latest-series-other', 'company-qwen4', 'qwen3.9-max'])(
    'does not register tiered controls for %s',
    (modelId) => {
      expect(getModelConfiguration(modelId)).toBeUndefined();
    },
  );

  it.each([
    [
      'qwen-latest-series-invite-202610-m6',
      'xhigh',
      ['none', 'low', 'medium', 'xhigh'],
    ],
    ['qwen4-plus', 'xhigh', ['none', 'low', 'medium', 'xhigh']],
    ['vendor/qwen3.8-max', 'xhigh', ['none', 'low', 'medium', 'xhigh']],
    ['vendor/qwen4-max', 'high', ['none', 'low', 'high', 'xhigh']],
    ['qwen4-max', 'high', ['none', 'low', 'high', 'xhigh']],
    ['qwen4-35b-a3b', 'high', ['none', 'low', 'high', 'xhigh']],
  ] as const)(
    'projects tiered controls for %s on opaque duplicate-endpoint routes',
    (model, currentValue, tiers) => {
      const baseUrl =
        'https://llm-a.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
      const generation = {
        model,
        authType: 'openai',
        baseUrl,
        reasoningSnapshot: [
          { id: model, authType: 'openai', baseUrl, reasoning: undefined },
          {
            id: model,
            authType: 'openai',
            baseUrl:
              'https://llm-b.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
            reasoning: undefined,
          },
        ],
        reasoningRouteBaseUrl: baseUrl,
      } as unknown as ContentGeneratorConfig;
      expect(
        buildModelReasoningRoutePreview(
          generation,
          resolveReasoningForModel(undefined, generation),
          undefined,
          true,
        )?.[0],
      ).toMatchObject({
        currentValue,
        options: tiers.map((value) => ({ value })),
      });
    },
  );

  it('keeps opaque routes without a known contract control-free', () => {
    const generation = {
      model: 'qwen3.7-plus',
      authType: 'openai',
      baseUrl: 'https://llm-a.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    } as ContentGeneratorConfig;
    expect(
      buildModelReasoningRoutePreview(generation, undefined, undefined, true),
    ).toBeUndefined();
  });

  it('does not re-tier the display for a declared new-alias route', () => {
    const generation = {
      model: 'deepseek-v4.1-flash-custom',
      authType: 'openai',
      baseUrl:
        'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      reasoning: { effort: 'xhigh' },
    } as ContentGeneratorConfig;
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            disableField: 'reasoning_effort',
          },
        },
      }),
    } as unknown as Config;
    // The display reports the configured tier as the user set it. The
    // declared-capability wire path separately drops an out-of-ladder tier
    // (pinned by the sibling pipeline test); the built-in normalizer must
    // not re-tier the display into a tier the user did not choose.
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'xhigh',
    });
  });

  it.each(['qwen3.8-max', 'qwen3.8-flash'])(
    'builds the stable %s default reasoning option',
    (modelId) => {
      expect(buildModelReasoningConfigOption(modelId)).toMatchObject({
        id: 'reasoning_effort',
        currentValue: 'xhigh',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'medium' },
          { value: 'xhigh' },
        ],
        _meta: {
          'qwenCode/reasoning': { defaultEffort: 'xhigh' },
        },
      });
    },
  );

  it('omits Thinking off when qwen3.8-max requires thinking', () => {
    expect(
      buildModelReasoningConfigOption('qwen3.8-max', {
        thinkingMandatory: true,
      }),
    ).toMatchObject({
      currentValue: 'xhigh',
      options: [{ value: 'low' }, { value: 'medium' }, { value: 'xhigh' }],
      _meta: {
        'qwenCode/reasoning': {
          defaultEffort: 'xhigh',
          thinkingMandatory: true,
        },
      },
    });
  });

  it.each(['high', 'max'] as const)(
    'falls back from stale %s to the qwen3.8-max model default',
    (effort) => {
      expect(
        buildModelReasoningConfigOption('qwen3.8-max', { effort }),
      ).toMatchObject({ currentValue: 'xhigh' });
    },
  );

  it.each([
    undefined,
    'qwen3.8-max-preview',
    'qwen3.8-max-latest',
    'qwen3.8-max-2026-08-12',
    'qwen-route:v1:stable',
    '$runtime|qwen-oauth|qwen3.8-max',
  ])('does not project a tiered welcome preview for %s', (modelId) => {
    expect(buildModelReasoningConfigPreview(modelId)).toBeUndefined();
  });

  it('projects toggle-only reasoning on Welcome without effort tiers', () => {
    expect(buildModelReasoningConfigPreview('qwen3.7-plus')).toEqual([
      buildModelReasoningConfigOption('qwen3.7-plus'),
    ]);
  });

  it.each([
    ['qwen3.8-max', 'low', false, true],
    ['qwen3.8-max', 'max', false, false],
    ['qwen3.8-max', 'none', false, true],
    ['qwen3.8-max', 'none', true, false],
    ['qwen3.8-flash', 'low', false, true],
    ['qwen3.8-flash', 'medium', false, true],
    ['qwen3.8-flash', 'xhigh', false, true],
    ['qwen3.8-flash', 'high', false, false],
    ['qwen3.8-flash', 'max', false, false],
    ['qwen3.8-flash', 'none', false, true],
    ['qwen3.8-flash', 'none', true, false],
    ['qwen-latest-series-invite-202610-m6', 'low', false, true],
    ['qwen-latest-series-invite-202610-m6', 'max', false, false],
    ['qwen4-plus', 'none', false, true],
    ['qwen4-plus', 'none', true, false],
    ['qwen4-plus', 'low', false, true],
    ['qwen4-plus', 'medium', false, true],
    ['qwen4-plus', 'xhigh', false, true],
    ['qwen4-plus', 'high', false, false],
    ['qwen4-plus', 'max', false, false],
    ['qwen4-max', 'low', false, true],
    ['qwen4-max', 'high', false, true],
    ['qwen4-max', 'xhigh', false, true],
    ['qwen4-max', 'medium', false, false],
    ['qwen4-max', 'max', false, false],
    ['qwen3.7-plus', 'default', false, true],
    ['qwen3.7-plus', 'none', false, true],
    ['qwen3.7-plus', 'low', false, false],
    ['qwen-plus', 'max', false, false],
    ['claude-opus-4-6', 'max', false, true],
  ] as const)(
    'validates %s selection %s with mandatory=%s',
    (modelId, selection, thinkingMandatory, supported) => {
      expect(
        isReasoningSelectionSupported(modelId, selection, thinkingMandatory),
      ).toBe(supported);
    },
  );

  it.each([
    ['qwen4-max', 'high', 'low'],
    ['qwen3.8-max', 'xhigh', 'low'],
    ['qwen3.8-flash', 'xhigh', 'low'],
    ['qwen3.7-plus', 'default', 'default'],
    ['future-served-model', undefined, undefined],
  ] as const)(
    'uses the model preview for %s without subscription tiers',
    (modelId, initial, selected) => {
      const generation = {
        model: modelId,
        authType: AuthType.QWEN_SUBSCRIPTION,
      };
      const reasoning = resolveReasoningForModel(undefined, generation);
      const preview = (selection?: string) =>
        buildModelReasoningRoutePreview(generation, reasoning, selection, true);
      expect(preview()?.[0].currentValue).toBe(initial);
      expect(preview('low')?.[0].currentValue).toBe(selected);
    },
  );

  it('preserves mandatory thinking in the workspace preview', () => {
    expect(
      buildModelReasoningConfigPreview('qwen3.8-max', {
        thinkingMandatory: true,
      }),
    ).toEqual([
      buildModelReasoningConfigOption('qwen3.8-max', {
        thinkingMandatory: true,
      }),
    ]);
  });

  it.each([
    ['qwen3.8-max', 'medium', false, { enabled: true, effort: 'medium' }],
    ['qwen3.8-max', 'none', false, { enabled: false }],
    ['qwen3.8-max', 'max', false, {}],
    ['qwen3.8-max', 'none', true, {}],
    ['qwen3.8-flash', 'medium', false, { enabled: true, effort: 'medium' }],
    ['qwen3.8-flash', 'none', false, { enabled: false }],
    ['qwen3.8-flash', 'max', false, {}],
    ['qwen3.8-flash', 'none', true, {}],
  ] as const)(
    'projects persisted %s selection %s with mandatory=%s',
    (modelId, selection, mandatory, expected) => {
      expect(
        resolvePersistedReasoningConfigState(modelId, selection, mandatory),
      ).toEqual({ ...expected, thinkingMandatory: mandatory });
    },
  );

  it.each([
    'qwen3.5-plus',
    'qwen3.6-plus',
    'qwen3.6-flash',
    'qwen3.7-plus',
    'qwen3.7-max',
  ])('registers toggle-only reasoning for %s', (modelId) => {
    expect(getModelConfiguration(modelId)).toEqual({
      reasoning: {
        thinking: true,
        toggleOnly: true,
      },
    });
  });

  it.each([
    undefined,
    'qwen3.8-max-preview',
    'qwen3.8-max-latest',
    'qwen3.8-max-2026-08-12',
    'vendor/qwen3.8-max-preview',
    'a/b/qwen3.8-flash',
    'qwen4-proxy/other-model',
    '$runtime|vendor/qwen3.8-flash',
    'qwen3.7-plus-latest',
    'vendor/qwen3.7-plus',
    'QWEN3.7-PLUS',
    'qwen3-max-2026-01-23',
    'qwen3-coder-plus',
    'qwen3-coder-next',
  ])('does not broaden the manifest to %s', (modelId) => {
    expect(getModelConfiguration(modelId)).toBeUndefined();
  });

  it('uses the routed Flash tiers for /effort and honors explicit overrides', () => {
    const model = 'qwen-token-plan/qwen3.8-flash';
    const config = { getModel: () => model } as unknown as Config;
    expect(getReasoningEffortsForConfig(config)).toEqual([
      'low',
      'medium',
      'xhigh',
    ]);
    expect(isReasoningSelectionSupported(model, 'high')).toBe(false);
    expect(isReasoningSelectionSupported(model, 'medium')).toBe(true);
    expect(isReasoningSelectionSupported('qwen-proxy/other', 'default')).toBe(
      true,
    );
    expect(isReasoningSelectionSupported('qwen/qwen3.7-plus', 'default')).toBe(
      false,
    );
    const declared = resolveReasoningCapabilities(
      { model, authType: AuthType.USE_OPENAI },
      { profile: 'openai-effort', efforts: ['high'], defaultEffort: 'high' },
    );
    expect(buildModelReasoningConfigOption(model, {}, declared)).toMatchObject({
      currentValue: 'high',
      options: [{ value: 'none' }, { value: 'high' }],
    });
  });

  it('preserves reasoning siblings when returning to the model default', () => {
    const live = {
      reasoning: { effort: 'high' as const, budget_tokens: 42_000 },
    };
    const rebuildable = {
      reasoning: { effort: 'high' as const, budget_tokens: 42_000 },
    };
    const config = {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({
        getGenerationConfig: () => rebuildable,
      }),
    } as unknown as Config;

    applyReasoningSelection(config, 'default');

    expect(live.reasoning).toEqual({ budget_tokens: 42_000 });
    expect(rebuildable.reasoning).toEqual({ budget_tokens: 42_000 });
  });

  it('restores configured reasoning siblings after thinking is turned off', () => {
    const live: Partial<ContentGeneratorConfig> = {
      reasoning: { effort: 'max', budget_tokens: 42_000 },
    };
    const rebuildable = { ...live };
    const config = {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({
        getGenerationConfig: () => rebuildable,
      }),
    } as unknown as Config;

    applyReasoningSelection(config, 'none');
    applyReasoningSelection(config, 'default', { budget_tokens: 42_000 });

    expect(live.reasoning).toEqual({ budget_tokens: 42_000 });
    expect(rebuildable.reasoning).toEqual({ budget_tokens: 42_000 });
  });

  it('resets to a configured default-off state instead of enabling thinking', () => {
    const live: Partial<ContentGeneratorConfig> = {
      reasoning: { effort: 'max' },
    };
    const config = {
      getContentGeneratorConfig: () => live,
    } as unknown as Config;

    applyReasoningSelection(config, 'default', false);

    expect(live.reasoning).toBe(false);
  });

  it('enables a toggle-only model on default despite a configured default-off state', () => {
    const live: Partial<ContentGeneratorConfig> = {
      reasoning: { effort: 'max' },
    };
    const rebuildable: Partial<ContentGeneratorConfig> = { ...live };
    const config = {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({
        getGenerationConfig: () => rebuildable,
      }),
    } as unknown as Config;

    applyReasoningSelection(config, 'default', false, { toggleOnly: true });

    expect(live.reasoning).toEqual({});
    expect(rebuildable.reasoning).toEqual({});
  });
});

describe('GPT raw reasoning reporting', () => {
  it.each([
    [{ model: 'custom-model', extra_body: { reasoning: false } }, undefined],
    [{ reasoning: false, extra_body: { reasoning: false } }, undefined],
    [
      { extra_body: { reasoning: false } },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      { extra_body: { reasoning: null } },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      { model: 'gpt-5.4', extra_body: { reasoning: { effort: 'high' } } },
      { enabled: false, useDefaultEffort: true },
    ],
    [
      { extra_body: { reasoning: { effort: 'high' } } },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      { extra_body: { reasoning: false, reasoning_effort: 'none' } },
      { enabled: false, useDefaultEffort: true },
    ],
    [
      { extra_body: { reasoning_effort: 'high' } },
      { enabled: true, effort: 'high', useDefaultEffort: false },
    ],
    [
      { samplingParams: { reasoning_effort: 'high' } },
      { enabled: true, effort: 'high', useDefaultEffort: false },
    ],
    [
      {
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: 'low' },
      },
      { enabled: true, effort: 'low', useDefaultEffort: false },
    ],
    [
      {
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: null },
      },
      undefined,
    ],
    [
      { model: 'gpt-6-astra', extra_body: { reasoning_effort: 'none' } },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      {
        model: 'gpt-5.5',
        thinkingMandatory: true,
        extra_body: { reasoning_effort: 'none' },
      },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        extra_body: { reasoning_effort: 'high' },
      },
      undefined,
    ],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'high' },
      },
      { enabled: true, effort: 'high', useDefaultEffort: false },
    ],
    [
      {
        model: 'gpt-5.4',
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: 'low' },
      },
      { enabled: true, effort: 'low', useDefaultEffort: false },
    ],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'none' },
      },
      { enabled: false, useDefaultEffort: true },
    ],
    [
      {
        model: 'gpt-6-astra',
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'none' },
      },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: '' },
      },
      undefined,
    ],
  ] as const)(
    'reports effective raw precedence for %j',
    (overrides, expected) => {
      expect(
        getGptReasoningOverrideState({
          model: 'gpt-5.5',
          baseUrl: 'https://api.openai.com/v1',
          reasoning: { effort: 'xhigh' },
          ...overrides,
        } as ContentGeneratorConfig),
      ).toEqual(expected ? { ...expected, blocksTierChange: true } : undefined);
    },
  );

  it.each(['samplingParams', 'extra_body'] as const)(
    'projects OpenRouter nested overrides from %s',
    (layer) => {
      for (const [model, reasoning, expected] of [
        ['gpt-5.5', null, { enabled: true, useDefaultEffort: true }],
        ['gpt-5.5', false, { enabled: false, useDefaultEffort: true }],
        [
          'gpt-5.5',
          { enabled: false },
          { enabled: false, useDefaultEffort: true },
        ],
        [
          'gpt-5.5',
          { effort: 'none' },
          { enabled: false, useDefaultEffort: true },
        ],
        ['gpt-5.5', {}, { enabled: true, useDefaultEffort: true }],
        [
          'gpt-5.4',
          { enabled: true },
          { enabled: true, useDefaultEffort: true },
        ],
        [
          'gpt-5.4',
          { max_tokens: 1024 },
          { enabled: true, useDefaultEffort: true },
        ],
        [
          'gpt-5.4',
          { effort: 'high' },
          { enabled: true, effort: 'high', useDefaultEffort: false },
        ],
        ['gpt-5.4', {}, { enabled: false, useDefaultEffort: true }],
      ] as const) {
        expect(
          getGptReasoningOverrideState({
            model,
            baseUrl: 'https://openrouter.ai/api/v1',
            reasoning: { effort: 'xhigh' },
            [layer]: { reasoning, reasoning_effort: 'none' },
          } as ContentGeneratorConfig),
        ).toEqual({ ...expected, blocksTierChange: true });
      }
    },
  );

  it('allows configured capability injection past an OpenRouter sampling flat override', () => {
    expect(
      getGptReasoningOverrideState(
        {
          model: 'gpt-5.5',
          baseUrl: 'https://openrouter.ai/api/v1',
          reasoning: { effort: 'high' },
          samplingParams: { reasoning_effort: 'low' },
        } as ContentGeneratorConfig,
        {
          thinking: true,
          disableField: 'reasoning_effort',
          efforts: ['low', 'high'],
        } as ModelReasoningConfiguration,
      ),
    ).toBeUndefined();
  });
});

// `/effort` and a workflow agent's per-call effort share one tier rule (core's
// reasoningEffortsForCapability); these pin it at the `/effort` read site.
describe('getReasoningEffortsForConfig', () => {
  it.each([
    [AuthType.QWEN_SUBSCRIPTION, { effort: 'medium' as const }, 'xhigh'],
    [AuthType.QWEN_SUBSCRIPTION, false as const, undefined],
    [AuthType.USE_OPENAI, { effort: 'medium' as const }, 'medium'],
  ])(
    'displays the effective effort only for the account route (%s, %j)',
    (authType, reasoning, expected) => {
      const capability = {
        thinking: true as const,
        efforts: ['xhigh', 'low'] as const,
        defaultEffort: 'xhigh' as const,
        disableField: 'enable_thinking' as const,
      };
      const generation: ContentGeneratorConfig = {
        model: 'server-model',
        authType,
        reasoning,
      };
      const config = {
        getModel: () => generation.model,
        getAuthType: () => authType,
        getContentGeneratorConfig: () => generation,
        getReasoningEffort: () => (reasoning ? reasoning.effort : undefined),
        getResolvedModelConfig: () => ({
          capabilities: { reasoning: capability },
        }),
      } as unknown as Config;
      expect(getReasoningEffortForDisplay(config)).toBe(expected);
      if (authType === AuthType.QWEN_SUBSCRIPTION) {
        expect(
          buildModelReasoningRoutePreview(
            generation,
            capability,
            undefined,
          )?.[0].currentValue,
        ).toBe(reasoning === false ? 'none' : expected);
      }
      expect(generation.reasoning).toEqual(reasoning);
    },
  );

  it.each([
    ['low', 'low'],
    ['medium', 'high'],
    ['xhigh', 'high'],
    ['max', 'max'],
  ] as const)(
    'normalizes %s to %s in getReasoningEffortForDisplay for DeepSeek Anthropic proxies',
    (effort, expected) => {
      const generation: ContentGeneratorConfig = {
        model: 'DeepSeek/deepseek-v4.1-flash',
        authType: AuthType.USE_ANTHROPIC,
        baseUrl: 'https://idealab.alibaba-inc.com/api/anthropic',
        reasoning: { effort },
      };
      const config = {
        getModel: () => generation.model,
        getAuthType: () => AuthType.USE_ANTHROPIC,
        getContentGeneratorConfig: () => generation,
        getReasoningEffort: () => effort,
      } as unknown as Config;
      expect(getReasoningEffortForDisplay(config)).toBe(expected);
    },
  );
  it('uses the account declaration and exposes budget descriptions in protocol previews', () => {
    const thinkingStrength = [
      { level: 'xhigh' as const, budget_tokens: 32768 },
      { level: 'low' as const, budget_tokens: 4096 },
    ];
    const reasoning = {
      thinking: true as const,
      efforts: ['xhigh', 'low'] as const,
      defaultEffort: 'xhigh' as const,
      disableField: 'enable_thinking' as const,
    };
    const generation: ContentGeneratorConfig = {
      model: 'server-model',
      authType: AuthType.QWEN_SUBSCRIPTION,
    };
    const config = {
      getModel: () => generation.model,
      getAuthType: () => generation.authType,
      getContentGeneratorConfig: () => generation,
      getResolvedModelConfig: () => ({
        capabilities: { reasoning },
        thinkingStrength,
      }),
    } as unknown as Config;
    expect(getReasoningEffortsForConfig(config)).toEqual(['xhigh', 'low']);
    expect(getThinkingStrengthForConfig(config)).toEqual(thinkingStrength);
    const option = buildModelReasoningConfigOption(
      generation.model,
      {},
      reasoning,
      thinkingStrength,
    );
    const preview = buildModelReasoningRoutePreview(
      generation,
      reasoning,
      undefined,
      false,
      undefined,
      thinkingStrength,
    );
    expect(option?.options).toEqual([
      expect.objectContaining({ value: 'none' }),
      expect.objectContaining({ value: 'xhigh', description: '32,768 tokens' }),
      expect.objectContaining({ value: 'low', description: '4,096 tokens' }),
    ]);
    expect(preview?.[0].options).toEqual(option?.options);
    expect(generation).toEqual({
      model: 'server-model',
      authType: AuthType.QWEN_SUBSCRIPTION,
    });
  });
  const configWith = (
    reasoning: unknown,
    modelId = 'custom-model',
    authType = 'openai',
  ) =>
    ({
      getModel: () => modelId,
      getAuthType: () => authType,
      getContentGeneratorConfig: () => ({
        model: modelId,
        authType,
        baseUrl: 'https://example.com',
      }),
      getResolvedModelConfig: () => ({ capabilities: { reasoning } }),
    }) as unknown as Config;

  it('offers nothing for a toggle-only model', () => {
    expect(
      getReasoningEffortsForConfig(
        configWith({
          thinking: true,
          toggleOnly: true,
          disableField: 'enable_thinking',
        }),
      ),
    ).toEqual([]);
  });

  it('offers exactly the declared tiers', () => {
    expect(
      getReasoningEffortsForConfig(
        configWith({
          thinking: true,
          disableField: 'reasoning_effort',
          efforts: ['low', 'high'],
        }),
      ),
    ).toEqual(['low', 'high']);
  });

  it('offers every tier for a model that declares none', () => {
    expect(getReasoningEffortsForConfig(configWith(undefined))).toEqual(
      REASONING_EFFORT_TIERS,
    );
  });

  // The built-in tables are the only tier source for these models, so skipping
  // them offered the whole ladder and let `/effort` persist a tier the wire
  // then re-tiered (#17411).
  it.each([
    { modelId: 'gpt-5-pro', tiers: ['high'] },
    { modelId: 'gpt-5.1', tiers: ['low', 'medium', 'high'] },
    { modelId: 'qwen3.8-max', tiers: ['low', 'medium', 'xhigh'] },
    { modelId: 'qwen4-max', tiers: ['low', 'high', 'xhigh'] },
    { modelId: 'qwen4-35b-a3b', tiers: ['low', 'high', 'xhigh'] },
  ])(
    'offers the built-in tiers for $modelId with no declaration',
    ({ modelId, tiers }) => {
      expect(
        getReasoningEffortsForConfig(configWith(undefined, modelId)),
      ).toEqual(tiers);
    },
  );

  it('offers nothing for a toggle-only manifest model with no declaration', () => {
    expect(
      getReasoningEffortsForConfig(configWith(undefined, 'qwen3.7-max')),
    ).toEqual([]);
  });

  it.each([
    ['qwen4-max', ['low', 'high', 'xhigh']],
    ['qwen3.6-plus', []],
    ['future-served-model', REASONING_EFFORT_TIERS],
  ] as const)(
    'uses model tiers for %s without subscription metadata',
    (modelId, tiers) => {
      expect(
        getReasoningEffortsForConfig(
          configWith(undefined, modelId, AuthType.QWEN_SUBSCRIPTION),
        ),
      ).toEqual(tiers);
    },
  );

  it('offers only the native Gemini 4 tiers on a Gemini route', () => {
    expect(
      getReasoningEffortsForConfig(
        configWith(undefined, 'gemini-4-neon', 'gemini'),
      ),
    ).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(
      getReasoningEffortsForConfig(
        configWith(undefined, 'gemini-4-neon', 'vertex-ai'),
      ),
    ).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(
      getReasoningEffortsForConfig(
        configWith(undefined, 'gemini-4-hydrogen', 'gemini'),
      ),
    ).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(
      getReasoningEffortsForConfig(
        configWith(undefined, 'gemini-4-argon-high', 'gemini'),
      ),
    ).toEqual(['low', 'medium', 'high']);
  });

  it('does not apply Gemini protocol capabilities to an OpenAI route', () => {
    expect(
      getReasoningEffortsForConfig(configWith(undefined, 'gemini-4-neon')),
    ).toEqual(REASONING_EFFORT_TIERS);
  });
});

describe('external reasoning controls', () => {
  const declaration = {
    profile: 'openai-effort',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  } as const;
  const generation = {
    model: 'company-alias',
    authType: 'openai',
    baseUrl: 'https://gateway.example/v1',
  } as ContentGeneratorConfig;

  it.each([undefined, 'openai-reasoning'] as const)(
    'previews a saved enabled-only GPT preference with profile %s',
    (profile) => {
      const gpt = { ...generation, model: 'gpt-5.4' };
      const reasoning = resolveReasoningCapabilities(
        gpt,
        profile ? { profile } : undefined,
      );
      expect(
        buildModelReasoningRoutePreview(gpt, reasoning, undefined)?.[0]
          .currentValue,
      ).toBe('none');
      expect(
        buildModelReasoningRoutePreview(gpt, reasoning, undefined, false, {
          enabled: true,
        })?.[0].currentValue,
      ).toBe('medium');
    },
  );

  it('previews the built-in Gemini 4 ladder without persisting its default', () => {
    const geminiGeneration: ContentGeneratorConfig = {
      model: 'gemini-4-neon',
      authType: AuthType.USE_GEMINI,
      baseUrl: 'https://proxy.example.test',
    };
    const resolved = resolveReasoningForModel(undefined, geminiGeneration);
    expect(
      buildModelReasoningRoutePreview(
        geminiGeneration,
        resolved,
        undefined,
      )?.[0],
    ).toMatchObject({
      currentValue: 'high',
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
        { value: 'xhigh' },
      ],
    });
    expect(geminiGeneration.reasoning).toBeUndefined();

    const argonGeneration: ContentGeneratorConfig = {
      ...geminiGeneration,
      model: 'gemini-4-argon',
    };
    const argonResolved = resolveReasoningForModel(undefined, argonGeneration);
    expect(
      buildModelReasoningRoutePreview(
        argonGeneration,
        argonResolved,
        undefined,
      )?.[0],
    ).toMatchObject({
      currentValue: 'high',
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
      ],
    });
  });

  it('shows concrete defaults without persisting them as a selection', () => {
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
      getResolvedModelConfig: () => ({
        capabilities: { reasoning: declaration },
      }),
    } as unknown as Config;
    const reasoning = resolveReasoningForModel(config, generation);
    expect(getConfiguredModelReasoning(config)).toEqual(reasoning);
    expect(
      buildModelReasoningRoutePreview(generation, reasoning, undefined)?.[0],
    ).toMatchObject({
      currentValue: 'medium',
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
      ],
    });
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'medium',
    });
    expect(generation.reasoning).toBeUndefined();
    const limited = resolveReasoningCapabilities(generation, {
      ...declaration,
      efforts: ['low', 'high'],
      defaultEffort: 'low',
    });
    expect(
      buildModelReasoningRoutePreview(generation, limited, 'medium')?.[0]
        .currentValue,
    ).toBe('high');
  });

  it('uses the captured exact route while live settings change', () => {
    const active = {
      ...generation,
      reasoningRouteBaseUrl: null,
      reasoningSnapshot: [
        {
          id: generation.model,
          authType: generation.authType!,
          baseUrl: generation.baseUrl,
          reasoning: declaration,
        },
        {
          id: generation.model,
          authType: generation.authType!,
          baseUrl: generation.baseUrl,
          registryBaseUrl: generation.baseUrl,
          reasoning: { ...declaration, defaultEffort: 'high' as const },
        },
      ],
    };
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => active,
      getResolvedModelConfig: () => {
        throw new Error('must not read live registry');
      },
    } as unknown as Config;
    expect(getReasoningForDisplay(config, active)).toEqual({
      effort: 'medium',
    });
    expect(
      getReasoningForDisplay(config, {
        ...active,
        reasoningRouteBaseUrl: generation.baseUrl,
      }),
    ).toEqual({ effort: 'high' });
  });

  it.each(['openai-effort', 'openai-reasoning'] as const)(
    'projects canonical raw overrides for %s aliases',
    (profile) => {
      const reasoning = resolveReasoningCapabilities(generation, {
        ...declaration,
        profile,
      });
      expect(
        getGptReasoningOverrideState(
          {
            ...generation,
            baseUrl: 'https://openrouter.ai/api/v1',
            extra_body: { reasoning: { enabled: false } },
          },
          reasoning,
        )?.enabled,
      ).toBe(false);
      const extra_body =
        profile === 'openai-effort'
          ? { reasoning_effort: 'high' }
          : { reasoning: { effort: 'high' } };
      const raw = {
        ...generation,
        extra_body,
        reasoningSnapshot: [
          {
            id: generation.model,
            authType: generation.authType!,
            baseUrl: generation.baseUrl,
            reasoning: { ...declaration, profile },
          },
        ],
      };
      clearReasoningRequestOverrides(raw);
      expect(raw.extra_body).toEqual(extra_body);
      expect(
        buildModelReasoningRoutePreview(
          { ...generation, extra_body },
          reasoning,
          undefined,
        )?.[0].currentValue,
      ).toBe('high');
      expect(
        buildModelReasoningRoutePreview(
          { ...generation, extra_body, reasoning: false },
          reasoning,
          undefined,
        )?.[0].currentValue,
      ).toBe('none');
    },
  );

  it.each([
    { reasoning: false },
    { reasoning: { enabled: false } },
    { reasoning: { effort: 'none' } },
  ] as const)(
    'keeps OpenRouter mandatory Kimi K3 display enabled when nested disable %j is stripped',
    (samplingParams) => {
      const k3Generation: ContentGeneratorConfig = {
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'kimi-k3',
        samplingParams,
      };
      const resolved = resolveReasoningCapabilities(k3Generation, undefined);
      expect(
        getGptReasoningOverrideState(k3Generation, resolved),
      ).toBeUndefined();
      const config = {
        getModel: () => k3Generation.model,
        getContentGeneratorConfig: () => k3Generation,
        getResolvedModelConfig: () => undefined,
      } as unknown as Config;
      expect(getReasoningForDisplay(config, k3Generation)).toEqual({
        effort: 'max',
      });
      expect(
        getReasoningForDisplay(config, {
          ...k3Generation,
          reasoning: { effort: 'low' },
        }),
      ).toEqual({ effort: 'low' });
      expect(
        buildModelReasoningRoutePreview(k3Generation, resolved, undefined)?.[0]
          .currentValue,
      ).toBe('max');
    },
  );

  it('projects surviving effort, max_tokens, and flat tier overrides on mandatory OpenRouter K3', () => {
    const base: ContentGeneratorConfig = {
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'kimi-k3',
    };
    const resolved = resolveReasoningCapabilities(base, undefined);
    expect(
      getGptReasoningOverrideState(
        {
          ...base,
          samplingParams: { reasoning: { enabled: false, effort: 'low' } },
        },
        resolved,
      ),
    ).toEqual({
      enabled: true,
      effort: 'low',
      useDefaultEffort: false,
      blocksTierChange: true,
    });
    expect(
      getGptReasoningOverrideState(
        {
          ...base,
          samplingParams: { reasoning: { enabled: false, max_tokens: 8192 } },
        },
        resolved,
      ),
    ).toEqual({
      enabled: true,
      useDefaultEffort: true,
      blocksTierChange: true,
    });
    expect(
      getGptReasoningOverrideState(
        {
          ...base,
          samplingParams: { reasoning: { enabled: false } },
          extra_body: { reasoning_effort: 'low' },
        },
        resolved,
      ),
    ).toEqual({
      enabled: true,
      effort: 'low',
      useDefaultEffort: false,
      blocksTierChange: true,
    });
    const declaredProfile = resolveReasoningCapabilities(base, {
      profile: 'openai-effort',
      defaultEffort: 'high',
    });
    expect(
      getGptReasoningOverrideState(
        {
          ...base,
          samplingParams: { reasoning: { enabled: false } },
          extra_body: { reasoning_effort: 'low' },
        },
        declaredProfile,
        {
          getResolvedModelConfig: () => ({
            capabilities: {
              reasoning: { profile: 'openai-effort', defaultEffort: 'high' },
            },
          }),
        } as unknown as Config,
      ),
    ).toEqual({
      enabled: true,
      effort: 'low',
      useDefaultEffort: false,
      blocksTierChange: true,
    });
  });

  it('keeps non-OpenRouter inferred Kimi K3 display enabled when flat none is stripped', () => {
    const k3Generation: ContentGeneratorConfig = {
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://gateway.example.com/v1',
      model: 'kimi-k3.1-pro',
      samplingParams: { reasoning_effort: 'none' },
    };
    const resolved = resolveReasoningCapabilities(k3Generation, undefined);
    expect(
      getGptReasoningOverrideState(k3Generation, resolved),
    ).toBeUndefined();
    const config = {
      getModel: () => k3Generation.model,
      getContentGeneratorConfig: () => k3Generation,
      getResolvedModelConfig: () => undefined,
    } as unknown as Config;
    expect(getReasoningForDisplay(config, k3Generation)).toEqual({
      effort: 'max',
    });
  });

  it('locks OpenRouter mandatory GPT without a configured capability when nested disable is stripped', () => {
    const syntheticGptReasoning =
      getModelConfiguration('gpt-6-astra')?.reasoning;
    expect(
      getGptReasoningOverrideState(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://openrouter.ai/api/v1',
          model: 'gpt-6-astra',
          samplingParams: { reasoning: { enabled: false } },
        } as ContentGeneratorConfig,
        syntheticGptReasoning,
      ),
    ).toEqual({
      enabled: true,
      useDefaultEffort: true,
      blocksTierChange: true,
    });
    expect(
      getGptReasoningOverrideState(
        {
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-6-astra',
          samplingParams: { reasoning_effort: 'none' },
        } as ContentGeneratorConfig,
        syntheticGptReasoning,
      ),
    ).toEqual({
      enabled: true,
      useDefaultEffort: true,
      blocksTierChange: true,
    });
  });

  it.each([
    {
      name: 'a real flat tier beside a nested budget',
      samplingParams: {
        reasoning: { enabled: false, max_tokens: 8192 },
        reasoning_effort: 'low',
      },
      expectedOverride: {
        enabled: true,
        effort: 'low',
        useDefaultEffort: false,
        blocksTierChange: true,
      },
      expectedDisplay: { effort: 'low' },
    },
    {
      name: 'an out-of-ladder nested effort clamped onto the ladder',
      samplingParams: { reasoning: { enabled: false, effort: 'medium' } },
      expectedOverride: {
        enabled: true,
        effort: 'high',
        useDefaultEffort: false,
        blocksTierChange: true,
      },
      expectedDisplay: { effort: 'high' },
    },
    {
      name: 'a nested budget winning over a surviving nested tier',
      samplingParams: {
        reasoning: { enabled: false, effort: 'low', max_tokens: 8192 },
      },
      expectedOverride: {
        enabled: true,
        useDefaultEffort: true,
        blocksTierChange: true,
      },
      expectedDisplay: {},
    },
    {
      name: 'a placeholder nested effort beside a budget after a flat disable',
      samplingParams: {
        reasoning_effort: 'none',
        reasoning: { effort: '', max_tokens: 8192 },
      },
      expectedOverride: {
        enabled: true,
        useDefaultEffort: true,
        blocksTierChange: true,
      },
      expectedDisplay: {},
    },
  ])(
    'matches the wire for mandatory OpenRouter K3 with $name',
    ({ samplingParams, expectedOverride, expectedDisplay }) => {
      const generation = {
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'kimi-k3',
        samplingParams,
      } as unknown as ContentGeneratorConfig;
      const resolved = resolveReasoningCapabilities(generation, undefined);
      expect(getGptReasoningOverrideState(generation, resolved)).toEqual(
        expectedOverride,
      );
      const config = {
        getModel: () => generation.model,
        getContentGeneratorConfig: () => generation,
        getResolvedModelConfig: () => undefined,
      } as unknown as Config;
      expect(getReasoningForDisplay(config, generation)).toEqual(
        expectedDisplay,
      );
    },
  );

  it('clamps a surviving nested tier onto the built-in GPT ladder the wire uses', () => {
    const generation = {
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'gpt-5-pro',
      samplingParams: { reasoning: { enabled: false, effort: 'low' } },
    } as unknown as ContentGeneratorConfig;
    expect(
      getGptReasoningOverrideState(
        generation,
        resolveReasoningCapabilities(generation, undefined),
      ),
    ).toEqual({
      enabled: true,
      effort: 'high',
      useDefaultEffort: false,
      blocksTierChange: true,
    });
  });

  it('keeps the tier picker for an inferred mandatory K3 route on a custom gateway', () => {
    const generation = {
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://gateway.example.com/v1',
      model: 'kimi-k3.4-pro',
      samplingParams: { reasoning: { enabled: false } },
    } as unknown as ContentGeneratorConfig;
    const resolved = resolveReasoningCapabilities(generation, undefined);
    expect(resolved?.profile).toBe('openai-effort');
    expect(getGptReasoningOverrideState(generation, resolved)).toBeUndefined();
    const preview = buildModelReasoningRoutePreview(
      generation,
      resolved,
      undefined,
    );
    const option = preview?.find((o) => o.id === 'reasoning_effort');
    expect(option?.currentValue).toBe('max');
    expect(
      (option?.options ?? []).flatMap((o) => ('value' in o ? [o.value] : [])),
    ).toEqual(['low', 'high', 'max']);
  });

  it('reconciles a mandatory custom gateway instead of reporting thinking off', () => {
    const configured = {
      profile: 'openai-reasoning' as const,
      defaultEffort: 'high' as const,
    };
    const generation = {
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://gateway.example.com/v1',
      model: 'kimi-k3',
      thinkingMandatory: true,
      samplingParams: { reasoning: { enabled: false } },
      extra_body: { reasoning_effort: 'none' },
    } as unknown as ContentGeneratorConfig;
    const resolved = resolveReasoningCapabilities(generation, configured);
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
      getResolvedModelConfig: () => ({
        capabilities: { reasoning: configured },
      }),
    } as unknown as Config;
    expect(
      getGptReasoningOverrideState(generation, resolved, config),
    ).toBeUndefined();
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'high',
    });
  });

  it('keeps fixed request overrides inside system reasoning policy', () => {
    const generation = {
      model: 'generic-fixed',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://example.com/v1',
      reasoning: { effort: 'high' },
      extra_body: { reasoning_effort: 'high' },
      samplingParams: { reasoning: { effort: 'high' } },
    } as unknown as ContentGeneratorConfig;
    const reasoning = {
      thinking: true,
      efforts: ['low', 'high'],
      defaultEffort: 'low',
      disableField: 'reasoning_effort',
    } as const;
    const config = {
      getModel: () => generation.model,
      getAuthType: () => generation.authType,
      getContentGeneratorConfig: () => generation,
      getModelsConfig: () => ({ getGenerationConfig: () => generation }),
      getModelPreferenceKey: () => 'openai/generic-fixed',
      getResolvedModelConfig: () => ({
        generationConfig: { reasoning: undefined },
        capabilities: { reasoning },
      }),
    } as unknown as Config;
    const settings = (enabled: boolean) =>
      ({
        merged: { model: { generationConfig: { reasoning: undefined } } },
        system: {
          settings: {
            model: {
              preferences: {
                'openai/generic-fixed': { reasoning: { enabled } },
              },
            },
          },
        },
      }) as unknown as LoadedSettings;

    expect(
      restoreFixedReasoningSelection(config, settings(false), 'high'),
    ).toBe(true);
    expect(generation.reasoning).toBe(false);

    generation.reasoning = false;
    expect(restoreFixedReasoningSelection(config, settings(true), 'none')).toBe(
      true,
    );
    expect(generation.reasoning).toBeUndefined();

    generation.reasoning = { effort: 'high' };
    const legacySettings = {
      ...settings(false),
      merged: {
        model: {
          reasoningEffort: 'high',
          generationConfig: { reasoning: undefined },
        },
      },
    } as unknown as LoadedSettings;
    expect(
      restoreFixedReasoningSelection(config, legacySettings, undefined),
    ).toBe(true);
    expect(generation.reasoning).toBe(false);
  });
});
