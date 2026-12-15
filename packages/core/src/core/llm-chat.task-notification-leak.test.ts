/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse, Part } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import { LlmChat, StreamEventType, type StreamEvent } from './llm-chat.js';

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function textChunk(
  text: string,
  finishReason?: string,
): GenerateContentResponse {
  return {
    candidates: [
      {
        content: { role: 'model', parts: [{ text }] },
        ...(finishReason ? { finishReason } : {}),
      },
    ],
  } as unknown as GenerateContentResponse;
}

function finishOnlyChunk(): GenerateContentResponse {
  return {
    candidates: [{ finishReason: 'STOP' }],
  } as unknown as GenerateContentResponse;
}

function streamOf(
  ...chunks: GenerateContentResponse[]
): AsyncGenerator<GenerateContentResponse> {
  return (async function* () {
    for (const chunk of chunks) {
      yield chunk;
    }
  })();
}

function makeRecordingService(
  recordAssistantTurn: ReturnType<typeof vi.fn>,
): ChatRecordingService {
  return {
    recordUserMessage: vi.fn(),
    recordAssistantTurn,
    recordToolResult: vi.fn(),
    recordChatCompression: vi.fn(),
    recordSlashCommand: vi.fn(),
  } as unknown as ChatRecordingService;
}

function makeConfig(generateContentStream: unknown): Config {
  return {
    getSessionId: () => 'task-notification-leak-session',
    getTelemetryLogPromptsEnabled: () => false,
    getUsageStatisticsEnabled: () => false,
    getDebugMode: () => false,
    getContentGeneratorConfig: () => ({
      authType: 'gemini',
      model: 'test-model',
    }),
    getModel: () => 'test-model',
    getModelRouteIdentity: () => 'test-model@test',
    setModel: () => {},
    getProjectRoot: () => '/tmp/task-notification-leak',
    getTargetDir: () => '/tmp/task-notification-leak',
    getCliVersion: () => '1.0.0',
    storage: { getProjectTempDir: () => '/tmp/task-notification-leak' },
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

async function runChatTurn(
  promptId: string,
  ...streams: Array<AsyncGenerator<GenerateContentResponse>>
) {
  const recordAssistantTurn = vi.fn();
  const generateContentStream = vi.fn();
  for (const s of streams) {
    generateContentStream.mockResolvedValueOnce(s);
  }
  const chat = new LlmChat(
    makeConfig(generateContentStream),
    {},
    [],
    makeRecordingService(recordAssistantTurn),
  );
  const events: StreamEvent[] = [];
  const streamedTexts: string[] = [];
  const stream = await chat.sendMessageStream(
    'test-model',
    { message: 'test' },
    promptId,
  );
  for await (const event of stream) {
    events.push(event);
    if (event.type === StreamEventType.CHUNK) {
      for (const part of event.value.candidates?.[0]?.content?.parts ?? []) {
        if (part.text) streamedTexts.push(part.text);
      }
    }
  }
  return {
    chat,
    events,
    streamedText: streamedTexts.join(''),
    generateContentStream,
    recordAssistantTurn,
  };
}

describe('LlmChat background task notification XML leak filtering (#20807)', () => {
  it.each([
    [
      'strips an orphaned background task notification tail after ordinary prose',
      [
        textChunk('The background check has finished.\n'),
        textChunk('</status>\n<summary>Example task completed.</summary>\n'),
        textChunk('</task-notification>', 'STOP'),
      ],
      'prompt-id-task-notification-orphaned-tail',
    ],
    [
      'strips a full background task notification envelope after ordinary prose',
      [
        textChunk('The background check has finished.\n'),
        textChunk(
          '<task-notification>\n<status>completed</status>\n' +
            '<summary>Example task completed.</summary>\n',
        ),
        textChunk('</task-notification>', 'STOP'),
      ],
      'prompt-id-task-notification-full-tail',
    ],
  ])('%s', async (_title, chunks, promptId) => {
    const {
      chat,
      events,
      streamedText,
      generateContentStream,
      recordAssistantTurn,
    } = await runChatTurn(promptId, streamOf(...chunks));

    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === StreamEventType.RETRY)).toBe(false);
    expect(streamedText).toBe('The background check has finished.');
    expect(chat.getHistory().at(-1)?.parts).toEqual([
      { text: 'The background check has finished.' },
    ]);
    expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
    expect(recordAssistantTurn.mock.calls[0]?.[0].message).toEqual([
      { text: 'The background check has finished.' },
    ]);
  });

  it('preserves literal HTML, protocol tag mentions, and fenced XML examples', async () => {
    const expected =
      '<details><summary>Title</summary></details> Use the literal <analysis> tag.\n' +
      '```xml\n<task-notification>\n<status>completed</status>\n' +
      '<summary>Example task completed.</summary>\n</task-notification>\n```';
    const {
      chat,
      events,
      streamedText,
      generateContentStream,
      recordAssistantTurn,
    } = await runChatTurn(
      'prompt-id-task-notification-fenced-control',
      streamOf(textChunk(expected, 'STOP')),
    );

    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === StreamEventType.RETRY)).toBe(false);
    expect(streamedText).toBe(expected);
    expect(chat.getHistory().at(-1)?.parts).toEqual([{ text: expected }]);
    expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
    expect(recordAssistantTurn.mock.calls[0]?.[0].message).toEqual([
      { text: expected },
    ]);
  });

  it('flushes held non-notification text on a finish-only chunk', async () => {
    const expected =
      'The background check has finished.\n<summary>Unclosed example</summary>';
    const {
      chat,
      events,
      streamedText,
      generateContentStream,
      recordAssistantTurn,
    } = await runChatTurn(
      'prompt-id-task-notification-finish-only-flush',
      streamOf(
        textChunk('The background check has finished.\n'),
        textChunk('<summary>Unclosed example</summary>'),
        finishOnlyChunk(),
      ),
    );

    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === StreamEventType.RETRY)).toBe(false);
    expect(streamedText).toBe(expected);
    expect(chat.getHistory().at(-1)?.parts).toEqual([{ text: expected }]);
    expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
    expect(recordAssistantTurn.mock.calls[0]?.[0].message).toEqual([
      { text: expected },
    ]);
  });

  it('retries when stripping a leaked task-notification block leaves no visible text', async () => {
    vi.useFakeTimers();
    const recordAssistantTurn = vi.fn();
    const generateContentStream = vi
      .fn()
      .mockResolvedValueOnce(
        streamOf(
          textChunk(
            '<task-notification>\n<status>completed</status>\n' +
              '<summary>Example task completed.</summary>\n</task-notification>',
            'STOP',
          ),
        ),
      )
      .mockResolvedValueOnce(
        streamOf(textChunk('Successful final response', 'STOP')),
      );

    const chat = new LlmChat(
      makeConfig(generateContentStream),
      {},
      [],
      makeRecordingService(recordAssistantTurn),
    );
    const events: StreamEvent[] = [];
    const streamedTexts: string[] = [];
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test' },
      'prompt-id-task-notification-only-retry',
    );
    const drainPromise = (async () => {
      for await (const event of stream) {
        events.push(event);
        if (event.type === StreamEventType.CHUNK) {
          for (const part of (event.value.candidates?.[0]?.content?.parts ??
            []) as Part[]) {
            if (part.text) streamedTexts.push(part.text);
          }
        }
      }
    })();
    await vi.runAllTimersAsync();
    await drainPromise;

    expect(generateContentStream).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.type === StreamEventType.RETRY)).toBe(true);
    expect(streamedTexts.join('')).toBe('Successful final response');
    expect(chat.getHistory().at(-1)?.parts).toEqual([
      { text: 'Successful final response' },
    ]);
    expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
    expect(recordAssistantTurn.mock.calls[0]?.[0].message).toEqual([
      { text: 'Successful final response' },
    ]);
  });
});
