/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import type {
  BaseLlmClient,
  GenerateTextOptions,
} from '../core/baseLlmClient.js';
import type { LlmChat } from '../core/llm-chat.js';
import { ChatCompressionService } from './chatCompressionService.js';
import { estimateContentTokens } from './tokenEstimation.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

export const WINDOW = 65_536;

function fakeChat(history: Content[]): LlmChat {
  const getHistory = vi.fn().mockReturnValue(history);
  return {
    getHistory,
    getHistoryShallow: getHistory,
    peekHistory: getHistory,
  } as unknown as LlmChat;
}

export function fakeConfig(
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

export interface SentRequest {
  model: string;
  contents: Content[];
  promptTokens: number;
}

export function mockSideQuery(
  config: Config,
  options?: { withUsage?: boolean },
): SentRequest[] {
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
    sent.push({
      model: opts.model,
      contents: structuredClone(contents),
      promptTokens,
    });
    return {
      text: '<state_snapshot><overall_goal>port parser</overall_goal></state_snapshot>',
      ...(options?.withUsage === false
        ? {}
        : {
            usage: {
              promptTokenCount: 3_445,
              candidatesTokenCount: 500,
            },
          }),
    };
  });
  vi.mocked(config.getBaseLlmClient).mockReturnValue({
    generateText,
  } as unknown as BaseLlmClient);
  return sent;
}

export async function compress(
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

export function historyWithToolCallSignature(signature: string): Content[] {
  return [
    userText('original request: port the parser'),
    modelText('older context '.repeat(300)),
    userText('please inspect x.ts'),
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

export function historyWithThoughtSignature(signature: string): Content[] {
  return [
    userText('original request: port the parser'),
    modelText('older context '.repeat(300)),
    userText('check the notes'),
    content(
      'model',
      { text: 'old reasoning', thought: true, thoughtSignature: signature },
      { text: 'visible old answer' },
    ),
    userText('follow up'),
    modelText('visible final answer'),
  ];
}

export function hasThoughtSignature(
  contents: Content[],
  signature: string,
): boolean {
  return contents.some((entry) =>
    (entry.parts ?? []).some((part) => part.thoughtSignature === signature),
  );
}

export function signatureChars(contents: Content[]): number {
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
