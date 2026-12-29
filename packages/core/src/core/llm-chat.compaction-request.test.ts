/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Content, Part } from '@google/genai';
import { LlmChat, StreamEventType } from './llm-chat.js';
import {
  getStartupContextLength,
  wrapSystemReminder,
} from './environmentContext.js';
import { CompressionStatus } from './turn.js';
import { Config } from '../config/config.js';
import type { LlmPreparedRequest } from './llm-chat.js';
import { isLiveContext } from './live-conversation-context.js';
import { ChatCompressionService } from '../services/chatCompressionService.js';
import { estimateContentTokens } from '../services/tokenEstimation.js';
import { modelChunk } from '../test-utils/model-fixtures.js';
import { buildAutoMemoryIndexContext } from '../memory/prompt.js';
import { createUserPromptSubmitContextPart } from '../hooks/user-prompt-submit-context.js';
import {
  findLatestAutoMemorySnapshot,
  getAutoMemorySnapshot,
} from '../memory/request-context.js';

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

const user = (text: string): Content => ({ role: 'user', parts: [{ text }] });
const model = (text: string): Content => ({ role: 'model', parts: [{ text }] });

const answer = async () =>
  (async function* () {
    yield modelChunk([{ text: 'answer' }], 'STOP', {
      promptTokenCount: 3,
      candidatesTokenCount: 1,
      totalTokenCount: 4,
    });
  })();

const images = (): Part[] =>
  Array.from({ length: 20 }, (_, index) => ({
    inlineData: { mimeType: 'image/png', data: `image-${index}` },
  }));

const compression = (newHistory: Content[] | null) => ({
  newHistory,
  info: {
    compressionStatus: newHistory
      ? CompressionStatus.COMPRESSED
      : CompressionStatus.NOOP,
    originalTokenCount: newHistory ? 135_000 : 0,
    newTokenCount: newHistory ? 40_000 : 0,
  },
});

function makeConfig(
  generateContentStream: unknown,
  contextWindowSize?: number,
): Config {
  return {
    getSessionId: () => 'compaction-request-session',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      authType: 'gemini',
      model: 'test-model',
      contextWindowSize,
    }),
    getModel: () => 'test-model',
    getModelRouteIdentity: () => 'test-model@test',
    setModel: () => {},
    getProjectRoot: () => '/tmp/compaction-request',
    getTargetDir: () => '/tmp/compaction-request',
    getCliVersion: () => '1.0.0',
    storage: { getProjectTempDir: () => '/tmp/compaction-request' },
    getToolRegistry: () => ({ getTool: () => undefined }),
    getContentGenerator: () => ({ generateContentStream }),
    getEffectiveInputModalities: () => ({ image: true }),
    getBaseLlmClient: () => undefined,
    getModelFallbacks: () => [],
    getChatCompression: () => undefined,
    getClearContextOnIdle: () => ({
      toolResultsThresholdMinutes: 30,
      toolResultsNumToKeep: 1,
    }),
    getAutoCompactThreshold: () => undefined,
    getHookSystem: () => undefined,
    getDebugLogger: () => ({
      debug: () => {},
      warn: () => {},
      info: () => {},
    }),
    getApprovalMode: () => 'default',
    takePendingManualPlanExitNotice: () => undefined,
    restorePendingManualPlanExitNotice: () => {},
    getFileReadCache: () => ({
      clear: () => {},
      markAllReadsEvictedFromHistory: () => {},
    }),
    getRestoreAskUserQuestion: () => false,
    getChatRecordingService: () => undefined,
  } as unknown as Config;
}

/**
 * Sends `message`, putting a startup context back on COMPRESSED the way
 * LlmClient does: by reinstalling copies of the history entries.
 */
