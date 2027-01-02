/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Content } from '@google/genai';
import { ChatCompressionService } from './chatCompressionService.js';
import type { CompressOptions } from './chatCompressionService.js';
import { CompressionStatus } from '../core/turn.js';
import { logChatCompression } from '../telemetry/loggers.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { tokenLimit } from '../core/tokenLimits.js';
import { AuthType } from '../core/contentGenerator.js';
import type { LlmChat } from '../core/llm-chat.js';
import type { Config } from '../config/config.js';
import * as sideQueryModule from '../utils/sideQuery.js';
import {
  CHUNK_NOTES_MAX_ATTEMPTS,
  CHUNK_NOTES_MAX_OUTPUT_TOKENS,
  CHUNK_NOTES_TRUNCATED_MARKER,
} from './chunked-compaction.js';

vi.mock('../telemetry/uiTelemetry.js');
vi.mock('../core/tokenLimits.js');
vi.mock('../telemetry/loggers.js');

const REPETITIVE_TOOL_CALLS_REJECTION =
  '400 Repetitive tool calls detected in the conversation history. The same ' +
  'tool call with identical name and arguments has been repeated across ' +
  'multiple consecutive rounds.';

type CompressResult = Awaited<ReturnType<ChatCompressionService['compress']>>;

/** Side-query usage; every fixture here has total = prompt + candidates. */
const usage = (promptTokenCount: number, candidatesTokenCount: number) => ({
  promptTokenCount,
  candidatesTokenCount,
  totalTokenCount: promptTokenCount + candidatesTokenCount,
});

/** A notes pass ends with the segment directive; the snapshot pass does not. */
function isNotesPass(options: unknown): boolean {
  const last = (options as { contents: Content[] }).contents.at(-1);
  return !!last?.parts?.[0]?.text?.startsWith('That was segment');
}

function expectNoNewHistory(result: CompressResult, status: CompressionStatus) {
  expect(result.info.compressionStatus).toBe(status);
  expect(result.newHistory).toBeNull();
}

function expectCompressed(result: CompressResult) {
  expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  expect(result.newHistory).not.toBeNull();
}

function expectStagedLog(attempted: boolean, used: boolean) {
  expect(logChatCompression).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ staged_attempted: attempted, staged_used: used }),
  );
}

let service: ChatCompressionService;
let mockChat: LlmChat;
let mockConfig: Config;

beforeEach(() => {
  service = new ChatCompressionService();
  mockChat = {
    getHistory: vi.fn(),
    getHistoryShallow: vi.fn((curated?: boolean) =>
      mockChat.getHistory(curated),
    ),
    appendSystemInstruction: vi.fn(),
  } as unknown as LlmChat;
  mockConfig = {
    getChatCompression: vi.fn(),
    getAutoMemoryContext: () => undefined,
    getAutoCompactThreshold: vi.fn(),
    getBaseLlmClient: vi.fn(),
    getContentGeneratorConfig: vi.fn().mockReturnValue({}),
    getHookSystem: vi.fn().mockReturnValue({ isManaged: () => false }),
    getModel: () => 'test-model',
    getCompactionModel: vi.fn(),
    getFastModel: vi.fn(),
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getApprovalMode: () => 'default',
    getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn() }),
    getTargetDir: () => '/tmp/test-workspace',
  } as unknown as Config;
  vi.mocked(tokenLimit).mockReturnValue(1000);
  vi.mocked(uiTelemetryService.getLastPromptTokenCount).mockReturnValue(500);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** compress() with this suite's defaults: unforced, telemetry token count. */
const run = (o: Partial<CompressOptions> = {}) =>
  service.compress(mockChat, {
    promptId: 'test-prompt-id',
    force: false,
    config: mockConfig,
    consecutiveFailures: 0,
    originalTokenCount:
      o.originalTokenCount ?? uiTelemetryService.getLastPromptTokenCount(),
    ...o,
  });

