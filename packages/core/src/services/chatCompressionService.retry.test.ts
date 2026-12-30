/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ChatCompressionService,
  MANUAL_COMPACTION_MAX_ATTEMPTS,
} from './chatCompressionService.js';
import type { CompressOptions } from './chatCompressionService.js';
import type { Content } from '@google/genai';
import { CompressionStatus } from '../core/turn.js';
import type { Config } from '../config/config.js';
import type { BaseLlmClient } from '../core/baseLlmClient.js';
import type { LlmChat } from '../core/llm-chat.js';
import { AuthType } from '../core/contentGenerator.js';
import * as sideQueryModule from '../utils/sideQuery.js';
import { retryWithBackoff } from '../utils/retry.js';
import { modelText, userText } from '../test-utils/model-fixtures.js';
import { markApiHistoryPrompt } from '../utils/api-history-metadata.js';

vi.mock('../telemetry/loggers.js');

const turns = (...texts: string[]): Content[] =>
  texts.map((text, i) => {
    const entry = i % 2 ? modelText(text) : userText(text);
    if (entry.role === 'user') markApiHistoryPrompt(entry, `prompt-${i}`);
    return entry;
  });
const msgs = (n = 4) => turns(...['msg1', 'msg2', 'msg3', 'msg4'].slice(0, n));
const usage = (promptTokenCount: number, candidatesTokenCount: number) => ({
  promptTokenCount,
  candidatesTokenCount,
  totalTokenCount: promptTokenCount + candidatesTokenCount,
});
const resolvedFn = () => vi.fn().mockResolvedValue(undefined);
const REQUEST_ONLY_CATALOG = 'request-only managed-memory catalog';
const mainSystemInstruction = 'main system instruction';
const tools = [
  {
    functionDeclarations: [{ name: 'read_file', description: 'Read a file' }],
  },
];

function makeFixture(options?: {
  history?: Content[];
  promptTokens?: number;
  window?: number;
  authType?: AuthType;
  compactionModel?: string;
  compactionRetryErrorCodes?: readonly number[];
  baseLlmClient?: BaseLlmClient;
}) {
  const history = options?.history ?? msgs();
  const getHistory = vi.fn().mockReturnValue(history);
  const generateText = vi.fn().mockResolvedValue({
    text: '<state_snapshot>shared summary</state_snapshot>',
    usage: { ...usage(170_000, 500), cachedContentTokenCount: 160_000 },
    hadToolCall: false,
  });
  const baseLlmClient = { generateText } as unknown as BaseLlmClient;
  const chat = {
    getHistory,
    getHistoryShallow: getHistory,
    peekHistory: getHistory,
    getGenerationConfig: vi.fn().mockReturnValue({
      systemInstruction: mainSystemInstruction,
      tools,
      thinkingConfig: { includeThoughts: true },
    }),
    getLastPromptTokenCount: vi
      .fn()
      .mockReturnValue(options?.promptTokens ?? 180_000),
    isLastPromptTokenCountEstimated: vi.fn().mockReturnValue(false),
    getLastOutputTokenCount: vi.fn().mockReturnValue(0),
  } as unknown as LlmChat;
  const config = {
    getChatCompression: vi.fn(),
    getAutoMemoryContext: () => REQUEST_ONLY_CATALOG,
    getAutoCompactThreshold: vi.fn(),
    getBaseLlmClient: vi
      .fn()
      .mockReturnValue(options?.baseLlmClient ?? baseLlmClient),
    getContentGeneratorConfig: vi.fn().mockReturnValue({
      model: 'test-model',
      authType: options?.authType ?? AuthType.USE_ANTHROPIC,
      contextWindowSize: options?.window ?? 220_000,
      enableCacheControl: true,
    }),
    getResolvedModelConfig: vi.fn(
      (authType: AuthType, modelId: string, baseUrl?: string) =>
        modelId === options?.compactionModel &&
        options?.compactionRetryErrorCodes
          ? {
              authType,
              baseUrl,
              generationConfig: {
                retryErrorCodes: options.compactionRetryErrorCodes,
              },
            }
          : undefined,
    ),
    getHookSystem: vi.fn().mockReturnValue({
      firePreCompactEvent: resolvedFn(),
      firePostCompactEvent: resolvedFn(),
    }),
    getModel: () => 'test-model',
    getModelRouteIdentity: vi.fn((model?: string) =>
      model ? `${model}@route` : 'test-model@route',
    ),
    getCompactionModel: vi.fn().mockReturnValue(options?.compactionModel),
    getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getApprovalMode: () => 'default',
    getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn() }),
    getTargetDir: () => '/tmp/test-workspace',
  } as unknown as Config;
  const run = (o: Partial<CompressOptions> = {}) =>
    new ChatCompressionService().compress(chat, {
      promptId: 'p',
      force: true,
      config,
      consecutiveFailures: 0,
      originalTokenCount: options?.promptTokens ?? 180_000,
      ...o,
    });
  return { chat, config, generateText, run };
}

