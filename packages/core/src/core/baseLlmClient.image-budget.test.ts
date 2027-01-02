/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mocked,
} from 'vitest';

import type { GenerateContentResponse, Part } from '@google/genai';

import { BaseLlmClient, type GenerateTextOptions } from './baseLlmClient.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from './contentGenerator.js';
import { AuthType } from './contentGenerator.js';
import { LlmContentGenerator } from './llm-content-generator/llm-content-generator.js';
import { ResponsesPipeline } from './openaiResponsesContentGenerator/responses-pipeline.js';
import type { Config } from '../config/config.js';
import { content, drain } from '../test-utils/model-fixtures.js';
import { preloadRuntimeFetchModule } from '../utils/runtimeFetchOptions.js';

vi.mock('../utils/errorReporting.js');
vi.mock('../utils/errors.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/errors.js')>();
  return {
    ...actual,
    getErrorMessage: vi.fn((e) => (e instanceof Error ? e.message : String(e))),
  };
});

vi.mock('../utils/generateContentResponseUtilities.js', () => ({
  getFunctionCalls: vi.fn(),
}));

vi.mock('../utils/retry.js', () => ({
  retryWithBackoff: vi.fn(async (fn) => await fn()),
  isUnattendedMode: vi.fn(() => false),
}));

// The Responses pipeline calls the `fetch` this module returns rather than
// the global one, so the wire-level case intercepts it there.
const { buildRuntimeFetchOptionsMock } = vi.hoisted(() => ({
  buildRuntimeFetchOptionsMock: vi.fn(),
}));
vi.mock('../utils/runtimeFetchOptions.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/runtimeFetchOptions.js')>();
  return {
    ...actual,
    buildRuntimeFetchOptions: buildRuntimeFetchOptionsMock,
  };
});

// Only the SDK client is replaced for the Gemini case; the enums the code
// under test reads from the module stay real.
const { googleGenAiMock } = vi.hoisted(() => ({
  googleGenAiMock: {
    models: {
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
    },
  },
}));
vi.mock('@google/genai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@google/genai')>()),
  GoogleGenAI: vi.fn().mockImplementation(() => googleGenAiMock),
}));
vi.mock('../telemetry/gen-ai-request.js', () => ({
  reportLlmRequest: vi.fn(),
  reportLlmResponse: vi.fn(),
  reportLlmChunk: vi.fn(),
}));

const mockGenerateContent = vi.fn();

const mockContentGenerator = {
  generateContent: mockGenerateContent,
  generateContentStream: vi.fn(),
  embedContent: vi.fn(),
} as unknown as Mocked<ContentGenerator>;

const mockConfig = {
  getSessionId: vi.fn().mockReturnValue('test-session-id'),
  getContentGeneratorConfig: vi.fn(),
  getEmbeddingModel: vi.fn().mockReturnValue('test-embedding-model'),
  getModel: vi.fn().mockReturnValue('test-model'),
  getModelsConfig: vi.fn().mockReturnValue(undefined),
  getChatCompression: vi.fn().mockReturnValue(undefined),
} as unknown as Mocked<Config>;

// A single-candidate model response carrying `text`.
const createMockTextResponse = (text: string): GenerateContentResponse =>
  ({
    candidates: [{ content: content('model', { text }), index: 0 }],
  }) as GenerateContentResponse;

// Hand-built minimal PNG: signature + IHDR carrying the size. The dimension
// parser reads IHDR only, so no further chunks are needed.
const png = (width: number, height: number) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type
  const length = Buffer.alloc(4);
  length.writeUInt32BE(13, 0);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    length,
    Buffer.from('IHDR'),
    ihdr,
    Buffer.alloc(4), // CRC — the parser does not validate it
  ]);
};

