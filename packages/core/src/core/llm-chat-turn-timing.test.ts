/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { ChatCompressionService } from '../services/chatCompressionService.js';
import { modelChunk } from '../test-utils/model-fixtures.js';
import { LlmChat } from './llm-chat.js';
import { CompressionStatus } from './turn.js';
import {
  clearTurnTimingsForTesting,
  finishTurnTiming,
  startTurnTiming,
} from './turn-timing-tracker.js';

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeConfig(
  generateContentStream: unknown,
  contextWindowSize?: number,
): Config {
  return {
    getSessionId: () => 'llm-chat-turn-timing-session',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      authType: 'gemini',
      model: 'test-model',
      contextWindowSize,
    }),
    getModel: () => 'test-model',
    getModelRouteIdentity: () => 'test-model@test',
    setModel: () => {},
    getProjectRoot: () => '/tmp/llm-chat-turn-timing',
    getTargetDir: () => '/tmp/llm-chat-turn-timing',
    getCliVersion: () => '1.0.0',
    storage: { getProjectTempDir: () => '/tmp/llm-chat-turn-timing' },
    getToolRegistry: () => ({ getTool: () => undefined }),
    getContentGenerator: () => ({ generateContentStream }),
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

describe('LlmChat production turn critical-path bindings', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearTurnTimingsForTesting();
  });

  it('attributes real sendMessageStream time to samplingMs and excludes it from overheadMs', async () => {
    const promptId = 'llm-chat-sampling-bind-1';
    const generateContentStream = vi.fn().mockImplementation(async () =>
      (async function* () {
        await sleep(50);
        yield modelChunk([{ text: 'hello' }], 'STOP', {
          promptTokenCount: 5,
          candidatesTokenCount: 2,
          totalTokenCount: 7,
        });
      })(),
    );

    const chat = new LlmChat(makeConfig(generateContentStream));
    const tracker = startTurnTiming(promptId);
    expect(tracker).toBeDefined();

    const stream = await chat.sendMessageStream(
      'test-model',
      { message: [{ text: 'hi' }] },
      promptId,
    );
    for await (const _event of stream) {
      // drain
    }

    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    expect(snap?.report.status).toBe('complete');
    if (snap?.report.status === 'complete') {
      expect(snap.report.durations.samplingMs).toBeGreaterThanOrEqual(35);
      expect(snap.report.durations.overheadMs).toBeLessThan(
        snap.report.durations.samplingMs,
      );
    }
  });

  it('attributes real pre-request auto-compaction to compactionMs without leaking into samplingMs', async () => {
    const promptId = 'llm-chat-compaction-bind-1';
    const compressSpy = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockImplementation(async () => {
        await sleep(55);
        return {
          newHistory: [
            { role: 'user', parts: [{ text: 'summary' }] },
            { role: 'model', parts: [{ text: 'ack' }] },
          ],
          info: {
            compressionStatus: CompressionStatus.COMPRESSED,
            originalTokenCount: 180_000,
            newTokenCount: 10_000,
          },
        };
      });
    const generateContentStream = vi.fn().mockImplementation(async () =>
      (async function* () {
        await sleep(45);
        yield modelChunk([{ text: 'after compress' }], 'STOP', {
          promptTokenCount: 10,
          candidatesTokenCount: 2,
          totalTokenCount: 12,
        });
      })(),
    );

    const longHistory: Content[] = Array.from({ length: 10 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'model',
      parts: [{ text: 'x'.repeat(2_000) }],
    }));
    const chat = new LlmChat(
      makeConfig(generateContentStream, 10_000),
      {},
      longHistory,
    );

    const tracker = startTurnTiming(promptId);
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: [{ text: 'continue' }] },
      promptId,
    );
    for await (const _event of stream) {
      // drain
    }

    expect(compressSpy).toHaveBeenCalled();
    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    expect(snap?.report.status).toBe('complete');
    if (snap?.report.status === 'complete') {
      expect(snap.report.durations.compactionMs).toBeGreaterThanOrEqual(40);
      expect(snap.report.durations.samplingMs).toBeGreaterThanOrEqual(30);
    }
  });

  it('attributes reactive compaction after context-overflow error to compactionMs', async () => {
    const promptId = 'llm-chat-reactive-compaction-bind-1';
    let reactiveCalls = 0;
    const compressSpy = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockImplementation(async (_chat, opts) => {
        if (!opts.force) {
          return {
            newHistory: null,
            info: {
              compressionStatus: CompressionStatus.NOOP,
              originalTokenCount: 100,
              newTokenCount: 100,
            },
          };
        }
        reactiveCalls += 1;
        await sleep(55);
        return {
          newHistory: [
            { role: 'user', parts: [{ text: 'reactive summary' }] },
            { role: 'model', parts: [{ text: 'ack' }] },
          ],
          info: {
            compressionStatus: CompressionStatus.COMPRESSED,
            originalTokenCount: 200_000,
            newTokenCount: 12_000,
          },
        };
      });

    let attempt = 0;
    const generateContentStream = vi.fn().mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        const overflowError = Object.assign(
          new Error(
            'This model maximum context length is 10000 tokens. However, your messages resulted in 20000 tokens.',
          ),
          { status: 400 },
        );
        throw overflowError;
      }
      return (async function* () {
        await sleep(45);
        yield modelChunk(
          [{ text: 'recovered after reactive compress' }],
          'STOP',
          {
            promptTokenCount: 12,
            candidatesTokenCount: 3,
            totalTokenCount: 15,
          },
        );
      })();
    });

    const history: Content[] = [
      { role: 'user', parts: [{ text: 'turn 1' }] },
      { role: 'model', parts: [{ text: 'reply 1' }] },
    ];
    const chat = new LlmChat(
      makeConfig(generateContentStream, 1_000_000),
      {},
      history,
    );

    const tracker = startTurnTiming(promptId);
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: [{ text: 'trigger overflow' }] },
      promptId,
    );
    for await (const _event of stream) {
      // drain
    }

    expect(attempt).toBe(2);
    expect(compressSpy).toHaveBeenCalled();
    expect(reactiveCalls).toBe(1);
    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    expect(snap?.report.status).toBe('complete');
    if (snap?.report.status === 'complete') {
      expect(snap.report.durations.compactionMs).toBeGreaterThanOrEqual(40);
      expect(snap.report.durations.samplingMs).toBeGreaterThanOrEqual(30);
    }
  });

  it('excludes forked LlmChat streams sharing the parent promptId from samplingMs and compactionMs', async () => {
    const promptId = 'llm-chat-forked-exclude-1';
    const generateContentStream = vi.fn().mockImplementation(async () =>
      (async function* () {
        await sleep(50);
        yield modelChunk([{ text: 'forked' }], 'STOP', {
          promptTokenCount: 5,
          candidatesTokenCount: 2,
          totalTokenCount: 7,
        });
      })(),
    );

    const forkedChat = new LlmChat(makeConfig(generateContentStream));
    forkedChat.isForkedChat = true;

    const tracker = startTurnTiming(promptId);
    const stream = await forkedChat.sendMessageStream(
      'test-model',
      { message: [{ text: 'side question' }] },
      promptId,
    );
    for await (const _event of stream) {
      // drain
    }

    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    expect(snap?.report.status).toBe('complete');
    if (snap?.report.status === 'complete') {
      expect(snap.report.durations.samplingMs).toBe(0);
      expect(snap.report.durations.compactionMs).toBe(0);
    }
  });
});
