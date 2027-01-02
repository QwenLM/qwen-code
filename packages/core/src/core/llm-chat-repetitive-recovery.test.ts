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
import { AuthType, type ContentGenerator } from './contentGenerator.js';
import { LlmChat, StreamEventType, type StreamEvent } from './llm-chat.js';
import { CompressionStatus } from './turn.js';
import { attachToolOutputProvenance } from '../tools/tool-output-size.js';
import { ChatCompressionService } from '../services/chatCompressionService.js';
import {
  buildRepetitiveCompactionOptions,
  buildRepetitiveHistoryCommit,
  createRepetitiveRecoveryError,
  REPETITIVE_TOOL_CALLS_CONTINUATION_PROMPT,
  REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER,
  REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS,
  shouldExcludeTrailingUserForCompaction,
} from './llm-chat-repetitive-recovery.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '../utils/api-history-metadata.js';

const REPETITIVE_ERROR_TEXT =
  '400 Repetitive tool calls detected in the conversation history. The same tool call with identical name and arguments has been repeated across multiple consecutive rounds.';

function repetitiveError(): Error {
  return Object.assign(new Error(REPETITIVE_ERROR_TEXT), { status: 400 });
}

function userText(text: string): Content {
  return { role: 'user', parts: [{ text }] };
}

function stopResponse(parts: Part[]): GenerateContentResponse {
  return {
    candidates: [
      {
        content: { role: 'model', parts },
        finishReason: FinishReason.STOP,
      },
    ],
    usageMetadata: {
      promptTokenCount: 180,
      candidatesTokenCount: 30,
      totalTokenCount: 210,
    },
  } as unknown as GenerateContentResponse;
}

async function* streamOf(
  ...responses: GenerateContentResponse[]
): AsyncGenerator<GenerateContentResponse> {
  for (const r of responses) {
    yield r;
  }
}

async function collect(
  stream: AsyncGenerator<StreamEvent>,
): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const event of stream) {
    out.push(event);
  }
  return out;
}

function hasRepeatedToolSequence(contents: Content[]): boolean {
  let count = 0;
  for (const entry of contents) {
    for (const part of entry.parts ?? []) {
      if (part.functionCall?.name === 'get_status') {
        count++;
        if (count >= 2) return true;
      }
    }
  }
  return false;
}

function buildPollingHistory(): Content[] {
  return [
    userText('Monitor job demo until it finishes'),
    {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-1',
            name: 'get_status',
            args: { job: 'demo' },
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call-1',
            name: 'get_status',
            response: { output: 'queued' },
          },
        },
      ],
    },
    {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-2',
            name: 'get_status',
            args: { job: 'demo' },
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call-2',
            name: 'get_status',
            response: { output: 'running' },
          },
        },
      ],
    },
    {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-3',
            name: 'get_status',
            args: { job: 'demo' },
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call-3',
            name: 'get_status',
            response: { output: 'done' },
          },
        },
      ],
    },
    { role: 'model', parts: [{ text: 'Finished polling job demo.' }] },
  ];
}

