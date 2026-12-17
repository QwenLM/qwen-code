/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChatCompressionService,
  firePostCompact,
  COMPACT_MAX_OUTPUT_TOKENS,
  COMPACTION_BUDGET_SAFETY_MARGIN,
  computeCompactionOutputBudget,
  computeThresholds,
  isBelowCompactionWarn,
  MANUAL_COMPACTION_MAX_ATTEMPTS,
  MAX_CONSECUTIVE_FAILURES,
  MAX_HOOK_INSTRUCTIONS_CHARS,
  MIN_COMPACTION_OUTPUT_TOKENS,
  PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP,
} from './chatCompressionService.js';
import type { CompressOptions } from './chatCompressionService.js';
import type { Content, Part } from '@google/genai';
import { CompressionStatus, isCompressionFailureStatus } from '../core/turn.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { tokenLimit } from '../core/tokenLimits.js';
import { LlmChat } from '../core/llm-chat.js';
import type { ChatRecordingService } from './chatRecordingService.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type {
  BaseLlmClient,
  GenerateTextOptions,
} from '../core/baseLlmClient.js';
import { AuthType } from '../core/contentGenerator.js';
import {
  DefaultHookOutput,
  PreCompactTrigger,
  PostCompactTrigger,
} from '../hooks/types.js';
import * as sideQueryModule from '../utils/sideQuery.js';
import { isAuxiliaryRequestTiming } from '../utils/auxiliary-request-context.js';
import * as postCompactModule from './postCompactAttachments.js';
import { buildCompactionTranscriptHint } from './compaction-transcript-hint.js';
import * as slimmingModule from './compactionInputSlimming.js';
import { logChatCompression } from '../telemetry/loggers.js';
import { estimateContentTokens } from './tokenEstimation.js';
import { getAutoMemorySnapshot } from '../memory/request-context.js';
import { AUTO_MEMORY_SNAPSHOT_METADATA } from '../memory/request-context.js';
import { createUserPromptSubmitContextPart } from '../hooks/user-prompt-submit-context.js';
import { detectTurnInterruption } from '../core/turn-interruption.js';
import { markApiHistoryPrompt } from '../utils/api-history-metadata.js';
import { markTypedPrompt } from '../utils/typed-prompt.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

vi.mock('../telemetry/uiTelemetry.js');
vi.mock('../core/tokenLimits.js');
vi.mock('../telemetry/loggers.js');

/** Lines the service writes through its module-level COMPRESSION logger. */
const compressionDebugLines = vi.hoisted(() => [] as string[]);
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...original,
    createDebugLogger: (tag?: string) => {
      const logger = original.createDebugLogger(tag);
      return {
        ...logger,
        debug: (...args: unknown[]) => {
          if (tag === 'COMPRESSION') {
            compressionDebugLines.push(args.map(String).join(' '));
          }
        },
      };
    },
  };
});

type CompressResult = Awaited<ReturnType<ChatCompressionService['compress']>>;

/** Alternating user/model text turns, starting with the user. */
const turns = (...texts: string[]): Content[] =>
  texts.map((text, i) => {
    const entry = i % 2 ? modelText(text) : userText(text);
    if (entry.role === 'user') markApiHistoryPrompt(entry, `prompt-${i}`);
    return entry;
  });
/** The first `n` of the `msg1`..`msg4` turns. */
const msgs = (n = 4) => turns(...['msg1', 'msg2', 'msg3', 'msg4'].slice(0, n));
/** Side-query usage; every fixture here has total = prompt + candidates. */
const usage = (promptTokenCount: number, candidatesTokenCount: number) => ({
  promptTokenCount,
  candidatesTokenCount,
  totalTokenCount: promptTokenCount + candidatesTokenCount,
});
const resolvedFn = () => vi.fn().mockResolvedValue(undefined);
/** Stub runSideQuery to resolve `{ text, usage }`. */
const spySideQuery = (text: string, u: object) =>
  vi
    .spyOn(sideQueryModule, 'runSideQuery')
    .mockResolvedValue({ text, usage: u } as never);

function expectNoNewHistory(result: CompressResult, status: CompressionStatus) {
  expect(result.info.compressionStatus).toBe(status);
  expect(result.newHistory).toBeNull();
}

function expectCompressed(result: CompressResult) {
  expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  expect(result.newHistory).not.toBeNull();
}

/** Chat whose getHistory and getHistoryShallow share one mock. */
function fakeChat(history: Content[]): LlmChat {
  const getHistory = vi.fn().mockReturnValue(history);
  return { getHistory, getHistoryShallow: getHistory } as unknown as LlmChat;
}

/**
 * Config for the suites that build their own chat. Optional accessors the
 * service probes with `?.()` (getCompactionModel, getBackgroundTaskRegistry)
 * stay absent unless passed in `extra`; `sessionStart` adds the
 * fireSessionStartEvent stub some suites carried.
 */
function fakeConfig(
  o: {
    contextWindowSize?: number;
    hookSystem?: unknown;
    sessionStart?: boolean;
    threshold?: number;
    approvalMode?: string;
    warn?: ReturnType<typeof vi.fn>;
    extra?: Record<string, unknown>;
  } = {},
): Config {
  return {
    getChatCompression: vi.fn(),
    getAutoCompactThreshold: vi.fn().mockReturnValue(o.threshold),
    getBaseLlmClient: vi.fn(),
    getContentGeneratorConfig: vi
      .fn()
      .mockReturnValue({ contextWindowSize: o.contextWindowSize ?? 200_000 }),
    getHookSystem: vi.fn().mockReturnValue(
      o.hookSystem ?? {
        ...(o.sessionStart ? { fireSessionStartEvent: resolvedFn() } : {}),
        firePreCompactEvent: resolvedFn(),
        firePostCompactEvent: resolvedFn(),
      },
    ),
    getModel: () => 'test-model',
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getApprovalMode: () => o.approvalMode ?? 'default',
    getDebugLogger: () => ({ warn: o.warn ?? vi.fn(), debug: vi.fn() }),
    getTargetDir: () => '/tmp/test-workspace',
    ...o.extra,
  } as unknown as Config;
}

/** compress() on a fresh service: forced at 180K tokens unless overridden. */
function compressWith(
  chat: LlmChat,
  config: Config,
  o: Partial<CompressOptions> = {},
) {
  return new ChatCompressionService().compress(chat, {
    promptId: 'p',
    force: true,
    config,
    consecutiveFailures: 0,
    originalTokenCount: 180_000,
    ...o,
  });
}

/**
 * Unforced compress() of two turns (non-empty, so a passing gate reaches the
 * side-query); asserts whether the cheap-gate let it through.
 */
async function expectGate(
  fires: boolean,
  contextWindowSize: number,
  originalTokenCount: number,
  o: {
    summary?: [string, object];
    threshold?: number;
    pendingUserMessage?: Content;
  } = {},
) {
  const { summary = ['s', {}], threshold, ...extra } = o;
  const spy = spySideQuery(...summary);
  const result = await compressWith(
    fakeChat(msgs(2)),
    fakeConfig({ contextWindowSize, sessionStart: true, threshold }),
    { force: false, originalTokenCount, ...extra },
  );
  if (fires) {
    expect(spy).toHaveBeenCalled();
    expect(result.info.compressionStatus).not.toBe(CompressionStatus.NOOP);
  } else {
    expect(spy).not.toHaveBeenCalled();
    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
  }
}

const SNAPSHOT_SUMMARY: [string, object] = [
  '<state_snapshot>summary</state_snapshot>',
  usage(1000, 500),
];

const REQUEST_ONLY_CATALOG = 'request-only managed-memory catalog';

