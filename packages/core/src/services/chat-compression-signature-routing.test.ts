/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import type {
  BaseLlmClient,
  GenerateTextOptions,
} from '../core/baseLlmClient.js';
import { AuthType, type ContentGenerator } from '../core/contentGenerator.js';
import { CompressionStatus } from '../core/turn.js';
import { LlmChat } from '../core/llm-chat.js';
import { ChatCompressionService } from './chatCompressionService.js';
import { estimateContentTokens } from './tokenEstimation.js';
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

vi.mock('../telemetry/loggers.js');

const WINDOW = 65_536;

function fakeChat(history: Content[]): LlmChat {
  const getHistory = vi.fn().mockReturnValue(history);
  return {
    getHistory,
    getHistoryShallow: getHistory,
    peekHistory: getHistory,
  } as unknown as LlmChat;
}

function fakeConfig(
  contentGeneratorConfig: Record<string, unknown>,
  resolvedModelConfig?: Record<string, unknown>,
): Config {
  return {
    getChatCompression: vi.fn(),
    getAutoCompactThreshold: vi.fn().mockReturnValue(undefined),
    getBaseLlmClient: vi.fn(),
    getContentGeneratorConfig: vi.fn().mockReturnValue({
      contextWindowSize: WINDOW,
      ...contentGeneratorConfig,
    }),
    getHookSystem: vi.fn().mockReturnValue({
      firePreCompactEvent: vi.fn().mockResolvedValue(undefined),
      firePostCompactEvent: vi.fn().mockResolvedValue(undefined),
    }),
    getModel: () => String(contentGeneratorConfig['model'] ?? 'test-model'),
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getApprovalMode: () => 'default',
    getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn() }),
    getUsageStatisticsEnabled: () => false,
    getTargetDir: () => '/tmp/test-workspace',
    getSessionId: () => 'test-session-id',
    getTelemetryLogPromptsEnabled: () => false,
    getDebugMode: () => false,
    getTruncateToolOutputThreshold: () => 1_000_000,
    getTruncateToolOutputLines: () => 1_000,
    getModelRouteIdentity: () => String(contentGeneratorConfig['model']),
    setModel: vi.fn(),
    getProjectRoot: () => '/tmp/test-workspace',
    getCliVersion: () => '0.0.0-test',
    storage: { getProjectTempDir: () => '/tmp' },
    getContentGenerator: vi.fn(),
    getEffectiveInputModalities: () => ({ image: true }),
    getModelFallbacks: () => [],
    isModelAvailabilityTrackingEnabled: () => false,
    getToolRegistry: () => ({
      getTool: () => undefined,
      getAllToolNames: () => [],
    }),
    getClearContextOnIdle: () => ({
      toolResultsThresholdMinutes: 30,
      toolResultsNumToKeep: 1,
    }),
    getFileReadCache: () => ({
      clear: vi.fn(),
      markAllReadsEvictedFromHistory: vi.fn(),
    }),
    getRestoreAskUserQuestion: () => false,
    getExecutionEnvironment: () => ({ invalidateReadCache: vi.fn() }),
    getResolvedModelConfig: resolvedModelConfig
      ? vi.fn().mockReturnValue(resolvedModelConfig)
      : undefined,
  } as unknown as Config;
}

interface SentRequest {
  contents: Content[];
  promptTokens: number;
}

function mockSideQuery(config: Config): SentRequest[] {
  const sent: SentRequest[] = [];
  const generateText = vi.fn(async (opts: GenerateTextOptions) => {
    const contents = opts.contents as Content[];
    const systemText =
      typeof opts.systemInstruction === 'string' ? opts.systemInstruction : '';
    let signatureChars = 0;
    for (const entry of contents) {
      for (const part of entry.parts ?? []) {
        if (typeof part.thoughtSignature === 'string') {
          signatureChars += part.thoughtSignature.length;
        }
      }
    }
    const promptTokens =
      estimateContentTokens(contents) +
      Math.ceil(signatureChars / 4) +
      Math.ceil(systemText.length / 4);
    sent.push({ contents: structuredClone(contents), promptTokens });
    return {
      text: '<state_snapshot><overall_goal>port parser</overall_goal></state_snapshot>',
      usage: {
        promptTokenCount: 3_445,
        candidatesTokenCount: 500,
      },
    };
  });
  vi.mocked(config.getBaseLlmClient).mockReturnValue({
    generateText,
  } as unknown as BaseLlmClient);
  return sent;
}

async function compress(
  config: Config,
  history: Content[],
  originalTokenCount = estimateContentTokens(history),
) {
  return new ChatCompressionService().compress(fakeChat(history), {
    promptId: 'p',
    force: true,
    config,
    consecutiveFailures: 0,
    originalTokenCount,
    signal: new AbortController().signal,
  });
}

function historyWithToolCallSignature(signature: string): Content[] {
  return [
    userText('original request: port the parser'),
    content('model', {
      ...fnCall('read_file', { path: 'x.ts' }, 'call-1'),
      thoughtSignature: signature,
    }),
    content(
      'user',
      fnResponse('read_file', { output: 'visible tool output' }, 'call-1'),
    ),
    modelText('done'),
  ];
}

