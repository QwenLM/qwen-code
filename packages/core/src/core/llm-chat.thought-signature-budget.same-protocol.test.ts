/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Content, GenerateContentParameters } from '@google/genai';
import { LlmChat } from './llm-chat.js';
import { AuthType, type ContentGenerator } from './contentGenerator.js';
import type { Config } from '../config/config.js';
import { CompressionStatus } from './turn.js';
import {
  content,
  modelChunk,
  modelText,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';

vi.mock('../telemetry/loggers.js');
vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

const WINDOW = 65_536;

function makeSignedAnthropicHistory(
  turns: number,
  signatureCharsPerTurn: number,
): Content[] {
  const history: Content[] = [];
  for (let i = 0; i < turns; i++) {
    history.push(userText(`turn ${i}`));
    history.push(
      content(
        'model',
        {
          text: '',
          thought: true,
          thoughtSignature: `gAAAAAB${'x'.repeat(signatureCharsPerTurn)}`,
        },
        { text: `reply ${i}` },
      ),
    );
  }
  return history;
}

function makeSignedResponsesHistory(
  turns: number,
  encryptedCharsPerTurn: number,
): Content[] {
  const history: Content[] = [];
  for (let i = 0; i < turns; i++) {
    history.push(userText(`turn ${i}`));
    history.push(
      content(
        'model',
        {
          text: '',
          thought: true,
          thoughtSignature: JSON.stringify({
            id: `rs_${i}`,
            encrypted_content: `gAAAAAB${'x'.repeat(encryptedCharsPerTurn)}`,
          }),
        },
        { text: `reply ${i}` },
      ),
    );
  }
  return history;
}

function makeChatConfig(opts: {
  model: string;
  authType: AuthType;
  baseUrl?: string;
  contextWindowSize?: number;
  generateContentStream: ContentGenerator['generateContentStream'];
  generateText?: ReturnType<typeof vi.fn>;
}): {
  config: Config;
  generateText: ReturnType<typeof vi.fn>;
  setRoute: (route: {
    model: string;
    authType: AuthType;
    baseUrl?: string;
  }) => void;
} {
  let current = {
    model: opts.model,
    authType: opts.authType,
    baseUrl: opts.baseUrl ?? 'https://proxy.example.org',
    contextWindowSize: opts.contextWindowSize ?? WINDOW,
  };
  const generateText =
    opts.generateText ??
    vi.fn(async () => ({
      text: '<state_snapshot><overall_goal>summary</overall_goal></state_snapshot>',
      usage: { promptTokenCount: 1_000, candidatesTokenCount: 200 },
    }));

  const config = {
    getSessionId: () => 'same-protocol-thought-signature-session',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getDebugLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn() }),
    getContentGeneratorConfig: () => ({ ...current }),
    getModel: () => current.model,
    getCurrentAuthType: () => current.authType,
    getModelRouteIdentity: () =>
      `${current.authType}:${current.model}:${current.baseUrl}`,
    getModelFallbacks: () => [],
    isModelAvailabilityTrackingEnabled: () => false,
    getChatCompression: () => undefined,
    getAutoCompactThreshold: () => undefined,
    getAllConfiguredModels: () => [],
    getApprovalMode: () => 'default',
    getTargetDir: () => '/tmp/test-workspace',
    getProjectRoot: () => '/tmp/test-workspace',
    getCliVersion: () => '0.0.0-test',
    storage: { getProjectTempDir: () => '/tmp' },
    getContentGenerator: () =>
      ({
        generateContentStream: opts.generateContentStream,
      }) as unknown as ContentGenerator,
    getBaseLlmClient: () => ({ generateText }),
    getEffectiveInputModalities: () => ({ image: true }),
    getHookSystem: () => ({
      firePreCompactEvent: vi.fn().mockResolvedValue(undefined),
      firePostCompactEvent: vi.fn().mockResolvedValue(undefined),
    }),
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
    getTruncateToolOutputThreshold: () => 1_000_000,
    getTruncateToolOutputLines: () => 1_000,
    getOutputFormat: () => 'text',
  } as unknown as Config;

  return {
    config,
    generateText,
    setRoute: (route) => {
      current = {
        ...current,
        ...route,
      };
    },
  };
}

