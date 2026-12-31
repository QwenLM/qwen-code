/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type OpenAI from 'openai';
import { drain } from '../../test-utils/model-fixtures.js';
import { FinishReason } from '@google/genai';
import type { ErrorHandler, PipelineConfig } from './types.js';
import { ContentGenerationPipeline } from './pipeline.js';
import { toolCallArgumentsWereIncomplete } from '../incomplete-tool-call-args.js';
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

/**
 * The park/settle handshake has two ends that each own half of one contract:
 * the converter decides a rewrite is suspected and parks the provider's own
 * reason, and the pipeline settles it once the delayed usage totals land.
 * `converter.test.ts` drives the real converter against a hand-written
 * expectation of what the pipeline will do; `pipeline.test.ts` drives the real
 * pipeline against a stubbed converter that hand-writes the park. Each side can
 * therefore stay green while the seam between them breaks — which is how the
 * R1-1 guard shipped inert. These cases run both ends for real.
 *
 * The stream shape is the reference protocol's, not the convenient one: under
 * `stream_options.include_usage` the chunk carrying `finish_reason` reports no
 * usage, and the totals arrive on a later `choices: []` chunk.
 */
describe('ContentGenerationPipeline + real converter: truncation override settlement', () => {
  let pipeline: ContentGenerationPipeline;
  let mockClient: OpenAI;
  let errorHandler: ErrorHandler;
  let provider: OpenAICompatibleProvider;
  let contentGeneratorConfig: ContentGeneratorConfig;
  let createMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();

    createMock = vi.fn();
    mockClient = {
      chat: { completions: { create: createMock } },
    } as unknown as OpenAI;

    provider = {
      buildClient: vi.fn().mockReturnValue(mockClient),
      buildRequest: vi.fn().mockImplementation((req) => req),
      buildHeaders: vi.fn().mockReturnValue({}),
      getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
    } as unknown as OpenAICompatibleProvider;

    errorHandler = {
      handle: vi.fn().mockImplementation((error: unknown) => {
        throw error;
      }),
      shouldSuppressErrorLogging: vi.fn().mockReturnValue(false),
    } as unknown as ErrorHandler;

    contentGeneratorConfig = {
      model: 'test-model',
      authType: 'openai' as AuthType,
      baseUrl: 'https://api.openai.com/v1',
    } as ContentGeneratorConfig;

    const config: PipelineConfig = {
      cliConfig: {} as Config,
      provider,
      contentGeneratorConfig,
      errorHandler,
    };
    pipeline = new ContentGenerationPipeline(config);
  });

  /** Fused `write_file` arguments missing the final closing brace, then a
   * finish chunk with no usage, then the trailing totals. */
  function arrangeRealStream(completionTokens: number) {
    createMock.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'chunk-args',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments:
                        '{"file_path":"/tmp/a.txt","content":"first half',
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        } as unknown as OpenAI.Chat.ChatCompletionChunk;
        yield {
          id: 'chunk-finish',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        } as unknown as OpenAI.Chat.ChatCompletionChunk;
        yield {
          id: 'chunk-usage',
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: completionTokens,
            total_tokens: 100 + completionTokens,
          },
        } as unknown as OpenAI.Chat.ChatCompletionChunk;
      },
    });
  }

  async function yieldedFinishResponse() {
    const generator = await pipeline.executeStream(
      {
        model: 'test-model',
        contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
        config: { maxOutputTokens: 8192 },
      },
      'prompt-id',
    );
    const responses = [];
    for await (const response of generator) {
      responses.push(response);
    }
    const finish = responses.find(
      (response) => response.candidates?.[0]?.finishReason !== undefined,
    );
    if (!finish) throw new Error('no finish response was yielded');
    return finish;
  }

  it('sets both template flags only for a length continuation and preserves indentation', async () => {
    contentGeneratorConfig.baseUrl = 'http://localhost:8000/v1';
    const text = 'function f() {  \n    ';
    for (const continueFinalMessage of [true, false]) {
      arrangeRealStream(185);
      const stream = await pipeline.executeStream(
        {
          model: 'test-model',
          contents: [
            { role: 'user', parts: [{ text: 'Write code' }] },
            { role: 'model', parts: [{ text }] },
          ],
          continueFinalMessage,
        },
        'prompt-id',
      );
      await drain(stream);
      const body = createMock.mock.lastCall![0];
      expect(body.messages).toHaveLength(2);
      expect(body.messages.at(-1)).toMatchObject({
        role: 'assistant',
        content: text,
      });
      if (continueFinalMessage) {
        expect(body).toMatchObject({
          continue_final_message: true,
          add_generation_prompt: false,
        });
      } else {
        expect(body).not.toHaveProperty('continue_final_message');
        expect(body).not.toHaveProperty('add_generation_prompt');
      }
    }
  });

  function continueReply(withImage = false) {
    contentGeneratorConfig.baseUrl = 'http://localhost:8000/v1';
    contentGeneratorConfig.modalities = { image: true };
    const image = { inlineData: { mimeType: 'image/png', data: 'YWJj' } };
    return pipeline.executeStream(
      {
        model: 'test-model',
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Describe' }, ...(withImage ? [image] : [])],
          },
          { role: 'model', parts: [{ text: 'Here is' }] },
        ],
        continueFinalMessage: true,
      },
      'prompt-id',
    );
  }

  it.each(['thinking', 'image'])(
    'keeps prefill during %s recovery',
    async (reason) => {
      const thinking = reason === 'thinking';
      if (thinking) {
        contentGeneratorConfig.reasoning = false;
        vi.mocked(provider.buildRequest).mockImplementation((req) => ({
          ...req,
          enable_thinking: true,
        }));
      }
      const message = thinking
        ? 'enable_thinking must be true for this model'
        : 'image too large';
      createMock.mockRejectedValueOnce(
        Object.assign(new Error(message), { status: 400 }),
      );
      arrangeRealStream(185);
      await drain(await continueReply(!thinking));
      expect(createMock).toHaveBeenCalledTimes(2);
      expect(errorHandler.handle).not.toHaveBeenCalled();
      const [first, second] = createMock.mock.calls.map(([body]) => body);
      for (const body of [first, second]) {
        expect(body).toMatchObject({
          continue_final_message: true,
          add_generation_prompt: false,
        });
      }
      if (thinking) {
        expect(first.enable_thinking).toBe(false);
        expect(second.enable_thinking).toBe(true);
      } else {
        expect(JSON.stringify(first.messages)).toContain('image_url');
        expect(JSON.stringify(second.messages)).not.toContain('image_url');
      }
    },
  );

  it.each([
    { status: 400, withImage: false, flag: 'continue_final_message' },
    { status: 422, withImage: false, flag: 'add_generation_prompt' },
    { status: 400, withImage: true, flag: 'add_generation_prompt' },
  ])(
    'propagates a $flag rejection ($status, image=$withImage) without unrelated retries',
    async ({ status, withImage, flag }) => {
      const error = Object.assign(new Error(`unsupported ${flag}`), { status });
      createMock.mockRejectedValue(error);
      await expect(continueReply(withImage)).rejects.toBe(error);
      expect(createMock).toHaveBeenCalledTimes(1);
      expect(errorHandler.handle).toHaveBeenCalledTimes(1);
    },
  );

  it('withdraws the max_tokens diagnosis but keeps the incomplete-write guard armed', async () => {
    // 185 of 8192 is not a token-limit cut, so #12970's misdiagnosis must go.
    arrangeRealStream(185);

    const response = await yieldedFinishResponse();

    expect(response.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    expect(response.usageMetadata?.candidatesTokenCount).toBe(185);

    const fnCall = response.candidates?.[0]?.content?.parts?.find(
      (part) => part.functionCall,
    )?.functionCall;
    expect(fnCall?.name).toBe('write_file');
    // The arguments really did arrive unterminated and were repaired, so the
    // scheduler must still refuse to let this write execute — with wording that
    // names the real cause instead of max_tokens.
    expect(toolCallArgumentsWereIncomplete(fnCall!)).toBe(true);
  });

  it('keeps the override when the delayed totals corroborate a real cut', async () => {
    // #4964 must not regress: the same stream shape with the budget consumed.
    arrangeRealStream(8192);

    const response = await yieldedFinishResponse();

    expect(response.candidates?.[0]?.finishReason).toBe(
      FinishReason.MAX_TOKENS,
    );
    const fnCall = response.candidates?.[0]?.content?.parts?.find(
      (part) => part.functionCall,
    )?.functionCall;
    expect(fnCall?.name).toBe('write_file');
    // MAX_TOKENS already sets wasOutputTruncated downstream, so the guard is
    // armed without the marker; the marker is the disproof path's key.
    expect(toolCallArgumentsWereIncomplete(fnCall!)).toBe(false);
  });
});