function historyWithThoughtSignature(signature: string): Content[] {
  return [
    userText('original request: port the parser'),
    content(
      'model',
      { text: 'old reasoning', thought: true, thoughtSignature: signature },
      { text: 'visible old answer' },
    ),
    userText('follow up'),
    modelText('visible final answer'),
  ];
}

function signatureChars(contents: Content[]): number {
  let count = 0;
  for (const entry of contents) {
    for (const part of entry.parts ?? []) {
      if (typeof part.thoughtSignature === 'string') {
        count += part.thoughtSignature.length;
      }
    }
  }
  return count;
}

describe('cold compression signature routing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not retain a tool-call signature in the post-compression token count', async () => {
    const model = 'DeepSeek/deepseek-v4.1-flash';
    const config = fakeConfig({
      model,
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://proxy.example.org',
    });
    const sent = mockSideQuery(config);
    const history = historyWithToolCallSignature('s'.repeat(WINDOW * 4));
    const before = structuredClone(history);

    const result = await compress(config, history, 67_583);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.newTokenCount).toBeLessThan(10_000);
    expect(result.info.newTokenCountIsEstimated).toBe(true);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
    expect(JSON.stringify(sent[0]!.contents)).toContain('visible tool output');
    expect(history).toEqual(before);
  });

  it('sends the main request on the turn after stripping a tool-call signature', async () => {
    const model = 'DeepSeek/deepseek-v4.1-flash';
    const config = fakeConfig({
      model,
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://proxy.example.org',
    });
    const generateContentStream = vi
      .fn()
      .mockResolvedValue(streamOf(modelChunk([{ text: 'answer' }], 'STOP')));
    vi.mocked(config.getContentGenerator).mockReturnValue({
      generateContentStream,
    } as unknown as ContentGenerator);
    const sent = mockSideQuery(config);
    const chat = new LlmChat(config, {}, []);
    chat.setHistory(historyWithToolCallSignature('s'.repeat(WINDOW * 4)));
    chat.setLastPromptTokenCount(67_583);

    const info = await chat.tryCompress('manual', true);
    expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);

    await drain(
      await chat.sendMessageStream(
        model,
        { message: 'continue' },
        'after-cold-signature',
      ),
    );
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(chat.getLastPromptTokenCount()).toBeLessThan(10_000);
  });

  it('strips signatures when an explicit reasoning capability lacks a profile', async () => {
    const model = 'DeepSeek/deepseek-v4.1-flash';
    const config = fakeConfig(
      {
        model,
        authType: AuthType.USE_ANTHROPIC,
        baseUrl: 'https://proxy.example.org',
      },
      {
        capabilities: {
          reasoning: {
            thinking: true,
            toggleOnly: true,
            disableField: 'thinking',
          },
        },
      },
    );
    const sent = mockSideQuery(config);
    const history = historyWithThoughtSignature('s'.repeat(WINDOW * 4));

    const result = await compress(config, history, 80_000);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(signatureChars(sent[0]!.contents)).toBe(0);
    expect(JSON.stringify(sent[0]!.contents)).not.toContain('old reasoning');
    expect(JSON.stringify(sent[0]!.contents)).toContain('visible old answer');
  });

  it.each([
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-opus-5-5',
    'claude-fable-5-1',
  ])(
    'omits bound thinking from the native cold request for %s',
    async (model) => {
      const config = fakeConfig({
        model,
        authType: AuthType.USE_ANTHROPIC,
        baseUrl: 'https://api.anthropic.com',
        enableCacheControl: false,
      });
      const sent = mockSideQuery(config);
      const history = historyWithThoughtSignature('native-signature');
      const before = structuredClone(history);

      await compress(config, history, 40_000);

      expect(sent).toHaveLength(1);
      expect(sent[0].contents[1]).toEqual(modelText('visible old answer'));
      expect(config.getBaseLlmClient().generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            thinkingConfig: { includeThoughts: false },
          }),
        }),
      );
      expect(history).toEqual(before);
    },
  );

  it.each([
    ['claude-sonnet-5-5', 'https://api.anthropic.com', false],
    ['claude-sonnet-5-5', 'https://proxy.example.org', true],
    ['claude-sonnet-5-4', 'https://api.anthropic.com', true],
    ['claude-mythos-5-5', 'https://api.anthropic.com', true],
  ] as const)(
    'routes signed history to %s at %s',
    async (id, baseUrl, keep) => {
      const config = fakeConfig(
        { model: 'claude-opus-4-6', authType: AuthType.USE_ANTHROPIC },
        { id, baseUrl, authType: AuthType.USE_ANTHROPIC },
      );
      config.getCompactionModel = () => id;
      const sent = mockSideQuery(config);
      const history = historyWithThoughtSignature('native-signature');

      await compress(config, history, 40_000);

      expect(sent[0].contents[1]).toEqual(
        keep ? history[1] : modelText('visible old answer'),
      );
    },
  );

  it('keeps replayed signatures for a Claude 4.6 proxy', async () => {
    const config = fakeConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://proxy.example.org',
    });
    const sent = mockSideQuery(config);
    const history = historyWithThoughtSignature('s'.repeat(WINDOW * 4));

    const result = await compress(config, history, 80_000);

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    );
    expect(sent).toHaveLength(0);
  });
});
