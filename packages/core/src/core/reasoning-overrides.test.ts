/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AuthType,
  type ContentGeneratorConfig,
  type ContentGenerator,
} from './contentGenerator.js';
import { BaseLlmClient } from './baseLlmClient.js';
import { LlmClient, SendMessageType } from './client.js';
import { buildAgentContentGeneratorConfig } from '../models/content-generator-config.js';
import { Config } from '../config/config.js';
import {
  captureReasoningSnapshot,
  getEffectiveReasoning,
  getGenericEffortOverride,
  resolveReasoningCapabilities,
  validateReasoningCapabilities,
  resolveReasoningForModel,
} from './reasoning-overrides.js';
import type { AvailableModel } from '../models/types.js';
import { QWENCLOUD_MAAS_HOSTS } from './dashscope-source-config.js';

const route: ContentGeneratorConfig = {
  model: 'alias',
  authType: AuthType.USE_OPENAI,
  baseUrl: 'https://one.example/v1',
};
const declaration = {
  profile: 'openai-effort' as const,
  efforts: ['low', 'medium', 'high'] as const,
  defaultEffort: 'medium' as const,
};
const model = (
  id = 'alias',
  defaultEffort: 'low' | 'medium' | 'high' = 'medium',
): AvailableModel => ({
  id,
  label: id,
  authType: AuthType.USE_OPENAI,
  baseUrl: route.baseUrl,
  registryBaseUrl: route.baseUrl,
  capabilities: { reasoning: { ...declaration, defaultEffort } },
});

function snapshotConfig(
  rows: AvailableModel[],
  marker: string | null = route.baseUrl!,
) {
  const generation = {
    ...route,
    apiKey: 'dummy',
    reasoningRouteBaseUrl: marker,
    reasoningSnapshot: captureReasoningSnapshot(rows),
  };
  const config = Object.create(Config.prototype) as Config;
  Object.assign(config, {
    reasoningSnapshot: generation.reasoningSnapshot,
    getAllConfiguredModels: () => rows,
    getContentGeneratorConfig: () => generation,
    getModel: () => route.model,
    getFastModel: () => undefined,
    getModelsConfig: () => ({
      getResolvedModel: (_auth: string, id: string) => ({
        ...rows.find((row) => row.id === id),
        generationConfig: {},
      }),
    }),
    notifyModelChangeListeners: vi.fn(),
    debugLogger: { error: vi.fn() },
  });
  return { config, generation };
}

