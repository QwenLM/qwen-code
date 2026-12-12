/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type OpenAI from 'openai';
import type { GenerateContentParameters } from '@google/genai';
import { GenerateContentResponse } from '@google/genai';
import type { ErrorHandler, PipelineConfig } from './types.js';
import { ContentGenerationPipeline } from './pipeline.js';
import { OpenAIContentConverter } from './converter.js';
import type { Config } from '../../config/config.js';
import type { AuthType, ContentGeneratorConfig } from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';

vi.mock('openai');
vi.mock('./converter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./converter.js')>();
  return {
    // The pipeline settles a parked truncation override with this pure numeric
    // verdict, so it must stay real here — only the converter class is stubbed.
    corroborateTruncationFromCompletionTokens:
      actual.corroborateTruncationFromCompletionTokens,
    OpenAIContentConverter: {
      convertLlmRequestToOpenAI: vi.fn(),
      convertOpenAIResponseToLlm: vi.fn(),
      convertOpenAIChunkToLlm: vi.fn(),
      convertLlmToolsToOpenAI: vi.fn(),
    },
  };
});
vi.mock('../../telemetry/loggers.js', () => ({
  logProtocolTagSanitized: vi.fn(),
}));
vi.mock('../../telemetry/gen-ai-request.js', () => ({
  reportOpenAiRequest: vi.fn(),
  reportOpenAiResponse: vi.fn(),
  reportOpenAiChunk: vi.fn(),
}));

/** `it.each` rows from cases keyed by full title (`$title` would truncate). */
const titled = <T>(cases: Record<string, T>) => Object.entries(cases);

/** A single-turn user request. */
function userRequest(model = 'test-model'): GenerateContentParameters {
  return {
    model,
    contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
  };
}

describe('ContentGenerationPipeline', () => {
  let pipeline: ContentGenerationPipeline;
  let mockProvider: OpenAICompatibleProvider;
  let mockClient: OpenAI;
  let mockConverter: typeof OpenAIContentConverter;
  let mockContentGeneratorConfig: ContentGeneratorConfig;

  beforeEach(() => {
    vi.clearAllMocks();

    mockClient = {
      chat: { completions: { create: vi.fn() } },
    } as unknown as OpenAI;

    mockConverter = OpenAIContentConverter;

    mockProvider = {
      buildClient: vi.fn().mockReturnValue(mockClient),
      buildRequest: vi.fn().mockImplementation((req) => req),
      buildHeaders: vi.fn().mockReturnValue({}),
      getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
    };

    mockContentGeneratorConfig = {
      model: 'test-model',
      authType: 'openai' as AuthType,
      baseUrl: 'https://api.openai.com/v1',
      samplingParams: {
        temperature: 0.7,
        top_p: 0.9,
        max_tokens: 1000,
      },
    } as ContentGeneratorConfig;

    const mockConfig: PipelineConfig = {
      cliConfig: {} as Config,
      provider: mockProvider,
      contentGeneratorConfig: mockContentGeneratorConfig,
      errorHandler: {
        handle: vi.fn().mockImplementation((error: unknown) => {
          throw error;
        }),
        shouldSuppressErrorLogging: vi.fn().mockReturnValue(false),
      } as unknown as ErrorHandler,
    };

    pipeline = new ContentGenerationPipeline(mockConfig);
  });

  describe('execute', () => {
    it.each(
      titled<{
        overrides: object;
        config: Partial<ContentGeneratorConfig>;
        expected: object;
      }>({
        'should default cumulativeStreamingDeltas to false on non-DashScope endpoints (issue #19435)':
          {
            overrides: {},
            config: {
              baseUrl: 'https://api.openai.com/v1',
            },
            expected: { cumulativeStreamingDeltas: false },
          },
        'should default cumulativeStreamingDeltas to true on DashScope-compatible endpoints (issue #19435)':
          {
            overrides: {},
            config: {
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            },
            expected: { cumulativeStreamingDeltas: true },
          },
        'should honor explicit cumulativeStreamingDeltas=true on non-DashScope endpoints (issue #19435)':
          {
            overrides: {},
            config: {
              baseUrl: 'https://api.openai.com/v1',
              cumulativeStreamingDeltas: true,
            },
            expected: { cumulativeStreamingDeltas: true },
          },
        'should honor explicit cumulativeStreamingDeltas=false on DashScope-compatible endpoints (issue #19435)':
          {
            overrides: {},
            config: {
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              cumulativeStreamingDeltas: false,
            },
            expected: { cumulativeStreamingDeltas: false },
          },
        'should let provider cumulativeStreamingDeltas overrides take precedence over content generator config (issue #19435)':
          {
            overrides: { cumulativeStreamingDeltas: false },
            config: {
              baseUrl: 'https://api.openai.com/v1',
              cumulativeStreamingDeltas: true,
            },
            expected: { cumulativeStreamingDeltas: false },
          },
        'should let provider cumulativeStreamingDeltas=true override content generator config false (issue #19435)':
          {
            overrides: { cumulativeStreamingDeltas: true },
            config: {
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              cumulativeStreamingDeltas: false,
            },
            expected: { cumulativeStreamingDeltas: true },
          },
      }),
    )('%s', async (_title, { overrides, config, expected }) => {
      Object.assign(mockContentGeneratorConfig, config);
      mockProvider.getRequestContextOverrides = vi
        .fn()
        .mockReturnValue(overrides);
      const request = userRequest();
      (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([
        { role: 'user', content: 'Hello' },
      ]);
      (mockConverter.convertOpenAIResponseToLlm as Mock).mockReturnValue(
        new GenerateContentResponse(),
      );
      (mockClient.chat.completions.create as Mock).mockResolvedValue({
        id: 'r',
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      });

      await pipeline.execute(request, 'test-prompt-id');

      expect(mockConverter.convertLlmRequestToOpenAI).toHaveBeenCalledWith(
        request,
        expect.objectContaining(expected),
      );
    });
  });
});
