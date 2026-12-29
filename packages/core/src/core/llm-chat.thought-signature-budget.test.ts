/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Content, GenerateContentParameters } from '@google/genai';
import { LlmChat, StreamEventType } from './llm-chat.js';
import { computeRecoveryPromptEstimate } from './llm-chat-window-budget.js';
import { estimatePromptTokens } from '../services/tokenEstimation.js';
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

function makeChatConfig(opts: {
  model: string;
  authType: AuthType;
  baseUrl?: string;
  contextWindowSize?: number;
  generateContentStream: ContentGenerator['generateContentStream'];
  generateText?: ReturnType<typeof vi.fn>;
}): {
  config: Config;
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
    getSessionId: () => 'thought-signature-budget-session',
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
    setRoute: (route) => {
      current = {
        ...current,
        ...route,
      };
    },
  };
}

describe('LlmChat thoughtSignature wire-aware budgeting', () => {
  it('does not trigger hard-rescue failure or clamp maxOutputTokens to 1 when switching from Anthropic to OpenAI with large thoughtSignatures', async () => {
    const capturedRequests: GenerateContentParameters[] = [];
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedRequests.push(req);
        return streamOf(
          modelChunk([{ text: 'ok after route switch' }], 'STOP', {
            promptTokenCount: 2_500,
            candidatesTokenCount: 30,
            totalTokenCount: 2_530,
          }),
        );
      },
    );
    const generateText = vi.fn();
    const { config, setRoute } = makeChatConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://anthropic.example.org',
      generateContentStream,
      generateText,
    });

    const chat = new LlmChat(config, {}, []);
    // 10 * 40,000 = 400,000 signature chars (~100K tokens > 65,536 window)
    // while actual conversation text is < 200 tokens.
    chat.setHistory(makeSignedAnthropicHistory(10, 40_000));
    chat.setLastPromptTokenCount(20_000);

    // Switch same model id to OpenAI Chat Completions route, resetting
    // lastPromptTokenCount to 0 on the new route.
    setRoute({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://openai.example.org/v1',
    });

    const events = [];
    for await (const event of await chat.sendMessageStream(
      'gpt-6.3-astra',
      { message: '下一步' },
      'switch-anthropic-to-openai',
    )) {
      events.push(event);
    }

    expect(generateText).not.toHaveBeenCalled();
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.config?.maxOutputTokens).toBeGreaterThan(
      10_000,
    );
    expect(
      events.some(
        (e) =>
          e.type === StreamEventType.CHUNK &&
          e.value.candidates?.[0]?.content?.parts?.[0]?.text ===
            'ok after route switch',
      ),
    ).toBe(true);
  });

  it('trusts fresh authoritative provider usage during MAX_TOKENS recovery instead of clamping maxOutputTokens to 1 on Anthropic thoughtSignatures', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    let callCount = 0;
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        callCount++;
        if (callCount === 1) {
          return streamOf(
            modelChunk([{ text: 'first half ' }], 'MAX_TOKENS', {
              promptTokenCount: 20_000,
              candidatesTokenCount: 4_000,
              totalTokenCount: 24_000,
            }),
          );
        }
        return streamOf(
          modelChunk([{ text: 'second half' }], 'STOP', {
            promptTokenCount: 24_100,
            candidatesTokenCount: 500,
            totalTokenCount: 24_600,
          }),
        );
      },
    );
    const { config } = makeChatConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      generateContentStream,
    });

    const chat = new LlmChat(config, {}, []);
    // Local char/4 estimate of these Anthropic signatures alone is ~100K > 65,536,
    // while the Anthropic backend reports authoritative promptTokenCount = 20,000.
    chat.setHistory(makeSignedAnthropicHistory(10, 40_000));
    chat.setLastPromptTokenCount(20_000);

    const retryEvents: Array<{ isContinuation?: boolean }> = [];
    for await (const event of await chat.sendMessageStream(
      'claude-sonnet-4-6',
      {
        message: 'continue',
        // Match the window-clamped ceiling so escalation is a no-op and call 2
        // enters the MAX_TOKENS recovery continuation loop directly.
        config: { maxOutputTokens: 64_000 },
      },
      'anthropic-max-tokens-recovery',
    )) {
      if (event.type === StreamEventType.RETRY) {
        retryEvents.push({ isContinuation: event.isContinuation });
      }
    }

    expect(retryEvents).toEqual([{ isContinuation: true }]);
    expect(capturedMaxOutputs).toHaveLength(2);
    // Call 1: clampOutputTokensToWindow(64_000, 65_536, ~20_003) ≈ 35_533.
    expect(capturedMaxOutputs[0]!).toBeGreaterThan(30_000);
    // Call 2 (recovery): must use the fresh 24K usage count (~31K remaining
    // after safety margin), NOT the ~120K signature walk that would clamp to 1.
    expect(capturedMaxOutputs[1]!).toBeGreaterThan(30_000);
  });

  it('still re-clamps from wire-aware walk during MAX_TOKENS recovery when an intermediate response omits usage metadata', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    let callCount = 0;
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        callCount++;
        if (callCount === 1) {
          return streamOf(
            modelChunk([{ text: 'a'.repeat(40_000) }], 'MAX_TOKENS', {
              promptTokenCount: 5_000,
              candidatesTokenCount: 10_000,
              totalTokenCount: 15_000,
            }),
          );
        }
        if (callCount === 2) {
          // Omit usageMetadata on the first recovery iteration while appending
          // another ~20K visible tokens so the next recovery walk must catch
          // the real growth.
          return streamOf(
            modelChunk([{ text: 'b'.repeat(80_000) }], 'MAX_TOKENS'),
          );
        }
        return streamOf(
          modelChunk([{ text: 'done' }], 'STOP', {
            promptTokenCount: 36_000,
            candidatesTokenCount: 10,
            totalTokenCount: 36_010,
          }),
        );
      },
    );
    const { config } = makeChatConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_OPENAI,
      generateContentStream,
    });

    const chat = new LlmChat(config, {}, []);
    // Include huge unsent Anthropic signatures that must NOT be billed on OpenAI,
    // so recovery clamps to the real visible partial growth (~30K + 20K pad)
    // instead of crashing straight to 1.
    chat.setHistory(makeSignedAnthropicHistory(10, 40_000));
    chat.setLastPromptTokenCount(5_000);

    const retryEvents: Array<{ isContinuation?: boolean }> = [];
    for await (const event of await chat.sendMessageStream(
      'gpt-6.3-astra',
      {
        message: 'go',
        config: { maxOutputTokens: 64_000 },
      },
      'openai-recovery-without-usage',
    )) {
      if (event.type === StreamEventType.RETRY) {
        retryEvents.push({ isContinuation: event.isContinuation });
      }
    }

    expect(retryEvents).toEqual([
      { isContinuation: true },
      { isContinuation: true },
    ]);
    expect(capturedMaxOutputs).toHaveLength(3);
    // Call 1: window 65_536 - prompt 5_000 - margin 10_000 ≈ 50_535.
    expect(capturedMaxOutputs[0]!).toBeGreaterThan(45_000);
    // Call 2 (recovery 1): fresh 15K usage -> remaining ≈ 40_500.
    expect(capturedMaxOutputs[1]!).toBeGreaterThan(35_000);
    expect(capturedMaxOutputs[1]!).toBeLessThan(capturedMaxOutputs[0]!);
    // Call 3 (recovery 2): call 2 omitted usage, so the walk ran: visible
    // history (~30K) + 20K pad leaves ~5.5K after the 10K clamp margin — well
    // above 1, and genuinely smaller than call 2's cap.
    expect(capturedMaxOutputs[2]!).toBeGreaterThan(1_000);
    expect(capturedMaxOutputs[2]!).toBeLessThan(15_000);
  });

  it.each([
    {
      name: 'prompt+total without candidates',
      usageMetadata: { promptTokenCount: 25_000, totalTokenCount: 35_000 },
      min: 8_000,
      max: 15_000,
    },
    {
      name: 'prompt only',
      usageMetadata: { promptTokenCount: 25_000 },
      min: 8_000,
      max: 15_000,
    },
  ])(
    'pins prompt-fresh/output-omitted recovery budget for $name',
    async ({ usageMetadata, min, max }) => {
      const capturedMaxOutputs: Array<number | undefined> = [];
      let callCount = 0;
      const generateContentStream = vi.fn(
        async (req: GenerateContentParameters) => {
          capturedMaxOutputs.push(req.config?.maxOutputTokens);
          callCount++;
          if (callCount === 1) {
            return streamOf(
              modelChunk([{ text: 'a'.repeat(40_000) }], 'MAX_TOKENS', {
                promptTokenCount: 5_000,
                candidatesTokenCount: 10_000,
                totalTokenCount: 15_000,
              }),
            );
          }
          if (callCount === 2) {
            return streamOf(
              modelChunk(
                [{ text: 'b'.repeat(80_000) }],
                'MAX_TOKENS',
                usageMetadata,
              ),
            );
          }
          return streamOf(
            modelChunk([{ text: 'done' }], 'STOP', {
              promptTokenCount: 36_000,
              candidatesTokenCount: 10,
              totalTokenCount: 36_010,
            }),
          );
        },
      );
      const { config } = makeChatConfig({
        model: 'gpt-6.3-astra',
        authType: AuthType.USE_OPENAI,
        generateContentStream,
      });
      const chat = new LlmChat(config, {}, []);
      chat.setHistory(makeSignedAnthropicHistory(10, 40_000));
      chat.setLastPromptTokenCount(5_000);

      const retryEvents: Array<{ isContinuation?: boolean }> = [];
      for await (const event of await chat.sendMessageStream(
        'gpt-6.3-astra',
        { message: 'go', config: { maxOutputTokens: 64_000 } },
        'prompt-fresh-output-omitted',
      )) {
        if (event.type === StreamEventType.RETRY) {
          retryEvents.push({ isContinuation: event.isContinuation });
        }
      }

      expect(retryEvents).toEqual([
        { isContinuation: true },
        { isContinuation: true },
      ]);
      expect(capturedMaxOutputs).toHaveLength(3);
      expect(capturedMaxOutputs[2]!).toBeGreaterThan(min);
      expect(capturedMaxOutputs[2]!).toBeLessThan(max);
    },
  );

  it('keeps a reported output count larger than the local last-turn estimate', () => {
    const recoveryUserContent = userText('continue');
    const contents = [userText('earlier turn'), modelText('short reply')];
    const imageTokenEstimate = 1_200;
    const result = computeRecoveryPromptEstimate({
      recoveryUserContent,
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 20_000,
      lastOutputTokenCount: 4_000,
      imageTokenEstimate,
      authType: AuthType.USE_ANTHROPIC,
      getRecoveryContents: () => contents,
    });
    const expected = estimatePromptTokens(
      [],
      recoveryUserContent,
      20_000,
      4_000,
      imageTokenEstimate,
      true,
      AuthType.USE_ANTHROPIC,
    );
    // The 11-char last model turn (~3 tokens) is far below the reported
    // 4_000; the guard must keep the reported output count.
    expect(result).toBe(expected);
    expect(result).toBeGreaterThan(24_000);
  });

  it('prices CJK placeholder output conservatively', () => {
    const recoveryUserContent = userText('continue');
    const contents = [userText('earlier turn'), modelText('中'.repeat(20_000))];
    const result = computeRecoveryPromptEstimate({
      recoveryUserContent,
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 20_000,
      lastOutputTokenCount: 1,
      imageTokenEstimate: 1_200,
      authType: AuthType.USE_ANTHROPIC,
      getRecoveryContents: () => contents,
    });
    expect(result).toBeGreaterThanOrEqual(20_000 + 25_000);
  });

  it('keeps an authoritative CJK output count above the chars/4 lower bound', () => {
    const recoveryUserContent = userText('continue');
    const contents = [userText('earlier turn'), modelText('中'.repeat(20_000))];
    const imageTokenEstimate = 1_200;
    const result = computeRecoveryPromptEstimate({
      recoveryUserContent,
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 20_000,
      lastOutputTokenCount: 14_000,
      imageTokenEstimate,
      authType: AuthType.USE_ANTHROPIC,
      getRecoveryContents: () => contents,
    });
    const expected = estimatePromptTokens(
      [],
      recoveryUserContent,
      20_000,
      14_000,
      imageTokenEstimate,
      true,
      AuthType.USE_ANTHROPIC,
    );
    expect(result).toBe(expected);
  });

  it('keeps provider output above the text floor and adds wire-sent signature replay', () => {
    const signature = 'gAAAAAB' + 's'.repeat(40_000);
    const parts = [
      {
        text: 'x'.repeat(8_000),
        thought: true as const,
        thoughtSignature: signature,
      },
    ];
    const recoveryUserContent = userText('continue');
    const imageTokenEstimate = 1_200;
    const result = computeRecoveryPromptEstimate({
      recoveryUserContent,
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 20_000,
      lastOutputTokenCount: 5_000,
      imageTokenEstimate,
      authType: AuthType.USE_ANTHROPIC,
      lastResponseOutputParts: parts,
      getRecoveryContents: () => [],
    });
    const expected = estimatePromptTokens(
      [],
      recoveryUserContent,
      20_000,
      5_000 + Math.ceil(signature.length / 4),
      imageTokenEstimate,
      true,
      AuthType.USE_ANTHROPIC,
    );
    expect(result).toBe(expected);
  });

  it('prices a textless wire-sent signature when the output count is placeholder 1', () => {
    const signature = 'gAAAAAB' + 's'.repeat(40_000);
    const recoveryUserContent = userText('continue');
    const imageTokenEstimate = 1_200;
    const result = computeRecoveryPromptEstimate({
      recoveryUserContent,
      lastResponseReportedUsage: true,
      lastPromptTokenCount: 20_000,
      lastOutputTokenCount: 1,
      imageTokenEstimate,
      authType: AuthType.USE_ANTHROPIC,
      lastResponseOutputParts: [
        { text: '', thought: true, thoughtSignature: signature },
      ],
      getRecoveryContents: () => [],
    });
    const expected = estimatePromptTokens(
      [],
      recoveryUserContent,
      20_000,
      1 + Math.ceil(signature.length / 4),
      imageTokenEstimate,
      true,
      AuthType.USE_ANTHROPIC,
    );
    expect(result).toBe(expected);
  });

  it('does not let a placeholder output_tokens=1 drop truncated visible output from the recovery prompt estimate', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    let callCount = 0;
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        callCount++;
        if (callCount === 1) {
          return streamOf(
            modelChunk([{ text: 'x'.repeat(40_000) }], 'MAX_TOKENS', {
              promptTokenCount: 1_000,
              candidatesTokenCount: 1,
              totalTokenCount: 1_001,
            }),
          );
        }
        return streamOf(
          modelChunk([{ text: 'done' }], 'STOP', {
            promptTokenCount: 11_500,
            candidatesTokenCount: 5,
            totalTokenCount: 11_505,
          }),
        );
      },
    );
    const { config } = makeChatConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      generateContentStream,
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory([userText('earlier turn'), modelText('earlier reply')]);
    chat.setLastPromptTokenCount(1_000);

    const retryEvents: Array<{ isContinuation?: boolean }> = [];
    for await (const event of await chat.sendMessageStream(
      'claude-sonnet-4-6',
      { message: 'continue' },
      'anthropic-placeholder-output-usage',
    )) {
      if (event.type === StreamEventType.RETRY) {
        retryEvents.push({ isContinuation: event.isContinuation });
      }
    }

    expect(retryEvents).toEqual([{ isContinuation: true }]);
    expect(capturedMaxOutputs).toHaveLength(2);
    // Call 1: window 65_536 - prompt ~1_000 - margin 10_000 ≈ 54_534.
    expect(capturedMaxOutputs[0]!).toBeGreaterThan(50_000);
    // Recovery must account for the 40K-char truncated output (~10K tokens);
    // trusting placeholder output_tokens=1 alone would keep the ~54K cap.
    expect(capturedMaxOutputs[1]!).toBeGreaterThan(38_000);
    expect(capturedMaxOutputs[1]!).toBeLessThan(50_000);
  });

  it('uses the switched retry route authType for the recovery walk after a mid-send 429', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    let callCount = 0;
    const { config, setRoute } = makeChatConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://anthropic.example.org',
      generateContentStream: vi.fn(async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        callCount++;
        if (callCount === 1) {
          setRoute({
            model: 'gpt-6.3-astra',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://openai.example.org/v1',
          });
          throw Object.assign(new Error('rate limit'), { status: 429 });
        }
        if (callCount === 2) {
          return streamOf(
            modelChunk([{ text: 'a'.repeat(40_000) }], 'MAX_TOKENS', {
              promptTokenCount: 5_000,
              candidatesTokenCount: 10_000,
              totalTokenCount: 15_000,
            }),
          );
        }
        if (callCount === 3) {
          return streamOf(
            modelChunk([{ text: 'b'.repeat(80_000) }], 'MAX_TOKENS'),
          );
        }
        return streamOf(
          modelChunk([{ text: 'done' }], 'STOP', {
            promptTokenCount: 36_000,
            candidatesTokenCount: 10,
            totalTokenCount: 36_010,
          }),
        );
      }),
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory(makeSignedAnthropicHistory(10, 40_000));
    chat.setLastPromptTokenCount(5_000);

    for await (const _event of await chat.sendMessageStream(
      'claude-sonnet-4-6',
      { message: 'go', config: { maxOutputTokens: 64_000 } },
      'mid-send-route-switch',
    )) {
      // drain events
    }

    expect(capturedMaxOutputs).toHaveLength(4);
    // Recovery 2 walks history after the OpenAI route switch: the 400K chars
    // of unsent Anthropic signatures are ignored, leaving the visible ~30K +
    // 20K pad and a positive clamp. Keeping the initial Anthropic authType
    // would count those signatures and crush the cap to 1.
    const secondRecoveryCap = capturedMaxOutputs.at(-1);
    expect(secondRecoveryCap).toBeGreaterThan(1_000);
    expect(secondRecoveryCap).toBeLessThan(15_000);
  });

  it('prices a replayed Anthropic thought signature in the placeholder-output recovery estimate', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    let callCount = 0;
    const signature = 'gAAAAAB' + 's'.repeat(200_000);
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        callCount++;
        if (callCount === 1) {
          return streamOf(
            modelChunk(
              [
                { text: 'visible truncated output '.repeat(160) },
                {
                  text: 'thinking',
                  thought: true,
                  thoughtSignature: signature,
                },
              ],
              'MAX_TOKENS',
              {
                promptTokenCount: 1_000,
                candidatesTokenCount: 1,
                totalTokenCount: 1_001,
              },
            ),
          );
        }
        return streamOf(
          modelChunk([{ text: 'done' }], 'STOP', {
            promptTokenCount: 52_000,
            candidatesTokenCount: 5,
            totalTokenCount: 52_005,
          }),
        );
      },
    );
    const { config } = makeChatConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      generateContentStream,
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory([userText('earlier turn'), modelText('earlier reply')]);
    chat.setLastPromptTokenCount(1_000);

    for await (const _event of await chat.sendMessageStream(
      'claude-sonnet-4-6',
      { message: 'continue' },
      'anthropic-replayed-signature-placeholder-output',
    )) {
      // drain events
    }

    expect(capturedMaxOutputs).toHaveLength(2);
    // The Anthropic converter replays the text-bearing thought signature
    // (~50K tokens), so only the 4K minimum remains for the recovery cap.
    // Stripping it unconditionally would leave a ~53K cap and an over-window
    // continuation.
    expect(capturedMaxOutputs[1]!).toBeGreaterThanOrEqual(4_000);
    expect(capturedMaxOutputs[1]!).toBeLessThanOrEqual(10_000);
  });

  it('uses the switched retry route authType when reactive 413 compression anchors on the real history', async () => {
    const compressedInfos: Array<{ originalTokenCount: number }> = [];
    let callCount = 0;
    const { config, setRoute } = makeChatConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://anthropic.example.org',
      generateContentStream: vi.fn(async () => {
        callCount++;
        if (callCount === 1) {
          setRoute({
            model: 'gpt-6.3-astra',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://openai.example.org/v1',
          });
          throw Object.assign(new Error('rate limit'), { status: 429 });
        }
        if (callCount === 2) {
          throw Object.assign(
            new Error(
              '413 POST https://gateway.internal/v1/chat/completions: Request Entity Too Large\n' +
                '<html><head><title>413 Request Entity Too Large</title></head>' +
                '<body><center><h1>413 Request Entity Too Large</h1></center></body></html>',
            ),
            { status: 413 },
          );
        }
        return streamOf(
          modelChunk([{ text: 'recovered' }], 'STOP', {
            promptTokenCount: 1_000,
            candidatesTokenCount: 5,
            totalTokenCount: 1_005,
          }),
        );
      }),
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory([
      ...makeSignedAnthropicHistory(10, 40_000),
      userText('please continue with details'),
      modelText('visible context '.repeat(400)),
    ]);
    chat.setLastPromptTokenCount(5_000);

    for await (const event of await chat.sendMessageStream(
      'claude-sonnet-4-6',
      { message: 'next', config: { maxOutputTokens: 64_000 } },
      'mid-send-route-switch-reactive-413',
    )) {
      if (event.type === StreamEventType.COMPRESSED) {
        compressedInfos.push(event.info);
      }
    }

    expect(compressedInfos).toHaveLength(1);
    // OpenAI retry route: the 400K chars of unsent Anthropic signatures are
    // not billed, so the reactive anchor is the small visible history.
    expect(compressedInfos[0]!.originalTokenCount).toBeGreaterThan(0);
    expect(compressedInfos[0]!.originalTokenCount).toBeLessThan(10_000);
  });

  it('keeps a window-clamped recovery budget after a transport continuation ends in MAX_TOKENS', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    let callCount = 0;
    const socketCut = () =>
      Object.assign(new TypeError('terminated'), {
        cause: Object.assign(new Error('other side closed'), {
          code: 'UND_ERR_SOCKET',
        }),
      });
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        callCount++;
        if (callCount === 1) {
          return (async function* () {
            yield modelChunk([{ text: 'a'.repeat(224_000) }]);
            throw socketCut();
          })();
        }
        if (callCount === 2) {
          return streamOf(
            modelChunk([{ text: 'b'.repeat(256_000) }], 'MAX_TOKENS', {
              promptTokenCount: 70_400,
              candidatesTokenCount: 64_000,
              totalTokenCount: 134_400,
            }),
          );
        }
        return streamOf(
          modelChunk([{ text: 'done' }], 'STOP', {
            promptTokenCount: 134_500,
            candidatesTokenCount: 5,
            totalTokenCount: 134_505,
          }),
        );
      },
    );
    const { config } = makeChatConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      contextWindowSize: 180_000,
      generateContentStream,
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory([userText('write a long answer')]);

    for await (const _event of await chat.sendMessageStream(
      'claude-sonnet-4-6',
      { message: 'go' },
      'transport-continuation-max-tokens',
    )) {
      // drain events
    }

    expect(capturedMaxOutputs).toHaveLength(3);
    expect(capturedMaxOutputs[2]!).toBeGreaterThan(20_000);
    expect(capturedMaxOutputs[2]!).toBeLessThan(40_000);
  });

  it('does not treat a wire-forwarded signature as output but prices its replay', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    let callCount = 0;
    const signature = 'gAAAAAB' + 's'.repeat(40_000);
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        callCount++;
        if (callCount === 1) {
          return streamOf(
            modelChunk(
              [
                {
                  text: 'x'.repeat(8_000),
                  thought: true,
                  thoughtSignature: signature,
                },
              ],
              'MAX_TOKENS',
              {
                promptTokenCount: 20_000,
                candidatesTokenCount: 2_000,
                totalTokenCount: 22_000,
              },
            ),
          );
        }
        return streamOf(
          modelChunk([{ text: 'done' }], 'STOP', {
            promptTokenCount: 22_100,
            candidatesTokenCount: 5,
            totalTokenCount: 22_105,
          }),
        );
      },
    );
    const { config } = makeChatConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      generateContentStream,
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory([userText('earlier turn'), modelText('earlier reply')]);
    chat.setLastPromptTokenCount(20_000);

    for await (const _event of await chat.sendMessageStream(
      'claude-sonnet-4-6',
      { message: 'continue' },
      'signature-floor-recovery',
    )) {
      // drain events
    }

    expect(capturedMaxOutputs).toHaveLength(2);
    // Prompt 20_000 + output 2_000 + signature replay ~10_002 + recovery
    // leaves roughly a 23K cap (not ~33K that ignores the replay, and not 1).
    expect(capturedMaxOutputs[1]!).toBeGreaterThan(18_000);
    expect(capturedMaxOutputs[1]!).toBeLessThan(30_000);
  });

  it('prices a textless wire-sent signature when output usage is placeholder 1', async () => {
    const capturedMaxOutputs: Array<number | undefined> = [];
    let callCount = 0;
    const signature = 'gAAAAAB' + 's'.repeat(40_000);
    const generateContentStream = vi.fn(
      async (req: GenerateContentParameters) => {
        capturedMaxOutputs.push(req.config?.maxOutputTokens);
        callCount++;
        if (callCount === 1) {
          return streamOf(
            modelChunk(
              [{ text: 'hi', thought: true, thoughtSignature: signature }],
              'MAX_TOKENS',
              {
                promptTokenCount: 20_000,
                candidatesTokenCount: 1,
                totalTokenCount: 20_001,
              },
            ),
          );
        }
        return streamOf(
          modelChunk([{ text: 'done' }], 'STOP', {
            promptTokenCount: 30_100,
            candidatesTokenCount: 5,
            totalTokenCount: 30_105,
          }),
        );
      },
    );
    const { config } = makeChatConfig({
      model: 'claude-sonnet-4-6',
      authType: AuthType.USE_ANTHROPIC,
      generateContentStream,
    });
    const chat = new LlmChat(config, {}, []);
    chat.setHistory([userText('earlier turn'), modelText('earlier reply')]);
    chat.setLastPromptTokenCount(20_000);

    for await (const _event of await chat.sendMessageStream(
      'claude-sonnet-4-6',
      { message: 'continue' },
      'textless-signature-placeholder-recovery',
    )) {
      // drain events
    }

    expect(capturedMaxOutputs).toHaveLength(2);
    expect(capturedMaxOutputs[1]!).toBeGreaterThan(20_000);
    expect(capturedMaxOutputs[1]!).toBeLessThan(30_000);
  });

  it('does not subtract unsent Anthropic thoughtSignatures from lastPromptTokenCount in compressFast on OpenAI', () => {
    const { config } = makeChatConfig({
      model: 'gpt-6.3-astra',
      authType: AuthType.USE_OPENAI,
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
          thoughtSignature: 'gAAAAAB' + 's'.repeat(100_000),
        },
        { text: 'answer' },
      ),
      userText('q2'),
      modelText('answer2'),
    ]);
    chat.setLastPromptTokenCount(10_000);

    const { info } = chat.compressFast();

    expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    // Only the short thought text (~4 tokens) was removed, NOT 25,000 tokens
    // of unsent signature, so adjusted token count stays close to 10,000.
    expect(info.newTokenCount).toBeGreaterThan(9_900);
    expect(info.newTokenCount).toBeLessThan(10_000);
  });
});
