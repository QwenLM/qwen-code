/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  createContentGenerator,
  type ContentGenerator,
  type ContentGeneratorConfig,
} from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { isSideRequest } from '@qwen-code/qwen-code-core/utils/side-request-context.js';
import type { GenerateContentParameters } from '@google/genai';
import { executeGeneration } from './generation.js';

vi.mock(
  '@qwen-code/qwen-code-core/core/contentGenerator.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/core/contentGenerator.js')
    >()),
    createContentGenerator: vi.fn(),
  }),
);

function createConfig(
  fastModel: string | undefined,
  configOverrides: Partial<ContentGeneratorConfig> = {},
) {
  const generateContentStream = vi.fn(async function* (
    _request: GenerateContentParameters,
    _promptId: string,
  ) {
    yield {
      candidates: [{ content: { parts: [{ thought: true }] } }],
    };
    yield {
      candidates: [{ content: { parts: [{ text: 'Hello' }] } }],
    };
    yield {
      candidates: [{ content: { parts: [{ text: ' world' }] } }],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
    };
  });
  const resolveForModel = vi.fn(async (model: string) => ({
    contentGenerator: { generateContentStream },
    contentGeneratorConfig: {
      model,
      authType: AuthType.USE_OPENAI,
      ...configOverrides,
    },
    model,
  }));
  const getFastModel = vi.fn(
    (_opts?: { requirePinnedEndpoint?: boolean }) => fastModel,
  );
  const config = {
    getFastModel,
    getModel: () => 'main-model',
    getBaseLlmClient: () => ({ resolveForModel }),
  } as unknown as Config;
  return { config, generateContentStream, getFastModel, resolveForModel };
}

