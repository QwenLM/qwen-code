/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  FinishReason,
  type Content,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ChatCompressionService } from '../services/chatCompressionService.js';
import { CompressionStatus } from './compression-status.js';
import { AuthType, type ContentGenerator } from './contentGenerator.js';
import { LlmChat, StreamEventType, type StreamEvent } from './llm-chat.js';

function userText(text: string): Content {
  return { role: 'user', parts: [{ text }] };
}

function stopResponse(
  parts: Part[],
  finishReason: FinishReason = FinishReason.STOP,
): GenerateContentResponse {
  return {
    candidates: [
      {
        content: { role: 'model', parts },
        finishReason,
      },
    ],
    usageMetadata: {
      promptTokenCount: 120,
      candidatesTokenCount: 24,
      totalTokenCount: 144,
    },
  } as unknown as GenerateContentResponse;
}

async function* streamOf(
  ...responses: GenerateContentResponse[]
): AsyncGenerator<GenerateContentResponse> {
  for (const response of responses) yield response;
}

async function collect(
  stream: AsyncGenerator<StreamEvent>,
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('LlmChat tool-call cap wind-down request', () => {
  let mockContentGenerator: ContentGenerator;
  let mockConfig: Config;
  let chat: LlmChat;

  beforeEach(() => {
    mockContentGenerator = {
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      countTokens: vi.fn().mockResolvedValue({ totalTokens: 100 }),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    mockConfig = {
      getContentGenerator: vi.fn().mockReturnValue(mockContentGenerator),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'qwen3.7-plus',
        authType: AuthType.USE_OPENAI,
        contextWindowSize: 128_000,
      }),
      getEffectiveInputModalities: vi.fn().mockReturnValue({}),
      getModel: vi.fn().mockReturnValue('qwen3.7-plus'),
      getCompactionModel: vi.fn().mockReturnValue(undefined),
      getModelRouteIdentity: vi.fn().mockReturnValue('openai:qwen3.7-plus'),
      getChatCompression: vi.fn().mockReturnValue({}),
      getAutoCompactThreshold: vi.fn().mockReturnValue(undefined),
      getClearContextOnIdle: vi.fn().mockReturnValue(undefined),
      getFileReadCache: vi.fn().mockReturnValue({ clear: vi.fn() }),
      getDebugLogger: vi.fn().mockReturnValue({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getProjectRoot: vi.fn().mockReturnValue('/tmp'),
      getApprovalMode: vi.fn().mockReturnValue(undefined),
      getBackgroundTaskRegistry: vi.fn().mockReturnValue(undefined),
      getMemoryManager: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('session-winddown'),
      getUsageStatisticsEnabled: vi.fn().mockReturnValue(false),
      getAutoMemoryContext: vi.fn().mockReturnValue(''),
      getBaseLlmClient: vi.fn(),
      getModelFallbacks: vi.fn().mockReturnValue([]),
      getDebugMode: vi.fn().mockReturnValue(false),
      getToolRegistry: vi.fn().mockReturnValue(undefined),
      takePendingManualPlanExitNotice: vi.fn().mockReturnValue(undefined),
      getOmniProcessingConfig: vi.fn().mockReturnValue(undefined),
      getExecutionEnvironment: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
    chat = new LlmChat(mockConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const streamMock = () =>
    vi.mocked(mockContentGenerator.generateContentStream);

  it('sends one tool-free request with no retries or compaction and records the summary', async () => {
    const compressSpy = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValue({
        newHistory: null,
        info: {
          originalTokenCount: 100,
          newTokenCount: 100,
          compressionStatus: CompressionStatus.NOOP,
        },
      });
    streamMock().mockResolvedValueOnce(
      streamOf(stopResponse([{ text: 'Handoff summary.' }])),
    );

    const events = await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: [{ text: 'Summarize the work and stop.' }] },
        'prompt-winddown',
        undefined,
        { turnToolCallWindDown: true },
      ),
    );

    expect(streamMock()).toHaveBeenCalledTimes(1);
    const [request] = streamMock().mock.calls[0]!;
    expect(request.model).toBe('qwen3.7-plus');
    expect(request.config?.tools).toEqual([]);
    expect(request.config?.toolConfig).toBeUndefined();
    expect(compressSpy).not.toHaveBeenCalled();

    const chunks = events.filter(
      (event): event is Extract<StreamEvent, { type: StreamEventType.CHUNK }> =>
        event.type === StreamEventType.CHUNK,
    );
    expect(chunks.map((event) => event.value.text ?? '').join('')).toBe(
      'Handoff summary.',
    );
    expect(chunks.at(-1)?.value.candidates?.[0]?.finishReason).toBe(
      FinishReason.STOP,
    );

    const history = chat.getHistoryShallow();
    expect(history.at(-2)).toMatchObject({
      role: 'user',
      parts: [{ text: 'Summarize the work and stop.' }],
    });
    expect(history.at(-1)).toMatchObject({
      role: 'model',
      parts: [{ text: 'Handoff summary.' }],
    });
  });

  it.each([
    ['empty text', stopResponse([{ text: '   ' }])],
    [
      'thought-only response',
      stopResponse([{ text: 'thinking only', thought: true }]),
    ],
    ['tool attempt', stopResponse([{ functionCall: { name: 'read_file' } }])],
    [
      'XML tool attempt',
      stopResponse([{ text: '<tool_call>{"name":"read_file"}</tool_call>' }]),
    ],
    [
      'XML tool attempt after prose',
      stopResponse([
        {
          text: 'Completed the verification pass and summarized findings. <invoke name="read_file"><parameter name="file_path">src/a.ts</parameter></invoke>',
        },
      ]),
    ],
    [
      'wrapped XML tool attempt after prose',
      stopResponse([
        {
          text: 'Completed the verification pass and summarized findings. <tool_call>{"name":"read_file"}</tool_call>',
        },
      ]),
    ],
  ])(
    'rejects %s and rolls back the wind-down user turn',
    async (_name, response) => {
      const before = [
        userText('previous work'),
        { role: 'model', parts: [{ text: 'ok' }] },
      ];
      chat.setHistory(structuredClone(before));
      streamMock().mockResolvedValueOnce(streamOf(response));

      await expect(
        collect(
          await chat.sendMessageStream(
            'qwen3.7-plus',
            { message: [{ text: 'Summarize the work and stop.' }] },
            'prompt-rejected',
            undefined,
            { turnToolCallWindDown: true },
          ),
        ),
      ).rejects.toThrow();
      expect(streamMock()).toHaveBeenCalledTimes(1);
      expect(chat.getHistoryShallow()).toEqual(before);
    },
  );

  it('does not retry or switch models when the wind-down request fails', async () => {
    vi.mocked(mockConfig.getModelFallbacks).mockReturnValue(['fallback-model']);
    const before = [userText('previous work')];
    chat.setHistory(structuredClone(before));
    streamMock().mockRejectedValue(
      Object.assign(new Error('provider unavailable'), { status: 503 }),
    );

    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: [{ text: 'Summarize the work and stop.' }] },
          'prompt-failed',
          undefined,
          { turnToolCallWindDown: true },
        ),
      ),
    ).rejects.toThrow('provider unavailable');
    expect(streamMock()).toHaveBeenCalledTimes(1);
    expect(streamMock().mock.calls[0][0].model).toBe('qwen3.7-plus');
    expect(chat.getHistoryShallow()).toEqual(before);
  });

  it('skips the request when the context window has no remaining budget', async () => {
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      model: 'qwen3.7-plus',
      authType: AuthType.USE_OPENAI,
      contextWindowSize: 100,
    } as ReturnType<Config['getContentGeneratorConfig']>);
    const tightChat = new LlmChat(mockConfig);

    await expect(
      (async () => {
        const stream = await tightChat.sendMessageStream(
          'qwen3.7-plus',
          { message: [{ text: 'x'.repeat(4000) }] },
          'prompt-no-budget',
          undefined,
          { turnToolCallWindDown: true },
        );
        return collect(stream);
      })(),
    ).rejects.toThrow(/context window budget/);
    expect(streamMock()).not.toHaveBeenCalled();
  });
});