// The output-token budget's pricing of a kept image. It belongs with the
// window-aware budget cases in `baseLlmClient.test.ts`, which is at its
// size limit, so it lives here.
describe('BaseLlmClient output budget for a kept image (#17321 F2)', () => {
  let client: BaseLlmClient;
  let abortController: AbortController;

  // `maxOutputTokens` on the config actually handed to the generator.
  const sentBudget = () =>
    (
      mockGenerateContent.mock.calls.at(-1)?.[0] as
        | { config?: { maxOutputTokens?: number } }
        | undefined
    )?.config?.maxOutputTokens;

  const sentThinking = () =>
    (
      mockGenerateContent.mock.calls.at(-1)?.[0] as
        | { config?: { thinkingConfig?: unknown } }
        | undefined
    )?.config?.thinkingConfig;

  // Every part of the contents actually handed to the generator.
  const sentParts = (): Part[] =>
    (
      (
        mockGenerateContent.mock.calls.at(-1)?.[0] as
          | { contents?: Array<{ parts?: Part[] }> }
          | undefined
      )?.contents ?? []
    ).flatMap((entry) => entry.parts ?? []);

  // `deepseek-r1` on a 32 768 window that declares image input, so
  // `slimCompactionInput` keeps the `inlineData` part for the budget.
  const useImageModel = () => {
    mockConfig.getModel.mockReturnValue('deepseek-r1');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      model: 'deepseek-r1',
      authType: AuthType.USE_GEMINI,
      contextWindowSize: 32_768,
      modalities: { image: true },
    });
  };

  // A prompt of `tokens` text tokens beside one kept image.
  const askWithImage = (
    tokens: number,
    image: Buffer,
    extra: Partial<GenerateTextOptions> = {},
  ) => {
    mockGenerateContent.mockResolvedValue(createMockTextResponse('ok'));
    return client.generateText({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'x'.repeat(tokens * 4) },
            {
              inlineData: {
                mimeType: 'image/png',
                data: image.toString('base64'),
              },
            },
          ],
        },
      ],
      model: 'deepseek-r1',
      abortSignal: abortController.signal,
      promptId: 'p',
      ...extra,
    });
  };

  // Both keys are read by the code under test, so an ambient value in a dev
  // shell or a CI job would decide these cases instead of the fixtures.
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('QWEN_CODE_MAX_OUTPUT_TOKENS', undefined);
    vi.stubEnv('QWEN_IMAGE_TOKEN_ESTIMATE', undefined);
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      model: 'test-model',
      authType: AuthType.USE_GEMINI,
    });
    client = new BaseLlmClient(mockContentGenerator, mockConfig);
    abortController = new AbortController();
  });

  afterEach(() => {
    abortController.abort();
    vi.unstubAllEnvs();
  });

  it('never prices a kept image below the flat estimate on the default path (#17321 F2)', async () => {
    // Resolution-derived pricing can fall below what the provider
    // actually transports (a 1920×1080 PNG bills ceil(2 073 600 / 2 048)
    // = 1 013 < 1 600); under-subtracting over-states the room and grants
    // a max_tokens the window cannot hold — the non-retryable 400 this
    // budget exists to prevent. The transport guard floors each kept
    // image at the resolved flat estimate.
    mockConfig.getModel.mockReturnValue('deepseek-r1');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      model: 'deepseek-r1',
      authType: AuthType.USE_GEMINI,
      contextWindowSize: 32_768,
      // `slimCompactionInput` keeps an `inlineData` part only for a target
      // that declares the modality.
      modalities: { image: true },
    });
    mockGenerateContent.mockResolvedValue(createMockTextResponse('ok'));

    await client.generateText({
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: 'image/png',
                data: png(1_920, 1_080).toString('base64'),
              },
            },
          ],
        },
      ],
      model: 'deepseek-r1',
      abortSignal: abortController.signal,
      promptId: 'p',
    });

    // The floor, not the resolution charge: 32 768 − 1 600, matching the
    // flat-estimate arm. Without the floor this emits 32 768 − 1 013.
    expect(sentBudget()).toBe(32_768 - 1_600);
  });

  // 3840×2160 bills ceil(8 294 400 / 2 048) = 4 050 tokens there, above
  // any flat estimate, so the resolution charge is what the budget
  // subtracts.
  const fourK = png(3_840, 2_160);

  it('replaces a kept image with its placeholder when its charge leaves no room for an answer', async () => {
    // 32 768 − 28 568 − 4 050 = 150, below the 256 an answer needs, so the
    // budget emitted nothing — and with no limit of its own the wire put its
    // default ceiling beside a prompt that nearly fills the window, the
    // non-retryable 400 on a backend that validates input plus requested
    // output. The flat estimate left 2 600 here and the request was capped,
    // so the higher charge must not turn a summary that fit into one that
    // is rejected: the image goes out as the placeholder a model without
    // image input would see, and the budget is measured on that.
    useImageModel();

    await askWithImage(28_568, fourK);

    // 18 placeholder chars beside 28 568 × 4: ceil(114 290 / 4) = 28 573.
    expect(sentBudget()).toBe(32_768 - 28_573);
    expect(sentParts().some((part) => part.inlineData)).toBe(false);
    expect(sentParts().at(-1)).toEqual({ text: '[image: image/png]' });
  });

  it('sends the placeholder on the JSON path', async () => {
    // `/summary` reaches the budget through `generateText`, which the cases
    // above cover; `generateJson` hands the generator a config and contents of
    // its own, so the replacement has to travel on that path too.
    useImageModel();
    mockGenerateContent.mockResolvedValue(createMockTextResponse('ok'));

    await client.generateJson({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'x'.repeat(28_568 * 4) },
            {
              inlineData: {
                mimeType: 'image/png',
                data: fourK.toString('base64'),
              },
            },
          ],
        },
      ],
      schema: { type: 'object' },
      model: 'deepseek-r1',
      abortSignal: abortController.signal,
      promptId: 'p',
    });

    // Measured on the placeholder, net of the schema tool it carries.
    expect(sentBudget()).toBeLessThan(32_768 - 28_573);
    expect(sentBudget()).toBeGreaterThanOrEqual(256);
    expect(sentParts().some((part) => part.inlineData)).toBe(false);
    expect(sentParts().at(-1)).toEqual({ text: '[image: image/png]' });
  });

  it('keeps the image when the configured ceiling already fits the room', async () => {
    // 32 768 − 28 568 − 4 050 = 150 of room, under the 256 an answer needs,
    // but the operator's ceiling of 128 fits it. The request goes as it
    // stands, image included, with the ceiling stated so that no wire needs a
    // fallback for it.
    useImageModel();
    vi.stubEnv('QWEN_CODE_MAX_OUTPUT_TOKENS', '128');

    await askWithImage(28_568, fourK);

    expect(sentBudget()).toBe(128);
    expect(sentParts().some((part) => part.inlineData)).toBe(true);
  });

  it('leaves a reasoning request as built when only a small ceiling makes it fit', async () => {
    // A ceiling of 128 cannot be paired with a reasoning budget, so the
    // request goes as it did before the recourse existed.
    useImageModel();
    vi.stubEnv('QWEN_CODE_MAX_OUTPUT_TOKENS', '128');

    await askWithImage(28_568, fourK, {
      config: { thinkingConfig: { includeThoughts: true } },
    });

    expect(sentBudget()).toBeUndefined();
    expect(sentParts().some((part) => part.inlineData)).toBe(true);
  });

  it('keeps the rebuilt request within what the model can output', async () => {
    // Gemini 2.0 Flash: a 16 000 sampling ceiling, a 32 768 window and an
    // 8 192 output limit. 20 668 tokens of text beside five 4K PNGs left the
    // base 4 100 of room. Without the images the rebuilt request has 12 077,
    // and the Gemini builder forwards a limit that high to the SDK unclamped.
    mockConfig.getModel.mockReturnValue('gemini-2.0-flash');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      model: 'gemini-2.0-flash',
      authType: AuthType.USE_GEMINI,
      contextWindowSize: 32_768,
      modalities: { image: true },
      samplingParams: { max_tokens: 16_000 },
    });
    mockGenerateContent.mockResolvedValue(createMockTextResponse('ok'));

    await client.generateText({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'x'.repeat(20_668 * 4) },
            ...Array.from({ length: 5 }, () => ({
              inlineData: {
                mimeType: 'image/png',
                data: fourK.toString('base64'),
              },
            })),
          ],
        },
      ],
      model: 'gemini-2.0-flash',
      abortSignal: abortController.signal,
      promptId: 'p',
    });
    const sent = mockGenerateContent.mock.calls.at(-1)?.[0];
    expect(
      sentParts().filter((part) => part.text === '[image: image/png]'),
    ).toHaveLength(5);
    expect(
      (sent as { config?: { maxOutputTokens?: number } }).config
        ?.maxOutputTokens,
    ).toBe(8_192);

    // What the Gemini builder hands the SDK for that request.
    googleGenAiMock.models.generateContent.mockResolvedValue({});
    await new LlmContentGenerator({ apiKey: 'test-api-key' }, {
      model: 'gemini-2.0-flash',
      apiKey: 'test-api-key',
      samplingParams: { max_tokens: 16_000 },
    } as ContentGeneratorConfig).generateContent(sent as never, 'p');
    expect(googleGenAiMock.models.generateContent).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ maxOutputTokens: 8_192 }),
      }),
    );
  });

  it('carries the ceiling onto the image-free request when the freed room is above it', async () => {
    // With an operator ceiling of 2 000 the image-free request has more room
    // than that: 4 195. A request this layer rebuilt must carry its own
    // limit, because the Responses wire reads no environment ceiling and the
    // operator's value would otherwise vanish for this request alone.
    useImageModel();
    vi.stubEnv('QWEN_CODE_MAX_OUTPUT_TOKENS', '2000');

    await askWithImage(28_568, fourK);

    expect(sentBudget()).toBe(2_000);
    expect(sentParts().some((part) => part.inlineData)).toBe(false);
    expect(sentParts().at(-1)).toEqual({ text: '[image: image/png]' });
  });

  it('carries the operator ceiling onto the Responses wire for the image-free request', async () => {
    // The Responses serializer reads the configured sampling ceiling and the
    // per-request limit, and has no environment fallback: 4 195 of room is
    // above this ceiling of 3 000, so the limit has to travel on the request.
    useImageModel();
    vi.stubEnv('QWEN_CODE_MAX_OUTPUT_TOKENS', '3000');

    await askWithImage(28_568, fourK);
    const sent = mockGenerateContent.mock.calls.at(-1)?.[0];

    // The request the budget built, serialized by the real Responses pipeline.
    const fetchMock = vi.fn();
    buildRuntimeFetchOptionsMock.mockReturnValue({ fetch: fetchMock });
    await preloadRuntimeFetchModule();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'event: response.completed\ndata: {"response":{"status":"completed"}}\n\n',
            ),
          );
          controller.close();
        },
      }),
      text: async () => '',
    });
    const pipeline = new ResponsesPipeline(
      {
        model: 'gpt-5',
        apiKey: 'test-key',
        baseUrl: 'https://api.openai.com',
      } as ContentGeneratorConfig,
      {
        getProxy: () => undefined,
        getSessionId: () => '',
        getCliVersion: () => '0',
        getOutboundAllowDynamicHeaderValues: () => false,
        getFreeform: () => false,
      } as unknown as Config,
    );
    await drain(pipeline.executeStream(sent as never, 'p'));

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.max_output_tokens).toBe(3_000);
  });

  it('keeps an image whose charge stayed at the flat estimate', async () => {
    // A 1×1 PNG bills the 1 600 floor, what the base charged for it as well.
    // 32 768 − 31 000 − 1 600 = 168 is short now as it was then, so nothing
    // here made the window too short and the image is not this layer's to
    // remove: the request goes out as built, and a wire that applies the
    // operator's 500 can still fit it.
    useImageModel();
    vi.stubEnv('QWEN_CODE_MAX_OUTPUT_TOKENS', '500');

    await askWithImage(31_000, png(1, 1));

    expect(sentBudget()).toBeUndefined();
    expect(sentParts().some((part) => part.inlineData)).toBe(true);
  });

  it('keeps a request that was too short under the flat estimate as well', async () => {
    // 31 000 tokens of text beside the 4K image: 168 tokens of room under
    // the flat estimate, −2 282 now. The request was too short before the
    // charge grew, so the image is not what made it so and goes out with it.
    useImageModel();

    await askWithImage(31_000, fourK);

    expect(sentBudget()).toBeUndefined();
    expect(sentParts().some((part) => part.inlineData)).toBe(true);
  });

  it('replaces only the image whose charge grew', async () => {
    // The same text with a 1×1 PNG beside the 4K one: the small image is
    // priced as the base priced it and stays; only the 4K charge, 2 450 over
    // the flat estimate, is what took the room below an answer (the base had
    // 1 000 left).
    useImageModel();
    mockGenerateContent.mockResolvedValue(createMockTextResponse('ok'));

    await client.generateText({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'x'.repeat(28_568 * 4) },
            {
              inlineData: {
                mimeType: 'image/png',
                data: png(1, 1).toString('base64'),
              },
            },
            {
              inlineData: {
                mimeType: 'image/png',
                data: fourK.toString('base64'),
              },
            },
          ],
        },
      ],
      model: 'deepseek-r1',
      abortSignal: abortController.signal,
      promptId: 'p',
    });

    // ceil((28 568 × 4 + 1 600 × 4 + 18) / 4) = 30 173 tokens.
    expect(sentBudget()).toBe(32_768 - 30_173);
    expect(sentParts().map((part) => part.inlineData !== undefined)).toEqual([
      false,
      true,
      false,
    ]);
    expect(sentParts().at(-1)).toEqual({ text: '[image: image/png]' });
  });

  it('replaces an image nested in a tool result the same way', async () => {
    // Tool results carry their media on `functionResponse.parts` — a
    // `read_file` screenshot, say. 28 568 tokens of text beside one 4K PNG
    // there leave 134 tokens of room, 2 584 under the flat estimate.
    useImageModel();
    mockGenerateContent.mockResolvedValue(createMockTextResponse('ok'));

    await client.generateText({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'x'.repeat(28_568 * 4) },
            {
              functionResponse: {
                id: 'fr1',
                name: 'read_file',
                response: { output: '' },
                parts: [
                  {
                    inlineData: {
                      mimeType: 'image/png',
                      data: fourK.toString('base64'),
                    },
                  },
                ],
              },
            } as unknown as Part,
          ],
        },
      ],
      model: 'deepseek-r1',
      abortSignal: abortController.signal,
      promptId: 'p',
    });

    // ceil((28 568 × 4 + 18 + 64) / 4) = 28 589 tokens; the 64 is the
    // wrapper's fixed cost.
    expect(sentBudget()).toBe(32_768 - 28_589);
    const nested = sentParts()[1]?.functionResponse as
      | { parts?: Part[] }
      | undefined;
    expect(nested?.parts).toEqual([{ text: '[image: image/png]' }]);
  });

  it('does the same for a thinking request the image leaves no legal split', async () => {
    // 32 768 − 26 718 − 4 050 = 2 000 of room: an answer fits, but half of
    // it is 1 000, under the 1 024 a reasoning budget needs, so the split
    // path emitted nothing either.
    useImageModel();

    await askWithImage(26_718, fourK, {
      config: { thinkingConfig: { includeThoughts: true } },
    });

    // Without the image: ceil((26 718 × 4 + 18) / 4) = 26 723 tokens, so
    // 6 045 of room and half of it for reasoning.
    expect(sentBudget()).toBe(6_045);
    expect(sentThinking()).toEqual({
      includeThoughts: true,
      thinkingBudget: 3_022,
    });
    expect(sentParts().some((part) => part.inlineData)).toBe(false);
  });

  it('leaves the request as built when the text alone leaves no room for an answer', async () => {
    // 32 768 − 32 700 = 68 with or without the image: dropping it frees
    // nothing an answer fits in, so nothing is emitted and the image still
    // travels — the loud rejection stays the backend's to make.
    useImageModel();

    await askWithImage(32_700, fourK);

    expect(sentBudget()).toBeUndefined();
    expect(sentParts().some((part) => part.inlineData)).toBe(true);
  });

  it('prices side-query history on the active route wire basis', async () => {
    mockConfig.getModel.mockReturnValue('gpt-4o');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      model: 'gpt-4o',
      authType: AuthType.USE_OPENAI,
      contextWindowSize: 32_768,
    });
    mockGenerateContent.mockResolvedValue(createMockTextResponse('ok'));

    await client.generateText({
      contents: [
        { role: 'user', parts: [{ text: 'u'.repeat(112_000) }] },
        {
          role: 'model',
          parts: [
            {
              text: 'old reasoning',
              thought: true,
              thoughtSignature: 'g'.repeat(400_000),
            },
            { text: 'reply' },
          ],
        },
      ],
      model: 'gpt-4o',
      abortSignal: abortController.signal,
      promptId: 'p',
    });

    expect(sentBudget()).toBeGreaterThan(0);
    expect(
      sentParts().some((part) => part.thoughtSignature === 'g'.repeat(400_000)),
    ).toBe(true);
  });

  it('prices signatures outside model slimming with the active route auth', async () => {
    mockConfig.getModel.mockReturnValue('gpt-4o');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      model: 'gpt-4o',
      authType: AuthType.USE_OPENAI,
      contextWindowSize: 32_768,
    });
    mockGenerateContent.mockResolvedValue(createMockTextResponse('ok'));

    await client.generateText({
      contents: [
        { role: 'user', parts: [{ text: 'u'.repeat(112_000) }] },
        {
          role: 'assistant',
          parts: [
            {
              text: 'legacy',
              thoughtSignature: 'g'.repeat(400_000),
            },
          ],
        },
      ],
      model: 'gpt-4o',
      abortSignal: abortController.signal,
      promptId: 'p',
    });

    expect(sentBudget()).toBeGreaterThan(0);
  });
});
