/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from './contentGenerator.js';
import { type LlmChat, StreamEventType, type StreamEvent } from './llm-chat.js';
import { createHarness as createRetryHarness } from './llm-chat.retry-backoff.test-helper.js';
import {
  collect,
  content,
  fnCall,
  fnResponse,
  modelChunk,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';

const { mockRetryWithBackoff, mockLogContentRetry } = vi.hoisted(() => ({
  mockRetryWithBackoff: vi.fn(),
  mockLogContentRetry: vi.fn(),
}));

vi.mock('../utils/retry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/retry.js')>()),
  retryWithBackoff: mockRetryWithBackoff,
}));
vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));
vi.mock('../telemetry/loggers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/loggers.js')>()),
  logContentRetry: mockLogContentRetry,
}));

function createHarness(generatorConfig: Record<string, unknown>) {
  return createRetryHarness(
    { authType: AuthType.USE_GEMINI, ...generatorConfig },
    { getUsageStatisticsEnabled: () => true },
  );
}

function needMoreTokens() {
  return streamOf(
    modelChunk([{ thought: true, text: 'I need more tokens.' }], 'MAX_TOKENS'),
  );
}

function escalated(events: StreamEvent[]) {
  return events.some(
    (event) =>
      event.type === StreamEventType.RETRY &&
      event.maxOutputTokensEscalated !== undefined,
  );
}

async function collectToolResult(
  advanceByMs: number,
  promptId: string,
  chat: LlmChat,
  model: string,
) {
  chat.setHistory([
    userText('inspect the project'),
    content(
      'model',
      fnCall('read_file', { path: '/tmp/example' }, 'call_read_file'),
    ),
  ]);
  const stream = await chat.sendMessageStream(
    model,
    {
      message: [
        fnResponse('read_file', { output: 'file contents' }, 'call_read_file'),
      ],
    },
    promptId,
  );
  const collecting = collect(stream);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(advanceByMs);
  return collecting;
}

describe('LlmChat configured output budget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it('should not escalate thought-only MAX_TOKENS responses when the budget is configured as max_completion_tokens', async () => {
    // Provider setup writes the "Max output tokens" field under
    // `max_completion_tokens` for GPT-5 / o-series ids; that is the user's
    // ceiling exactly like `max_tokens`, so the escalation gate must see it.
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness({
      contextWindowSize: 400_000,
      samplingParams: { max_completion_tokens: 1024 },
    });
    generateContentStream
      .mockResolvedValueOnce(needMoreTokens())
      .mockResolvedValueOnce(
        streamOf(modelChunk([{ text: 'Finished the analysis.' }], 'STOP')),
      );

    const events = await collectToolResult(
      5_000,
      'prompt-id-tool-result-user-max-completion-tokens',
      chat,
      'openai.gpt-5.5',
    );

    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(escalated(events)).toBe(false);
    expect(mockLogContentRetry).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        error_type: 'NO_TOOL_RESULT_PROGRESS_MAX_TOKENS',
        model: 'openai.gpt-5.5',
      }),
    );
  });

  it('honours a max_completion_tokens budget as the first-send output ceiling', async () => {
    // 100_000 sits above defaultOutputCeiling('openai.gpt-5.5') (the
    // unknown-model default), so a reader that only knew `max_tokens` would
    // clamp the first send to the default and the pipeline would shrink the
    // configured budget to match; the window (400K) leaves room for it.
    vi.useFakeTimers();
    const { chat, generateContentStream } = createHarness({
      contextWindowSize: 400_000,
      samplingParams: { max_completion_tokens: 100_000 },
    });
    generateContentStream.mockResolvedValueOnce(
      streamOf(modelChunk([{ text: 'done' }], 'STOP')),
    );

    await collectToolResult(
      1_000,
      'prompt-id-tool-result-max-completion-tokens-ceiling',
      chat,
      'openai.gpt-5.5',
    );

    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(
      generateContentStream.mock.calls[0]![0].config?.maxOutputTokens,
    ).toBe(100_000);
  });
});
