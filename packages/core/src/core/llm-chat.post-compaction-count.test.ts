/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The prompt count around compaction (#15486): the pending message is
 * counted once after compaction, and the output floor survives it. These
 * cases live beside llm-chat.test.ts with a copy of the setup they use, so
 * that file does not keep growing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponse,
  Part,
  Tool,
} from '@google/genai';

import { AuthType, type ContentGenerator } from './contentGenerator.js';

import { LlmChat, StreamEventType, type StreamEvent } from './llm-chat.js';

import {
  getPermissionContextSnapshot,
  PERMISSION_CONTEXT_METADATA,
} from './permission-context.js';
import { isLiveContext } from './live-conversation-context.js';
import { REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER } from './llm-chat-repetitive-recovery.js';

import {
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
  type Config,
} from '../config/config.js';
import { setSimulate429 } from '../utils/testUtils.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { CompressionStatus, type ChatCompressionInfo } from './turn.js';

import { ChatCompressionService } from '../services/chatCompressionService.js';
import {
  estimateContentTokens,
  estimateSystemInstructionTokens,
  estimateToolTokens,
} from '../services/tokenEstimation.js';

import { MIN_CLAMPED_OUTPUT_TOKENS } from './tokenLimits.js';
import { getAutoMemorySnapshot } from '../memory/request-context.js';

import { markApiHistoryPrompt } from '../utils/api-history-metadata.js';

import * as sideQueryModule from '../utils/sideQuery.js';

import {
  collect,
  content,
  drain,
  fnCall,
  fnResponse,
  modelChunk,
  modelText,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';
const degradeOmniMediaMock = vi.hoisted(() => vi.fn());
vi.mock('../omni/reactive-degrade.js', () => ({
  degradeOmniMediaAfterServerReject: degradeOmniMediaMock,
}));
// In-memory fs: no real file system operations during tests.
const mockFileSystem = new Map<string, string>();
vi.mock('node:fs', () => {
  const fsModule = {
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn((path: string, data: string) => {
      mockFileSystem.set(path, data);
    }),
    readFileSync: vi.fn((path: string) => {
      if (mockFileSystem.has(path)) {
        return mockFileSystem.get(path);
      }
      throw Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      });
    }),
    existsSync: vi.fn((path: string) => mockFileSystem.has(path)),
    appendFileSync: vi.fn(),
    promises: { stat: vi.fn() },
  };

  return {
    default: fsModule,
    ...fsModule,
  };
});
const { mockRetryWithBackoff } = vi.hoisted(() => ({
  mockRetryWithBackoff: vi.fn(),
}));
vi.mock('../utils/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/retry.js')>();
  return {
    ...actual,
    retryWithBackoff: mockRetryWithBackoff,
  };
});
const {
  mockLogContentRetry,
  mockLogContentRetryFailure,
  mockLogProtocolTagSanitized,
} = vi.hoisted(() => ({
  mockLogContentRetry: vi.fn(),
  mockLogContentRetryFailure: vi.fn(),
  mockLogProtocolTagSanitized: vi.fn(),
}));
vi.mock('../telemetry/loggers.js', () => ({
  logToolResultSize: vi.fn(),
  logContentRetry: mockLogContentRetry,
  logContentRetryFailure: mockLogContentRetryFailure,
  logProtocolTagSanitized: mockLogProtocolTagSanitized,
  // Real compress() logs every attempt (R3.4 integration test): no-op.
  logChatCompression: vi.fn(),
}));
vi.mock('../telemetry/uiTelemetry.js', () => ({
  uiTelemetryService: {
    setLastPromptTokenCount: vi.fn(),
    setLastCachedContentTokenCount: vi.fn(),
  },
}));
const { mockAcquireSleepInhibitor, mockSleepInhibitorRelease } = vi.hoisted(
  () => ({
    mockAcquireSleepInhibitor: vi.fn(),
    mockSleepInhibitorRelease: vi.fn(),
  }),
);
vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: mockAcquireSleepInhibitor,
}));
const { mockDebugLoggerWarn } = vi.hoisted(() => ({
  mockDebugLoggerWarn: vi.fn(),
}));
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockDebugLoggerWarn,
      error: vi.fn(),
    }),
  };
});
// LlmChat reads only `candidates[0].content.parts`, `finishReason` and
// `usageMetadata` from a chunk: the builders emit that shape.
type UsageMetadata =
  | GenerateContentResponse['usageMetadata']
  | Record<string, unknown>;
/** A chunk with a single text part. */
function textChunk(
  text: string,
  finishReason?: string,
  usageMetadata?: UsageMetadata,
): GenerateContentResponse {
  return modelChunk([{ text }], finishReason, usageMetadata);
}

/** A stream that yields `chunks` and then throws `error`. */
function streamThenThrow(
  chunks: GenerateContentResponse[],
  error: unknown,
): AsyncGenerator<GenerateContentResponse> {
  return (async function* () {
    yield* chunks;
    throw error;
  })();
}
/** A one-chunk text stream that ends with `STOP`. */
const textStream = (text = 'ok', usageMetadata?: UsageMetadata) =>
  streamOf(textChunk(text, 'STOP', usageMetadata));
/** A `ChatCompressionService.compress` result. */
function compressResult(
  compressionStatus: CompressionStatus,
  newHistory: Content[] | null = null,
  originalTokenCount = 0,
  newTokenCount = 0,
  newTokenCountIsEstimated?: boolean,
): { newHistory: Content[] | null; info: ChatCompressionInfo } {
  return {
    newHistory,
    info: {
      originalTokenCount,
      newTokenCount,
      compressionStatus,
      ...(newTokenCountIsEstimated === undefined
        ? {}
        : { newTokenCountIsEstimated }),
    },
  };
}
/** A `ContentGenerator` whose stream method is `generateContentStream`. */
function makeContentGenerator(
  generateContentStream: unknown = vi.fn(),
): ContentGenerator {
  return {
    generateContent: vi.fn(),
    generateContentStream,
    embedContent: vi.fn(),
    batchEmbedContents: vi.fn(),
  } as unknown as ContentGenerator;
}