describe('executeGeneration', () => {
  it('streams a stateless, tool-free request through the fast model', async () => {
    const { config, generateContentStream, resolveForModel } =
      createConfig('fast-model');
    const events: unknown[] = [];

    const result = await executeGeneration(
      config,
      'request-1',
      'Translate this',
      new AbortController().signal,
      async (event) => {
        events.push(event);
      },
    );

    expect(resolveForModel).toHaveBeenCalledWith('fast-model', {
      failClosed: true,
    });
    expect(generateContentStream).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'fast-model',
        contents: [{ role: 'user', parts: [{ text: 'Translate this' }] }],
        config: expect.objectContaining({
          tools: [],
          thinkingConfig: { thinkingBudget: 0, includeThoughts: false },
        }),
      }),
      'generation:request-1',
    );
    expect(generateContentStream.mock.calls[0]?.[0].config).not.toHaveProperty(
      'maxOutputTokens',
    );
    expect(events).toEqual([
      { type: 'started', model: 'fast-model', modelSource: 'fast' },
      { type: 'thinking' },
      { type: 'delta', seq: 0, text: 'Hello' },
      { type: 'delta', seq: 1, text: ' world' },
    ]);
    expect(result).toEqual({
      model: 'fast-model',
      modelSource: 'fast',
      inputTokens: 4,
      outputTokens: 2,
    });
  });

  it('marks the request as a side request', async () => {
    const { config, generateContentStream } = createConfig('fast-model');
    const marks: boolean[] = [];
    const stream = generateContentStream.getMockImplementation()!;
    generateContentStream.mockImplementation((...args) => {
      marks.push(isSideRequest());
      return stream(...args);
    });

    await executeGeneration(
      config,
      'request-1',
      'Translate this',
      new AbortController().signal,
      async () => {},
    );

    expect(marks).toEqual([true]);
  });

  it('uses the main model when no valid fast model is available', async () => {
    const { config, resolveForModel } = createConfig(undefined);

    const result = await executeGeneration(
      config,
      'request-2',
      'Summarize this',
      new AbortController().signal,
      async () => undefined,
    );

    expect(resolveForModel).toHaveBeenCalledWith('main-model', {
      failClosed: true,
    });
    expect(result.modelSource).toBe('main');
  });

  it('falls back to the main model when the fast model cannot be resolved', async () => {
    const { config, resolveForModel } = createConfig('invalid-fast-model');
    resolveForModel.mockRejectedValueOnce(new Error('Unknown model'));

    const result = await executeGeneration(
      config,
      'request-3',
      'Rewrite this',
      new AbortController().signal,
      async () => undefined,
    );

    expect(resolveForModel).toHaveBeenNthCalledWith(1, 'invalid-fast-model', {
      failClosed: true,
    });
    expect(resolveForModel).toHaveBeenNthCalledWith(2, 'main-model', {
      failClosed: true,
    });
    expect(result).toEqual(
      expect.objectContaining({ model: 'main-model', modelSource: 'main' }),
    );
  });

  it.each([undefined, 'missing-fast'])(
    'fails before generating under fast-only when the fast model is %s',
    async (fastModel) => {
      const { config, generateContentStream, getFastModel, resolveForModel } =
        createConfig(fastModel);
      resolveForModel.mockRejectedValueOnce(new Error('Unknown model'));
      const emit = vi.fn();

      await expect(
        executeGeneration(
          config,
          'request-4',
          'Hello',
          new AbortController().signal,
          emit,
          {
            modelPolicy: 'fast-only',
          },
        ),
      ).rejects.toMatchObject({
        data: { errorKind: 'fast_model_unavailable' },
      });

      expect(getFastModel).toHaveBeenCalledWith({
        requirePinnedEndpoint: true,
      });
      expect(resolveForModel.mock.calls).toEqual(
        fastModel
          ? [[fastModel, { failClosed: true, isolatedRoute: true }]]
          : [],
      );
      expect(generateContentStream).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    },
  );

  it('uses a request-local provider configuration for an explicit tier', async () => {
    const configOverrides = {
      reasoning: { effort: 'high', budget_tokens: 2400 },
      extra_body: { enable_thinking: false, reasoning_effort: 'high', seed: 3 },
    } as const;
    const { config, generateContentStream } = createConfig(
      'gpt-5.5',
      configOverrides,
    );
    const generator = { generateContentStream } as unknown as ContentGenerator;
    vi.mocked(createContentGenerator).mockResolvedValueOnce(generator);
    const signal = new AbortController().signal;

    await executeGeneration(config, 'request-5', 'Hello', signal, vi.fn(), {
      modelPolicy: 'fast-only',
      reasoningEffort: 'low',
    });
    expect(createContentGenerator).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: 'gpt-5.5',
        reasoning: { effort: 'low' },
        extra_body: { seed: 3 },
      }),
      config,
      true,
    );
    expect(generateContentStream.mock.calls[0]?.[0].config).not.toHaveProperty(
      'thinkingConfig',
    );
    await executeGeneration(config, 'request-6', 'Hello', signal, vi.fn());
    expect(
      generateContentStream.mock.calls[1]?.[0].config?.thinkingConfig,
    ).toEqual({
      thinkingBudget: 0,
      includeThoughts: false,
    });
    expect(configOverrides).toEqual({
      reasoning: { effort: 'high', budget_tokens: 2400 },
      extra_body: { enable_thinking: false, reasoning_effort: 'high', seed: 3 },
    });
  });

  it('sends explicit none for a reasoning-capable Responses model', async () => {
    const { config, generateContentStream } = createConfig('gpt-5.5', {
      authType: AuthType.USE_OPENAI_RESPONSES,
    });
    vi.mocked(createContentGenerator).mockResolvedValueOnce({
      generateContentStream,
    } as unknown as ContentGenerator);
    const emit = vi.fn();

    await executeGeneration(
      config,
      'request-7',
      'Hello',
      new AbortController().signal,
      emit,
      {
        reasoningEffort: 'none',
      },
    );

    expect(createContentGenerator).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reasoning: false,
        extra_body: { reasoning: { effort: 'none' } },
      }),
      config,
      true,
    );
    expect(generateContentStream.mock.calls[0]?.[0].config).not.toHaveProperty(
      'thinkingConfig',
    );
    expect(emit).not.toHaveBeenCalledWith({ type: 'thinking' });
  });

  it('rejects none for a model with mandatory reasoning', async () => {
    const { config, generateContentStream } = createConfig('gpt-5');
    const emit = vi.fn();
    await expect(
      executeGeneration(
        config,
        'request-8',
        'Hello',
        new AbortController().signal,
        emit,
        {
          reasoningEffort: 'none',
        },
      ),
    ).rejects.toMatchObject({ data: { errorKind: 'reasoning_not_supported' } });
    expect(generateContentStream).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('does not call the provider if cancelled during model resolution', async () => {
    const { config, generateContentStream, resolveForModel } =
      createConfig('fast');
    const abort = new AbortController();
    resolveForModel.mockImplementationOnce(async (model) => {
      abort.abort();
      return {
        contentGenerator: { generateContentStream },
        contentGeneratorConfig: { model, authType: AuthType.USE_OPENAI },
        model,
      };
    });
    const emit = vi.fn();
    await expect(
      executeGeneration(config, 'request-9', 'Hello', abort.signal, emit, {
        modelPolicy: 'fast-only',
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(generateContentStream).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});