async function sendRestoringStartupContext(
  generateContentStream: ReturnType<typeof vi.fn>,
  message: string | Part[],
  notification?: Part,
) {
  const recorder = {
    recordAssistantTurn: vi.fn(),
    recordChatCompression: vi.fn(),
    recordMemoryCatalogSnapshot: vi.fn(),
  } as unknown as ConstructorParameters<typeof LlmChat>[3];
  const chat = new LlmChat(makeConfig(generateContentStream), {}, [], recorder);
  const events: StreamEventType[] = [];
  const pending: Part[] = [];
  for await (const event of await chat.sendMessageStream(
    'test-model',
    { message },
    'prompt-id',
    undefined,
    notification
      ? { takePendingNotifications: () => pending.splice(0) }
      : undefined,
  )) {
    events.push(event.type);
    if (event.type !== StreamEventType.COMPRESSED) continue;
    chat.setHistory([user('startup context'), ...chat.getHistoryShallow()]);
    if (notification) pending.push(notification);
  }
  return events;
}

const sentContents = (
  generateContentStream: ReturnType<typeof vi.fn>,
  call: number,
) => JSON.stringify(generateContentStream.mock.calls[call]?.[0]?.contents);

const sentInlineImages = (
  generateContentStream: ReturnType<typeof vi.fn>,
  call = 0,
) =>
  (generateContentStream.mock.calls[call]?.[0]?.contents as Content[])
    .flatMap((content) => content.parts ?? [])
    .filter((part) => part.inlineData).length;

