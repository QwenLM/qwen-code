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
import type { ContentGenerator } from './contentGenerator.js';
import { AuthType } from './contentGenerator.js';
import type { Config } from '../config/config.js';
import { content } from '../test-utils/model-fixtures.js';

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

    // 17 placeholder chars beside 28 568 × 4: ceil(114 289 / 4) = 28 573.
    expect(sentBudget()).toBe(32_768 - 28_573);
    expect(sentParts().some((part) => part.inlineData)).toBe(false);
    expect(sentParts().at(-1)).toEqual({ text: '[image: image/png]' });
  });

  it('sends the placeholder on the JSON path a summary takes', async () => {
    // `/summary` reaches the budget through `generateJson`, which hands the
    // generator its own contents: the replacement has to travel on that
    // path too, not only on the text one.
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

  it('sends the placeholder even when the freed room leaves the limit to the wire', async () => {
    // With an operator ceiling of 2 000 the image-free request needs no
    // explicit budget: 4 195 of room is above the ceiling, so the wire
    // applies the operator's value itself. The request still has to be the
    // image-free one — beside the image that same 2 000 overflows.
    useImageModel();
    vi.stubEnv('QWEN_CODE_MAX_OUTPUT_TOKENS', '2000');

    await askWithImage(28_568, fourK);

    expect(sentBudget()).toBeUndefined();
    expect(sentParts().some((part) => part.inlineData)).toBe(false);
    expect(sentParts().at(-1)).toEqual({ text: '[image: image/png]' });
  });

  it('does the same for a thinking request the image leaves no legal split', async () => {
    // 32 768 − 26 718 − 4 050 = 2 000 of room: an answer fits, but half of
    // it is 1 000, under the 1 024 a reasoning budget needs, so the split
    // path emitted nothing either.
    useImageModel();

    await askWithImage(26_718, fourK, {
      config: { thinkingConfig: { includeThoughts: true } },
    });

    // Without the image: ceil((26 718 × 4 + 17) / 4) = 26 723 tokens, so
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
});
