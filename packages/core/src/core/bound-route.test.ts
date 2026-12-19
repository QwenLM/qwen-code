/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import type { Config } from '../config/config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from './contentGenerator.js';
import { AuthType } from '../utils/auth-type.js';
import { buildRequestOverrides, snapshotBoundRoute } from './bound-route.js';
import { LlmChat, StreamEventType, type StreamEvent } from './llm-chat.js';

const { mockRetryWithBackoff } = vi.hoisted(() => ({
  mockRetryWithBackoff: vi.fn(),
}));

vi.mock('../utils/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/retry.js')>();
  return {
    ...actual,
    retryWithBackoff: mockRetryWithBackoff,
  };
});

function makeTextStream(text: string): AsyncGenerator<GenerateContentResponse> {
  return (async function* () {
    yield {
      candidates: [
        {
          content: { role: 'model', parts: [{ text }] },
          finishReason: 'STOP',
        },
      ],
    } as unknown as GenerateContentResponse;
  })();
}

function makeGenerator(
  generateContentStream = vi.fn(),
): ContentGenerator & { generateContentStream: ReturnType<typeof vi.fn> } {
  return {
    generateContent: vi.fn(),
    generateContentStream,
    embedContent: vi.fn(),
    batchEmbedContents: vi.fn(),
  } as unknown as ContentGenerator & {
    generateContentStream: ReturnType<typeof vi.fn>;
  };
}

async function drain(stream: AsyncGenerator<StreamEvent>) {
  const events: StreamEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
  }
  return events;
}