describe('reasoning declarations', () => {
  it.each([
    { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    { baseUrl: 'https://openrouter.ai/api/v1' },
    { model: 'deepseek-v4-pro' },
    { model: 'gpt-5.5' },
    { model: 'kimi-k3' },
    { authType: AuthType.QWEN_SUBSCRIPTION },
    { authType: AuthType.USE_ANTHROPIC },
  ])('leaves nested disable handling to the adapter for %j', (override) => {
    const generation = {
      ...route,
      ...override,
      extra_body: { reasoning: { enabled: false } },
    };
    const resolved = resolveReasoningCapabilities(generation, {
      thinking: true,
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      disableField: 'enable_thinking',
    });
    expect(resolved).toBeDefined();
    expect(getGenericEffortOverride(generation, resolved)).toBeUndefined();
  });

  it('does not interpret a nested disable on undeclared or profile routes', () => {
    const generation = {
      ...route,
      extra_body: { reasoning: { enabled: false } },
    };
    const profile = validateReasoningCapabilities(route, declaration);
    expect(getGenericEffortOverride(generation, undefined)).toBeUndefined();
    expect(getGenericEffortOverride(generation, profile)).toBeUndefined();
  });

  it('clamps a saved subscription effort to the advertised levels and preserves thinking off', () => {
    const generation: ContentGeneratorConfig = {
      model: 'server-model',
      authType: AuthType.QWEN_SUBSCRIPTION,
      reasoning: { effort: 'medium' },
    };
    const resolved = resolveReasoningCapabilities(generation, {
      thinking: true,
      efforts: ['high', 'low'],
      defaultEffort: 'high',
      disableField: 'enable_thinking',
    });
    expect(resolved?.toggleOnly).not.toBe(true);
    expect(getEffectiveReasoning(generation, resolved)).toEqual({
      effort: 'high',
    });
    expect(
      getEffectiveReasoning({ ...generation, reasoning: undefined }, resolved),
    ).toEqual({ effort: 'high' });
    expect(
      getEffectiveReasoning({ ...generation, reasoning: false }, resolved),
    ).toBe(false);
  });

  it.each(['samplingParams', 'extra_body'] as const)(
    'resolves DeepSeek capabilities and aliases against %s.model',
    (source) => {
      const generation: ContentGeneratorConfig = {
        model: 'deepseek-v4.1-flash-1017',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        thinkingMandatory: true,
        reasoning: { effort: 'xhigh' },
        [source]: { model: 'deepseek-v4-pro' },
      };
      const resolved = resolveReasoningForModel(undefined, generation);
      expect(resolved).toMatchObject({ efforts: ['high', 'max'] });
      expect(resolved?.canDisable).toBeUndefined();
      expect(getEffectiveReasoning(generation, resolved)).toEqual({
        effort: 'max',
      });
    },
  );

  it('uses the final static model declaration without inheriting the configured route marker', () => {
    const { generation } = snapshotConfig(
      [
        model('alias', 'low'),
        {
          ...model('target', 'low'),
          registryBaseUrl: 'https://original.example/v1',
        },
        model('target', 'high'),
      ],
      'https://original.example/v1',
    );
    Object.assign(generation, {
      samplingParams: { model: 'alias' },
      extra_body: { model: 'target' },
      thinkingMandatory: true,
    });
    const resolved = resolveReasoningForModel(
      undefined,
      generation,
      generation.model,
      true,
    );
    expect(resolved).toMatchObject({ defaultEffort: 'high' });
    expect(resolved?.canDisable).toBeUndefined();
  });

  it.each([
    AuthType.USE_OPENAI_RESPONSES,
    AuthType.USE_ANTHROPIC,
    AuthType.USE_GEMINI,
  ])('does not apply Chat Completions model overrides to %s', (authType) => {
    const getResolvedModelConfig = vi.fn();
    resolveReasoningForModel(
      { getResolvedModelConfig },
      {
        model: 'configured',
        authType,
        baseUrl: route.baseUrl,
        samplingParams: { model: 'sampling' },
        extra_body: { model: 'extra' },
      },
    );
    expect(getResolvedModelConfig).toHaveBeenCalledWith(
      authType,
      'configured',
      route.baseUrl,
    );
  });

  it.each([AuthType.USE_OPENAI, AuthType.QWEN_OAUTH])(
    'resolves the final Chat Completions model for %s',
    (authType) => {
      const getResolvedModelConfig = vi.fn();
      resolveReasoningForModel(
        { getResolvedModelConfig },
        {
          model: 'configured',
          authType,
          samplingParams: { model: 'sampling' },
          extra_body: { model: 'extra' },
        },
        'per-call',
      );
      expect(getResolvedModelConfig).toHaveBeenCalledWith(
        authType,
        'extra',
        undefined,
      );
    },
  );

  it('infers known DeepSeek routes only when no capability is declared', () => {
    const target = {
      ...route,
      model: 'deepseek-v4.1-flash-1017',
      baseUrl:
        'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    };
    expect(resolveReasoningCapabilities(target, undefined)).toMatchObject({
      profile: 'deepseek-openai',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      disableField: 'enable_thinking',
    });
    expect(resolveReasoningCapabilities(target, declaration)).toMatchObject({
      ...declaration,
      disableField: 'reasoning_effort',
    });
    const legacy = {
      thinking: true,
      efforts: ['high', 'max'],
      defaultEffort: 'max',
      disableField: 'enable_thinking',
    };
    expect(resolveReasoningCapabilities(target, legacy)).toEqual(legacy);
    expect(
      resolveReasoningCapabilities(target, { thinking: true }),
    ).toBeUndefined();
  });

  it.each([
    'kimi-k3',
    'kimi-k3.1-pro',
    'k3.1-pro',
    'k3.1-pro-highspeed',
    'k3.1-pro-high-speed',
    'kimi-k3-20261231',
    'moonshot/kimi-k3-1-pro-highspeed',
    'kimi-k3-256k',
    'k3-256k',
    'KIMI-K3-256K',
    'moonshot/kimi-k3-256k:latest',
  ])('infers Kimi K3 capabilities for custom OpenAI route %s', (modelId) => {
    const target = { ...route, model: modelId };
    const resolved = resolveReasoningCapabilities(target, undefined);
    expect(resolved).toMatchObject({
      profile: 'openai-effort',
      thinking: true,
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'max',
      canDisable: false,
      disableField: 'reasoning_effort',
    });
    expect(
      getEffectiveReasoning(
        { ...target, reasoning: { effort: 'xhigh' } },
        resolved,
      ),
    ).toEqual({ effort: 'max' });
  });

  it.each([
    { ...route, model: 'kimi-k2.7-code' },
    { ...route, model: 'k3x' },
    { ...route, model: 'kimi-k3x' },
    { ...route, model: 'k3-instruct-nothink' },
    { ...route, model: 'kimi-k3-highspeed' },
    { ...route, model: 'kimi-k3.1-pro-instruct-nothink' },
    { ...route, model: 'k3-256k-instruct-nothink' },
    { ...route, model: 'kimi-k3-20261231-instruct-nothink' },
    {
      ...route,
      model: 'kimi-k3.1-pro',
      authType: AuthType.USE_ANTHROPIC,
    },
    {
      ...route,
      model: 'kimi-k3.1-pro',
      authType: AuthType.USE_OPENAI_RESPONSES,
    },
  ])('does not infer Kimi K3 capabilities for %j', (target) => {
    expect(resolveReasoningCapabilities(target, undefined)).toBeUndefined();
  });

  it('inherits Kimi K3 wire behavior in a partial declaration', () => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'kimi-k3.1-pro' },
        { defaultEffort: 'high' },
      ),
    ).toMatchObject({
      profile: 'openai-effort',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      canDisable: false,
      disableField: 'reasoning_effort',
    });
  });

  it.each([
    ['medium', 'high'],
    ['xhigh', 'max'],
  ] as const)(
    'clamps a declared Kimi K3 default %s onto the inherited ladder as %s',
    (defaultEffort, expected) => {
      expect(
        resolveReasoningCapabilities(
          { ...route, model: 'kimi-k3.1-pro' },
          { defaultEffort },
        ),
      ).toMatchObject({
        profile: 'openai-effort',
        efforts: ['low', 'high', 'max'],
        defaultEffort: expected,
        canDisable: false,
      });
    },
  );

  it('clamps a declared Kimi K3 default with an explicit wire profile', () => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'kimi-k3.1-pro' },
        { profile: 'openai-effort', defaultEffort: 'medium' },
      ),
    ).toMatchObject({
      profile: 'openai-effort',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      canDisable: false,
    });
  });

  it.each([
    [
      'https://api.moonshot.cn/v1',
      { defaultEffort: 'medium' as const },
      'high',
    ],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      { profile: 'openai-effort' as const, defaultEffort: 'xhigh' as const },
      'max',
    ],
  ])(
    'clamps a partial declared default on built-in kimi-k3 route %s',
    (baseUrl, declaration, expected) => {
      expect(
        resolveReasoningCapabilities(
          { ...route, baseUrl, model: 'kimi-k3' },
          declaration,
        ),
      ).toMatchObject({
        efforts: ['low', 'high', 'max'],
        defaultEffort: expected,
        canDisable: false,
      });
    },
  );

  it('still rejects an out-of-ladder default when built-in kimi-k3 declares efforts explicitly', () => {
    expect(
      resolveReasoningCapabilities(
        { ...route, baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3' },
        { efforts: ['low', 'high'], defaultEffort: 'medium' },
      ),
    ).toBeUndefined();
  });

  it('rejects a non-Kimi declared default outside the inherited ladder', () => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'gpt-5.4' },
        { defaultEffort: 'max' },
      ),
    ).toBeUndefined();
  });

  it.each([
    'https://openrouter.ai/api/v1',
    'https://openrouter.ai./api/v1',
    'https://llm.openrouter.ai./api/v1',
  ])('uses the OpenRouter reasoning profile for %s', (baseUrl) => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'moonshotai/kimi-k3', baseUrl },
        undefined,
      ),
    ).toMatchObject({
      profile: 'openai-reasoning',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'max',
    });
  });

  it('keeps a complete custom Kimi K3 declaration authoritative', () => {
    const target = { ...route, model: 'kimi-k3.1-pro' };
    const resolved = resolveReasoningCapabilities(target, {
      profile: 'openai-effort',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
    });
    expect(resolved).toMatchObject({ defaultEffort: 'high' });
    expect(resolved?.canDisable).toBeUndefined();
    expect(
      getEffectiveReasoning({ ...target, reasoning: false }, resolved),
    ).toBe(false);
  });

  it('derives the profile for a complete custom Kimi K3 opt-out', () => {
    const target = { ...route, model: 'kimi-k3.1-pro' };
    const resolved = resolveReasoningCapabilities(target, {
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'low',
    });
    expect(resolved).toMatchObject({
      profile: 'openai-effort',
      defaultEffort: 'low',
    });
    expect(resolved?.canDisable).toBeUndefined();
    expect(
      getEffectiveReasoning({ ...target, reasoning: false }, resolved),
    ).toBe(false);
  });

  it('keeps mandatory thinking on the shipped Moonshot K3 route only', () => {
    const override = {
      profile: 'openai-effort' as const,
      efforts: ['low', 'high', 'max'] as const,
      defaultEffort: 'low' as const,
    };
    const shipped = resolveReasoningCapabilities(
      {
        ...route,
        model: 'kimi-k3',
        baseUrl: 'https://api.moonshot.cn/v1',
      },
      override,
    );
    const custom = resolveReasoningCapabilities(
      { ...route, model: 'kimi-k3' },
      override,
    );
    expect(shipped?.canDisable).toBe(false);
    expect(custom?.canDisable).toBeUndefined();
  });

  it.each(['dashscope-thinking', 'qwen-chat-template'] as const)(
    'keeps a complete custom Kimi K3 %s declaration authoritative',
    (profile) => {
      const target = { ...route, model: 'kimi-k3.1-pro' };
      const resolved = resolveReasoningCapabilities(target, { profile });
      expect(resolved).toMatchObject({ profile, toggleOnly: true });
      expect(resolved?.canDisable).toBeUndefined();
      expect(
        getEffectiveReasoning({ ...target, reasoning: false }, resolved),
      ).toBe(false);
    },
  );

  it.each([
    ['https://api.deepseek.com/v1', 'deepseek-flash', 'low', 'low'],
    ['https://api.deepseek.com/v1', 'deepseek-flash', 'xhigh', 'high'],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'deepseek-v4.1-flash-1017',
      'xhigh',
      'high',
    ],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'deepseek-v4-flash',
      'low',
      'high',
    ],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'deepseek-v4-pro',
      'xhigh',
      'max',
    ],
  ] as const)(
    'normalizes %s / %s / %s before generic clamping',
    (baseUrl, model, effort, expected) => {
      const target = { ...route, baseUrl, model, reasoning: { effort } };
      const resolved = resolveReasoningCapabilities(target, undefined);
      expect(getEffectiveReasoning(target, resolved)).toEqual({
        effort: expected,
      });
      expect(
        getEffectiveReasoning({ ...target, reasoning: false }, resolved),
      ).toBe(false);
      expect(
        getEffectiveReasoning({ ...target, reasoning: undefined }, resolved),
      ).toEqual({ effort: 'high' });
    },
  );

  it('keeps a DeepSeek profile declaration ahead of native alias mapping', () => {
    const target = {
      ...route,
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      reasoning: { effort: 'xhigh' as const },
    };
    const resolved = resolveReasoningCapabilities(target, {
      profile: 'deepseek-openai',
      efforts: ['medium', 'xhigh'],
      defaultEffort: 'medium',
    });
    expect(getEffectiveReasoning(target, resolved)).toEqual({
      effort: 'xhigh',
    });
    expect(
      getEffectiveReasoning({ ...target, reasoning: undefined }, resolved),
    ).toEqual({ effort: 'medium' });
    const legacy = resolveReasoningCapabilities(target, {
      thinking: true,
      efforts: ['low', 'max'],
      defaultEffort: 'max',
      disableField: 'thinking',
    });
    expect(getEffectiveReasoning(target, legacy)).toEqual({ effort: 'max' });
  });

  it('overrides a known default without persisting a user choice', () => {
    const resolved = resolveReasoningCapabilities(
      {
        ...route,
        model: 'qwen3.8-max',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      },
      { defaultEffort: 'medium' },
    );
    expect(resolved).toMatchObject({
      profile: 'dashscope-effort',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'medium',
    });
    expect(getEffectiveReasoning(route, resolved)).toEqual({
      effort: 'medium',
    });
    expect(route.reasoning).toBeUndefined();
    expect(
      getEffectiveReasoning({ reasoning: { effort: 'high' } }, resolved),
    ).toEqual({ effort: 'high' });
    expect(getEffectiveReasoning({ reasoning: false }, resolved)).toBe(false);
  });

  it('inherits mandatory thinking while changing a known model format', () => {
    const capability = resolveReasoningCapabilities(
      { ...route, model: 'gpt-5' },
      declaration,
    );
    expect(capability?.canDisable).toBe(false);
    expect(getEffectiveReasoning({ reasoning: false }, capability)).toEqual({
      effort: 'medium',
    });
  });

  it('inherits default-off until an explicit default is supplied', () => {
    const known = { ...route, model: 'gpt-5.2' };
    const override = { efforts: ['low', 'medium', 'high'] };
    expect(
      getEffectiveReasoning({}, resolveReasoningCapabilities(known, override)),
    ).toBe(false);
    expect(
      getEffectiveReasoning(
        {},
        resolveReasoningCapabilities(known, {
          ...override,
          defaultEffort: 'medium',
        }),
      ),
    ).toEqual({ effort: 'medium' });
  });

  it('preserves undeclared and malformed legacy inputs', () => {
    expect(resolveReasoningCapabilities(route, undefined)).toBeUndefined();
    expect(
      resolveReasoningCapabilities(route, { thinking: true }),
    ).toBeUndefined();
    const reasoning = { effort: 'high' as const, budget_tokens: 5000 };
    expect(getEffectiveReasoning({ reasoning })).toBe(reasoning);
  });

  it.each([
    {},
    { defaultEffort: 'medium' },
    { ...declaration, profile: 'unknown' },
    { ...declaration, efforts: [] },
    { ...declaration, efforts: 'medium' },
    { ...declaration, defaultEffort: null },
    { ...declaration, efforts: ['low', 'low'] },
    { ...declaration, defaultEffort: 'max' },
    { ...declaration, profile: 'gemini' },
    { profile: 'dashscope-thinking', defaultEffort: 'medium' },
  ])('rejects an invalid declaration %j', (value) => {
    expect(resolveReasoningCapabilities(route, value)).toBeUndefined();
    expect(() => validateReasoningCapabilities(route, value)).toThrow(
      'capabilities.reasoning',
    );
  });

  it('accepts xhigh but rejects max in an explicit gemini profile declaration', () => {
    const geminiRoute = {
      ...route,
      authType: AuthType.USE_GEMINI,
      model: 'company-gemini-alias',
    };
    expect(
      validateReasoningCapabilities(geminiRoute, {
        profile: 'gemini',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      }),
    ).toMatchObject({
      profile: 'gemini',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      disableField: 'thinking',
    });
    expect(() =>
      validateReasoningCapabilities(geminiRoute, {
        profile: 'gemini',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      }),
    ).toThrow('capabilities.reasoning');
  });

  it('clamps an inherited default when replacing the tier set', () => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'gpt-5.5' },
        { efforts: ['low', 'high'] },
      ),
    ).toMatchObject({ defaultEffort: 'high' });
  });

  it.each([
    'claude-opus-4-6',
    'us.anthropic.claude-opus-4-6-v1:0',
    'anthropic.claude-opus-4.6',
  ])('inherits native Claude tiers for %s', (model) => {
    expect(
      resolveReasoningCapabilities(
        {
          ...route,
          model,
          authType: AuthType.USE_ANTHROPIC,
        },
        { defaultEffort: 'medium' },
      ),
    ).toMatchObject({
      profile: 'anthropic-adaptive',
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'medium',
    });
  });

  it.each([
    ['qwen3.5-plus', 'https://coding.dashscope.aliyuncs.com/v1'],
    ['qwen3-max-2026-01-23', 'https://coding.dashscope.aliyuncs.com/v1'],
    ['kimi-k2.5', 'https://coding.dashscope.aliyuncs.com/v1'],
    ['kimi-k2.6', 'https://api.moonshot.ai/v1'],
    [
      'qwen3.6-flash',
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    ],
    [
      'glm-5.2',
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    ],
  ])('inherits %s toggle capabilities from its provider', (model, baseUrl) => {
    const target = { ...route, model, baseUrl };
    expect(
      resolveReasoningCapabilities(target, { canDisable: false }),
    ).toMatchObject({
      disableField: baseUrl.includes('moonshot')
        ? 'thinking'
        : 'enable_thinking',
      toggleOnly: true,
      canDisable: false,
    });
    expect(
      resolveReasoningCapabilities(target, { defaultEffort: 'medium' }),
    ).toBeUndefined();
  });

  it('inherits the selected provider policy for the same model', () => {
    // kimi-k2.5 is a Token Plan preset model only; on the Standard endpoint
    // the same override has no provider declaration to extend.
    const target = { ...route, model: 'kimi-k2.5' };
    const input = { canDisable: false };
    expect(
      resolveReasoningCapabilities(
        {
          ...target,
          baseUrl:
            'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        },
        input,
      ),
    ).toMatchObject({ toggleOnly: true, canDisable: false });
    expect(
      resolveReasoningCapabilities(
        {
          ...target,
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        },
        input,
      ),
    ).toBeUndefined();
  });

  it.each(['openai/gpt-5.4', 'openai/gpt-5.4:batch'])(
    'infers nested reasoning for %s',
    (model) => {
      expect(
        resolveReasoningCapabilities(
          {
            ...route,
            model,
            baseUrl: 'https://openrouter.ai/api/v1',
          },
          { defaultEffort: 'medium' },
        ),
      ).toMatchObject({ profile: 'openai-reasoning', defaultEffort: 'medium' });
    },
  );

  it('ignores misleading Qwen hosts during inference', () => {
    expect(
      resolveReasoningCapabilities(
        {
          ...route,
          model: 'qwen3.8-max',
          baseUrl: 'https://evil.example/dashscope.aliyuncs.com',
        },
        { defaultEffort: 'medium' },
      ),
    ).toBeUndefined();
  });

  it.each([
    [
      'maas.qianwenaiapi.com',
      'https://maas.qianwenaiapi.com/compatible-mode/v1',
    ],
    [
      'maas.qwencloudapi.com',
      'https://maas.qwencloudapi.com/compatible-mode/v1',
    ],
    [
      'token-plan.maas.qianwenaiapi.com',
      'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    ],
    [
      'token-plan.maas.qwencloudapi.com',
      'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    ],
  ])(
    'inherits DashScope capabilities for QwenCloud host %s',
    (_host, baseUrl) => {
      // The declaration must omit `thinking` and `profile`: either one returns
      // from validateReasoningDeclaration before `route.baseUrl` is parsed, so
      // the host regex is never reached. qwen3.8-max carries disableField
      // 'reasoning_effort' in both presets, leaving the host match as the only
      // thing selecting 'dashscope-effort' over 'qwen-chat-template'.
      const resolved = resolveReasoningCapabilities(
        { ...route, model: 'qwen3.8-max', baseUrl },
        { canDisable: false },
      );
      expect(resolved).toBeDefined();
      expect(resolved).toMatchObject({ profile: 'dashscope-effort' });
    },
  );

  // Same derived-from-the-leaf shape as the telemetry pin: the gate must keep
  // admitting every host the attribution leaf owns, including its
  // `token-plan.` form, without restating the literals here (#15107).
  it.each(QWENCLOUD_MAAS_HOSTS.flatMap((host) => [host, `token-plan.${host}`]))(
    'admits QwenCloud host %s as a DashScope endpoint',
    (host) => {
      const resolved = resolveReasoningCapabilities(
        {
          ...route,
          model: 'qwen3.8-max',
          baseUrl: `https://${host}/compatible-mode/v1`,
        },
        { canDisable: false },
      );
      expect(resolved).toMatchObject({ profile: 'dashscope-effort' });
    },
  );

  // A lookalike host matches no preset, so resolution returns at the
  // `!inherited && !gpt && !claude && !input.profile` guard before parsing
  // `route.baseUrl`: these pin "unregistered host resolves to nothing", while
  // the positive cases above are what pin the anchored regex.
  it.each([
    [
      'maas.qianwenaiapi.com.evil.com',
      'https://maas.qianwenaiapi.com.evil.com/compatible-mode/v1',
    ],
    [
      'maas.qwencloudapi.com.evil.com',
      'https://maas.qwencloudapi.com.evil.com/compatible-mode/v1',
    ],
    [
      'notmaas.qianwenaiapi.com',
      'https://notmaas.qianwenaiapi.com/compatible-mode/v1',
    ],
    [
      'notmaas.qwencloudapi.com',
      'https://notmaas.qwencloudapi.com/compatible-mode/v1',
    ],
  ])('rejects lookalike QwenCloud host %s', (_host, baseUrl) => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'qwen3.8-max', baseUrl },
        { defaultEffort: 'medium' },
      ),
    ).toBeUndefined();
  });
});

