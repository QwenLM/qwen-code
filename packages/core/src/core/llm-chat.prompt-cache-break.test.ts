/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Which compactions LlmChat reports to the prompt cache check. These cases
 * live beside llm-chat.test.ts with a copy of the setup they use, so that
 * file does not keep growing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { ChatCompressionService } from '../services/chatCompressionService.js';
import { notePromptCacheRewrite } from '../telemetry/prompt-cache-break-tracking.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { content, userText } from '../test-utils/model-fixtures.js';
import { LlmChat } from './llm-chat.js';
import { CompressionStatus, type ChatCompressionInfo } from './turn.js';

vi.mock('../telemetry/prompt-cache-break-tracking.js');
vi.mock('../telemetry/loggers.js', () => ({
  logToolResultSize: vi.fn(),
  logChatCompression: vi.fn(),
}));
vi.mock('../telemetry/uiTelemetry.js', () => ({
  uiTelemetryService: {
    setLastPromptTokenCount: vi.fn(),
    setLastCachedContentTokenCount: vi.fn(),
  },
}));

let mockConfig: Config;

beforeEach(() => {
  vi.clearAllMocks();
  mockConfig = {
    getSessionId: () => 'test-session-id',
    getProjectRoot: vi.fn().mockReturnValue('/test/project/root'),
    getToolRegistry: vi.fn().mockReturnValue({ getTool: vi.fn() }),
    getContentGeneratorConfig: vi
      .fn()
      .mockReturnValue({ authType: 'gemini', model: 'test-model' }),
    getModelRouteIdentity: vi.fn().mockReturnValue('gemini-pro@test0001'),
    getChatCompression: vi.fn().mockReturnValue(undefined),
    getClearContextOnIdle: vi.fn().mockReturnValue({
      toolResultsThresholdMinutes: 30,
      toolResultsNumToKeep: 1,
    }),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    getFileReadCache: vi.fn().mockReturnValue({
      clear: vi.fn(),
      markAllReadsEvictedFromHistory: vi.fn(),
    }),
  } as unknown as Config;
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** An `LlmChat` on `mockConfig` over `history`. */
const newChat = ({ history = [] as Content[] } = {}) =>
  new LlmChat(mockConfig, {}, history, undefined, uiTelemetryService);

/** A `ChatCompressionService.compress` result. */
const compressResult = (
  compressionStatus: CompressionStatus,
  newHistory: Content[] | null,
  originalTokenCount: number,
  newTokenCount: number,
): { newHistory: Content[] | null; info: ChatCompressionInfo } => ({
  newHistory,
  info: { originalTokenCount, newTokenCount, compressionStatus },
});
const noop = (tokens: number) =>
  compressResult(CompressionStatus.NOOP, null, tokens, tokens);
const compressed = (from: number, to: number, history: Content[]) =>
  compressResult(CompressionStatus.COMPRESSED, history, from, to);

/** Resolve successive `compress` calls with `results` in order. */
const mockCompressOnce = (
  ...results: Array<ReturnType<typeof compressResult>>
) => {
  const spy = vi.spyOn(ChatCompressionService.prototype, 'compress');
  for (const result of results) spy.mockResolvedValueOnce(result);
  return spy;
};

/** A question and a model answer with a long thought `compressFast` drops. */
const thoughtHistory = (): Content[] => [
  userText('question'),
  content(
    'model',
    { text: 'reasoning '.repeat(100), thought: true },
    { text: 'answer' },
  ),
];

describe('LlmChat and the prompt cache check', () => {
  it('tells the prompt cache check only about a compaction it installs', async () => {
    const chat = newChat();
    vi.mocked(notePromptCacheRewrite).mockClear();
    mockCompressOnce(noop(1_000), compressed(1000, 200, [userText('s')]));

    await chat.tryCompress('prompt-cache-noop', true);
    expect(notePromptCacheRewrite).not.toHaveBeenCalled();
    await chat.tryCompress('prompt-cache-compressed', true);

    expect(notePromptCacheRewrite).toHaveBeenCalledExactlyOnceWith(
      'compaction',
      mockConfig,
    );
  });

  it('leaves the prompt cache check alone when a forked chat compacts', async () => {
    vi.mocked(notePromptCacheRewrite).mockClear();
    const fork = newChat();
    fork.isForkedChat = true;
    mockCompressOnce(compressed(1000, 200, [userText('s')]));

    const info = await fork.tryCompress('prompt-cache-fork', true);

    expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(notePromptCacheRewrite).not.toHaveBeenCalled();
  });

  it('tells the prompt cache check only about a fast compaction it installs', () => {
    const chat = newChat();
    vi.mocked(notePromptCacheRewrite).mockClear();
    chat.setHistory([userText('hi')]);
    expect(chat.compressFast().info.compressionStatus).toBe(
      CompressionStatus.NOOP,
    );
    expect(notePromptCacheRewrite).not.toHaveBeenCalled();
    chat.setHistory(thoughtHistory());

    chat.compressFast();
    const fork = newChat({ history: thoughtHistory() });
    fork.isForkedChat = true;
    fork.compressFast();

    expect(notePromptCacheRewrite).toHaveBeenCalledExactlyOnceWith(
      'compaction',
      mockConfig,
    );
  });
});
