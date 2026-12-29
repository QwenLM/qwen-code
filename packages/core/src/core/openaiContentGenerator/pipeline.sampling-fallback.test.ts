/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type OpenAI from 'openai';
import type { GenerateContentConfig } from '@google/genai';
import type { ErrorHandler, PipelineConfig } from './types.js';
import { ContentGenerationPipeline } from './pipeline.js';
import type { Config } from '../../config/config.js';
import type { AuthType, ContentGeneratorConfig } from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';

vi.mock('openai');
vi.mock('../../telemetry/loggers.js', () => ({
  logProtocolTagSanitized: vi.fn(),
}));
vi.mock('../../telemetry/gen-ai-request.js', () => ({
  reportOpenAiRequest: vi.fn(),
  reportOpenAiResponse: vi.fn(),
  reportOpenAiChunk: vi.fn(),
}));

describe('ContentGenerationPipeline samplingParams request-level fallback', () => {
  let createMock: ReturnType<typeof vi.fn>;
  let mockClient: OpenAI;

  function buildPipeline(
    samplingParams: Record<string, unknown> | undefined,
    defaultGenerationConfig: GenerateContentConfig = {},
  ): ContentGenerationPipeline {
    createMock = vi.fn().mockResolvedValue({
      id: 'resp-1',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
    });
    mockClient = {
      chat: { completions: { create: createMock } },
    } as unknown as OpenAI;

    const provider = {
      buildClient: vi.fn().mockReturnValue(mockClient),
      buildRequest: vi.fn().mockImplementation((req) => req),
      buildHeaders: vi.fn().mockReturnValue({}),
      getDefaultGenerationConfig: vi
        .fn()
        .mockReturnValue(defaultGenerationConfig),
    } as unknown as OpenAICompatibleProvider;

    const errorHandler = {
      handle: vi.fn().mockImplementation((error: unknown) => {
        throw error;
      }),
      shouldSuppressErrorLogging: vi.fn().mockReturnValue(false),
    } as unknown as ErrorHandler;

    const contentGeneratorConfig = {
      model: 'local-model',
      authType: 'openai' as AuthType,
      baseUrl: 'http://127.0.0.1:8888/v1',
      samplingParams,
    } as ContentGeneratorConfig;

    const config: PipelineConfig = {
      cliConfig: {} as Config,
      provider,
      contentGeneratorConfig,
      errorHandler,
    };
    return new ContentGenerationPipeline(config);
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('preserves request-level temperature: 0 when samplingParams configures other keys such as repetition_penalty', async () => {
    const pipeline = buildPipeline({ repetition_penalty: 1.1 });

    await pipeline.execute(
      {
        model: 'local-model',
        contents: [{ role: 'user', parts: [{ text: 'classify this action' }] }],
        config: {
          temperature: 0,
          maxOutputTokens: 256,
        },
      },
      'classifier-stage1',
    );

    const wireRequest = createMock.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(wireRequest).toMatchObject({
      repetition_penalty: 1.1,
      temperature: 0,
      max_tokens: 256,
    });
  });

  it('passes through request-level sampling fields omitted by samplingParams', async () => {
    const pipeline = buildPipeline({ repetition_penalty: 1.05 });

    await pipeline.execute(
      {
        model: 'local-model',
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        config: {
          temperature: 0.2,
          topP: 0.85,
          topK: 40,
          presencePenalty: 0.1,
          frequencyPenalty: 0.2,
        },
      },
      'req-sampling-fallback',
    );

    const wireRequest = createMock.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(wireRequest).toMatchObject({
      repetition_penalty: 1.05,
      temperature: 0.2,
      top_p: 0.85,
      top_k: 40,
      presence_penalty: 0.1,
      frequency_penalty: 0.2,
    });
  });

  it('keeps config samplingParams precedence over request-level values when both specify a key', async () => {
    const pipeline = buildPipeline({
      temperature: 0.7,
      top_p: 0.9,
      repetition_penalty: 1.1,
    });

    await pipeline.execute(
      {
        model: 'local-model',
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        config: {
          temperature: 0,
          topP: 0.5,
          presencePenalty: 0.3,
        },
      },
      'config-wins',
    );

    const wireRequest = createMock.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(wireRequest).toMatchObject({
      temperature: 0.7,
      top_p: 0.9,
      repetition_penalty: 1.1,
      presence_penalty: 0.3,
    });
  });

  it('keeps zero-valued config samplingParams precedence over request-level values', async () => {
    const pipeline = buildPipeline({
      temperature: 0,
      top_p: 0,
    });

    await pipeline.execute(
      {
        model: 'local-model',
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        config: {
          temperature: 0.9,
          topP: 0.9,
        },
      },
      'config-zero-wins',
    );

    const wireRequest = createMock.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(wireRequest).toMatchObject({
      temperature: 0,
      top_p: 0,
    });
  });

  it('does not inject provider defaults when samplingParams is set and request omits those fields', async () => {
    const pipeline = buildPipeline(
      { max_completion_tokens: 1024 },
      { temperature: 0.8, topP: 0.95 },
    );

    await pipeline.execute(
      {
        model: 'local-model',
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        config: {},
      },
      'no-unsolicited-defaults',
    );

    const wireRequest = createMock.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(wireRequest).toMatchObject({ max_completion_tokens: 1024 });
    expect(wireRequest).not.toHaveProperty('temperature');
    expect(wireRequest).not.toHaveProperty('top_p');
  });
});