describe('LlmChat same-protocol thoughtSignature budgeting', () => {
  it('does not falsely trigger hard-rescue when switching from an Anthropic proxy to DeepSeek Anthropic with multi-MB thoughtSignatures', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        return streamOf(
          modelChunk([{ text: 'ok' }], 'STOP', {
            promptTokenCount: 1_500,
            candidatesTokenCount: 10,
            totalTokenCount: 1_510,
          }),
        );
      },
    );
    const { config, generateText, setRoute } = makeChatConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'http://47.77.219.17:8317',
      generateContentStream,
    });
    const chat = new LlmChat(config, {}, []);
    // 20 turns × 100K chars = 2M signature chars (~500K chars/4 tokens, ~8x WINDOW).
    chat.setHistory(makeSignedAnthropicHistory(20, 100_000));
    chat.setLastPromptTokenCount(2_000);

    // Switch to DeepSeek on a different Anthropic endpoint: route anchor resets to 0.
    setRoute({
      model: 'DeepSeek/deepseek-v4.1-flash',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://idealab.alibaba-inc.com/api/anthropic',
    });

    for await (const _event of await chat.sendMessageStream(
      'DeepSeek/deepseek-v4.1-flash',
      { message: 'continue' },
      'anthropic-to-deepseek-anthropic',
    )) {
      // drain events
    }

    expect(generateText).not.toHaveBeenCalled();
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(capturedMaxOutputs[0]).toBeGreaterThan(20_000);
  });

  it('does not falsely trigger hard-rescue when switching between non-DeepSeek Anthropic endpoints with multi-MB thoughtSignatures', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        return streamOf(
          modelChunk([{ text: 'ok' }], 'STOP', {
            promptTokenCount: 1_500,
            candidatesTokenCount: 10,
            totalTokenCount: 1_510,
          }),
        );
      },
    );
    const { config, generateText, setRoute } = makeChatConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'http://47.77.219.17:8317',
      generateContentStream,
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory(makeSignedAnthropicHistory(20, 100_000));
    chat.setLastPromptTokenCount(2_000);

    setRoute({
      model: 'claude-opus-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://api.anthropic.com',
    });

    for await (const _event of await chat.sendMessageStream(
      'claude-opus-4-6',
      { message: 'continue' },
      'anthropic-to-claude-anthropic',
    )) {
      // drain events
    }

    expect(generateText).not.toHaveBeenCalled();
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(capturedMaxOutputs[0]).toBeGreaterThan(20_000);
  });

  it('does not falsely trigger hard-rescue when switching between OpenAI Responses models with multi-MB encrypted_content', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        return streamOf(
          modelChunk([{ text: 'ok' }], 'STOP', {
            promptTokenCount: 1_500,
            candidatesTokenCount: 10,
            totalTokenCount: 1_510,
          }),
        );
      },
    );
    const { config, generateText, setRoute } = makeChatConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_OPENAI_RESPONSES,
      baseUrl: 'https://api.openai.com/v1',
      generateContentStream,
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory(makeSignedResponsesHistory(20, 100_000));
    chat.setLastPromptTokenCount(2_000);

    setRoute({
      model: 'gpt-5.4',
      authType: AuthType.USE_OPENAI_RESPONSES,
      baseUrl: 'https://api.openai.com/v1',
    });

    for await (const _event of await chat.sendMessageStream(
      'gpt-5.4',
      { message: 'continue' },
      'responses-to-responses',
    )) {
      // drain events
    }

    expect(generateText).not.toHaveBeenCalled();
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(capturedMaxOutputs[0]).toBeGreaterThan(20_000);
  });

  it('does not collapse lastPromptTokenCount in compressFast on Anthropic when stripping thoughts with large signatures', () => {
    const { config } = makeChatConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'http://47.77.219.17:8317',
      generateContentStream: vi.fn(),
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory([
      userText('q'),
      content(
        'model',
        {
          text: 'short thought',
          thought: true,
          thoughtSignature: `gAAAAAB${'s'.repeat(400_000)}`,
        },
        { text: 'answer' },
      ),
      userText('q2'),
      modelText('answer2'),
    ]);
    chat.setLastPromptTokenCount(50_000);

    const { info } = chat.compressFast();

    expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    // Only the short visible thought text (~4 tokens) is subtracted, NOT
    // 100,000 fake tokens from the opaque signature.
    expect(info.newTokenCount).toBeGreaterThan(49_900);
    expect(info.newTokenCount).toBeLessThan(50_000);
  });
});