describe('Live conversation transitions', () => {
  function setup() {
    const generate = vi.fn().mockImplementation(answer);
    const config = makeConfig(generate);
    config.getLiveConversationReminder =
      Config.prototype.getLiveConversationReminder;
    config.setLiveAppendSystemPrompt =
      Config.prototype.setLiveAppendSystemPrompt;
    const chat = new LlmChat(config, { systemInstruction: 'stable' });
    const requests: LlmPreparedRequest[] = [];
    async function send(
      message: string | Part[],
      target = chat,
      isSessionTurn = true,
      preparedRequest?: LlmPreparedRequest,
    ) {
      const stream = await target.sendMessageStream(
        'test-model',
        { message },
        'id',
        undefined,
        {
          isSessionTurn,
          preparedRequest,
          onPreparedRequest: async (prepared) => {
            requests.push(structuredClone(prepared));
          },
        },
      );
      for await (const event of stream) {
        if (event.type === StreamEventType.COMPRESSED) {
          target.setHistory(target.getHistoryShallow());
        }
      }
      return generate.mock.calls.at(-1)![0].contents as Content[];
    }
    return { config, chat, generate, send, requests };
  }

  const reminders = (history: Content[]) =>
    history.flatMap((entry) =>
      (entry.parts ?? []).filter(isLiveContext).map((part) => part.text),
    );

  it('keeps configured instructions independent of the voice mode', () => {
    const config = new Config({
      cwd: process.cwd(),
      targetDir: process.cwd(),
      model: 'test-model',
      debugMode: false,
      appendSystemPrompt: 'static',
      overrideExtensions: [],
    });
    for (const value of ['start', 'end', undefined]) {
      config.setLiveAppendSystemPrompt(value);
      expect(config.getAppendSystemPrompt()).toBe('static');
      expect(config.getLiveConversationReminder()).toBe(value);
    }
  });

  it('keeps prepared history and earlier request prefixes stable across start, end and cleanup', async () => {
    const { config, chat, send, requests } = setup();
    config.setLiveAppendSystemPrompt('start');
    const first = structuredClone(await send('hello'));
    expect(reminders(first)).toEqual([wrapSystemReminder('start')]);
    expect(reminders(requests[0].history)).toEqual(reminders(first));
    const second = structuredClone(await send('again'));
    expect(second.slice(0, first.length)).toEqual(first);
    config.setLiveAppendSystemPrompt('end');
    const third = structuredClone(await send('typed'));
    expect(third.slice(0, second.length)).toEqual(second);
    config.setLiveAppendSystemPrompt(undefined);
    const fourth = await send('typed again');
    expect(fourth.slice(0, third.length)).toEqual(third);
    expect(reminders(fourth)).toEqual(['start', 'end'].map(wrapSystemReminder));
    expect(reminders(chat.getHistory())).toEqual(reminders(fourth));
    expect(requests.map((r) => r.request.config.systemInstruction)).toEqual(
      Array(4).fill('stable'),
    );
  });

  it('replays the saved request verbatim before applying a new transition', async () => {
    const { config, chat, send, requests } = setup();
    config.setLiveAppendSystemPrompt('start');
    const first = structuredClone(await send('hello'));
    config.setLiveAppendSystemPrompt('end');
    expect(await send([], chat, true, requests[0])).toEqual(first);
    expect(reminders(await send('next'))).toEqual(
      ['start', 'end'].map(wrapSystemReminder),
    );
  });

  it('keeps the leading tool result and excludes inherited voice instructions from children', async () => {
    const { config, chat, send } = setup();
    chat.setHistory([
      user('go'),
      {
        role: 'model',
        parts: [{ functionCall: { id: '1', name: 'test', args: {} } }],
      },
    ]);
    config.setLiveAppendSystemPrompt('start');
    const result = {
      functionResponse: { id: '1', name: 'test', response: { ok: true } },
    };
    const request = await send([result]);
    expect(request.at(-1)?.parts?.[0]).toMatchObject(result);
    expect(reminders(request)).toEqual([wrapSystemReminder('start')]);
    for (const fork of [true, false]) {
      const child = new LlmChat(config, {}, chat.getHistory());
      child.isForkedChat = fork;
      expect(reminders(await send('child', child, fork))).toEqual([]);
    }
    expect(reminders(chat.getHistory())).toEqual([wrapSystemReminder('start')]);
  });

  it('reannounces a dropped reminder once on reactive compression without adopting a newer state mid-retry', async () => {
    const { config, generate, send } = setup();
    config.setLiveAppendSystemPrompt('start');
    vi.spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValueOnce(compression(null))
      .mockResolvedValueOnce(
        compression([user('summary'), model('ack'), user('latest')]),
      );
    generate.mockImplementationOnce(async () => {
      config.setLiveAppendSystemPrompt('end');
      throw new Error('prompt is too long: 135000 tokens > 128000 maximum');
    });
    const retried = await send('latest');
    expect(generate).toHaveBeenCalledTimes(2);
    expect(reminders(retried)).toEqual([wrapSystemReminder('start')]);
    expect(reminders(await send('next'))).toEqual(
      ['start', 'end'].map(wrapSystemReminder),
    );
  });
});

describe('memory catalog request budgeting', () => {
  async function send(chat: LlmChat, message: string | Part[]) {
    for await (const _ of await chat.sendMessageStream(
      'test-model',
      { message },
      'catalog-test',
    )) {
      // Drain the response so that the next request uses the committed history.
    }
  }

  it('reseeds without historical catalog parts from a revoked root', async () => {
    const rows = Array.from(
      { length: 30 },
      (_, i) => `- [Entry ${i}](${i}.md)`,
    ).join('\n');
    const team = {
      memoryDir: '/team',
      indexContent: '- [Private](private.md) — team-only marker',
    };
    let catalog = buildAutoMemoryIndexContext(
      '/project',
      rows,
      undefined,
      team,
    );
    const generate = vi.fn((_request: { contents: Content[] }) => answer());
    const config = makeConfig(generate);
    let roots = ['/project', '/team'];
    config.getLegacyMemoryCatalogRoots = () => roots;
    config.getAutoMemoryContext = () => catalog;
    const chat = new LlmChat(config, {});
    vi.spyOn(ChatCompressionService.prototype, 'compress').mockResolvedValue(
      compression(null),
    );
    await send(chat, 'first');
    roots = ['/project'];
    catalog = buildAutoMemoryIndexContext('/project', rows);
    await send(chat, 'second');
    const request = generate.mock.calls[1][0].contents;
    expect(JSON.stringify(request)).not.toContain('team-only marker');
    expect(findLatestAutoMemorySnapshot(request)).toEqual(
      getAutoMemorySnapshot([], catalog),
    );
    expect(JSON.stringify(chat.getHistory())).toContain('team-only marker');
    await send(chat, 'third');
    expect(generate.mock.calls[2][0].contents.slice(0, request.length)).toEqual(
      request,
    );
  });
});

