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
import { BaseLlmClient } from './baseLlmClient.js';
import { pruneModelToolResult } from './microcompaction-apply.js';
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

  function clearOldResults(chat: LlmChat, keep = 1) {
    const before = chat.getHistoryShallow();
    const result = microcompactHistory(before, Date.now() - 60000, {
      toolResultsThresholdMinutes: 0,
      toolResultsNumToKeep: keep,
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

  function results(length = 4033) {
    return ['a', 'b'].flatMap((id) => [
      content('model', fnCall('grep_search', {}, id)),
      content(
        'user',
        fnResponse('grep_search', { output: 'x'.repeat(length) }, id),
      ),
    ]);
  }

  it('adjusts the restored active slot even when the last response used an override', async () => {
    const { config } = setup();
    const chat = new LlmChat(config, {}, results());
    chat.seedResumeTokenCounts(2000, 123);
    await recordOverride(chat, config, 3000);
    expect(chat.getLastPromptTokenCount('test-route')).toBe(2000);
    clearOldResults(chat);
    expect(chat.getLastPromptTokenCount('test-route')).toBe(1000);
    expect(chat.isLastPromptTokenCountEstimated()).toBe(true);
    expect(chat.getLastPromptTokenCount('override@route')).toBe(0);
  });

  it.each([
    [16000, 0],
    [32000, 1],
  ])(
    'sends the expected summary requests after cleanup with %i pending characters',
    async (length, summaries) => {
      const { config } = setup();
      Object.defineProperty(config, 'autoCompactTokenLimit', { value: 95000 });
      const chat = new LlmChat(config, {}, [
        userText('search'),
        ...results(16033),
      ]);
      await recordOverride(chat, config, 92000);
      clearOldResults(chat);
      const generator = config.getContentGenerator();
      const main = vi.spyOn(generator, 'generateContentStream');
      const client = new BaseLlmClient(generator, config);
      vi.spyOn(config, 'getBaseLlmClient').mockReturnValue(client);
      const summary = vi.spyOn(client, 'generateText').mockResolvedValue({
        text: '<state_snapshot>Search completed.</state_snapshot>',
        usage: undefined,
      });
      await drain(
        await chat.sendMessageStream(
          'override',
          { message: 'x'.repeat(length) },
          'next',
        ),
      );
      expect(summary).toHaveBeenCalledTimes(summaries);
      expect(main).toHaveBeenCalledTimes(1);
      expect(chat.getHistory().at(-1)?.parts?.[0].text).toBe('ok');
    },
  );

  it('uses the same configured media estimate for fast compression', () => {
    const { config } = setup();
    vi.spyOn(config, 'getChatCompression').mockReturnValue({
      imageTokenEstimate: 700,
    });
    vi.spyOn(config, 'getClearContextOnIdle').mockReturnValue({
      toolResultsNumToKeep: 1,
      toolResultsThresholdMinutes: 0,
    });
    const image = () =>
      content('user', { inlineData: { mimeType: 'image/png', data: 'AA==' } });
    const chat = new LlmChat(config, {}, [image(), image()]);
    chat.setLastPromptTokenCount(2000);
    expect(chat.compressFast().info.newTokenCount).toBe(
      1300 + Math.ceil('[Old inline media cleared: image/png]'.length / 4),
    );
  });

  it.each([false, true])(
    'only restores a temporary override for fast compression on the same route (switched=%s)',
    async (switched) => {
      const { config, route } = setup();
      vi.spyOn(config, 'getClearContextOnIdle').mockReturnValue({
        toolResultsNumToKeep: 1,
        toolResultsThresholdMinutes: 0,
      });
      const chat = new LlmChat(config, {}, results());
      await recordOverride(chat, config, 5000);
      if (switched) route.mockReturnValue('new-route');
      expect(chat.getLastPromptTokenCount()).toBe(0);
      const { info } = chat.compressFast();
      expect(info.originalTokenCountIsEstimated).toBe(switched);
      expect(chat.getLastPromptTokenCount('override@route')).toBe(
        switched ? 0 : 4000,
      );
      expect(chat.getLastPromptTokenCount()).toBe(
        switched ? info.newTokenCount : 0,
      );
    },
  );

  it('recovers the adjusted override after automatic cleanup discarded the snapshot', async () => {
    const { config } = setup();
    vi.spyOn(config, 'getClearContextOnIdle').mockReturnValue({
      toolResultsNumToKeep: 1,
      toolResultsThresholdMinutes: 0,
    });
    const chat = new LlmChat(config, {}, [
      userText('search'),
      ...results(),
      content('model', fnCall('grep_search', {}, 'c')),
      content('user', fnResponse('grep_search', { output: 'recent' }, 'c')),
    ]);
    await recordOverride(chat, config, 5000);
    clearOldResults(chat, 2);
    const adjusted = chat.getLastPromptTokenCount('override@route');
    expect(chat.getLastPromptTokenCount()).toBe(0);
    const { info } = chat.compressFast();
    expect(info.originalTokenCount).toBe(adjusted);
    expect(info.originalTokenCountIsEstimated).toBe(true);
    expect(chat.getLastPromptTokenCount('override@route')).toBe(
      adjusted - 1000,
    );
    expect(chat.getLastPromptTokenCount()).toBe(0);
  });

  it('invalidates ambiguous retained routes without a current baseline', () => {
    const { config, route } = setup();
    const chat = new LlmChat(config, {}, results());
    chat.setLastPromptTokenCount(2000);
    route.mockReturnValue('other');
    expect(chat.getLastPromptTokenCount()).toBe(0);
    chat.setLastPromptTokenCount(3000);
    route.mockReturnValue('empty');
    expect(chat.getLastPromptTokenCount()).toBe(0);
    clearOldResults(chat);
    expect(chat.getLastPromptTokenCount('test-route')).toBe(0);
    expect(chat.getLastPromptTokenCount('other')).toBe(0);
  });

  it('accounts for the replacement summary when the model prunes a result', async () => {
    const { config } = setup();
    const chat = new LlmChat(config, {}, [userText('search'), ...results()]);
    chat.setLastPromptTokenCount(5000);
    const result = await pruneModelToolResult(
      config,
      () => chat,
      'a',
      'irrelevant hits',
    );
    expect(result.pruned).toBe(true);
    expect(chat.getLastPromptTokenCount()).toBe(
      5000 -
        Math.ceil(4033 / 4) +
        Math.ceil(result.replacementText!.length / 4),
    );
    expect(chat.isLastPromptTokenCountEstimated()).toBe(true);
  });

  it.each([
    [0, 1000, false, 0, false],
    [1000, 33, false, 1000, false],
    [10, 1000, false, 0, true],
    [1000, 33, true, 1000, true],
  ] as const)(
    'adjusts baseline %i for %i characters (estimated=%s)',
    (baseline, length, estimated, expected, derived) => {
      const { config } = setup();
      const chat = new LlmChat(config, {}, results(length));
      chat.seedResumeTokenCounts(baseline, 0, estimated);
      clearOldResults(chat);
      expect(
        chat.getHistory()[1].parts?.[0].functionResponse?.response?.['output'],
      ).toBe('[Old tool result content cleared]');
      expect(chat.getLastPromptTokenCount()).toBe(expected);
      expect(chat.isLastPromptTokenCountEstimated()).toBe(derived);
    },
  );
});
