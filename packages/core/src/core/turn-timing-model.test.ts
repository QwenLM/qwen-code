/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import { FinishReason } from './genai-compat.js';
import type { LlmChat, StreamEvent } from './llm-chat.js';
import { StreamEventType } from './llm-chat.js';
import { LlmEventType, Turn } from './turn.js';
import {
  clearTurnTimingsForTesting,
  finishTurnTiming,
  startTurnTiming,
} from './turn-timing-tracker.js';
import { beginRetryWait } from '../utils/retry-wait.js';

function makeResponse(
  parts: Array<Record<string, unknown>>,
  finishReason?: FinishReason,
): GenerateContentResponse {
  return {
    candidates: [
      {
        content: { role: 'model', parts },
        ...(finishReason ? { finishReason } : {}),
      },
    ],
  } as unknown as GenerateContentResponse;
}

describe('Turn.run critical-path milestones and retryBackoff wiring', () => {
  afterEach(() => {
    clearTurnTimingsForTesting();
  });

  it('binds retry-wait observer across Turn.run and latches ttft before firstVisibleText', async () => {
    let clock = 1000;
    const promptId = 'turn-s3-prompt-1';
    const tracker = startTurnTiming(promptId, { now: () => clock });
    expect(tracker).toBeDefined();

    const fakeChat = {
      sendMessageStream: async (): Promise<AsyncGenerator<StreamEvent>> =>
        (async function* () {
          // Simulate sampling with an embedded backoff sleep announced via retry-wait.
          clock = 1020;
          const endSampling = tracker!.beginSampling();
          try {
            clock = 1060;
            const endWait = beginRetryWait(80);
            clock = 1140;
            endWait();

            yield { type: StreamEventType.RETRY };

            clock = 1180;
            yield {
              type: StreamEventType.CHUNK,
              value: makeResponse([{ text: 'thinking...', thought: true }]),
            };

            clock = 1230;
            yield {
              type: StreamEventType.CHUNK,
              value: makeResponse([{ text: 'Hello world' }], FinishReason.STOP),
            };
          } finally {
            clock = 1260;
            endSampling();
          }
        })(),
      recordCompletedToolCalls: () => {},
    } as unknown as LlmChat;

    const turn = new Turn(fakeChat, promptId);
    const events: LlmEventType[] = [];
    for await (const event of turn.run(
      'test-model',
      [{ text: 'hi' }],
      new AbortController().signal,
    )) {
      events.push(event.type);
    }

    clock = 1280;
    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    expect(events).toContain(LlmEventType.Retry);
    expect(events).toContain(LlmEventType.Thought);
    expect(events).toContain(LlmEventType.Content);
    expect(snap?.milestones).toEqual({
      ttftMs: 180,
      firstVisibleTextMs: 230,
    });
    expect(snap?.report).toEqual({
      status: 'complete',
      durations: {
        durationMs: 280,
        samplingMs: 160, // (1020..1060) + (1140..1260)
        retryBackoffMs: 80, // 1060..1140
        compactionMs: 0,
        autoReviewMs: 0,
        userWaitMs: 0,
        toolsMs: 0,
        overheadMs: 40, // (1000..1020) + (1260..1280)
        unknownMs: 0,
      },
    });
  });

  it('latches ttft on tool-call-only responses without setting firstVisibleText', async () => {
    let clock = 200;
    const promptId = 'turn-s3-tool-only';
    const tracker = startTurnTiming(promptId, { now: () => clock });

    const fakeChat = {
      sendMessageStream: async (): Promise<AsyncGenerator<StreamEvent>> =>
        (async function* () {
          clock = 240;
          yield {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          id: 'call-1',
                          name: 'read_file',
                          args: { path: 'a.ts' },
                        },
                      },
                    ],
                  },
                  finishReason: FinishReason.STOP,
                },
              ],
              functionCalls: [
                {
                  id: 'call-1',
                  name: 'read_file',
                  args: { path: 'a.ts' },
                },
              ],
            } as unknown as GenerateContentResponse,
          };
        })(),
      recordCompletedToolCalls: () => {},
    } as unknown as LlmChat;

    const turn = new Turn(fakeChat, promptId);
    const events: LlmEventType[] = [];
    for await (const event of turn.run(
      'test-model',
      [{ text: 'read a.ts' }],
      new AbortController().signal,
    )) {
      events.push(event.type);
    }

    clock = 300;
    const snap = finishTurnTiming(promptId, 'ok', { expectedOwner: tracker });
    expect(events).toContain(LlmEventType.ToolCallRequest);
    expect(snap?.milestones).toEqual({ ttftMs: 40 });
    expect(snap?.milestones.firstVisibleTextMs).toBeUndefined();
  });
});
