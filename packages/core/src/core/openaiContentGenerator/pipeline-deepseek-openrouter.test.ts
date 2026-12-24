/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import type { GenerateContentParameters } from '@google/genai';
import { GenerateContentResponse } from '@google/genai';
import type { Config } from '../../config/config.js';
import { AuthType, type ContentGeneratorConfig } from '../contentGenerator.js';
import { preloadRuntimeFetchModule } from '../../utils/runtimeFetchOptions.js';
import { ContentGenerationPipeline } from './pipeline.js';
import { DefaultOpenAICompatibleProvider } from './provider/default.js';
import type { ErrorHandler, PipelineConfig } from './types.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1';

describe('ContentGenerationPipeline OpenRouter DeepSeek-V4 reasoning disable', () => {
  let mockCreate: ReturnType<typeof vi.fn>;
  let mockClient: OpenAI;
  let mockErrorHandler: ErrorHandler;

  beforeEach(async () => {
    vi.clearAllMocks();
    await preloadRuntimeFetchModule();
    mockCreate = vi.fn().mockResolvedValue({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1,
      model: 'deepseek/deepseek-v4-pro',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
    });
    mockClient = {
      baseURL: OPENROUTER_URL,
      chat: { completions: { create: mockCreate } },
    } as unknown as OpenAI;
    mockErrorHandler = {
      handle: vi.fn((err: unknown) => {
        throw err;
      }),
      shouldSuppressErrorLogging: vi.fn().mockReturnValue(false),
    };
  });

  async function executeRequest(
    configOverrides: Partial<ContentGeneratorConfig>,
    requestOverrides: Partial<GenerateContentParameters> = {},
    resolvedCapabilities?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const contentGeneratorConfig: ContentGeneratorConfig = {
      authType: AuthType.USE_OPENAI,
      model: 'deepseek/deepseek-v4-pro',
      baseUrl: OPENROUTER_URL,
      apiKey: 'test-key',
      timeout: 10_000,
      maxRetries: 1,
      schemaCompliance: 'auto',
      ...configOverrides,
    };
    const cliConfig = {
      getProxy: vi.fn().mockReturnValue(undefined),
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getTelemetryEnabled: vi.fn().mockReturnValue(false),
      getContentGeneratorConfig: vi
        .fn()
        .mockReturnValue(contentGeneratorConfig),
      getResolvedModelConfig: vi
        .fn()
        .mockReturnValue(
          resolvedCapabilities
            ? { capabilities: { reasoning: resolvedCapabilities } }
            : undefined,
        ),
    } as unknown as Config;

    const provider = new DefaultOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );
    const pipelineConfig: PipelineConfig = {
      cliConfig,
      provider,
      contentGeneratorConfig,
      errorHandler: mockErrorHandler,
    };
    const pipeline = new ContentGenerationPipeline(pipelineConfig);
    (pipeline as unknown as { client: OpenAI }).client = mockClient;
    (
      pipeline as unknown as {
        converter: {
          convertGeminiRequestToOpenAI: ReturnType<typeof vi.fn>;
          convertOpenAIResponseToGemini: ReturnType<typeof vi.fn>;
        };
      }
    ).converter = {
      convertGeminiRequestToOpenAI: vi
        .fn()
        .mockReturnValue([{ role: 'user', content: 'hi' }]),
      convertOpenAIResponseToGemini: vi
        .fn()
        .mockReturnValue(new GenerateContentResponse()),
    };

    await pipeline.execute(
      {
        model: contentGeneratorConfig.model,
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        ...requestOverrides,
      } as GenerateContentParameters,
      'prompt-1',
    );
    return mockCreate.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  }

  it.each([
    'deepseek/deepseek-v4-pro',
    'deepseek/deepseek-v4.1-flash',
    'deepseek-v4.1-flash',
  ])(
    'emits OpenRouter reasoning={enabled:false} without enable_thinking for %s on reasoning:false and includeThoughts:false',
    async (model) => {
      const configDisabled = await executeRequest({ model, reasoning: false });
      expect(configDisabled['reasoning']).toEqual({ enabled: false });
      expect(configDisabled['enable_thinking']).toBeUndefined();
      expect(configDisabled['reasoning_effort']).toBeUndefined();

      const perRequestDisabled = await executeRequest(
        { model, reasoning: { effort: 'max' } },
        { config: { thinkingConfig: { includeThoughts: false } } },
      );
      expect(perRequestDisabled['reasoning']).toEqual({ enabled: false });
      expect(perRequestDisabled['enable_thinking']).toBeUndefined();
      expect(perRequestDisabled['reasoning_effort']).toBeUndefined();
    },
  );

  it('preserves OpenRouter reasoning={effort} without enable_thinking for deepseek/deepseek-v4-pro when enabled', async () => {
    const wire = await executeRequest({
      model: 'deepseek/deepseek-v4-pro',
      reasoning: { effort: 'low' },
    });
    expect(wire['reasoning']).toEqual({ effort: 'low' });
    expect(wire['enable_thinking']).toBeUndefined();
    expect(wire['reasoning_effort']).toBeUndefined();
  });

  it('does not emit reasoning={enabled:false} when thinkingMandatory is true on OpenRouter', async () => {
    const wire = await executeRequest(
      {
        model: 'deepseek/deepseek-v4-pro',
        thinkingMandatory: true,
        reasoning: false,
      },
      { config: { thinkingConfig: { includeThoughts: false } } },
    );
    expect(wire['reasoning']).toBeUndefined();
    expect(wire['enable_thinking']).toBeUndefined();
  });

  it('preserves an explicit user reasoning declaration disable shape on OpenRouter', async () => {
    const wire = await executeRequest(
      { model: 'deepseek/deepseek-v4-pro', reasoning: false },
      {},
      {
        profile: 'deepseek-openai',
        efforts: ['high', 'max'],
        defaultEffort: 'high',
      },
    );
    expect(wire['thinking']).toEqual({ type: 'disabled' });
    expect(wire['reasoning']).toBeUndefined();
  });
});