describe('LlmChat repetitive tool-call automatic compaction (#20673)', () => {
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
      getSessionId: vi.fn().mockReturnValue('session-20673'),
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

  it('offers the transcript only when the search tool is registered', async () => {
    const path = '/chat/current.jsonl';
    const recorder = { getExistingTranscriptPath: async () => path };
    chat = new LlmChat(
      mockConfig,
      {},
      [],
      recorder as unknown as ConstructorParameters<typeof LlmChat>[3],
    );
    const names = ['read_file'];
    vi.mocked(mockConfig.getToolRegistry).mockReturnValue({
      getAllToolNames: () => names,
    } as ReturnType<Config['getToolRegistry']>);
    const compress = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValue({
        newHistory: null,
        info: {
          originalTokenCount: 100,
          newTokenCount: 100,
          compressionStatus: CompressionStatus.NOOP,
        },
      });
    await chat.tryCompress('test', true);
    const resolve = compress.mock.calls[0][1].getExistingTranscriptPath!;
    await expect(resolve()).resolves.toBeUndefined();
    names.push('grep_search');
    await expect(resolve()).resolves.toBe(path);
  });

  it.each([
    { answer: 'The summary lacks that detail.', outcome: 'text' },
    { answer: '(request timeout)', outcome: 'upstream error' },
    { answer: '', outcome: 'empty' },
    { answer: '<tool_call>{"name":"read_file"}</tool_call>', outcome: 'tool' },
  ])(
    'counts denied batches once and handles a final answer with $outcome',
    async ({ answer, outcome }) => {
      const path = '/chat/current.jsonl';
      const recorder = {
        getExistingTranscriptPath: vi.fn(async () => path),
        recordAssistantTurn: vi.fn(),
      };
      const tools = [{ functionDeclarations: [{ name: 'read_file' }] }];
      const calls = (n: number) => [
        {
          id: 'read' + n,
          name: 'read_file',
          args: { file_path: '/chat/./current.jsonl', offset: n },
        },
        {
          id: 'grep' + n,
          name: 'grep_search',
          args: { path: '/chat/', glob: 'current.jsonl', pattern: String(n) },
        },
      ];
      const batch = (n: number) => [
        { text: 'Checking the transcript.' },
        ...calls(n).map((functionCall) => ({ functionCall })),
      ];
      chat = new LlmChat(
        mockConfig,
        { tools },
        [
          userText('Resume the prior task using the summary.'),
          {
            role: 'model',
            parts: [{ text: 'Got it. Thanks for the additional context!' }],
          },
          userText('Recover the missing detail.'),
          { role: 'model', parts: batch(0) },
        ],
        recorder as unknown as ConstructorParameters<typeof LlmChat>[3],
      );
      streamMock()
        .mockResolvedValueOnce(streamOf(stopResponse(batch(1))))
        .mockResolvedValueOnce(streamOf(stopResponse(batch(2))))
        .mockResolvedValueOnce(streamOf(stopResponse([{ text: answer }])))
        .mockResolvedValueOnce(streamOf(stopResponse([{ text: 'New turn.' }])));
      for (let n = 0; n < 3; n++) {
        const message = calls(n)
          .reverse()
          .flatMap(({ id, name }) =>
            attachToolOutputProvenance(
              [
                {
                  functionResponse: { id, name, response: { error: 'denied' } },
                },
              ],
              {
                callId: id,
                toolName: name,
                promptId: 'lookup',
                toolType: 'native',
                approvalRequired: true,
              },
            ),
          );
        if (n === 1) {
          message.push({
            text: '<system-reminder>unfinished todo</system-reminder>',
          });
        }
        const response = collect(
          await chat.sendMessageStream(
            'qwen3.7-plus',
            { message },
            'lookup',
            undefined,
            n === 1 ? { toolResultsOnly: true } : undefined,
          ),
        );
        if (n === 2 && outcome !== 'text') {
          if (outcome === 'upstream error') {
            await expect(response).rejects.toMatchObject({
              type: 'UPSTREAM_DEGRADED_RESPONSE',
            });
          } else {
            await expect(response).rejects.toThrow(
              'Stopped repeated tool calls',
            );
          }
          expect(streamMock()).toHaveBeenCalledTimes(3);
          return;
        }
        const events = await response;
        if (n === 2) {
          const text = events.flatMap((event) =>
            event.type === StreamEventType.CHUNK && event.value.text
              ? [event.value.text]
              : [],
          );
          expect(text).toEqual(['The summary lacks that detail.']);
        }
      }
      expect(recorder.getExistingTranscriptPath).toHaveBeenCalledTimes(3);
      const requests = streamMock().mock.calls.map(([req]) => req);
      expect(
        JSON.stringify((requests[0].contents as Content[]).at(-1)),
      ).toContain('Continue from the summary');
      expect(JSON.stringify(requests[1].contents)).toContain('unfinished todo');
      expect(requests[1].config?.tools).toEqual(tools);
      expect(requests[2].config?.tools).toEqual([]);
      expect(chat.getHistoryShallow().at(-1)?.parts?.[0]?.text).toBe(
        'The summary lacks that detail.',
      );
      await collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'New question' },
          'next',
        ),
      );
      expect(streamMock().mock.calls[3][0].config?.tools).toEqual(tools);
    },
  );

  it('warns, folds one stalled sequence and stops continued sliding reads on successful replies', async () => {
    const checkpoint = vi.fn().mockResolvedValue(undefined);
    chat.setCompressionObserver(checkpoint);
    const summarize = vi.fn().mockResolvedValue({
      text: '<state_snapshot>Both files contain the answer at line 18.</state_snapshot>',
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText: summarize,
    } as unknown as ReturnType<Config['getBaseLlmClient']>);
    const requests: Content[][] = [];
    let offset = 0;
    let path = '';
    streamMock().mockImplementation(async (req) => {
      requests.push(req.contents as Content[]);
      const index = requests.length - 1;
      path = index % 2 ? '/b' : '/a';
      offset = index < 2 ? 0 : 10 + Math.floor((index - 2) / 2);
      return streamOf(
        stopResponse([
          {
            functionCall: {
              name: 'read_file',
              id: String(index),
              args: { file_path: path, offset, limit: offset ? 2 : 100 },
            },
          },
        ]),
      );
    });
    const run = async () => {
      await collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Compare both files' },
          'compare',
        ),
      );
      for (let i = 0; i < 18; i++) {
        const length = offset ? 2 : 100;
        const lines = Array.from({ length }, (_, j) => path + (offset + j + 1));
        const output = `Showing lines ${offset + 1}-${offset + length} of 200 total lines.\n\n---\n\n${lines.join('\n')}`;
        await collect(
          await chat.sendMessageStream(
            'qwen3.7-plus',
            {
              message: [
                {
                  functionResponse: {
                    id: String(i),
                    name: 'read_file',
                    response: { output },
                  },
                },
                { text: '<system-reminder>unfinished todo</system-reminder>' },
              ],
            },
            'compare',
            undefined,
            { toolResultsOnly: true },
          ),
        );
      }
    };
    await expect(run()).rejects.toThrow('Stopped repeated tool calls');
    expect(requests).toHaveLength(13);
    expect(streamMock().mock.calls.at(-1)?.[0].config?.tools).toEqual([]);
    expect(JSON.stringify(requests.at(-1)?.at(-1))).toContain(
      'Tool use has ended',
    );
    expect(JSON.stringify(requests[8].at(-1))).toContain('unchanged lines');
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(checkpoint).toHaveBeenCalledTimes(1);
    const saved = checkpoint.mock.calls[0][0];
    expect(saved.info.triggerReason).toBe('stalled_tool_calls');
    expect(JSON.stringify(saved.compressedHistory)).not.toMatch(
      /functionCall|functionResponse/,
    );
    expect(JSON.stringify(saved.compressedHistory)).toContain(
      'interrupted a stalled tool sequence',
    );
    const summary = summarize.mock.calls[0][0];
    expect(summary.systemInstruction).toContain('unchanged lines');
    expect(JSON.stringify(summary.contents)).toContain('Compare both files');
    expect(JSON.stringify(summary.contents)).toContain('/b15');
    const resumed = JSON.stringify(requests[10]);
    expect(resumed).toContain('Both files contain the answer');
    expect(resumed).toContain('interrupted a stalled tool sequence');
    expect(resumed).not.toMatch(
      /functionCall|functionResponse|provider rejected/,
    );
    expect(
      chat.getHistoryShallow().at(-1)?.parts?.[0]?.functionResponse?.id,
    ).toBe('11');
  });

  it('synthetic regression: recovers after repeated get_status polling, reports done, and never replays a completed tool call', async () => {
    let toolExecutions = 0;
    const statusResults = ['queued', 'running', 'done'];
    const summaryRequests: Content[][] = [];

    const generateText = vi
      .fn()
      .mockImplementation(
        async (args: { contents: Content[]; systemInstruction?: string }) => {
          summaryRequests.push(args.contents);
          expect(args.systemInstruction).toContain(
            REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS,
          );
          if (hasRepeatedToolSequence(args.contents)) {
            throw repetitiveError();
          }
          const joined = args.contents
            .flatMap((c) => c.parts ?? [])
            .map((p) => p.text ?? '')
            .join('\n');
          expect(joined).toContain('queued');
          expect(joined).toContain('running');
          expect(joined).toContain('#3 (latest): done');
          return {
            text:
              '<state_snapshot>' +
              '<overall_goal>Check status of job demo</overall_goal>' +
              '<current_state>get_status({"job":"demo"}) progressed queued -> running -> done. Latest result: done.</current_state>' +
              '</state_snapshot>',
            usage: {
              promptTokenCount: 180,
              candidatesTokenCount: 60,
              totalTokenCount: 240,
            },
          };
        },
      );
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as ReturnType<Config['getBaseLlmClient']>);

    for (let i = 0; i < statusResults.length; i++) {
      streamMock().mockImplementationOnce(async () =>
        streamOf(
          stopResponse([
            {
              functionCall: {
                id: `poll-${i + 1}`,
                name: 'get_status',
                args: { job: 'demo' },
              },
            },
          ]),
        ),
      );
    }
    streamMock().mockImplementationOnce(async () =>
      streamOf(stopResponse([{ text: 'Polling finished.' }])),
    );
    streamMock().mockImplementation(async (req) => {
      const reqContents = req.contents as Content[];
      if (hasRepeatedToolSequence(reqContents)) {
        throw repetitiveError();
      }
      const wireText = reqContents
        .flatMap((c) => c.parts ?? [])
        .map((p) => p.text ?? '')
        .join('\n');
      expect(wireText).toContain('Latest result: done');
      expect(wireText).toContain('What is the latest status?');
      expect(wireText).toContain(REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER);
      return streamOf(
        stopResponse([{ text: 'The latest status of job demo is done.' }]),
      );
    });

    await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: 'Monitor job demo until done' },
        'poll-start',
      ),
    );
    for (let i = 0; i < statusResults.length; i++) {
      toolExecutions++;
      await collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          {
            message: [
              {
                functionResponse: {
                  id: `poll-${i + 1}`,
                  name: 'get_status',
                  response: { output: statusResults[i]! },
                },
              },
            ],
          },
          `poll-res-${i + 1}`,
        ),
      );
    }
    expect(toolExecutions).toBe(3);

    const events = await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: 'What is the latest status?' },
        'poll-followup',
      ),
    );

    expect(toolExecutions).toBe(3);
    expect(summaryRequests).toHaveLength(1);
    const compressedEvents = events.filter(
      (e): e is Extract<StreamEvent, { type: StreamEventType.COMPRESSED }> =>
        e.type === StreamEventType.COMPRESSED,
    );
    expect(compressedEvents).toHaveLength(1);
    expect(compressedEvents[0]!.info.triggerReason).toBe(
      'repetitive_tool_calls',
    );
    expect(events.filter((e) => e.type === StreamEventType.RETRY)).toHaveLength(
      1,
    );
    const replyText = events
      .filter(
        (e): e is Extract<StreamEvent, { type: StreamEventType.CHUNK }> =>
          e.type === StreamEventType.CHUNK,
      )
      .flatMap((e) => e.value.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? '')
      .join('');
    expect(replyText).toContain('done');
    const replayedToolCalls = events
      .filter(
        (e): e is Extract<StreamEvent, { type: StreamEventType.CHUNK }> =>
          e.type === StreamEventType.CHUNK,
      )
      .flatMap((e) => e.value.candidates?.[0]?.content?.parts ?? [])
      .filter((p) => Boolean(p.functionCall));
    expect(replayedToolCalls).toHaveLength(0);
  });

  it('does not trigger compaction when quoting the message or receiving unrelated API errors', async () => {
    const noopResult = {
      newHistory: null,
      info: {
        originalTokenCount: 100,
        newTokenCount: 100,
        compressionStatus: CompressionStatus.NOOP,
      },
    };
    const compressSpy = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValue(noopResult);

    streamMock().mockImplementationOnce(async () =>
      streamOf(stopResponse([{ text: 'Acknowledged.' }])),
    );
    const okEvents = await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        {
          message:
            'Explain: "Repetitive tool calls detected in the conversation history"',
        },
        'quoted-prompt',
      ),
    );
    expect(
      okEvents.filter((e) => e.type === StreamEventType.COMPRESSED),
    ).toHaveLength(0);
    expect(compressSpy).toHaveBeenCalledTimes(1);

    streamMock().mockRejectedValueOnce(
      Object.assign(new Error('400 Invalid tool schema'), { status: 400 }),
    );
    const errStream = await chat.sendMessageStream(
      'qwen3.7-plus',
      { message: 'next turn' },
      'unrelated-400',
    );
    await expect(collect(errStream)).rejects.toThrow(/Invalid tool schema/);
    expect(compressSpy).toHaveBeenCalledTimes(2);
  });

  function mockRecoverySummary(summary: string) {
    const postCompact = vi.fn();
    const invalidate = vi.fn();
    vi.mocked(mockConfig.getHookSystem).mockReturnValue({
      firePreCompactEvent: vi.fn(),
      firePostCompactEvent: postCompact,
    } as unknown as ReturnType<Config['getHookSystem']>);
    vi.mocked(mockConfig.getMemoryManager).mockReturnValue({
      invalidatePendingExtract: invalidate,
    } as unknown as ReturnType<Config['getMemoryManager']>);
    const generateText = vi.fn().mockResolvedValue({
      text: `<state_snapshot>${summary}</state_snapshot>`,
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as ReturnType<Config['getBaseLlmClient']>);
    return { postCompact, invalidate, generateText };
  }

  it.each([
    {
      source: 'the provider-reported prompt remainder',
      contextWindowSize: 128_000,
      summary: 'Job finished.',
      error: `${REPETITIVE_ERROR_TEXT} maximum context length is 256000 tokens, requested 127900 tokens`,
    },
    {
      source: 'the original request overhead',
      contextWindowSize: 32_768,
      summary: 's'.repeat(32_000),
      lastPromptTokens: 26_000,
      error: REPETITIVE_ERROR_TEXT,
    },
  ])(
    'rejects the recovery turn before retry or completion effects when it overflows with $source',
    async ({ contextWindowSize, summary, lastPromptTokens, error }) => {
      const { postCompact, invalidate, generateText } =
        mockRecoverySummary(summary);
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
        ...mockConfig.getContentGeneratorConfig(),
        contextWindowSize,
      });
      chat.setHistory([
        userText('Monitor job demo'),
        { role: 'model', parts: [{ text: 'Finished polling job demo.' }] },
      ]);
      if (lastPromptTokens) chat.setLastPromptTokenCount(lastPromptTokens);
      streamMock().mockRejectedValueOnce(
        Object.assign(new Error(error), { status: 400 }),
      );

      const stream = await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: 'go' },
        'retry-budget',
      );
      await expect(collect(stream)).rejects.toThrow(
        /Automatic session compaction did not recover the session/,
      );
      expect(generateText).toHaveBeenCalledTimes(1);
      expect(streamMock()).toHaveBeenCalledTimes(1);
      expect(postCompact).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
    },
  );

  it('only fires completion effects after the entire recovery turn fits', async () => {
    const { postCompact, invalidate } = mockRecoverySummary('Job finished.');
    chat.setHistory(buildPollingHistory());
    const before = chat.getHistory();
    const compress = (text: string) =>
      chat.tryCompress('admission', true, undefined, {
        trigger: 'auto',
        repetitiveToolCalls: true,
        trailingNonToolPartsAfterRepetitiveCompaction: [{ text }],
      });
    const rejected = await compress('x'.repeat(127_950 * 4));
    expect(rejected.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    );
    expect(chat.getHistory()).toEqual(before);
    expect(postCompact).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();

    const accepted = await compress('Report the outcome.');
    expect(accepted.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(postCompact).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(chat.getHistory().at(-1)?.parts).toContainEqual({
      text: REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER,
    });
  });

  it('respects cancellation during reactive compaction without mutating history', async () => {
    chat.setHistory(buildPollingHistory());
    const beforeLength = chat.getHistory().length;
    const controller = new AbortController();
    vi.spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValueOnce({
        newHistory: null,
        info: {
          originalTokenCount: 100,
          newTokenCount: 100,
          compressionStatus: CompressionStatus.NOOP,
        },
      })
      .mockImplementationOnce(async () => {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      });
    streamMock().mockRejectedValueOnce(repetitiveError());

    const stream = await chat.sendMessageStream(
      'qwen3.7-plus',
      {
        message: 'What is the latest status?',
        config: { abortSignal: controller.signal },
      },
      'cancel-during-compact',
    );
    await expect(collect(stream)).rejects.toThrow(/Aborted/);
    expect(chat.getHistory().length).toBe(beforeLength + 1);
  });

  it('does not commit a summary that resolves after the request was cancelled', async () => {
    chat.setHistory(buildPollingHistory());
    const beforeLength = chat.getHistory().length;
    const controller = new AbortController();
    vi.spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValueOnce({
        newHistory: null,
        info: {
          originalTokenCount: 100,
          newTokenCount: 100,
          compressionStatus: CompressionStatus.NOOP,
        },
      })
      // The cancellation lands while the side-query is in flight but the
      // summary still resolves. Committing it would replace the rejected
      // turns after the caller already gave up on them.
      .mockImplementationOnce(async () => {
        controller.abort(new DOMException('Aborted', 'AbortError'));
        return {
          newHistory: [
            userText('<state_snapshot>Job demo is done</state_snapshot>'),
            {
              role: 'model',
              parts: [{ text: 'Got it. Thanks for the additional context!' }],
            },
          ],
          info: {
            originalTokenCount: 500,
            newTokenCount: 120,
            compressionStatus: CompressionStatus.COMPRESSED,
            triggerReason: 'repetitive_tool_calls',
          },
        };
      });
    streamMock().mockRejectedValueOnce(repetitiveError());

    const stream = await chat.sendMessageStream(
      'qwen3.7-plus',
      {
        message: 'What is the latest status?',
        config: { abortSignal: controller.signal },
      },
      'cancel-after-compact-resolves',
    );
    const events: StreamEvent[] = [];
    const drain = (async () => {
      for await (const event of stream) events.push(event);
    })();
    await expect(drain).rejects.toThrow(/Aborted/);

    expect(
      events.filter((e) => e.type === StreamEventType.COMPRESSED),
    ).toHaveLength(0);
    expect(chat.getHistory().length).toBe(beforeLength + 1);
    expect(hasRepeatedToolSequence(chat.getHistory())).toBe(true);
  });

  it('prevents recursive recovery on retries or background notifications after failure until manual reset', async () => {
    chat.setHistory(buildPollingHistory());
    const noopResult = {
      newHistory: null,
      info: {
        originalTokenCount: 500,
        newTokenCount: 500,
        compressionStatus: CompressionStatus.NOOP,
      },
    };
    const compressSpy = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValueOnce(noopResult)
      .mockResolvedValueOnce({
        newHistory: null,
        info: {
          originalTokenCount: 500,
          newTokenCount: 500,
          compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
        },
      })
      .mockResolvedValue(noopResult);

    streamMock().mockRejectedValue(repetitiveError());

    const firstStream = await chat.sendMessageStream(
      'qwen3.7-plus',
      { message: 'What is the latest status?' },
      'fail-first',
    );
    await expect(collect(firstStream)).rejects.toThrow(
      /Automatic session compaction did not recover the session/,
    );
    expect(compressSpy).toHaveBeenCalledTimes(2);
    expect(
      chat
        .getHistory()
        .some((c) =>
          c.parts?.some((p) => p.functionCall?.name === 'get_status'),
        ),
    ).toBe(true);

    const notifStream = await chat.sendMessageStream(
      'qwen3.7-plus',
      {
        message:
          '<task-notification><status>completed</status></task-notification>',
      },
      'bg-notification-after-fail',
    );
    await expect(collect(notifStream)).rejects.toThrow(
      /stopping to prevent recursive recovery/,
    );
    expect(compressSpy).toHaveBeenCalledTimes(3);

    chat.clearHistory();
    chat.setHistory(buildPollingHistory());
    compressSpy.mockReset();
    compressSpy.mockResolvedValueOnce(noopResult).mockResolvedValueOnce({
      newHistory: [
        userText('<state_snapshot>Job demo is done</state_snapshot>'),
        {
          role: 'model',
          parts: [{ text: 'Got it. Thanks for the additional context!' }],
        },
      ],
      info: {
        originalTokenCount: 500,
        newTokenCount: 120,
        compressionStatus: CompressionStatus.COMPRESSED,
        triggerReason: 'repetitive_tool_calls',
      },
    });
    streamMock()
      .mockRejectedValueOnce(repetitiveError())
      .mockImplementationOnce(async () =>
        streamOf(stopResponse([{ text: 'done after reset' }])),
      );

    const recovered = await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: 'Status?' },
        'after-reset',
      ),
    );
    expect(
      recovered.filter((e) => e.type === StreamEventType.COMPRESSED),
    ).toHaveLength(1);
  });

  it('keeps recovery blocked across a history replacement that did not compact', async () => {
    chat.setHistory(buildPollingHistory());
    const noopResult = {
      newHistory: null,
      info: {
        originalTokenCount: 500,
        newTokenCount: 500,
        compressionStatus: CompressionStatus.NOOP,
      },
    };
    vi.spyOn(ChatCompressionService.prototype, 'compress').mockResolvedValue(
      noopResult,
    );
    streamMock().mockRejectedValue(repetitiveError());

    const firstStream = await chat.sendMessageStream(
      'qwen3.7-plus',
      { message: 'What is the latest status?' },
      'blocked-first',
    );
    await expect(collect(firstStream)).rejects.toThrow(
      /Automatic session compaction did not recover the session/,
    );

    // Microcompaction and hosted turn hydration replace history through
    // setHistory without removing the rejected call sequence, so neither may
    // re-arm automatic recovery.
    chat.setHistory(buildPollingHistory());

    const nextStream = await chat.sendMessageStream(
      'qwen3.7-plus',
      { message: 'What is the latest status?' },
      'blocked-after-set-history',
    );
    await expect(collect(nextStream)).rejects.toThrow(
      /stopping to prevent recursive recovery/,
    );
  });

  it('recovers when a functionResponse turn itself is rejected without replaying the tool call', async () => {
    chat.setHistory(buildPollingHistory().slice(0, -2));
    const generateText = vi
      .fn()
      .mockImplementation(
        async (args: { contents: Content[]; systemInstruction?: string }) => {
          expect(args.systemInstruction).toContain(
            REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS,
          );
          if (hasRepeatedToolSequence(args.contents)) {
            throw repetitiveError();
          }
          return {
            text: '<state_snapshot><current_state>call-3 returned done</current_state></state_snapshot>',
            usage: {
              promptTokenCount: 150,
              candidatesTokenCount: 50,
              totalTokenCount: 200,
            },
          };
        },
      );
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as ReturnType<Config['getBaseLlmClient']>);

    streamMock()
      .mockRejectedValueOnce(repetitiveError())
      .mockImplementationOnce(async (req) => {
        const reqContents = req.contents as Content[];
        expect(hasRepeatedToolSequence(reqContents)).toBe(false);
        expect(reqContents.at(-1)?.role).toBe('user');
        const trailingText = (reqContents.at(-1)?.parts ?? [])
          .map((p) => p.text ?? '')
          .join('\n');
        expect(trailingText).toContain(
          REPETITIVE_TOOL_CALLS_CONTINUATION_PROMPT,
        );
        expect(trailingText).toContain(REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER);
        expect(
          reqContents.some((c) =>
            c.parts?.some((p) => Boolean(p.functionResponse)),
          ),
        ).toBe(false);
        return streamOf(stopResponse([{ text: 'Job demo is done.' }]));
      });

    const events = await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        {
          message: [
            {
              functionResponse: {
                id: 'call-3',
                name: 'get_status',
                response: { output: 'done' },
              },
            },
          ],
        },
        'fr-turn-rejected',
      ),
    );
    expect(
      events.filter((e) => e.type === StreamEventType.COMPRESSED),
    ).toHaveLength(1);
    expect(events.filter((e) => e.type === StreamEventType.RETRY)).toHaveLength(
      1,
    );
  });

  it('defers repetitive compaction to the next send after a mid-stream narration rejection without consecutive user turns (#23738)', async () => {
    chat.setHistory(buildPollingHistory());
    const generateText = vi
      .fn()
      .mockImplementation(
        async (args: { contents: Content[]; systemInstruction?: string }) => {
          expect(args.systemInstruction).toContain(
            REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS,
          );
          if (hasRepeatedToolSequence(args.contents)) {
            throw repetitiveError();
          }
          return {
            text: '<state_snapshot><current_state>Job demo is done</current_state></state_snapshot>',
            usage: {
              promptTokenCount: 150,
              candidatesTokenCount: 40,
              totalTokenCount: 190,
            },
          };
        },
      );
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as ReturnType<Config['getBaseLlmClient']>);

    // Attempt 1: provider streams narration text then rejects mid-stream.
    streamMock()
      .mockImplementationOnce(async () =>
        (async function* () {
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Let me check that status again.' }],
                },
              },
            ],
          } as unknown as GenerateContentResponse;
          throw repetitiveError();
        })(),
      )
      // Attempt 2: after deferred pre-send compaction, model sees folded summary + reminder.
      .mockImplementationOnce(async (req) => {
        const reqContents = req.contents as Content[];
        expect(hasRepeatedToolSequence(reqContents)).toBe(false);
        // No consecutive user turns.
        for (let i = 1; i < reqContents.length; i++) {
          expect(
            reqContents[i - 1]?.role === 'user' &&
              reqContents[i]?.role === 'user',
          ).toBe(false);
        }
        const tail = reqContents.at(-1);
        expect(tail?.role).toBe('user');
        const tailText = (tail?.parts ?? [])
          .map((p) => p.text ?? '')
          .join('\n');
        expect(tailText).toContain('Please summarize the status.');
        expect(tailText).toContain(REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER);
        return streamOf(
          stopResponse([{ text: 'Recovered after deferred compaction.' }]),
        );
      });

    const firstStream = await chat.sendMessageStream(
      'qwen3.7-plus',
      { message: 'What is the latest status?' },
      'midstream-narration-1',
    );
    await expect(collect(firstStream)).rejects.toThrow(
      /will run before the next send/,
    );
    expect(generateText).not.toHaveBeenCalled();

    const retryEvents = await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: 'Please summarize the status.' },
        'midstream-narration-2',
      ),
    );
    const compressed = retryEvents.filter(
      (e) => e.type === StreamEventType.COMPRESSED,
    );
    expect(compressed).toHaveLength(1);
    expect(compressed[0]?.info.triggerReason).toBe('repetitive_tool_calls');
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it('does not arm deferred compaction when a functionCall chunk was already streamed before rejection', async () => {
    chat.setHistory(buildPollingHistory());
    const noopResult = {
      newHistory: null,
      info: {
        originalTokenCount: 100,
        newTokenCount: 100,
        compressionStatus: CompressionStatus.NOOP,
      },
    };
    const compressSpy = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValue(noopResult);

    streamMock()
      .mockImplementationOnce(async () =>
        (async function* () {
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        id: 'call-streamed',
                        name: 'get_status',
                        args: { job: 'demo' },
                      },
                    },
                  ],
                },
              },
            ],
          } as unknown as GenerateContentResponse;
          throw repetitiveError();
        })(),
      )
      .mockImplementationOnce(async () =>
        streamOf(stopResponse([{ text: 'ok' }])),
      );

    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Check status' },
          'midstream-fc-1',
        ),
      ),
    ).rejects.toThrow(
      /Automatic session compaction was skipped because partial output or tool calls were already delivered/,
    );

    // Next send should NOT force deferred compaction (force=false on tryCompress).
    await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: 'Next turn' },
        'midstream-fc-2',
      ),
    );
    for (const call of compressSpy.mock.calls) {
      expect(call[1]?.force).toBe(false);
    }
  });

  it('preserves deferred compaction across exactRoute and setHistory, and clears it on manual /compress or clearHistory', async () => {
    chat.setHistory(buildPollingHistory());
    const noopResult = {
      newHistory: null,
      info: {
        originalTokenCount: 100,
        newTokenCount: 100,
        compressionStatus: CompressionStatus.NOOP,
      },
    };
    const compressedResult = {
      newHistory: [
        userText('<state_snapshot>done</state_snapshot>'),
        {
          role: 'model',
          parts: [{ text: 'Got it. Thanks for the additional context!' }],
        },
      ],
      info: {
        originalTokenCount: 500,
        newTokenCount: 120,
        compressionStatus: CompressionStatus.COMPRESSED,
        triggerReason: 'repetitive_tool_calls' as const,
      },
    };
    const compressSpy = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValueOnce(noopResult);

    // Arm via mid-stream narration rejection.
    streamMock().mockImplementationOnce(async () =>
      (async function* () {
        yield {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Checking again...' }],
              },
            },
          ],
        } as unknown as GenerateContentResponse;
        throw repetitiveError();
      })(),
    );
    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Status?' },
          'defer-lifecycle-1',
        ),
      ),
    ).rejects.toThrow(/will run before the next send/);

    // Plain setHistory does not clear the pending flag.
    chat.setHistory(buildPollingHistory());

    // Exact-route send skips pre-send compaction and must preserve the pending flag.
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      resolveForModel: vi.fn().mockResolvedValue({
        model: 'qwen3.7-plus',
        contentGenerator: mockContentGenerator,
        contentGeneratorConfig: mockConfig.getContentGeneratorConfig(),
      }),
    } as unknown as ReturnType<Config['getBaseLlmClient']>);
    streamMock().mockImplementationOnce(async () =>
      streamOf(stopResponse([{ text: 'exact route ok' }])),
    );
    await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus\0',
        { message: 'side query' },
        'defer-exact-route',
      ),
    );
    expect(compressSpy).toHaveBeenCalledTimes(1);

    // Next normal send consumes the pending flag and forces compaction.
    compressSpy.mockResolvedValueOnce(compressedResult);
    streamMock().mockImplementationOnce(async () =>
      streamOf(stopResponse([{ text: 'recovered' }])),
    );
    const events = await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: 'Continue' },
        'defer-after-exact',
      ),
    );
    expect(
      events.filter((e) => e.type === StreamEventType.COMPRESSED),
    ).toHaveLength(1);
    expect(compressSpy).toHaveBeenCalledTimes(2);
    expect(compressSpy.mock.calls[1]?.[1]?.force).toBe(true);

    // Re-arm and confirm manual tryCompress (COMPRESSED) clears the pending flag.
    chat.setHistory(buildPollingHistory());
    compressSpy.mockResolvedValueOnce(noopResult);
    streamMock().mockImplementationOnce(async () =>
      (async function* () {
        yield {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Checking...' }] } },
          ],
        } as unknown as GenerateContentResponse;
        throw repetitiveError();
      })(),
    );
    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Status?' },
          'defer-manual-1',
        ),
      ),
    ).rejects.toThrow(/will run before the next send/);

    compressSpy.mockResolvedValueOnce(compressedResult);
    await chat.tryCompress('manual-compress', true);
    compressSpy.mockResolvedValueOnce(noopResult);
    streamMock().mockImplementationOnce(async () =>
      streamOf(stopResponse([{ text: 'ok' }])),
    );
    await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: 'After manual compress' },
        'defer-manual-2',
      ),
    );
    expect(compressSpy.mock.calls.at(-1)?.[1]?.force).toBe(false);

    // Re-arm and confirm clearHistory clears the pending flag.
    chat.setHistory(buildPollingHistory());
    compressSpy.mockResolvedValueOnce(noopResult);
    streamMock().mockImplementationOnce(async () =>
      (async function* () {
        yield {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Checking...' }] } },
          ],
        } as unknown as GenerateContentResponse;
        throw repetitiveError();
      })(),
    );
    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Status?' },
          'defer-clear-1',
        ),
      ),
    ).rejects.toThrow(/will run before the next send/);

    chat.clearHistory();
    compressSpy.mockResolvedValueOnce(noopResult);
    streamMock().mockImplementationOnce(async () =>
      streamOf(stopResponse([{ text: 'fresh' }])),
    );
    await collect(
      await chat.sendMessageStream(
        'qwen3.7-plus',
        { message: 'Fresh turn' },
        'defer-clear-2',
      ),
    );
    expect(compressSpy.mock.calls.at(-1)?.[1]?.force).toBe(false);
  });

  it('latches recoveryBlocked when deferred compaction fails or post-compaction send is still rejected', async () => {
    chat.setHistory(buildPollingHistory());
    const noopResult = {
      newHistory: null,
      info: {
        originalTokenCount: 100,
        newTokenCount: 100,
        compressionStatus: CompressionStatus.NOOP,
      },
    };
    const hookBlockedResult = {
      newHistory: null,
      info: {
        originalTokenCount: 500,
        newTokenCount: 500,
        compressionStatus: CompressionStatus.NOOP,
        hookBlockReason: 'Blocked by PreCompact',
      },
    };
    const compressSpy = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValueOnce(noopResult);

    // Arm via mid-stream narration rejection.
    streamMock().mockImplementationOnce(async () =>
      (async function* () {
        yield {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Checking...' }] } },
          ],
        } as unknown as GenerateContentResponse;
        throw repetitiveError();
      })(),
    );
    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Status?' },
          'defer-fail-1',
        ),
      ),
    ).rejects.toThrow(/will run before the next send/);

    // Next send attempts deferred compaction, which is blocked by PreCompact ->
    // latches recoveryBlocked and must not re-arm on subsequent mid-stream rejection.
    compressSpy.mockResolvedValueOnce(hookBlockedResult);
    streamMock().mockImplementationOnce(async () =>
      (async function* () {
        yield {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Checking...' }] } },
          ],
        } as unknown as GenerateContentResponse;
        throw repetitiveError();
      })(),
    );
    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Retry?' },
          'defer-fail-2',
        ),
      ),
    ).rejects.toThrow(/skipped because partial output or tool calls/);

    // Third send must NOT force compaction again because the latch is set.
    compressSpy.mockResolvedValueOnce(noopResult);
    streamMock().mockRejectedValueOnce(repetitiveError());
    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Retry 3?' },
          'defer-fail-3',
        ),
      ),
    ).rejects.toThrow(/stopping to prevent recursive recovery/);
    expect(compressSpy.mock.calls.at(-1)?.[1]?.force).toBe(false);

    // Also test: deferred compaction succeeds, then post-compaction send is still
    // rejected mid-stream -> latches blocked without re-arming.
    chat.clearHistory();
    chat.setHistory(buildPollingHistory());
    compressSpy.mockReset();
    compressSpy.mockResolvedValueOnce(noopResult);
    streamMock().mockImplementationOnce(async () =>
      (async function* () {
        yield {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Checking...' }] } },
          ],
        } as unknown as GenerateContentResponse;
        throw repetitiveError();
      })(),
    );
    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Status?' },
          'defer-still-rejected-1',
        ),
      ),
    ).rejects.toThrow(/will run before the next send/);

    compressSpy.mockResolvedValueOnce({
      newHistory: [
        userText('<state_snapshot>done</state_snapshot>'),
        {
          role: 'model',
          parts: [{ text: 'Got it. Thanks for the additional context!' }],
        },
      ],
      info: {
        originalTokenCount: 500,
        newTokenCount: 120,
        compressionStatus: CompressionStatus.COMPRESSED,
        triggerReason: 'repetitive_tool_calls',
      },
    });
    streamMock().mockImplementationOnce(async () =>
      (async function* () {
        yield {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Still checking...' }],
              },
            },
          ],
        } as unknown as GenerateContentResponse;
        throw repetitiveError();
      })(),
    );
    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Retry after arm' },
          'defer-still-rejected-2',
        ),
      ),
    ).rejects.toThrow(/skipped because partial output or tool calls/);

    compressSpy.mockResolvedValueOnce(noopResult);
    streamMock().mockRejectedValueOnce(repetitiveError());
    await expect(
      collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Retry 3' },
          'defer-still-rejected-3',
        ),
      ),
    ).rejects.toThrow(/stopping to prevent recursive recovery/);
    expect(compressSpy.mock.calls.at(-1)?.[1]?.force).toBe(false);
  });

  it('discounts model streaming latency and shell execution duration on read-only shell streaks (#23736)', async () => {
    let now = 1_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const noopResult = {
      newHistory: null,
      info: {
        originalTokenCount: 100,
        newTokenCount: 100,
        compressionStatus: CompressionStatus.NOOP,
      },
    };
    vi.spyOn(ChatCompressionService.prototype, 'compress').mockResolvedValue(
      noopResult,
    );

    const seenWarnings: number[] = [];
    let callNum = 0;
    streamMock().mockImplementation(async (req) => {
      const reqContents = req.contents as Content[];
      const lastUser = reqContents.at(-1);
      const hasWarning = (lastUser?.parts ?? []).some((p) =>
        p.text?.includes('Tool calls are making no progress.'),
      );
      if (hasWarning) seenWarnings.push(callNum);
      // Simulate 8s of model generation latency on every round.
      now += 8_000;
      const nextId = `shell-${++callNum}`;
      return streamOf(
        stopResponse([
          { text: `Checking fixture (${nextId})` },
          {
            functionCall: {
              id: nextId,
              name: 'run_shell_command',
              args: { command: 'cat fixture.txt' },
            },
          },
        ]),
      );
    });

    try {
      await collect(
        await chat.sendMessageStream(
          'qwen3.7-plus',
          { message: 'Check fixture' },
          'shell-latency-0',
        ),
      );
      for (let round = 1; round <= 7; round++) {
        // Simulate 4s active shell execution (8s LLM + 4s shell = 12s >= 10s per round).
        now += 4_000;
        const callId = `shell-${round}`;
        const parts = attachToolOutputProvenance(
          [
            {
              functionResponse: {
                id: callId,
                name: 'run_shell_command',
                response: { output: 'ready' },
              },
            },
          ],
          {
            callId,
            toolName: 'run_shell_command',
            promptId: `shell-latency-${round}`,
            toolType: 'native',
            truncated: false,
            shellReadKey: 'cmd-cat:out-ready',
            shellReadDurationMs: 4_000,
          },
        );
        await collect(
          await chat.sendMessageStream(
            'qwen3.7-plus',
            { message: parts },
            `shell-latency-${round}`,
            undefined,
            { toolResultsOnly: true },
          ),
        );
      }
      expect(seenWarnings).toEqual([7]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('buildRepetitiveCompactionOptions (#20673)', () => {
  it('preserves the live trailing user turn after a snapshot replaced it', () => {
    const promptPart: Part = { text: 'What is the latest status?' };
    const pendingPrompt: Content = { role: 'user', parts: [promptPart] };
    // getRequestHistoryForRoute swaps the trailing Content for a copy when it
    // appends a request-only memory-catalog or permission snapshot, so the
    // pending prompt no longer matches the tail by identity.
    const liveTail: Content = {
      role: 'user',
      parts: [promptPart, { text: 'Current memory catalog' }],
    };
    const history = [userText('earlier turn'), liveTail];

    const options = buildRepetitiveCompactionOptions(
      true,
      pendingPrompt,
      history,
    );

    expect(options.repetitiveToolCalls).toBe(true);
    expect(options.customInstructions).toBe(
      REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS,
    );
    expect(options.preserveTrailingUserContent).toBe(liveTail);
    expect(shouldExcludeTrailingUserForCompaction(history, options)).toBe(true);
  });

  it('returns empty options when repetitiveToolCalls is false', () => {
    expect(
      buildRepetitiveCompactionOptions(false, userText('hi'), [userText('hi')]),
    ).toEqual({});
  });

  it('does not preserve a trailing turn that is not the pending prompt', () => {
    const options = buildRepetitiveCompactionOptions(
      true,
      userText('What is the latest status?'),
      [userText('an unrelated trailing turn')],
    );

    expect(options.preserveTrailingUserContent).toBeUndefined();
  });
});

describe('buildRepetitiveHistoryCommit', () => {
  const baseSummaryHistory = (): Content[] => [
    userText('<state_snapshot>summary</state_snapshot>'),
    {
      role: 'model',
      parts: [{ text: 'Got it. Thanks for the additional context!' }],
    },
  ];

  it('appends the recovery reminder to a preserved user turn without mutating it or losing prompt metadata', () => {
    const liveTail = userText('What is the latest status?');
    markApiHistoryPrompt(liveTail, 'prompt-42');

    const { committedHistory } = buildRepetitiveHistoryCommit(
      baseSummaryHistory(),
      {
        repetitiveToolCalls: true,
        preserveTrailingUserContent: liveTail,
      },
      true,
    );

    expect(liveTail.parts).toHaveLength(1);
    const tail = committedHistory.at(-1)!;
    expect(tail).not.toBe(liveTail);
    expect(getApiHistoryPromptId(tail)).toBe('prompt-42');
    expect(tail.parts).toEqual([
      { text: 'What is the latest status?' },
      { text: REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER },
    ]);
  });

  it('appends the recovery reminder alongside non-tool trailing parts', () => {
    const { committedHistory } = buildRepetitiveHistoryCommit(
      baseSummaryHistory(),
      {
        repetitiveToolCalls: true,
        trailingNonToolPartsAfterRepetitiveCompaction: [
          { text: 'Please summarize what failed.' },
        ],
      },
      false,
    );

    expect(committedHistory.at(-1)?.parts).toEqual([
      { text: 'Please summarize what failed.' },
      { text: REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER },
    ]);
  });

  it('appends the recovery reminder onto a restored trailing user entry without mutating it', () => {
    const restoredContext = userText('<restored-files>a.ts</restored-files>');
    const newHistory = [...baseSummaryHistory(), restoredContext];

    const { committedHistory } = buildRepetitiveHistoryCommit(
      newHistory,
      {
        repetitiveToolCalls: true,
        trailingNonToolPartsAfterRepetitiveCompaction: [],
      },
      false,
    );

    expect(restoredContext.parts).toHaveLength(1);
    expect(committedHistory).toHaveLength(newHistory.length);
    expect(committedHistory.at(-1)?.parts).toEqual([
      { text: '<restored-files>a.ts</restored-files>' },
      { text: REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER },
    ]);
  });

  it('does not duplicate the recovery reminder when already present', () => {
    const liveTail: Content = {
      role: 'user',
      parts: [
        { text: 'Check status' },
        { text: REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER },
      ],
    };

    const { committedHistory } = buildRepetitiveHistoryCommit(
      baseSummaryHistory(),
      {
        repetitiveToolCalls: true,
        preserveTrailingUserContent: liveTail,
      },
      true,
    );

    expect(committedHistory.at(-1)).toBe(liveTail);
    expect(committedHistory.at(-1)?.parts).toHaveLength(2);
  });
});

describe('createRepetitiveRecoveryError', () => {
  it('includes the allowlisted API error detail in the message', () => {
    const error = createRepetitiveRecoveryError(
      {
        isRepetitiveToolCalls: true,
        message: '400 Repetitive tool calls detected',
        status: 400,
      },
      new Error('cause'),
      {
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
        originalTokenCount: 500,
        newTokenCount: 500,
        apiErrorDetail: 'HTTP 429 (rate-limit)',
      },
      true,
      true,
    );

    expect(error.message).toContain(
      'Automatic session compaction did not recover the session. (HTTP 429 (rate-limit))',
    );
  });
});
