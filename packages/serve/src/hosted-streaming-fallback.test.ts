/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { BaseLlmClient } from '@qwen-code/qwen-code-core/core/baseLlmClient.js';
import type { ContentGenerator } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  generateContentWithStreamFallback,
  withHostedStreamingFallback,
} from './hosted-streaming-fallback.js';

function streamError(status: number, message: string): Error {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

async function* mockStream(
  chunks: Array<Partial<GenerateContentResponse>>,
): AsyncGenerator<GenerateContentResponse> {
  for (const chunk of chunks) {
    yield chunk as GenerateContentResponse;
  }
}

describe('hosted-streaming-fallback', () => {
  it('returns the non-streaming response directly when generateContent succeeds', async () => {
    const expected = {
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }],
    } as GenerateContentResponse;
    const generator: ContentGenerator = {
      generateContent: vi.fn().mockResolvedValue(expected),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
    };

    const result = await generateContentWithStreamFallback(
      generator,
      { model: 'm', contents: [] },
      'p1',
    );

    expect(result).toBe(expected);
    expect(generator.generateContentStream).not.toHaveBeenCalled();
  });

  it('falls back to aggregating generateContentStream on HTTP 400', async () => {
    const generator: ContentGenerator = {
      generateContent: vi
        .fn()
        .mockRejectedValue(streamError(400, 'invalid_request')),
      generateContentStream: vi.fn().mockResolvedValue(
        mockStream([
          {
            candidates: [
              { content: { role: 'model', parts: [{ text: '{"ok":' }] } },
            ],
          },
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { text: 'true}' },
                    {
                      functionCall: {
                        name: 'respond_in_schema',
                        args: { shouldBlock: false },
                      },
                    },
                  ],
                },
                finishReason: 'STOP' as never,
              },
            ],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 5,
              totalTokenCount: 15,
            },
          },
        ]),
      ),
      embedContent: vi.fn(),
    };

    const result = await generateContentWithStreamFallback(
      generator,
      { model: 'm', contents: [] },
      'p1',
    );

    expect(generator.generateContentStream).toHaveBeenCalledTimes(1);
    expect(result.candidates?.[0]?.content?.parts).toEqual([
      { text: '{"ok":true}' },
      {
        functionCall: {
          name: 'respond_in_schema',
          args: { shouldBlock: false },
        },
      },
    ]);
    expect(result.candidates?.[0]?.finishReason).toBe('STOP');
    expect(result.usageMetadata?.totalTokenCount).toBe(15);
    expect(result.functionCalls).toEqual([
      { name: 'respond_in_schema', args: { shouldBlock: false } },
    ]);
  });

  it('rethrows non-400 errors without falling back to streaming', async () => {
    const generator: ContentGenerator = {
      generateContent: vi
        .fn()
        .mockRejectedValue(streamError(503, 'service_unavailable')),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
    };

    await expect(
      generateContentWithStreamFallback(
        generator,
        { model: 'm', contents: [] },
        'p1',
      ),
    ).rejects.toThrow('service_unavailable');
    expect(generator.generateContentStream).not.toHaveBeenCalled();
  });

  it('wraps getBaseLlmClient().resolveForModel via withHostedStreamingFallback', async () => {
    const generator: ContentGenerator = {
      generateContent: vi
        .fn()
        .mockRejectedValue(streamError(400, 'stream_required')),
      generateContentStream: vi.fn().mockResolvedValue(
        mockStream([
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'streamed' }],
                },
              },
            ],
          },
        ]),
      ),
      embedContent: vi.fn(),
    };
    const baseClient = {
      async resolveForModel(model: string) {
        return { model, contentGenerator: generator };
      },
    };
    const config = {
      getContentGenerator: () => generator,
      getBaseLlmClient: () => baseClient,
    } as unknown as Config;

    const wrapped = withHostedStreamingFallback(config);
    const resolved = await wrapped.getBaseLlmClient().resolveForModel('m');
    const result = await resolved.contentGenerator.generateContent(
      { model: 'm', contents: [] },
      'p1',
    );

    expect(result.candidates?.[0]?.content?.parts).toEqual([
      { text: 'streamed' },
    ]);
  });

  it('intercepts internal BaseLlmClient.generateJson calls through the wrapped config proxy', async () => {
    const generator: ContentGenerator = {
      generateContent: vi
        .fn()
        .mockRejectedValue(streamError(400, 'invalid_request')),
      generateContentStream: vi.fn().mockResolvedValue(
        mockStream([
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'respond_in_schema',
                        args: { shouldBlock: false },
                      },
                    },
                  ],
                },
                finishReason: 'STOP' as never,
              },
            ],
          },
        ]),
      ),
      embedContent: vi.fn(),
    };
    const config = {
      getModel: () => 'm',
      getContentGenerator: () => generator,
      getContentGeneratorConfig: () => ({ model: 'm' }),
      getChatCompression: () => undefined,
      getBaseLlmClient: () => baseClient,
    } as unknown as Config;
    const baseClient = new BaseLlmClient(generator, config);

    const wrapped = withHostedStreamingFallback(config);
    const result = await wrapped.getBaseLlmClient().generateJson({
      contents: [{ role: 'user', parts: [{ text: 'check' }] }],
      schema: {
        type: 'object',
        required: ['shouldBlock'],
        properties: { shouldBlock: { type: 'boolean' } },
      },
      model: 'm',
      abortSignal: new AbortController().signal,
      maxAttempts: 1,
    });

    expect(generator.generateContent).toHaveBeenCalledTimes(1);
    expect(generator.generateContentStream).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ shouldBlock: false });
  });

  it('preserves thoughtSignature and skips fallback on context-length 400 errors', async () => {
    const signedStreamGenerator: ContentGenerator = {
      generateContent: vi
        .fn()
        .mockRejectedValue(streamError(400, 'invalid_request')),
      generateContentStream: vi.fn().mockResolvedValue(
        mockStream([
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'step 1', thought: true }],
                },
              },
            ],
          },
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: '',
                      thought: true,
                      thoughtSignature: 'sig-abc',
                    } as never,
                  ],
                },
              },
            ],
          },
        ]),
      ),
      embedContent: vi.fn(),
    };
    const signedResult = await generateContentWithStreamFallback(
      signedStreamGenerator,
      { model: 'm', contents: [] },
      'p1',
    );
    expect(signedResult.candidates?.[0]?.content?.parts).toEqual([
      { text: 'step 1', thought: true },
      { text: '', thought: true, thoughtSignature: 'sig-abc' },
    ]);

    const contextLenGenerator: ContentGenerator = {
      generateContent: vi
        .fn()
        .mockRejectedValue(
          streamError(
            400,
            'This model maximum context length is 128000 tokens',
          ),
        ),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
    };
    await expect(
      generateContentWithStreamFallback(
        contextLenGenerator,
        { model: 'm', contents: [] },
        'p2',
      ),
    ).rejects.toThrow('maximum context length');
    expect(contextLenGenerator.generateContentStream).not.toHaveBeenCalled();
  });

  it('honors abortSignal mid-stream and guards undefined generator/client on proxy', async () => {
    const controller = new AbortController();
    const stream = (async function* () {
      yield {
        candidates: [{ content: { role: 'model', parts: [{ text: 'a' }] } }],
      } as GenerateContentResponse;
      controller.abort();
      yield {
        candidates: [{ content: { role: 'model', parts: [{ text: 'b' }] } }],
      } as GenerateContentResponse;
    })();
    const generator: ContentGenerator = {
      generateContent: vi
        .fn()
        .mockRejectedValue(streamError(400, 'invalid_request')),
      generateContentStream: vi.fn().mockResolvedValue(stream),
      embedContent: vi.fn(),
    };
    await expect(
      generateContentWithStreamFallback(
        generator,
        {
          model: 'm',
          contents: [],
          config: { abortSignal: controller.signal },
        },
        'p3',
      ),
    ).rejects.toThrow();

    const emptyConfig = {
      getContentGenerator: () => undefined,
      getBaseLlmClient: () => undefined,
    } as unknown as Config;
    const wrapped = withHostedStreamingFallback(emptyConfig);
    expect(wrapped.getContentGenerator()).toBeUndefined();
    expect(wrapped.getBaseLlmClient()).toBeUndefined();

    const preLoopController = new AbortController();
    const returnSpy = vi
      .fn()
      .mockResolvedValue({ value: undefined, done: true });
    const fakeStream = {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: vi.fn(),
      return: returnSpy,
      throw: vi.fn(),
    } as unknown as AsyncGenerator<GenerateContentResponse>;
    const preAbortGenerator: ContentGenerator = {
      generateContent: vi
        .fn()
        .mockRejectedValue(streamError(400, 'invalid_request')),
      generateContentStream: vi.fn().mockImplementation(async () => {
        preLoopController.abort();
        return fakeStream;
      }),
      embedContent: vi.fn(),
    };
    await expect(
      generateContentWithStreamFallback(
        preAbortGenerator,
        {
          model: 'm',
          contents: [],
          config: { abortSignal: preLoopController.signal },
        },
        'p4',
      ),
    ).rejects.toThrow();
    expect(returnSpy).toHaveBeenCalledTimes(1);
  });
});
