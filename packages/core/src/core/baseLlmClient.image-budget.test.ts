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

import type { GenerateContentResponse } from '@google/genai';

import { BaseLlmClient } from './baseLlmClient.js';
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

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      model: 'test-model',
      authType: AuthType.USE_GEMINI,
    });
    client = new BaseLlmClient(mockContentGenerator, mockConfig);
    abortController = new AbortController();
  });

  afterEach(() => {
    abortController.abort();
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

    // Hand-built minimal PNG: signature + IHDR carrying 1920×1080. The
    // dimension parser reads IHDR only, so no further chunks are needed.
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1_920, 0);
    ihdr.writeUInt32BE(1_080, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // color type
    const length = Buffer.alloc(4);
    length.writeUInt32BE(13, 0);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      length,
      Buffer.from('IHDR'),
      ihdr,
      Buffer.alloc(4), // CRC — the parser does not validate it
    ]);

    await client.generateText({
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: 'image/png',
                data: png.toString('base64'),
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
});
