/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import type { Config } from '../../config/config.js';
import { AuthType, type ContentGeneratorConfig } from '../contentGenerator.js';
import type { ReasoningEffort } from '../reasoning-effort.js';
import { ContentGenerationPipeline } from './pipeline.js';
import { DefaultOpenAICompatibleProvider } from './provider/default.js';

const tiers = {
  thinking: true,
  efforts: ['low', 'high'],
  defaultEffort: 'high',
};
const nested = { ...tiers, profile: 'openai-reasoning' };

describe('explicit effort after provider normalization', () => {
  const create = vi.fn();

  beforeEach(() => {
    create.mockClear().mockResolvedValue({
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
    });
  });

  function send({
    declaration = nested,
    generation,
    changes,
    includeThoughts = true,
    effort = 'low',
  }: {
    declaration?: Record<string, unknown> | null;
    generation?: Partial<ContentGeneratorConfig>;
    changes?: Record<string, unknown>;
    includeThoughts?: boolean;
    effort?: ReasoningEffort;
  }) {
    const contentGeneratorConfig = {
      model: 'tiered-model',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://example.test/v1',
      reasoning: { budget_tokens: 2048 },
      extra_body: { thinking_budget: 8123 },
      ...generation,
    };
    const cliConfig = {
      getUsageStatisticsEnabled: () => false,
      getResolvedModelConfig: () =>
        declaration ? { capabilities: { reasoning: declaration } } : undefined,
    } as unknown as Config;
    const provider = new DefaultOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );
    provider.buildClient = () =>
      ({ chat: { completions: { create } } }) as unknown as OpenAI;
    if (changes) {
      const build = provider.buildRequest.bind(provider);
      provider.buildRequest = (...args) => ({ ...build(...args), ...changes });
    }
    const pipeline = new ContentGenerationPipeline({
      cliConfig,
      provider,
      contentGeneratorConfig,
      errorHandler: {
        handle(error) {
          throw error;
        },
        shouldSuppressErrorLogging: () => false,
      },
    });
    return pipeline.execute(
      {
        model: contentGeneratorConfig.model,
        config: { thinkingConfig: { includeThoughts } },
        contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
        reasoningEffort: effort,
      },
      'prompt-id',
    );
  }

  describe.each([
    ['flat', { ...tiers, profile: 'openai-effort' }],
    ['nested', nested],
    ['native', { ...tiers, disableField: 'reasoning_effort' }],
    ['undeclared', null],
  ] as const)('%s reasoning', (format, declaration) => {
    const sampled = { reasoning: { budget_tokens: 4096 } };
    const extra = { reasoning: { budget_tokens: 8192 } };
    const siblings = {
      reasoning: { budget_tokens: 2048, exclude: true, enabled: true },
    };
    const siblingOnly = { reasoning: { exclude: true } };
    const inherited = { budget_tokens: 2048, exclude: true };
    it.each([
      [{ samplingParams: sampled }, sampled.reasoning],
      [{ extra_body: extra }, extra.reasoning],
      [{ samplingParams: sampled, extra_body: extra }, extra.reasoning],
      [{ samplingParams: siblings }, siblings.reasoning],
      [{ extra_body: siblings }, siblings.reasoning],
      [{ samplingParams: siblingOnly }, inherited],
      [{ extra_body: siblingOnly }, inherited],
    ] as const)(
      'preserves the effective budget and siblings for %j',
      async (generation, expected) => {
        await send({ declaration, generation });
        expect(create).toHaveBeenCalledTimes(1);
        const [body] = create.mock.calls[0]!;
        const isNested = format === 'nested';
        expect(body.reasoning).toEqual(
          isNested ? { ...expected, effort: 'low' } : expected,
        );
        expect(body.reasoning_effort).toBe(isNested ? undefined : 'low');
      },
    );
  });

  it.each(['samplingParams', 'extra_body'])(
    'inherits the budget when %s supplies the requested nested effort',
    async (source) => {
      const reasoning = { effort: 'low', exclude: true };
      await send({ generation: { [source]: { reasoning } } });
      expect(create).toHaveBeenCalledTimes(1);
      const [body] = create.mock.calls[0]!;
      expect(body.reasoning).toEqual({ ...reasoning, budget_tokens: 2048 });
      expect(body.reasoning_effort).toBeUndefined();
    },
  );

  it.each([
    ['max', undefined, /xhigh/],
    ['low', { reasoning: { effort: 'low', max_tokens: 4096 } }, /max_tokens/],
  ] as const)(
    'rejects incompatible OpenRouter controls for %s',
    async (effort, extra_body, error) => {
      await expect(
        send({
          declaration: null,
          effort,
          generation: {
            baseUrl: 'https://openrouter.ai/api/v1',
            reasoning: undefined,
            extra_body,
          },
        }),
      ).rejects.toThrow(error);
      expect(create).not.toHaveBeenCalled();
    },
  );

  it('respects a request-level thinking disable', async () => {
    await expect(send({ includeThoughts: false })).rejects.toThrow(
      /disables thinking/,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    [
      'substitutes another tier',
      { reasoning: { effort: 'high' } },
      /conflicts/,
    ],
    ['suppresses the tier', { reasoning: undefined }, /expected field/],
    [
      'moves a nested tier to the flat field',
      { reasoning: undefined, reasoning_effort: 'low' },
      /expected field/,
    ],
    ['disables thinking', { enable_thinking: false }, /conflicts/],
    ['changes the model', { model: 'other' }, /not validated/],
    [
      'drops the nested budget',
      { reasoning: { effort: 'low' } },
      /reasoning\.budget_tokens/,
    ],
    [
      'changes the nested budget',
      { reasoning: { effort: 'low', budget_tokens: 1024 } },
      /reasoning\.budget_tokens/,
    ],
    [
      'drops the second budget',
      { thinking_budget: undefined },
      /thinking_budget/,
    ],
  ] as const)(
    'does not dispatch if the adapter %s',
    async (_, changes, error) => {
      await expect(send({ changes })).rejects.toThrow(error);
      expect(create).not.toHaveBeenCalled();
    },
  );
});
