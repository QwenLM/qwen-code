/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Mid-stream request-ID propagation. `pipeline.test.ts` already sits above the
 * test-file size gate's hard limit, so this suite lives in a focused sibling
 * with its own minimal harness instead of growing it.
 */

import type { Mock } from 'vitest';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type OpenAI from 'openai';
import type { GenerateContentParameters } from '@google/genai';
import { GenerateContentResponse } from '@google/genai';
import type { ErrorHandler, PipelineConfig } from './types.js';
import { ContentGenerationPipeline, StreamContentError } from './pipeline.js';
import { OpenAIContentConverter } from './converter.js';
import type { Config } from '../../config/config.js';
import type { AuthType, ContentGeneratorConfig } from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';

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
vi.mock('openai');
vi.mock('../../telemetry/loggers.js', () => ({
  logProtocolTagSanitized: vi.fn(),
}));
vi.mock('../../telemetry/gen-ai-request.js', () => ({
  reportOpenAiRequest: vi.fn(),
  reportOpenAiResponse: vi.fn(),
  reportOpenAiChunk: vi.fn(),
}));

/** A single-turn user request. */
const userRequest = (model = 'test-model'): GenerateContentParameters => ({
  model,
  contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
});

/** An OpenAI stream chunk with a single choice. */
function chunkOf(
  delta: Record<string, unknown> = {},
  finish_reason: string | null = null,
  fields: Record<string, unknown> = {},
): OpenAI.Chat.ChatCompletionChunk {
  return {
    id: 'chunk',
    choices: [{ delta, finish_reason }],
    ...fields,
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

describe('ContentGenerationPipeline mid-stream request_id propagation', () => {
  const BASE_URL = 'https://api.openai.com/v1';

  let pipeline: ContentGenerationPipeline;
  let mockClient: OpenAI;

  beforeEach(() => {
    vi.clearAllMocks();

    mockClient = {
      baseURL: BASE_URL,
      chat: { completions: { create: vi.fn() } },
    } as unknown as OpenAI;

    const provider = {
      buildClient: vi.fn().mockReturnValue(mockClient),
      buildRequest: vi.fn().mockImplementation((req) => req),
      buildHeaders: vi.fn().mockReturnValue({}),
      getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
    } as unknown as OpenAICompatibleProvider;

    const errorHandler = {
      handle: vi.fn().mockImplementation((error: unknown) => {
        throw error;
      }),
      shouldSuppressErrorLogging: vi.fn().mockReturnValue(false),
    } as unknown as ErrorHandler;

    const config: PipelineConfig = {
      cliConfig: {} as Config,
      provider,
      contentGeneratorConfig: {
        model: 'test-model',
        authType: 'openai' as AuthType,
        baseUrl: BASE_URL,
      } as ContentGeneratorConfig,
      errorHandler,
    };
    pipeline = new ContentGenerationPipeline(config);
  });

  const createMock = () => mockClient.chat.completions.create as Mock;

  const httpResponse = (headers: Record<string, string>) =>
    ({ headers: new Headers(headers), status: 200, body: null }) as Response;

  /** Serves `stream` via an APIPromise whose withResponse() reports `response`. */
  function serveWithResponse(
    response: Response,
    request_id: string | null,
    stream = streamOf(),
  ) {
    (OpenAIContentConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue(
      [],
    );
    createMock().mockReturnValue(
      Object.assign(Promise.resolve(stream), {
        withResponse: () =>
          Promise.resolve({ data: stream, response, request_id }),
      }),
    );
  }

  /** An SSE response carrying `headers`. */
  const sseResponse = (headers: Record<string, string> = {}) =>
    httpResponse({ 'content-type': 'text/event-stream', ...headers });

  /** Makes every chunk conversion return `response`. */
  const convertEveryChunkTo = (response: GenerateContentResponse) =>
    (OpenAIContentConverter.convertOpenAIChunkToLlm as Mock).mockReturnValue(
      response,
    );

  const requestIdOf = (error: unknown) =>
    (error as { request_id?: string }).request_id;

  it('attaches x-dashscope-request-id from response headers when a stream fails mid-flight', async () => {
    const dashscopeId = 'ds-stream-req-1234';
    const midStreamError = new Error(
      'Malformed Qwen4 tool call: text outside a parameter',
    );
    serveWithResponse(
      sseResponse({ 'x-dashscope-request-id': dashscopeId }),
      null,
      streamOf(chunkOf({ content: 'partial' }), midStreamError),
    );
    convertEveryChunkTo(new GenerateContentResponse());

    const { error } = await settle(
      await pipeline.executeStream(userRequest(), 'test-id'),
    );

    expect(error).toBe(midStreamError);
    expect(requestIdOf(error)).toBe(dashscopeId);
  });

  it('falls back to the first SSE chunk id when response headers carry no request id', async () => {
    const midStreamError = new Error('upstream stream terminated');
    const chunkWithId = {
      ...chunkOf({ content: 'partial' }),
      id: 'chatcmpl-fallback-999',
    };
    serveWithResponse(
      sseResponse(),
      null,
      streamOf(chunkWithId, midStreamError),
    );
    convertEveryChunkTo(new GenerateContentResponse());

    const { error } = await settle(
      await pipeline.executeStream(userRequest(), 'test-id'),
    );

    expect(error).toBe(midStreamError);
    expect(requestIdOf(error)).toBe('chatcmpl-fallback-999');
  });

  it('does not overwrite a request_id already carried by the thrown error', async () => {
    const midStreamError = Object.assign(new Error('stream error'), {
      request_id: 'err-specific-id',
    });
    serveWithResponse(
      sseResponse({ 'x-request-id': 'hdr-outer-id' }),
      'hdr-outer-id',
      streamOf(midStreamError),
    );

    const { error } = await settle(
      await pipeline.executeStream(userRequest(), 'test-id'),
    );

    expect(error).toBe(midStreamError);
    expect(requestIdOf(error)).toBe('err-specific-id');
  });

  it('attaches stream request_id to StreamContentError on error_finish chunks', async () => {
    serveWithResponse(
      sseResponse({ 'x-dashscope-request-id': 'ds-error-finish-id' }),
      null,
      streamOf(chunkOf({ content: 'Throttling: TPM' }, 'error_finish')),
    );

    const { error } = await settle(
      await pipeline.executeStream(userRequest(), 'test-id'),
    );

    expect(error).toBeInstanceOf(StreamContentError);
    expect(requestIdOf(error)).toBe('ds-error-finish-id');
  });
});