describe('the request sent after a compaction', () => {
  it.each([true, false])(
    'collects pending notifications after PreCompact (compacts=%s)',
    async (compacts) => {
      const generate = vi.fn().mockImplementation(answer);
      const chat = new LlmChat(makeConfig(generate), {}, [
        user('earlier'),
        model('reply'),
      ]);
      let allowCompression!: () => void;
      const gate = new Promise<void>((resolve) => {
        allowCompression = resolve;
      });
      const compress = vi
        .spyOn(ChatCompressionService.prototype, 'compress')
        .mockImplementationOnce(async () => {
          await gate;
          return compression(
            compacts ? [user('summary'), model('noted')] : null,
          );
        });
      const notification = { text: 'Build exited with code 7' };
      const takePendingNotifications = vi.fn(() => [notification]);
      const hookContext = createUserPromptSubmitContextPart('hook context');
      const pending = chat.sendMessageStream(
        'test-model',
        { message: [{ text: 'Use the build' }, hookContext] },
        'prompt-id',
        undefined,
        { promptId: 'prompt-id', takePendingNotifications },
      );
      await vi.waitFor(() => expect(compress).toHaveBeenCalledOnce());
      expect(takePendingNotifications).not.toHaveBeenCalled();
      allowCompression();
      for await (const _ of await pending) {
        /* drain output */
      }
      expect(takePendingNotifications).toHaveBeenCalledExactlyOnceWith(
        'prompt-id',
      );
      const contents = generate.mock.calls[0]![0].contents as Content[];
      expect(contents.at(-1)?.parts?.map((part) => part.text)).toEqual([
        hookContext.text,
        'Use the build',
        notification.text,
      ]);
      const savedPrompt = chat
        .getHistoryShallow()
        .findLast(({ role }) => role === 'user');
      expect(savedPrompt?.parts?.at(-1)?.text).toBe(hookContext.text);
    },
  );

  it('carries the startup context the caller restores on the compaction event', async () => {
    vi.spyOn(
      ChatCompressionService.prototype,
      'compress',
    ).mockResolvedValueOnce(compression([user('summary'), model('ack')]));
    const generateContentStream = vi.fn(answer);

    const events = await sendRestoringStartupContext(
      generateContentStream,
      'go',
    );

    expect(events[0]).toBe(StreamEventType.COMPRESSED);
    expect(generateContentStream).toHaveBeenCalledOnce();
    expect(sentContents(generateContentStream, 0)).toContain('startup context');
  });

  it('keeps the images of the turn being sent inline after the caller copies the history', async () => {
    vi.spyOn(
      ChatCompressionService.prototype,
      'compress',
    ).mockResolvedValueOnce(compression([user('summary'), model('ack')]));
    const generateContentStream = vi.fn(answer);

    await sendRestoringStartupContext(generateContentStream, [
      { text: 'look' },
      ...images(),
    ]);

    expect(sentInlineImages(generateContentStream)).toBe(20);
  });

  it('retries with the restored startup context and newly queued notice after reactive compaction', async () => {
    vi.spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValueOnce(compression(null))
      .mockResolvedValueOnce(
        compression([user('summary'), model('ack'), user('latest')]),
      );
    const generateContentStream = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('prompt is too long: 135000 tokens > 128000 maximum'),
      )
      .mockImplementationOnce(answer);

    const events = await sendRestoringStartupContext(
      generateContentStream,
      'latest',
      { text: 'Build exited with code 7' },
    );

    expect(events).toContain(StreamEventType.COMPRESSED);
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(sentContents(generateContentStream, 0)).not.toContain(
      'startup context',
    );
    expect(sentContents(generateContentStream, 0)).not.toContain(
      'Build exited with code 7',
    );
    expect(sentContents(generateContentStream, 1)).toContain('startup context');
    expect(generateContentStream.mock.calls[1][0].contents.at(-1)).toEqual({
      role: 'user',
      parts: [{ text: 'latest' }, { text: 'Build exited with code 7' }],
    });
  });

  it('keeps the images of the turn being sent inline in the reactive retry', async () => {
    vi.spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValueOnce(compression(null))
      .mockResolvedValueOnce(
        compression([
          user('summary'),
          model('ack'),
          { role: 'user', parts: [{ text: 'look' }, ...images()] },
        ]),
      );
    const generateContentStream = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('prompt is too long: 135000 tokens > 128000 maximum'),
      )
      .mockImplementationOnce(answer);

    await sendRestoringStartupContext(generateContentStream, [
      { text: 'look' },
      ...images(),
    ]);

    expect(sentInlineImages(generateContentStream, 1)).toBe(20);
  });

  it.each([
    {
      trigger: 'pre-send with no room for startup context',
      compactedTokens: 31_500,
      sendsStartupContext: false,
    },
    {
      trigger: 'pre-send with room for startup context',
      compactedTokens: 28_000,
      sendsStartupContext: true,
    },
    {
      trigger: 'pre-send with estimated system overhead',
      compactedTokens: 8_000,
      sendsStartupContext: true,
      systemTokens: 20_000,
    },
    {
      trigger: 'context-overflow retry',
      providerError: 'prompt is too long: 35000 tokens > 32768 maximum',
      compactedTokens: 27_500,
      sendsStartupContext: true,
    },
    {
      trigger: 'context-overflow retry with a smaller reported total window',
      providerError:
        "This model's maximum context length is 32768 tokens. However, you requested 38060 tokens.",
      configuredWindow: 65_536,
      compactedTokens: 28_000,
      sendsStartupContext: true,
    },
    {
      trigger: 'context-overflow retry with no room for startup context',
      providerError: 'prompt is too long: 35000 tokens > 32768 maximum',
      compactedTokens: 30_500,
      sendsStartupContext: false,
      fillsWindow: true,
    },
    {
      trigger: 'context-overflow retry reseeding the memory catalog',
      providerError: 'prompt is too long: 35000 tokens > 32768 maximum',
      compactedTokens: 30_000,
      sendsStartupContext: false,
      restoresStartupContext: false,
      catalog: 'memory '.repeat(500),
    },
    {
      trigger: 'context-overflow retry without startup context',
      providerError: 'prompt is too long: 35000 tokens > 32768 maximum',
      compactedTokens: 30_000,
      sendsStartupContext: false,
      restoresStartupContext: false,
      fillsWindow: true,
    },
    {
      trigger:
        'context-overflow retry with a smaller reported total window and no room for startup context',
      providerError:
        "This model's maximum context length is 32768 tokens. However, you requested 38060 tokens.",
      configuredWindow: 65_536,
      compactedTokens: 30_500,
      sendsStartupContext: false,
      fillsWindow: true,
    },
  ])(
    'fits the $trigger request into the provider window',
    async ({
      providerError,
      configuredWindow,
      compactedTokens,
      sendsStartupContext,
      systemTokens,
      restoresStartupContext = true,
      fillsWindow = false,
      catalog,
    }) => {
      const contextWindowSize = 32_768;
      const reactive = providerError !== undefined;
      const startupContext = user(wrapSystemReminder('skills '.repeat(1_143)));
      const message = 'go';
      const newHistory = [user('x'.repeat(compactedTokens * 4)), model('ack')];
      const compress = vi.spyOn(ChatCompressionService.prototype, 'compress');
      if (reactive) {
        compress.mockResolvedValueOnce(compression(null));
        newHistory.push(user(message));
      }
      compress.mockImplementationOnce(async (_chat, options) => {
        expect(options.repetitiveToolCalls).not.toBe(true);
        if (configuredWindow) {
          expect(options.observedServerCeiling).toBe(contextWindowSize);
          expect(options.observedServerCeilingKind).toBe('total');
        }
        return {
          newHistory,
          info: {
            compressionStatus: CompressionStatus.COMPRESSED,
            originalTokenCount: options.originalTokenCount,
            newTokenCount: estimateContentTokens(newHistory),
          },
        };
      });
      const generateContentStream = vi.fn();
      let sentTokens = 0;
      if (reactive) {
        generateContentStream.mockRejectedValueOnce(new Error(providerError));
      }
      generateContentStream.mockImplementationOnce(
        async (request: {
          contents: Content[];
          config: { maxOutputTokens: number; systemInstruction?: string };
        }) => {
          const input = estimateContentTokens([
            ...request.contents,
            user(request.config.systemInstruction ?? ''),
          ]);
          const output = request.config.maxOutputTokens;
          sentTokens = input + output;
          expect(sentTokens).toBeLessThanOrEqual(contextWindowSize);
          return answer();
        },
      );
      const config = makeConfig(
        generateContentStream,
        configuredWindow ?? contextWindowSize,
      );
      if (catalog) config.getAutoMemoryContext = () => catalog;
      const chat = new LlmChat(
        config,
        systemTokens ? { systemInstruction: 's'.repeat(systemTokens * 4) } : {},
        systemTokens ? [user('x'.repeat(116_000))] : [],
      );
      if (!systemTokens) {
        vi.spyOn(config, 'getAutoCompactThreshold').mockReturnValue(0.94);
        chat.setLastPromptTokenCount(reactive ? 26_000 : 32_000);
      }
      const stream = await chat.sendMessageStream(
        'test-model',
        { message, config: { maxOutputTokens: 4_000 } },
        'prompt-id',
      );
      for await (const event of stream) {
        if (
          event.type === StreamEventType.COMPRESSED &&
          restoresStartupContext
        ) {
          chat.setHistory([startupContext, ...chat.getHistoryShallow()]);
        }
      }

      const requestCount = reactive ? 2 : 1;
      expect(generateContentStream).toHaveBeenCalledTimes(requestCount);
      if (catalog)
        expect(sentContents(generateContentStream, 1)).toContain(catalog);
      expect(
        sentContents(generateContentStream, requestCount - 1).includes(
          'skills ',
        ),
      ).toBe(sendsStartupContext);
      expect(getStartupContextLength(chat.getHistoryShallow())).toBe(
        restoresStartupContext ? 1 : 0,
      );
      // The output cap is sized to the prompt sent, not to a larger one.
      if (fillsWindow) expect(sentTokens).toBe(contextWindowSize);
    },
  );

  it.each([false, true])(
    'reseeds a catalog when the restored startup context is deferred (changed: %s)',
    async (changed) => {
      const window = 32_768;
      const previous = buildAutoMemoryIndexContext(
        '/project',
        Array.from({ length: 40 }, (_, i) => `- [Entry ${i}](${i}.md)`).join(
          '\n',
        ),
      );
      const current = changed
        ? previous.replace('Entry 0', 'New entry')
        : previous;
      const startup: Content = {
        role: 'user',
        parts: [
          { text: wrapSystemReminder('skills '.repeat(1_143)) },
          getAutoMemorySnapshot([], previous)!,
        ],
      };
      expect(getStartupContextLength([startup])).toBe(1);
      const compacted = [
        user('x'.repeat(30_000 * 4)),
        model('ack'),
        user('go'),
      ];
      vi.spyOn(ChatCompressionService.prototype, 'compress')
        .mockResolvedValueOnce(compression(null))
        .mockImplementationOnce(async (_chat, options) => ({
          newHistory: compacted,
          info: {
            compressionStatus: CompressionStatus.COMPRESSED,
            originalTokenCount: options.originalTokenCount,
            newTokenCount: estimateContentTokens(compacted),
          },
        }));
      const generate = vi
        .fn()
        .mockRejectedValueOnce(
          new Error('prompt is too long: 35000 tokens > 32768 maximum'),
        )
        .mockImplementationOnce(answer);
      const config = makeConfig(generate, window);
      config.getAutoMemoryContext = () => current;
      const chat = new LlmChat(config, {});
      chat.setLastPromptTokenCount(26_000);
      for await (const event of await chat.sendMessageStream(
        'test-model',
        { message: 'go', config: { maxOutputTokens: 4_000 } },
        'catalog-deferred',
      )) {
        if (event.type === StreamEventType.COMPRESSED) {
          chat.setHistory([startup, ...chat.getHistoryShallow()]);
        }
      }
      expect(generate).toHaveBeenCalledTimes(2);
      const retry = generate.mock.calls[1][0];
      expect(JSON.stringify(retry.contents)).not.toContain('skills ');
      expect(findLatestAutoMemorySnapshot(retry.contents)).toEqual(
        getAutoMemorySnapshot([], current),
      );
      expect(
        estimateContentTokens(retry.contents) + retry.config.maxOutputTokens,
      ).toBeLessThanOrEqual(window);
    },
  );

  it('keeps the original history when the recovery turn leaves no room for output', async () => {
    const window = 32_768;
    const history = [user('monitor progress'), model('working')];
    const chat = new LlmChat(makeConfig(vi.fn(), window), {}, history);
    const summary = [user('x'.repeat((window - 50) * 4)), model('ack')];
    vi.spyOn(ChatCompressionService.prototype, 'compress').mockResolvedValue({
      newHistory: summary,
      info: {
        compressionStatus: CompressionStatus.COMPRESSED,
        originalTokenCount: estimateContentTokens(history),
        newTokenCount: estimateContentTokens(summary),
      },
    });

    const info = await chat.tryCompress('prompt-id', true, undefined, {
      repetitiveToolCalls: true,
      trailingNonToolPartsAfterRepetitiveCompaction: [],
    });

    expect(info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    );
    expect(chat.getHistoryShallow()).toEqual(history);
  });

  it.each([
    {
      name: 'restores startup context when there is room',
      restoreStartupContext: true,
      compactedTokens: 28_000,
      sendsStartupContext: true,
    },
    {
      name: 'restores the output ceiling after the initial request was clamped',
      restoreStartupContext: false,
      compactedTokens: 6_000,
      sendsStartupContext: false,
      providerTokens: 30_000,
    },
    {
      name: 'defers startup context when it would fill the window',
      restoreStartupContext: true,
      compactedTokens: 31_500,
      sendsStartupContext: false,
    },
    {
      name: 'keeps the final history as a floor when local history exceeds provider usage',
      restoreStartupContext: true,
      compactedTokens: 31_500,
      sendsStartupContext: false,
      providerTokens: 25_000,
    },
  ])(
    'fits a repetitive-tool retry in the window and $name',
    async ({
      restoreStartupContext,
      compactedTokens,
      sendsStartupContext,
      providerTokens = 26_000,
    }) => {
      const contextWindowSize = 32_768;
      const startupContext = user(wrapSystemReminder('skills '.repeat(1_143)));
      const message = 'go';
      const newHistory = [user('x'.repeat(compactedTokens * 4)), model('ack')];
      vi.spyOn(ChatCompressionService.prototype, 'compress')
        .mockResolvedValueOnce(compression(null))
        .mockImplementationOnce(async (_chat, options) => {
          expect(options.repetitiveToolCalls).toBe(true);
          return {
            newHistory,
            info: {
              compressionStatus: CompressionStatus.COMPRESSED,
              originalTokenCount: options.originalTokenCount,
              newTokenCount: estimateContentTokens([
                ...newHistory,
                user(message),
              ]),
            },
          };
        });
      const generateContentStream = vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(
            new Error(
              'Repetitive tool calls detected in the conversation history',
            ),
            { status: 400 },
          ),
        )
        .mockImplementationOnce(
          async (request: {
            contents: Content[];
            config: { maxOutputTokens: number };
          }) => {
            const inputTokens = estimateContentTokens(request.contents);
            const { maxOutputTokens } = request.config;
            if (inputTokens + maxOutputTokens > contextWindowSize) {
              throw new Error(
                `Retry exceeds the provider context window: ${inputTokens} + ${maxOutputTokens} > ${contextWindowSize}`,
              );
            }
            return answer();
          },
        );
      const chat = new LlmChat(
        makeConfig(generateContentStream, contextWindowSize),
        {},
        [user('x'.repeat(104_000)), model('ack')],
      );
      chat.setLastPromptTokenCount(providerTokens);

      const events: StreamEventType[] = [];
      for await (const event of await chat.sendMessageStream(
        'test-model',
        { message, config: { maxOutputTokens: 4_000 } },
        'prompt-id',
      )) {
        events.push(event.type);
        if (
          event.type === StreamEventType.COMPRESSED &&
          restoreStartupContext
        ) {
          chat.setHistory([startupContext, ...chat.getHistoryShallow()]);
        }
      }

      expect(events).toContain(StreamEventType.COMPRESSED);
      expect(generateContentStream).toHaveBeenCalledTimes(2);
      const retry = generateContentStream.mock.calls[1][0];
      expect(sentContents(generateContentStream, 1).includes('skills ')).toBe(
        sendsStartupContext,
      );
      expect(getStartupContextLength(chat.getHistoryShallow())).toBe(
        restoreStartupContext ? 1 : 0,
      );
      expect(retry.config.maxOutputTokens).toBeGreaterThan(0);
      if (!restoreStartupContext) {
        expect(
          generateContentStream.mock.calls[0][0].config.maxOutputTokens,
        ).toBeLessThan(4_000);
        expect(retry.config.maxOutputTokens).toBe(4_000);
      }
    },
  );
});