describe('staged compaction (#21805)', () => {
  // 12 turns of ~3K estimated tokens = ~36K. With a 50K compaction window
  // the single-call guard (36K + 20K reserve) would fall back to the main
  // model. 15.5K chunks keep a ~3.9K verbatim tail (the last turn) and
  // split the rest into [5, 5, 1] turns = 3 notes passes + snapshot.
  const bigHistory = () =>
    Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 ? 'model' : 'user',
      parts: [{ text: `turn-${i} ` + 'x'.repeat(12_000) }],
    })) as Content[];

  function arrangeChunked(chunkTokens: number, compactionModel = 'local-9b') {
    const history = bigHistory();
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockConfig.getChatCompression).mockReturnValue({
      chunkTokens,
    });
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue(compactionModel);
    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
      { id: 'local-9b', contextWindowSize: 50_000 },
    ] as never[]);
    return history;
  }

  /** Notes passes answer `notes N`; the snapshot pass answers a snapshot. */
  function spyChunkedSideQuery(notesOutputTokens = 300) {
    let notesCalls = 0;
    return vi.spyOn(sideQueryModule, 'runSideQuery').mockImplementation((async (
      _config: Config,
      options: { contents: Content[] },
    ) =>
      isNotesPass(options)
        ? {
            text: `notes ${++notesCalls}`,
            usage: usage(15_000, notesOutputTokens),
          }
        : {
            text: '<state_snapshot>final</state_snapshot>',
            usage: usage(16_000, 400),
          }) as never);
  }

  it('condenses chunk by chunk on the compaction model instead of falling back', async () => {
    const history = arrangeChunked(15_500);
    const spy = spyChunkedSideQuery();

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expectCompressed(result);
    expect(result.info.warning).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(4);
    const calls = spy.mock.calls.map(
      ([, options]) =>
        options as {
          model: string;
          contents: Content[];
          config: { maxOutputTokens: number };
        },
    );
    expect(calls.every((c) => c.model === 'local-9b')).toBe(true);
    // Notes passes: oldest first, each a whole chunk + the segment directive.
    expect(calls[0].contents.slice(0, -1)).toEqual(history.slice(0, 5));
    expect(calls[0].contents.at(-1)?.parts?.[0]?.text).toContain(
      'segment 1 of 3',
    );
    expect(calls[1].contents.slice(0, -1)).toEqual(history.slice(5, 10));
    expect(calls[2].contents.slice(0, -1)).toEqual(history.slice(10, 11));
    expect(calls[0].config.maxOutputTokens).toBe(CHUNK_NOTES_MAX_OUTPUT_TOKENS);
    // Snapshot pass: every chunk's notes, then the verbatim tail.
    const preamble = calls[3].contents[0].parts?.[0]?.text ?? '';
    expect(preamble).toContain('<segment_notes index="1">\nnotes 1');
    expect(preamble).toContain('<segment_notes index="3">\nnotes 3');
    expect(preamble).toContain('authoritative record');
    expect(calls[3].contents.slice(-2, -1)).toEqual(history.slice(11));
    expect(calls[3].contents.at(-1)?.parts?.[0]?.text).toContain(
      '<state_snapshot>',
    );
    expect(result.info.newTokenCount).toBeLessThan(40_000);
    expectStagedLog(true, true);
  });

  it('retries a notes pass that hits its cap and uses the clean retry', async () => {
    arrangeChunked(15_500);
    let notesCalls = 0;
    const spy = vi
      .spyOn(sideQueryModule, 'runSideQuery')
      .mockImplementation((async (
        _config: Config,
        options: { contents: Content[] },
      ) => {
        if (!isNotesPass(options)) {
          return {
            text: '<state_snapshot>final</state_snapshot>',
            usage: usage(16_000, 400),
          };
        }
        notesCalls++;
        // The first pass on chunk 1 loops to the cap; every other pass is clean.
        return notesCalls === 1
          ? {
              text: 'loop\n'.repeat(50),
              usage: usage(15_000, CHUNK_NOTES_MAX_OUTPUT_TOKENS),
            }
          : { text: `notes ${notesCalls}`, usage: usage(15_000, 300) };
      }) as never);

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expectCompressed(result);
    // 2 passes on chunk 1, 1 each on chunks 2-3, then the snapshot.
    expect(spy).toHaveBeenCalledTimes(5);
    const calls = spy.mock.calls.map(
      ([, options]) => options as { contents: Content[] },
    );
    const directive = (n: number) =>
      calls[n].contents.at(-1)?.parts?.[0]?.text ?? '';
    expect(directive(0)).not.toContain('previous attempt');
    expect(directive(1)).toContain('segment 1 of 3');
    expect(directive(1)).toContain('previous attempt');
    expect(directive(2)).not.toContain('previous attempt');
    const preamble = calls[4].contents[0].parts?.[0]?.text ?? '';
    expect(preamble).toContain('<segment_notes index="1">\nnotes 2');
    expect(preamble).not.toContain('loop');
  });

  it('keeps de-duplicated notes when every pass on a chunk hits its cap', async () => {
    arrangeChunked(15_500);
    const spy = spyChunkedSideQuery(CHUNK_NOTES_MAX_OUTPUT_TOKENS);

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expectCompressed(result);
    expect(spy).toHaveBeenCalledTimes(3 * CHUNK_NOTES_MAX_ATTEMPTS + 1);
    const snapshotCall = spy.mock.calls.at(-1)?.[1] as {
      contents: Content[];
    };
    expect(snapshotCall.contents[0].parts?.[0]?.text).toContain(
      CHUNK_NOTES_TRUNCATED_MARKER,
    );
  });

  it('leaves the history untouched when every pass on a chunk is empty', async () => {
    arrangeChunked(15_500);
    const spy = vi
      .spyOn(sideQueryModule, 'runSideQuery')
      .mockImplementation((async () => ({
        text: '',
        usage: usage(15_000, 0),
      })) as never);

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
    expect(spy).toHaveBeenCalledTimes(CHUNK_NOTES_MAX_ATTEMPTS);
  });

  it('falls back to the main model when staged compaction is off', async () => {
    arrangeChunked(-1);
    const spy = spyChunkedSideQuery();

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toEqual(
      expect.objectContaining({ model: 'test-model' }),
    );
    expect(result.info.warning).toContain('too small');
  });

  /** The main model is the compaction model and its window is `window`. */
  function arrangeMainRoute(window: number, chunkTokens = 0) {
    const history = arrangeChunked(chunkTokens, 'test-model');
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'test-model',
      contextWindowSize: window,
    } as unknown as ReturnType<typeof mockConfig.getContentGeneratorConfig>);
    return history;
  }

  const sentTexts = (spy: ReturnType<typeof spyChunkedSideQuery>) =>
    spy.mock.calls.flatMap(([, options]) =>
      (options as { contents: Content[] }).contents.flatMap((c) =>
        (c.parts ?? []).map((p) => p.text ?? ''),
      ),
    );

  it('stages on the main model when the history outgrows its window, e.g. after switching to a smaller model', async () => {
    // ~36K of history on a 31K window: a one-pass request cannot leave the
    // summary room, so it would otherwise truncate every text part.
    // Auto-sized 15.5K chunks: [5, 5, 1] turns + the last turn verbatim.
    const history = arrangeMainRoute(31_000);
    const spy = spyChunkedSideQuery();

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expectCompressed(result);
    expect(spy).toHaveBeenCalledTimes(4);
    const calls = spy.mock.calls.map(
      ([, options]) => options as { model: string; contents: Content[] },
    );
    expect(calls.every((c) => c.model === 'test-model')).toBe(true);
    // Nothing is cut: every notes pass sees its turns whole.
    expect(calls[0].contents.slice(0, -1)).toEqual(history.slice(0, 5));
    expect(calls[2].contents.slice(0, -1)).toEqual(history.slice(10, 11));
    expect(calls[3].contents.slice(-2, -1)).toEqual(history.slice(11));
  });

  it('keeps the one-pass reduction on the main model when staged compaction is off', async () => {
    arrangeMainRoute(30_000, -1);
    const spy = spyChunkedSideQuery();

    await run({ force: true, originalTokenCount: 40_000 });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(isNotesPass(spy.mock.calls[0][1])).toBe(false);
    // The reduced request cuts the 12K-character turns.
    expect(sentTexts(spy).some((t) => t.length > 12_000)).toBe(false);
    expect(sentTexts(spy).some((t) => t.startsWith('turn-0 xxxx'))).toBe(true);
    expect(
      sentTexts(spy).find((t) => t.startsWith('turn-0 '))!.length,
    ).toBeLessThan(12_000);
  });

  it('does not stage a history that fits the window', async () => {
    arrangeMainRoute(200_000, 15_500);
    const spy = spyChunkedSideQuery();

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expectCompressed(result);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(isNotesPass(spy.mock.calls[0][1])).toBe(false);
    expectStagedLog(false, false);
  });

  it('does not stage a DeepSeek Messages history that fits once its thought signatures are dropped', async () => {
    // ~3K tokens of visible text plus ~60K of signatures on a 40K window. The
    // route drops the signatures (#22181), so the one-pass request fits.
    vi.mocked(mockChat.getHistory).mockReturnValue(
      Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 ? 'model' : 'user',
        parts: [
          {
            text: `turn-${i} ` + 'x'.repeat(1_000),
            ...(i % 2 ? { thoughtSignature: 's'.repeat(40_000) } : {}),
          },
        ],
      })) as Content[],
    );
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'test-model',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://api.deepseek.com/anthropic',
      contextWindowSize: 40_000,
    } as unknown as ReturnType<typeof mockConfig.getContentGeneratorConfig>);
    const spy = spyChunkedSideQuery();

    const result = await run({ force: true, originalTokenCount: 63_000 });

    expectCompressed(result);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(isNotesPass(spy.mock.calls[0][1])).toBe(false);
    expectStagedLog(false, false);
  });

  it('stages instead of cutting when the server rejects a request the estimate fit', async () => {
    // The estimate fits the window, but the server counts more tokens than
    // it (dense logs): the one retry is staged, so no text part is cut.
    const history = arrangeMainRoute(200_000, 15_500);
    let onePass = 0;
    const spy = vi
      .spyOn(sideQueryModule, 'runSideQuery')
      .mockImplementation((async (
        _config: Config,
        options: { contents: Content[] },
      ) => {
        if (isNotesPass(options)) {
          return { text: 'notes', usage: usage(15_000, 300) };
        }
        if (onePass++ === 0) {
          throw new Error(
            '400 request (251774 tokens) exceeds the available context ' +
              'size (200000 tokens), try increasing it',
          );
        }
        return {
          text: '<state_snapshot>final</state_snapshot>',
          usage: usage(16_000, 400),
        };
      }) as never);

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expectCompressed(result);
    // Rejected one-pass request, three notes passes, the snapshot.
    expect(spy).toHaveBeenCalledTimes(5);
    const calls = spy.mock.calls.map(
      ([, options]) => options as { contents: Content[] },
    );
    expect(calls.slice(1, 4).every(isNotesPass)).toBe(true);
    expect(calls[1].contents.slice(0, -1)).toEqual(history.slice(0, 5));
    expect(JSON.stringify(calls[4].contents)).toContain('<segment_notes');
    expect(calls[4].contents.slice(-2, -1)).toEqual(history.slice(11));
  });

  /** The first notes pass succeeds, the second runs `onSecond`. */
  function spySecondNotesPass(onSecond: () => never) {
    let notesCalls = 0;
    return vi.spyOn(sideQueryModule, 'runSideQuery').mockImplementation((async (
      _config: Config,
      options: { contents: Content[] },
    ) => {
      if (!isNotesPass(options)) {
        return {
          text: '<state_snapshot>final</state_snapshot>',
          usage: usage(16_000, 400),
        };
      }
      if (++notesCalls === 2) onSecond();
      return { text: 'notes', usage: usage(15_000, 300) };
    }) as never);
  }

  it.each([
    [
      'context length',
      '400 request (51774 tokens) exceeds the available context size ' +
        '(31000 tokens), try increasing it',
    ],
    ['repetitive tool calls', REPETITIVE_TOOL_CALLS_REJECTION],
  ])(
    'continues on the one-pass path when a notes pass is rejected for %s',
    async (_reason, message) => {
      arrangeMainRoute(31_000);
      const spy = spySecondNotesPass(() => {
        throw Object.assign(new Error(message), { status: 400 });
      });

      const result = await run({ force: true, originalTokenCount: 40_000 });

      expectCompressed(result);
      // Two notes passes, then the one-pass request.
      expect(spy).toHaveBeenCalledTimes(3);
      expect(isNotesPass(spy.mock.calls[2][1])).toBe(false);
      expect(JSON.stringify(spy.mock.calls[2][1])).not.toContain(
        '<segment_notes',
      );
      expectStagedLog(true, false);
    },
  );

  it('fails once and leaves the history untouched when a later notes pass fails', async () => {
    arrangeMainRoute(31_000);
    const spy = spySecondNotesPass(() => {
      throw new Error('503 upstream unavailable');
    });

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expectNoNewHistory(result, CompressionStatus.COMPRESSION_FAILED_API_ERROR);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('stops without a result when cancelled between chunks', async () => {
    arrangeMainRoute(31_000);
    const controller = new AbortController();
    const spy = vi
      .spyOn(sideQueryModule, 'runSideQuery')
      .mockImplementation((async () => {
        controller.abort();
        return { text: 'notes', usage: usage(15_000, 300) };
      }) as never);

    await expect(
      run({
        force: true,
        originalTokenCount: 40_000,
        signal: controller.signal,
      }),
    ).rejects.toThrow(/abort/i);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('continues on the one-pass path when the notes are too large for the snapshot', async () => {
    arrangeMainRoute(30_000);
    // Each pass reports 300 output tokens but returns ~10K tokens of text, so
    // three notes blocks (~30K) cannot fit the 30K window with summary room.
    const spy = vi
      .spyOn(sideQueryModule, 'runSideQuery')
      .mockImplementation((async (
        _config: Config,
        options: { contents: Content[] },
      ) =>
        isNotesPass(options)
          ? { text: 'n'.repeat(40_000), usage: usage(15_000, 300) }
          : {
              text: '<state_snapshot>final</state_snapshot>',
              usage: usage(16_000, 400),
            }) as never);

    await run({ force: true, originalTokenCount: 40_000 });

    // Three notes passes, then the one-pass request (no snapshot of notes).
    expect(spy).toHaveBeenCalledTimes(4);
    const last = spy.mock.calls[3][1] as {
      systemInstruction: unknown;
      contents: Content[];
    };
    expect(isNotesPass(last)).toBe(false);
    expect(JSON.stringify(last.contents)).not.toContain('<segment_notes');
  });
});