describe('bound-route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRetryWithBackoff.mockImplementation(
      async (fn: () => Promise<unknown>) => await fn(),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('snapshots a shallow copy of contentGeneratorConfig and preserves allowPersistentRetry for normal sends', () => {
    const gen = makeGenerator();
    const liveConfig: ContentGeneratorConfig = {
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
      baseUrl: 'http://47.77.219.17:8317',
      retryErrorCodes: [503],
    };
    const config = {
      getContentGenerator: vi.fn().mockReturnValue(gen),
      getContentGeneratorConfig: vi.fn().mockReturnValue(liveConfig),
    } as unknown as Config;

    const bound = snapshotBoundRoute(config);
    expect(bound).toBeDefined();

    // Mutate the live config in place (as Config.setModel does) after snapshotting.
    liveConfig.model = 'qwen4-max';
    liveConfig.authType = AuthType.USE_OPENAI;
    liveConfig.baseUrl = 'https://dashscope.example/v1';

    expect(bound?.contentGenerator).toBe(gen);
    expect(bound?.contentGeneratorConfig).toMatchObject({
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
      baseUrl: 'http://47.77.219.17:8317',
    });

    const overrides = buildRequestOverrides(undefined, bound, false);
    expect(overrides).toEqual({
      contentGenerator: gen,
      contentGeneratorConfig: bound?.contentGeneratorConfig,
      retryAuthType: AuthType.USE_GEMINI,
      retryErrorCodes: [503],
      allowPersistentRetry: true,
    });
    const channelSnapshot = { routes: [] };
    expect(
      buildRequestOverrides(undefined, bound, false, channelSnapshot),
    ).toEqual({
      contentGenerator: gen,
      contentGeneratorConfig: bound?.contentGeneratorConfig,
      retryAuthType: AuthType.USE_GEMINI,
      retryErrorCodes: [503],
      allowPersistentRetry: true,
      channelSnapshot,
    });
    const exactConfig: ContentGeneratorConfig = {
      model: 'gemini-4-neon-xhigh',
      authType: AuthType.USE_GEMINI,
      baseUrl: 'https://exact.example/v1',
      retryErrorCodes: [502],
    };
    expect(
      buildRequestOverrides(
        {
          contentGenerator: gen,
          contentGeneratorConfig: exactConfig,
          retryErrorCodes: [502],
        },
        undefined,
        false,
        channelSnapshot,
      ),
    ).toEqual({
      contentGenerator: gen,
      contentGeneratorConfig: exactConfig,
      retryAuthType: undefined,
      retryErrorCodes: [502],
      allowPersistentRetry: false,
      channelSnapshot,
    });
  });

  it('returns undefined when contentGenerator is not initialized yet', () => {
    const config = {
      getContentGenerator: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;

    expect(snapshotBoundRoute(config)).toBeUndefined();
    expect(buildRequestOverrides(undefined, undefined, false)).toBeUndefined();
    const channelSnapshot = { routes: [] };
    expect(
      buildRequestOverrides(undefined, undefined, false, channelSnapshot),
    ).toEqual({ allowPersistentRetry: true, channelSnapshot });
  });

  function makeLiveConfig(initial: {
    model: string;
    generator: ContentGenerator;
    generatorConfig: ContentGeneratorConfig;
  }) {
    let activeModel = initial.model;
    let activeGenerator = initial.generator;
    let activeGeneratorConfig = initial.generatorConfig;

    const config = {
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getTelemetryLogPromptsEnabled: vi.fn().mockReturnValue(false),
      getUsageStatisticsEnabled: vi.fn().mockReturnValue(false),
      getDebugMode: vi.fn().mockReturnValue(false),
      getContentGenerator: vi.fn(() => activeGenerator),
      getContentGeneratorConfig: vi.fn(() => activeGeneratorConfig),
      getModel: vi.fn(() => activeModel),
      getModelRouteIdentity: vi.fn(
        (m: string, cg?: ContentGeneratorConfig) =>
          `${cg?.authType ?? activeGeneratorConfig.authType}:${m}@${cg?.baseUrl ?? activeGeneratorConfig.baseUrl ?? ''}`,
      ),
      getEffectiveInputModalities: vi.fn().mockReturnValue({}),
      getBaseLlmClient: vi.fn().mockReturnValue(undefined),
      getModelFallbacks: vi.fn().mockReturnValue([]),
      isModelAvailabilityTrackingEnabled: vi.fn().mockReturnValue(false),
      getModelAvailabilityService: vi.fn(),
      getChatCompression: vi.fn().mockReturnValue(undefined),
      getClearContextOnIdle: vi.fn().mockReturnValue(undefined),
      getAutoCompactThreshold: vi.fn().mockReturnValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDebugLogger: vi
        .fn()
        .mockReturnValue({ debug: vi.fn(), warn: vi.fn(), info: vi.fn() }),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      takePendingManualPlanExitNotice: vi.fn().mockReturnValue(undefined),
      restorePendingManualPlanExitNotice: vi.fn(),
      getFileReadCache: vi.fn().mockReturnValue({
        clear: vi.fn(),
        markAllReadsEvictedFromHistory: vi.fn(),
      }),
      getRestoreAskUserQuestion: vi.fn().mockReturnValue(false),
      getProjectRoot: vi.fn().mockReturnValue('/test'),
      getTargetDir: vi.fn().mockReturnValue('/test'),
      storage: { getProjectTempDir: vi.fn().mockReturnValue('/tmp') },
    } as unknown as Config;

    const switchLiveModel = (next: {
      model: string;
      generator: ContentGenerator;
      generatorConfig: ContentGeneratorConfig;
    }) => {
      activeModel = next.model;
      activeGenerator = next.generator;
      activeGeneratorConfig = next.generatorConfig;
    };

    return { config, switchLiveModel };
  }

  it('switches outer rate-limit retry to the new generator when the session model switches mid-backoff', async () => {
    const dashscopeGen = makeGenerator(
      vi.fn().mockImplementation(async () => makeTextStream('wrong-provider')),
    );
    let geminiAttempts = 0;
    const geminiGen = makeGenerator(
      vi.fn().mockImplementation(async () => {
        geminiAttempts++;
        if (geminiAttempts === 1) {
          // Simulate Session.setModel switching the session to DashScope while
          // this turn is entering outer rate-limit backoff.
          switchLiveModel({
            model: 'qwen4-max',
            generator: dashscopeGen,
            generatorConfig: {
              model: 'qwen4-max',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://dashscope.example/compatible-mode/v1',
            },
          });
          const err = new Error('Too Many Requests') as Error & {
            status?: number;
          };
          err.status = 429;
          throw err;
        }
        return makeTextStream('recovered-on-gemini');
      }),
    );

    const { config, switchLiveModel } = makeLiveConfig({
      model: 'gemini-4-neon-xhigh',
      generator: geminiGen,
      generatorConfig: {
        model: 'gemini-4-neon-xhigh',
        authType: AuthType.USE_GEMINI,
        baseUrl: 'http://47.77.219.17:8317',
        maxRetries: 1,
        retryInitialDelayMs: 1,
        retryMaxDelayMs: 1,
      },
    });

    const chat = new LlmChat(config, {}, []);
    const stream = await chat.sendMessageStream(
      'gemini-4-neon-xhigh',
      { message: 'hello' },
      'prompt-rate-limit-switch',
    );
    const events = await drain(stream);

    expect(geminiGen.generateContentStream).toHaveBeenCalledTimes(1);
    expect(geminiGen.generateContentStream).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gemini-4-neon-xhigh' }),
      'prompt-rate-limit-switch',
    );
    expect(dashscopeGen.generateContentStream).toHaveBeenCalledTimes(1);
    expect(dashscopeGen.generateContentStream).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'qwen4-max' }),
      'prompt-rate-limit-switch',
    );
    expect(events.some((e) => e.type === StreamEventType.RETRY)).toBe(true);
  });

  it('wakes a rate-limit backoff immediately on skipDelay and switches to the new route', async () => {
    const dashscopeGen = makeGenerator(
      vi.fn().mockImplementation(async () => makeTextStream('on-dashscope')),
    );
    const geminiGen = makeGenerator(
      vi.fn().mockImplementation(async () => {
        const err = new Error('Too Many Requests') as Error & {
          status?: number;
        };
        err.status = 429;
        throw err;
      }),
    );
    const { config, switchLiveModel } = makeLiveConfig({
      model: 'gemini-4-neon-xhigh',
      generator: geminiGen,
      generatorConfig: {
        model: 'gemini-4-neon-xhigh',
        authType: AuthType.USE_GEMINI,
        baseUrl: 'http://47.77.219.17:8317',
        maxRetries: 1,
        retryInitialDelayMs: 60_000,
        retryMaxDelayMs: 60_000,
      },
    });

    const chat = new LlmChat(config, {}, []);
    const stream = await chat.sendMessageStream(
      'gemini-4-neon-xhigh',
      { message: 'hello' },
      'prompt-skip-delay',
    );
    let skipped = false;
    for await (const event of stream) {
      if (event.type === StreamEventType.RETRY && event.retryInfo && !skipped) {
        switchLiveModel({
          model: 'qwen4-max',
          generator: dashscopeGen,
          generatorConfig: {
            model: 'qwen4-max',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
          },
        });
        expect(event.retryInfo.skipDelay).toBeTypeOf('function');
        event.retryInfo.skipDelay?.();
        skipped = true;
      }
    }

    expect(skipped).toBe(true);
    expect(geminiGen.generateContentStream).toHaveBeenCalledTimes(1);
    expect(dashscopeGen.generateContentStream).toHaveBeenCalledTimes(1);
    expect(dashscopeGen.generateContentStream).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'qwen4-max' }),
      'prompt-skip-delay',
    );
  });

  it('switches route when an inner retry re-dispatches after a model switch', async () => {
    const dashscopeGen = makeGenerator(
      vi.fn().mockImplementation(async () => makeTextStream('on-dashscope')),
    );
    const geminiGen = makeGenerator(
      vi.fn().mockImplementation(async () => {
        const err = new Error('Too Many Requests') as Error & {
          status?: number;
        };
        err.status = 429;
        throw err;
      }),
    );
    const { config, switchLiveModel } = makeLiveConfig({
      model: 'gemini-4-neon-xhigh',
      generator: geminiGen,
      generatorConfig: {
        model: 'gemini-4-neon-xhigh',
        authType: AuthType.USE_GEMINI,
        baseUrl: 'http://47.77.219.17:8317',
      },
    });
    mockRetryWithBackoff.mockImplementation(
      async (fn: () => Promise<unknown>) => {
        try {
          return await fn();
        } catch {
          switchLiveModel({
            model: 'qwen4-max',
            generator: dashscopeGen,
            generatorConfig: {
              model: 'qwen4-max',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://dashscope.example/compatible-mode/v1',
            },
          });
          return await fn();
        }
      },
    );

    const chat = new LlmChat(config, {}, []);
    const events = await drain(
      await chat.sendMessageStream(
        'gemini-4-neon-xhigh',
        { message: 'hello' },
        'prompt-inner-retry-switch',
      ),
    );

    expect(geminiGen.generateContentStream).toHaveBeenCalledTimes(1);
    expect(dashscopeGen.generateContentStream).toHaveBeenCalledTimes(1);
    expect(dashscopeGen.generateContentStream).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'qwen4-max' }),
      'prompt-inner-retry-switch',
    );
    expect(
      events.some(
        (event) =>
          event.type === StreamEventType.CHUNK &&
          event.value.candidates?.[0]?.content?.parts?.[0]?.text ===
            'on-dashscope',
      ),
    ).toBe(true);
  });

  it('keeps the locked exact route when the config changes mid-backoff', async () => {
    const liveSwitch: {
      run?: (next: {
        model: string;
        generator: ContentGenerator;
        generatorConfig: ContentGeneratorConfig;
      }) => void;
    } = {};
    const dashscopeGen = makeGenerator(
      vi.fn().mockImplementation(async () => makeTextStream('wrong-route')),
    );
    let lockedAttempts = 0;
    const lockedGen = makeGenerator(
      vi.fn().mockImplementation(async () => {
        lockedAttempts++;
        if (lockedAttempts === 1) {
          liveSwitch.run?.({
            model: 'qwen4-max',
            generator: dashscopeGen,
            generatorConfig: {
              model: 'qwen4-max',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://dashscope.example/compatible-mode/v1',
            },
          });
          const err = new Error('Too Many Requests') as Error & {
            status?: number;
          };
          err.status = 429;
          throw err;
        }
        return makeTextStream('recovered-on-locked');
      }),
    );
    const lockedConfig: ContentGeneratorConfig = {
      model: 'gemini-locked',
      authType: AuthType.USE_GEMINI,
      baseUrl: 'http://47.77.219.17:8317',
      maxRetries: 1,
      retryInitialDelayMs: 1,
      retryMaxDelayMs: 1,
    };
    const { config, switchLiveModel } = makeLiveConfig({
      model: 'gemini-4-neon-xhigh',
      generator: lockedGen,
      generatorConfig: lockedConfig,
    });
    liveSwitch.run = switchLiveModel;
    const resolveForModel = vi.fn().mockResolvedValue({
      model: 'gemini-locked',
      contentGenerator: lockedGen,
      contentGeneratorConfig: lockedConfig,
    });
    vi.mocked(config.getBaseLlmClient).mockReturnValue({
      resolveForModel,
    } as never);

    const chat = new LlmChat(config, {}, []);
    const stream = await chat.sendMessageStream(
      'gemini-locked\0',
      { message: 'hello' },
      'prompt-locked-route',
    );
    await drain(stream);

    expect(lockedGen.generateContentStream).toHaveBeenCalledTimes(2);
    expect(lockedGen.generateContentStream).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ model: 'gemini-locked' }),
      'prompt-locked-route',
    );
    expect(dashscopeGen.generateContentStream).not.toHaveBeenCalled();
  });

  it('keeps a queued sendMessageStream bound to its starting generator across previousSend await', async () => {
    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });

    const paiGen = makeGenerator(
      vi.fn().mockImplementation(async (_req: unknown, promptId: string) => {
        if (promptId === 'prompt-first') {
          return (async function* () {
            await firstSendGate;
            yield {
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: 'first-done' }] },
                  finishReason: 'STOP',
                },
              ],
            } as unknown as GenerateContentResponse;
          })();
        }
        return makeTextStream('second-on-pai');
      }),
    );
    const geminiGen = makeGenerator(
      vi.fn().mockImplementation(async () => makeTextStream('wrong-gemini')),
    );

    const { config, switchLiveModel } = makeLiveConfig({
      model: 'kimi-k3.1-pro',
      generator: paiGen,
      generatorConfig: {
        model: 'kimi-k3.1-pro',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://pai.example/v1',
      },
    });

    const chat = new LlmChat(config, {}, []);
    const firstStream = await chat.sendMessageStream(
      'kimi-k3.1-pro',
      { message: 'first' },
      'prompt-first',
    );
    const firstDrain = drain(firstStream);

    // Start second send while the first is still holding sendPromise.
    const secondStreamPromise = chat.sendMessageStream(
      'kimi-k3.1-pro',
      { message: 'second' },
      'prompt-second',
    );

    // Switch session model to Gemini while the second send is awaiting previousSend.
    switchLiveModel({
      model: 'gemini-4-neon-xhigh',
      generator: geminiGen,
      generatorConfig: {
        model: 'gemini-4-neon-xhigh',
        authType: AuthType.USE_GEMINI,
        baseUrl: 'http://47.77.219.17:8317',
      },
    });

    releaseFirstSend();
    await firstDrain;
    const secondStream = await secondStreamPromise;
    await drain(secondStream);

    // Gemini must never receive kimi-k3.1-pro.
    expect(geminiGen.generateContentStream).not.toHaveBeenCalled();
    expect(paiGen.generateContentStream).toHaveBeenCalledTimes(2);
    expect(paiGen.generateContentStream).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ model: 'kimi-k3.1-pro' }),
      'prompt-second',
    );
  });
});