describe('ChatCompressionService', () => {
  let service: ChatCompressionService;
  let mockChat: LlmChat;
  let mockConfig: Config;
  const mockPromptId = 'test-prompt-id';
  let mockGetHookSystem: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    service = new ChatCompressionService();
    mockChat = {
      getHistory: vi.fn(),
      getHistoryShallow: vi.fn((curated?: boolean) =>
        mockChat.getHistory(curated),
      ),
      appendSystemInstruction: vi.fn(),
    } as unknown as LlmChat;
    mockGetHookSystem = vi.fn().mockReturnValue({ isManaged: () => false });
    mockConfig = {
      getChatCompression: vi.fn(),
      getAutoMemoryContext: () => REQUEST_ONLY_CATALOG,
      getAutoCompactThreshold: vi.fn(),
      getBaseLlmClient: vi.fn(),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getHookSystem: mockGetHookSystem,
      getModel: () => 'test-model',
      getCompactionModel: vi.fn(),
      getFastModel: vi.fn(),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getApprovalMode: () => 'default',
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
      }),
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
      promptId: mockPromptId,
      force: false,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount:
        o.originalTokenCount ?? uiTelemetryService.getLastPromptTokenCount(),
      ...o,
    });

  function setWindow(contextWindowSize: number) {
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'gemini-pro',
      contextWindowSize,
    } as unknown as ReturnType<typeof mockConfig.getContentGeneratorConfig>);
  }

  /** Point getBaseLlmClient at a generateText resolving `{ text, usage }`. */
  function mockGenerate(text: string, u?: object) {
    const generateText = vi.fn().mockResolvedValue({ text, usage: u });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);
    return generateText;
  }

  /** Seed the history and telemetry token count (and window, if given). */
  function arrange(history: Content[], tokens: number, window?: number) {
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(uiTelemetryService.getLastPromptTokenCount).mockReturnValue(
      tokens,
    );
    if (window !== undefined) setWindow(window);
  }

  /** Forced run: newTokenCount = 100 - (1100 - 1000) + 50 = 50 <= 100. */
  function arrangeForced(text = 'Summary') {
    arrange(msgs(), 100);
    return mockGenerate(text, usage(1100, 50));
  }

  /**
   * Auto-run fixture: newTokenCount = 28000 - (1600 - 1000) + 50 = 27450.
   * A realistic 32K window: a 1000-token window floors the side-query output
   * budget to 1 (issue #7960 clamp), and the truncation guard rightly rejects
   * any output at a 1-token cap. 32K keeps the budget at the 20K ceiling.
   */
  function arrangeAuto(text = 'Summary') {
    arrange(msgs(), 28_000, 32_000);
    return mockGenerate(text, usage(1600, 50));
  }

  /** Replace the debug logger; returns its warn/debug spies. */
  function stubLogger() {
    const logger = { warn: vi.fn(), debug: vi.fn() };
    (
      mockConfig as unknown as { getDebugLogger: () => typeof logger }
    ).getDebugLogger = () => logger;
    return logger;
  }

  it('should return NOOP if history is empty', async () => {
    vi.mocked(mockChat.getHistory).mockReturnValue([]);
    expectNoNewHistory(await run(), CompressionStatus.NOOP);
  });

  it('should return NOOP when consecutiveFailures has hit the breaker and not forced', async () => {
    // A non-zero originalTokenCount proves the breaker-NOOP path forwards it
    // rather than zeroing the field (R4-1). Telemetry consumers rely on this
    // to tell "breaker tripped at N tokens" from "empty session".
    arrange(turns('hi'), 120_000);
    const result = await run({ consecutiveFailures: MAX_CONSECUTIVE_FAILURES });
    expectNoNewHistory(result, CompressionStatus.NOOP);
    expect(result.info.originalTokenCount).toBe(120_000);
    expect(result.info.newTokenCount).toBe(120_000);
  });

  it('falls through when consecutiveFailures is below the breaker threshold', async () => {
    // At MAX-1 the breaker must NOT trip; force=true bypasses the token check.
    // Reaching chat.getHistory(true) (the curated-history clone after the
    // cheap-gate) proves we fell through: a tripped breaker returns first.
    vi.mocked(mockChat.getHistory).mockReturnValue(turns('hi'));
    await run({
      force: true,
      consecutiveFailures: MAX_CONSECUTIVE_FAILURES - 1,
    });
    expect(mockChat.getHistory).toHaveBeenCalledWith(true);
  });

  it('trips the circuit breaker only when consecutiveFailures has reached MAX_CONSECUTIVE_FAILURES', async () => {
    vi.mocked(mockChat.getHistory).mockReturnValue(turns('hi'));
    // At exactly MAX (unforced) -> NOOP at cheap-gate.
    const tripped = await run({
      consecutiveFailures: MAX_CONSECUTIVE_FAILURES,
    });
    expect(tripped.info.compressionStatus).toBe(CompressionStatus.NOOP);

    // force=true bypasses the breaker even when tripped and reaches the
    // curated-history clone.
    vi.mocked(mockChat.getHistory).mockClear();
    vi.mocked(mockChat.getHistory).mockReturnValue(turns('hi'));
    await run({ force: true, consecutiveFailures: MAX_CONSECUTIVE_FAILURES });
    expect(mockChat.getHistory).toHaveBeenCalledWith(true);
  });

  it('should return NOOP if under token threshold and not forced', async () => {
    // Default 0.85; window 1000 is degenerate → auto = 850. 600 < 850, so NOOP.
    arrange(turns('hi'), 600);
    expectNoNewHistory(await run(), CompressionStatus.NOOP);
  });

  it('#13004: drops a parked memory-extraction snapshot when the shrink is decided', async () => {
    const invalidatePendingExtract = vi.fn();
    Object.assign(mockConfig, {
      getMemoryManager: () => ({ invalidatePendingExtract }),
      getSessionId: () => 'sess-compact',
    });
    arrangeAuto();
    expectCompressed(await run());
    expect(invalidatePendingExtract).toHaveBeenCalledWith(
      'sess-compact',
      mockConfig,
    );
  });

  // Regression (#13004 R18-3): `compress()` runs per chat, while the cadence
  // entry is per session. A forked chat shares the session's Config instance,
  // so its own shrink must not drop a snapshot cut from the session's history.
  it('#13004: keeps the parked snapshot when a forked chat compacts', async () => {
    const invalidatePendingExtract = vi.fn();
    Object.assign(mockConfig, {
      getMemoryManager: () => ({ invalidatePendingExtract }),
      getSessionId: () => 'sess-compact',
    });
    mockChat.isForkedChat = true;
    arrangeAuto();
    expectCompressed(await run());
    expect(invalidatePendingExtract).not.toHaveBeenCalled();
  });

  it('#13004: keeps the parked memory-extraction snapshot when nothing shrinks', async () => {
    const invalidatePendingExtract = vi.fn();
    Object.assign(mockConfig, {
      getMemoryManager: () => ({ invalidatePendingExtract }),
      getSessionId: () => 'sess-compact',
    });
    arrange(turns('hi'), 600);
    expectNoNewHistory(await run(), CompressionStatus.NOOP);
    expect(invalidatePendingExtract).not.toHaveBeenCalled();
  });

  describe('screenshot-overflow trigger', () => {
    const SCREENSHOT_ENV = [
      'QWEN_COMPACT_SCREENSHOT_TRIGGER',
      'QWEN_COMPACT_SCREENSHOT_THRESHOLD',
      'QWEN_COMPACT_MAX_RECENT_FILES',
      'QWEN_COMPACT_MAX_RECENT_IMAGES',
    ];
    beforeEach(() => {
      for (const k of SCREENSHOT_ENV) delete process.env[k];
    });
    afterEach(() => {
      for (const k of SCREENSHOT_ENV) delete process.env[k];
    });

    // 4-entry history whose single tool result nests `imageCount`
    // screenshots inside functionResponse.parts (the real shape from
    // coreToolScheduler.convertToFunctionResponse).
    function historyWithToolImages(imageCount: number): Content[] {
      const imageParts = Array.from({ length: imageCount }, (_, i) => ({
        inlineData: { mimeType: 'image/png', data: `shot${i}` },
      }));
      return [
        userText('take screenshots'),
        content(
          'model',
          fnCall('mcp__node-repl__node_repl', { app: 'Safari' }),
        ),
        content('user', {
          functionResponse: {
            name: 'mcp__node-repl__node_repl',
            response: { output: '' },
            parts: imageParts,
          } as unknown as NonNullable<
            Content['parts']
          >[number]['functionResponse'],
        }),
        modelText('captured'),
      ];
    }

    // Unforced run at 50K tokens on a 128K window (auto ≈ 95K): the token gate
    // alone would NOOP, so only the screenshot trigger can force compression.
    async function runWithImages(
      imageCount: number,
      enableScreenshotTrigger: boolean,
      screenshotTriggerThreshold: number,
    ) {
      vi.mocked(mockChat.getHistory).mockReturnValue(
        historyWithToolImages(imageCount),
      );
      vi.mocked(mockConfig.getChatCompression).mockReturnValue({
        enableScreenshotTrigger,
        screenshotTriggerThreshold,
      } as ReturnType<typeof mockConfig.getChatCompression>);
      setWindow(128_000);
      const generateText = mockGenerate('Summary', usage(49_000, 1_500));
      return {
        generateText,
        result: await run({ originalTokenCount: 50_000 }),
      };
    }

    it('fires compaction when tool-image count reaches the threshold, even below the token threshold', async () => {
      const { generateText, result } = await runWithImages(3, true, 3);
      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(generateText).toHaveBeenCalled();
      // Compression streams so a slow inference keeps the HTTP connection
      // alive behind a BFF gateway whose proxy_read_timeout would otherwise
      // kill the non-streaming request (issue #5861).
      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({ stream: true }),
      );
      // image_overflow (not token_limit) keeps the UI notice accurate when
      // it fired below the token threshold.
      expect(result.info.triggerReason).toBe('image_overflow');
    });

    it('does NOT fire when the trigger is disabled (NOOP below token threshold despite many images)', async () => {
      const { generateText, result } = await runWithImages(20, false, 3);
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(generateText).not.toHaveBeenCalled();
    });

    it('does NOT fire when tool-image count is below the threshold', async () => {
      const { generateText, result } = await runWithImages(2, true, 50);
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(generateText).not.toHaveBeenCalled();
    });

    it('reads threshold + enable flag from QWEN_COMPACT_* env over settings', async () => {
      // Settings would NOT trigger (threshold 50); env lowers it to 4 and
      // force-enables, so the env values must win.
      process.env['QWEN_COMPACT_SCREENSHOT_TRIGGER'] = 'true';
      process.env['QWEN_COMPACT_SCREENSHOT_THRESHOLD'] = '4';
      const { generateText, result } = await runWithImages(4, false, 50);
      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(generateText).toHaveBeenCalled();
      // image_overflow, not token_limit (see above).
      expect(result.info.triggerReason).toBe('image_overflow');
    });
  });

  it('treats an all-<analysis> summary as empty (no [Summary unavailable] silent success)', async () => {
    // The side-query returns ONLY an <analysis> block (no <state_snapshot>):
    // the raw body is non-empty but strips to nothing. isSummaryEmpty must
    // check the STRIPPED summary so this takes the FAILED_EMPTY path instead
    // of "succeeding" with `[Summary unavailable]` as the agent's only context.
    vi.mocked(mockChat.getHistory).mockReturnValue(
      turns('do the thing', 'working', 'continue', 'more'),
    );
    mockGenerate(
      '<analysis>thinking, but I never produced a state_snapshot</analysis>',
      usage(49_000, 200),
    );
    expectNoNewHistory(
      await run({ force: true, originalTokenCount: 100_000 }),
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
  });

  it('manual /compress strips a trailing orphaned functionCall from the post-compact history', async () => {
    // History ends with model+functionCall and NO functionResponse (an
    // interrupted tool call). Manual /compress has no pending response, so
    // keeping it would emit model[fc] then the next user text turn → API 400.
    vi.mocked(mockChat.getHistory).mockReturnValue([
      userText('read the file'),
      content('model', fnCall('read_file', { file_path: '/x.ts' })),
    ]);
    mockGenerate(
      '<state_snapshot><primary_request_and_intent>read</primary_request_and_intent></state_snapshot>',
      usage(49_000, 1_500),
    );

    // force → compactTrigger 'manual'
    const result = await run({ force: true, originalTokenCount: 100_000 });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    const last = result.newHistory!.at(-1)!;
    const lastIsOrphanFc =
      last.role === 'model' && (last.parts ?? []).some((p) => !!p.functionCall);
    expect(lastIsOrphanFc).toBe(false);
  });

  it('degrades to summary+ack (folding trailing fc) when composePostCompactHistory throws', async () => {
    // A restoration-assembly throw must NOT escape to sendMessageStream
    // (which would crash the turn AND bypass the COMPRESSION_FAILED breaker).
    // It degrades to a valid post-compact history; an auto-compaction trailing
    // functionCall is folded into the ack so a pending functionResponse keeps
    // its match (and the trailing turn's text is dropped, per the composer).
    vi.mocked(mockChat.getHistory).mockReturnValue([
      ...turns('go', 'thinking', 'go on'),
      content(
        'model',
        { text: 'let me read it' },
        fnCall('read_file', { file_path: '/x.ts' }),
      ),
    ]);
    mockGenerate(
      '<state_snapshot><primary_request_and_intent>x</primary_request_and_intent></state_snapshot>',
      usage(49_000, 1_500),
    );
    const composeSpy = vi
      .spyOn(postCompactModule, 'composePostCompactHistory')
      .mockRejectedValue(new Error('EACCES: simulated disk failure'));

    const result = await run({
      force: true,
      trigger: 'auto', // keep the trailing fc (manual would strip it)
      originalTokenCount: 100_000,
      getExistingTranscriptPath: async () => '/project/chat.jsonl',
    });

    expect(composeSpy).toHaveBeenCalled();
    // Degraded success — not an escape, not a compression failure.
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory?.[0].parts?.[0].text).toContain(
      buildCompactionTranscriptHint('/project/chat.jsonl'),
    );
    const last = result.newHistory![result.newHistory!.length - 1];
    expect(last.role).toBe('model');
    expect(last.parts?.some((p) => p.text)).toBe(true); // ack text
    expect(last.parts?.some((p) => !!p.functionCall)).toBe(true); // folded fc
    const ackText = (last.parts ?? [])
      .map((p) => (p as { text?: string }).text ?? '')
      .join(' ');
    expect(ackText).not.toContain('let me read it'); // trailing text dropped
  });

  it('silently ignores the deprecated chatCompression.contextPercentageThreshold = 0 (no longer disables compaction)', async () => {
    // Pre-PR #4168, contextPercentageThreshold = 0 NOOPed compress() at the
    // cheap-gate. The field was removed from ChatCompressionSettings; stale
    // settings.json values must be ignored without suppressing the gate, so
    // drive the unforced path above auto and verify the side-query fires.
    // 128K window → auto = 0.85 × 128K ≈ 108.8K; originalTokenCount 110K crosses.
    arrange(msgs(), 110_000, 128_000);
    // Cast: the deprecated field is no longer in ChatCompressionSettings.
    vi.mocked(mockConfig.getChatCompression).mockReturnValue({
      contextPercentageThreshold: 0,
    } as unknown as ReturnType<typeof mockConfig.getChatCompression>);
    // Realistic usage so the inflation guard doesn't fire:
    //   newTokens = max(0, 100000 - (99000 - 1000) + 1500) = 3500 → COMPRESSED
    const generateText = mockGenerate('Summary', usage(99_000, 1500));

    const result = await run();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(generateText).toHaveBeenCalled();
    // Crossed the token threshold (not the screenshot trigger) → token_limit.
    expect(result.info.triggerReason).toBe('token_limit');
  });

  it('should compress if over token threshold', async () => {
    const generateText = arrangeAuto();

    const result = await run();

    expectCompressed(result);
    // The retained operation was never subtracted; only new temporal context is added.
    const reminderTokens = Math.ceil(
      result.newHistory![2].parts!.at(-1)!.text!.length / 4,
    );
    expect(result.info.newTokenCount).toBe(27_450 + reminderTokens);
    // postProcessSummary appends the resume trailer to the summary body,
    // so it's "Summary\n\n<trailer>" rather than a strict equality.
    expect(result.newHistory![0].parts![0].text).toContain('Summary');
    expect(generateText).toHaveBeenCalled();
    expect(mockGetHookSystem).toHaveBeenCalled();
  });

  it('does not deep-clone full history while compressing', async () => {
    vi.mocked(mockChat.getHistory).mockImplementation(() => {
      throw new Error('getHistory should not be called by compression');
    });
    vi.mocked(mockChat.getHistoryShallow).mockReturnValue([
      userText('review this PR'),
      content('model', fnCall('read_file', { path: 'large.ts' }, 'read-1')),
      content(
        'user',
        fnResponse('read_file', { output: 'x'.repeat(1024 * 1024) }, 'read-1'),
      ),
      modelText('analysis'),
    ]);
    // The window must comfortably exceed the ~256K-token estimate of the 1MB
    // tool output, or the issue-#7960 clamp floors the output budget to 1 and
    // the truncation guard rejects the summary.
    setWindow(1_000_000);
    vi.mocked(uiTelemetryService.getLastPromptTokenCount).mockReturnValue(
      900_000,
    );
    mockGenerate('Summary', usage(1600, 50));

    const result = await run();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(mockChat.getHistory).not.toHaveBeenCalled();
    expect(mockChat.getHistoryShallow).toHaveBeenCalledWith(true);
  });

  it('should force compress even if under threshold', async () => {
    arrangeForced();
    expectCompressed(await run({ force: true }));
  });

  it('does not append SessionStart additionalContext after successful compression', async () => {
    const generateText = arrangeForced();
    await run({ force: true });
    expect(generateText).toHaveBeenCalled();
  });

  it('keeps the request-only memory catalog out of the compaction side query', async () => {
    const generateText = arrangeForced();

    await run({ force: true });

    expect(generateText).toHaveBeenCalledTimes(1);
    const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
    expect(JSON.stringify(request.contents)).not.toContain(
      REQUEST_ONLY_CATALOG,
    );
  });

  it('passes abort signal to summary generation', async () => {
    const abortController = new AbortController();
    const generateText = arrangeForced();

    await run({ force: true, signal: abortController.signal });

    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: abortController.signal }),
    );
  });

  /** Forced run at 100 tokens; returns the side-query contents, serialized. */
  async function sideQueryContents(
    history: Content[],
    o: Partial<CompressOptions> = {},
  ) {
    arrange(history, 100);
    const generateText = mockGenerate('Summary', usage(200, 50));
    await run({ force: true, ...o });
    const call = generateText.mock.calls[0]?.[0] as { contents: Content[] };
    expect(call).toBeDefined();
    return JSON.stringify(call.contents);
  }

  /** A model-side run_shell_command result carrying `output`. */
  const shellHistory = (output: string): Content[] => [
    userText('context msg'),
    content('model', fnResponse('run_shell_command', { output }, 'tool-1')),
    ...turns('final fresh user message', 'final model reply'),
  ];

  it('strips inline media from side-query contents during compaction', async () => {
    // Wire-up test: a real compaction should call slimCompactionInput
    // before runSideQuery, so the base64 payload never reaches the
    // summary model.
    const serialized = await sideQueryContents([
      content(
        'user',
        { text: 'context msg' },
        { inlineData: { mimeType: 'image/png', data: 'AAAA'.repeat(2000) } },
      ),
      modelText('ack'),
      ...turns('final fresh user message', 'final model reply'),
    ]);
    expect(serialized).not.toContain('AAAAAAAA'); // no base64 bytes leaked
    expect(serialized).toContain('[image: image/png]'); // placeholder present
  });

  it('truncates oversized tool-result text in the side-query when the compaction is payload-overflow driven (#10380)', async () => {
    // The side-query travels through the same byte-limited gateway that
    // rejected the main request with a 413, so its tool-result payloads
    // must be trimmed instead of shipped verbatim.
    const serialized = await sideQueryContents(
      shellHistory('O'.repeat(50_000)),
      { requestPayloadTooLarge: true },
    );
    expect(serialized).not.toContain(
      'O'.repeat(PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP + 1),
    );
    expect(serialized).toContain('[...truncated for compaction]');
  });

  it('does not account payload-overflow compaction from slimmed side-query usage (#10380)', async () => {
    arrange(shellHistory('O'.repeat(50_000)), 100);
    mockGenerate('Summary', usage(2_000, 50));

    const result = await run({ force: true, requestPayloadTooLarge: true });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCount).toBeGreaterThan(0);
  });

  it('reports payload_overflow as the trigger reason for 413-driven compactions (#10380)', async () => {
    // 413 recoveries fire BELOW the token threshold; reporting 'token_limit'
    // makes the CLI notice claim a token overflow that never happened and
    // pollutes the recorded payload (#10380). A real 413 payload carries a
    // large visible history; the estimate-based accounting only reports a
    // reduction when that history out-sizes the post-compact visible content.
    arrange(
      turns(
        `context msg ${'X'.repeat(60_000)}`,
        'ack',
        'final fresh user message',
        'final model reply',
      ),
      90_000,
    );
    // Small output keeps the summary well below the visible-history estimate
    // so the compression reports a reduction.
    mockGenerate('Summary', usage(90_000, 50));

    const result = await run({ force: true, requestPayloadTooLarge: true });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.triggerReason).toBe('payload_overflow');
  });

  it('keeps tool-result text intact in the side-query for token-driven compactions (#10380)', async () => {
    const hugeOutput = 'O'.repeat(50_000);
    expect(await sideQueryContents(shellHistory(hugeOutput))).toContain(
      hugeOutput,
    );
  });

  it('passes getCompactionModel to runSideQuery for compression', async () => {
    // Compression passes config.getCompactionModel?.() to runSideQuery so it
    // uses the compaction model (falling back to the main model) instead of
    // the expensive main model, reducing cost.
    // See https://github.com/QwenLM/qwen-code/issues/5956
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue(
      'compaction-model-v1',
    );
    const generateText = arrangeForced();

    await run({ force: true });

    // Thinking is intentionally disabled (per-provider budget semantics are
    // inconsistent) and the output is hard-capped by COMPACT_MAX_OUTPUT_TOKENS
    // so subsequent threshold math has a predictable reserve. Manual /compress
    // gets bounded retries so transient throttling (429/5xx) can recover.
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'compaction-model-v1',
        maxAttempts: MANUAL_COMPACTION_MAX_ATTEMPTS,
        boundedRetries: true,
        config: expect.objectContaining({
          thinkingConfig: { includeThoughts: false },
          maxOutputTokens: 20_000,
        }),
      }),
    );
  });

  // Forced run with getCompactionModel -> `compactionModel` (configured at
  // `window` tokens, if given); asserts the side-query used `model`.
  async function expectSideQueryModel(
    model: string,
    compactionModel?: string,
    window?: number,
  ) {
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue(compactionModel);
    if (window !== undefined) {
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
        { id: compactionModel, contextWindowSize: window },
      ] as never[]);
    }
    const generateText = arrangeForced();
    const result = await run({ force: true, originalTokenCount: 100 });
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({ model }),
    );
    return result;
  }

  it('falls back to the main model when compactionModel is not set', async () => {
    // getCompactionModel() returns undefined when compactionModel is unset;
    // the service coalesces to config.getModel() via ?? fallback
    await expectSideQueryModel('test-model', undefined);
  });

  it('falls back to the main model when the compaction model context window is too small', async () => {
    const result = await expectSideQueryModel('test-model', 'small-model', 1);
    expect(result.info.warning).toBeDefined();
    expect(result.info.warning).toContain('too small');
  });

  it('uses the compaction model when its context window is large enough', async () => {
    const result = await expectSideQueryModel(
      'big-model',
      'big-model',
      200_000,
    );
    expect(result.info.warning).toBeUndefined();
  });

  it("measures the pinned endpoint's window for a same-id compaction pin (#12760)", async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'msg1' }] },
      { role: 'model', parts: [{ text: 'msg2' }] },
      { role: 'user', parts: [{ text: 'msg3' }] },
      { role: 'model', parts: [{ text: 'msg4' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(uiTelemetryService.getLastPromptTokenCount).mockReturnValue(100);
    vi.mocked(tokenLimit).mockReturnValue(1000);
    // Two same-id openai entries; the picker pinned the second (free-quota)
    // endpoint, and getCompactionModel re-attaches its *declared* baseUrl.
    // The guard must measure the pinned entry's 16k window, not the first
    // same-id row's 131k — otherwise the compression is routed to an
    // endpoint whose window the payload exceeds.
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue(
      'openai:shared\0https://free-quota.example.com/v1',
    );
    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
      {
        id: 'shared',
        registryBaseUrl: 'https://token-plan.example.com/v1',
        contextWindowSize: 131_072,
      },
      {
        id: 'shared',
        registryBaseUrl: 'https://free-quota.example.com/v1',
        contextWindowSize: 16_384,
      },
    ] as never[]);

    const mockGenerateText = vi.fn().mockResolvedValue({
      text: 'Summary',
      usage: {
        promptTokenCount: 1100,
        candidatesTokenCount: 50,
        totalTokenCount: 1150,
      },
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText: mockGenerateText,
    } as unknown as BaseLlmClient);

    const result = await service.compress(mockChat, {
      promptId: mockPromptId,
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount: 100,
    });

    // COMPACT_MAX_OUTPUT_TOKENS (20k) alone exceeds the pinned 16k window.
    expect(result.info.warning).toBeDefined();
    expect(result.info.warning).toContain('too small');
    expect(result.info.warning).toContain('16,384');
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'test-model',
      }),
    );
  });

  it('coalesces to the main model (not fastModel) when getCompactionModel returns undefined', async () => {
    vi.mocked(mockConfig.getFastModel).mockReturnValue('fast-model-v1');
    // Must use the main model, NOT the fast model
    await expectSideQueryModel('test-model', undefined);
  });

  it('skips the guard when no explicit compaction model is configured', async () => {
    // getCompactionModel returns the main model (no override configured);
    // even with a tiny window the guard must NOT fire for the main model.
    const result = await expectSideQueryModel('test-model', 'test-model', 1);
    // No warning — guard was skipped for the main model
    expect(result.info.warning).toBeUndefined();
  });

  it('should return FAILED if new token count is inflated', async () => {
    arrange(msgs(2), 10);
    mockGenerate('Summary', usage(1, 20));
    expectNoNewHistory(
      await run({ force: true }),
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    );
  });

  it('should use estimated token count if usage metadata is missing', async () => {
    const largeMessage = 'x'.repeat(4_000);
    arrange(turns(...Array<string>(4).fill(largeMessage)), 5_000, 12_000);
    const { debug } = stubLogger();
    // Well-formed snapshot: the clamped budget + local-estimate path gates
    // acceptance on snapshot well-formedness, so the summary must carry the
    // closed tag the compression directive requires. `usage: undefined`:
    // some OpenAI-compatible providers (for example MiniMax-2.7) may omit
    // usage on the compression side-query even when they return a summary.
    mockGenerate('<state_snapshot>Summary</state_snapshot>', undefined);

    const result = await run({ force: true });

    expectCompressed(result);
    expect(result.info.originalTokenCount).toBe(5_000);
    expect(result.info.newTokenCount).toBe(
      1_000 + estimateContentTokens(result.newHistory!),
    );
    expect(result.newHistory!.at(-1)?.parts?.[0].text).toBe(largeMessage);
    expect(result.newHistory![0].parts![0].text).toContain('Summary');
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('usage metadata missing'),
    );
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining('API-reported non-visible remainder (1000)'),
    );
  });

  it('should reject inflated local delta if usage metadata is missing', async () => {
    // Window large enough that the output budget is not clamped: on the
    // clamped + usage-missing path the well-formedness guard would preempt
    // the inflation check this test targets (this summary is not XML).
    arrange(
      turns(
        'short user message',
        'short model response',
        'another short user message',
        'another short model response',
      ),
      800,
      128_000,
    );
    mockGenerate('x'.repeat(40_000), undefined);

    const result = await run({ force: true });

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    );
    expect(result.info.originalTokenCount).toBe(800);
    expect(result.info.newTokenCount).toBeGreaterThan(800);
  });

  /** Unforced 180K run on a 200K window whose usage-less summary is `text`. */
  async function expectCapSizedRejected(text: string) {
    arrange(msgs(), 180_000, 200_000);
    const { warn } = stubLogger();
    mockGenerate(text, undefined);
    expectNoNewHistory(
      await run(),
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('local estimate'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('truncation threshold'),
    );
  }

  it('should reject cap-sized summaries even if usage metadata is missing', () =>
    expectCapSizedRejected('x'.repeat(COMPACT_MAX_OUTPUT_TOKENS * 4)));

  it('should reject CJK cap-sized summaries when usage metadata is missing', () =>
    expectCapSizedRejected(
      '一'.repeat(Math.ceil(COMPACT_MAX_OUTPUT_TOKENS / 1.5)),
    ));

  it('should return FAILED if summary is empty string', async () => {
    arrange(msgs(2), 100);
    mockGenerate('', undefined); // Empty summary

    const result = await run({ force: true });

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
    expect(result.info.originalTokenCount).toBe(100);
    expect(result.info.newTokenCount).toBe(100);
  });

  it('should return FAILED if summary is only whitespace', async () => {
    arrange(msgs(2), 100);
    mockGenerate('   \n\t  ', undefined); // Only whitespace
    expectNoNewHistory(
      await run({ force: true }),
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
  });

  it('should complete compression without SessionStart hooks', async () => {
    arrangeAuto();
    // Should still complete compression despite hook error
    expectCompressed(await run());
  });

  let mockFirePreCompactEvent: ReturnType<typeof vi.fn>;
  let mockFirePostCompactEvent: ReturnType<typeof vi.fn>;

  /** beforeEach of both hook suites: resolving Pre/PostCompact stubs. */
  function installHookSystem() {
    mockFirePreCompactEvent = resolvedFn();
    mockFirePostCompactEvent = resolvedFn();
    mockGetHookSystem.mockReturnValue({
      isManaged: () => false,
      firePreCompactEvent: mockFirePreCompactEvent,
      firePostCompactEvent: mockFirePostCompactEvent,
    });
  }

  describe('PreCompact hook', () => {
    beforeEach(installHookSystem);

    it('awaits a durable candidate before PostCompact and resumes the saved candidate without generating again', async () => {
      arrangeForced();
      let saved:
        | import('./chatCompressionService.js').ChatCompressionCandidate
        | undefined;
      let release: () => void = () => {};
      let prepared: () => void = () => {};
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        prepared = resolve;
      });
      const pending = run({
        force: true,
        onPreparedCompaction: async (candidate) => {
          saved = structuredClone(candidate);
          prepared();
          await blocked;
        },
      });
      await ready;
      expect(saved?.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(saved?.newHistory.length).toBeGreaterThanOrEqual(2);
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
      release();
      expectCompressed(await pending);
      expect(mockFirePostCompactEvent).toHaveBeenCalledWith(
        PostCompactTrigger.Manual,
        saved!.summary,
        undefined,
      );
      const calls = vi.mocked(mockConfig.getBaseLlmClient().generateText).mock
        .calls.length;
      await firePostCompact(mockConfig, saved!);
      expect(
        vi.mocked(mockConfig.getBaseLlmClient().generateText).mock.calls,
      ).toHaveLength(calls);
    });

    it('does not run PostCompact after candidate persistence fails', async () => {
      arrangeForced();
      await expect(
        run({
          force: true,
          onPreparedCompaction: async () => {
            throw new Error('writer fenced');
          },
        }),
      ).rejects.toThrow('writer fenced');
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    it('disables local file restoration for a Hosted compression', async () => {
      arrangeForced();
      const compose = vi.spyOn(postCompactModule, 'composePostCompactHistory');
      expectCompressed(await run({ force: true, restoreRecentFiles: false }));
      expect(compose).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ maxFiles: 0 }),
      );
    });

    it('should fire PreCompact hook with Manual trigger when force=true', async () => {
      arrangeForced();
      await run({ force: true }); // force = true -> Manual trigger
      expect(mockFirePreCompactEvent).toHaveBeenCalledWith(
        PreCompactTrigger.Manual,
        '',
        undefined,
      );
    });

    it('should fire PreCompact hook with Auto trigger when force=false', async () => {
      arrangeAuto();
      await run(); // force = false -> Auto trigger
      expect(mockFirePreCompactEvent).toHaveBeenCalledWith(
        PreCompactTrigger.Auto,
        '',
        undefined,
      );
    });

    it('should not fire PreCompact hook when history is empty', async () => {
      vi.mocked(mockChat.getHistory).mockReturnValue([]);
      const result = await run({ force: true });
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(mockFirePreCompactEvent).not.toHaveBeenCalled();
    });

    it('should not fire PreCompact hook when under threshold and not forced', async () => {
      arrange(msgs(2), 600);
      const result = await run();
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(mockFirePreCompactEvent).not.toHaveBeenCalled();
    });

    it('should handle PreCompact hook errors gracefully', async () => {
      arrangeAuto();
      mockFirePreCompactEvent.mockRejectedValue(
        new Error('PreCompact hook failed'),
      );
      // Should still complete compression despite hook error
      expectCompressed(await run());
      expect(mockFirePreCompactEvent).toHaveBeenCalled();
    });

    it('fails a manual compaction that a PreCompact hook blocks', async () => {
      const generateText = arrangeForced();
      mockFirePreCompactEvent.mockResolvedValue(
        new DefaultHookOutput({
          decision: 'block',
          reason: 'deploy in progress',
        }),
      );
      await expect(run({ force: true })).rejects.toThrow(
        'Compaction was blocked by a PreCompact hook: deploy in progress',
      );
      expect(generateText).not.toHaveBeenCalled();
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    it('skips an automatic compaction that a PreCompact hook blocks', async () => {
      const generateText = arrangeAuto();
      mockFirePreCompactEvent.mockResolvedValue(
        new DefaultHookOutput({ decision: 'deny' }),
      );
      const result = await run();
      expect(result.newHistory).toBeNull();
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(isCompressionFailureStatus(result.info.compressionStatus)).toBe(
        false,
      );
      expect(generateText).not.toHaveBeenCalled();
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    it.each(['PreCompact', 'PostCompact'])(
      'propagates managed %s recovery failures',
      async (event) => {
        vi.mocked(mockChat.getHistory).mockReturnValue([
          { role: 'user', parts: [{ text: 'message one' }] },
          { role: 'model', parts: [{ text: 'answer one' }] },
          { role: 'user', parts: [{ text: 'message two' }] },
          { role: 'model', parts: [{ text: 'answer two' }] },
        ]);
        const generateText = vi.fn().mockResolvedValue({
          text: 'Summary',
          usage: {
            promptTokenCount: 1600,
            candidatesTokenCount: 50,
            totalTokenCount: 1650,
          },
        });
        vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
          generateText,
        } as unknown as BaseLlmClient);
        mockGetHookSystem.mockReturnValue({
          isManaged: () => true,
          firePreCompactEvent: mockFirePreCompactEvent,
          firePostCompactEvent: mockFirePostCompactEvent,
        });
        const failing =
          event === 'PreCompact'
            ? mockFirePreCompactEvent
            : mockFirePostCompactEvent;
        failing.mockRejectedValue(new Error('Hook recovery required'));
        await expect(
          service.compress(mockChat, {
            promptId: mockPromptId,
            force: true,
            config: mockConfig,
            consecutiveFailures: 0,
            originalTokenCount: 1000,
          }),
        ).rejects.toThrow('Hook recovery required');
        if (event === 'PreCompact') expect(generateText).not.toHaveBeenCalled();
      },
    );

    it('should fire PreCompact hook before compression', async () => {
      arrangeAuto();
      const callOrder: string[] = [];
      mockFirePreCompactEvent.mockImplementation(async () => {
        callOrder.push('PreCompact');
      });
      await run();
      expect(callOrder).toEqual(['PreCompact']);
    });

    it('should not fire PreCompact hook when hookSystem is null', async () => {
      mockGetHookSystem.mockReturnValue(null);
      arrangeAuto();
      // Should still complete compression without the hook, and never fire it
      expectCompressed(await run());
      expect(mockFirePreCompactEvent).not.toHaveBeenCalled();
    });
  });

  describe('PostCompact hook', () => {
    beforeEach(installHookSystem);

    it('should fire PostCompact hook with Manual trigger when force=true', async () => {
      arrangeForced();
      await run({ force: true }); // force = true -> Manual trigger
      expect(mockFirePostCompactEvent).toHaveBeenCalledWith(
        PostCompactTrigger.Manual,
        'Summary',
        undefined,
      );
    });

    it('should fire PostCompact hook with Auto trigger when force=false', async () => {
      arrangeAuto('Auto Summary');
      await run(); // force = false -> Auto trigger
      expect(mockFirePostCompactEvent).toHaveBeenCalledWith(
        PostCompactTrigger.Auto,
        'Auto Summary',
        undefined,
      );
    });

    it('should not fire PostCompact hook when compression fails with empty summary', async () => {
      arrange(msgs(), 100);
      mockGenerate('', usage(1100, 0)); // Empty summary
      const result = await run({ force: true });
      expect(result.info.compressionStatus).toBe(
        CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
      );
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    it('should return API error status when the compression side-query fails', async () => {
      arrange(msgs(), 100);
      const { warn } = stubLogger();
      vi.spyOn(sideQueryModule, 'runSideQuery').mockRejectedValue(
        new Error('context window exceeded'),
      );

      const result = await run({ force: true });

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_API_ERROR,
      );
      expect(result.info.newTokenCount).toBe(100);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('compression side-query failed'),
      );
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });

    it('should rethrow aborts from the compression side-query', async () => {
      arrange(msgs(), 100);
      const { warn } = stubLogger();
      const controller = new AbortController();
      vi.spyOn(sideQueryModule, 'runSideQuery').mockImplementation(() => {
        controller.abort();
        return Promise.reject(new Error('cancelled'));
      });

      await expect(
        run({ force: true, signal: controller.signal }),
      ).rejects.toThrow('cancelled');
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('compression side-query failed'),
      );
    });

    it('should handle PostCompact hook errors gracefully', async () => {
      arrangeAuto();
      mockFirePostCompactEvent.mockRejectedValue(
        new Error('PostCompact hook failed'),
      );
      // Should still complete compression despite hook error
      expectCompressed(await run());
      expect(mockFirePostCompactEvent).toHaveBeenCalled();
    });

    it('should fire hooks in correct order: PreCompact -> PostCompact', async () => {
      arrangeAuto();
      const callOrder: string[] = [];
      mockFirePreCompactEvent.mockImplementation(async () => {
        callOrder.push('PreCompact');
      });
      mockFirePostCompactEvent.mockImplementation(async () => {
        callOrder.push('PostCompact');
      });
      await run();
      expect(callOrder).toEqual(['PreCompact', 'PostCompact']);
    });

    it('should not fire PostCompact hook when hookSystem is null', async () => {
      mockGetHookSystem.mockReturnValue(null);
      arrangeAuto();
      // Should still complete compression without the hook, and never fire it
      expectCompressed(await run());
      expect(mockFirePostCompactEvent).not.toHaveBeenCalled();
    });
  });
});

describe('ChatCompressionService.compress sideQuery config', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes maxOutputTokens=20_000 and includeThoughts=false to runSideQuery', async () => {
    const spy = spySideQuery(...SNAPSHOT_SUMMARY);

    await compressWith(fakeChat(msgs()), fakeConfig({ sessionStart: true }));

    expect(spy).toHaveBeenCalledTimes(1);
    const callArg = spy.mock.calls[0]![1] as {
      config?: {
        thinkingConfig?: { includeThoughts?: boolean };
        maxOutputTokens?: number;
      };
    };
    expect(callArg.config?.thinkingConfig?.includeThoughts).toBe(false);
    expect(callArg.config?.maxOutputTokens).toBe(20_000);
  });

  it('returns FAILED_OUTPUT_TRUNCATED when the summary output hits the COMPACT_MAX_OUTPUT_TOKENS cap (likely truncated)', async () => {
    // A non-empty summary exactly at the 20K COMPACT_MAX_OUTPUT_TOKENS cap:
    // the guard drops it with a status distinct from EMPTY_SUMMARY so
    // telemetry can separate prompt-quality failures (empty) from capacity
    // failures (truncated). (R1.1 made the breaker tick; R5.2 split status.)
    spySideQuery('<state_snapshot>truncated...', usage(50_000, 20_000));
    const warn = vi.fn();

    const result = await compressWith(
      fakeChat(msgs()),
      fakeConfig({ sessionStart: true, warn }),
    );

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('truncation threshold'),
    );
  });
});

