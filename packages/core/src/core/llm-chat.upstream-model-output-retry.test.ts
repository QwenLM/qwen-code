/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { StreamEventType, type StreamEvent } from './llm-chat.js';
import { modelChunk, streamOf } from '../test-utils/model-fixtures.js';
import {
  collectWithTimerAdvance,
  createHarness,
  send,
  textStream,
} from './llm-chat.retry-backoff.test-helper.js';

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

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

vi.mock('../telemetry/loggers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../telemetry/loggers.js')>();
  return {
    ...actual,
    logApiRetry: vi.fn(),
  };
});

function chunksThenThrow(
  chunks: GenerateContentResponse[],
  error: unknown,
): AsyncGenerator<GenerateContentResponse> {
  return (async function* () {
    for (const chunk of chunks) {
      yield chunk;
    }
    throw error;
  })();
}

function malformedQwen4Error(): Error {
  return new Error('Malformed Qwen4 tool call: text outside a parameter');
}

function retryEventsOf(events: StreamEvent[]) {
  return events.filter(
    (event): event is Extract<StreamEvent, { type: StreamEventType.RETRY }> =>
      event.type === StreamEventType.RETRY,
  );
}

describe('LlmChat upstream model-output format error retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it('replays from scratch when Malformed Qwen4 tool call arrives before visible content', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    generateContentStream
      .mockResolvedValueOnce(
        chunksThenThrow(
          [modelChunk([{ text: 'thinking...', thought: true }])],
          malformedQwen4Error(),
        ),
      )
      .mockResolvedValueOnce(textStream('Recovered cleanly'));

    const stream = await send(chat, 'prompt-qwen4-replay');
    const { events, caughtError } = await collectWithTimerAdvance(stream, [
      5_000,
    ]);

    expect(caughtError).toBeUndefined();
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    const retries = retryEventsOf(events);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      type: StreamEventType.RETRY,
      retryDiagnostics: {
        kind: 'provider',
        reason: 'upstream-model-output-error',
      },
    });
    expect(retries[0]?.isContinuation).toBeUndefined();
  });

  it('continues mid-stream when Malformed Qwen4 tool call arrives after partial prose', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    generateContentStream
      .mockResolvedValueOnce(
        chunksThenThrow(
          [modelChunk([{ text: 'Let me check for an edit tool.' }])],
          malformedQwen4Error(),
        ),
      )
      .mockResolvedValueOnce(
        streamOf(
          modelChunk(
            [
              {
                functionCall: {
                  id: 'call_edit_1',
                  name: 'edit',
                  args: { file_path: 'foo.ts' },
                },
              },
            ],
            'STOP',
          ),
        ),
      );

    const stream = await send(chat, 'prompt-qwen4-continuation');
    const { events, caughtError } = await collectWithTimerAdvance(stream, [
      5_000,
    ]);

    expect(caughtError).toBeUndefined();
    expect(generateContentStream).toHaveBeenCalledTimes(2);
    const retries = retryEventsOf(events);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      type: StreamEventType.RETRY,
      isContinuation: true,
      retryDiagnostics: {
        kind: 'provider',
        reason: 'upstream-model-output-error',
      },
    });
    const history = chat.getHistory();
    const lastModelTurn = history[history.length - 1];
    expect(lastModelTurn?.role).toBe('model');
    expect(lastModelTurn?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'Let me check for an edit tool.' }),
        expect.objectContaining({
          functionCall: expect.objectContaining({ name: 'edit' }),
        }),
      ]),
    );
  });

  it('stops after the bounded retry budget when Malformed Qwen4 tool call repeats', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    const persistentError = malformedQwen4Error();
    generateContentStream.mockImplementation(async () =>
      chunksThenThrow(
        [modelChunk([{ text: 'Let me check for an edit tool.' }])],
        persistentError,
      ),
    );

    const stream = await send(chat, 'prompt-qwen4-exhausted');
    const { events, caughtError } = await collectWithTimerAdvance(stream, [
      15_000,
    ]);

    expect(caughtError).toBe(persistentError);
    // 1 initial attempt + 3 bounded continuation retries
    expect(generateContentStream).toHaveBeenCalledTimes(4);
    expect(retryEventsOf(events)).toHaveLength(3);
  });

  it('does not double-retry in LlmChat when stream establishment already exhausted retryWithBackoff', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    const preStreamError = Object.assign(
      new Error('400 Malformed Qwen4 tool call: text outside a parameter'),
      { status: 400 },
    );
    generateContentStream.mockRejectedValue(preStreamError);

    const stream = await send(chat, 'prompt-qwen4-prestream-no-double');
    const { events, caughtError } = await collectWithTimerAdvance(stream, [
      10_000,
    ]);

    expect(caughtError).toBe(preStreamError);
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(retryEventsOf(events)).toHaveLength(0);
  });

  it('does not silently swallow Malformed Qwen4 tool call arriving after a STOP finish chunk', async () => {
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness();
    const trailingError = malformedQwen4Error();
    generateContentStream.mockResolvedValueOnce(
      chunksThenThrow(
        [modelChunk([{ text: 'partial answer' }], 'STOP')],
        trailingError,
      ),
    );

    const stream = await send(chat, 'prompt-qwen4-after-stop');
    const { events, caughtError } = await collectWithTimerAdvance(stream, [
      5_000,
    ]);

    expect(caughtError).toBe(trailingError);
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(retryEventsOf(events)).toHaveLength(0);
  });
});
