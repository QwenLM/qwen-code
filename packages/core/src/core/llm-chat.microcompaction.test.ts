/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  content,
  drain,
  fnCall,
  fnResponse,
  modelChunk,
  modelText,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';
import { microcompactHistory } from '../services/microcompaction/microcompact.js';
import { AuthType } from './contentGenerator.js';
import { LlmChat } from './llm-chat.js';

describe('microcompaction token counts (#23218)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setup() {
    const config = makeFakeConfig({ usageStatisticsEnabled: false });
    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      model: 'test-model',
      authType: AuthType.USE_OPENAI,
    });
    const route = vi
      .spyOn(config, 'getModelRouteIdentity')
      .mockImplementation((model) => (model ? model + '@route' : 'test-route'));
    return { config, route };
  }

  async function recordOverride(
    chat: LlmChat,
    config: ReturnType<typeof makeFakeConfig>,
    tokens: number,
  ) {
    vi.spyOn(config, 'getContentGenerator').mockReturnValue({
      generateContent: vi.fn(),
      embedContent: vi.fn(),
      generateContentStream: async () =>
        streamOf(
          modelChunk([{ text: 'ok' }], 'STOP', {
            promptTokenCount: tokens,
            totalTokenCount: tokens + 50,
            cachedContentTokenCount: 42,
          }),
        ),
    });
    await drain(
      await chat.sendMessageStream(
        'override',
        { message: 'record usage' },
        'override-count',
      ),
    );
  }

  function clearOldResults(chat: LlmChat) {
    const before = chat.getHistoryShallow();
    const result = microcompactHistory(before, Date.now() - 60000, {
      toolResultsThresholdMinutes: 0,
      toolResultsNumToKeep: 1,
    });
    expect(result.history).not.toBe(before);
    chat.setHistory(result.history, chat.getCompletedToolCallIds(), {
      microcompactionBefore: before,
    });
  }

  it('keeps the override route baseline through microcompaction after a UI read', async () => {
    const { config } = setup();
    const chat = new LlmChat(config);
    chat.setHistory([userText('x'.repeat(4033)), modelText('ok')]);
    await recordOverride(chat, config, 2000);
    // A keyless read selects the default route between requests.
    expect(chat.getLastPromptTokenCount()).toBe(0);
    const before = chat.getHistoryShallow();
    const after = [
      userText('[Old tool result content cleared]'),
      ...before.slice(1),
    ];
    chat.setHistory(after, [], { microcompactionBefore: before });

    expect(chat.getLastPromptTokenCount('override@route')).toBe(1000);
    expect(chat.getLastCachedContentTokenCount('override@route')).toBe(0);
    expect(chat.getContextUsageSnapshot()).toMatchObject({
      promptTokensIsEstimated: true,
      outputTokens: 50,
      countsMatchRequestRoute: true,
    });
    expect(chat.getLastPromptTokenCount()).toBe(0);
  });

  it('keeps the override baseline across a UI read between consecutive cleanups', async () => {
    const { config } = setup();
    const chat = new LlmChat(config);
    const cleared = userText('[Old tool result content cleared]');
    chat.setHistory([
      userText('x'.repeat(4033)),
      modelText('ok'),
      userText('y'.repeat(2033)),
      modelText('ok'),
    ]);
    await recordOverride(chat, config, 3000);

    const clearAt = (index: number) => {
      const before = chat.getHistoryShallow();
      const after = [...before];
      after[index] = cleared;
      chat.setHistory(after, [], { microcompactionBefore: before });
    };
    clearAt(0);
    expect(chat.getLastPromptTokenCount('override@route')).toBe(2000);
    expect(chat.getLastPromptTokenCount()).toBe(0);
    clearAt(2);
    expect(chat.getLastPromptTokenCount('override@route')).toBe(1500);
    expect(chat.getContextUsageSnapshot()).toMatchObject({
      outputTokens: 50,
      promptTokensIsEstimated: true,
      countsMatchRequestRoute: true,
    });
    expect(chat.getLastPromptTokenCount()).toBe(0);
  });

  it('uses the configured media estimate and invalidates other routes', async () => {
    const { config, route } = setup();
    vi.spyOn(config, 'getChatCompression').mockReturnValue({
      imageTokenEstimate: 700,
    });
    const image = () =>
      content('user', {
        inlineData: { mimeType: 'image/png', data: 'AA==' },
      });
    const chat = new LlmChat(config, {}, [image(), image()]);
    chat.setLastPromptTokenCount(3000);

    route.mockReturnValue('second');
    expect(chat.getLastPromptTokenCount()).toBe(0);
    chat.setLastPromptTokenCount(2000);
    clearOldResults(chat);

    const placeholder = '[Old inline media cleared: image/png]';
    expect(chat.getLastPromptTokenCount()).toBe(
      2000 - 700 + Math.ceil(placeholder.length / 4),
    );
    route.mockReturnValue('test-route');
    expect(chat.getLastPromptTokenCount()).toBe(0);
  });

  it.each([
    [0, 1000],
    [1000, 33],
  ])(
    'keeps baseline %i when clearing a %i-character result',
    async (baseline, length) => {
      const { config } = setup();
      const history = ['a', 'b'].flatMap((id) => [
        content('model', fnCall('read_file', { file_path: id }, id)),
        content(
          'user',
          fnResponse('read_file', { output: 'x'.repeat(length) }, id),
        ),
      ]);
      const chat = new LlmChat(config, {}, history);
      chat.setLastPromptTokenCount(baseline);
      clearOldResults(chat);
      expect(
        chat.getHistory()[1].parts?.[0].functionResponse?.response?.['output'],
      ).toBe('[Old tool result content cleared]');
      expect(chat.getLastPromptTokenCount()).toBe(baseline);
      expect(chat.isLastPromptTokenCountEstimated()).toBe(false);
    },
  );
});
