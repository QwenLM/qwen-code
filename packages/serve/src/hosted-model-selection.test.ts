/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { setGeneratorReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  applyHostedReasoningEffort,
  HostedReasoningEffortUnsupportedError,
  parseHostedModelSelection,
} from './hosted-model-selection.js';
import { registerHostedLifecycleRoutes } from './hosted-harness-session/lifecycle-routes.js';

describe('Hosted Turn model selection', () => {
  it('replaces a flat tier but rejects an incompatible nested override before applying it', () => {
    const generation: ContentGeneratorConfig = {
      model: 'qwen3-27b',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://proxy.example/v1',
      extra_body: { reasoning_effort: 'low', other: true },
    };
    const config = {
      getContentGeneratorConfig: () => generation,
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['low', 'high'],
            defaultEffort: 'high',
            disableField: 'enable_thinking',
          },
        },
      }),
      setReasoningEffort: (tier: 'high') =>
        setGeneratorReasoningEffort(generation, tier),
      getReasoningEffort: () =>
        generation.reasoning && generation.reasoning.effort,
    } as unknown as Config;
    applyHostedReasoningEffort(config, 'high');
    expect(generation.extra_body).toEqual({ other: true });
    expect(generation.reasoning).toEqual({ effort: 'high' });
    generation.reasoning = undefined;
    generation.extra_body = { reasoning: { effort: 'low' } };
    expect(() => applyHostedReasoningEffort(config, 'high')).toThrow(
      HostedReasoningEffortUnsupportedError,
    );
    expect(generation.reasoning).toBeUndefined();
    expect(generation.extra_body).toEqual({ reasoning: { effort: 'low' } });
  });

  it('keeps old callers optional and returns only the validated selection', () => {
    expect(parseHostedModelSelection(undefined)).toBeUndefined();
    expect(
      parseHostedModelSelection({ modelId: 'configured-model', revision: 1 }),
    ).toEqual({ modelId: 'configured-model', revision: 1 });
  });

  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)(
    'accepts canonical reasoningEffort=%s alongside modelId and revision',
    (reasoningEffort) => {
      expect(
        parseHostedModelSelection({
          modelId: 'configured-model',
          revision: 2,
          reasoningEffort,
        }),
      ).toEqual({
        modelId: 'configured-model',
        revision: 2,
        reasoningEffort,
      });
    },
  );

  it.each([
    null,
    [],
    'model',
    {},
    { modelId: 'model', revision: 0 },
    { modelId: 'model', revision: 1.5 },
    { modelId: 'model', revision: Number.MAX_SAFE_INTEGER + 1 },
    { modelId: 'model', revision: '1' },
    { modelId: '', revision: 1 },
    { modelId: '\nmodel', revision: 1 },
    { modelId: '中'.repeat(171), revision: 1 },
    { modelId: 'model', revision: 1, apiKey: 'unexpected' },
    { modelId: 'model', revision: 1, reasoningEffort: null },
    { modelId: 'model', revision: 1, reasoningEffort: '' },
    { modelId: 'model', revision: 1, reasoningEffort: 'none' },
    { modelId: 'model', revision: 1, reasoningEffort: 'default' },
    { modelId: 'model', revision: 1, reasoningEffort: 'HIGH' },
    { modelId: 'model', revision: 1, reasoningEffort: 'med' },
    { modelId: 'model', revision: 1, reasoningEffort: 1 },
    { modelId: 'model', revision: 1, contextWindowSize: 0 },
    { modelId: 'model', revision: 1, contextWindowSize: -1 },
    { modelId: 'model', revision: 1, contextWindowSize: 1.5 },
    { modelId: 'model', revision: 1, contextWindowSize: '32768' },
    { modelId: 'model', revision: 1, reasoningEfforts: [] },
    { modelId: 'model', revision: 1, reasoningEfforts: ['low', 'low'] },
    { modelId: 'model', revision: 1, reasoningEfforts: ['none'] },
    {
      modelId: 'model',
      revision: 1,
      reasoningEffort: 'xhigh',
      reasoningEfforts: ['low', 'high'],
    },
    {
      modelId: 'model',
      revision: 1,
      reasoningEffort: 'high',
      hostCatalog: true,
    },
    { modelId: 'model', revision: 1, hostCatalog: 'true' },
  ])('rejects malformed selections (%j)', (value) => {
    expect(() => parseHostedModelSelection(value)).toThrow(
      'Invalid Hosted model selection',
    );
  });

  it('parses host catalog metadata and validates declared reasoningEfforts for unlisted models', () => {
    const parsed = parseHostedModelSelection({
      modelId: 'qwen3-unlisted-dynamic',
      revision: 3,
      reasoningEffort: 'high',
      contextWindowSize: 32_768,
      reasoningEfforts: ['low', 'high'],
      hostCatalog: true,
    });
    expect(parsed).toEqual({
      modelId: 'qwen3-unlisted-dynamic',
      revision: 3,
      reasoningEffort: 'high',
      contextWindowSize: 32_768,
      reasoningEfforts: ['low', 'high'],
      hostCatalog: true,
    });
    expect(
      parseHostedModelSelection({
        modelId: 'static-with-window',
        revision: 1,
        contextWindowSize: 128_000,
        hostCatalog: false,
      }),
    ).toEqual({
      modelId: 'static-with-window',
      revision: 1,
      contextWindowSize: 128_000,
    });

    const generation: ContentGeneratorConfig = {
      model: 'qwen3-unlisted-dynamic',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://proxy.example/v1',
    };
    const config = {
      getContentGeneratorConfig: () => generation,
      getResolvedModelConfig: () => undefined,
      setReasoningEffort: (tier: 'high') =>
        setGeneratorReasoningEffort(generation, tier),
      getReasoningEffort: () =>
        generation.reasoning && generation.reasoning.effort,
    } as unknown as Config;

    applyHostedReasoningEffort(config, 'high', parsed);
    expect(generation.reasoning).toEqual({ effort: 'high' });

    expect(() => applyHostedReasoningEffort(config, 'xhigh', parsed)).toThrow(
      HostedReasoningEffortUnsupportedError,
    );
    const nonQwenGeneration: ContentGeneratorConfig = {
      model: 'unlisted-dynamic-model',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://proxy.example/v1',
    };
    const nonQwenConfig = {
      getContentGeneratorConfig: () => nonQwenGeneration,
      getResolvedModelConfig: () => undefined,
      setReasoningEffort: (tier: 'low') =>
        setGeneratorReasoningEffort(nonQwenGeneration, tier),
      getReasoningEffort: () =>
        nonQwenGeneration.reasoning && nonQwenGeneration.reasoning.effort,
    } as unknown as Config;
    expect(() =>
      applyHostedReasoningEffort(nonQwenConfig, 'low', { hostCatalog: true }),
    ).toThrow(HostedReasoningEffortUnsupportedError);
  });

  const tiers = { efforts: ['low', 'high'], defaultEffort: 'high' };

  it.each([
    { profile: 'openai-effort', ...tiers },
    { profile: 'dashscope-effort', ...tiers },
    { profile: 'openai-reasoning', ...tiers },
    { profile: 'deepseek-openai', ...tiers, canDisable: false },
    { profile: 'dashscope-thinking' },
    { profile: 'qwen-chat-template', canDisable: false },
  ])('accepts the selections that %j allows', (reasoning) => {
    const parse = (reasoningEffort?: string) =>
      parseHostedModelSelection({
        modelId: 'model',
        revision: 1,
        hostCatalog: true,
        reasoning,
        ...(reasoningEffort && { reasoningEffort }),
      });
    expect(parse()?.reasoning).toEqual(reasoning);
    if ('canDisable' in reasoning) expect(() => parse('none')).toThrow();
    else expect(parse('none')?.reasoningEffort).toBe('none');
    if ('efforts' in reasoning)
      expect(parse('low')?.reasoningEffort).toBe('low');
    else expect(() => parse('low')).toThrow();
    expect(() => parse('max')).toThrow();
  });

  it.each([
    null,
    {},
    [],
    { ...tiers },
    { profile: 'gemini', ...tiers },
    { profile: 'anthropic-adaptive', ...tiers },
    { profile: 'unknown', ...tiers },
    { profile: 'openai-effort' },
    { profile: 'openai-effort', efforts: ['low'] },
    { profile: 'openai-effort', defaultEffort: 'low' },
    { profile: 'openai-effort', efforts: [], defaultEffort: 'low' },
    { profile: 'openai-effort', efforts: ['low', 'low'], defaultEffort: 'low' },
    { profile: 'openai-effort', efforts: ['none'], defaultEffort: 'none' },
    { profile: 'openai-effort', efforts: ['low'], defaultEffort: 'high' },
    { profile: 'dashscope-thinking', ...tiers },
    { profile: 'dashscope-thinking', canDisable: true },
    { profile: 'dashscope-thinking', thinking: true },
    { profile: 'dashscope-thinking', toggleOnly: true },
    { profile: 'dashscope-thinking', disableField: 'enable_thinking' },
    { thinking: true, toggleOnly: true, disableField: 'enable_thinking' },
  ])('rejects the reasoning declaration %j', (reasoning) => {
    expect(() =>
      parseHostedModelSelection({ modelId: 'model', revision: 1, reasoning }),
    ).toThrow();
  });

  it('returns 400 invalid_hosted_model_selection for malformed modelSelection on context compression route', async () => {
    const app = express();
    app.use(express.json());
    const sessions = new Map([
      [
        'sess-1',
        {
          clientId: 'client-1',
          toolProfile: 'hosted-workspace-shell/1',
          childDepth: 0,
        } as never,
      ],
    ]);
    registerHostedLifecycleRoutes({
      app,
      sessions,
      contract: {} as never,
      brokerOptions: undefined,
      releaseOrphanedConfigOwners: async () => false,
      releaseLeaseNow: async () => false,
    });
    const res = await supertest(app)
      .post('/session/sess-1/context/compress')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({
        operationId: 'op-bad-ms',
        expectedCompactionRevision: 0,
        modelSelection: { modelId: 'm', revision: 1, contextWindowSize: 0 },
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_hosted_model_selection');
  });
});
