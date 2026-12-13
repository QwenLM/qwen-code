/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import type OpenAI from 'openai';
import type {
  GenerateContentParameters,
  GenerateContentResponse,
} from '@google/genai';
import type { ErrorHandler, PipelineConfig } from './types.js';
import { ContentGenerationPipeline } from './pipeline.js';
import { OpenAIContentConverter } from './converter.js';
import type { Config } from '../../config/config.js';
import {
  type AuthType,
  type ContentGeneratorConfig,
  type PromptCacheSharingParameters,
} from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';
import { DEFAULT_OPENAI_BASE_URL } from './constants.js';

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

/** A single-turn user request. */
function userRequest(
  model = 'test-model',
  config?: GenerateContentParameters['config'],
): GenerateContentParameters {
  return {
    model,
    contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
    ...(config ? { config } : {}),
  };
}

/** An OpenAI stream chunk with a single choice. */
function chunkOf(
  delta: Record<string, unknown> = {},
  finish_reason: string | null = null,
): OpenAI.Chat.ChatCompletionChunk {
  return {
    id: 'chunk',
    choices: [{ delta, finish_reason }],
  } as unknown as OpenAI.Chat.ChatCompletionChunk;
}

/** An SDK stream yielding `items` in order; an Error item is thrown instead. */
function streamOf(...items: unknown[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) {
        if (item instanceof Error) throw item;
        yield item as OpenAI.Chat.ChatCompletionChunk;
      }
    },
  };
}

/** Drains `gen`; resolves with what it yielded and the error that ended it. */
async function settle<T>(gen: AsyncIterable<T>) {
  const items: T[] = [];
  let error: unknown;
  try {
    for await (const item of gen) items.push(item);
  } catch (e) {
    error = e;
  }
  return { items, error };
}

/** A test-model request carrying `signal`. */
const abortable = (signal = new AbortController().signal) =>
  userRequest('test-model', { abortSignal: signal });

/** Joined non-thought text across everything the pipeline yielded. */
const visibleText = (items: GenerateContentResponse[]) =>
  items
    .flatMap((item) => item.candidates?.[0]?.content?.parts ?? [])
    .filter((part) => !part.thought)
    .map((part) => part.text ?? '')
    .join('');

