/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  LlmChat,
  InvalidStreamError,
  StreamEventType,
  type StreamEvent,
} from './llm-chat.js';
import { FinishReason } from './genai-compat.js';
import {
  collect,
  fnCall,
  modelChunk,
  streamOf,
} from '../test-utils/model-fixtures.js';
import {
  eventsOfType,
  someChunk,
  hasChunkText,
} from './llm-chat-stream-events.test-support.js';

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeConfig(generateContentStream: unknown): Config {
  return {
    getSessionId: () => 'notification-recovery-session',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      authType: 'gemini',
      model: 'gemini-pro',
    }),
    getModel: () => 'gemini-pro',
    getModelRouteIdentity: () => 'gemini-pro@test',
    setModel: () => {},
    getProjectRoot: () => '/tmp/notification-recovery',
    getTargetDir: () => '/tmp/notification-recovery',
    getCliVersion: () => '1.0.0',
    storage: { getProjectTempDir: () => '/tmp/notification-recovery' },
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

const textChunk = (text: string, reason: string) =>
  modelChunk([{ text }], reason);
const truncated = (text: string) => streamOf(textChunk(text, 'MAX_TOKENS'));
const textStream = (text: string) => streamOf(textChunk(text, 'STOP'));
async function* streamThenThrow(
  chunks: GenerateContentResponse[],
  error: Error,
) {
  yield* chunks;
  throw error;
}
describe('output token recovery', () => {
  const generate = vi.fn();
  function serveStreams(...streams: AsyncGenerator<GenerateContentResponse>[]) {
    generate.mockReset().mockImplementation(async () => streams.shift());
  }
  const expectStreamCalls = (count: number) =>
    expect(generate).toHaveBeenCalledTimes(count);
  const sendPro = (message: string, id: string) =>
    new LlmChat(makeConfig(generate)).sendMessageStream(
      'gemini-pro',
      { message },
      id,
    );
  async function collectStreamWithFakeTimers(
    stream: AsyncGenerator<StreamEvent>,
    advanceByMs: number = 10_000,
  ): Promise<StreamEvent[]> {
    const collecting = collect(stream);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(advanceByMs);
    return collecting;
  }

  it('discards deferred tool calls before retrying a recovery stream', async () => {
    vi.useFakeTimers();
    serveStreams(
      truncated('initial'),
      truncated('escalated'),
      streamThenThrow(
        [
          modelChunk([
            fnCall('read_file', { path: '/tmp/r.txt' }, 'abandoned-read'),
          ]),
        ],
        new InvalidStreamError(
          'Invalid continuation stream.',
          'NO_FINISH_REASON',
        ),
      ),
      textStream(' recovered'),
    );

    const events = await collectStreamWithFakeTimers(
      await sendPro('essay', 'prompt-recovery-discard-tool'),
      15_000,
    );

    expectStreamCalls(4);
    expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(3);
    expect(
      someChunk(events, (parts) => parts.some((part) => part.functionCall)),
    ).toBe(false);
    expect(hasChunkText(events, ' recovered')).toBe(true);
  });

  it('discards escalated tool calls when retrying an invalid stream', async () => {
    vi.useFakeTimers();
    serveStreams(
      truncated('initial'),
      streamThenThrow(
        [modelChunk([fnCall('read_file', { path: '/tmp/a' }, 'abandoned')])],
        new InvalidStreamError('invalid escalation', 'NO_FINISH_REASON'),
      ),
      textStream('done'),
    );
    const events = await collectStreamWithFakeTimers(
      await sendPro('essay', 'prompt-escalation-retry'),
      15000,
    );
    expectStreamCalls(3);
    expect(
      someChunk(events, (parts) => parts.some((part) => part.functionCall)),
    ).toBe(false);
    expect(hasChunkText(events, 'done')).toBe(true);
  });
  it.each([
    FinishReason.STOP,
    FinishReason.SAFETY,
    FinishReason.IMAGE_SAFETY,
    FinishReason.IMAGE_RECITATION,
    FinishReason.IMAGE_PROHIBITED_CONTENT,
    FinishReason.IMAGE_OTHER,
  ])('keeps %s when transport fails after recovery closes', async (reason) => {
    serveStreams(
      truncated('initial'),
      truncated('escalated'),
      streamThenThrow(
        [textChunk('done', reason)],
        new Error('transport failed after close'),
      ),
    );
    const events = await collect(
      await sendPro('essay', 'prompt-closed-recovery'),
    );
    expect(events.at(-1)).toMatchObject({
      type: StreamEventType.CHUNK,
      value: { candidates: [{ finishReason: reason }] },
    });
  });
});