describe('ChatCompressionService retry policy and API error detail', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps auto and reactive compactions single-attempt and bounded', async () => {
    const sideQuerySpy = vi
      .spyOn(sideQueryModule, 'runSideQuery')
      .mockResolvedValue({
        text: 'Summary',
        usage: usage(1600, 50),
      } as never);

    const auto = makeFixture({ promptTokens: 28_000, window: 32_000 });
    await auto.run({ force: false, originalTokenCount: 28_000 });
    expect(sideQuerySpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        maxAttempts: 1,
        boundedRetries: true,
      }),
    );

    sideQuerySpy.mockClear();
    sideQuerySpy.mockResolvedValue({
      text: 'Summary',
      usage: usage(1100, 50),
    } as never);
    const reactive = makeFixture({ promptTokens: 100, window: 16_000 });
    await reactive.run({
      force: true,
      trigger: 'auto',
      originalTokenCount: 100,
    });
    expect(sideQuerySpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        maxAttempts: 1,
        boundedRetries: true,
      }),
    );
  });

  it('omits apiErrorDetail when a compression API error cannot be classified', async () => {
    vi.spyOn(sideQueryModule, 'runSideQuery').mockRejectedValue(
      new Error('context window exceeded'),
    );
    const { run } = makeFixture({ promptTokens: 100, window: 16_000 });

    const result = await run({ force: true, originalTokenCount: 100 });

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    );
    expect(result.info.apiErrorDetail).toBeUndefined();
  });

  it.each([
    {
      label: 'wrapped HTTP 429 rate-limit error',
      error: new Error(
        'Failed to generate text content (compress-1): 429 Too many requests secret-token-xyz',
        {
          cause: Object.assign(
            new Error('429 Too many requests secret-token-xyz'),
            { status: 429 },
          ),
        },
      ),
      expectedDetail: 'HTTP 429 (rate-limit)',
      leaked: 'secret-token-xyz',
    },
    {
      label: 'HTTP 502 server error',
      error: Object.assign(new Error('502 Bad Gateway'), { status: 502 }),
      expectedDetail: 'HTTP 502 (server-error)',
      leaked: 'Bad Gateway',
    },
    {
      label: 'HTTP 401 auth error',
      error: Object.assign(new Error('401 Invalid API key sk-secret'), {
        status: 401,
      }),
      expectedDetail: 'HTTP 401 (auth-error)',
      leaked: 'sk-secret',
    },
    {
      label: 'wrapped ETIMEDOUT transport error',
      error: new Error('Failed to generate text content: fetch failed', {
        cause: new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ETIMEDOUT'), {
            code: 'ETIMEDOUT',
          }),
        }),
      }),
      expectedDetail: 'ETIMEDOUT',
      leaked: 'fetch failed',
    },
    {
      label: 'HTTP 500 with ECONNRESET transport cause',
      error: Object.assign(new Error('500 upstream reset secret-500-body'), {
        status: 500,
        cause: Object.assign(new Error('socket closed'), {
          code: 'ECONNRESET',
        }),
      }),
      expectedDetail: 'HTTP 500 (ECONNRESET)',
      leaked: 'secret-500-body',
    },
    {
      label: 'statusless permanent provider code',
      error: Object.assign(new Error('invalid request secret-provider-body'), {
        type: 'invalid_request_error',
      }),
      expectedDetail: 'permanent-provider-code',
      leaked: 'secret-provider-body',
    },
    {
      label: 'redirect HTTP 302 status without a reason',
      error: Object.assign(new Error('302 Found secret-302-body'), {
        status: 302,
      }),
      expectedDetail: 'HTTP 302',
      leaked: 'secret-302-body',
    },
  ])(
    'attaches allowlisted apiErrorDetail for $label without leaking upstream prose',
    async ({ error, expectedDetail, leaked }) => {
      vi.spyOn(sideQueryModule, 'runSideQuery').mockRejectedValue(error);
      const { run } = makeFixture({ promptTokens: 100, window: 16_000 });

      const result = await run({ force: true, originalTokenCount: 100 });

      expect(result.newHistory).toBeNull();
      expect(result.info.compressionStatus).toBe(
        CompressionStatus.COMPRESSION_FAILED_API_ERROR,
      );
      expect(result.info.apiErrorDetail).toBe(expectedDetail);
      expect(JSON.stringify(result.info)).not.toContain(leaked);
    },
  );

  it('keeps the manual retry budget total across cache-sharing and cold fallback', async () => {
    const { generateText, run } = makeFixture();
    generateText.mockRejectedValue(
      new Error('Failed to generate text content: 429', {
        cause: Object.assign(new Error('429 Too many requests'), {
          status: 429,
        }),
      }),
    );
    const coldSpy = vi
      .spyOn(sideQueryModule, 'runSideQuery')
      .mockResolvedValue({
        text: '<state_snapshot>cold summary</state_snapshot>',
        usage: usage(170_000, 500),
      } as never);

    await run();

    const sharedArgs = generateText.mock.calls[0]![0] as {
      maxAttempts: number;
      boundedRetries: boolean;
      promptCacheSharing: boolean;
    };
    const coldArgs = coldSpy.mock.calls[0]![1] as {
      maxAttempts: number;
      boundedRetries: boolean;
    };
    expect(sharedArgs).toMatchObject({
      maxAttempts: MANUAL_COMPACTION_MAX_ATTEMPTS - 1,
      boundedRetries: true,
      promptCacheSharing: true,
    });
    expect(coldArgs).toMatchObject({ maxAttempts: 1, boundedRetries: true });
    expect(sharedArgs.maxAttempts + coldArgs.maxAttempts).toBeLessThanOrEqual(
      MANUAL_COMPACTION_MAX_ATTEMPTS,
    );
  });

  it('bounds automatic cache-sharing 429 to a single attempt without cold fallback', async () => {
    const { generateText, run } = makeFixture();
    generateText.mockRejectedValue(
      new Error('Failed to generate text content: 429', {
        cause: Object.assign(new Error('429 Too many requests'), {
          status: 429,
        }),
      }),
    );
    const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');

    const result = await run({ force: true, trigger: 'auto' });

    const sharedArgs = generateText.mock.calls[0]![0] as {
      maxAttempts: number;
      boundedRetries: boolean;
      promptCacheSharing: boolean;
    };
    expect(sharedArgs).toMatchObject({
      maxAttempts: 1,
      boundedRetries: true,
      promptCacheSharing: true,
    });
    expect(sharedArgs.maxAttempts).toBeLessThanOrEqual(1);
    expect(coldSpy).not.toHaveBeenCalled();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    );
    expect(result.info.apiErrorDetail).toBe('HTTP 429 (rate-limit)');
  });

  it('surfaces the Qwen OAuth free-tier quota detail through retryWithBackoff', async () => {
    const quotaError = Object.assign(
      new Error('Free allocated quota exceeded.'),
      { status: 429, code: 'insufficient_quota' },
    );
    const retrying = {
      generateText: vi.fn(() =>
        retryWithBackoff(
          async () => {
            throw quotaError;
          },
          { maxAttempts: 2, authType: AuthType.QWEN_OAUTH },
        ),
      ),
    } as unknown as BaseLlmClient;
    const { run } = makeFixture({
      promptTokens: 100,
      window: 16_000,
      authType: AuthType.QWEN_OAUTH,
      baseLlmClient: retrying,
    });

    const result = await run({ force: true, originalTokenCount: 100 });

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    );
    expect(result.info.apiErrorDetail).toBe(
      'HTTP 429 (qwen-oauth-free-tier-quota)',
    );
  });

  it('uses the distinct compaction model retryErrorCodes for apiErrorDetail', async () => {
    vi.spyOn(sideQueryModule, 'runSideQuery').mockRejectedValue(
      Object.assign(new Error('custom throttle'), {
        error: { code: 1001, message: 'custom throttle' },
      }),
    );
    const { run } = makeFixture({
      promptTokens: 100,
      window: 16_000,
      compactionModel: 'fast-model',
      compactionRetryErrorCodes: [1001],
    });

    const result = await run({ force: true, originalTokenCount: 100 });

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    );
    expect(result.info.apiErrorDetail).toBe('rate-limit');
  });

  it('omits apiErrorDetail when a status-bearing context-length error cannot shrink', async () => {
    vi.spyOn(sideQueryModule, 'runSideQuery').mockRejectedValue(
      Object.assign(new Error('prompt is too long: context_length_exceeded'), {
        status: 400,
      }),
    );
    const { run } = makeFixture({ promptTokens: 100, window: 16_000 });

    const result = await run({ force: true, originalTokenCount: 100 });

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
    expect(result.info.apiErrorDetail).toBeUndefined();
  });
});
