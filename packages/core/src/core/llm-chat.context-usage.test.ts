/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { drain, modelChunk, streamOf } from '../test-utils/model-fixtures.js';
import { AuthType, type ContentGenerator } from './contentGenerator.js';
import { LlmChat } from './llm-chat.js';

describe('LlmChat context usage snapshot', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports the window of the route the last request used (#17320)', async () => {
    // The send path sizes its ladder on the window it resolved for the
    // request. An exact route can carry another window than the session's
    // active model, so the snapshot must report that one, and say whether
    // the counters still describe that route.
    const contentGenerator = {
      generateContent: vi.fn(),
      generateContentStream: vi.fn().mockResolvedValue(
        streamOf(
          modelChunk([{ text: 'hello' }], 'STOP', {
            promptTokenCount: 321,
            totalTokenCount: 400,
          }),
        ),
      ),
      embedContent: vi.fn(),
      batchEmbedContents: vi.fn(),
    } as unknown as ContentGenerator;
    const config = makeFakeConfig({ usageStatisticsEnabled: false });
    vi.spyOn(config, 'getModelRouteIdentity').mockImplementation((model) =>
      model ? `route:${model}` : 'route:active',
    );
    vi.spyOn(config, 'getBaseLlmClient').mockReturnValue({
      resolveForModel: vi.fn().mockResolvedValue({
        contentGenerator,
        contentGeneratorConfig: {
          model: 'vision-agent',
          authType: AuthType.USE_OPENAI,
          contextWindowSize: 32_768,
        },
        retryAuthType: AuthType.USE_OPENAI,
        model: 'vision-agent',
      }),
    } as unknown as ReturnType<Config['getBaseLlmClient']>);
    vi.spyOn(config, 'getContentGenerator').mockReturnValue(contentGenerator);
    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      authType: AuthType.USE_GEMINI,
      model: 'claude-sonnet-4-6',
      contextWindowSize: 200_000,
    } as ReturnType<Config['getContentGeneratorConfig']>);
    const chat = new LlmChat(config, {}, []);

    // Until the first request the session's own route applies, and the send
    // path compacts on it.
    expect(chat.getContextUsageSnapshot().autoCompactionAvailable).toBe(true);

    // The session's own window is 200K; the request went to a 32K route.
    const requestRoute = 'route:vision-agent';
    await drain(
      await chat.sendMessageStream(
        'openai:vision-agent\0https://vision.example.com/v1\0',
        { message: 'hi' },
        'prompt-request-window',
      ),
    );
    // An exact full-turn route is sent without auto-compaction, proactively
    // and in the overflow recovery; the snapshot says so for the tool.
    expect(chat.getContextUsageSnapshot()).toMatchObject({
      contextWindowTokens: 32_768,
      promptTokens: 321,
      countsMatchRequestRoute: true,
      autoCompactionAvailable: false,
    });

    // A later keyed read for another route moves the counters to that
    // route's. The read stays pure — it moves nothing itself — and the
    // snapshot then says the counters no longer describe the request's.
    chat.getLastPromptTokenCount('route:somewhere-else');
    expect(chat.getContextUsageSnapshot()).toMatchObject({
      contextWindowTokens: 32_768,
      promptTokens: 0,
      countsMatchRequestRoute: false,
      autoCompactionAvailable: false,
    });
    // Reading did not hand the counters back: the request route's count
    // is still where the keyed read for it left it.
    expect(chat.getLastPromptTokenCount(requestRoute)).toBe(321);
  });
});