describe('prompt reasoning snapshots', () => {
  it('retains staged reasoning across unmatched route edits and tolerates malformed entries', () => {
    const { config, generation } = snapshotConfig([model()]);
    config.stageReasoningOverrides({ openai: [model('alias', 'high')] });
    config.stageReasoningOverrides({ openai: [null] } as unknown as Parameters<
      Config['stageReasoningOverrides']
    >[0]);
    config.applyReasoningOverrides();
    expect(resolveReasoningForModel(config, generation)).toMatchObject({
      defaultEffort: 'high',
    });
    config.stageReasoningOverrides({
      openai: [{ id: 'alias', baseUrl: route.baseUrl }],
    });
    config.applyReasoningOverrides();
    expect(resolveReasoningForModel(config, generation)).toBeUndefined();
  });

  it('refreshes cached side-model views only on adoption while existing views retain their table', async () => {
    const { config, generation } = snapshotConfig([
      model(),
      model('child', 'low'),
    ]);
    const client = new BaseLlmClient({} as ContentGenerator, config);
    Object.assign(config, { baseLlmClient: client });
    const first = await client.resolveForModel('child', { failClosed: true });
    config.stageReasoningOverrides({ openai: [model('child', 'high')] });
    config.applyReasoningOverrides();
    const second = await client.resolveForModel('child', { failClosed: true });
    expect(
      resolveReasoningForModel(config, first.contentGeneratorConfig),
    ).toMatchObject({ defaultEffort: 'low' });
    expect(second.contentGeneratorConfig.reasoningSnapshot).toBe(
      generation.reasoningSnapshot,
    );
    expect(
      resolveReasoningForModel(config, second.contentGeneratorConfig),
    ).toMatchObject({ defaultEffort: 'high' });
    expect(config.applyReasoningOverrides()).toBe(false);
    expect(
      (await client.resolveForModel('child', { failClosed: true }))
        .contentGenerator,
    ).toBe(second.contentGenerator);
  });

  it.each([
    [false, false, 'high'],
    [true, false, 'medium'],
    [false, true, 'medium'],
  ] as const)(
    'owns promotion only for a primary user prompt (concurrent=%s)',
    async (isConcurrentSideQuery, refused, expected) => {
      const { config, generation } = snapshotConfig([model()]);
      config.stageReasoningOverrides({ openai: [model('alias', 'high')] });
      const cutoff = new Error('post-admission cutoff');
      Object.assign(config, {
        assertCanStartTurn: () => {
          if (refused) throw cutoff;
        },
        getTelemetryIncludeSensitiveSpanAttributes: () => false,
      });
      const client = Object.create(LlmClient.prototype) as LlmClient;
      Object.assign(client, { config });
      const stream = client.sendMessageStream(
        'probe',
        new AbortController().signal,
        'probe',
        {
          type: SendMessageType.UserQuery,
          isConcurrentSideQuery,
          get goalSignal(): never {
            throw cutoff;
          },
        },
      );
      await expect(stream.next()).rejects.toBe(cutoff);
      expect(resolveReasoningForModel(config, generation)).toMatchObject({
        defaultEffort: expected,
      });
    },
  );

  it.each([undefined, route.baseUrl])(
    'preserves the inherited implicit route with endpoint %s',
    (baseUrl) => {
      const { config } = snapshotConfig(
        [
          { ...model('alias', 'low'), registryBaseUrl: undefined },
          model('alias', 'high'),
        ],
        null,
      );
      const child = buildAgentContentGeneratorConfig(config, undefined, {
        baseUrl,
        authType: AuthType.USE_OPENAI,
      });
      expect(child.reasoningRouteBaseUrl).toBeNull();
      expect(resolveReasoningForModel(config, child)).toMatchObject({
        defaultEffort: 'low',
      });
    },
  );

  it('degrades invalid initial declarations without losing healthy routes', () => {
    const invalid = model('invalid');
    invalid.capabilities = { reasoning: { ...declaration, efforts: ['low'] } };
    const config = Object.create(Config.prototype) as Config;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(config, {
      getAllConfiguredModels: () => [invalid, model()],
    });
    const generation = {
      ...route,
      reasoningSnapshot: config.getReasoningSnapshot(),
    };
    config.getReasoningSnapshot();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Model "invalid" capabilities.reasoning'),
    );
    warn.mockRestore();
    expect(
      resolveReasoningForModel(config, generation, 'invalid'),
    ).toBeUndefined();
    expect(resolveReasoningForModel(config, generation)).toMatchObject({
      defaultEffort: 'medium',
    });
  });

  it('rejects invalid legacy tiers on reload and keeps the previous snapshot', () => {
    const { config, generation } = snapshotConfig([model()]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = config.stageReasoningOverrides({
      openai: [
        {
          id: 'alias',
          baseUrl: route.baseUrl,
          capabilities: {
            reasoning: {
              thinking: true,
              disableField: 'enable_thinking',
              efforts: [],
              defaultEffort: 'high',
            },
          },
        },
      ],
    });
    expect(error).toContain('Model "alias"');
    expect(error).toContain('capabilities.reasoning');
    expect(warn).toHaveBeenCalledWith(error);
    warn.mockRestore();
    expect(config.applyReasoningOverrides()).toBe(false);
    expect(resolveReasoningForModel(config, generation)).toMatchObject({
      defaultEffort: 'medium',
    });
  });

  it('keeps invalid rows isolated across prompts and reloads', () => {
    const bad = model('other');
    bad.capabilities = {
      reasoning: {
        thinking: true,
        disableField: 'enable_thinking',
        efforts: [],
      },
    };
    const { config, generation } = snapshotConfig([model(), bad]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      Object.assign(config, { reasoningSnapshot: undefined });
      generation.reasoningSnapshot = config.getReasoningSnapshot();
      expect(config.applyReasoningOverrides()).toBe(false);
      expect(config.applyReasoningOverrides()).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(
        config.stageReasoningOverrides({
          openai: [model('alias', 'low'), bad],
        }),
      ).toContain('other');
      expect(config.applyReasoningOverrides()).toBe(true);
      expect(resolveReasoningForModel(config, generation)).toMatchObject({
        defaultEffort: 'low',
      });
      expect(
        resolveReasoningForModel(config, generation, 'other'),
      ).toBeUndefined();
      expect(config.applyReasoningOverrides()).toBe(false);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('discards an explicit route marker when the effective endpoint changes', () => {
    const baseUrl = 'https://two.example/v1';
    const { generation } = snapshotConfig([
      model(),
      { ...model('alias', 'high'), baseUrl, registryBaseUrl: baseUrl },
    ]);
    expect(
      resolveReasoningForModel(undefined, { ...generation, baseUrl }),
    ).toMatchObject({ defaultEffort: 'high' });
    expect(
      resolveReasoningForModel(undefined, {
        ...generation,
        baseUrl: 'https://unknown.example/v1',
      }),
    ).toBeUndefined();
  });

  it('uses the captured capability for existing DashScope override controls', () => {
    const config = Object.create(Config.prototype) as Config;
    const generation = {
      ...route,
      model: 'qwen3.8-max',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      reasoningRouteBaseUrl: route.baseUrl,
      extra_body: { reasoning_effort: 'high' },
      reasoningSnapshot: captureReasoningSnapshot([model('qwen3.8-max')]),
    };
    Object.assign(config, {
      getContentGeneratorConfig: () => generation,
      getReasoningEffort: () => undefined,
      getResolvedModelConfig: () => {
        throw new Error('must not read live reasoning');
      },
    });
    expect(config.getReasoningEffortOverride()).toEqual({
      source: 'extra_body',
      field: 'reasoning_effort',
    });
  });

  it('is immutable, exact-route scoped, and never falls through to a changed registry', () => {
    const models = [
      model(),
      {
        ...model('alias', 'high'),
        baseUrl: 'https://two.example/v1',
        registryBaseUrl: 'https://two.example/v1',
      },
    ];
    const snapshot = captureReasoningSnapshot(models);
    expect(
      resolveReasoningForModel(
        undefined,
        {
          ...route,
          model: 'parent',
          thinkingMandatory: true,
          reasoningSnapshot: snapshot,
        },
        'alias',
      )?.canDisable,
    ).toBeUndefined();
    models[0]!.capabilities = {
      reasoning: { ...declaration, defaultEffort: 'low' },
    };
    const getResolvedModelConfig = vi.fn();
    const config = { getResolvedModelConfig };
    expect(
      resolveReasoningForModel(config, {
        ...route,
        reasoningSnapshot: snapshot,
      }),
    ).toMatchObject({ defaultEffort: 'medium' });
    expect(
      resolveReasoningForModel(config, {
        ...route,
        baseUrl: 'https://two.example/v1',
        reasoningSnapshot: snapshot,
      }),
    ).toMatchObject({ defaultEffort: 'high' });
    expect(
      resolveReasoningForModel(config, {
        ...route,
        baseUrl: 'https://third.example/v1',
        reasoningSnapshot: snapshot,
      }),
    ).toBeUndefined();
    expect(
      resolveReasoningForModel(
        config,
        { ...route, reasoningSnapshot: snapshot },
        'missing-child',
      ),
    ).toBeUndefined();
    expect(getResolvedModelConfig).not.toHaveBeenCalled();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot[0]!.reasoning!.efforts)).toBe(true);
  });

  it('distinguishes implicit and explicit entries sharing the default endpoint', () => {
    const snapshot = captureReasoningSnapshot([
      { ...model('alias', 'low'), registryBaseUrl: undefined },
      model('alias', 'high'),
    ]);
    expect(
      resolveReasoningForModel(undefined, {
        ...route,
        reasoningSnapshot: snapshot,
        reasoningRouteBaseUrl: null,
      }),
    ).toMatchObject({ defaultEffort: 'low' });
    expect(
      resolveReasoningForModel(undefined, {
        ...route,
        reasoningSnapshot: snapshot,
        reasoningRouteBaseUrl: route.baseUrl,
      }),
    ).toMatchObject({ defaultEffort: 'high' });
  });

  it('adopts the latest table only at admission and retains a child table', () => {
    let models = [model(), model('child', 'low')];
    const generation = {
      ...route,
      reasoningSnapshot: captureReasoningSnapshot(models),
    };
    const child = { ...generation, model: 'child' };
    const config = Object.create(Config.prototype) as Config;
    Object.assign(config, {
      reasoningSnapshot: generation.reasoningSnapshot,
      getAllConfiguredModels: () => models,
      getContentGeneratorConfig: () => generation,
      notifyModelChangeListeners: vi.fn(),
      debugLogger: { error: vi.fn() },
    });
    models = [model('alias', 'low'), model('child', 'medium')];
    models = [model('alias', 'high'), model('child', 'high')];
    expect(resolveReasoningForModel(config, generation)).toMatchObject({
      defaultEffort: 'medium',
    });
    expect(config.applyReasoningOverrides()).toBe(true);
    expect(resolveReasoningForModel(config, generation)).toMatchObject({
      defaultEffort: 'high',
    });
    expect(resolveReasoningForModel(config, child)).toMatchObject({
      defaultEffort: 'low',
    });
  });
  it.each([false, true, 'unknown'])(
    'retains a valid observed update after invalid input (inactive implicit route: %s)',
    (inactive) => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let models = [model('alias', 'low')];
      const generation = {
        ...route,
        reasoningSnapshot: captureReasoningSnapshot(models),
      };
      const config = Object.create(Config.prototype) as Config;
      Object.assign(config, {
        reasoningSnapshot: generation.reasoningSnapshot,
        getAllConfiguredModels: () => models,
        getContentGeneratorConfig: () => generation,
        modelsConfig: { reloadModelProvidersConfig: vi.fn() },
        notifyModelChangeListeners: vi.fn(),
        debugLogger: { error: vi.fn() },
      });
      models = [model('alias', 'high')];
      config.reloadModelProvidersConfig();
      if (inactive) {
        models.push({
          ...model('child'),
          registryBaseUrl: undefined,
          capabilities: {
            reasoning:
              inactive === 'unknown'
                ? { defaultEffort: 'medium' }
                : { efforts: ['low'], defaultEffort: 'high' },
          },
        });
      } else {
        models[0]!.capabilities = {
          reasoning: {
            ...declaration,
            efforts: ['low'],
            defaultEffort: 'high',
          },
        };
      }
      config.reloadModelProvidersConfig();
      expect(resolveReasoningForModel(config, generation)).toMatchObject({
        defaultEffort: 'low',
      });
      expect(config.applyReasoningOverrides()).toBe(true);
      expect(resolveReasoningForModel(config, generation)).toMatchObject({
        defaultEffort: 'high',
      });
      expect(
        config.getContentGeneratorConfig()?.reasoningSnapshot,
      ).toHaveLength(1);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('capabilities.reasoning'),
      );
      warning.mockRestore();
    },
  );
});

it('leaves undeclared subscription effort unset and honors explicit Chat declarations', () => {
  const subscriptionRoute = {
    model: 'future-served-model',
    authType: AuthType.QWEN_SUBSCRIPTION,
    baseUrl: 'https://api.qwen.ai/v1',
  };
  expect(
    resolveReasoningCapabilities(subscriptionRoute, undefined),
  ).toBeUndefined();
  expect(
    resolveReasoningCapabilities(
      { ...subscriptionRoute, authType: AuthType.USE_OPENAI },
      undefined,
    ),
  ).toBeUndefined();
  expect(
    resolveReasoningCapabilities(subscriptionRoute, declaration),
  ).toMatchObject({
    profile: 'openai-effort',
    defaultEffort: 'medium',
  });
});