describe('Queued request route configuration', () => {
  it('re-reads threshold settings refreshed while waiting for the previous send', async () => {
    let available = true;
    let generationConfig: Record<string, unknown> = {
      authType: 'gemini',
      model: 'test-model',
      samplingParams: { max_tokens: 500 },
    };
    const generateContentStream = vi.fn().mockImplementation(answer);
    const config = makeConfig(generateContentStream);
    Object.assign(config, {
      getContentGenerator: () =>
        available ? { generateContentStream } : undefined,
      getContentGeneratorConfig: () =>
        available ? generationConfig : undefined,
    });
    const chat = new LlmChat(config, {});
    const first = await chat.sendMessageStream(
      'test-model',
      { message: 'first', config: { maxOutputTokens: 500 } },
      'first',
    );
    available = false;
    const queued = chat.sendMessageStream(
      'test-model',
      { message: 'second' },
      'second',
    );
    generationConfig = {
      authType: 'gemini',
      model: 'test-model',
      contextWindowSize: 1_000_000,
      samplingParams: { max_tokens: 123 },
    };
    available = true;
    for await (const _ of first) {
      // Drain the first send so the queued one resumes.
    }
    for await (const _ of await queued) {
      // Drain the queued send to record its request parameters.
    }
    expect(
      generateContentStream.mock.calls.map(
        (call) => call[0].config.maxOutputTokens,
      ),
    ).toEqual([500, 123]);
  });
});
