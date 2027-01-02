/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChatCompressionService,
  type CompressOptions,
} from './chatCompressionService.js';
import type { Content } from '@google/genai';
import { CompressionStatus } from '../core/turn.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { tokenLimit } from '../core/tokenLimits.js';
import type { LlmChat } from '../core/llm-chat.js';
import type { Config } from '../config/config.js';
import type { BaseLlmClient } from '../core/baseLlmClient.js';
import { estimateContentTokens } from './tokenEstimation.js';
import { modelText, userText } from '../test-utils/model-fixtures.js';

vi.mock('../telemetry/uiTelemetry.js');
vi.mock('../core/tokenLimits.js');
vi.mock('../telemetry/loggers.js');

/** Alternating user/model text turns, starting with the user. */
const turns = (...texts: string[]): Content[] =>
  texts.map((text, i) => (i % 2 ? modelText(text) : userText(text)));
/** The first `n` of the `msg1`..`msg4` turns. */
const msgs = (n = 4) => turns(...['msg1', 'msg2', 'msg3', 'msg4'].slice(0, n));
/** Side-query usage; every fixture here has total = prompt + candidates. */
const usage = (promptTokenCount: number, candidatesTokenCount: number) => ({
  promptTokenCount,
  candidatesTokenCount,
  totalTokenCount: promptTokenCount + candidatesTokenCount,
});

describe('ChatCompressionService token accounting across count scales', () => {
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

  /** Point getBaseLlmClient at a generateText resolving `{ text, usage }`. */
  function mockGenerate(text: string, u: object) {
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText: vi.fn().mockResolvedValue({ text, usage: u }),
    } as unknown as BaseLlmClient);
  }

  /** Seed the history, the original token count and the window. */
  function arrange(history: Content[], originalTokenCount: number) {
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'gemini-pro',
      contextWindowSize: 200_000,
    } as unknown as ReturnType<typeof mockConfig.getContentGeneratorConfig>);
    return (o: Partial<CompressOptions> = {}) =>
      service.compress(mockChat, {
        promptId: 'test-prompt-id',
        force: true,
        config: mockConfig,
        consecutiveFailures: 0,
        originalTokenCount,
        ...o,
      });
  }

  const SNAPSHOT = '<state_snapshot>summary</state_snapshot>';

  it('keeps the provider arithmetic when the original count covers the summarized part', async () => {
    // 100 - (1100 - 1000) + 50 = 50
    mockGenerate(SNAPSHOT, usage(1100, 50));

    const result = await arrange(msgs(), 100)();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCount).toBe(50);
    expect(result.info).not.toHaveProperty('summaryExceedsSummarizedHistory');
  });

  it('does not let a larger provider count wipe out the summary', async () => {
    // The session resumed, so the original count is the local estimate of a
    // token-dense history; the provider counts the same history far higher.
    const history = turns(
      ...Array.from({ length: 20 }, (_, i) => `${i} ${'x'.repeat(2_000)}`),
    );
    const originalTokenCount = estimateContentTokens(history);
    mockGenerate(SNAPSHOT, usage(50_000, 500));

    const result = await arrange(history, originalTokenCount)();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.originalTokenCount).toBe(originalTokenCount);
    expect(result.info.newTokenCount).toBeGreaterThanOrEqual(
      estimateContentTokens(result.newHistory!),
    );
    expect(result.info.newTokenCount).toBeLessThan(originalTokenCount);
  });

  it('does not hold the local estimate against the original count when the counts are not on one scale', async () => {
    // The provider counts the summarized history at 3,000 tokens against an
    // original count of 300, and the summary at 1,000: a reduction by the
    // provider's own numbers. `main` accepted it as well, but reported the
    // compacted history at zero tokens.
    mockGenerate(
      `<state_snapshot>${'y'.repeat(5_000)}</state_snapshot>`,
      usage(4_000, 1_000),
    );

    const result = await arrange(msgs(2), 300)();

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCount).toBeGreaterThanOrEqual(
      estimateContentTokens(result.newHistory!),
    );
  });

  it('still rejects a summary the provider counts at least as large as the history it replaced', async () => {
    // Summarized history 500 by the provider's count, against an original
    // count of 300; the summary is 500 as well.
    mockGenerate(SNAPSHOT, usage(1_500, 500));

    const result = await arrange(msgs(2), 300)();

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    );
    expect(result.newHistory).toBeNull();
    expect(result.info.summaryExceedsSummarizedHistory).toBe(true);
  });

  it('counts the restored blocks as added cost when judging the summary', async () => {
    // Summarized history 500 by the provider's count and the summary 480: the
    // smaller on its own. A transcript hint restores some twenty tokens more,
    // and with them the summary is not smaller than what it replaced.
    mockGenerate(SNAPSHOT, usage(1_500, 480));
    const withTranscript = {
      getExistingTranscriptPath: async () =>
        '/tmp/test-workspace/chats/p.jsonl',
    };

    const bare = await arrange(msgs(2), 300)();
    const hinted = await arrange(msgs(2), 300)(withTranscript);

    expect(bare.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(hinted.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    );
    expect(hinted.info.summaryExceedsSummarizedHistory).toBe(true);
  });
});
