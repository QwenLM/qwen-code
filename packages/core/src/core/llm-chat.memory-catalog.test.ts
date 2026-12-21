/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content, GenerateContentResponse, Part } from '@google/genai';
import type { ContentGenerator } from './contentGenerator.js';
import type { Config } from '../config/config.js';
import { LlmChat } from './llm-chat.js';
import { CompressionStatus, type ChatCompressionInfo } from './turn.js';
import { ChatCompressionService } from '../services/chatCompressionService.js';
import { estimateContentTokens } from '../services/tokenEstimation.js';
import { buildAutoMemoryIndexContext } from '../memory/prompt.js';
import {
  findLatestAutoMemorySnapshot,
  getAutoMemorySnapshot,
} from '../memory/request-context.js';
import {
  content,
  drain,
  modelChunk,
  streamOf,
} from '../test-utils/model-fixtures.js';

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

/** A `ContentGenerator` whose stream method is `generateContentStream`. */
function makeContentGenerator(
  generateContentStream: unknown,
): ContentGenerator {
  return {
    generateContent: vi.fn(),
    generateContentStream,
    embedContent: vi.fn(),
    batchEmbedContents: vi.fn(),
  } as unknown as ContentGenerator;
}

function makeConfig(generateContentStream: unknown): Config {
  const contentGenerator = makeContentGenerator(generateContentStream);
  return {
    getSessionId: () => 'memory-catalog-session',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      authType: 'gemini',
      model: 'test-model',
    }),
    getModel: () => 'test-model',
    getModelRouteIdentity: () => 'test-model@test',
    setModel: () => {},
    getProjectRoot: () => '/tmp/memory-catalog',
    getTargetDir: () => '/tmp/memory-catalog',
    getCliVersion: () => '1.0.0',
    storage: { getProjectTempDir: () => '/tmp/memory-catalog' },
    getToolRegistry: () => ({ getTool: () => undefined }),
    getContentGenerator: () => contentGenerator,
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

/** A `ChatCompressionService.compress` result. */
function compressResult(
  compressionStatus: CompressionStatus,
  newHistory: Content[] | null = null,
  originalTokenCount = 0,
  newTokenCount = 0,
): { newHistory: Content[] | null; info: ChatCompressionInfo } {
  return {
    newHistory,
    info: { originalTokenCount, newTokenCount, compressionStatus },
  };
}

describe('legacy memory catalog updates in the sent request', () => {
  let generateContentStream: ReturnType<typeof vi.fn>;
  let mockConfig: Config;
  let chat: LlmChat;

  beforeEach(() => {
    vi.clearAllMocks();
    generateContentStream = vi.fn();
    mockConfig = makeConfig(generateContentStream);
    chat = new LlmChat(mockConfig, {}, []);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A one-chunk text stream that ends with `STOP`. */
  const textStream = (text = 'ok') => streamOf(modelChunk([{ text }], 'STOP'));
  /** Resolve every `generateContentStream` call with `stream`. */
  const mockStream = (stream: AsyncGenerator<GenerateContentResponse>) =>
    generateContentStream.mockResolvedValue(stream);
  /** `sendMessageStream('test-model', { message }, promptId)`, then drain. */
  const sendDrain = async (message: string | Part[], promptId: string) =>
    drain(await chat.sendMessageStream('test-model', { message }, promptId));
  /** The request passed to the `index`th `generateContentStream` call. */
  const requestAt = (index: number) =>
    generateContentStream.mock.calls[index]![0];
  /** NOOP at `tokens` (0 matches the bare `compressResult(NOOP)`). */
  const noop = (tokens = 0) =>
    compressResult(CompressionStatus.NOOP, null, tokens, tokens);
  /** Resolve every `compress` call with `result`. */
  const mockCompress = (result: ReturnType<typeof compressResult>) =>
    vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValue(result);
  /** Resolve the next `compress` call with `result`. */
  const mockCompressOnce = (result: ReturnType<typeof compressResult>) =>
    vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValueOnce(result);

  it('sends and budgets just two changes to a 200-entry catalog, keeping the request prefix', async () => {
    const rows = Array.from(
      { length: 100 },
      (_, i) => `- [Topic ${i}](notes/${i}.md) — original description ${i}`,
    ).join('\n');
    const render = (index: string) =>
      buildAutoMemoryIndexContext('/project', index, {
        memoryDir: '/user',
        indexContent: rows,
      });
    let catalog = render(rows);
    mockConfig.getAutoMemoryContext = () => catalog;
    mockStream(textStream('ack'));
    await sendDrain('first', 'catalog-first');
    const before = structuredClone(requestAt(0).contents as Content[]);
    catalog = render(
      rows
        .replace('original description 0', 'new zero')
        .replace('original description 1', 'new one'),
    );
    chat.setLastPromptTokenCount(50_000);
    const compressSpy = mockCompressOnce(noop(50_000));
    mockStream(textStream('done'));
    await sendDrain('second', 'catalog-update');
    const sent = requestAt(1).contents as Content[];
    expect(sent.slice(0, before.length)).toEqual(before);
    const update = findLatestAutoMemorySnapshot(sent)!;
    expect(update.text).toContain('new zero');
    expect(update.text).toContain('new one');
    expect(update.text).not.toMatch(/original description|\/user/);
    expect(update.text!.length).toBeLessThan(catalog.length / 10);
    expect(compressSpy.mock.calls.at(-1)![1].precomputedEffectiveTokens).toBe(
      50_000 + estimateContentTokens([sent.at(-1)!]),
    );
    catalog = '';
    expect(
      findLatestAutoMemorySnapshot(chat.getHistoryShallow(true)),
    ).toBeUndefined();
  });

  it('replaces a detached catalog update with a single budgeted baseline on retry', async () => {
    const initial =
      '## /project/MEMORY.md\n\n' +
      Array.from({ length: 30 }, (_, i) => `- [Entry ${i}](${i}.md)`).join(
        '\n',
      );
    const current = initial.replace('Entry 0', 'Updated');
    const update = getAutoMemorySnapshot(
      [content('user', getAutoMemorySnapshot([], initial)!)],
      current,
    )!;
    expect(update.text).toContain('update v1');
    mockConfig.getAutoMemoryContext = () => current;
    const compressSpy = mockCompress(noop());
    mockStream(textStream('done'));
    await sendDrain([{ text: 'retry' }, update], 'catalog-detached');
    const request = requestAt(0).contents as Content[];
    expect(JSON.stringify(request)).not.toContain('update v1');
    expect(findLatestAutoMemorySnapshot(request)).toEqual(
      getAutoMemorySnapshot([], current),
    );
    expect(compressSpy.mock.calls[0][1].precomputedEffectiveTokens).toBe(
      estimateContentTokens(request),
    );
  });
});
