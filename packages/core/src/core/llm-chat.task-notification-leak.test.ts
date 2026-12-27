/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse, Part } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import {
  InvalidStreamError,
  LlmChat,
  StreamEventType,
  type StreamEvent,
} from './llm-chat.js';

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
    [
      'strips a user-prefixed notification split across text deltas',
      [
        textChunk('The background check has finished.\n'),
        textChunk('us'),
        textChunk('er<task-not'),
        textChunk('ification>\n<task-id>example</task-id>\n'),
        textChunk('</task-notification>', 'STOP'),
      ],
      'prompt-id-task-notification-user-prefix',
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
    // Middle notification-only chunk is suppressed rather than yielded empty.
    const chunkEvents = events.filter((e) => e.type === StreamEventType.CHUNK);
    expect(chunkEvents).toHaveLength(2);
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

  it('throws InvalidStreamError(PROTOCOL_TAG_LEAK) when retries keep leaking notification-only XML', async () => {
    vi.useFakeTimers();
    const recordAssistantTurn = vi.fn();
    const leakOnly = () =>
      streamOf(
        textChunk(
          '<task-notification>\n<status>completed</status>\n' +
            '<summary>Example task completed.</summary>\n</task-notification>',
          'STOP',
        ),
      );
    const generateContentStream = vi
      .fn()
      .mockImplementation(async () => leakOnly());

    const chat = new LlmChat(
      makeConfig(generateContentStream),
      {},
      [],
      makeRecordingService(recordAssistantTurn),
    );
    const stream = await chat.sendMessageStream(
      'test-model',
      { message: 'test' },
      'prompt-id-task-notification-only-exhausted',
    );
    let caught: unknown;
    const drainPromise = (async () => {
      try {
        for await (const _event of stream) {
          // drain until exhaustion
        }
      } catch (err) {
        caught = err;
      }
    })();
    await vi.runAllTimersAsync();
    await drainPromise;

    expect(caught).toBeInstanceOf(InvalidStreamError);
    expect((caught as InvalidStreamError).type).toBe('PROTOCOL_TAG_LEAK');
    expect(generateContentStream.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('preserves Setext-preceded indented code examples and strips leaks after trailing-backslash code spans', async () => {
    const setextExample =
      'Example\n=======\n' +
      '    <task-notification>\n' +
      '    <status>completed</status>\n' +
      '    </task-notification>';
    const preserved = await runChatTurn(
      'prompt-id-task-notification-setext-indented',
      streamOf(textChunk(setextExample, 'STOP')),
    );
    expect(preserved.generateContentStream).toHaveBeenCalledTimes(1);
    expect(preserved.streamedText).toBe(setextExample);
    expect(preserved.chat.getHistory().at(-1)?.parts).toEqual([
      { text: setextExample },
    ]);

    const afterWindowsPath = await runChatTurn(
      'prompt-id-task-notification-escaped-close-tick',
      streamOf(
        textChunk('Saved to `C:\\tmp\\` now.\n'),
        textChunk(
          '<task-notification>\n<status>completed</status>\n</task-notification>',
          'STOP',
        ),
      ),
    );
    expect(afterWindowsPath.generateContentStream).toHaveBeenCalledTimes(1);
    expect(afterWindowsPath.streamedText).toBe('Saved to `C:\\tmp\\` now.');
    expect(afterWindowsPath.chat.getHistory().at(-1)?.parts).toEqual([
      { text: 'Saved to `C:\\tmp\\` now.' },
    ]);
  });

  it('preserves indented code examples after nested blockquote and list blocks', async () => {
    const envelope =
      '    <task-notification>\n' +
      '    <status>completed</status>\n' +
      '    <summary>Example task completed.</summary>\n' +
      '    </task-notification>';
    const cases = [
      {
        promptId: 'prompt-id-task-notification-blockquote-fence',
        text: `> \`\`\`txt\n> ok\n> \`\`\`\n${envelope}`,
      },
      {
        promptId: 'prompt-id-task-notification-list-fence',
        text:
          '- ```txt\n  ok\n  ```\n' +
          envelope
            .split('\n')
            .map((line) => `  ${line}`)
            .join('\n'),
      },
      {
        promptId: 'prompt-id-task-notification-multiline-link-ref',
        text: `[x]: /u\n  "title"\n${envelope}`,
      },
    ];
    for (const { promptId, text } of cases) {
      const result = await runChatTurn(
        promptId,
        streamOf(textChunk(text, 'STOP')),
      );
      expect(result.generateContentStream).toHaveBeenCalledTimes(1);
      expect(result.streamedText).toBe(text);
      expect(result.chat.getHistory().at(-1)?.parts).toEqual([{ text }]);
      expect(result.recordAssistantTurn).toHaveBeenCalledTimes(1);
      expect(result.recordAssistantTurn.mock.calls[0]?.[0].message).toEqual([
        { text },
      ]);
    }
  });

  it('does not retry as PROTOCOL_TAG_LEAK when a stripped envelope accompanies a thought part', async () => {
    const chunk: GenerateContentResponse = {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              { thought: true, text: 'Reporting the background task.' },
              {
                text: '<task-notification>\n<status>completed</status>\n</task-notification>',
              },
            ],
          },
          finishReason: 'STOP',
        },
      ],
    } as unknown as GenerateContentResponse;
    const result = await runChatTurn(
      'prompt-id-task-notification-thought-with-envelope',
      streamOf(chunk),
    );
    expect(result.generateContentStream).toHaveBeenCalledTimes(1);
    expect(result.events.some((e) => e.type === StreamEventType.RETRY)).toBe(
      false,
    );
    expect(result.chat.getHistory().at(-1)?.parts).toEqual([
      { thought: true, text: 'Reporting the background task.' },
    ]);
    expect(result.recordAssistantTurn).toHaveBeenCalledTimes(1);
  });

  it('does not retry as PROTOCOL_TAG_LEAK when prose follows a standalone user-prefixed opener before a real envelope (#21274)', async () => {
    const result = await runChatTurn(
      'prompt-id-task-notification-standalone-role-prose',
      streamOf(
        textChunk('user<task-notification>\n'),
        textChunk('Let me explain the fields.\n'),
        textChunk(
          '<task-notification>\n<kind>shell</kind>\n' +
            '<status>completed</status>\n</task-notification>',
          'STOP',
        ),
      ),
    );
    const expected = 'user<task-notification>\nLet me explain the fields.';
    expect(result.generateContentStream).toHaveBeenCalledTimes(1);
    expect(result.events.some((e) => e.type === StreamEventType.RETRY)).toBe(
      false,
    );
    expect(result.streamedText).toBe(expected);
    expect(result.chat.getHistory().at(-1)?.parts).toEqual([
      { text: expected },
    ]);
    expect(result.recordAssistantTurn).toHaveBeenCalledTimes(1);
  });
});