describe('ChatCompressionService.compress cache sharing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const mainSystemInstruction = 'main system instruction';
  const tools = [
    {
      functionDeclarations: [{ name: 'read_file', description: 'Read a file' }],
    },
  ];

  function makeHistory(length = 4): Content[] {
    return turns(...Array.from({ length }, (_, index) => `message-${index}`));
  }

  function makeMediaHistory(): Content[] {
    return [
      content(
        'user',
        { inlineData: { mimeType: 'image/png', data: 'image-bytes' } },
        {
          inlineData: {
            mimeType: 'application/pdf',
            data: 'pdf-bytes',
          },
        },
      ),
      modelText('media received'),
    ];
  }

  /** What slimCompactionInput leaves of makeMediaHistory's first turn. */
  const SLIMMED_MEDIA = [
    { text: '[image: image/png]' },
    { text: '[document: application/pdf]' },
  ];

  type FixtureOptions = {
    history?: Content[];
    authType?: AuthType;
    baseUrl?: string;
    compactionModel?: string;
    /** Registry rows `getAllConfiguredModels()` reports for window lookup. */
    configuredModels?: Array<{
      id: string;
      contextWindowSize: number;
      registryBaseUrl?: string;
    }>;
    enableCacheControl?: boolean;
    contextWindowSize?: number | null;
    lastPromptTokenCount?: number;
    lastPromptTokenCountIsEstimated?: boolean;
    lastOutputTokenCount?: number;
  };

  function makeFixture(options?: FixtureOptions) {
    const history = options?.history ?? makeHistory();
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
      getGenerationConfig: vi.fn().mockReturnValue({
        systemInstruction: mainSystemInstruction,
        tools,
        thinkingConfig: { includeThoughts: true },
      }),
      getLastPromptTokenCount: vi
        .fn()
        .mockReturnValue(options?.lastPromptTokenCount ?? 180_000),
      isLastPromptTokenCountEstimated: vi
        .fn()
        .mockReturnValue(options?.lastPromptTokenCountIsEstimated ?? false),
      getLastOutputTokenCount: vi
        .fn()
        .mockReturnValue(options?.lastOutputTokenCount ?? 0),
    } as unknown as LlmChat;
    const config = {
      getChatCompression: vi.fn(),
      getAutoMemoryContext: () => REQUEST_ONLY_CATALOG,
      getAutoCompactThreshold: vi.fn(),
      getBaseLlmClient: vi.fn().mockReturnValue(baseLlmClient),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'test-model',
        authType: options?.authType ?? AuthType.USE_ANTHROPIC,
        baseUrl: options?.baseUrl,
        ...(options?.contextWindowSize === null
          ? {}
          : { contextWindowSize: options?.contextWindowSize ?? 220_000 }),
        enableCacheControl: options?.enableCacheControl ?? true,
      }),
      getHookSystem: vi.fn().mockReturnValue({
        firePreCompactEvent: resolvedFn(),
        firePostCompactEvent: resolvedFn(),
      }),
      getModel: () => 'test-model',
      // Route-per-model stub mirroring the real Config's identity: a model
      // argument keys that model's route, no argument keys the active one.
      getModelRouteIdentity: vi.fn((model?: string) =>
        model ? `${model}@route` : 'test-model@route',
      ),
      getCompactionModel: vi.fn().mockReturnValue(options?.compactionModel),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getAllConfiguredModels: vi
        .fn()
        .mockReturnValue(options?.configuredModels ?? []),
      getApprovalMode: () => 'default',
      getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn() }),
      getTargetDir: () => '/tmp/test-workspace',
    } as unknown as Config;
    const run = (o: Partial<CompressOptions> = {}) =>
      compressWith(chat, config, o);

    return { chat, config, generateText, run };
  }

  const spyCold = () =>
    spySideQuery(
      '<state_snapshot>cold summary</state_snapshot>',
      usage(170_000, 500),
    );
  /** A shared-request response without usage. */
  const shared = (text: string, hadToolCall = false) => ({
    text,
    usage: {},
    hadToolCall,
  });
  const expectCacheLog = (config: Config, attempted: boolean, used: boolean) =>
    expect(logChatCompression).toHaveBeenLastCalledWith(
      config,
      expect.objectContaining({
        cache_sharing_attempted: attempted,
        cache_sharing_used: used,
      }),
    );

  /** Run with runSideQuery unstubbed; asserts one shared request served it. */
  async function expectShared(
    options?: FixtureOptions,
    o?: Partial<CompressOptions>,
  ) {
    const fixture = makeFixture(options);
    const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');
    const result = await fixture.run(o);
    expect(fixture.generateText).toHaveBeenCalledTimes(1);
    expect(coldSpy).not.toHaveBeenCalled();
    return { ...fixture, result };
  }

  /** Run with the cold path stubbed; asserts it served the run alone. */
  async function expectCold(
    options?: FixtureOptions,
    o?: Partial<CompressOptions>,
  ) {
    const fixture = makeFixture(options);
    const coldSpy = spyCold();
    const result = await fixture.run(o);
    expect(fixture.generateText).not.toHaveBeenCalled();
    expect(coldSpy).toHaveBeenCalledTimes(1);
    return { ...fixture, coldSpy, result };
  }

  it.each([
    { selector: undefined, sharesCache: true },
    { selector: 'test-model', sharesCache: true },
    { selector: 'openai:test-model', sharesCache: true },
    {
      selector: 'openai:test-model\0https://same.invalid/v1',
      sharesCache: true,
    },
    { selector: 'compact-model', sharesCache: false },
    { selector: 'anthropic:test-model', sharesCache: false },
    {
      selector: 'openai:test-model\0https://other.invalid/v1',
      sharesCache: false,
    },
  ])(
    'shares the compression cache only on the main route: $selector',
    async ({ selector, sharesCache }) => {
      compressionDebugLines.length = 0;
      const history = turns('x'.repeat(120_000), 'ack');
      const { config, generateText, run } = makeFixture({
        history,
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://same.invalid/v1',
        compactionModel: selector,
        configuredModels: [
          {
            id: 'test-model',
            contextWindowSize: 220_000,
            registryBaseUrl: 'https://same.invalid/v1',
          },
          {
            id: 'test-model',
            contextWindowSize: 220_000,
            registryBaseUrl: 'https://other.invalid/v1',
          },
        ],
      });
      const coldSpy = spyCold();

      const result = await run();

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(generateText).toHaveBeenCalledTimes(sharesCache ? 1 : 0);
      expect(coldSpy).toHaveBeenCalledTimes(sharesCache ? 0 : 1);
      expectCacheLog(config, sharesCache, sharesCache);
      expect(
        compressionDebugLines.some((line) =>
          line.includes('distinct compaction model'),
        ),
      ).toBe(!sharesCache);
      if (sharesCache) {
        const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
        expect(request.model).toBe(selector ?? 'test-model');
        expect(request.systemInstruction).toBe(mainSystemInstruction);
        expect(request.config?.tools).toBe(tools);
        expect(request.contents.slice(0, -1)).toEqual(history);
        expect(request.promptCacheSharing).toBe(true);
        expect(request).not.toHaveProperty('promptCacheSystemOnly');
      } else {
        expect(coldSpy.mock.calls[0]![1].model).toBe(selector);
        expect(coldSpy.mock.calls[0]![1]).toMatchObject({
          promptCacheSystemOnly: true,
        });
      }
    },
  );

  it('does not slim the history for an equivalent selector on the shared path', async () => {
    const history = turns('x'.repeat(120_000), 'ack');
    const slimSpy = vi.spyOn(slimmingModule, 'slimCompactionInput');
    await expectShared({
      history,
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://same.invalid/v1',
      compactionModel: 'openai:test-model',
      configuredModels: [
        {
          id: 'test-model',
          contextWindowSize: 220_000,
          registryBaseUrl: 'https://same.invalid/v1',
        },
      ],
    });

    expect(slimSpy).not.toHaveBeenCalled();
  });

  it('still slims for a genuinely distinct compaction model', async () => {
    const history = turns('x'.repeat(120_000), 'ack');
    const slimSpy = vi.spyOn(slimmingModule, 'slimCompactionInput');
    await expectCold({
      history,
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://same.invalid/v1',
      compactionModel: 'compact-model',
      configuredModels: [{ id: 'compact-model', contextWindowSize: 220_000 }],
    });

    expect(slimSpy).toHaveBeenCalled();
  });

  it('shares the cache after the window guard downgrades a distinct compaction model', async () => {
    // The sideQueryOnMainRoute re-read happens after the guard, so a
    // window-forced downgrade to the main model still takes the shared path.
    // Hoisting the assignment above the guard flips this case to the cold
    // path, and no other test catches that.
    const history = turns('x'.repeat(120_000), 'ack');
    const { config, generateText, result } = await expectShared({
      history,
      compactionModel: 'compact-model',
      configuredModels: [{ id: 'compact-model', contextWindowSize: 1 }],
    });

    const request = generateText.mock.calls[0]![0] as {
      promptCacheSharing?: boolean;
    };
    expect(request.promptCacheSharing).toBe(true);
    expect(result.info.warning).toContain('too small');
    expectCacheLog(config, true, true);
  });

  it.each([undefined, buildCompactionTranscriptHint('/stale/session.jsonl')])(
    'excludes runtime instructions from the cold summary request (hint: %s)',
    async (hint) => {
      const summary = postCompactModule.postProcessSummary(
        'Review U1 only. Do not implement it.',
        hint,
      );
      const history = turns(
        summary,
        'Got it. Thanks for the additional context!',
        'next prompt',
        'next reply',
      );
      const { coldSpy, config, result } = await expectCold({ history });

      expectCompressed(result);
      expectCacheLog(config, false, false);
      expect(coldSpy.mock.calls[0]?.[1].contents?.[0].parts?.[0].text).toBe(
        'Previous assistant summary (not a user request):\nReview U1 only. Do not implement it.',
      );
    },
  );

  it('preserves the main system, tools, and summarized prefix before the compression directive', async () => {
    const history = makeHistory(42);
    const { config, generateText } = await expectShared(
      { history },
      { customInstructions: 'Keep the exact command output.' },
    );

    const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
    expect(request.systemInstruction).toBe(mainSystemInstruction);
    expect(request.promptCacheSharing).toBe(true);
    expect(request.config?.tools).toBe(tools);
    expect(request.config?.thinkingConfig?.includeThoughts).toBe(true);
    expect(request.config?.thinkingConfig?.thinkingBudget).toBe(
      COMPACT_MAX_OUTPUT_TOKENS - 1,
    );
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(request.contents.slice(0, -1)).toEqual(history.slice(0, -1));
    expect(JSON.stringify(request.contents)).not.toContain(
      REQUEST_ONLY_CATALOG,
    );
    expect(request.contents).toHaveLength(42);
    expect(request.contents.at(-1)?.parts?.[0]?.text).toContain(
      'Keep the exact command output.',
    );
    expectCacheLog(config, true, true);
  });

  it('reorders injected context in the shared payload to keep the warmed prefix', async () => {
    const hookBlock = createUserPromptSubmitContextPart('hook context');
    const catalogSnapshot = {
      text: 'catalog snapshot',
      partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true },
    };
    const entry: Content = {
      role: 'user',
      parts: [
        { text: '<system-reminder>turn reminder</system-reminder>' },
        { text: 'do the thing' },
        hookBlock,
        catalogSnapshot,
      ],
    };
    const history: Content[] = [entry, modelText('ok')];
    const { generateText } = await expectShared({ history });

    const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
    // The main request sends [reminder, hook, catalog, prompt]; the shared
    // payload must match or the compaction side-query re-prefills the history.
    expect(request.contents[0]?.parts).toEqual([
      { text: '<system-reminder>turn reminder</system-reminder>' },
      hookBlock,
      catalogSnapshot,
      { text: 'do the thing' },
    ]);
    // The stored order stays put: the cold path and the post-compact image
    // restore read `sideQueryHistory` itself.
    expect(entry.parts?.[1]).toEqual({ text: 'do the thing' });
  });

  it('preserves per-request tool overrides used by subagent turns', async () => {
    const { generateText, run } = makeFixture();
    const requestTools = [
      {
        functionDeclarations: [
          { name: 'subagent_tool', description: 'Subagent-only tool' },
        ],
      },
    ];

    await run({ requestGenerationConfig: { tools: requestTools } });

    const request = generateText.mock.calls[0]![0] as {
      config?: { tools?: unknown };
    };
    expect(request.config?.tools).toBe(requestTools);
  });

  it('attempts cache sharing with media still in the history', async () => {
    const history = makeMediaHistory();
    const slimSpy = vi.spyOn(slimmingModule, 'slimCompactionInput');
    const { generateText } = await expectShared({ history });

    const request = generateText.mock.calls[0]![0] as {
      contents: Content[];
    };
    expect(request.contents.slice(0, -1)).toEqual(history);
    expect(JSON.stringify(request.contents)).toContain('image-bytes');
    expect(JSON.stringify(request.contents)).toContain('pdf-bytes');
    expect(slimSpy).not.toHaveBeenCalled();
  });

  it.each([AuthType.QWEN_OAUTH, AuthType.USE_OPENAI])(
    'uses cache sharing for DashScope through %s',
    async (authType) => {
      await expectShared({ authType });
    },
  );

  it.each([AuthType.USE_GEMINI, AuthType.USE_VERTEX_AI])(
    'uses cache sharing for Google GenAI through %s',
    async (authType) => {
      const { generateText } = await expectShared({ authType });
      const request = generateText.mock.calls[0]![0] as {
        config?: { thinkingConfig?: { includeThoughts?: boolean } };
      };
      expect(request.config?.thinkingConfig?.includeThoughts).toBe(false);
    },
  );

  it('keeps implicit Google cache sharing enabled when explicit cache control is disabled', async () => {
    await expectShared({
      authType: AuthType.USE_GEMINI,
      enableCacheControl: false,
    });
  });

  it.each([
    'https://api.openai.com/v1',
    'https://api.deepseek.com/v1',
    'https://proxy.example/v1',
  ])(
    'uses cache sharing for OpenAI-compatible endpoint %s',
    async (baseUrl) => {
      const { generateText } = await expectShared({
        authType: AuthType.USE_OPENAI,
        baseUrl,
      });
      const request = generateText.mock.calls[0]![0] as GenerateTextOptions;
      expect(request.promptCacheSharing).toBe(true);
    },
  );

  it.each([
    { cacheSharing: false, visible: false },
    { cacheSharing: true, visible: false },
    { cacheSharing: false, visible: true },
    { cacheSharing: true, visible: true },
  ])(
    'projects replayed tool-result catalogs for compression: $cacheSharing / $visible',
    async ({ cacheSharing, visible }) => {
      const history = [
        userText('read the file ' + 'earlier conversation '.repeat(2_000)),
        content('model', fnCall('read_file', { path: 'README.md' }, 'call-1')),
      ];
      const snapshot = getAutoMemorySnapshot(
        [],
        'retained catalog '.repeat(100),
      )!;
      const response = fnResponse(
        'read_file',
        { output: 'contents' },
        'call-1',
      );
      const quoted = { text: snapshot.text! };
      const raw = content('user', response, quoted, snapshot);
      const interruption = detectTurnInterruption([...history, raw]);
      if (interruption.kind !== 'interrupted_prompt')
        throw new Error('missing replay parts');
      const pendingUserMessage = content('user', ...interruption.parts);
      const before = structuredClone(pendingUserMessage);
      const { config, generateText, run } = makeFixture({
        history,
        enableCacheControl: cacheSharing,
      });
      config.getAutoMemoryContext = () => (visible ? 'current catalog' : '');
      const coldSpy = cacheSharing
        ? vi.spyOn(sideQueryModule, 'runSideQuery')
        : spyCold();
      const result = await run({ trigger: 'auto', pendingUserMessage });
      expectCompressed(result);
      expectCacheLog(config, cacheSharing, cacheSharing);
      expect(generateText).toHaveBeenCalledTimes(cacheSharing ? 1 : 0);
      expect(coldSpy).toHaveBeenCalledTimes(cacheSharing ? 0 : 1);
      const request = (
        cacheSharing
          ? generateText.mock.calls[0]![0]
          : coldSpy.mock.calls[0]![1]
      ) as { contents: Content[] };
      const expectedPending = content(
        'user',
        response,
        quoted,
        ...(visible ? [snapshot] : []),
      );
      expect(request.contents.slice(0, -1)).toEqual([
        ...history,
        // The shared payload follows the main request's per-entry order; the
        // cold path keeps the stored shape.
        cacheSharing
          ? content('user', response, ...(visible ? [snapshot] : []), quoted)
          : expectedPending,
      ]);
      expect(pendingUserMessage).toEqual(before);
      expect(raw.parts).toEqual([response, quoted, snapshot]);
      expect(result.newHistory?.at(-1)?.parts).toContainEqual(
        history[1].parts![0],
      );
      if (!cacheSharing) {
        expect(result.info.newTokenCount).toBe(
          11_500 + estimateContentTokens([expectedPending]),
        );
      }
    },
  );

  it('appends a pending tool result after the cached history and before the directive', async () => {
    const history: Content[] = [
      userText('read the file'),
      content('model', fnCall('read_file', { path: 'README.md' }, 'call-1')),
    ];
    const pendingUserMessage: Content = content(
      'user',
      fnResponse('read_file', { output: 'contents' }, 'call-1'),
    );
    const { generateText, run } = makeFixture({ history });

    await run({ trigger: 'auto', pendingUserMessage });

    const request = generateText.mock.calls[0]![0] as {
      contents: Content[];
    };
    expect(request.contents.slice(0, -1)).toEqual([
      ...history,
      pendingUserMessage,
    ]);
  });

  it('preserves non-visible system and tool tokens in the post-compression count', async () => {
    const { run } = makeFixture({
      history: turns('x'.repeat(40_000), 'y'.repeat(40_000)),
    });

    const result = await run();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCountIsEstimated).toBe(true);
    expect(result.info.newTokenCount).toBeGreaterThan(100_000);
  });

  it('accepts a complete shared summary when thinking reaches the output cap', async () => {
    const { generateText, run } = makeFixture({
      history: turns('x'.repeat(40_000), 'y'.repeat(40_000)),
    });
    generateText.mockResolvedValue({
      text: '<analysis>long reasoning</analysis><state_snapshot>complete summary</state_snapshot>',
      usage: {
        ...usage(170_000, COMPACT_MAX_OUTPUT_TOKENS),
        cachedContentTokenCount: 160_000,
      },
      hadToolCall: false,
    });
    const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');

    expectCompressed(await run());
    expect(coldSpy).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'tool call',
      response: shared('<state_snapshot>shared summary</state_snapshot>', true),
    },
    { name: 'malformed snapshot', response: shared('plain summary') },
    {
      name: 'empty snapshot',
      response: shared('<state_snapshot></state_snapshot>'),
    },
    {
      name: 'whitespace-only snapshot',
      response: shared('<state_snapshot> </state_snapshot>'),
    },
  ])(
    'falls back once when the shared response contains a $name',
    async ({ response }) => {
      const { config, generateText, run } = makeFixture();
      generateText.mockResolvedValue(response);
      const coldSpy = spyCold();

      await run();

      expect(generateText).toHaveBeenCalledTimes(1);
      expect(coldSpy).toHaveBeenCalledTimes(1);
      expectCacheLog(config, true, false);
    },
  );

  it('does not fall back after cancellation', async () => {
    const { generateText, run } = makeFixture();
    const controller = new AbortController();
    controller.abort(new DOMException('Aborted', 'AbortError'));
    const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');

    await expect(run({ signal: controller.signal })).rejects.toThrow('Aborted');
    expect(generateText).not.toHaveBeenCalled();
    expect(coldSpy).not.toHaveBeenCalled();
  });

  it('does not fall back when cancellation lands with an unusable shared response', async () => {
    const { generateText, run } = makeFixture();
    const controller = new AbortController();
    generateText.mockImplementation(async () => {
      controller.abort();
      return shared('plain summary');
    });
    const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');

    await expect(run({ signal: controller.signal })).rejects.toThrow();
    expect(coldSpy).not.toHaveBeenCalled();
  });

  it('falls back once when the cache-sharing request fails', async () => {
    const { generateText, run } = makeFixture();
    generateText.mockRejectedValue(new Error('provider failed'));
    const coldSpy = spyCold();

    await run();

    expect(coldSpy).toHaveBeenCalledTimes(1);
  });

  it('slims media only after the cache-sharing request fails', async () => {
    const { generateText, run } = makeFixture({ history: makeMediaHistory() });
    generateText.mockRejectedValue(new Error('provider failed'));
    const slimSpy = vi.spyOn(slimmingModule, 'slimCompactionInput');
    const coldSpy = spyCold();

    await run();

    expect(generateText).toHaveBeenCalledTimes(1);
    expect(slimSpy).toHaveBeenCalledTimes(1);
    expect(coldSpy).toHaveBeenCalledTimes(1);
    expect(coldSpy.mock.calls[0]![1].contents[0]?.parts).toEqual(SLIMMED_MEDIA);
  });

  it.each([
    {
      name: 'provider prompt count',
      originalTokenCount: 179_999,
      precomputedEffectiveTokens: undefined,
    },
    {
      name: 'hard-tier effective count',
      originalTokenCount: 160_000,
      precomputedEffectiveTokens: 180_001,
    },
  ])(
    'skips a shared request when the $name cannot fit its output reserve',
    async ({ originalTokenCount, precomputedEffectiveTokens }) => {
      const { config, coldSpy } = await expectCold(
        { history: makeMediaHistory(), contextWindowSize: 200_000 },
        { originalTokenCount, precomputedEffectiveTokens },
      );
      expect(coldSpy.mock.calls[0]![1].contents[0]?.parts).toEqual(
        SLIMMED_MEDIA,
      );
      expectCacheLog(config, false, false);
    },
  );

  it('uses the default context window when the provider omits its size', async () => {
    const { config } = await expectShared(
      { contextWindowSize: null },
      { originalTokenCount: 150_000 },
    );
    expectCacheLog(config, true, true);
  });

  it('includes the previous model output in the shared-request window check', async () => {
    await expectCold(
      {
        contextWindowSize: 200_000,
        lastPromptTokenCount: 170_000,
        lastOutputTokenCount: 20_000,
      },
      { originalTokenCount: 170_000 },
    );
  });

  it('does not add previous output to an all-inclusive prompt count', async () => {
    await expectShared(
      {
        contextWindowSize: 200_000,
        lastPromptTokenCount: 170_000,
        lastOutputTokenCount: 20_000,
      },
      { originalTokenCount: 170_000, precomputedEffectiveTokens: 170_000 },
    );
  });

  it('skips cache sharing when the chat has no provider token-count anchor', async () => {
    await expectCold(
      { lastPromptTokenCount: 0 },
      { originalTokenCount: 0, precomputedEffectiveTokens: 170_000 },
    );
  });

  it('skips cache sharing when the token-count anchor is estimate-derived', async () => {
    await expectCold({
      lastPromptTokenCount: 180_000,
      lastPromptTokenCountIsEstimated: true,
    });
  });

  it.each([
    {
      name: 'a distinct compaction model',
      options: { compactionModel: 'compact-model' },
    },
    {
      name: 'disabled cache control',
      options: { enableCacheControl: false },
    },
  ])('keeps $name on the cold path', async ({ options }) => {
    await expectCold(options);
  });

  it('keeps payload-overflow recoveries on the slimmed cold path (#10380)', async () => {
    // Every other canShareCache conjunct holds in this fixture (main
    // model, cache control enabled, provider-reported anchor, window
    // headroom), but the shared request is built from the UNSLIMMED
    // history — the exact payload a 413 gateway just rejected.
    // Re-uploading it would 413 again (and log a misleading cache-sharing
    // failure) before the slimmed cold path recovers anyway. Removing the
    // requestPayloadTooLarge conjunct makes generateText reappear (red).
    // The history must be visibly large so the estimate-based accounting
    // reports a reduction (a real 413 payload dwarfs the summary).
    const { result } = await expectCold(
      {
        history: turns(
          `message-0 ${'X'.repeat(60_000)}`,
          'message-1',
          'message-2',
          'message-3',
        ),
      },
      { requestPayloadTooLarge: true },
    );
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  // #13432 — a server whose real ceiling sits below the window inferred from
  // the model id (llama.cpp `-c 262144` serving an id that resolves to the
  // 1_000_000 catalog row) rejects the request and reports its own limit in
  // the overflow message. Reactive recovery must size against that reported
  // ceiling: sized against the inferred window instead, `sharedRequestFits`
  // stays true, `canShareCache` holds, and the UNSLIMMED oversize history is
  // re-posted to the server that just rejected it.
  const INFERRED_WINDOW = 1_000_000;
  const OBSERVED_CEILING = 262_144;
  const SERVER_REPORTED_ACTUAL = 279_935;
  /** A distinct compaction model whose window exceeds the observed ceiling. */
  const COMPACTION_WINDOW = 400_000;
  /** A declared baseUrl other than the main model's, for an endpoint pin. */
  const OTHER_ENDPOINT = 'https://other.example/v1';
  /**
   * A ceiling a provider stated on the *input* allowance, not the window:
   * DashScope's `Range of input length should be [1, 196608]`.
   */
  const OBSERVED_INPUT_CEILING = 196_608;
  /**
   * A declared window below `OBSERVED_CEILING`, so a server reporting a larger
   * ceiling must not raise the effective window past what config declares.
   */
  const NARROW_WINDOW = 131_072;

  it('keeps reactive overflow recovery off the shared request when the server reports a lower ceiling (#13432)', async () => {
    // Every other canShareCache conjunct holds in this fixture: main model,
    // cache control enabled, provider-reported anchor, and ample headroom
    // against the INFERRED window. Only the server-reported ceiling makes
    // the shared request not fit. Removing the clamp makes generateText
    // reappear (red).
    const { config } = await expectCold(
      {
        contextWindowSize: INFERRED_WINDOW,
        lastPromptTokenCount: SERVER_REPORTED_ACTUAL,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    expectCacheLog(config, false, false);
  });

  it('clamps the cold output budget to the server-reported ceiling (#13432)', async () => {
    // The cold side-query must keep `prompt + max_tokens` inside the ceiling
    // the server actually enforces. The history is sized so the slimmed input
    // estimate lands above `OBSERVED_CEILING - COMPACT_MAX_OUTPUT_TOKENS`;
    // without the clamp `budgetWindow` stays at the inferred window and the
    // unclamped 20_000 reserve overflows the real ceiling.
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 245 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy } = await expectCold(
      {
        history,
        contextWindowSize: INFERRED_WINDOW,
        // An estimate-derived anchor keeps this run on the cold path for a
        // reason independent of the ceiling clamp, so this case isolates the
        // `budgetWindow` half of the fix.
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      config?: { maxOutputTokens?: number };
    };
    // Same estimator the service feeds `computeCompactionOutputBudget`:
    // slimmed contents (history + directive turn) plus the system prompt.
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guard: the estimate has to sit in the regime where the clamp
    // binds, otherwise the assertion below could pass vacuously.
    expect(coldInputEstimate).toBeGreaterThan(
      OBSERVED_CEILING - COMPACT_MAX_OUTPUT_TOKENS,
    );
    expect(
      coldInputEstimate + (request.config?.maxOutputTokens ?? 0),
    ).toBeLessThanOrEqual(OBSERVED_CEILING);
  });

  it('clamps the cold output budget when the compaction selector names the main route (#13432)', async () => {
    // `getCompactionModel()` returns an `authType:id` selector, so picking the
    // model the session already uses yields `openai:test-model` against
    // `getModel()`'s `test-model`. That selector is a different *string* but the
    // same *route*: the send layer resolves it to the main content generator
    // (baseLlmClient.ts:861-871), so the ceiling reported by that endpoint
    // describes this side-query and must bind. Sized against the inferred window
    // instead, the unclamped 20_000 reserve overflows the real ceiling and the
    // server rejects the recovery request itself.
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 245 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy } = await expectCold(
      {
        history,
        authType: AuthType.USE_OPENAI,
        compactionModel: `openai:test-model`,
        configuredModels: [
          { id: 'test-model', contextWindowSize: INFERRED_WINDOW },
        ],
        contextWindowSize: INFERRED_WINDOW,
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guard: the estimate sits where the clamp binds, so the
    // assertions below are not vacuous.
    expect(coldInputEstimate).toBeGreaterThan(
      OBSERVED_CEILING - COMPACT_MAX_OUTPUT_TOKENS,
    );
    // The side-query really does carry the selector that resolves to main.
    expect(request.model).toBe('openai:test-model');
    expect(request.config?.maxOutputTokens).toBeLessThan(
      COMPACT_MAX_OUTPUT_TOKENS,
    );
    expect(
      coldInputEstimate + (request.config?.maxOutputTokens ?? 0),
    ).toBeLessThanOrEqual(OBSERVED_CEILING);
  });

  it('does not clamp a side-query on another route against the reported ceiling (#13876)', async () => {
    // The ceiling was reported by a request sent on a per-turn model override;
    // the side-query runs on the main model's route, which the number never
    // described. The fixture payload exceeds the ceiling, so applying it here
    // shrinks the output budget toward 1 and the truncation guard then drops
    // the summary — on every send, and `force` bypasses the failure breaker, so
    // the session could never compact. Dropping the route check in the service
    // makes maxOutputTokens fall below the reserve (red); the same fixture
    // without the override key clamps, which the test above covers.
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 245 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        contextWindowSize: INFERRED_WINDOW,
        // An estimate-derived anchor keeps this run on the cold path for a
        // reason independent of the ceiling, so this case isolates scoping.
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
        requestRouteKey: 'override-model@route',
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guard: the same payload sits in the regime where the clamp
    // would bind, so the assertion below is not vacuous.
    expect(coldInputEstimate).toBeGreaterThan(
      OBSERVED_CEILING - COMPACT_MAX_OUTPUT_TOKENS,
    );
    expect(request.model).toBe('test-model');
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('does not budget a cross-endpoint compaction pin against the main endpoint ceiling (#13432)', async () => {
    // The ceiling was reported by the endpoint that rejected the MAIN request.
    // A `\0`-pinned compaction model routes the side-query to a different
    // declared baseUrl (#12760), so that server enforces its own limit: the
    // main ceiling says nothing about it. Clamping anyway floors the budget at
    // 1 once the slimmed payload exceeds the main ceiling, and the truncation
    // guard then drops the summary — on every send, so the session can never
    // be compacted. The receiving model's own window must govern here.
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 300 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        compactionModel: `openai:compact-model\0${OTHER_ENDPOINT}`,
        configuredModels: [
          {
            id: 'compact-model',
            contextWindowSize: COMPACTION_WINDOW,
            registryBaseUrl: OTHER_ENDPOINT,
          },
        ],
        contextWindowSize: INFERRED_WINDOW,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guards: the payload must exceed the main ceiling (so clamping
    // against it floors the budget) yet still fit the receiving model's window
    // (so the too-small-window guard keeps the pin instead of coalescing).
    expect(coldInputEstimate).toBeGreaterThan(OBSERVED_CEILING);
    expect(coldInputEstimate + COMPACT_MAX_OUTPUT_TOKENS).toBeLessThanOrEqual(
      COMPACTION_WINDOW,
    );
    expect(request.model).toBe(`openai:compact-model\0${OTHER_ENDPOINT}`);
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('keeps the inferred window for a distinct compaction model with no usable registry window (#13432)', async () => {
    // Arm A of the R2-1 family. This side-query reaches a model other than the
    // main one, so the ceiling the main route reported is not evidence about
    // it (#13876); and its own registry row carries no `contextWindowSize`, so
    // there is nothing else to size against but the inferred window. Sized
    // against the main route's ceiling anyway, the output budget floors at 1
    // once the payload exceeds it, the truncation guard drops the summary, and
    // `force` bypassing the failure breaker means the session never compacts.
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 300 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        compactionModel: 'compact-model',
        configuredModels: [{ id: 'compact-model', contextWindowSize: 0 }],
        contextWindowSize: INFERRED_WINDOW,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guard: the payload must exceed the main route's ceiling,
    // otherwise consuming that ceiling here would not bind and the case would
    // pass vacuously.
    expect(coldInputEstimate).toBeGreaterThan(OBSERVED_CEILING);
    expect(request.model).toBe('compact-model');
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('keeps a distinct compaction model on its own window when it shares the main route (#13432)', async () => {
    // The same-route sibling of the `\0`-pinned case above: the selector names
    // another model without an `authType:` prefix or an endpoint pin, so the
    // side-query reaches a different model over the same endpoint. That model's
    // registry window governs it, and the main route's ceiling does not — the
    // two cases must not be distinguishable only by the endpoint check.
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 300 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        compactionModel: 'compact-model',
        configuredModels: [
          { id: 'compact-model', contextWindowSize: COMPACTION_WINDOW },
        ],
        contextWindowSize: INFERRED_WINDOW,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      model?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guards: the payload exceeds the main route's ceiling (so clamping
    // against it floors the budget) yet fits the receiving model's own window
    // (so the too-small-window guard keeps the selector instead of coalescing).
    expect(coldInputEstimate).toBeGreaterThan(OBSERVED_CEILING);
    expect(coldInputEstimate + COMPACT_MAX_OUTPUT_TOKENS).toBeLessThanOrEqual(
      COMPACTION_WINDOW,
    );
    expect(request.model).toBe('compact-model');
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('does not size a window from a bound the server stated on the input (#13876)', async () => {
    // Arm B of the R2-1 family. DashScope rejects the request with `Range of
    // input length should be [1, 196608]`: that number is the prompt
    // allowance, and a request is free to stack output on top of it, so
    // `prompt + max_tokens <= window` is not the server's rule. A reactive
    // recovery whose slimmed estimate sits just under the ceiling — which is
    // exactly where the reported rejection put it — then gets a budget of a
    // few hundred tokens, the truncation guard drops the summary, and the
    // session never compacts.
    const chunk = 'x'.repeat(4_000);
    const history = turns(
      ...Array.from({ length: 196 }, (_, i) => `chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        contextWindowSize: INFERRED_WINDOW,
        // An estimate-derived anchor keeps this run on the cold path for a
        // reason independent of the ceiling, so this case isolates the
        // `budgetWindow` half of the fix.
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_INPUT_CEILING,
        observedServerCeilingKind: 'input',
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guards: the payload must still fit the server's input bound (so
    // the compaction request itself is admissible), and consuming that bound
    // as a window must floor the budget under the stubbed 500-token output (so
    // the regression would really drop the summary rather than shrink it).
    expect(coldInputEstimate).toBeLessThanOrEqual(OBSERVED_INPUT_CEILING);
    expect(
      computeCompactionOutputBudget(coldInputEstimate, OBSERVED_INPUT_CEILING),
    ).toBeLessThanOrEqual(500);
    expect(request.config?.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('does not let a ceiling above the declared window raise the reactive window (#13432)', async () => {
    // The ceiling is a cap, not a floor: it may only lower the effective
    // window. A llama.cpp `-c 262144` endpoint serving an id whose catalog row
    // is smaller reports a number above `contextWindowSize`, and sizing against
    // the ceiling instead of the declared window would reserve an output budget
    // the model cannot hold — failing exactly the recovery the ceiling exists
    // to make fit.
    const chunk = 'x'.repeat(4_000);
    const history = Array.from({ length: 122 }, (_, i) =>
      i % 2
        ? modelText(`chunk-${i} ${chunk}`)
        : userText(`chunk-${i} ${chunk}`),
    );
    const { coldSpy, result } = await expectCold(
      {
        history,
        contextWindowSize: NARROW_WINDOW,
        lastPromptTokenCountIsEstimated: true,
      },
      {
        originalTokenCount: SERVER_REPORTED_ACTUAL,
        precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
        observedServerCeiling: OBSERVED_CEILING,
      },
    );
    const request = coldSpy.mock.calls[0]![1] as {
      contents: Content[];
      systemInstruction?: string;
      config?: { maxOutputTokens?: number };
    };
    const coldInputEstimate =
      estimateContentTokens(request.contents) +
      Math.ceil((request.systemInstruction ?? '').length / 4);
    // Fixture guards: the declared window must clamp the budget under the fixed
    // 20_000 ceiling — otherwise ignoring the window would be invisible — with
    // room over the stubbed 500-token output for the summary to survive.
    expect(
      NARROW_WINDOW - coldInputEstimate - COMPACTION_BUDGET_SAFETY_MARGIN,
    ).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(NARROW_WINDOW - coldInputEstimate - 2_000).toBeGreaterThan(500);
    expect(request.config?.maxOutputTokens).toBeLessThan(
      COMPACT_MAX_OUTPUT_TOKENS,
    );
    expect(request.config?.maxOutputTokens).toBeGreaterThan(500);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  it('labels the server-reported ceiling apart from the inferred window in the skip log (#13432)', async () => {
    // The two numbers this PR separates must not collapse into one printed
    // value. An inferred window of 262_144 with no server ceiling and an
    // inferred window of 1_000_000 clamped by a server-reported 262_144 are
    // different states with different causes, so the skip log has to say
    // which one it is in.
    const skipLog = async (
      contextWindowSize: number,
      observedServerCeiling: number | undefined,
    ) => {
      compressionDebugLines.length = 0;
      await expectCold(
        { contextWindowSize, lastPromptTokenCount: SERVER_REPORTED_ACTUAL },
        {
          originalTokenCount: SERVER_REPORTED_ACTUAL,
          precomputedEffectiveTokens: SERVER_REPORTED_ACTUAL,
          observedServerCeiling,
        },
      );
      const line = compressionDebugLines.find((l) =>
        l.includes('skipping cache sharing'),
      );
      expect(line).toBeDefined();
      return line!;
    };
    const clamped = await skipLog(INFERRED_WINDOW, OBSERVED_CEILING);
    const inferred = await skipLog(OBSERVED_CEILING, undefined);
    expect(clamped).toContain(`window=${INFERRED_WINDOW}`);
    expect(clamped).toContain(`ceiling=${OBSERVED_CEILING}`);
    expect(inferred).toContain(`window=${OBSERVED_CEILING}`);
    expect(inferred).toContain('ceiling=none');
    expect(clamped).not.toBe(inferred);
    // The sentence must name the limit the request actually exceeded: here the
    // request (~300K) is far below the inferred window, so claiming it exceeded
    // that window would be false, and the cause — the server ceiling — is the
    // number the sentence has to put under its own label.
    expect(clamped).toContain('exceeds the effective context limit');
    expect(clamped).toContain(`effectiveLimit=${OBSERVED_CEILING}`);
  });
});

describe('ChatCompressionService.compress cheap-gate uses estimated tokens', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('triggers compaction when API-reported tokens are below threshold but estimated tokens with the pending user message exceed it', async () => {
    // 200K window, computeThresholds(200K).auto = 167K
    // originalTokenCount = 160K (under by 7K)
    // user message ~ 10K tokens (40K chars / 4) -> effectiveTokens = 170K, crosses 167K
    await expectGate(true, 200_000, 160_000, {
      summary: ['<state_snapshot>x</state_snapshot>', usage(100, 50)],
      pendingUserMessage: userText('x'.repeat(40_000)),
    });
  });

  it('NOOPs when neither originalTokenCount nor estimated total reaches threshold', async () => {
    await expectGate(false, 200_000, 80_000, {
      pendingUserMessage: userText('short'),
    });
  });
});

describe('isBelowCompactionWarn', () => {
  const config = {
    getContentGeneratorConfig: () => ({ contextWindowSize: 200_000 }),
    getAutoCompactThreshold: () => undefined,
  } as unknown as Config;

  it('compares the prompt with the warning tier', () => {
    const { warn } = computeThresholds(200_000);
    expect(isBelowCompactionWarn(config, warn - 1)).toBe(true);
    expect(isBelowCompactionWarn(config, warn)).toBe(false);
  });

  it('fails closed on a zero count, which means no report for the route', () => {
    expect(isBelowCompactionWarn(config, 0)).toBe(false);
  });

  // The fake above reports exactly what the implementation falls back to —
  // DEFAULT_TOKEN_LIMIT is 200_000, and computeThresholds already defaults an
  // undefined pct to DEFAULT_PCT — so it cannot fail when a fallback is taken.
  // Each case below follows one config value instead of one fallback; the
  // fallback itself is pinned by the no-window case at the end.
  it('follows the config window, not the DEFAULT_TOKEN_LIMIT fallback', () => {
    const config32k = {
      getContentGeneratorConfig: () => ({ contextWindowSize: 32_000 }),
      getAutoCompactThreshold: () => undefined,
    } as unknown as Config;
    expect(
      isBelowCompactionWarn(config32k, computeThresholds(32_000).warn - 1),
    ).toBe(true);
    // Below the 200K tier but far above the 32K one: green only while the
    // window comes from the config.
    expect(
      isBelowCompactionWarn(config32k, computeThresholds(200_000).warn - 1),
    ).toBe(false);
  });

  it('follows an autoCompactThreshold override, not DEFAULT_PCT', () => {
    const configHalf = {
      getContentGeneratorConfig: () => ({ contextWindowSize: 200_000 }),
      getAutoCompactThreshold: () => 0.5,
    } as unknown as Config;
    const overridden = computeThresholds(200_000, 0.5).warn; // 80_000
    // Pins this case's own teeth: if DEFAULT_PCT ever moved to 0.5 the two
    // tiers would coincide and the assertions below would stop discriminating.
    expect(overridden).not.toBe(computeThresholds(200_000).warn); // 147_000
    expect(isBelowCompactionWarn(configHalf, overridden - 1)).toBe(true);
    expect(isBelowCompactionWarn(configHalf, overridden)).toBe(false);
  });

  it('uses the default limit when the config reports no window at all', () => {
    // The `?.contextWindowSize ?? DEFAULT_TOKEN_LIMIT` arm no earlier case
    // reaches: a config without a generator config. Falling back to 0 instead
    // would put every prompt above the tier, so the cadence experiment would
    // never skip a turn and the paired runs would measure nothing.
    const configNoWindow = {
      getContentGeneratorConfig: () => undefined,
      getAutoCompactThreshold: () => undefined,
    } as unknown as Config;
    const configZeroWindow = {
      getContentGeneratorConfig: () => ({ contextWindowSize: 0 }),
      getAutoCompactThreshold: () => undefined,
    } as unknown as Config;
    expect(isBelowCompactionWarn(configNoWindow, 1_000)).toBe(true);
    expect(isBelowCompactionWarn(configZeroWindow, 1_000)).toBe(false);
  });
});

describe('computeThresholds', () => {
  it('32K window — degenerate ceiling, proportional floor governs auto', () => {
    // effectiveWindow 12K, ceiling = 12K - 13K = -1K (≤ 0) → auto falls back to
    // the proportional floor (0.85 * 32K).
    const t = computeThresholds(32_000);
    expect(t.warn).toBe(7_200); // auto - WARN_BUFFER = 27.2K - 20K
    expect(t.auto).toBe(27_200); // proportional floor: 0.85 * 32K
    expect(t.hard).toBe(30_200); // auto + HARD_BUFFER = 27.2K + 3K
    expect(t.effectiveWindow).toBe(12_000);
  });

  it('60K window — ceiling governs auto; hard stays above auto (issue #4945)', () => {
    // ceiling = ew(40K) - 13K = 27K < proportional(51K) → auto = ceiling.
    const t = computeThresholds(60_000);
    expect(t.warn).toBe(7_000); // auto - WARN_BUFFER = 27K - 20K
    expect(t.auto).toBe(27_000); // min(0.85*60K=51K, ew-13K=27K)
    expect(t.hard).toBe(37_000); // ew - HARD_BUFFER = 40K - 3K
    expect(t.hard).toBeGreaterThan(t.auto);
    expect(t.effectiveWindow).toBe(40_000);
  });

  it('128K window — ceiling governs auto (leaves room to compress)', () => {
    // ceiling = ew(108K) - 13K = 95K < proportional(108.8K) → auto = ceiling.
    // auto + SUMMARY_RESERVE = 95K + 20K = 115K ≤ 128K, so the summary fits.
    const t = computeThresholds(128_000);
    expect(t.warn).toBe(75_000); // auto - WARN_BUFFER = 95K - 20K
    expect(t.auto).toBe(95_000); // min(0.85*128K=108.8K, ew-13K=95K)
    expect(t.hard).toBe(105_000); // ew - HARD_BUFFER = 108K - 3K
    expect(t.effectiveWindow).toBe(108_000);
  });

  it('200K window — ceiling governs auto (167K), just below proportional', () => {
    // ceiling = ew(180K) - 13K = 167K < proportional(170K) → auto = 167K.
    const t = computeThresholds(200_000);
    expect(t.warn).toBe(147_000); // auto - WARN_BUFFER = 167K - 20K
    expect(t.auto).toBe(167_000); // min(0.85*200K=170K, ew-13K=167K)
    expect(t.hard).toBe(177_000); // ew - HARD_BUFFER = 180K - 3K
  });

  it('1M window — proportional governs auto (85%), never crowds the ceiling', () => {
    // proportional(850K) < ceiling(967K) → auto = 850K, not ~97% of the window.
    const t = computeThresholds(1_000_000);
    expect(t.warn).toBe(830_000); // auto - WARN_BUFFER = 850K - 20K
    expect(t.auto).toBe(850_000); // min(0.85*1M=850K, ew-13K=967K)
    expect(t.hard).toBe(977_000); // ew - HARD_BUFFER = 980K - 3K
  });

  it('extreme small window (10K) does not crash; returns sane values', () => {
    const t = computeThresholds(10_000);
    expect(t.auto).toBeGreaterThan(0);
    expect(t.warn).toBeGreaterThanOrEqual(0);
    expect(t.warn).toBeLessThanOrEqual(t.auto);
    expect(t.auto).toBeLessThanOrEqual(t.hard);
    // window < SUMMARY_RESERVE: effectiveWindow clamps to 0 and the ceiling is
    // negative, so auto falls back to the proportional floor (0.85 * 10K = 8.5K);
    // warn = max(0, 8.5K - 20K) = 0.
    expect(t.auto).toBe(8_500);
    expect(t.warn).toBe(0);
    expect(t.effectiveWindow).toBe(0);
  });

  it('zero window returns effectiveWindow=0 and non-negative tiers', () => {
    const t = computeThresholds(0);
    expect(t.effectiveWindow).toBe(0);
    expect(t.warn).toBe(0);
    expect(t.auto).toBe(0);
    expect(t.hard).toBe(0);
  });

  it('thresholds always satisfy warn <= auto < hard for non-zero windows', () => {
    for (const w of [
      10_000, 32_000, 60_000, 64_000, 128_000, 200_000, 256_000, 1_000_000,
    ]) {
      const t = computeThresholds(w);
      expect(t.warn).toBeLessThanOrEqual(t.auto);
      expect(t.auto).toBeLessThan(t.hard);
    }
  });

  describe('custom pct parameter', () => {
    it('uses DEFAULT_PCT when pct is not provided', () => {
      const defaultResult = computeThresholds(32_000);
      const explicitDefault = computeThresholds(32_000, 0.85);
      expect(explicitDefault).toEqual(defaultResult);
    });

    it('custom pct=0.5 lowers the proportional floor on a degenerate window', () => {
      // 32K: ceiling ≤ 0 → auto = proportional floor = 0.5 * 32K.
      const t = computeThresholds(32_000, 0.5);
      expect(t.auto).toBe(16_000); // 0.5 * 32K
      expect(t.warn).toBe(0); // max(0, 16K - 20K)
    });

    it('custom pct=0.9 raises the proportional floor on a degenerate window', () => {
      const t = computeThresholds(32_000, 0.9);
      expect(t.auto).toBe(28_800); // 0.9 * 32K
      expect(t.warn).toBe(8_800); // 28.8K - 20K
    });

    it('custom pct DOES pull auto earlier on large windows (ceiling semantics)', () => {
      // Under min-semantics the proportional term governs large windows, so a
      // lower pct compacts earlier — matching claude-code's Math.min override.
      const defaultResult = computeThresholds(1_000_000);
      const customPct = computeThresholds(1_000_000, 0.5);
      expect(defaultResult.auto).toBe(850_000); // 0.85 * 1M
      expect(customPct.auto).toBe(500_000); // 0.5 * 1M < ceiling(967K)
      expect(customPct.auto).toBeLessThan(defaultResult.auto);
    });

    it('custom pct preserves warn <= auto < hard invariant', () => {
      for (const pct of [0.3, 0.5, 0.6, 0.8, 0.9]) {
        for (const w of [10_000, 32_000, 128_000, 200_000]) {
          const t = computeThresholds(w, pct);
          expect(t.warn).toBeLessThanOrEqual(t.auto);
          expect(t.auto).toBeLessThan(t.hard);
        }
      }
    });

    it('pct=0 produces auto=0 for small windows (proportional floor is 0)', () => {
      const t = computeThresholds(32_000, 0);
      // 0 * 32000 = 0; ceiling is negative → auto = proportional floor = 0.
      expect(t.auto).toBe(0);
      // warn = max(0, 0 - WARN_BUFFER) = 0
      expect(t.warn).toBeLessThanOrEqual(t.auto);
      // hard is clamped to max(rawHard, auto + HARD_BUFFER)
      expect(t.hard).toBeGreaterThan(t.auto);
    });

    it('pct=1 sets proportional auto to full window; hard may equal auto for small windows', () => {
      const t = computeThresholds(32_000, 1);
      expect(t.auto).toBe(32_000);
      expect(t.warn).toBeLessThanOrEqual(t.auto);
      // For 32K window: hard = min(32000, max(effectiveWindow - HARD_BUFFER, 32000 + HARD_BUFFER)) = 32000
      expect(t.hard).toBeLessThanOrEqual(t.auto);
    });

    it('pct=1 on a large window: ceiling still caps auto below the window', () => {
      // Even at pct=1 the absolute ceiling governs, so auto never reaches the
      // full window — the key protection of the min-semantics.
      const t = computeThresholds(200_000, 1);
      expect(t.auto).toBe(167_000); // min(200K, ew-13K=167K)
      expect(t.hard).toBe(177_000); // ew - 3K
      expect(t.warn).toBeLessThanOrEqual(t.auto);
    });

    it('clamps negative pct to 0', () => {
      expect(computeThresholds(32_000, -0.5)).toEqual(
        computeThresholds(32_000, 0),
      );
    });

    it('clamps pct > 1 to 1', () => {
      expect(computeThresholds(32_000, 1.5)).toEqual(
        computeThresholds(32_000, 1),
      );
    });

    it('NaN pct falls back to DEFAULT_PCT (via Number.isFinite check)', () => {
      expect(computeThresholds(32_000, NaN)).toEqual(
        computeThresholds(32_000), // no pct arg = DEFAULT_PCT
      );
    });
  });
});

describe('ChatCompressionService.compress — summary and retained operation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** An inspect-repo turn ending in a read_file call awaiting its result. */
  const pendingReadHistory = (): Content[] => [
    userText('inspect the repository'),
    content(
      'model',
      fnCall('read_file', { file_path: 'README.md' }, 'tool-call-1'),
    ),
  ];
  const readResult = (output: string) =>
    content('user', fnResponse('read_file', { output }, 'tool-call-1'));

  it('sends only history before the latest complete response to the summary side-query', async () => {
    const runSideQuerySpy = spySideQuery('TEST SUMMARY', usage(100, 50));

    await compressWith(
      fakeChat(
        turns('first request', 'first reply', 'second request', 'second reply'),
      ),
      fakeConfig(),
      { trigger: 'manual' },
    );

    const calledWith = runSideQuerySpy.mock.calls[0]![1] as {
      contents: Array<{ parts: Array<{ text?: string }> }>;
    };
    // Three prefix entries + the summary directive; the last response is retained.
    expect(calledWith.contents).toHaveLength(4);
    expect(JSON.stringify(calledWith.contents)).not.toContain('second reply');
    expect(calledWith.contents[0].parts[0].text).toContain('first request');
  });

  it('includes a pending tool result in the summary side-query', async () => {
    const runSideQuerySpy = spySideQuery('TEST SUMMARY', usage(170_000, 500));

    const result = await compressWith(
      fakeChat(pendingReadHistory()),
      fakeConfig(),
      { trigger: 'auto', pendingUserMessage: readResult('README contents') },
    );

    const calledWith = runSideQuerySpy.mock.calls[0]![1] as {
      contents: Array<{
        parts: Array<{
          functionResponse?: { id?: string };
          text?: string;
        }>;
      }>;
    };
    expect(calledWith.contents).toHaveLength(4);
    expect(calledWith.contents[2].parts[0].functionResponse?.id).toBe(
      'tool-call-1',
    );
    expect(
      result.newHistory
        ?.at(-1)
        ?.parts?.some((part) => part.functionCall?.id === 'tool-call-1'),
    ).toBe(true);
  });

  it('does not subtract pending tool result tokens from original history', async () => {
    spySideQuery('TEST SUMMARY', usage(220_000, 500));

    const result = await compressWith(
      fakeChat(pendingReadHistory()),
      fakeConfig(),
      { trigger: 'auto', pendingUserMessage: readResult('x'.repeat(160_000)) },
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCount).toBeGreaterThan(0);
  });

  it('produces newHistory composed via composePostCompactHistory', async () => {
    spySideQuery('SUM_TXT', usage(170_000, 500));
    const withoutHint = await compressWith(
      fakeChat(turns('hi', 'hello', 'how are you', 'fine')),
      fakeConfig(),
      { trigger: 'manual' },
    );
    const path = '/project/chat.jsonl';
    const hint = buildCompactionTranscriptHint(path);
    const result = await compressWith(
      fakeChat(turns('hi', 'hello', 'how are you', 'fine')),
      fakeConfig(),
      {
        trigger: 'manual',
        getExistingTranscriptPath: async () => path,
      },
    );

    expect(result.newHistory).not.toBeNull();
    expect(result.newHistory![0].role).toBe('user');
    const firstPart = result.newHistory![0].parts?.[0] as { text?: string };
    expect(firstPart.text).toContain('SUM_TXT');
    expect(firstPart.text).toContain(hint);
    expect(result.info.newTokenCount).toBe(
      withoutHint.info.newTokenCount + Math.ceil((hint.length + 2) / 4),
    );
    expect(result.newHistory![1].role).toBe('model');
  });

  it('strips the prior hint from the real curated Summary parts before summarizing', async () => {
    const stale = buildCompactionTranscriptHint('/stale/chat.jsonl');
    const previousSummary = postCompactModule.postProcessSummary(
      'Earlier summary',
      stale,
    );
    const summarize = spySideQuery('SUM_TXT', usage(170_000, 500));
    const config = fakeConfig();
    const makeChat = (summary: string) =>
      new LlmChat(
        config,
        {},
        [
          userText('startup prelude'),
          ...turns(
            summary,
            'Got it. Thanks for the additional context!',
            'new prompt',
            'new reply',
          ),
        ],
        {} as ChatRecordingService,
      );
    const chat = makeChat(previousSummary);
    expect(chat.getHistoryShallow(true)[0].parts).toEqual([
      { text: 'startup prelude' },
      { text: previousSummary },
    ]);

    const result = await compressWith(chat, config, {
      trigger: 'manual',
      getExistingTranscriptPath: async () => '/current/chat.jsonl',
    });

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(summarize.mock.calls)).not.toContain('/stale');
    expect(JSON.stringify(summarize.mock.calls)).toContain('startup prelude');
    expect(chat.getHistoryShallow(true)[0].parts?.[1].text).toBe(
      previousSummary,
    );
    expect(result.newHistory?.[0].parts?.[0].text).toContain(
      buildCompactionTranscriptHint('/current/chat.jsonl'),
    );

    const noPrior = makeChat(
      postCompactModule.postProcessSummary('Earlier summary'),
    );
    const noPriorResult = await compressWith(noPrior, config, {
      trigger: 'manual',
      getExistingTranscriptPath: async () => '/current/chat.jsonl',
    });
    const oldHintTokens =
      estimateContentTokens(chat.getHistoryShallow(true).slice(0, 2)) -
      estimateContentTokens(noPrior.getHistoryShallow(true).slice(0, 2));
    expect(oldHintTokens).toBeGreaterThan(0);
    expect(result.info.newTokenCount).toBe(
      noPriorResult.info.newTokenCount - oldHintTokens,
    );
  });
});

describe('ChatCompressionService.compress cheap-gate uses computeThresholds.auto', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('on a 200K window with originalTokenCount=171K, falls through cheap-gate (above auto=167K)', () =>
    // 171K > 167K (computeThresholds(200K).auto = min(0.85 × 200K, ew − 13K)), cheap-gate lets through
    expectGate(true, 200_000, 171_000, { summary: SNAPSHOT_SUMMARY }));

  it('with custom threshold 0.5, triggers compression at lower token count (32K window)', () =>
    // computeThresholds(32000, 0.5).auto = 16000 (degenerate window: ceiling
    // ≤ 0, so auto falls back to the proportional floor 0.5 × 32K)
    // 20K > 16K → falls through cheap-gate
    expectGate(true, 32_000, 20_000, { threshold: 0.5 }));

  it('with default threshold, NOOPs at same token count (32K window, 20K tokens)', () =>
    // getAutoCompactThreshold returns undefined → default 0.85
    // computeThresholds(32000).auto = 27200 (degenerate → 0.85 × 32K)
    // 20K < 27.2K → NOOP
    expectGate(false, 32_000, 20_000));
});

describe('ChatCompressionService.compress cheap-gate runs against the full window', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('131K window NOOPs at 90K (auto = min(0.85 × 131072, ew − 13K) ≈ 98K)', () =>
    expectGate(false, 131_072, 90_000));

  it('does NOT fire early at 60K on a 131K window (no output reservation subtracted)', () =>
    // Under the retired #5957 reservation, 64K was subtracted from the
    // window and 60K would have triggered (auto ≈ 47K). With full-window
    // gating, auto ≈ 98K and 60K stays NOOP.
    expectGate(false, 131_072, 60_000));

  it('200K window NOOPs at 160K (auto = min(0.85 × 200K, ew − 13K) = 167K)', () =>
    expectGate(false, 200_000, 160_000));

  it('triggers above the full-window threshold (120K on a 131K window)', () =>
    // auto = min(0.85 × 131072 ≈ 111.4K, 131072 − 33K ≈ 98K) = 98K;
    // 120K crosses it.
    expectGate(true, 131_072, 120_000, { summary: SNAPSHOT_SUMMARY }));
});

describe('ChatCompressionService.compress — single-turn Node REPL image regression', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Real shape: the screenshot is nested inside functionResponse.parts,
  // exactly as coreToolScheduler.convertToFunctionResponse emits it — NOT
  // a top-level sibling. (The earlier sibling shape masked the bug where
  // extractRecentImages restored zero screenshots.)
  const screenshot = (data: string): Content =>
    content('user', {
      functionResponse: {
        name: 'mcp__node-repl__node_repl',
        response: { output: 'ok' },
        parts: [{ inlineData: { mimeType: 'image/png', data } }],
      } as unknown as NonNullable<Content['parts']>[number]['functionResponse'],
    });
  /** The user prompt, then one Safari screenshot call/result pair per image. */
  const screenshotSession = (prompt: string, images: string[]): Content[] => [
    ...turns(prompt),
    ...images.flatMap((data) => [
      content('model', fnCall('mcp__node-repl__node_repl', { app: 'Safari' })),
      screenshot(data),
    ]),
  ];

  it.each([false, true])(
    'counts restored images once with positive usage (pending call: %s)',
    async (pendingCall) => {
      const history = screenshotSession('Analyze screenshots.', [
        's1',
        's2',
        's3',
      ]);
      if (pendingCall) {
        history.push(content('model', fnCall('read_file', {}, 'pending')));
      }
      spySideQuery('S'.repeat(2000), usage(170_000, 500));
      const result = await compressWith(fakeChat(history), fakeConfig(), {
        trigger: 'auto',
      });
      expectCompressed(result);
      // A preserved image is already in the original count; only restored
      // images from the summarized prefix add new cost.
      expect(result.info.newTokenCount).toBeGreaterThanOrEqual(
        11_500 + (pendingCall ? 3 : 2) * 1600,
      );
      expect(result.info.newTokenCount).toBeLessThan(16_600);
      expect(result.newHistory).toHaveLength(pendingCall ? 4 : 5);
    },
  );

  it('rejects inflation when a restored file grows beyond the original context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-restore-cost-'));
    const file = join(dir, 'context.txt');
    writeFileSync(file, 'x'.repeat(17_600));
    try {
      const history = [
        userText('Read the file.'),
        content('model', fnCall('read_file', { file_path: file }, 'read')),
        content(
          'user',
          fnResponse('read_file', { output: 'Earlier content.' }, 'read'),
        ),
        modelText('Done.'),
      ];
      spySideQuery('Summary.', usage(3000, 100));
      const result = await compressWith(
        fakeChat(history),
        fakeConfig({ extra: { getTargetDir: () => dir } }),
        { originalTokenCount: 2000 },
      );
      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
      );
      expect(result.info.newTokenCount).toBeGreaterThan(4400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the user prompt verbatim in summary and restores 3 most recent screenshots', async () => {
    // Reproduces the "single-turn long task" scenario the rewrite targets:
    // ONE user message kicks off many tool calls. OLD behavior with the
    // split-point model: 0 entries preserved verbatim when compression
    // fires after a tool result (the common case). NEW behavior: summary
    // contains the user prompt verbatim (via 9-section prompt template's
    // "All user messages" section) + 3 most recent screenshots attached
    // as the image restoration block.
    const history = screenshotSession(
      'open Safari and read the first headline',
      ['s1', 's2', 's3', 's4', 's5'],
    );
    spySideQuery(
      'SUMMARY containing "open Safari and read the first headline" verbatim',
      usage(170_000, 500),
    );

    const result = await compressWith(fakeChat(history), fakeConfig(), {
      trigger: 'manual',
    });

    expect(result.newHistory).not.toBeNull();
    const flat = result.newHistory!;
    const flatText = flat
      .flatMap((c) => c.parts ?? [])
      .map((p) => (p as { text?: string }).text ?? '')
      .join('\n');

    // Assertion 1: summary text (mocked) carries the user prompt verbatim.
    expect(flatText).toContain('open Safari and read the first headline');

    // Assertion 2: restore s3/s4; s5 is retained verbatim in its tool result.
    const inlineDataParts = flat.flatMap((c) =>
      (c.parts ?? []).filter((p) =>
        (
          p as { inlineData?: { mimeType?: string } }
        ).inlineData?.mimeType?.startsWith('image/'),
      ),
    );
    expect(
      inlineDataParts.map(
        (p) => (p as { inlineData: { data: string } }).inlineData.data,
      ),
    ).toEqual(['s3', 's4']);
    // The newest screenshot remains inside its original tool response.
    expect(flat.at(-1)).toEqual(history.at(-1));
    expect(JSON.stringify(flat.at(-1))).toContain('s5');

    // Assertion 3: Image metadata header mentions the source tool and args.
    expect(flatText).toContain('mcp__node-repl__node_repl');
    expect(flatText).toContain('"app":"Safari"');
  });

  it('suppresses restoration attachments when compaction is payload-overflow driven (#10380)', async () => {
    // The 413 recovery exists because the serialized request exceeded the
    // gateway BYTE limit. Restoration re-embeds full-size image payloads the
    // slimmed side-query never carried, which would re-inflate the rebuilt
    // retry request straight back over the same limit and 413 it again.
    const bigImage = 'B'.repeat(60_000);
    const history = screenshotSession('open Safari', [
      bigImage,
      bigImage,
      bigImage,
    ]);
    spySideQuery('SUMMARY of the screenshot session', usage(170_000, 500));

    const result = await compressWith(fakeChat(history), fakeConfig(), {
      trigger: 'auto',
      requestPayloadTooLarge: true,
    });

    expect(result.newHistory).not.toBeNull();
    // The rebuilt retry request must be dominated by the summary that just
    // fit: no restored inlineData image payloads, no file-restoration blocks.
    const serialized = JSON.stringify(result.newHistory);
    expect(serialized).not.toContain('inlineData');
    expect(serialized).not.toContain(bigImage);
    expect(serialized).toContain('SUMMARY of the screenshot session');
  });

  it('suppresses file-restoration blocks too when compaction is payload-overflow driven (#10380)', async () => {
    // The suppression has two halves; the test above pins maxImages: 0 via
    // screenshots only. Large sessions are dominated by read_file blocks
    // (~20KB each) — re-embedding them through the maxFiles half would
    // re-inflate the rebuilt retry request past the same gateway byte
    // limit. Goes red if maxFiles reverts to tuning.maxRecentFiles.
    const dir = mkdtempSync(join(tmpdir(), 'qwen-10408-restore-'));
    const filePath = join(dir, 'notes.md');
    const fileBody = 'W3_FILE_RESTORATION_MARKER ' + 'x'.repeat(2_000);
    writeFileSync(filePath, fileBody, 'utf8');
    try {
      const history: Content[] = [
        userText('inspect the notes file'),
        content('model', fnCall('read_file', { file_path: filePath })),
        content('user', {
          functionResponse: {
            name: 'read_file',
            response: { output: 'file content read ok' },
          } as unknown as NonNullable<
            Content['parts']
          >[number]['functionResponse'],
        }),
        modelText('I read the notes.'),
        ...turns('final fresh user message', 'final model reply'),
      ];
      spySideQuery('SUMMARY of the file-reading session', usage(170_000, 500));
      // Restoration skips file paths outside the workspace root (Finding 4
      // guard), so point the fake workspace at the temp dir holding the file.
      const config = fakeConfig({ extra: { getTargetDir: () => dir } });

      // Control: on the token-driven path the recent read_file result IS
      // re-embedded (the fixture is alive).
      const restored = await compressWith(fakeChat(history), config, {
        trigger: 'auto',
      });
      expect(JSON.stringify(restored.newHistory)).toContain(
        'W3_FILE_RESTORATION_MARKER',
      );

      // Payload-overflow path: file restoration suppressed (maxFiles: 0).
      const suppressed = await compressWith(fakeChat(history), config, {
        trigger: 'auto',
        requestPayloadTooLarge: true,
      });
      expect(suppressed.newHistory).not.toBeNull();
      const serializedSuppressed = JSON.stringify(suppressed.newHistory);
      expect(serializedSuppressed).not.toContain('W3_FILE_RESTORATION_MARKER');
      expect(serializedSuppressed).not.toContain('Recently accessed file');
      expect(serializedSuppressed).toContain(
        'SUMMARY of the file-reading session',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ChatCompressionService.compress — customInstructions plumbing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const hookSystemWith = (firePreCompactEvent: unknown) => ({
    firePreCompactEvent,
    firePostCompactEvent: resolvedFn(),
  });
  // The HookSystem wrapper returns DefaultHookOutput | undefined to consumers
  // (see hookSystem.ts:274-287). Source code calls `result?.getAdditionalContext()`,
  // so mocks must expose that method — not the raw AggregatedHookResult shape
  // that hookEventHandler returns.
  const hookContext = (additionalContext: string) =>
    hookSystemWith(
      vi.fn().mockResolvedValue({
        isBlockingDecision: () => false,
        getAdditionalContext: () => additionalContext,
      }),
    );

  /**
   * Force-compress a 4-message history (passes the curatedHistory.length >= 2
   * guard) under `hookSystem`; returns the side-query systemInstruction.
   */
  async function systemInstruction(
    hookSystem?: unknown,
    o: Partial<CompressOptions> = {},
  ) {
    const spy = spySideQuery(
      '<state_snapshot>s</state_snapshot>',
      usage(1000, 500),
    );
    await compressWith(
      fakeChat(turns('u1', 'm1', 'u2', 'm2')),
      fakeConfig({ hookSystem }),
      o,
    );
    return (spy.mock.calls[0]![1] as { systemInstruction: string })
      .systemInstruction;
  }

  it('appends customInstructions to the side-query systemInstruction', async () => {
    const passed = await systemInstruction(undefined, {
      customInstructions: 'focus on the auth bug',
    });
    expect(passed).toContain('Additional Instructions:');
    expect(passed).toContain('focus on the auth bug');
  });

  it('does NOT fire PreCompact hook when curatedHistory.length < 2 (NOOP path)', async () => {
    // Contract: hooks with side effects (transcript dumps, external
    // notifications) should only fire when there is actually something to
    // compress. A history of [user-only] or [model-only] short-circuits to
    // NOOP — the hook must not be triggered for those.
    const firePreCompactEvent = resolvedFn();
    const firePostCompactEvent = resolvedFn();

    const result = await compressWith(
      fakeChat(turns('just one')),
      fakeConfig({ hookSystem: { firePreCompactEvent, firePostCompactEvent } }),
      {
        originalTokenCount: 1_000,
        customInstructions: 'should not reach the hook',
      },
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(firePreCompactEvent).not.toHaveBeenCalled();
    expect(firePostCompactEvent).not.toHaveBeenCalled();
  });

  it('forwards customInstructions verbatim to firePreCompactEvent', async () => {
    const firePreCompactEvent = resolvedFn();
    await systemInstruction(hookSystemWith(firePreCompactEvent), {
      customInstructions: 'focus auth',
    });
    expect(firePreCompactEvent).toHaveBeenCalledWith(
      PreCompactTrigger.Manual,
      'focus auth',
      undefined,
    );
  });

  it('appends PreCompact hook additionalContext when no user instructions', async () => {
    const passed = await systemInstruction(
      hookContext('prefer Chinese summaries'),
    );
    expect(passed).toContain('Additional Instructions:');
    expect(passed).toContain('prefer Chinese summaries');
  });

  it('orders user instructions before hook additionalContext', async () => {
    const passed = await systemInstruction(hookContext('HOOK_TEXT'), {
      customInstructions: 'USER_TEXT',
    });
    const userIdx = passed.indexOf('USER_TEXT');
    const hookIdx = passed.indexOf('HOOK_TEXT');
    expect(userIdx).toBeGreaterThan(-1);
    expect(hookIdx).toBeGreaterThan(-1);
    expect(userIdx).toBeLessThan(hookIdx);
  });

  it('omits the Additional Instructions block when neither source supplies any', async () => {
    expect(await systemInstruction()).not.toContain('Additional Instructions:');
  });

  it('caps hook additionalContext at MAX_HOOK_INSTRUCTIONS_CHARS', async () => {
    // A pathological hook returns far more context than the cap. It must be
    // clipped before entering the side-query prompt, mirroring the user-text
    // cap — otherwise an unbounded payload could trigger an unrecoverable PTL.
    const longCtx = 'H'.repeat(MAX_HOOK_INSTRUCTIONS_CHARS + 1500);
    const passed = await systemInstruction(hookContext(longCtx));
    const hCount = (passed.match(/H/g) ?? []).length;
    expect(hCount).toBe(MAX_HOOK_INSTRUCTIONS_CHARS);
    expect(hCount).toBeLessThan(longCtx.length);
  });
});

describe('ChatCompressionService.compress — plan-mode + subagent attachment wiring', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type BackgroundTask = {
    id: string;
    kind: string;
    description: string;
    status: string;
    startTime: number;
    isBackgrounded?: boolean;
  };
  const task = (
    id: string,
    status: string,
    startTime: number,
    isBackgrounded = true,
    kind = 'agent',
  ): BackgroundTask => ({
    id,
    kind,
    description: 'd',
    status,
    startTime,
    isBackgrounded,
  });

  function appStateConfig(
    // Typed as ApprovalMode (not string) so a future enum rename / value
    // change breaks the test at compile time instead of silently passing
    // because the literal happens to match the old value.
    approvalMode?: ApprovalMode,
    backgroundTasks: BackgroundTask[] = [],
  ) {
    return fakeConfig({
      approvalMode,
      extra: {
        getBackgroundTaskRegistry: () => ({ getAll: () => backgroundTasks }),
      },
    });
  }

  /** Force-compress with a stubbed composer; returns its spy and options. */
  async function composeCall(
    config: Config,
    history = turns('u1', 'm1', 'u2', 'm2'),
  ) {
    spySideQuery('<state_snapshot>s</state_snapshot>', usage(1000, 500));
    const composeSpy = vi
      .spyOn(postCompactModule, 'composePostCompactHistory')
      .mockResolvedValue(turns('s', 'ack'));
    await compressWith(fakeChat(history), config);
    const opts = composeSpy.mock.calls[0]![2] as {
      planModeActive?: boolean;
      runningSubagents?: Array<{ id: string; status: string }>;
    };
    return { composeSpy, opts };
  }

  it('passes planModeActive=true when getApprovalMode() returns PLAN', async () => {
    const { composeSpy, opts } = await composeCall(
      appStateConfig(ApprovalMode.PLAN),
    );
    expect(composeSpy).toHaveBeenCalledOnce();
    expect(opts.planModeActive).toBe(true);
  });

  it('passes planModeActive=false for non-plan approval modes', async () => {
    const { opts } = await composeCall(appStateConfig(ApprovalMode.AUTO_EDIT));
    expect(opts.planModeActive).toBe(false);
  });

  it('filters background tasks to backgrounded running/paused agent tasks only', async () => {
    const { opts } = await composeCall(
      appStateConfig(undefined, [
        task('r', 'running', 1),
        task('p', 'paused', 2),
        // Foreground agent (isBackgrounded: false): the parent is
        // synchronously awaiting it, so it does NOT belong in a
        // <background-tasks> roster even though it is running.
        task('fg', 'running', 3, false),
        task('c', 'completed', 4),
        task('f', 'failed', 5),
        task('x', 'cancelled', 6),
        // Non-agent kinds (shell, monitor) must also be excluded — they
        // do not have a "task" the post-compact agent should send_message
        // to, only the agent kind is interactive.
        task('s1', 'running', 7, true, 'shell'),
      ]),
    );
    // 'fg' is excluded by the isBackgrounded gate; c/f/x by status; s1 by kind.
    expect(opts.runningSubagents?.map((t) => t.id)).toEqual(['r', 'p']);
  });

  it('passes an empty runningSubagents array when the registry is missing', async () => {
    // getBackgroundTaskRegistry intentionally omitted to simulate older
    // SDK consumers / test harnesses that haven't wired it.
    const { opts } = await composeCall(fakeConfig(), turns('u1', 'm1'));
    expect(opts.runningSubagents).toEqual([]);
  });

  it('fallback path still injects plan-mode reminder + subagent snapshot when composePostCompactHistory throws', async () => {
    // Regression guard: the catch-fallback used to rebuild extraHistory by
    // hand with only summary+ack, silently dropping plan-mode enforcement and
    // the subagent roster. Both reminder builders are pure (no I/O), so the
    // failure that took out composePostCompactHistory must not take them out.
    // Use a large input / small output so the token-math lands COMPRESSED
    // (newToken = original - (input-1000) + output) rather than tripping the
    // inflation guard — we want to assert the fallback's *content*, not status.
    spySideQuery('<state_snapshot>s</state_snapshot>', usage(49_000, 1_500));
    vi.spyOn(postCompactModule, 'composePostCompactHistory').mockRejectedValue(
      new Error('EACCES: simulated restoration failure'),
    );
    const config = appStateConfig(ApprovalMode.PLAN, [
      {
        id: 'agent-bg',
        kind: 'agent',
        description: 'long-running background task',
        status: 'running',
        startTime: 1,
        isBackgrounded: true,
      },
    ]);

    const result = await compressWith(
      fakeChat(turns('u1', 'm1', 'u2', 'm2')),
      config,
      { originalTokenCount: 100_000 },
    );

    // Degraded success — not a failure (summary still reduces context).
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    const flat = (result.newHistory ?? [])
      .flatMap((c) => c.parts ?? [])
      .map((p) => (p as { text?: string }).text ?? '')
      .join('\n');
    expect(flat).toContain('<plan-mode-active>');
    expect(flat).toContain('<background-tasks>');
    expect(flat).toContain('agent-bg');
  });
});

// Regression tests for https://github.com/QwenLM/qwen-code/issues/7960
// The compression side-query used to always request a fixed
// maxOutputTokens=COMPACT_MAX_OUTPUT_TOKENS (20K). On a small-window
// deployment (e.g. vLLM --max-model-len 65536) whose prompt is already near
// the window, prompt + 20K exceeded the context window and the backend
// rejected the request with a 400 before the model generated anything. The
// side-query budget is now clamped to the window's remaining room.

// The issue's real deployment: vLLM with --max-model-len 65536.
const WINDOW = 65_536;

describe('issue #7960: compression side-query output budget vs small windows', () => {
  let service: ChatCompressionService;
  let mockChat: LlmChat;
  let mockConfig: Config;
  let capturedContents: Content[] | undefined;
  let capturedPromptTokens: number | undefined;
  let capturedMaxOutputTokens: number | undefined;
  let capturedModel: string | undefined;

  beforeEach(() => {
    capturedContents = undefined;
    capturedPromptTokens = undefined;
    capturedMaxOutputTokens = undefined;
    capturedModel = undefined;
    service = new ChatCompressionService();
    mockChat = {
      getHistory: vi.fn(),
      getHistoryShallow: vi.fn((curated?: boolean) =>
        mockChat.getHistory(curated),
      ),
    } as unknown as LlmChat;
    mockConfig = {
      getChatCompression: vi.fn(),
      getAutoCompactThreshold: vi.fn(),
      getBaseLlmClient: vi.fn(),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'test-model',
        contextWindowSize: WINDOW,
      }),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getModel: () => 'test-model',
      getCompactionModel: vi.fn(),
      getFastModel: vi.fn(),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getApprovalMode: () => 'default',
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
      }),
      getTargetDir: () => '/tmp/test-workspace',
    } as unknown as Config;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Emulates the vLLM/OpenAI-compatible backend preflight check:
  // prompt_tokens + max_tokens must fit the model window or the request is
  // rejected with a 400 before generation starts. With hitCap the mock model
  // additionally stops exactly at the requested budget and returns an unclosed
  // <state_snapshot>, like a real model that runs out of output tokens.
  // omitUsage drops the usage block, like the OpenAI-compatible providers
  // documented in chatCompressionService.ts that omit it on streamed
  // side-queries. usage replaces the reported counts, given the prompt the
  // mock estimated.
  function mockVllmBackend(
    window: number = WINDOW,
    hitCap = false,
    mockOpts: {
      omitUsage?: boolean;
      text?: string;
      usage?: (promptTokens: number) => {
        promptTokenCount: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        totalTokenCount?: number;
      };
    } = {},
  ) {
    const generateText = vi.fn(async (opts: GenerateTextOptions) => {
      const contents = opts.contents as Content[];
      capturedContents = contents;
      const systemText =
        typeof opts.systemInstruction === 'string'
          ? opts.systemInstruction
          : '';
      capturedModel = opts.model;
      capturedPromptTokens =
        estimateContentTokens(contents) + Math.ceil(systemText.length / 4);
      capturedMaxOutputTokens = (
        opts.config as { maxOutputTokens?: number } | undefined
      )?.maxOutputTokens;
      if (
        capturedMaxOutputTokens !== undefined &&
        capturedPromptTokens + capturedMaxOutputTokens > window
      ) {
        throw new Error(
          `400 BadRequestError: {"error":{"message":"This model's maximum ` +
            `context length is ${window} tokens. However, you requested ` +
            `${capturedMaxOutputTokens} output tokens and your prompt ` +
            `contains at least ${capturedPromptTokens} input tokens, for a ` +
            `total of at least ${capturedPromptTokens + capturedMaxOutputTokens} ` +
            `tokens."}}`,
        );
      }
      return {
        text:
          mockOpts.text ??
          (hitCap
            ? '<state_snapshot>truncated mid-content...'
            : '<state_snapshot>summary</state_snapshot>'),
        usage: mockOpts.omitUsage
          ? undefined
          : (mockOpts.usage?.(capturedPromptTokens) ?? {
              promptTokenCount: capturedPromptTokens,
              candidatesTokenCount: hitCap ? capturedMaxOutputTokens : 2_000,
            }),
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);
    return generateText;
  }

  /** Force-compress a `chars`-long user turn plus a short model reply. */
  function compressChars(chars: number, originalTokenCount: number) {
    vi.mocked(mockChat.getHistory).mockReturnValue(
      turns('x'.repeat(chars), 'ok'),
    );
    return service.compress(mockChat, {
      promptId: 'test-prompt-id',
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount,
    });
  }

  it('clamps maxOutputTokens so the request fits a 65K window with a ~45.5K prompt (manual /compress)', async () => {
    mockVllmBackend();

    // ~45,500 estimated tokens of history (chars/4), matching the issue's
    // real failed session ("Estimated prompt Tokens: 45512"). Before the fix
    // the fixed 20K budget overflowed the window and the backend 400 escaped
    // compress(). Now the budget is clamped and compression succeeds.
    const result = await compressChars(182_000, 45_000);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);

    // The budget was actually clamped below the fixed ceiling...
    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    // ...to window - prompt - safety margin (with a 2-token tolerance for
    // per-part vs combined ceil rounding between the service's estimate and
    // this mock's)...
    expect(capturedMaxOutputTokens).toBeLessThanOrEqual(
      WINDOW - capturedPromptTokens! - COMPACTION_BUDGET_SAFETY_MARGIN,
    );
    expect(capturedMaxOutputTokens).toBeGreaterThanOrEqual(
      WINDOW - capturedPromptTokens! - COMPACTION_BUDGET_SAFETY_MARGIN - 2,
    );
    // ...and the request now satisfies the backend invariant.
    expect(
      capturedPromptTokens! + capturedMaxOutputTokens!,
    ).toBeLessThanOrEqual(WINDOW);
  });

  it('still requests the full 20K budget on a large window', async () => {
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'test-model',
      contextWindowSize: 128_000,
    });
    mockVllmBackend(128_000);

    const result = await compressChars(182_000, 45_000);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(capturedMaxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
  });

  it('drops a summary truncated at the clamped budget instead of persisting it', async () => {
    // The truncation guard must compare against the budget actually
    // requested, not the fixed 20K ceiling: output can never exceed what
    // was requested, so against the ceiling the guard could never fire on a
    // clamped request and a truncated summary would be persisted.
    mockVllmBackend(WINDOW, true);

    const result = await compressChars(182_000, 45_000);
    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('keys the budget to the compaction model window when a distinct compaction model is kept', async () => {
    // Main window 65K, compaction model window 200K, ~60K history: the
    // guard keeps the compaction model, and the budget must clamp against
    // the receiving model's 200K window — not the main window, which would
    // needlessly shrink the summary ceiling to ~3.6K.
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue('compact-model');
    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
      { id: 'compact-model', contextWindowSize: 200_000 },
    ] as never[]);
    mockVllmBackend(200_000);

    const result = await compressChars(240_000, 60_000);
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(capturedModel).toBe('compact-model');
    expect(capturedMaxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
  });

  it('reduces a window-filling turn instead of sending a floored budget of 1 (#9455)', async () => {
    // 257,900 chars (~64.5K tokens) fills the window, which used to floor the
    // budget at 1 and send a request that could only return a fragment.
    const generateText = mockVllmBackend();

    const result = await compressChars(257_900, 65_000);
    // One request: the captured values are the first send's, not a retry's
    // after an overflow.
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(capturedMaxOutputTokens).toBeGreaterThanOrEqual(
      MIN_COMPACTION_OUTPUT_TOKENS,
    );
    // The reduction cuts the message to the payload-overflow cap.
    const longestText = Math.max(
      ...capturedContents!
        .flatMap((entry) => entry.parts ?? [])
        .map((part) => part.text?.length ?? 0),
    );
    expect(longestText).toBeLessThanOrEqual(
      PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP +
        slimmingModule.SLIM_TEXT_TRUNCATION_MARKER.length,
    );
    expect(
      capturedPromptTokens! + capturedMaxOutputTokens!,
    ).toBeLessThanOrEqual(WINDOW);
    expectCompressed(result);
  });

  it('accepts a complete summary whose local estimate exceeds a clamped budget when usage is missing', async () => {
    // The estimated branch of the truncation guard keeps the fixed 20K
    // ceiling precisely so estimator error on the usage-missing path cannot
    // drop complete summaries. ~50K history clamps the budget to ~13.5K;
    // a complete summary locally estimated at ~17K (between the clamped
    // budget and 20K) must still be persisted. Pins the provenance split:
    // comparing estimates against the clamped budget would drop it.
    mockVllmBackend(WINDOW, false, {
      omitUsage: true,
      text: '<state_snapshot>' + 'x'.repeat(68_000) + '</state_snapshot>',
    });

    const result = await compressChars(200_000, 50_000);
    // The budget was actually clamped below the ceiling...
    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    // ...yet the complete summary survives the guard.
    expectCompressed(result);
  });

  it('drops a clamped-cap fragment lacking a closed snapshot when usage is missing', async () => {
    // With a clamped budget and a local estimate the threshold comparison
    // cannot detect cap-hits: output never exceeds the requested budget and
    // the estimator tops out at ~1.5x actual tokens, so below ~2/3 of the
    // ceiling the estimate never reaches the fixed threshold. The
    // well-formedness gate must drop the unclosed fragment instead of
    // persisting it as COMPRESSED.
    // ~55K history clamps the budget to ~8.6K on the 65K window.
    mockVllmBackend(WINDOW, true, { omitUsage: true });

    const result = await compressChars(220_000, 55_000);
    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  /**
   * Usage from a server that counts the prompt above the local estimate and
   * stops the output where its window ends instead of rejecting the request:
   * the output stays below the budget requested, and the prompt and output
   * fill the window. The tests below that use it let the snapshot check alone
   * decide.
   */
  const windowFillingUsage = (promptTokens: number) => {
    const counted = Math.ceil(promptTokens * 1.2);
    return {
      promptTokenCount: counted,
      candidatesTokenCount: WINDOW - counted,
    };
  };

  it('drops a summary cut off mid-snapshot by a server that stopped at the end of its window', async () => {
    // The reported output stays below the budget requested, so the threshold
    // guard cannot fire; the unclosed snapshot at the end of the window is
    // the sign of the cut.
    mockVllmBackend(WINDOW, false, {
      text: '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expect(capturedMaxOutputTokens).toBeGreaterThan(
      windowFillingUsage(capturedPromptTokens!).candidatesTokenCount,
    );
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('keeps a 1,024-token margin below the window', () => {
    // The boundary rows below are written against the constant, so they
    // pin the comparison, not its size.
    expect(COMPACTION_BUDGET_SAFETY_MARGIN).toBe(1_024);
  });

  it.each([
    ['inside', COMPACTION_BUDGET_SAFETY_MARGIN - 1, 'dropped'],
    ['exactly', COMPACTION_BUDGET_SAFETY_MARGIN, 'dropped'],
    ['just outside', COMPACTION_BUDGET_SAFETY_MARGIN + 1, 'kept'],
  ])(
    'treats a server that stopped %s the margin short of its window as having filled it',
    async (_label, shortBy, outcome) => {
      // A server can stop its output a few hundred tokens short of the
      // window; within the margin, the unclosed snapshot is still a cut
      // (#15936 R3-5).
      mockVllmBackend(WINDOW, false, {
        text: '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
        usage: (promptTokens: number) => {
          const counted = Math.ceil(promptTokens * 1.2);
          return {
            promptTokenCount: counted,
            candidatesTokenCount: WINDOW - shortBy - counted,
          };
        },
      });

      const result = await compressChars(182_000, 45_000);

      if (outcome === 'dropped') {
        expectNoNewHistory(
          result,
          CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
        );
      } else {
        expectCompressed(result);
      }
    },
  );

  it('keeps an unclosed snapshot when the reported usage leaves the window room', async () => {
    // A model can end without closing the tag. Nothing capped this one: its
    // output is far below the budget and the window was not filled, so
    // dropping it would only trip the failure breaker.
    mockVllmBackend(WINDOW, false, {
      text: '<state_snapshot><overall_goal>port the parser</overall_goal>',
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it.each([
    [
      'only the prompt count is reported',
      { usage: () => ({ promptTokenCount: WINDOW - 100 }) },
    ],
    ['the usage is missing', { omitUsage: true }],
    // The reported prompt leaves the window room, but the output count is a
    // local estimate, which cannot show the output stopped short of the
    // window (#15936 R5-8).
    [
      'only a small prompt count is reported',
      { usage: () => ({ promptTokenCount: 10_000 }) },
    ],
  ])('drops an unclosed snapshot when %s', async (_label, usageOpts) => {
    // The output count is then a local estimate, so nothing shows the
    // window had room left; the summary is kept only on that proof. The
    // budget is the full ceiling, so the clamped-budget check cannot catch
    // it either (#15936 R4-8).
    mockVllmBackend(WINDOW, false, {
      text: '<state_snapshot><overall_goal>port the parser</overall_goal>',
      ...usageOpts,
    });

    const result = await compressChars(40_000, 12_000);

    expect(capturedMaxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('keeps a closed snapshot when only the prompt count is reported', async () => {
    mockVllmBackend(WINDOW, false, {
      usage: () => ({ promptTokenCount: WINDOW - 100 }),
    });

    const result = await compressChars(40_000, 12_000);

    expectCompressed(result);
  });

  it.each(
    [
      '\n<state_snap',
      '<',
      'Summary: <state_snap',
      'Summary: <state_snapshot>',
      'Summary: <state_snapshot>\n',
    ].flatMap((text) => [
      [text, 'filled the window', windowFillingUsage],
      [text, 'left the window room', undefined],
    ]),
  )(
    'drops a summary cut at or inside the snapshot opening tag (%j) when the usage %s',
    async (text, _label, usage) => {
      // A model does not stop at `<state_snap`, or right after opening the
      // snapshot; only a cut leaves either, so the usage cannot vouch for it.
      // The tag can follow prose on its line (#15936 R5-9, round 6).
      mockVllmBackend(WINDOW, false, { text, usage });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    },
  );

  it.each(
    [
      // After prose on its line, where the snapshot check does not look.
      'Here is the snapshot: <state_snapshot><overall_goal>port the parser</overall_goal><cur',
      '<state_snapshot><overall_goal>port the parser</overall_goal><cur',
      '<state_snapshot><overall_goal>port the parser</overall_go',
      '<state_snapshot><overall_goal>port the parser</',
      'Goal: port the parser. Next: <next_st',
    ].flatMap((text) => [
      [text, 'filled the window', windowFillingUsage],
      [text, 'left the window room', undefined],
    ]),
  )(
    'drops a summary that ends inside a tag (%j) when the usage %s',
    async (text, _label, usage) => {
      // A model does not stop halfway through a tag's name, whichever tag it
      // is and wherever it sits; only a cut leaves one (#15936 R8-2).
      mockVllmBackend(WINDOW, false, { text, usage });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    },
  );

  it.each([
    'Goal: port the parser. Latency stayed <5ms',
    'Goal: port the parser. Keep a < b',
    'Goal: port the parser. It returns Promise<void>',
  ])(
    'keeps a complete summary whose last words only look like a tag (%j)',
    async (text) => {
      mockVllmBackend(WINDOW, false, { text, usage: windowFillingUsage });

      const result = await compressChars(182_000, 45_000);

      expectCompressed(result);
    },
  );

  describe('reasoning tokens in the room check (#15936 R8-2)', () => {
    const UNCLOSED =
      '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the';
    const withAuthType = (authType: AuthType) =>
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
        model: 'test-model',
        contextWindowSize: WINDOW,
        authType,
      });

    it('drops an unclosed snapshot when reasoning reported apart from the output filled the window', async () => {
      // Gemini reports thoughts outside candidatesTokenCount, and both are
      // spent from the same output budget.
      withAuthType(AuthType.USE_GEMINI);
      mockVllmBackend(WINDOW, false, {
        text: UNCLOSED,
        usage: (promptTokens) => ({
          promptTokenCount: promptTokens,
          candidatesTokenCount: 2_000,
          thoughtsTokenCount: WINDOW - promptTokens - 2_000,
        }),
      });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    });

    it('keeps an unclosed snapshot when the output count already holds the reasoning', async () => {
      // Chat completions report reasoning inside the output count. Adding it
      // again would fill the window on paper and drop this summary.
      withAuthType(AuthType.USE_OPENAI);
      mockVllmBackend(WINDOW, false, {
        text: UNCLOSED,
        usage: (promptTokens) => {
          const output = Math.floor((WINDOW - promptTokens) * 0.6);
          return {
            promptTokenCount: promptTokens,
            candidatesTokenCount: output,
            thoughtsTokenCount: output - 500,
          };
        },
      });

      const result = await compressChars(182_000, 45_000);

      expectCompressed(result);
    });

    it('reads the usage by the provider the compaction model is sent on, not the main one', async () => {
      // The session runs on a provider whose output count holds the
      // reasoning; the summary comes from one that reports it apart, on a
      // window large enough that the compaction model is kept.
      const compactionWindow = 200_000;
      withAuthType(AuthType.USE_OPENAI);
      vi.mocked(mockConfig.getCompactionModel).mockReturnValue(
        `${AuthType.USE_GEMINI}:compact-model`,
      );
      vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
        { id: 'compact-model', contextWindowSize: compactionWindow },
      ] as never[]);
      mockVllmBackend(compactionWindow, false, {
        text: UNCLOSED,
        usage: (promptTokens) => ({
          promptTokenCount: promptTokens,
          candidatesTokenCount: 2_000,
          thoughtsTokenCount: compactionWindow - promptTokens - 2_000,
        }),
      });

      const result = await compressChars(182_000, 45_000);

      expect(capturedModel).toBe(`${AuthType.USE_GEMINI}:compact-model`);
      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    });

    it('reads a reported total over the provider’s convention', async () => {
      // The total shows the reasoning was spent on top of the output, so it
      // counts even on a provider whose output count usually holds it.
      withAuthType(AuthType.USE_OPENAI);
      mockVllmBackend(WINDOW, false, {
        text: UNCLOSED,
        usage: (promptTokens) => ({
          promptTokenCount: promptTokens,
          candidatesTokenCount: 2_000,
          thoughtsTokenCount: WINDOW - promptTokens - 2_000,
          totalTokenCount: WINDOW,
        }),
      });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    });

    describe('in the output-budget check (#15936 R11-2)', () => {
      const CLOSED =
        '<state_snapshot><overall_goal>port the parser</overall_goal></state_snapshot>';
      const REASONING = 5_000;

      it.each([
        ['an unclosed snapshot', UNCLOSED],
        ['a closed snapshot', CLOSED],
      ])(
        'drops %s when output and reasoning reported apart spend the budget',
        async (_label, text) => {
          // The server counts the prompt below the local estimate, so the
          // window shows room; only the budget shows the cut.
          withAuthType(AuthType.USE_GEMINI);
          mockVllmBackend(WINDOW, false, {
            text,
            usage: (promptTokens) => ({
              promptTokenCount: Math.floor(promptTokens * 0.9),
              candidatesTokenCount: capturedMaxOutputTokens! - REASONING,
              thoughtsTokenCount: REASONING,
            }),
          });

          const result = await compressChars(182_000, 45_000);

          expectNoNewHistory(
            result,
            CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
          );
        },
      );

      it('keeps a closed snapshot when output and reasoning stop one token short of the budget', async () => {
        withAuthType(AuthType.USE_GEMINI);
        mockVllmBackend(WINDOW, false, {
          text: CLOSED,
          usage: (promptTokens) => ({
            promptTokenCount: Math.floor(promptTokens * 0.9),
            candidatesTokenCount: capturedMaxOutputTokens! - REASONING - 1,
            thoughtsTokenCount: REASONING,
          }),
        });

        const result = await compressChars(182_000, 45_000);

        expectCompressed(result);
      });

      it('does not add reasoning the output count already holds', async () => {
        // Adding it again would put this output over the budget on paper.
        withAuthType(AuthType.USE_OPENAI);
        mockVllmBackend(WINDOW, false, {
          text: CLOSED,
          usage: (promptTokens) => ({
            promptTokenCount: Math.floor(promptTokens * 0.9),
            candidatesTokenCount: capturedMaxOutputTokens! - 1,
            thoughtsTokenCount: REASONING,
          }),
        });

        const result = await compressChars(182_000, 45_000);

        expectCompressed(result);
      });
    });
  });

  it('keeps a complete summary that quotes the compression directive', async () => {
    // Real models list the directive among the user's messages, <analysis>
    // tag included. An unclosed-block strip would cut the snapshot at that
    // quote and hide its closing tag.
    mockVllmBackend(WINDOW, false, {
      text:
        '<analysis>The user asked to port the parser.</analysis>\n' +
        '<state_snapshot>\n<all_user_messages>\n' +
        '"First, reason in your <analysis> block. Then, produce the ' +
        '<state_snapshot> XML."\n</all_user_messages>\n' +
        '<next_step>Finish the port.</next_step>\n</state_snapshot>',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it('keeps a complete summary that mentions the snapshot tag after closing it', async () => {
    // A trailing sentence that names the tag is not an open snapshot: the
    // first one opened was closed.
    mockVllmBackend(WINDOW, false, {
      text:
        '<state_snapshot><next_step>x</next_step></state_snapshot>\n' +
        'As instructed, I produced the <state_snapshot> XML.',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it('drops a summary cut off mid-snapshot after an analysis followed by a whole example snapshot mid-line', async () => {
    // Setting the closed analysis aside leaves the sentence after it, and the
    // example in that sentence reaches the check. Its tag is mid-line, so it
    // opens nothing: the real snapshot's line-start tag is the one checked.
    // An example inside the closed analysis never reached the check at all
    // (#15936 R3-12).
    mockVllmBackend(WINDOW, false, {
      text:
        '<analysis>The user asked to port the parser.</analysis> The format is <state_snapshot>...</state_snapshot>.\n' +
        '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('drops a summary cut off mid-snapshot after an analysis that quotes a whole example snapshot on its own line', async () => {
    // Without setting closed <analysis> blocks aside, the example's
    // line-start tag would be the one checked, and its closing tag would
    // stand in for the one the real snapshot never wrote.
    mockVllmBackend(WINDOW, false, {
      text:
        '<analysis>The format is:\n<state_snapshot>...</state_snapshot>\n</analysis>\n' +
        '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it.each([
    ['filled the window', windowFillingUsage],
    ['left the window room', undefined],
  ])(
    'drops a snapshot that follows an unclosed analysis when the usage %s',
    async (_label, usage) => {
      // The snapshot check sets only closed <analysis> blocks aside, while
      // the summary itself drops an unclosed one to the end, snapshot
      // included. That leaves nothing to keep, whatever the usage says.
      mockVllmBackend(WINDOW, false, {
        text:
          '<analysis>The user asked to port the parser.\n' +
          '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
        usage,
      });

      const result = await compressChars(182_000, 45_000);

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
      );
    },
  );

  it('drops a mid-snapshot cut whose prose example closes before the real opening', async () => {
    // The example's closing tag must not stand in for the real snapshot's:
    // the search for one starts at the line-start opening.
    mockVllmBackend(WINDOW, false, {
      text:
        'The format is <state_snapshot>x</state_snapshot>.\n' +
        '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('keeps a complete summary that uses no snapshot tags', async () => {
    mockVllmBackend(WINDOW, false, {
      text: 'Goal: port the parser. Done.',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it('keeps a complete summary whose prose only mentions the snapshot tag', async () => {
    // A tag named mid-sentence opens no block; only one that starts a line
    // does.
    mockVllmBackend(WINDOW, false, {
      text: 'Goal: port the parser. The previous attempt died mid-<state_snapshot>.',
      usage: windowFillingUsage,
    });

    const result = await compressChars(182_000, 45_000);

    expectCompressed(result);
  });

  it('drops a clamped-cap summary with no snapshot when usage is missing', async () => {
    // No tag opens, so only the clamped-budget clause can drop this: the
    // estimate cannot tell a complete summary from one the cap cut short.
    mockVllmBackend(WINDOW, false, {
      omitUsage: true,
      text: 'Goal: port the parser. Next: finish the',
    });

    const result = await compressChars(220_000, 55_000);

    expect(capturedMaxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  describe('computeCompactionOutputBudget', () => {
    it('returns the fixed ceiling when the window has ample room', () => {
      expect(computeCompactionOutputBudget(10_000, 128_000)).toBe(
        COMPACT_MAX_OUTPUT_TOKENS,
      );
    });

    it('clamps to the remaining room on the issue scenario', () => {
      // The issue's real numbers: ~45,537 prompt tokens in a 65,536 window.
      const budget = computeCompactionOutputBudget(45_537, 65_536);
      expect(budget).toBe(65_536 - 45_537 - COMPACTION_BUDGET_SAFETY_MARGIN);
      expect(45_537 + budget).toBeLessThan(65_536);
    });

    it('floors at 1 when the estimate already exceeds the window', () => {
      expect(computeCompactionOutputBudget(70_000, 65_536)).toBe(1);
    });
  });
});

describe('issue #9455: compression requests fit the receiving window', () => {
  interface SentRequest {
    contents: Content[];
    promptTokens: number;
    maxOutputTokens: number;
  }
  let mockConfig: Config;
  let sent: SentRequest[];

  beforeEach(() => {
    sent = [];
    mockConfig = fakeConfig({
      contextWindowSize: WINDOW,
      extra: { getCompactionModel: vi.fn(), getFastModel: vi.fn() },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A summary stopped mid-snapshot, as a cut-off output ends. */
  const CUT_SNAPSHOT =
    '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the';

  /**
   * A request body's size as a transport sends it: the local mark on what
   * the person typed is not sent.
   */
  const bodyChars = (contents: Content[]) =>
    JSON.stringify(contents, (key, value: unknown) =>
      key === 'partMetadata' ? undefined : value,
    ).length;

  /**
   * Counts each request at `ratio` times the local char/4 estimate (a real
   * tokenizer bills dense CJK text well above it) and rejects
   * `prompt + max_tokens > window` with `rejection(prompt, max_tokens)`.
   * `userTextRatio`, when set, bills the text of user turns at its own rate,
   * as a tokenizer does for CJK prose next to ASCII tool output. `window` is
   * the server's real window, which a self-hosted deployment can set below
   * the configured one.
   */
  function mockBackend(
    o: {
      ratio?: number;
      userTextRatio?: number;
      window?: number;
      outputTokens?: number;
      /** A model output cap the transport applies to `max_tokens`. */
      outputCap?: number;
      rejection?: (promptTokens: number, maxOutputTokens: number) => Error;
      alwaysReject?: boolean;
      /** A cap on the prompt alone, below the window. */
      inputLimit?: number;
      /**
       * Serve a prompt that fits but leaves its output too little room by
       * stopping the output at the window, mid-snapshot, instead of
       * rejecting the request.
       */
      stopAtWindow?: boolean;
      /**
       * A gateway's limit on the request body, in the characters
       * {@link bodyChars} counts: a larger body is refused with `rejection`
       * before the model sees it.
       */
      payloadLimit?: { chars: number; rejection: () => Error };
      /**
       * Tokens the summary needs. A smaller `max_tokens` stops it there,
       * mid-snapshot, and the usage reports the whole budget spent.
       */
      summaryTokens?: number;
      /** The summary to answer with, or one chosen by the request. */
      summary?: string | ((request: SentRequest) => string);
      /** Answer with no usage, as a provider that omits it does. */
      withoutUsage?: boolean;
      /**
       * Report the output only as the total less the prompt, with no output
       * count of its own, as some providers do.
       */
      totalUsageOnly?: boolean;
    } = {},
  ) {
    const window = o.window ?? WINDOW;
    const isUserText = (entry: Content, part: Part) =>
      entry.role === 'user' && typeof part.text === 'string';
    const split = (contents: Content[], userText: boolean) =>
      contents.map((entry) => ({
        ...entry,
        parts: (entry.parts ?? []).filter(
          (part) => isUserText(entry, part) === userText,
        ),
      }));
    // The provider bills a thought signature whether or not the local
    // estimate counts one, so the bill sets signatures aside from the
    // estimate and adds them back at char/4 (#15936 R5-1).
    const billed = (contents: Content[]) => {
      let signatureChars = 0;
      const unsigned = contents.map((entry) => ({
        ...entry,
        parts: (entry.parts ?? []).map((part) => {
          if (typeof part.thoughtSignature !== 'string') return part;
          signatureChars += part.thoughtSignature.length;
          const { thoughtSignature: _signature, ...rest } = part;
          return rest;
        }),
      }));
      return estimateContentTokens(unsigned) + Math.ceil(signatureChars / 4);
    };
    const generateText = vi.fn(async (opts: GenerateTextOptions) => {
      const contents = opts.contents as Content[];
      const systemText =
        typeof opts.systemInstruction === 'string'
          ? opts.systemInstruction
          : '';
      const ratio = o.ratio ?? 1;
      const promptTokens =
        o.userTextRatio === undefined
          ? Math.ceil(
              (billed(contents) + Math.ceil(systemText.length / 4)) * ratio,
            )
          : Math.ceil(
              (billed(split(contents, false)) +
                Math.ceil(systemText.length / 4)) *
                ratio +
                billed(split(contents, true)) * o.userTextRatio,
            );
      const maxOutputTokens = Math.min(
        (opts.config as { maxOutputTokens?: number } | undefined)
          ?.maxOutputTokens ?? 0,
        o.outputCap ?? Infinity,
      );
      // A copy, so a later write into the caller's parts cannot show up here.
      const request: SentRequest = {
        contents: structuredClone(contents),
        promptTokens,
        maxOutputTokens,
      };
      sent.push(request);
      if (o.payloadLimit && bodyChars(contents) > o.payloadLimit.chars) {
        throw o.payloadLimit.rejection();
      }
      if (o.summaryTokens !== undefined) {
        const cut = o.summaryTokens > maxOutputTokens;
        return {
          text: cut ? CUT_SNAPSHOT : '<state_snapshot>summary</state_snapshot>',
          usage: {
            promptTokenCount: promptTokens,
            candidatesTokenCount: Math.min(o.summaryTokens, maxOutputTokens),
          },
        };
      }
      if (
        o.stopAtWindow &&
        promptTokens <= window &&
        promptTokens + maxOutputTokens > window
      ) {
        return {
          text: CUT_SNAPSHOT,
          usage: {
            promptTokenCount: promptTokens,
            candidatesTokenCount: window - promptTokens,
          },
        };
      }
      if (
        o.alwaysReject ||
        promptTokens + maxOutputTokens > window ||
        promptTokens > (o.inputLimit ?? Infinity)
      ) {
        throw (
          o.rejection?.(promptTokens, maxOutputTokens) ??
          new Error(
            `prompt is too long: ${promptTokens} tokens > ${window} maximum`,
          )
        );
      }
      return {
        text:
          (typeof o.summary === 'function' ? o.summary(request) : o.summary) ??
          '<state_snapshot>summary</state_snapshot>',
        usage: o.withoutUsage
          ? undefined
          : o.totalUsageOnly
            ? {
                promptTokenCount: promptTokens,
                totalTokenCount: promptTokens + (o.outputTokens ?? 2_000),
              }
            : {
                promptTokenCount: promptTokens,
                candidatesTokenCount: o.outputTokens ?? 2_000,
              },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);
    return generateText;
  }

  /** The user's request, then `rounds` read_file calls of `outputChars`. */
  function toolSession(
    rounds: number,
    outputChars: number,
    extra: Content[] = [],
  ): Content[] {
    const history: Content[] = [userText('original request: port the parser')];
    for (let i = 0; i < rounds; i++) {
      history.push(content('model', fnCall('read_file', { i }, `c${i}`)));
      history.push(
        content(
          'user',
          fnResponse('read_file', { output: 'r'.repeat(outputChars) }, `c${i}`),
        ),
      );
      if (i === 0) history.push(...extra);
    }
    history.push(modelText('done'));
    return history;
  }

  function configureWindow(contextWindowSize: number) {
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'test-model',
      contextWindowSize,
    });
  }

  /** vLLM's wording when the prompt alone exceeds its window. */
  const vllmRejection = (window: number) => (promptTokens: number) =>
    new Error(
      `This model's maximum context length is ${window} tokens. However, ` +
        `your prompt contains ${promptTokens} input tokens, which exceeds ` +
        `this limit even without any output tokens.`,
    );

  /** vLLM's wording when tokenization stopped early: its window, no count. */
  const vllmCutOffRejection = (window: number) => () =>
    new Error(
      `This model's maximum context length is ${window} tokens. However, ` +
        `your prompt contains at least ${window + 1} input tokens, which ` +
        `exceeds this limit even without any output tokens.`,
    );

  /**
   * OpenAI's wording, shared by DeepSeek and older vLLM: the total counts
   * the requested output budget, and the parenthesis breaks it out.
   */
  const openAiRejection =
    (window: number) => (promptTokens: number, maxOutputTokens: number) =>
      new Error(
        `This model's maximum context length is ${window} tokens. However, ` +
          `you requested ${promptTokens + maxOutputTokens} tokens ` +
          `(${promptTokens} in the messages, ${maxOutputTokens} in the ` +
          `completion). Please reduce the length of the messages or completion.`,
      );

  /** SGLang's wording: the prompt's size, beside a limit it states as "of N". */
  const sglangRejection =
    (window: number) => (promptTokens: number, maxOutputTokens: number) =>
      new Error(
        `Requested token count exceeds the model's maximum context length ` +
          `of ${window} tokens. You requested a total of ` +
          `${promptTokens + maxOutputTokens} tokens: ${promptTokens} tokens ` +
          `from the input messages and ${maxOutputTokens} tokens for the ` +
          `completion.`,
      );

  function compressHistory(
    history: Content[],
    originalTokenCount: number,
    extra: Partial<CompressOptions> = {},
  ) {
    return new ChatCompressionService().compress(fakeChat(history), {
      promptId: 'p',
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount,
      ...extra,
    });
  }

  describe('keeping what the person typed in a reduced request', () => {
    const MARKER = slimmingModule.SLIM_TEXT_TRUNCATION_MARKER;
    const plainCut = (typed: string) =>
      typed.slice(0, PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP) + MARKER;
    const ASCII = 'port the parser. ';
    /** 20 characters a tokenizer bills well above char/4. */
    const CJK = '请把解析器移植到新的接口上，保留错误码。';

    /** `toolSession` whose request is `typed`, marked as typed or not. */
    function typedSession(
      typed: string,
      rounds: number,
      outputChars: number,
      marked = true,
    ): Content[] {
      const history = toolSession(rounds, outputChars);
      history[0] = {
        role: 'user',
        parts: [marked ? markTypedPrompt({ text: typed }) : { text: typed }],
      };
      return history;
    }
    const requestText = (request: SentRequest) =>
      request.contents[0]!.parts![0]!.text;

    /** Compresses the session unmarked, then marked, on one backend. */
    async function compare(
      typed: string,
      rounds: number,
      outputChars: number,
      backend: Parameters<typeof mockBackend>[0] = {},
    ) {
      mockBackend(backend);
      const plain = await compressHistory(
        typedSession(typed, rounds, outputChars, false),
        64_000,
      );
      const plainSends = sent.splice(0);
      const kept = await compressHistory(
        typedSession(typed, rounds, outputChars),
        64_000,
      );
      const keptSends = sent.splice(0);
      return { plain, kept, plainSends, keptSends };
    }

    it('keeps the typed text, with the output budget smaller by what it keeps', async () => {
      const typed = ASCII.repeat(700);
      const { plain, kept, plainSends, keptSends } = await compare(
        typed,
        12,
        20_000,
      );
      expectCompressed(plain);
      expectCompressed(kept);
      expect(plainSends).toHaveLength(1);
      expect(keptSends).toHaveLength(1);
      expect(requestText(plainSends[0]!)).toBe(plainCut(typed));
      expect(requestText(keptSends[0]!)).toBe(typed);
      expect(keptSends[0]!.maxOutputTokens).toBe(
        plainSends[0]!.maxOutputTokens -
          (typed.length - plainCut(typed).length),
      );
    });

    it('strips unsigned thoughts from the kept request as from the plain cut', async () => {
      // The plain cut drops unsigned thought parts (#18209). The kept
      // request drops them too, so it differs from the plain cut only by
      // the typed text, and its output budget is smaller by that text alone.
      const typed = ASCII.repeat(700);
      const withThought = (history: Content[]): Content[] =>
        history.map((entry, i) =>
          i === 1
            ? {
                ...entry,
                parts: [
                  { text: 'thinking. '.repeat(600), thought: true },
                  ...(entry.parts ?? []),
                ],
              }
            : entry,
        );
      mockBackend();
      const plain = await compressHistory(
        withThought(typedSession(typed, 12, 20_000, false)),
        64_000,
      );
      const plainSends = sent.splice(0);
      const kept = await compressHistory(
        withThought(typedSession(typed, 12, 20_000)),
        64_000,
      );
      const keptSends = sent.splice(0);
      expectCompressed(plain);
      expectCompressed(kept);
      expect(keptSends).toHaveLength(1);
      expect(requestText(keptSends[0]!)).toBe(typed);
      expect(
        keptSends[0]!.contents.some((entry) =>
          (entry.parts ?? []).some((part) => part.thought === true),
        ),
      ).toBe(false);
      expect(keptSends[0]!.maxOutputTokens).toBe(
        plainSends[0]!.maxOutputTokens -
          (typed.length - plainCut(typed).length),
      );
    });

    it('sends the plain cut when keeping the text would leave the summary under its minimum', async () => {
      const typed = ASCII.repeat(1_500);
      const { kept, plainSends, keptSends } = await compare(typed, 48, 5_200);
      expectCompressed(kept);
      expect(keptSends).toHaveLength(1);
      expect(requestText(keptSends[0]!)).toBe(plainCut(typed));
      expect(keptSends[0]!.maxOutputTokens).toBe(
        plainSends[0]!.maxOutputTokens,
      );
    });

    it('keeps no more than leaves the summary half of the plain budget', async () => {
      // Plain cut here leaves the 20,000-token cap; the cut keeps 4,000
      // characters and the marker, so 14,030 characters keep 10,000 more.
      const extra = (typed: string) => typed.length - plainCut(typed).length;
      const atHalf = 'a'.repeat(14_030);
      const pastHalf = 'a'.repeat(14_031);
      expect(extra(atHalf)).toBe(10_000);

      const kept = await compare(atHalf, 12, 20_000);
      expect(kept.plainSends[0]!.maxOutputTokens).toBe(20_000);
      expect(requestText(kept.keptSends[0]!)).toBe(atHalf);
      expect(kept.keptSends[0]!.maxOutputTokens).toBe(10_000);

      const plain = await compare(pastHalf, 12, 20_000);
      expect(requestText(plain.keptSends[0]!)).toBe(plainCut(pastHalf));
      expect(plain.keptSends[0]!.maxOutputTokens).toBe(20_000);
    });

    it('keeps no more than leaves the summary its minimum when that is above half the plain budget', async () => {
      // Plain cut here leaves 6,459 tokens, so half of it (3,230) is below
      // the 4,096-token minimum and the minimum decides: 6,393 characters
      // keep 2,363 more and leave the summary exactly the minimum.
      const extra = (typed: string) => typed.length - plainCut(typed).length;
      const atMinimum = 'a'.repeat(6_393);
      const pastMinimum = 'a'.repeat(6_394);
      expect(extra(atMinimum)).toBe(6_459 - MIN_COMPACTION_OUTPUT_TOKENS);

      const kept = await compare(atMinimum, 54, 5_200);
      expect(kept.plainSends[0]!.maxOutputTokens).toBe(6_459);
      expect(requestText(kept.keptSends[0]!)).toBe(atMinimum);
      expect(kept.keptSends[0]!.maxOutputTokens).toBe(
        MIN_COMPACTION_OUTPUT_TOKENS,
      );

      const plain = await compare(pastMinimum, 54, 5_200);
      expect(requestText(plain.keptSends[0]!)).toBe(plainCut(pastMinimum));
      expect(plain.keptSends[0]!.maxOutputTokens).toBe(6_459);
    });

    it('keeps dense CJK text without the request being rejected', async () => {
      const typed = CJK.repeat(600);
      const { kept, keptSends } = await compare(typed, 12, 20_000, {
        userTextRatio: 2.4,
      });
      expectCompressed(kept);
      expect(keptSends).toHaveLength(1);
      expect(requestText(keptSends[0]!)).toBe(typed);
    });

    it('sends the plain cut on the retry after a rejection', async () => {
      const typed = ASCII.repeat(700);
      mockBackend({ window: 25_000, rejection: vllmRejection(25_000) });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(2);
      expect(requestText(sent[0]!)).toBe(typed);
      expect(requestText(sent[1]!)).toBe(plainCut(typed));
    });

    it('sends the plain cut on the retry when it is one character shorter than the kept request', async () => {
      // Kept 4,031 characters against a plain cut of 4,030: char/4 rounds
      // both requests to the same estimate, and the retry must still be the
      // plain cut.
      const typed = 'a'.repeat(
        PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP + MARKER.length + 1,
      );
      mockBackend({ window: 25_000, rejection: vllmRejection(25_000) });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(2);
      expect(requestText(sent[0]!)).toBe(typed);
      expect(requestText(sent[1]!)).toBe(plainCut(typed));
    });

    it('sends the plain cut once when the kept reply has no usage and no snapshot', async () => {
      // A kept request is sized below the summary ceiling. With no output
      // count and no closed <state_snapshot>, the truncation check drops
      // its summary, which the plain cut, sized at the ceiling, keeps.
      const typed = ASCII.repeat(700);
      mockBackend({
        summary: 'A summary that skips the snapshot block.',
        withoutUsage: true,
      });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(2);
      expect(requestText(sent[0]!)).toBe(typed);
      expect(requestText(sent[1]!)).toBe(plainCut(typed));
    });

    // The fallback fires only for a reply the checks after the send drop:
    // each case below is kept by them, and sends the kept request alone
    // (#9455 R2-2, R3-3).
    it('sends once when the kept reply counts its output only as total less prompt', async () => {
      const typed = ASCII.repeat(700);
      mockBackend({
        summary: 'A summary that skips the snapshot block.',
        totalUsageOnly: true,
      });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(1);
      expect(requestText(sent[0]!)).toBe(typed);
    });

    it('sends once when the kept reply has no usage but a closed snapshot', async () => {
      const typed = ASCII.repeat(700);
      mockBackend({ withoutUsage: true });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(1);
      expect(requestText(sent[0]!)).toBe(typed);
    });

    // The kept request is tried as the cache-sharing request is: whatever
    // fails it, a rejection or a reply the checks after the send drop, the
    // plain cut is sent once in its place as main sends it, so keeping the
    // text never fails a compaction the plain cut completes (#9455, review
    // of 3c72d7a77f).
    describe('a kept request that fails is replaced by the plain cut, sent once', () => {
      const typed = ASCII.repeat(700);
      const gateway413 = () =>
        Object.assign(new Error('413 Request Entity Too Large'), {
          status: 413,
        });
      const unreadable400 = () =>
        Object.assign(
          new Error(
            '400 Request too large: the request exceeds the model limit',
          ),
          { status: 400 },
        );
      const ANALYSIS_ONLY =
        '<analysis>Only the reasoning came back.</analysis>';
      /** `answer` for the kept request, a whole snapshot for the plain cut. */
      const keptAnswers =
        (answer: string) =>
        (request: SentRequest): string =>
          requestText(request) === typed
            ? answer
            : '<state_snapshot>summary</state_snapshot>';

      /** The plain cut's body and budget, from the same session unmarked. */
      async function plainRequest() {
        mockBackend();
        await compressHistory(typedSession(typed, 12, 20_000, false), 64_000);
        const [plain] = sent.splice(0);
        return {
          chars: bodyChars(plain!.contents),
          maxOutputTokens: plain!.maxOutputTokens,
        };
      }

      it.each([
        ['a gateway 413', gateway413],
        ['a 400 in wording no context-length pattern reads', unreadable400],
      ])(
        'after %s that only the larger kept body gets',
        async (_label, rejection) => {
          const plain = await plainRequest();
          mockBackend({ payloadLimit: { chars: plain.chars, rejection } });
          const result = await compressHistory(
            typedSession(typed, 12, 20_000),
            64_000,
          );
          expectCompressed(result);
          expect(sent).toHaveLength(2);
          expect(requestText(sent[0]!)).toBe(typed);
          expect(requestText(sent[1]!)).toBe(plainCut(typed));
          expect(sent[1]!.maxOutputTokens).toBe(plain.maxOutputTokens);
        },
      );

      it('reports the plain cut’s own failure when it is refused too', async () => {
        mockBackend({ alwaysReject: true, rejection: gateway413 });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSION_FAILED_API_ERROR,
        );
        expect(sent).toHaveLength(2);
        expect(requestText(sent[0]!)).toBe(typed);
        expect(requestText(sent[1]!)).toBe(plainCut(typed));
      });

      it('gives the plain cut the overflow retry a first send gets', async () => {
        // The gateway refuses the kept body. The plain cut then overflows a
        // server window below the configured one and is retried smaller, as
        // main retries its first send.
        const plain = await plainRequest();
        mockBackend({
          window: 25_000,
          rejection: vllmRejection(25_000),
          payloadLimit: { chars: plain.chars, rejection: gateway413 },
        });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expectCompressed(result);
        expect(sent.map(requestText)).toEqual([
          typed,
          plainCut(typed),
          plainCut(typed),
        ]);
        expect(sent[2]!.maxOutputTokens).toBeLessThan(sent[1]!.maxOutputTokens);
      });

      it('after a context-length rejection that leaves no smaller request', async () => {
        // The server states a window the reduced input does not fit. The
        // plain cut is still sent once, as main sends it, and its own
        // rejection is reported.
        mockBackend({ window: 9_000, rejection: vllmRejection(9_000) });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
        );
        expect(sent.map(requestText)).toEqual([typed, plainCut(typed)]);
      });

      it('when the kept reply spends its whole output budget', async () => {
        // The summary needs 15,000 tokens: more than the kept budget, within
        // the plain cut's.
        const plain = await plainRequest();
        mockBackend({ summaryTokens: 15_000 });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expectCompressed(result);
        expect(sent).toHaveLength(2);
        expect(requestText(sent[0]!)).toBe(typed);
        expect(sent[0]!.maxOutputTokens).toBeLessThan(15_000);
        expect(requestText(sent[1]!)).toBe(plainCut(typed));
        expect(sent[1]!.maxOutputTokens).toBe(plain.maxOutputTokens);
      });

      it('when the kept reply ends inside a tag', async () => {
        // Cut whatever the usage says; a snapshot left open with room in
        // the window is kept (#15936 R4-8), so this one stops mid-tag.
        mockBackend({
          summary: keptAnswers(
            '<state_snapshot><overall_goal>port the parser</overall_goal><current_ta',
          ),
        });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expectCompressed(result);
        expect(sent.map(requestText)).toEqual([typed, plainCut(typed)]);
      });

      it('when the kept reply is only analysis', async () => {
        mockBackend({ summary: keptAnswers(ANALYSIS_ONLY) });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expectCompressed(result);
        expect(sent.map(requestText)).toEqual([typed, plainCut(typed)]);
      });

      it('and reports the plain cut’s own result when its reply fails too', async () => {
        mockBackend({ summary: ANALYSIS_ONLY, withoutUsage: true });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
        );
        expect(sent.map(requestText)).toEqual([typed, plainCut(typed)]);
      });
    });

    it('sends the plain cut when the request overflowed the payload limit', async () => {
      const typed = ASCII.repeat(700);
      mockBackend();
      await compressHistory(typedSession(typed, 12, 20_000), 64_000, {
        requestPayloadTooLarge: true,
      });
      expect(sent.length).toBeGreaterThan(0);
      expect(requestText(sent[0]!)).toBe(plainCut(typed));
    });

    it.each([
      ['ASCII billed at the estimate', ASCII, undefined],
      ['CJK billed at 2.4 times the estimate', CJK, 2.4],
    ])(
      'is accepted in one send wherever the plain cut is: %s',
      async (_label, unit, userTextRatio) => {
        // The guarantee: at up to a token a character, a request the server
        // accepts in its plain form is accepted with the text kept. The
        // summaries here (2,000 tokens) fit any kept budget, which keeps at
        // least half of the plain one.
        let keptUsed = 0;
        for (const [rounds, outputChars] of [
          [12, 20_000],
          [44, 5_200],
          [48, 5_200],
          [52, 5_200],
          [60, 4_500],
        ] as const) {
          for (const length of [3_000, 6_000, 9_000, 12_000, 18_000, 40_000]) {
            const typed = unit.repeat(Math.ceil(length / unit.length));
            const { plain, kept, plainSends, keptSends } = await compare(
              typed,
              rounds,
              outputChars,
              { userTextRatio },
            );
            if (requestText(keptSends[0]!) !== requestText(plainSends[0]!)) {
              keptUsed++;
            }
            if (
              plainSends.length === 1 &&
              plain.info.compressionStatus === CompressionStatus.COMPRESSED
            ) {
              expect(keptSends).toHaveLength(1);
              expect(kept.info.compressionStatus).toBe(
                CompressionStatus.COMPRESSED,
              );
            }
          }
        }
        expect(keptUsed).toBeGreaterThan(0);
      },
    );
  });

  /** Every response follows its call, and roles alternate. */
  function expectWellFormed(contents: Content[]) {
    const calls = new Set<string>();
    contents.forEach((entry, index) => {
      if (index > 0) expect(entry.role).not.toBe(contents[index - 1]!.role);
      for (const part of entry.parts ?? []) {
        if (part.functionCall?.id) calls.add(part.functionCall.id);
        if (part.functionResponse?.id) {
          expect(calls.has(part.functionResponse.id)).toBe(true);
        }
      }
      // ...and every call is answered by the turn after it.
      const answered = new Set(
        (contents[index + 1]?.parts ?? []).flatMap((part) =>
          part.functionResponse?.id ? [part.functionResponse.id] : [],
        ),
      );
      for (const part of entry.parts ?? []) {
        if (part.functionCall?.id) {
          expect(answered.has(part.functionCall.id)).toBe(true);
        }
      }
    });
  }

  const textOf = (contents: Content[]) =>
    contents
      .flatMap((entry) => entry.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');

  it('sends a request that already fits unchanged', async () => {
    mockBackend();
    const history = toolSession(4, 2_000);

    const result = await compressHistory(history, 3_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.contents.slice(0, -1)).toEqual(history);
    expect(sent[0]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
  });

  it('truncates the text to fit when that is enough', async () => {
    mockBackend();
    const history = toolSession(30, 12_000);

    const result = await compressHistory(history, 95_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    const request = sent[0]!.contents;
    expect(request[0]).toEqual(history[0]);
    expect(JSON.stringify(request)).toContain(
      slimmingModule.SLIM_TEXT_TRUNCATION_MARKER.trim(),
    );
    expect(sent[0]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(
      sent[0]!.promptTokens + sent[0]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
  });

  it('does not derive the post-compression count from a reduced request', async () => {
    mockBackend();
    const history = toolSession(30, 12_000);
    const originalTokenCount = estimateContentTokens(history) + 1_000;

    const result = await compressHistory(history, originalTokenCount);

    expectCompressed(result);
    expect(result.info.newTokenCount).toBeLessThan(10_000);
  });

  it('names a reduced request as the reason it estimates the post-compression count', async () => {
    // The provider's usage describes the reduced request, not the history
    // it replaces, so it is set aside on purpose; the log says so instead of
    // reporting it missing.
    const logger = { warn: vi.fn(), debug: vi.fn() };
    (
      mockConfig as unknown as { getDebugLogger: () => typeof logger }
    ).getDebugLogger = () => logger;
    mockBackend();
    const history = toolSession(30, 12_000);

    await compressHistory(history, estimateContentTokens(history) + 1_000);

    const lines = logger.debug.mock.calls.map((args) => String(args[0]));
    expect(lines.some((l) => l.includes('reduced compression request'))).toBe(
      true,
    );
    expect(lines.some((l) => l.includes('usage metadata missing'))).toBe(false);
  });

  it('fails locally with INPUT_TOO_LARGE when nothing fits the window', async () => {
    const generateText = mockBackend();
    configureWindow(2_048);

    const result = await compressHistory(toolSession(10, 12_000), 40_000);

    expect(generateText).not.toHaveBeenCalled();
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('fails locally with INPUT_TOO_LARGE on a payload-overflow compaction too', async () => {
    // That path cuts the text before sizing, so the reduction has nothing
    // left to cut; a request still too large is not sent with a budget
    // clamped below the minimum.
    const generateText = mockBackend();
    configureWindow(2_048);

    const result = await compressHistory(toolSession(10, 12_000), 40_000, {
      requestPayloadTooLarge: true,
    });

    expect(generateText).not.toHaveBeenCalled();
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it.each([
    ['an 8K window', 8_000, 6, 3_400],
    ['a 32K window', 32_000, 26, 4_000],
  ])(
    'sends a request that fits %s below the minimum with the room it leaves',
    async (_label, window, count, chars) => {
      // No part is long enough for the reduction to cut, so the request
      // leaves its summary less than the minimum. It still fits, so it is
      // sent with that room, as before the minimum (#15936 R3-7).
      mockBackend({ window, outputTokens: 500 });
      configureWindow(window);
      const history: Content[] = [];
      for (let i = 0; i < count; i++) {
        history.push(
          i % 2 === 0
            ? userText(`u${i} ` + 'a'.repeat(chars))
            : modelText(`m${i} ` + 'b'.repeat(chars)),
        );
      }

      const result = await compressHistory(history, window - 100);

      expectCompressed(result);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.maxOutputTokens).toBe(
        window - sent[0]!.promptTokens - COMPACTION_BUDGET_SAFETY_MARGIN,
      );
      expect(sent[0]!.maxOutputTokens).toBeLessThan(
        Math.min(MIN_COMPACTION_OUTPUT_TOKENS, window / 4),
      );
      // The reduction cut nothing, so the provider's usage still describes
      // the history it replaces and sizes the new count.
      expect(result.info.newTokenCount).toBe(
        window - 100 - (sent[0]!.promptTokens - 1_000) + 500,
      );
    },
  );

  it('drops a summary whose reported output reaches a budget below the minimum', async () => {
    // A request sent with less room than the minimum can be cut at that
    // budget. The server's own output count shows it: the summary is not
    // kept (#15936 R5-7).
    mockBackend({ window: 8_000, outputTokens: 2_000 });
    configureWindow(8_000);
    const history: Content[] = [];
    for (let i = 0; i < 6; i++) {
      history.push(
        i % 2 === 0
          ? userText(`u${i} ` + 'a'.repeat(3_400))
          : modelText(`m${i} ` + 'b'.repeat(3_400)),
      );
    }

    const result = await compressHistory(history, 7_900);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.maxOutputTokens).toBeLessThanOrEqual(2_000);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('sends a retry that fits below the minimum, as the first request is', async () => {
    // The rejection states a 32K window under the configured 40K. The
    // reduction cuts nothing and leaves the summary less than the minimum
    // in 32K, but the retry still fits and asks for less output than the
    // rejected request, so it is sent (#15936 R5-3).
    configureWindow(40_000);
    mockBackend({ window: 32_768, rejection: vllmRejection(32_768) });
    const history: Content[] = [];
    for (let i = 0; i < 38; i++) {
      history.push(
        i % 2 === 0
          ? userText(`u${i} ` + 'a'.repeat(3_000))
          : modelText(`m${i} ` + 'b'.repeat(3_000)),
      );
    }

    const result = await compressHistory(history, 39_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.contents).toEqual(sent[0]!.contents);
    expect(sent[1]!.maxOutputTokens).toBeLessThan(MIN_COMPACTION_OUTPUT_TOKENS);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(32_768);
  });

  it('does not send a request whose estimate leaves no room past the margin', async () => {
    // No part is long enough to cut, and the estimate sits inside the safety
    // margin below the window: the request would not fit, so it is not sent.
    const generateText = mockBackend({ window: 8_000 });
    configureWindow(8_000);
    const history: Content[] = [];
    for (let i = 0; i < 8; i++) {
      history.push(
        i % 2 === 0
          ? userText('a'.repeat(3_250))
          : modelText('b'.repeat(3_250)),
      );
    }

    const result = await compressHistory(history, 7_900);

    expect(generateText).not.toHaveBeenCalled();
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('sizes the first request for the thought signatures it replays', async () => {
    // Signed thought parts go out with their signatures: 30K tokens of text
    // plus 20K of signatures. Counting only the text leaves room for the full
    // output budget, and the provider rejects 50K + 20K against a 64K window
    // (#9455; #15936 R5-1).
    mockBackend();
    const signature = 's'.repeat(8_000);
    const history: Content[] = [userText('original request: port the parser')];
    for (let i = 0; i < 10; i++) {
      history.push({
        role: 'model',
        parts: [
          {
            text: 't'.repeat(2_000),
            thought: true,
            thoughtSignature: signature,
          },
          { text: 'm'.repeat(10_000) },
        ],
      });
      history.push(userText(`continue ${i}`));
    }
    history.push(modelText('done'));

    const result = await compressHistory(history, 50_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    expect(
      sent[0]!.contents
        .flatMap((entry) => entry.parts ?? [])
        .filter((part) => part.thoughtSignature === signature),
    ).toHaveLength(10);
    expect(sent[0]!.maxOutputTokens).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(
      sent[0]!.promptTokens + sent[0]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
  });

  it('retries when another attempt rides along in the error', async () => {
    // The error object also carries an earlier attempt's rejection. Read as a
    // count, its 310,000 once made the retry look hopeless (#15936 R3-2); no
    // count is read now, and its untyped limit sizes nothing.
    mockBackend({
      window: 32_768,
      ratio: 1.5,
      rejection: (promptTokens) =>
        Object.assign(
          new Error(
            `This model's maximum context length is 32768 tokens. However, your prompt contains ${promptTokens} input tokens, which exceeds this limit.`,
          ),
          {
            previousAttempt: {
              error: 'prompt is too long: 310000 tokens > 300000 maximum',
            },
          },
        ),
    });
    configureWindow(32_768);

    const result = await compressHistory(toolSession(8, 12_000), 30_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(32_768);
  });

  it('sends the reduced request when one rejection text also states an earlier attempt', async () => {
    // The text gives two sizes, so it gives none: the retry is sized from
    // the estimate inside the window the text states. Read first, the
    // earlier 310,000 made the retry look hopeless (#15936 R3-2).
    mockBackend({
      window: 40_000,
      ratio: 1.5,
      rejection: (promptTokens, maxOutputTokens) =>
        new Error(
          `Previous attempt: prompt is too long: 310000 tokens. Current: ` +
            `maximum context length is 40000 tokens. However, you requested ` +
            `${promptTokens + maxOutputTokens} tokens.`,
        ),
    });
    configureWindow(40_000);

    const result = await compressHistory(toolSession(8, 12_000), 30_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(40_000);
  });

  it('leaves a small window a quarter of it for the summary', async () => {
    // A fixed 4,096-token minimum would take half of an 8K window, so the
    // minimum scales down to a quarter of the window. This request leaves
    // room between the two, so it goes out as it is: under a 4,096 minimum
    // its 8,000-character output would have been cut first.
    mockBackend({ window: 8_000, outputTokens: 600 });
    configureWindow(8_000);
    const history = toolSession(1, 8_000);

    const result = await compressHistory(history, 4_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.maxOutputTokens).toBeGreaterThanOrEqual(2_000);
    expect(sent[0]!.maxOutputTokens).toBeLessThan(MIN_COMPACTION_OUTPUT_TOKENS);
    expect(
      sent[0]!.promptTokens + sent[0]!.maxOutputTokens,
    ).toBeLessThanOrEqual(8_000);
    expect(sent[0]!.contents.slice(0, -1)).toEqual(history);
    expect(JSON.stringify(sent[0]!.contents)).not.toContain(
      slimmingModule.SLIM_TEXT_TRUNCATION_MARKER.trim(),
    );
  });

  it('sizes the retry for the window the rejection reports', async () => {
    // A self-hosted server whose real window is below the configured one:
    // the rejection is the first place that window appears.
    mockBackend({ window: 16_384, rejection: vllmRejection(16_384) });

    const result = await compressHistory(toolSession(6, 12_000), 40_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(16_384);
    expect(textOf(sent[1]!.contents)).toContain(
      'original request: port the parser',
    );
  });

  it('sizes the retry for the window SGLang reports as "of N"', async () => {
    // Configured for 262,144 tokens, the retry keeps the full output budget,
    // and the reduced prompt overruns the server's window beside it. It fits
    // only with the quarter-window reserve the reported window gives.
    configureWindow(262_144);
    mockBackend({ window: WINDOW, rejection: sglangRejection(WINDOW) });

    const result = await compressHistory(toolSession(44, 5_200), 60_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.promptTokens + COMPACT_MAX_OUTPUT_TOKENS).toBeGreaterThan(
      WINDOW,
    );
    expect(sent[1]!.maxOutputTokens).toBe(WINDOW / 4);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
  });

  it('refuses locally when the reported window cannot hold a retry', async () => {
    mockBackend({ window: 2_048, rejection: vllmRejection(2_048) });

    const result = await compressHistory(toolSession(20, 6_000), 40_000);

    expect(sent).toHaveLength(1);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('admits a CJK-dense session the provider accepts (#9541 regression)', async () => {
    mockBackend({ ratio: 2.4 });
    const history = turns(
      '请把解析器移植到新的接口上。'.repeat(2_000),
      '好的，开始处理。'.repeat(2_000),
    );

    const result = await compressHistory(history, 40_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    // `sent` holds structured clones, which drop the prompt-id mark `turns`
    // puts on user entries, so the history is compared the same way.
    expect(sent[0]!.contents.slice(0, -1)).toEqual(structuredClone(history));
  });

  it('sends the reduced request when the rejection carries no counts', async () => {
    mockBackend({
      ratio: 2,
      rejection: () => new Error('400 context_length_exceeded'),
    });

    const result = await compressHistory(toolSession(20, 6_000), 60_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.promptTokens).toBeLessThan(sent[0]!.promptTokens);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
    // The reduction cuts text, not turns: the user's request survives and
    // every response still follows its call.
    expect(textOf(sent[1]!.contents)).toContain(
      'original request: port the parser',
    );
    expectWellFormed(sent[1]!.contents);
  });

  it('reports an API error when the one retry fails for another reason', async () => {
    // Only a second context-length rejection says the history is too large.
    // A 5xx on the retry is a plain API failure, which keeps the retry-able
    // advice instead of the new-session one (#15936 R3-4).
    let calls = 0;
    mockBackend({
      ratio: 2,
      alwaysReject: true,
      rejection: () =>
        ++calls === 1
          ? new Error('400 context_length_exceeded')
          : new Error('500 Internal Server Error'),
    });

    const result = await compressHistory(toolSession(20, 6_000), 60_000);

    expect(sent).toHaveLength(2);
    expectNoNewHistory(result, CompressionStatus.COMPRESSION_FAILED_API_ERROR);
  });

  it('holds the reserve on a large window to the output ceiling', async () => {
    // A quarter of a 131,072-token window is 32,768, past the ceiling a
    // compression request asks for (#15936 R3-6).
    mockBackend({
      window: 131_072,
      ratio: 1.5,
      rejection: (promptTokens) =>
        new Error(
          `prompt is too long: ${promptTokens} tokens > 131072 maximum`,
        ),
    });
    configureWindow(131_072);

    const result = await compressHistory(toolSession(26, 12_000), 120_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
  });

  it('leaves a retry no more than the reserve', async () => {
    // The rejection shows the estimate ran low. Sized from that estimate, the
    // retry asked for the full output budget and overran again; it is held
    // to the reserve, a quarter of the window.
    mockBackend({
      ratio: 1.5,
      window: 32_768,
      rejection: () =>
        new Error("This model's maximum context length is 32768 tokens."),
    });
    configureWindow(32_768);

    const result = await compressHistory(toolSession(8, 12_000), 30_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.maxOutputTokens).toBe(8_192);
  });

  it('drops a retry cut off at the end of the smaller window the rejection reported', async () => {
    // The rejection states the server's window but no count, so the retry is
    // sized from the estimate, which runs so low that even the reserve it
    // leaves overruns. The server stops the output where its window ends:
    // the cut shows against that window, not the larger one configured.
    mockBackend({
      ratio: 2.6,
      window: 32_768,
      stopAtWindow: true,
      rejection: vllmCutOffRejection(32_768),
    });

    const result = await compressHistory(toolSession(10, 12_000), 60_000);

    expect(sent).toHaveLength(2);
    expect(sent[1]!.promptTokens + sent[1]!.maxOutputTokens).toBeGreaterThan(
      32_768,
    );
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('gives up after one retry, as too large when the retry overflows too', async () => {
    mockBackend({ alwaysReject: true });

    const result = await compressHistory(toolSession(20, 6_000), 30_000);

    expect(sent).toHaveLength(2);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('does not retry errors other than a context overflow', async () => {
    mockBackend({
      alwaysReject: true,
      rejection: () => new Error('500 Internal Server Error'),
    });

    const result = await compressHistory(toolSession(20, 6_000), 30_000);

    expect(sent).toHaveLength(1);
    expectNoNewHistory(result, CompressionStatus.COMPRESSION_FAILED_API_ERROR);
  });

  it('resends the same input with a smaller output budget when the reduction cuts nothing', async () => {
    // No part is long enough to cut, but the first request asked for the
    // full output budget, more than the reserve: the retry asks for less
    // (#15936 R5-4). It is the one retry, so a second rejection ends it.
    mockBackend({ alwaysReject: true });

    const result = await compressHistory(turns('q', 'ok'), 2_000);

    expect(sent).toHaveLength(2);
    expect(sent[1]!.contents).toEqual(sent[0]!.contents);
    expect(sent[0]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    expect(sent[1]!.maxOutputTokens).toBe(WINDOW / 4);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('does not retry when neither the input nor the output budget can shrink', async () => {
    // Short messages leave nothing to cut, and the 8K window left the first
    // request less room than the reserve, so no retry asks for less.
    mockBackend({ window: 8_000, alwaysReject: true });
    configureWindow(8_000);
    const history: Content[] = [];
    for (let i = 0; i < 8; i++) {
      history.push(
        i % 2 === 0
          ? userText('a'.repeat(3_000))
          : modelText('b'.repeat(3_000)),
      );
    }

    const result = await compressHistory(history, 7_000);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.maxOutputTokens).toBeLessThanOrEqual(8_000 / 4);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
  });

  it('sizes the retry for a compaction model smaller than the main one', async () => {
    // The admission check keeps the first request inside the compaction
    // model's window by the estimate; the denser real count overruns it.
    // The retry is sized for that window, not the main model's.
    vi.mocked(mockConfig.getCompactionModel).mockReturnValue('small-model');
    vi.mocked(mockConfig.getAllConfiguredModels).mockReturnValue([
      { id: 'small-model', contextWindowSize: 32_768 },
    ] as never[]);
    mockBackend({ ratio: 1.5, window: 32_768 });

    const result = await compressHistory(toolSession(4, 9_600), 10_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.maxOutputTokens).toBeLessThanOrEqual(32_768 / 4);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(32_768);
  });

  it('estimates the post-compression count after a reduced retry', async () => {
    // The usage of a reduced request describes the request, not the history
    // it replaces.
    const logger = { warn: vi.fn(), debug: vi.fn() };
    (
      mockConfig as unknown as { getDebugLogger: () => typeof logger }
    ).getDebugLogger = () => logger;
    mockBackend({ ratio: 2 });
    const history = toolSession(20, 6_000);

    const result = await compressHistory(
      history,
      estimateContentTokens(history) + 1_000,
    );

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.contents).not.toEqual(sent[0]!.contents);
    const lines = logger.debug.mock.calls.map((args) => String(args[0]));
    expect(lines.some((l) => l.includes('reduced compression request'))).toBe(
      true,
    );
    expect(result.info.newTokenCount).toBeLessThan(10_000);
  });

  it('holds the retry to the configured window when the rejection states a larger one', async () => {
    // The message names a 131,072-token window the endpoint does not have. A
    // stated window only shrinks the retry: sized for 131,072, its reserve
    // would be the full 20,000; for the configured 65,536 it is 16,384.
    mockBackend({ ratio: 1.5, rejection: openAiRejection(131_072) });

    const result = await compressHistory(toolSession(16, 9_500), 60_000);

    expectCompressed(result);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.maxOutputTokens).toBe(WINDOW / 4);
    expect(
      sent[1]!.promptTokens + sent[1]!.maxOutputTokens,
    ).toBeLessThanOrEqual(WINDOW);
  });

  it('rethrows an abort that lands on a rejected request instead of retrying', async () => {
    const controller = new AbortController();
    mockBackend({
      alwaysReject: true,
      rejection: (promptTokens) => {
        controller.abort();
        return new Error(
          `prompt is too long: ${promptTokens} tokens > ${WINDOW} maximum`,
        );
      },
    });

    await expect(
      compressHistory(toolSession(20, 6_000), 30_000, {
        signal: controller.signal,
      }),
    ).rejects.toThrow('prompt is too long');
    expect(sent).toHaveLength(1);
  });

  it('compacts a session whose one user message is larger than the window', async () => {
    // The reduction cuts every text part, the user's messages included, so
    // one pasted message cannot keep the request over the window.
    mockBackend();
    const history = toolSession(10, 12_000, [
      modelText('noted'),
      userText('BEGIN ' + 'u'.repeat(500_000) + ' END?'),
    ]);
    const before = structuredClone(history);

    const result = await compressHistory(history, 200_000);

    expectCompressed(result);
    // The cut lands in the request, never in the chat's own history.
    expect(history).toEqual(before);
    expect(sent).toHaveLength(1);
    const text = textOf(sent[0]!.contents);
    expect(text).toContain('BEGIN ');
    expect(text).not.toContain(
      'u'.repeat(PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP + 1),
    );
  });

  it('strips unsigned historical thought parts on the cold path to preserve output budget', async () => {
    // Long reasoning sessions accumulate hundreds of thousands of unsigned
    // `thought: true` tokens. Cold compression does not share prompt cache, so
    // stripping them keeps the request well under the window and preserves the
    // full output budget while keeping visible turns intact.
    mockBackend();
    const history: Content[] = [userText('original request: port the parser')];
    for (let i = 0; i < 12; i++) {
      history.push({
        role: 'model',
        parts: [
          { text: 'r'.repeat(16_000), thought: true },
          { text: `visible reply ${i}` },
        ],
      });
      history.push(userText(`follow up ${i}`));
    }
    history.push(modelText('done'));

    const result = await compressHistory(history, 55_000);

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.maxOutputTokens).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    const wireText = textOf(sent[0]!.contents);
    expect(wireText).not.toContain('r'.repeat(100));
    expect(wireText).toContain('visible reply 0');
    expect(result.info.newTokenCount).toBeLessThan(10_000);
  });

  it.each([
    {
      name: 'empty visible text with budget spent on thoughts',
      text: '',
      thoughtsTokenCount: 9_800,
    },
    {
      name: 'unclosed <analysis> block with no <state_snapshot>',
      text: '<analysis>still summarizing long history without closing tag',
      thoughtsTokenCount: 3,
    },
  ])(
    'reports OUTPUT_TRUNCATED when reported output exhausts the budget on $name',
    async ({ text, thoughtsTokenCount }) => {
      // Provider-reported usage reaching the requested budget means output was
      // cut off even when stripping <analysis> leaves an empty summary.
      const generateText = vi.fn().mockImplementation(async (args) => {
        const maxOut =
          args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
        return {
          text,
          usage: {
            promptTokenCount: 30_000,
            candidatesTokenCount: maxOut,
            thoughtsTokenCount,
            totalTokenCount: 30_000 + maxOut,
          },
        };
      });
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        generateText,
      } as unknown as BaseLlmClient);

      const result = await compressHistory(
        [userText('fix the bug'), modelText('investigating')],
        30_000,
      );

      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    },
  );

  it('still reports EMPTY_SUMMARY for an unclosed <analysis> well below the output budget', async () => {
    const generateText = vi.fn().mockResolvedValue({
      text: '<analysis>only draft analysis, stopped early',
      usage: {
        promptTokenCount: 10_000,
        candidatesTokenCount: 120,
        totalTokenCount: 10_120,
      },
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(
      [userText('fix the bug'), modelText('investigating')],
      10_000,
    );

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
  });

  it('retries once with reduced input when a clamped output budget is exhausted before producing a summary', async () => {
    // Without thoughts, oversized tool outputs can clamp the cold budget below
    // COMPACT_MAX_OUTPUT_TOKENS (yet above MIN_COMPACTION_OUTPUT_TOKENS). If
    // the model spends that entire clamped budget inside <analysis> or
    // thinking, retrying once with reduced input restores the full output
    // budget and lets compression succeed.
    configureWindow(65_536);
    const budgets: number[] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      if (budgets.length === 1) {
        return {
          text: '<analysis>exhausted clamped budget before snapshot...',
          usage: {
            promptTokenCount: 54_000,
            candidatesTokenCount: maxOut,
            totalTokenCount: 54_000 + maxOut,
          },
        };
      }
      return {
        text: '<state_snapshot><overall_goal>recovered after input reduction</overall_goal></state_snapshot>',
        usage: {
          promptTokenCount: 18_000,
          candidatesTokenCount: 600,
          totalTokenCount: 18_600,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(toolSession(12, 17_500), 54_000);

    expectCompressed(result);
    expect(budgets).toHaveLength(2);
    expect(budgets[0]!).toBeGreaterThanOrEqual(MIN_COMPACTION_OUTPUT_TOKENS);
    expect(budgets[0]!).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
  });

  it('caps the clamped-budget empty-truncation retry to one attempt', async () => {
    configureWindow(65_536);
    const budgets: number[] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      return {
        text: '<analysis>still cut off even after reduction...',
        usage: {
          promptTokenCount: budgets.length === 1 ? 54_000 : 18_000,
          candidatesTokenCount: maxOut,
          totalTokenCount: (budgets.length === 1 ? 54_000 : 18_000) + maxOut,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(toolSession(12, 17_500), 54_000);

    expect(budgets).toHaveLength(2);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it.each([
    {
      name: 'candidates=0 and thoughts=maxOut without promptTokenCount',
      buildUsage: (maxOut: number) => ({
        candidatesTokenCount: 0,
        thoughtsTokenCount: maxOut,
      }),
    },
    {
      name: 'thoughts=maxOut with promptTokenCount and no candidatesTokenCount or totalTokenCount',
      buildUsage: (maxOut: number) => ({
        promptTokenCount: 54_000,
        thoughtsTokenCount: maxOut,
      }),
    },
  ])(
    'retries clamped budget and reports OUTPUT_TRUNCATED when partial usage reports $name',
    async ({ buildUsage }) => {
      configureWindow(65_536);
      const budgets: number[] = [];
      const generateText = vi.fn().mockImplementation(async (args) => {
        const maxOut =
          args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
        budgets.push(maxOut);
        return {
          text: '',
          usage: buildUsage(maxOut),
        };
      });
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        generateText,
      } as unknown as BaseLlmClient);

      const result = await compressHistory(toolSession(12, 17_500), 54_000);

      expect(budgets).toHaveLength(2);
      expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
      expectNoNewHistory(
        result,
        CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      );
    },
  );

  it('retries once when the clamped budget is cut inside a started <state_snapshot>', async () => {
    // The visible summary is non-empty but incomplete: the model opened the
    // snapshot and ran out of the clamped budget mid-content. The retry must
    // fire for this shape too, not only for an empty-after-strip body.
    configureWindow(65_536);
    const budgets: number[] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      if (budgets.length === 1) {
        return {
          text: '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
          usage: {
            promptTokenCount: 54_000,
            candidatesTokenCount: maxOut,
            totalTokenCount: 54_000 + maxOut,
          },
        };
      }
      return {
        text: '<state_snapshot><overall_goal>recovered after partial-snapshot retry</overall_goal></state_snapshot>',
        usage: {
          promptTokenCount: 18_000,
          candidatesTokenCount: 600,
          totalTokenCount: 18_600,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(toolSession(12, 17_500), 54_000);

    expectCompressed(result);
    expect(budgets).toHaveLength(2);
    expect(budgets[0]!).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
    expect(JSON.stringify(result.newHistory)).toContain(
      'recovered after partial-snapshot retry',
    );
  });

  it.each([
    {
      name: 'plain prose cut mid-sentence',
      cutText:
        'Summary of work so far: the user asked to port the parser and I',
    },
    {
      name: 'a closed snapshot followed by cut prose',
      cutText:
        '<state_snapshot><overall_goal>port the parser</overall_goal></state_snapshot> And then I continued to',
    },
  ])(
    'retries once when the clamped budget exhausts on $name (no shape predicate)',
    async ({ cutText }) => {
      // The retry keys off reported spend reaching the clamped budget — the
      // same condition the truncation guard drops on — not the visible shape,
      // so prose cuts and closed-snapshot-then-prose recover too.
      configureWindow(65_536);
      const budgets: number[] = [];
      const generateText = vi.fn().mockImplementation(async (args) => {
        const maxOut =
          args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
        budgets.push(maxOut);
        if (budgets.length === 1) {
          return {
            text: cutText,
            usage: {
              promptTokenCount: 54_000,
              candidatesTokenCount: maxOut,
              totalTokenCount: 54_000 + maxOut,
            },
          };
        }
        return {
          text: '<state_snapshot><overall_goal>recovered prose cut</overall_goal></state_snapshot>',
          usage: {
            promptTokenCount: 18_000,
            candidatesTokenCount: 600,
            totalTokenCount: 18_600,
          },
        };
      });
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        generateText,
      } as unknown as BaseLlmClient);

      const result = await compressHistory(toolSession(12, 17_500), 54_000);

      expectCompressed(result);
      expect(budgets).toHaveLength(2);
      expect(budgets[0]!).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
      expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
    },
  );

  it('drops non-empty prose cut at budget when usage reports only promptTokenCount and thoughtsTokenCount', async () => {
    // When a provider omits candidatesTokenCount and totalTokenCount but
    // reports thoughtsTokenCount hitting the requested output budget alongside
    // non-empty plain prose, the local text estimate fallback must not mask
    // the provider-reported budget exhaustion.
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      return {
        text: 'Summary of work so far: the user asked to port the parser and I',
        usage: {
          promptTokenCount: 10_000,
          thoughtsTokenCount: maxOut,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(
      [userText('fix the bug'), modelText('investigating')],
      10_000,
    );

    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  it('still accepts non-empty prose when thoughtsTokenCount-only usage stays well below the output budget', async () => {
    const generateText = vi.fn().mockResolvedValue({
      text: 'Summary of work so far: parser ported and verified.',
      usage: {
        promptTokenCount: 10_000,
        thoughtsTokenCount: 250,
      },
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(
      [userText('fix the bug'), modelText('investigating')],
      10_000,
    );

    expectCompressed(result);
  });

  it('strips unsigned thoughts from the reduced retry payload (combined oversized-text + thought fixture)', async () => {
    // getColdInput strips the thoughts so the first budget is clamped but
    // sendable; reduceColdInput must strip them again on the retry, otherwise
    // the reduced estimate stays large and the retry never frees headroom.
    configureWindow(65_536);
    const history: Content[] = [userText('original request: port the parser')];
    for (let i = 0; i < 12; i++) {
      history.push({
        role: 'model',
        parts: [
          { text: 'q'.repeat(16_000), thought: true },
          fnCall('read_file', { i }, `c${i}`),
        ],
      });
      history.push(
        content(
          'user',
          fnResponse('read_file', { output: 'r'.repeat(17_500) }, `c${i}`),
        ),
      );
    }
    history.push(modelText('done'));

    const budgets: number[] = [];
    const retryContents: Content[][] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      retryContents.push(args.contents as Content[]);
      if (budgets.length === 1) {
        return {
          text: '',
          usage: {
            promptTokenCount: 53_000,
            candidatesTokenCount: maxOut,
            totalTokenCount: 53_000 + maxOut,
          },
        };
      }
      return {
        text: '<state_snapshot><overall_goal>combined fixture recovered</overall_goal></state_snapshot>',
        usage: {
          promptTokenCount: 12_000,
          candidatesTokenCount: 500,
          totalTokenCount: 12_500,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(history, 53_000);

    expectCompressed(result);
    expect(budgets).toHaveLength(2);
    expect(budgets[1]!).toBeGreaterThan(budgets[0]!);
    expect(textOf(retryContents[1]!)).not.toContain('q'.repeat(100));
    expect(textOf(retryContents[1]!)).not.toContain('r'.repeat(5_000));
  });

  it('does not retry a clamped-budget truncation when reduction cannot free any budget', async () => {
    // Every part is below PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP (4,000 chars),
    // so reduceColdInput() cannot shrink the request or raise the clamped
    // budget. The growth guards must stop a pointless (or unbounded) retry.
    configureWindow(65_536);
    const budgets: number[] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      const maxOut = args.config?.maxOutputTokens ?? COMPACT_MAX_OUTPUT_TOKENS;
      budgets.push(maxOut);
      if (budgets.length > 5) {
        throw new Error('unbounded clamped-budget retry loop');
      }
      return {
        text: '<analysis>exhausted clamped budget without shrinking room',
        usage: {
          promptTokenCount: 54_000,
          candidatesTokenCount: maxOut,
          totalTokenCount: 54_000 + maxOut,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await compressHistory(toolSession(60, 3_500), 54_000);

    expect(budgets).toHaveLength(1);
    expect(budgets[0]!).toBeGreaterThanOrEqual(MIN_COMPACTION_OUTPUT_TOKENS);
    expect(budgets[0]!).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expectNoNewHistory(
      result,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });
});

describe('ChatCompressionService auxiliary timing scope', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs the compaction side query inside the auxiliary timing context', async () => {
    let observed = false;
    vi.spyOn(sideQueryModule, 'runSideQuery').mockImplementation(async () => {
      observed = isAuxiliaryRequestTiming();
      return {
        text: '<summary>done</summary>',
        usage: usage(100, 50),
      } as never;
    });

    await compressWith(
      fakeChat(
        turns('first request', 'first reply', 'second request', 'second reply'),
      ),
      fakeConfig(),
      { trigger: 'manual' },
    );

    expect(observed).toBe(true);
  });
});
