/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { setGeneratorReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  applyHostedReasoningEffort,
  HostedReasoningEffortUnsupportedError,
  parseHostedModelSelection,
} from './hosted-model-selection.js';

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
  ])('rejects malformed selections (%j)', (value) => {
    expect(() => parseHostedModelSelection(value)).toThrow(
      'Invalid Hosted model selection',
    );
  });
});
