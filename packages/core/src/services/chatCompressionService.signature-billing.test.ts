/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import type {
  BaseLlmClient,
  GenerateTextOptions,
} from '../core/baseLlmClient.js';
import type { LlmChat } from '../core/llm-chat.js';
import { CompressionStatus } from '../core/turn.js';
import { content, modelText, userText } from '../test-utils/model-fixtures.js';
import { AuthType } from '../utils/auth-type.js';
import {
  ChatCompressionService,
  COMPACT_MAX_OUTPUT_TOKENS,
} from './chatCompressionService.js';
import { estimateContentTokens } from './tokenEstimation.js';

vi.mock('../telemetry/loggers.js');

const WINDOW = 65_536;

describe('chatCompressionService signature billing sizing', () => {
  let mockConfig: Config;
  let sent: Content[][];

  beforeEach(() => {
    sent = [];
    mockConfig = {
      getChatCompression: vi.fn(),
      getAutoCompactThreshold: vi.fn(),
      getBaseLlmClient: vi.fn(),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        contextWindowSize: WINDOW,
        model: 'test-model',
      }),
      getHookSystem: vi.fn().mockReturnValue({
        firePreCompactEvent: vi.fn().mockResolvedValue(undefined),
        firePostCompactEvent: vi.fn().mockResolvedValue(undefined),
      }),
      getModel: () => 'test-model',
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      getApprovalMode: () => 'default',
      getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }),
      getUsageStatisticsEnabled: () => false,
      getTargetDir: () => '/tmp/test-workspace',
      getSessionId: () => 'signature-billing-session',
      getTelemetryLogPromptsEnabled: () => false,
      getDebugMode: () => false,
      getTruncateToolOutputThreshold: () => 1_000_000,
      getTruncateToolOutputLines: () => 1_000,
      getModelRouteIdentity: () => 'test-model',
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
    } as unknown as Config;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not prematurely clamp the first attempt when the backend does not bill signature bytes', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    const generateText = vi.fn(async (opts: GenerateTextOptions) => {
      const contents = opts.contents as Content[];
      const systemText =
        typeof opts.systemInstruction === 'string'
          ? opts.systemInstruction
          : '';
      const promptTokens =
        estimateContentTokens(contents) + Math.ceil(systemText.length / 4);
      const maxOutputTokens =
        (opts.config as { maxOutputTokens?: number } | undefined)
          ?.maxOutputTokens ?? 0;
      capturedMaxOutputs.push(maxOutputTokens);
      sent.push(structuredClone(contents));
      if (promptTokens + maxOutputTokens > WINDOW) {
        throw new Error(
          `prompt is too long: ${promptTokens} tokens > ${WINDOW} maximum`,
        );
      }
      return {
        text: '<state_snapshot>summary</state_snapshot>',
        usage: {
          promptTokenCount: promptTokens,
          candidatesTokenCount: 2_000,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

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

    const chat = {
      getHistory: vi.fn().mockReturnValue(history),
      getHistoryShallow: vi.fn().mockReturnValue(history),
      peekHistory: vi.fn().mockReturnValue(history),
    } as unknown as LlmChat;
    const result = await new ChatCompressionService().compress(chat, {
      promptId: 'p',
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount: 50_000,
      signal: new AbortController().signal,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sent).toHaveLength(1);
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(capturedMaxOutputs).toEqual([COMPACT_MAX_OUTPUT_TOKENS]);
    expect(
      sent[0]!
        .flatMap((entry) => entry.parts ?? [])
        .filter((part) => part.thoughtSignature === signature),
    ).toHaveLength(10);
  });

  it('removes summarized wire signatures from the remainder in cache-sharing fallback accounting', async () => {
    const anthropicConfig = {
      ...mockConfig,
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        contextWindowSize: WINDOW,
        model: 'test-model',
        authType: AuthType.USE_ANTHROPIC,
        baseUrl: 'https://proxy.example.org',
      }),
    } as unknown as Config;
    const sharedRequests: Content[][] = [];
    const generateText = vi.fn(async (opts: GenerateTextOptions) => {
      sharedRequests.push(structuredClone(opts.contents as Content[]));
      return {
        text: '<state_snapshot>summary</state_snapshot>',
        usage: { promptTokenCount: 12_000, candidatesTokenCount: 500 },
      };
    });
    vi.mocked(anthropicConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const signature = 's'.repeat(40_000);
    const history: Content[] = [
      userText('original request: port the parser'),
      modelText('older context '.repeat(10)),
      content(
        'model',
        { text: 'old reasoning', thought: true, thoughtSignature: signature },
        { text: 'visible answer' },
      ),
    ];
    const visibleEstimate = estimateContentTokens(history);
    const signatureTokens = Math.ceil(signature.length / 4);
    const originalTokenCount = visibleEstimate + signatureTokens + 1_000;
    const chat = {
      getHistory: vi.fn().mockReturnValue(history),
      getHistoryShallow: vi.fn().mockReturnValue(history),
      peekHistory: vi.fn().mockReturnValue(history),
      getLastPromptTokenCount: vi.fn().mockReturnValue(originalTokenCount),
      getLastOutputTokenCount: vi.fn().mockReturnValue(0),
      isLastPromptTokenCountEstimated: vi.fn().mockReturnValue(false),
      getGenerationConfig: vi.fn().mockReturnValue({}),
    } as unknown as LlmChat;

    const result = await new ChatCompressionService().compress(chat, {
      promptId: 'p',
      force: true,
      config: anthropicConfig,
      consecutiveFailures: 0,
      originalTokenCount,
      signal: new AbortController().signal,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(sharedRequests).toHaveLength(1);
    expect(JSON.stringify(sharedRequests[0])).toContain(signature);
    const newVisibleEstimate = estimateContentTokens(result.newHistory!);
    expect(result.info.newTokenCount).toBeGreaterThanOrEqual(
      newVisibleEstimate,
    );
    expect(result.info.newTokenCount).toBeLessThanOrEqual(
      newVisibleEstimate + 2_000,
    );
  });
});