describe('ContentGenerationPipeline leading thinking blocks', () => {
  let pipeline: ContentGenerationPipeline;
  let mockProvider: OpenAICompatibleProvider;
  let mockClient: OpenAI;
  let mockConverter: typeof OpenAIContentConverter;

  beforeEach(() => {
    vi.clearAllMocks();

    mockClient = {
      baseURL: DEFAULT_OPENAI_BASE_URL,
      chat: {
        completions: {
          create: vi.fn(),
        },
      },
    } as unknown as OpenAI;

    mockConverter = OpenAIContentConverter;

    mockProvider = {
      buildClient: vi.fn().mockReturnValue(mockClient),
      buildRequest: vi.fn().mockImplementation((req) => req),
      buildHeaders: vi.fn().mockReturnValue({}),
      getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
    };

    const mockErrorHandler = {
      handle: vi.fn().mockImplementation((error: unknown) => {
        throw error;
      }),
      shouldSuppressErrorLogging: vi.fn().mockReturnValue(false),
    } as unknown as ErrorHandler;

    const mockConfig: PipelineConfig = {
      cliConfig: {} as Config,
      provider: mockProvider,
      contentGeneratorConfig: {
        model: 'test-model',
        authType: 'openai' as AuthType,
        baseUrl: 'https://api.openai.com/v1',
        samplingParams: {
          temperature: 0.7,
          top_p: 0.9,
          max_tokens: 1000,
        },
      } as ContentGeneratorConfig,
      errorHandler: mockErrorHandler,
    };

    pipeline = new ContentGenerationPipeline(mockConfig);
  });

  const createMock = () => mockClient.chat.completions.create as Mock;

  /** Serves `stream` from create() and starts a streaming request. */
  function streamFrom(
    stream: unknown,
    request: PromptCacheSharingParameters = userRequest(),
    promptId = 'test-prompt-id',
  ) {
    (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
    createMock().mockResolvedValue(stream);
    return pipeline.executeStream(request, promptId);
  }

  async function withRealChunkConverter(
    body: () => Promise<void>,
    parsingOptions: Record<string, boolean> = {
      contentOnlyThinkingTagLeaks: true,
    },
  ) {
    const actual =
      await vi.importActual<typeof import('./converter.js')>('./converter.js');
    vi.mocked(
      OpenAIContentConverter.convertOpenAIChunkToLlm,
    ).mockImplementation(actual.OpenAIContentConverter.convertOpenAIChunkToLlm);
    mockProvider.getResponseParsingOptions = vi
      .fn()
      .mockReturnValue(parsingOptions);
    try {
      await body();
    } finally {
      vi.mocked(OpenAIContentConverter.convertOpenAIChunkToLlm).mockReset();
    }
  }

  it('withholds a buffered content-only leading block when the stream errors', async () =>
    withRealChunkConverter(async () => {
      const streamError = new Error('connection reset');
      const { items, error } = await settle(
        await streamFrom(
          streamOf(chunkOf({ content: '<thinking>\nsecret' }), streamError),
        ),
      );

      expect(error).toBe(streamError);
      expect(visibleText(items)).toBe('');
    }));

  it('releases a buffered content-only leading block on a clean end', async () =>
    withRealChunkConverter(async () => {
      const content = '<thinking>\nsecret\n</thinking>';
      const { items, error } = await settle(
        await streamFrom(streamOf(chunkOf({ content }))),
      );

      expect(error).toBeUndefined();
      expect(visibleText(items)).toBe(content);
    }));

  it('withholds a balanced leading block after reasoning on a clean end', async () =>
    withRealChunkConverter(async () => {
      const content = '<thinking>\nsecret\n</thinking>';
      const { items, error } = await settle(
        await streamFrom(
          streamOf(
            chunkOf({ content }),
            chunkOf({ reasoning_content: 'Let me check <think>' }),
          ),
        ),
      );

      expect(error).toBeUndefined();
      const parts = items.flatMap(
        (item) => item.candidates?.[0]?.content?.parts ?? [],
      );
      expect(parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: '\nsecret\n', thought: true }),
        ]),
      );
      expect(visibleText(items)).toBe('');
    }));

  it('withholds a balanced leading block before a tool call at a frameless clean end', async () =>
    withRealChunkConverter(async () => {
      const { items, error } = await settle(
        await streamFrom(
          streamOf(
            chunkOf({ content: '<thinking>hidden</thinking>' }),
            chunkOf({
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'read_file', arguments: '{}' },
                },
              ],
            }),
          ),
        ),
      );

      expect(error).toBeUndefined();
      const parts = items.flatMap(
        (item) => item.candidates?.[0]?.content?.parts ?? [],
      );
      expect(parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: 'hidden', thought: true }),
        ]),
      );
      expect(visibleText(items)).toBe('');
    }));

  it('drops an unclosed leading block before a parked finish is yielded', async () =>
    withRealChunkConverter(async () => {
      const usageChunk = {
        id: 'usage',
        choices: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      } as unknown as OpenAI.Chat.ChatCompletionChunk;
      const { items, error } = await settle(
        await streamFrom(
          streamOf(
            chunkOf({ content: '<thinking>plan' }),
            chunkOf({}, 'stop'),
            usageChunk,
          ),
        ),
      );

      expect(error).toMatchObject({ type: 'PROTOCOL_TAG_LEAK' });
      expect(visibleText(items)).toBe('');
    }));

  it('rejects an unresolved leading block at a clean end after the guard states', async () =>
    withRealChunkConverter(async () => {
      const { items, error } = await settle(
        await streamFrom(
          streamOf(
            chunkOf({ content: '<thinking>\nsecret' }),
            chunkOf({ reasoning_content: 'Let me check <think>' }),
          ),
        ),
      );

      expect(error).toMatchObject({ type: 'PROTOCOL_TAG_LEAK' });
      expect(visibleText(items)).toBe('');
    }));

  it('rejects an unresolved leading prefix at a clean end', async () =>
    withRealChunkConverter(async () => {
      const { items, error } = await settle(
        await streamFrom(streamOf(chunkOf({ content: '<thi' }))),
      );

      expect(error).toMatchObject({ type: 'PROTOCOL_TAG_LEAK' });
      expect(visibleText(items)).toBe('');
    }));

  it('rejects a confirmed unclosed block in a stop finish chunk', async () =>
    withRealChunkConverter(async () => {
      const { items, error } = await settle(
        await streamFrom(
          streamOf(chunkOf({ content: '<thinking>\nsecret' }, 'stop')),
        ),
      );

      expect(error).toMatchObject({ type: 'PROTOCOL_TAG_LEAK' });
      expect(visibleText(items)).toBe('');
    }));

  it.each(['<', '<t', '<thi', '<think', '<thinking', '<think '] as const)(
    'releases the unresolved leading prefix %j in a stop finish chunk',
    async (prefix) =>
      withRealChunkConverter(async () => {
        const { items, error } = await settle(
          await streamFrom(streamOf(chunkOf({ content: prefix }, 'stop'))),
        );

        expect(error).toBeUndefined();
        expect(visibleText(items)).toBe(prefix);
      }),
  );

  it('releases an unresolved leading prefix held across a stop finish chunk', async () =>
    withRealChunkConverter(async () => {
      const { items, error } = await settle(
        await streamFrom(
          streamOf(chunkOf({ content: '<think' }), chunkOf({}, 'stop')),
        ),
      );

      expect(error).toBeUndefined();
      expect(visibleText(items)).toBe('<think');
    }));

  it('keeps a balanced block followed by an unclosed one visible', async () =>
    withRealChunkConverter(async () => {
      const content = '<thinking>a</thinking><thinking>b';
      const { items, error } = await settle(
        await streamFrom(streamOf(chunkOf({ content }))),
      );

      expect(error).toBeUndefined();
      expect(visibleText(items)).toBe(content);
    }));

  it('withholds a buffered leading block on an aborted clean end', async () =>
    withRealChunkConverter(async () => {
      const abortController = new AbortController();
      const mockStream = {
        async *[Symbol.asyncIterator]() {
          yield chunkOf({ content: '<thinking>\nsecret\n</thinking>' });
          abortController.abort();
        },
      };

      const { items, error } = await settle(
        await streamFrom(mockStream, abortable(abortController.signal)),
      );

      expect(error).toBeUndefined();
      expect(visibleText(items)).toBe('');
    }));

  it('demotes a leading block when the finish chunk carries tool calls', async () =>
    withRealChunkConverter(async () => {
      const { items, error } = await settle(
        await streamFrom(
          streamOf(
            chunkOf({ content: '<thinking>hidden</thinking>' }),
            chunkOf(
              {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{}' },
                  },
                ],
              },
              'tool_calls',
            ),
          ),
        ),
      );

      expect(error).toBeUndefined();
      const parts = items.flatMap(
        (item) => item.candidates?.[0]?.content?.parts ?? [],
      );
      expect(parts).toEqual([
        expect.objectContaining({ text: 'hidden', thought: true }),
        expect.objectContaining({
          functionCall: expect.objectContaining({ name: 'read_file' }),
        }),
      ]);
      expect(visibleText(items)).toBe('');
    }));
});
