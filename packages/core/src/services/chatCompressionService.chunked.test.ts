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
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { tokenLimit } from '../core/tokenLimits.js';
import type { LlmChat } from '../core/llm-chat.js';
import type { Config } from '../config/config.js';
import * as sideQueryModule from '../utils/sideQuery.js';
import {
  CHUNK_NOTES_MAX_ATTEMPTS,
  CHUNK_NOTES_MAX_OUTPUT_TOKENS,
  CHUNK_NOTES_SYSTEM_PROMPT,
  CHUNK_NOTES_TRUNCATED_MARKER,
} from './chunked-compaction.js';

vi.mock('../telemetry/uiTelemetry.js');
vi.mock('../core/tokenLimits.js');
vi.mock('../telemetry/loggers.js');

type CompressResult = Awaited<ReturnType<ChatCompressionService['compress']>>;

/** Side-query usage; every fixture here has total = prompt + candidates. */
const usage = (promptTokenCount: number, candidatesTokenCount: number) => ({
  promptTokenCount,
  candidatesTokenCount,
  totalTokenCount: promptTokenCount + candidatesTokenCount,
});

function expectNoNewHistory(result: CompressResult, status: CompressionStatus) {
  expect(result.info.compressionStatus).toBe(status);
  expect(result.newHistory).toBeNull();
}

function expectCompressed(result: CompressResult) {
  expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  expect(result.newHistory).not.toBeNull();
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

describe('chunked compaction (chatCompression.chunkTokens)', () => {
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
      options: { systemInstruction?: unknown },
    ) =>
      String(options.systemInstruction).startsWith(CHUNK_NOTES_SYSTEM_PROMPT)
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
  });

  it('retries a notes pass that hits its cap and uses the clean retry', async () => {
    arrangeChunked(15_500);
    let notesCalls = 0;
    const spy = vi
      .spyOn(sideQueryModule, 'runSideQuery')
      .mockImplementation((async (
        _config: Config,
        options: { systemInstruction?: unknown },
      ) => {
        if (
          !String(options.systemInstruction).startsWith(
            CHUNK_NOTES_SYSTEM_PROMPT,
          )
        ) {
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

  it('keeps the single-call fallback when chunking is off', async () => {
    arrangeChunked(0);
    const spy = spyChunkedSideQuery();

    const result = await run({ force: true, originalTokenCount: 40_000 });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toEqual(
      expect.objectContaining({ model: 'test-model' }),
    );
    expect(result.info.warning).toContain('too small');
  });

  it('does not chunk when compaction runs on the main model', async () => {
    arrangeChunked(15_500, 'test-model');
    const spy = spyChunkedSideQuery();

    await run({ force: true, originalTokenCount: 40_000 });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][1].systemInstruction)).not.toContain(
      CHUNK_NOTES_SYSTEM_PROMPT,
    );
  });
});