describe('LlmChat post-compaction prompt count (#15486)', async () => {
  let mockContentGenerator: ContentGenerator;

  let chat: LlmChat;

  let mockConfig: Config;

  const config: GenerateContentConfig = {};

  beforeEach(() => {
    vi.clearAllMocks();
    mockAcquireSleepInhibitor.mockReturnValue({
      release: mockSleepInhibitorRelease,
    });
    vi.mocked(uiTelemetryService.setLastPromptTokenCount).mockClear();
    mockContentGenerator = makeContentGenerator();
    // Pass-through for tests that don't care about retry logic.
    mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
    mockConfig = {
      getTruncateToolOutputThreshold: () =>
        DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
      getTruncateToolOutputLines: () => DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
      getSessionId: () => 'test-session-id',
      getTelemetryLogPromptsEnabled: () => true,
      getUsageStatisticsEnabled: () => true,
      getDebugMode: () => false,
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: 'gemini', // Ensure this is set for fallback tests
        model: 'test-model',
      }),
      getModel: vi.fn().mockReturnValue('gemini-pro'),
      getModelRouteIdentity: vi.fn().mockReturnValue('gemini-pro@test0001'),
      setModel: vi.fn(),
      getProjectRoot: vi.fn().mockReturnValue('/test/project/root'),
      getTargetDir: vi.fn().mockReturnValue('/test/project/root'),
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/test/temp'),
      },
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn(),
      }),
      getContentGenerator: vi.fn().mockReturnValue(mockContentGenerator),
      getEffectiveInputModalities: vi.fn().mockReturnValue({ image: true }),
      getBaseLlmClient: vi.fn().mockReturnValue(undefined),
      getModelFallbacks: vi.fn().mockReturnValue([]),
      isModelAvailabilityTrackingEnabled: vi.fn().mockReturnValue(false),
      getModelAvailabilityService: vi.fn(),
      getChatCompression: vi.fn().mockReturnValue(undefined),
      getClearContextOnIdle: vi.fn().mockReturnValue({
        toolResultsThresholdMinutes: 30,
        toolResultsNumToKeep: 1,
      }),
      getAutoCompactThreshold: vi.fn().mockReturnValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDebugLogger: vi
        .fn()
        .mockReturnValue({ debug: vi.fn(), warn: vi.fn(), info: vi.fn() }),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      takePendingManualPlanExitNotice: vi.fn().mockReturnValue(undefined),
      restorePendingManualPlanExitNotice: vi.fn(),
      getFileReadCache: vi.fn().mockReturnValue({
        clear: vi.fn(),
        markAllReadsEvictedFromHistory: vi.fn(),
      }),
      getRestoreAskUserQuestion: vi.fn().mockReturnValue(false),
    } as unknown as Config;
    setSimulate429(false);
    chat = newChat();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  /** `target.sendMessageStream('test-model', { message }, promptId)`. */
  const send = (
    message: string | Part[],
    promptId: string,
    target: LlmChat = chat,
  ) => target.sendMessageStream('test-model', { message }, promptId);

  /** `send`, then collect every event the stream yields. */
  const sendCollect = async (
    message: string | Part[],
    promptId: string,
    target: LlmChat = chat,
  ) => collect(await send(message, promptId, target));

  /** `send`, then drain the stream. */
  const sendDrain = async (
    message: string | Part[],
    promptId: string,
    target: LlmChat = chat,
  ) => drain(await send(message, promptId, target));

  /** The mocked `generateContentStream`. */
  const streamMock = () =>
    vi.mocked(mockContentGenerator.generateContentStream);

  /** The request passed to the `index`th `generateContentStream` call. */
  const requestAt = (index: number) => streamMock().mock.calls[index]![0];

  /** Assert how many times `generateContentStream` was called. */
  const expectStreamCalls = (times: number) =>
    expect(mockContentGenerator.generateContentStream).toHaveBeenCalledTimes(
      times,
    );

  const summaryAck = (): Content[] => [userText('summary'), modelText('ack')];

  /** NOOP at `tokens` (0 matches the bare `compressResult(NOOP)`). */
  const noop = (tokens = 0) =>
    compressResult(CompressionStatus.NOOP, null, tokens, tokens);

  const compressed = (from: number, to: number, history = summaryAck()) =>
    compressResult(CompressionStatus.COMPRESSED, history, from, to);

  /** Resolve every `generateContentStream` call with `stream`. */
  const mockStream = (stream: AsyncGenerator<GenerateContentResponse>) =>
    vi
      .mocked(mockContentGenerator.generateContentStream)
      .mockResolvedValue(stream);

  /** Resolve successive `generateContentStream` calls with `streams` in order. */
  const mockStreamsOnce = (
    ...streams: Array<AsyncGenerator<GenerateContentResponse>>
  ) => {
    const mock = vi.mocked(mockContentGenerator.generateContentStream);
    for (const stream of streams) mock.mockResolvedValueOnce(stream);
    return mock;
  };

  /** Resolve every `compress` call with `result`. */
  const mockCompress = (result: ReturnType<typeof compressResult>) => {
    const spy = vi.spyOn(ChatCompressionService.prototype, 'compress');
    spy.mockResolvedValue(result);
    return spy;
  };

  /** Resolve successive `compress` calls with `results` in order. */
  const mockCompressOnce = (
    ...results: Array<ReturnType<typeof compressResult>>
  ) => {
    const spy = vi.spyOn(ChatCompressionService.prototype, 'compress');
    for (const result of results) spy.mockResolvedValueOnce(result);
    return spy;
  };

  /** Point `getContentGeneratorConfig` at a Gemini `test-model` plus `overrides`. */
  const mockGeneratorConfig = (
    overrides: Partial<ReturnType<Config['getContentGeneratorConfig']>> = {},
  ) =>
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      authType: AuthType.USE_GEMINI,
      model: 'test-model',
      ...overrides,
    });

  /** An `LlmChat` on `mockConfig` with optional history, recorder and config. */
  function newChat({
    history = [],
    recorder,
    chatConfig = config,
  }: {
    history?: Content[];
    recorder?: Record<string, unknown>;
    chatConfig?: GenerateContentConfig;
  } = {}) {
    return new LlmChat(
      mockConfig,
      chatConfig,
      history,
      recorder as unknown as ConstructorParameters<typeof LlmChat>[3],
      uiTelemetryService,
    );
  }

  describe('auto-compression integration', () => {
    /** The `info` payload of a COMPRESSED stream event. */
    const infoOf = (event: StreamEvent | undefined) =>
      (event as { info: ChatCompressionInfo }).info;

    const compressedEvent = (events: StreamEvent[]) =>
      events.find((event) => event.type === StreamEventType.COMPRESSED);

    /** The pre-send auto pass NOOPs; the reactive pass compresses to `history`. */
    const reactiveCompaction = (
      originalTokenCount: number,
      history = summaryAck(),
    ) =>
      mockCompressOnce(noop(), compressed(originalTokenCount, 40_000, history));

    /** One outcome per request: an Error rejects it, a stream answers it. */
    const mockRequests = (
      ...outcomes: Array<Error | AsyncGenerator<GenerateContentResponse>>
    ) => {
      for (const outcome of outcomes) {
        if (outcome instanceof Error)
          streamMock().mockRejectedValueOnce(outcome);
        else streamMock().mockResolvedValueOnce(outcome);
      }
    };

    const withBaseLlmClient = (generateText: unknown) =>
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        generateText,
      } as unknown as ReturnType<typeof mockConfig.getBaseLlmClient>);

    /** ~172K estimated tokens of inherited history. */
    const largeInheritedHistory = (): Content[] => [
      userText('x'.repeat(688_000)),
      modelText('ack'),
      userText('follow up'),
      modelText('response'),
    ];

    const snapshotReply = () => ({
      text: '<state_snapshot>compressed</state_snapshot>',
      usage: {
        promptTokenCount: 99_000,
        candidatesTokenCount: 1500,
        totalTokenCount: 100_500,
      },
    });

    function expectCompressedEvent(events: StreamEvent[]) {
      const event = compressedEvent(events);
      expect(event).toBeDefined();
      expect(infoOf(event).compressionStatus).toBe(
        CompressionStatus.COMPRESSED,
      );
    }

    it('keeps the pending message in the compaction gate input (#15486)', async () => {
      // Compression sizes the compacted count from a baseline without the
      // pending message, but its gate must still read the full effective
      // count. Here the baseline alone (165K) is below the 167K auto
      // threshold and only the pending message (10K) takes the prompt over
      // it, below the 177K hard tier: a gate that read the baseline would
      // skip a compaction this send needs.
      chat.setHistory(largeInheritedHistory());
      chat.setLastPromptTokenCount(165_000);
      const compressSpy = vi.spyOn(
        ChatCompressionService.prototype,
        'compress',
      );
      const generateText = vi.fn().mockResolvedValue(snapshotReply());
      withBaseLlmClient(generateText);
      mockStream(textStream('done'));

      const events = await sendCollect('y'.repeat(40_000), 'prompt-15486-gate');

      const opts = compressSpy.mock.calls[0][1];
      expect(opts.force).toBe(false);
      expect(opts.originalTokenCount).toBe(165_000);
      expect(opts.precomputedEffectiveTokens).toBe(175_000);
      expectCompressedEvent(events);
      expect(generateText).toHaveBeenCalledTimes(1);
    });

    it('sizes the compacted count from the history walk on a first send with no count (#15486)', async () => {
      // At count 0 both send-path estimates walk the history; the baseline
      // walks it with the pending turn's parts emptied. The 165K history is
      // below the 167K auto threshold and the 10K message takes the
      // effective count over it, below the 177K hard tier. A baseline that
      // kept the message would carry it into the compacted count, and every
      // later estimate would add it again.
      const history: Content[] = [
        userText('x'.repeat(660_000)),
        modelText('ack'),
        userText('follow up'),
        modelText('response'),
      ];
      chat.setHistory(history);
      expect(chat.getLastPromptTokenCount()).toBe(0);
      const compressSpy = vi.spyOn(
        ChatCompressionService.prototype,
        'compress',
      );
      vi.spyOn(sideQueryModule, 'runSideQuery').mockResolvedValue(
        snapshotReply() as never,
      );
      withBaseLlmClient(vi.fn());
      mockStream(textStream('done'));
      const message = 'y'.repeat(40_000);

      expectCompressedEvent(await sendCollect(message, 'prompt-15486-count-0'));

      const opts = compressSpy.mock.calls[0][1];
      expect(opts.force).toBe(false);
      expect(opts.originalTokenCount).toBe(estimateContentTokens(history));
      expect(opts.precomputedEffectiveTokens).toBe(
        estimateContentTokens([...history, userText(message)]),
      );
    });

    it.each([
      ['tool result', 'cache-sharing'],
      ['tool result', 'cold'],
      ['tool result', 'cold without usage'],
      ['text', 'cache-sharing'],
      ['text', 'cold'],
      ['text', 'cold without usage'],
    ] as const)(
      'does not count a pending %s twice after a hard-tier compaction (%s accounting, #15486)',
      async (pendingKind, route) => {
        // C1 in #15486: 64K window (auto 31K, hard 41K). The prior prompt is
        // 22,000 tokens and the pending message adds about 20K, so the send
        // crosses hard and the rescue compacts with the real service. The
        // compacted prompt fits, but a compacted count that still held the
        // pending message, plus the guard's own copy of it, came to about
        // 42K and stopped the turn with "Context is too large". Gemini takes
        // the cache-sharing request (estimated accounting); OpenAI without
        // cache control takes the cold side query, whose usage drives the
        // provider-count accounting. A cold reply that reports no usage
        // takes the estimated accounting too, where a pending message left
        // in the baseline would pass into the non-visible remainder.
        mockGeneratorConfig(
          route === 'cache-sharing'
            ? { contextWindowSize: 64_000 }
            : {
                authType: AuthType.USE_OPENAI,
                enableCacheControl: false,
                contextWindowSize: 64_000,
              },
        );
        const isToolResult = pendingKind === 'tool result';
        const pending: Part = isToolResult
          ? {
              functionResponse: {
                id: 'read-1',
                name: 'read_file',
                response: { output: 'y'.repeat(80_000) },
              },
            }
          : { text: 'y'.repeat(80_000) };
        chat.setHistory([
          userText('x'.repeat(80_000)),
          isToolResult
            ? {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'read-1',
                      name: 'read_file',
                      args: { file_path: 'big.txt' },
                    },
                  },
                ],
              }
            : modelText('ack'),
        ]);
        chat.setLastPromptTokenCount(22_000);
        // The cold request carries the history (about 20K) plus 1K of
        // directive, and a pending tool result rides along; pending text
        // does not.
        const compressionPromptTokens = isToolResult ? 41_000 : 21_000;
        const reply = {
          text: '<state_snapshot>compressed</state_snapshot>',
          usage:
            route === 'cold without usage'
              ? undefined
              : {
                  promptTokenCount: compressionPromptTokens,
                  candidatesTokenCount: 1_500,
                  totalTokenCount: compressionPromptTokens + 1_500,
                },
        };
        const coldSpy = vi
          .spyOn(sideQueryModule, 'runSideQuery')
          .mockResolvedValue(reply as never);
        const generateText = vi.fn().mockResolvedValue(reply);
        withBaseLlmClient(generateText);
        mockStream(textStream('done'));

        const events = await sendCollect([pending], 'prompt-15486-c1');

        expect(
          route === 'cache-sharing' ? generateText : coldSpy,
        ).toHaveBeenCalledTimes(1);
        expectCompressedEvent(events);
        const pendingTokens = estimateContentTokens([
          { role: 'user', parts: [pending] },
        ]);
        expect(infoOf(compressedEvent(events)).newTokenCount).toBeLessThan(
          pendingTokens,
        );
        expectStreamCalls(1);
      },
    );

    it.each([
      ['reports no usage', undefined],
      ['reports usage', 30_000],
    ] as const)(
      'keeps the pending message in the count after a compaction send whose reply %s (#15486)',
      async (_reply, promptTokenCount) => {
        // The compacted count leaves the pending message out, since this
        // send's estimates add it back. A reply without usage leaves that
        // count as the next send's base, which would then be short by the
        // message; a reply with usage replaces it. An image in the message
        // counts at the configured estimate, as in the send's other estimates.
        vi.mocked(mockConfig.getChatCompression).mockReturnValue({
          imageTokenEstimate: 3_000,
        });
        mockGeneratorConfig({ contextWindowSize: 64_000 });
        const pending: Part = {
          functionResponse: {
            id: 'read-1',
            name: 'read_file',
            response: { output: 'y'.repeat(80_000) },
          },
        };
        const image: Part = {
          inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' },
        };
        chat.setHistory([
          userText('x'.repeat(80_000)),
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'read-1',
                  name: 'read_file',
                  args: { file_path: 'big.txt' },
                },
              },
            ],
          },
        ]);
        chat.setLastPromptTokenCount(22_000);
        withBaseLlmClient(
          vi.fn().mockResolvedValue({
            text: '<state_snapshot>compressed</state_snapshot>',
          }),
        );
        mockStream(
          textStream(
            'done',
            promptTokenCount === undefined
              ? undefined
              : {
                  promptTokenCount,
                  candidatesTokenCount: 10,
                  totalTokenCount: promptTokenCount + 10,
                },
          ),
        );

        const events = await sendCollect(
          [pending, image],
          'prompt-15486-no-usage',
        );

        expectCompressedEvent(events);
        const sent = chat
          .getHistory()
          .find((entry) =>
            entry.parts?.some((part) => part.functionResponse?.id === 'read-1'),
          );
        expect(sent?.parts).toContainEqual(image);
        expect(chat.getLastPromptTokenCount()).toBe(
          promptTokenCount ??
            infoOf(compressedEvent(events)).newTokenCount +
              estimateContentTokens(
                [{ role: 'user', parts: sent!.parts }],
                3_000,
              ),
        );
      },
    );

    it('counts an image a failed compaction send left unaccounted at the configured estimate (#15486)', async () => {
      // A compaction send leaves its message out of the compacted count until
      // its reply settles the count. When that send fails, the next send's
      // baseline adds the message back, an image in it at the configured
      // estimate.
      vi.mocked(mockConfig.getChatCompression).mockReturnValue({
        imageTokenEstimate: 3_000,
      });
      mockGeneratorConfig({ contextWindowSize: 64_000 });
      const pending: Part = {
        functionResponse: {
          id: 'read-1',
          name: 'read_file',
          response: { output: 'y'.repeat(100_000) },
        },
      };
      const images: Part[] = ['aW1hZ2Ux', 'aW1hZ2Uy'].map((data) => ({
        inlineData: { mimeType: 'image/png', data },
      }));
      chat.setHistory([
        userText('x'.repeat(80_000)),
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'read-1',
                name: 'read_file',
                args: { file_path: 'big.txt' },
              },
            },
          ],
        },
      ]);
      chat.setLastPromptTokenCount(22_000);
      withBaseLlmClient(
        vi.fn().mockResolvedValue({
          text: '<state_snapshot>compressed</state_snapshot>',
        }),
      );
      mockStreamsOnce(
        streamThenThrow([], new Error('stream dropped')),
        textStream('done'),
      );

      await expect(
        sendCollect([pending, ...images], 'prompt-15486-failed'),
      ).rejects.toThrow('stream dropped');
      const left = chat
        .getHistory()
        .find((entry) =>
          entry.parts?.some((part) => part.functionResponse?.id === 'read-1'),
        );
      expect(left?.parts).toEqual(expect.arrayContaining(images));
      const compactedCount = chat.getLastPromptTokenCount();
      const compressSpy = vi.spyOn(
        ChatCompressionService.prototype,
        'compress',
      );

      await sendCollect('next', 'prompt-15486-next');

      expect(compressSpy.mock.calls[0][1].originalTokenCount).toBe(
        compactedCount +
          estimateContentTokens([{ role: 'user', parts: left!.parts }], 3_000),
      );
    });

    it.each(['without', 'with'] as const)(
      'leaves a pending tool result out of the cold compacted count %s a retained tail (#15486)',
      async (tail) => {
        // The cold formula has two branches. Without a retained tail the
        // side query carries the pending tool result, and the service
        // subtracts it from the query's input count; with one, the query
        // stops before the retained operation and carries no pending result,
        // so nothing is subtracted. Either way the compacted count is the
        // baseline (25K, pending left out) minus the summarized history
        // (10K) plus the summary (1.5K), and with a tail also the note that
        // introduces the retained operation. 64K window: the pending result
        // (about 8K) takes the 25K prompt over the 31K auto threshold.
        mockGeneratorConfig({
          authType: AuthType.USE_OPENAI,
          enableCacheControl: false,
          contextWindowSize: 64_000,
        });
        const pending = fnResponse(
          'read_file',
          { output: 'y'.repeat(32_000) },
          'read-1',
        );
        const pendingTokens = estimateContentTokens([content('user', pending)]);
        const call = content(
          'model',
          fnCall('read_file', { file_path: 'big.txt' }, 'read-1'),
        );
        const firstPrompt = userText('x'.repeat(40_000));
        const latestPrompt = userText('read the file');
        markApiHistoryPrompt(firstPrompt, 'prompt-15486-first');
        markApiHistoryPrompt(latestPrompt, 'prompt-15486-latest');
        chat.setHistory(
          tail === 'with'
            ? [firstPrompt, modelText('ack'), latestPrompt, call]
            : [firstPrompt, call],
        );
        chat.setLastPromptTokenCount(25_000);
        const summarizedHistoryTokens = 10_000;
        const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');
        coldSpy.mockResolvedValue({
          text: '<state_snapshot>compressed</state_snapshot>',
          usage: {
            promptTokenCount:
              1_000 +
              summarizedHistoryTokens +
              (tail === 'with' ? 0 : pendingTokens),
            candidatesTokenCount: 1_500,
          },
        } as never);
        mockStream(textStream('done'));

        const events = await sendCollect([pending], 'prompt-15486-tail');

        expect(coldSpy).toHaveBeenCalledTimes(1);
        const sideQueryInput = JSON.stringify(coldSpy.mock.calls[0][1]);
        expect(sideQueryInput.includes('y'.repeat(100))).toBe(
          tail === 'without',
        );
        expectCompressedEvent(events);
        const info = infoOf(compressedEvent(events));
        // Summary and acknowledgement, plus the note before a retained tail.
        expect(info.summaryPrefixLength).toBe(tail === 'with' ? 3 : 2);
        const tailNoteTokens =
          tail === 'with'
            ? estimateContentTokens(chat.getHistory().slice(2, 3))
            : 0;
        expect(info.newTokenCount).toBe(
          25_000 - summarizedHistoryTokens + 1_500 + tailNoteTokens,
        );
        // The reply reports no usage, so the count adds the tool result the
        // request carried.
        expect(chat.getLastPromptTokenCount()).toBe(
          info.newTokenCount + pendingTokens,
        );
        expectStreamCalls(1);
      },
    );

    describe('compression records that have no pending message to add (#15486)', () => {
      // Only an auto compaction ahead of a send leaves the pending message out
      // of its counts and adds it back to the record. A reactive pass runs
      // after the message is already in history, and a manual /compress has
      // none, so both record the counts the service returned.
      function chatRecordingCompressions() {
        const recordChatCompression = vi.fn();
        const target = newChat({
          recorder: { recordAssistantTurn: vi.fn(), recordChatCompression },
        });
        return { target, recordChatCompression };
      }

      it('keeps the provider count of a reactive compaction', async () => {
        const compressedHistory = [
          userText('summary'),
          modelText('ack'),
          userText('latest'),
        ];
        const { target, recordChatCompression } = chatRecordingCompressions();
        const compressSpy = reactiveCompaction(135_000, compressedHistory);
        mockRequests(
          new Error(
            "This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens.",
          ),
          textStream('answer after compact'),
        );

        await sendCollect('latest', 'prompt-15486-reactive-record', target);

        expect(compressSpy.mock.calls[1][1].pendingUserMessage).toBeUndefined();
        expect(recordChatCompression).toHaveBeenCalledTimes(1);
        const payload = recordChatCompression.mock.calls[0][0];
        expect(payload.info.originalTokenCount).toBe(135_000);
        expect(payload.info.newTokenCount).toBe(40_000);
        expect(payload.compressedHistory).toEqual(compressedHistory);
      });

      it('keeps the count of a manual compaction', async () => {
        const { target, recordChatCompression } = chatRecordingCompressions();
        target.setHistory([userText('history'), modelText('ok')]);
        target.setLastPromptTokenCount(150_000);
        const compressSpy = mockCompressOnce(compressed(150_000, 30_000));

        await target.tryCompress('prompt-15486-manual-record', true);

        expect(compressSpy.mock.calls[0][1].originalTokenCount).toBe(150_000);
        expect(compressSpy.mock.calls[0][1].pendingUserMessage).toBeUndefined();
        expect(recordChatCompression).toHaveBeenCalledTimes(1);
        const payload = recordChatCompression.mock.calls[0][0];
        expect(payload.info.originalTokenCount).toBe(150_000);
        expect(payload.info.newTokenCount).toBe(30_000);
        expect(payload.compressedHistory).toEqual(summaryAck());
      });

      it('keeps the count when the record ends with a repetitive-call continuation instead of the pending message', async () => {
        // The record counts the pending message only when its snapshot ends
        // with it; a repetitive-tool-call compaction appends its own turn.
        const { target, recordChatCompression } = chatRecordingCompressions();
        target.setHistory([userText('history'), modelText('ok')]);
        target.setLastPromptTokenCount(150_000);
        mockCompressOnce(compressed(150_000, 30_000));

        await target.tryCompress(
          'prompt-15486-repetitive-record',
          true,
          undefined,
          {
            pendingUserMessage: userText('next'),
            repetitiveToolCalls: true,
            trailingNonToolPartsAfterRepetitiveCompaction: [
              { text: 'continue' },
            ],
          },
        );

        expect(recordChatCompression).toHaveBeenCalledTimes(1);
        const payload = recordChatCompression.mock.calls[0][0];
        expect(payload.compressedHistory).toHaveLength(3);
        expect(payload.compressedHistory.at(-1)).toMatchObject({
          role: 'user',
          parts: [
            { text: 'continue' },
            { text: REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER },
          ],
        });
        expect(payload.info.newTokenCount).toBe(30_000);
      });
    });

    describe('output floor on a request rebuilt after compaction (#15486)', () => {
      // A 16K window and an estimated count of 4,805: the 20K pad alone is
      // larger than the window. Each rebuild re-clamps the output cap and
      // overwrites the first send's, so each has to keep the same floor.
      const maxOutputTokensAt = (index: number) =>
        (requestAt(index).config as { maxOutputTokens?: number })
          .maxOutputTokens;

      /** History compacted to 4,805 estimated tokens before the send. */
      async function compactedSmallWindowChat(
        ...sendCompressions: Array<ReturnType<typeof compressResult>>
      ) {
        mockGeneratorConfig({ contextWindowSize: 16_000 });
        mockCompressOnce(
          compressed(25_668, 4_805, [userText('summary'), modelText('ok')]),
          ...sendCompressions,
        );
        const target = newChat({
          history: [userText('history'), modelText('response')],
        });
        await target.tryCompress('prompt-rebuild-floor-setup', true);
        return target;
      }

      const compactedWithTurn = () => [
        userText('summary'),
        modelText('ok'),
        userText('hi'),
      ];

      it('keeps it on the send that compacts', async () => {
        mockGeneratorConfig({ contextWindowSize: 16_000 });
        mockCompressOnce(
          compressed(25_668, 4_805, [userText('summary'), modelText('ok')]),
        );
        mockStream(textStream('first send after compression'));
        const target = newChat({
          history: [userText('history'), modelText('response')],
        });

        const events = await sendCollect('hi', 'prompt-rebuild-auto', target);

        expectCompressedEvent(events);
        expect(maxOutputTokensAt(0)).toBe(MIN_CLAMPED_OUTPUT_TOKENS);
      });

      it('keeps it on the retry after a repetitive tool-call rejection', async () => {
        const target = await compactedSmallWindowChat(
          noop(4_805),
          compressed(4_805, 4_805, compactedWithTurn()),
        );
        mockRequests(
          Object.assign(
            new Error(
              '400 Repetitive tool calls detected in the conversation history.',
            ),
            { status: 400 },
          ),
          textStream('answer after compact'),
        );

        await sendCollect('hi', 'prompt-rebuild-repetitive', target);

        expect(maxOutputTokensAt(0)).toBe(MIN_CLAMPED_OUTPUT_TOKENS);
        expect(maxOutputTokensAt(1)).toBe(MIN_CLAMPED_OUTPUT_TOKENS);
      });

      it('caps it by the instructions and tools a count compacted from a walk leaves out', async () => {
        // The count was a history walk when it was compacted, so 4,805 lacks
        // the ~10,000-token system instruction and ~4,000-token tool
        // declaration this request carries. The floor stops at what the
        // request visibly sends, which fills the window instead of
        // overflowing it by the 4,000 floor.
        mockGeneratorConfig({ contextWindowSize: 16_000 });
        mockCompressOnce(
          compressed(25_668, 4_805, [userText('summary'), modelText('ok')]),
          noop(4_805),
        );
        mockStream(textStream('first send after compression'));
        const tools: Tool[] = [
          {
            functionDeclarations: [
              { name: 'lookup', description: 'd'.repeat(4_000 * 4) },
            ],
          },
        ];
        const target = newChat({
          history: [userText('history'), modelText('response')],
          chatConfig: { systemInstruction: 's'.repeat(10_000 * 4), tools },
        });
        await target.tryCompress('prompt-walk-compaction-setup', true);

        await sendDrain('hi', 'prompt-walk-compaction-floor', target);

        const request = requestAt(0) as {
          contents: Content[];
          config: GenerateContentConfig & { maxOutputTokens: number };
        };
        expect(request.config.maxOutputTokens).toBeLessThan(
          MIN_CLAMPED_OUTPUT_TOKENS,
        );
        expect(
          estimateContentTokens(request.contents) +
            estimateSystemInstructionTokens(request.config.systemInstruction) +
            estimateToolTokens(request.config.tools) +
            request.config.maxOutputTokens,
        ).toBe(16_000);
      });

      it('keeps capping it by the padded estimate on the retry after a size rejection', async () => {
        // The provider counted 17,000 where the count-based estimate said
        // about 4,805: the under-count the pad insures against, so the pad
        // still caps the floor, as before #15486.
        const target = await compactedSmallWindowChat(
          noop(4_805),
          compressed(17_000, 4_805, compactedWithTurn()),
        );
        mockRequests(
          new Error(
            "This model's maximum context length is 16000 tokens. However, your messages resulted in 17000 tokens.",
          ),
          textStream('answer after compact'),
        );

        await sendCollect('hi', 'prompt-rebuild-overflow', target);

        expect(maxOutputTokensAt(0)).toBe(MIN_CLAMPED_OUTPUT_TOKENS);
        expect(maxOutputTokensAt(1)).toBeLessThan(MIN_CLAMPED_OUTPUT_TOKENS);
      });
    });
  });

  describe('sendMessageStream hard-tier rescue', () => {
    /**
     * 200K raw window; thresholds use the FULL window (the output clamp
     * replaced the reservation): effective = 200K − 20K SUMMARY_RESERVE,
     * hard = max(180K − 3K, auto + 3K) = 177K; 176K + a message tips over.
     */
    beforeEach(() => {
      mockGeneratorConfig({ contextWindowSize: 200_000 });
    });

    function recordingChat() {
      const recordChatCompression = vi.fn();
      const target = newChat({
        recorder: { recordAssistantTurn: vi.fn(), recordChatCompression },
      });
      return { target, recordChatCompression };
    }

    const sentMaxOutputTokens = () =>
      (requestAt(0).config as { maxOutputTokens?: number }).maxOutputTokens;

    it('passes the hard-tier baseline to compression without the pending message (#15486)', async () => {
      // The service reads `originalTokenCount` as the prompt before the
      // pending message and keeps that message out of `newTokenCount` only on
      // that reading. The precomputed effective count folds the pending
      // message in, so it has to come back out here, or the compacted count
      // carries it and the next estimate adds it a second time.
      // The previous output stays in the baseline: it is part of the history
      // the summary replaces.
      chat.seedResumeTokenCounts(170_000, 500, false);
      const compressSpy = mockCompressOnce(compressed(170_500, 20_000));
      mockStream(textStream('sent'));

      await sendDrain('x'.repeat(32_000), 'prompt-15486-baseline');

      const opts = compressSpy.mock.calls[0][1];
      expect(opts.force).toBe(true);
      expect(opts.precomputedEffectiveTokens).toBe(178_500);
      expect(opts.originalTokenCount).toBe(170_500);
    });

    it('also leaves a memory snapshot sent with the pending message out of the baseline (#15486)', async () => {
      // The memory catalog changed on this send, so the effective count folds
      // a fresh snapshot in with the pending message. The post-compaction
      // estimates add both back, so the baseline must leave both out.
      mockConfig.getAutoMemoryContext = () => 'c'.repeat(4_000);
      chat.setLastPromptTokenCount(170_000);
      const compressSpy = mockCompressOnce(compressed(170_000, 20_000));
      mockStream(textStream('sent'));

      await sendDrain('x'.repeat(32_000), 'prompt-15486-memory-snapshot');

      const opts = compressSpy.mock.calls[0][1];
      expect(opts.force).toBe(true);
      expect(opts.precomputedEffectiveTokens).toBeGreaterThan(179_000);
      expect(opts.originalTokenCount).toBe(170_000);
    });

    it.each([
      // Hard tier: the record is written after the post-compaction guard.
      ['hard-tier', 170_000, 'x'.repeat(32_000), 8_000],
      // Between auto and hard: tryCompress writes the record itself.
      ['auto', 172_000, 'go', 1],
    ] as const)(
      'counts the pending message in the %s compression record that stores it (#15486)',
      async (_tier, seed, message, pendingTokens) => {
        // Resume replays the recorded snapshot, which keeps the pending
        // message after the summary, and seeds its count from the record.
        // The live counts leave that message out because the next send adds
        // it, so the record has to add it back or a resumed session starts
        // one message short.
        const { target, recordChatCompression } = recordingChat();
        target.setHistory([userText('history'), modelText('ok')]);
        target.setLastPromptTokenCount(seed);
        mockCompressOnce(compressed(seed, 20_000));
        mockStream(textStream('sent'));

        const events = await sendCollect(
          message,
          'prompt-15486-record',
          target,
        );

        expect(recordChatCompression).toHaveBeenCalledTimes(1);
        const payload = recordChatCompression.mock.calls[0][0];
        expect(payload.compressedHistory.at(-1)?.parts?.[0]?.text).toBe(
          message,
        );
        expect(payload.info.originalTokenCount).toBe(seed + pendingTokens);
        expect(payload.info.newTokenCount).toBe(20_000 + pendingTokens);
        // Only the record adds the message back at compaction. The live
        // COMPRESSED event keeps the compacted count, or this send's
        // estimates count the message twice again. The reply reports no
        // usage, so the message joins the count when the reply ends.
        const compressedEvent = events.find(
          (event) => event.type === StreamEventType.COMPRESSED,
        ) as { info: ChatCompressionInfo } | undefined;
        expect(compressedEvent?.info.newTokenCount).toBe(20_000);
        expect(target.getLastPromptTokenCount()).toBe(20_000 + pendingTokens);
      },
    );

    describe.each([
      // Hard tier: the record is written after the post-compaction guard.
      ['hard-tier', 170_000, 'x'.repeat(32_000)],
      // Between auto and hard: tryCompress writes the record itself.
      ['auto', 172_000, 'go'],
    ] as const)(
      'the %s compression record counts the pending turn as it is sent (#15486)',
      (_tier, seed, message) => {
        const isSnapshot = (part: Part) =>
          part.partMetadata?.['qwen-code:memory-catalog-snapshot'] === true;
        const isPermissionSnapshot = (part: Part) =>
          typeof part.partMetadata?.[PERMISSION_CONTEXT_METADATA] === 'string';

        /**
         * Sends `pending` through a compaction and returns the record payload
         * with the turn the request carried after it. Resume replays that
         * turn and seeds its count from the record, so the record must add
         * back exactly what the request carried.
         */
        async function compactAndSend(
          history: Content[],
          pending: Part[],
          {
            permissionContext = false,
            sessionTurn = false,
          }: { permissionContext?: boolean; sessionTurn?: boolean } = {},
        ) {
          const recordChatCompression = vi.fn();
          const target = newChat({
            recorder: {
              recordAssistantTurn: vi.fn(),
              recordChatCompression,
              recordMemoryCatalogSnapshot: vi.fn(),
              recordPermissionContextSnapshot: vi.fn(),
            },
          });
          if (permissionContext) target.enablePermissionContext();
          target.setHistory(history);
          target.setLastPromptTokenCount(seed);
          const compressSpy = mockCompressOnce(compressed(seed, 20_000));
          mockStream(textStream('sent'));

          await drain(
            await target.sendMessageStream(
              'test-model',
              { message: pending },
              'prompt-15486-record-as-sent',
              undefined,
              { isSessionTurn: sessionTurn },
            ),
          );

          expect(recordChatCompression).toHaveBeenCalledTimes(1);
          const payload = recordChatCompression.mock.calls[0][0];
          const sentTurn = (requestAt(0).contents as Content[]).at(-1)!;
          const sentTokens = estimateContentTokens([sentTurn]);
          const compressOptions = compressSpy.mock.calls[0][1];
          return { payload, sentTurn, sentTokens, target, compressOptions };
        }

        it('adds a fresh memory snapshot sent with the pending message', async () => {
          mockConfig.getAutoMemoryContext = () => 'c'.repeat(4_000);

          const { payload, sentTurn, sentTokens } = await compactAndSend(
            [userText('history'), modelText('ok')],
            [{ text: message }],
          );

          expect(sentTurn.parts?.some(isSnapshot)).toBe(true);
          expect(payload.info.newTokenCount).toBe(20_000 + sentTokens);
          expect(payload.info.originalTokenCount).toBe(seed + sentTokens);
        });

        it('adds the snapshot again when compaction drops the one in history', async () => {
          // Before compaction the catalog is already in history, so the
          // pre-compaction estimate attaches no snapshot. The summary drops
          // it, and the send after compaction attaches the catalog again.
          const catalog = 'c'.repeat(4_000);
          mockConfig.getAutoMemoryContext = () => catalog;

          const { payload, sentTurn, sentTokens } = await compactAndSend(
            [
              content('user', getAutoMemorySnapshot([], catalog)!),
              modelText('ok'),
            ],
            [{ text: message }],
          );

          expect(sentTurn.parts?.some(isSnapshot)).toBe(true);
          expect(payload.info.newTokenCount).toBe(20_000 + sentTokens);
        });

        it('leaves out a replayed snapshot the request strips, and keeps it in the record', async () => {
          mockConfig.getAutoMemoryContext = () => '';
          const replayed = getAutoMemorySnapshot([], 'r'.repeat(40_000))!;

          const { payload, sentTurn, sentTokens } = await compactAndSend(
            [userText('history'), modelText('ok')],
            [{ text: message }, replayed],
          );

          expect(sentTurn.parts?.some(isSnapshot)).toBe(false);
          expect(payload.info.newTokenCount).toBe(20_000 + sentTokens);
          // The count is corrected, not the replay: the record still stores
          // the turn as it was replayed.
          expect(payload.compressedHistory.at(-1)?.parts).toContain(replayed);
        });

        it('adds the permission snapshot the request attaches to the pending message', async () => {
          // History holds no approval mode, so the send after compaction
          // attaches the current one to the pending message (#18257).
          const { payload, sentTurn, sentTokens } = await compactAndSend(
            [userText('history'), modelText('ok')],
            [{ text: message }],
            { permissionContext: true },
          );

          expect(sentTurn.parts?.some(isPermissionSnapshot)).toBe(true);
          expect(payload.info.newTokenCount).toBe(20_000 + sentTokens);
          expect(payload.info.originalTokenCount).toBe(seed + sentTokens);
        });

        it('counts live conversation context in the estimates but not in the record', async () => {
          // The send attaches this context (#21058), so its estimates count
          // it. The transcript does not store it: a resumed session adds it
          // again, and a record that counted it would count it twice.
          mockConfig.getLiveConversationReminder = () => 'v'.repeat(4_000);

          const { payload, sentTurn, sentTokens, target, compressOptions } =
            await compactAndSend(
              [userText('history'), modelText('ok')],
              [{ text: message }],
              { sessionTurn: true },
            );

          const storedTokens = estimateContentTokens([
            {
              ...sentTurn,
              parts: sentTurn.parts?.filter((part) => !isLiveContext(part)),
            },
          ]);
          expect(sentTokens - storedTokens).toBeGreaterThanOrEqual(1_000);
          expect(compressOptions.precomputedEffectiveTokens).toBe(
            seed + sentTokens,
          );
          expect(compressOptions.originalTokenCount).toBe(seed);
          expect(payload.info.newTokenCount).toBe(20_000 + storedTokens);
          expect(payload.info.originalTokenCount).toBe(seed + storedTokens);
          // The reply reports no usage, so the whole turn joins the count.
          expect(target.getLastPromptTokenCount()).toBe(20_000 + sentTokens);
        });
      },
    );

    it('keeps the pending message out of an estimated baseline that was not precomputed (#15486)', async () => {
      // Count 0, so the baseline is a local estimate. The service's gate adds
      // the pending message to it, so the baseline itself must not.
      const history = [userText('x'.repeat(40_000)), modelText('ack')];
      chat.setHistory(history);
      const compressSpy = mockCompressOnce(noop());

      await chat.tryCompress('prompt-15486-fallback', true, undefined, {
        pendingUserMessage: userText('y'.repeat(8_000)),
      });

      expect(compressSpy.mock.calls[0][1].originalTokenCount).toBe(
        estimateContentTokens(history),
      );
    });

    it('keeps the output floor after compaction on a window smaller than the pad (#15486)', async () => {
      // 16K window, compacted to 4,805 estimated tokens. The 20K pad alone is
      // larger than the window, which drove max_tokens to 1 for a prompt
      // that fits; the floor is capped by the unpadded estimate instead.
      mockGeneratorConfig({ contextWindowSize: 16_000 });
      mockCompressOnce(
        compressed(25_668, 4_805, [userText('summary'), modelText('ok')]),
        noop(4_805),
      );
      mockStream(textStream('first send after compression'));

      const chatInstance = newChat({
        history: [userText('history'), modelText('response')],
      });
      await chatInstance.tryCompress('prompt-small-window-compression', true);
      expect(chatInstance.isLastPromptTokenCountEstimated()).toBe(true);

      await sendDrain('hi', 'prompt-small-window-clamp', chatInstance);

      expect(sentMaxOutputTokens()).toBe(MIN_CLAMPED_OUTPUT_TOKENS);
    });

    it('keeps capping the floor by the padded estimate on a fresh session (#15486)', async () => {
      // At count 0 the estimate is a history walk that misses the
      // instructions and tool definitions the pad stands for (about 18K in
      // the E2E dry-run above), so the pad still caps the floor: here
      // 32000 − (estimate + 20000) rather than the 4,000 floor.
      mockGeneratorConfig({ contextWindowSize: 32_000 });
      mockCompress(noop());
      mockStream(textStream('first send'));
      const history = [userText('x'.repeat(40_000)), modelText('ok')];
      // Before the send: the chat appends the turn to this same array.
      const estimate = estimateContentTokens([...history, userText('hi')]);
      const chatInstance = newChat({ history });

      await sendDrain('hi', 'prompt-fresh-padded-floor', chatInstance);

      expect(sentMaxOutputTokens()).toBe(32_000 - (estimate + 20_000));
      expect(sentMaxOutputTokens()).toBeLessThan(MIN_CLAMPED_OUTPUT_TOKENS);
    });
  });

  describe('output token recovery', () => {
    /** Serve `streams` to successive calls; `served.calls` counts them. */
    function serveStreams(
      ...streams: Array<AsyncGenerator<GenerateContentResponse>>
    ) {
      const served = { calls: 0 };
      streamMock().mockImplementation(async () => streams[served.calls++]!);
      return served;
    }

    const sendOn = (
      model: string,
      message: string | Part[],
      promptId: string,
      target: LlmChat = chat,
    ) => target.sendMessageStream(model, { message }, promptId);

    it('keeps the output floor on a recovery send when the walk pad exceeds a small window (#15486)', async () => {
      // 16K window: the recovery walk is padded by 20K, which alone exceeds
      // the window, so every recovery send went out with max_tokens 1. The
      // floor is capped by the unpadded estimate instead.
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 16_000,
      });
      mockCompress(noop(5_000));
      serveStreams(
        streamOf(
          textChunk('partial essay…', 'MAX_TOKENS', {
            promptTokenCount: 5_000,
            totalTokenCount: 9_000,
          }),
        ),
        textStream(' …and done.'),
      );

      chat.setLastPromptTokenCount(5_000);
      await drain(
        await sendOn('claude-sonnet-4-6', 'hi', 'prompt-recovery-small-window'),
      );

      expectStreamCalls(2);
      expect(requestAt(0).config?.maxOutputTokens).toBe(
        MIN_CLAMPED_OUTPUT_TOKENS,
      );
      expect(requestAt(1).config?.maxOutputTokens).toBe(
        MIN_CLAMPED_OUTPUT_TOKENS,
      );
    });

    it.each([
      // The check on #15486: the usage-based estimate is about 22.8K and the
      // walk about 14.5K, so the padded walk (about 34.5K) is past the
      // window and capping the floor by it gave max_tokens 1. The fresh
      // usage covers the walk and leaves about 10K, so the floor holds.
      ['leaves room', 18_000, 4_766, MIN_CLAMPED_OUTPUT_TOKENS],
      // Usage that fills the window still gets 1: the floor follows the
      // count, not the smaller unpadded walk.
      ['fills the window', 29_000, 3_766, 1],
    ] as const)(
      'caps a recovery floor on a 32K window by fresh usage that %s (#15486)',
      async (_case, promptTokenCount, outputTokenCount, expected) => {
        mockGeneratorConfig({
          model: 'claude-sonnet-4-6',
          contextWindowSize: 32_768,
        });
        mockCompress(noop(promptTokenCount));
        serveStreams(
          streamOf(
            textChunk('p'.repeat(18_000), 'MAX_TOKENS', {
              promptTokenCount,
              totalTokenCount: promptTokenCount + outputTokenCount,
            }),
          ),
          textStream(' …and done.'),
        );

        chat.setHistory([userText('x'.repeat(40_000)), modelText('ok')]);
        chat.setLastPromptTokenCount(promptTokenCount);
        await drain(
          await sendOn('claude-sonnet-4-6', 'hi', 'prompt-recovery-32k'),
        );

        expectStreamCalls(2);
        // The first reply used its whole grant and was cut there.
        expect(requestAt(0).config?.maxOutputTokens).toBe(outputTokenCount);
        expect(requestAt(1).config?.maxOutputTokens).toBe(expected);
      },
    );

    it('keeps capping a recovery floor by the padded walk when no count covers the walk (#15486)', async () => {
      // No provider count: the recovery estimate is the history walk plus the
      // pad, and the pad stands for overhead the walk cannot see, so it still
      // caps the floor. 64K window: a 10K walk leaves the first send a wide
      // grant; the ~31K partial reply then brings the padded walk within 4K
      // of the window, so the recovery gets less than the 4,000 floor.
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 64_000,
      });
      mockCompress(noop());
      serveStreams(
        streamOf(textChunk('p'.repeat(124_000), 'MAX_TOKENS')),
        textStream(' …and done.'),
      );

      chat.setHistory([userText('x'.repeat(40_000)), modelText('ok')]);
      await drain(
        await sendOn('claude-sonnet-4-6', 'hi', 'prompt-recovery-fresh'),
      );

      expectStreamCalls(2);
      expect(requestAt(0).config?.maxOutputTokens).toBeGreaterThan(
        MIN_CLAMPED_OUTPUT_TOKENS,
      );
      expect(requestAt(1).config?.maxOutputTokens).toBeLessThan(
        MIN_CLAMPED_OUTPUT_TOKENS,
      );
    });

    it('keeps capping a recovery floor by the padded walk when a positive count falls below the walk (#15486)', async () => {
      // A provider count that misses content the walk sees cannot stand in for
      // the overhead the pad covers. 16K window: the count-based estimate is
      // about 5.6K and the walk about 15.4K, so the padded walk is past the
      // window and the recovery gets 1. Capping by the count would grant
      // 4,000 and overflow the window, with no reactive recovery in the loop.
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 16_000,
      });
      mockCompress(noop(1_000));
      serveStreams(
        streamOf(
          textChunk('p'.repeat(20_000), 'MAX_TOKENS', {
            promptTokenCount: 1_000,
            totalTokenCount: 5_000,
          }),
        ),
        textStream(' …and done.'),
      );

      chat.setHistory([userText('x'.repeat(40_000)), modelText('ok')]);
      chat.setLastPromptTokenCount(1_000);
      await drain(
        await sendOn('claude-sonnet-4-6', 'hi', 'prompt-recovery-stale-count'),
      );

      expectStreamCalls(2);
      // The first send starts from the count and gets more than the floor,
      // so the recovery's ceiling does not hide which cap set its floor.
      expect(requestAt(0).config?.maxOutputTokens).toBeGreaterThan(
        MIN_CLAMPED_OUTPUT_TOKENS,
      );
      expect(requestAt(1).config?.maxOutputTokens).toBeLessThan(
        MIN_CLAMPED_OUTPUT_TOKENS,
      );
    });

    it.each([
      // The count was compacted from a history walk, so it misses the
      // instructions and tools as well as the reply.
      ['compacted from a walk', 4_805, 'summary'],
      // The count carries them, as one compacted from provider usage does,
      // and misses only the reply.
      ['compacted from provider usage', 9_500, 'z'.repeat(4_000)],
    ] as const)(
      'keeps capping a recovery floor by the padded walk when the cut reply reports no usage and the count was %s (#15486)',
      async (_case, count, summary) => {
        // 16K window, about 8,500 tokens of instructions and tools. The count
        // still exceeds the walk, so comparing the two does not show that it
        // misses the ~3,900-token reply. The loop has no overflow recovery, so
        // a 4,000 floor here would overflow the window and end the reply.
        mockGeneratorConfig({
          model: 'claude-sonnet-4-6',
          contextWindowSize: 16_000,
        });
        mockCompressOnce(
          compressed(25_668, count, [userText(summary), modelText('ok')]),
          noop(count),
        );
        serveStreams(
          streamOf(textChunk('p'.repeat(15_600), 'MAX_TOKENS')),
          textStream(' …and done.'),
        );
        const tools: Tool[] = [
          {
            functionDeclarations: [
              { name: 'lookup', description: 'd'.repeat(2_500 * 4) },
            ],
          },
        ];
        const target = newChat({
          history: [userText('history'), modelText('response')],
          chatConfig: { systemInstruction: 's'.repeat(6_000 * 4), tools },
        });
        await target.tryCompress('prompt-recovery-no-usage-setup', true);

        await drain(
          await sendOn(
            'claude-sonnet-4-6',
            'hi',
            'prompt-recovery-no-usage',
            target,
          ),
        );

        expectStreamCalls(2);
        // The first send may relax its floor: an overflow there is recovered.
        expect(requestAt(0).config?.maxOutputTokens).toBe(
          MIN_CLAMPED_OUTPUT_TOKENS,
        );
        const recovery = requestAt(1) as {
          contents: Content[];
          config: GenerateContentConfig & { maxOutputTokens: number };
        };
        expect(recovery.config.maxOutputTokens).toBe(1);
        expect(
          estimateContentTokens(recovery.contents) +
            estimateSystemInstructionTokens(recovery.config.systemInstruction) +
            estimateToolTokens(recovery.config.tools) +
            recovery.config.maxOutputTokens,
        ).toBeLessThanOrEqual(16_000);
      },
    );

    it('stops relaxing the recovery floor once a continuation reports no usage (#15486)', async () => {
      // The first reply reports usage, so the first continuation is sized from
      // it. That continuation is cut too and reports none: the count is still a
      // provider count, but it no longer covers the latest reply.
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 16_000,
      });
      mockCompress(noop(5_000));
      serveStreams(
        streamOf(
          textChunk('partial essay…', 'MAX_TOKENS', {
            promptTokenCount: 5_000,
            totalTokenCount: 9_000,
          }),
        ),
        streamOf(textChunk('q'.repeat(16_000), 'MAX_TOKENS')),
        textStream(' …and done.'),
      );

      chat.setLastPromptTokenCount(5_000);
      await drain(
        await sendOn('claude-sonnet-4-6', 'hi', 'prompt-recovery-stale-loop'),
      );

      expectStreamCalls(3);
      expect(requestAt(1).config?.maxOutputTokens).toBe(
        MIN_CLAMPED_OUTPUT_TOKENS,
      );
      expect(requestAt(2).config?.maxOutputTokens).toBe(1);
    });

    it('caps a recovery floor by the count when the count-based estimate equals the walk (#15486)', async () => {
      // The guard is inclusive. A first run measures the walk the recovery
      // sees and its recovery message; a second run reports usage that makes
      // the count-based estimate (prompt + output + 1.5 × the message) equal
      // to that walk. 32,768 window: capped by the count the floor is 4,000,
      // capped by the padded walk it would be 1.
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 32_768,
      });
      mockCompress(noop(18_000));
      const output = 4_766;
      const truncatedReply = (promptTokenCount: number) =>
        streamOf(
          textChunk('p'.repeat(20_000), 'MAX_TOKENS', {
            promptTokenCount,
            totalTokenCount: promptTokenCount + output,
          }),
        );
      const run = async (target: LlmChat) => {
        target.setHistory([userText('x'.repeat(40_000)), modelText('ok')]);
        target.setLastPromptTokenCount(18_000);
        await drain(
          await sendOn(
            'claude-sonnet-4-6',
            'hi',
            'prompt-recovery-equal',
            target,
          ),
        );
      };

      serveStreams(truncatedReply(18_000), textStream(' …and done.'));
      await run(newChat());
      expectStreamCalls(2);
      expect(requestAt(0).config?.maxOutputTokens).toBe(output);
      const recoveryContents = requestAt(1).contents as Content[];
      const walk = estimateContentTokens(recoveryContents);
      const messageTokens = Math.ceil(
        estimateContentTokens([recoveryContents.at(-1)!]) * 1.5,
      );

      serveStreams(
        truncatedReply(walk - output - messageTokens),
        textStream(' …and done.'),
      );
      await run(newChat());

      expectStreamCalls(4);
      expect(estimateContentTokens(requestAt(3).contents as Content[])).toBe(
        walk,
      );
      expect(requestAt(3).config?.maxOutputTokens).toBe(
        MIN_CLAMPED_OUTPUT_TOKENS,
      );
    });

    it.each([
      // No ceiling of its own: the recovery gets the floor.
      [undefined, MIN_CLAMPED_OUTPUT_TOKENS],
      // A caller's ceiling below the floor still bounds the recovery.
      [2_000, 2_000],
    ] as const)(
      'lets a recovery send outgrow a first grant the pad squeezed on a fresh session (ceiling %s, #15486)',
      async (ceiling, expected) => {
        // A fresh session has no count, so its first send pads the history walk
        // and a 32,768 window leaves a few hundred tokens. The truncated reply
        // brings provider usage showing about 10K free. The recovery re-clamps
        // against the window itself, so it must not also inherit that squeezed
        // first grant as its ceiling; the request's own ceiling still applies.
        mockGeneratorConfig({
          model: 'claude-sonnet-4-6',
          contextWindowSize: 32_768,
        });
        mockCompress(noop());
        // The first grant is known only once the first request is built.
        let firstGrant = 0;
        streamMock().mockImplementation(async (request) => {
          if (streamMock().mock.calls.length === 1) {
            firstGrant = request.config?.maxOutputTokens ?? 0;
            return streamOf(
              textChunk('p'.repeat(2_040), 'MAX_TOKENS', {
                promptTokenCount: 21_000,
                totalTokenCount: 21_000 + firstGrant,
              }),
            );
          }
          return textStream(' …and done.');
        });

        chat.setHistory([userText('x'.repeat(49_000)), modelText('ok')]);
        await drain(
          await chat.sendMessageStream(
            'claude-sonnet-4-6',
            {
              message: 'hi',
              ...(ceiling ? { config: { maxOutputTokens: ceiling } } : {}),
            },
            'prompt-recovery-fresh-squeeze',
          ),
        );

        expectStreamCalls(2);
        expect(firstGrant).toBeLessThan(MIN_CLAMPED_OUTPUT_TOKENS);
        expect(requestAt(1).config?.maxOutputTokens).toBe(expected);
      },
    );
  });

  describe('tryCompress (per-chat state)', () => {
    /** Mock the service at the boundary with a canned result. */
    const mockCompressionService = (result: 'compressed' | 'failed-inflated') =>
      mockCompress(
        result === 'compressed'
          ? compressResult(
              CompressionStatus.COMPRESSED,
              [userText('summary'), modelText('ok'), userText('latest')],
              1000,
              200,
              true,
            )
          : compressResult(
              CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
              null,
              1000,
              1100,
            ),
      );

    it('takes a memory snapshot out with the pending message when only the effective count is passed (#15486)', async () => {
      // A caller that passes no baseline gets the pending turn subtracted as
      // the request carries it. With a catalog the request attaches a
      // snapshot to the message, so subtracting the bare message would leave
      // the snapshot in the original count, and the compacted count would
      // carry it into every later estimate.
      const catalog = 'c'.repeat(4_000);
      mockConfig.getAutoMemoryContext = () => catalog;
      const compressSpy = mockCompressionService('compressed');
      const history = [userText('a'), modelText('b')];
      chat.setHistory(history);
      chat.seedResumeTokenCounts(5000, 0, false);
      const pending = userText('next');
      const snapshot = getAutoMemorySnapshot([...history, pending], catalog);
      expect(snapshot).toBeDefined();
      const turnTokens = estimateContentTokens([
        { ...pending, parts: [...(pending.parts ?? []), snapshot!] },
      ]);
      // The snapshot alone is about 1,000 tokens, so the readings differ.
      expect(turnTokens - estimateContentTokens([pending])).toBeGreaterThan(
        900,
      );

      await chat.tryCompress('p-fallback-memory-snapshot', true, undefined, {
        precomputedEffectiveTokens: 6200,
        pendingUserMessage: pending,
        trigger: 'auto',
      });

      expect(compressSpy.mock.calls[0][1].originalTokenCount).toBe(
        6200 - turnTokens,
      );
    });

    it('takes a permission snapshot out with the pending message when only the effective count is passed (#15486)', async () => {
      // With no approval mode in history the request attaches the current
      // one to the message (#18257), so the turn subtracted from the
      // effective count carries that snapshot too.
      const compressSpy = mockCompressionService('compressed');
      const history = [userText('a'), modelText('b')];
      chat.setHistory(history);
      chat.enablePermissionContext();
      chat.seedResumeTokenCounts(5000, 0, false);
      const pending = userText('next');
      const snapshot = getPermissionContextSnapshot(
        [...history, pending],
        mockConfig.getApprovalMode(),
      );
      expect(snapshot).toBeDefined();
      const turnTokens = estimateContentTokens([
        { ...pending, parts: [...(pending.parts ?? []), snapshot!] },
      ]);
      expect(turnTokens).toBeGreaterThan(estimateContentTokens([pending]));

      await chat.tryCompress(
        'p-fallback-permission-snapshot',
        true,
        undefined,
        {
          precomputedEffectiveTokens: 6200,
          pendingUserMessage: pending,
          trigger: 'auto',
        },
      );

      expect(compressSpy.mock.calls[0][1].originalTokenCount).toBe(
        6200 - turnTokens,
      );
    });

    it('clamps the fallback original count at zero when the pending turn exceeds the effective count (#15486)', async () => {
      const compressSpy = mockCompressionService('compressed');
      chat.setHistory([userText('a'), modelText('b')]);
      chat.seedResumeTokenCounts(5000, 0, false);

      const info = await chat.tryCompress(
        'p-precomputed-effective-clamped',
        true,
        undefined,
        {
          precomputedEffectiveTokens: 500,
          pendingUserMessage: userText('x'.repeat(4_000)),
          trigger: 'auto',
        },
      );

      // 500 − char/4 of 4,000 characters (1,000), clamped at zero; still a
      // projection, so it keeps the `~` marker.
      expect(compressSpy.mock.calls[0][1].originalTokenCount).toBe(0);
      expect(info.originalTokenCountIsEstimated).toBe(true);
    });
  });
});
