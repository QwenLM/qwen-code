/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
  ServerLlmToolCallRequestEvent,
  ServerLlmErrorEvent,
  ServerLlmModelFallbackEvent,
  ServerLlmStreamEvent,
} from './turn.js';
import {
  CompressionStatus,
  isCompressionFailureStatus,
  Turn,
  LlmEventType,
  createDuplicateProviderToolCallResponse,
  getStructuredErrorCause,
  findRepeatedDuplicateProviderToolCall,
} from './turn.js';
import type {
  Part,
  Content,
  PartListUnion,
  GenerateContentResponse,
} from '@google/genai';
import { StalledToolError } from './stalled-tool-guard.js';
import { LoopType } from '../telemetry/types.js';
import { reportError } from '../utils/errorReporting.js';
import type { LlmChat } from './llm-chat.js';
import { StreamEventType, type LlmPreparedRequest } from './llm-chat.js';
import { normalizeModelToolCallIds } from './toolCallIdUtils.js';
import {
  markToolCallArgumentsComplete,
  markToolCallArgumentsIncomplete,
} from './incomplete-tool-call-args.js';
import { setToolCallPreparations } from './tool-call-preparation.js';
import { createOpenAIReasoningThoughtPart } from '../utils/thoughtUtils.js';
import {
  collect,
  content,
  fnCall,
  fnResponse,
  modelChunk,
  streamOf,
} from '../test-utils/model-fixtures.js';

const mockSendMessageStream = vi.fn();
const mockGetHistory = vi.fn();
const mockGetHistoryLength = vi.fn();
const mockGetHistoryTailShallow = vi.fn();
const mockMaybeIncludeSchemaDepthContext = vi.fn();

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  const MockChat = vi.fn().mockImplementation(() => ({
    sendMessageStream: mockSendMessageStream,
    getHistory: mockGetHistory,
    getHistoryLength: mockGetHistoryLength,
    getHistoryTailShallow: mockGetHistoryTailShallow,
    maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
  }));
  return {
    ...actual,
    Chat: MockChat,
  };
});

vi.mock('../utils/errorReporting', () => ({
  reportError: vi.fn(),
}));

describe('isCompressionFailureStatus', () => {
  it('treats each compression failure status as failed', () => {
    for (const status of [
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
      CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
      CompressionStatus.COMPRESSION_FAILED_API_ERROR,
      CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
    ]) {
      expect(isCompressionFailureStatus(status)).toBe(true);
    }
  });

  it('keeps API errors distinct from other compression failure statuses', () => {
    expect(CompressionStatus.COMPRESSION_FAILED_API_ERROR).not.toBe(
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
    expect(CompressionStatus.COMPRESSION_FAILED_API_ERROR).not.toBe(
      CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
    );
    expect(isCompressionFailureStatus(CompressionStatus.COMPRESSED)).toBe(
      false,
    );
    expect(isCompressionFailureStatus(CompressionStatus.NOOP)).toBe(false);
  });
});

describe('findRepeatedDuplicateProviderToolCall', () => {
  const replayOf =
    (...handledIds: string[]) =>
    (item: { providerCallId?: string }) =>
      item.providerCallId !== undefined &&
      handledIds.includes(item.providerCallId);

  // [title, provider ids, replay predicate, ids already answered, index of the expected match]
  it.each([
    [
      'finds a replayed provider id that already received a synthetic response',
      ['fresh', 'handled'],
      replayOf('handled'),
      ['handled'],
      1,
    ],
    [
      'finds a replayed provider id repeated within the same batch',
      ['handled', 'fresh', 'handled'],
      replayOf('handled'),
      [],
      0,
    ],
    [
      'ignores unhandled repeated ids',
      ['fresh', 'fresh'],
      replayOf('handled'),
      [],
      undefined,
    ],
    [
      'ignores id collisions the replay predicate rejects, even after a synthetic response',
      ['handled'],
      () => false,
      ['handled'],
      undefined,
    ],
  ])('%s', (_title, ids, isReplay, handled, match) => {
    const items = ids.map((providerCallId) => ({ providerCallId }));

    expect(
      findRepeatedDuplicateProviderToolCall(
        items,
        (item) => item.providerCallId,
        isReplay,
        new Set<string>(handled),
      ),
    ).toBe(match === undefined ? undefined : items[match]);
  });
});

describe('createDuplicateProviderToolCallResponse', () => {
  it('marks the synthetic response as not started', () => {
    const response = createDuplicateProviderToolCallResponse({
      callId: 'duplicate-response',
      providerCallId: 'provider-call',
      name: 'read_file',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt-duplicate',
    });

    expect(response.executionStatus).toBe('not_started');
  });
});

describe('Turn', () => {
  let turn: Turn;

  beforeEach(() => {
    vi.resetAllMocks();
    turn = new Turn(
      {
        sendMessageStream: mockSendMessageStream,
        getHistory: mockGetHistory,
        getHistoryLength: mockGetHistoryLength,
        getHistoryTailShallow: mockGetHistoryTailShallow,
        maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
      } as unknown as LlmChat,
      'prompt-id-1',
      undefined,
      'stable-prompt-id',
    );
    mockGetHistory.mockReturnValue([]);
    mockGetHistoryLength.mockReturnValue(0);
    mockGetHistoryTailShallow.mockReturnValue([]);
    mockSendMessageStream.mockResolvedValue((async function* () {})());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const chunk = (value: unknown) => ({ type: StreamEventType.CHUNK, value });
  /** A chunk with one role-less candidate holding `parts`, plus `extra` candidate fields. */
  const cand = (parts: unknown[], extra: object = {}) =>
    chunk({ candidates: [{ content: { parts }, ...extra }] });
  const textChunk = (text: string, extra?: object) => cand([{ text }], extra);
  const callsChunk = (...functionCalls: object[]) => chunk({ functionCalls });
  const contentEvent = (value: string) => ({
    type: LlmEventType.Content,
    value,
  });
  const finished = (reason: string, usageMetadata?: object) => ({
    type: LlmEventType.Finished,
    value: { reason, usageMetadata },
  });
  const toolValues = (events: ServerLlmStreamEvent[]) =>
    events.map((e) => (e as ServerLlmToolCallRequestEvent).value);

  /** Serve `events` (a list, or a hand-written generator) from the chat, run the turn, collect what it yields. */
  const run = (
    events: unknown[] | AsyncGenerator<unknown>,
    req: PartListUnion = [{ text: 'Hi' }],
    signal = new AbortController().signal,
  ) => {
    mockSendMessageStream.mockResolvedValue(
      Array.isArray(events) ? streamOf(...events) : events,
    );
    return collect(turn.run('test-model', req, signal));
  };

  /** Make sendMessageStream reject with `error`, run the turn, collect what it yields. */
  const runFailing = (
    error: unknown,
    req: PartListUnion = [{ text: 'Trigger error' }],
  ) => {
    mockSendMessageStream.mockRejectedValue(error);
    mockMaybeIncludeSchemaDepthContext.mockResolvedValue(undefined);
    return collect(turn.run('test-model', req, new AbortController().signal));
  };

  it('reports an exhausted tool loop separately from provider errors', async () => {
    expect(await runFailing(new StalledToolError('No progress'))).toEqual([
      {
        type: LlmEventType.LoopDetected,
        value: { loopType: LoopType.STALLED_TOOL_CALLS },
      },
    ]);
    expect(reportError).not.toHaveBeenCalled();
  });
  /** A part-list summary as reportError receives it (history tail entries also carry `role`). */
  const summary = (
    partCount: number,
    textPreview: string,
    extra: object = {},
  ) => ({
    partCount,
    functionCalls: [],
    functionResponses: [],
    textPreview,
    ...extra,
  });
  const expectReported = (error: unknown, history: object, partCount = 1) =>
    expect(reportError).toHaveBeenCalledWith(
      error,
      'Error when talking to API',
      { history, request: summary(partCount, 'Trigger error') },
      'Turn.run-sendMessageStream',
      { contextAlreadySummarized: true },
    );

  describe('constructor', () => {
    it('should initialize pendingToolCalls', () => {
      expect(turn.pendingToolCalls).toEqual([]);
    });
  });

  describe('run', () => {
    it('forwards dispatch notification without treating stream acquisition as dispatch', async () => {
      const dispatched = vi.fn();
      const isolated = new Turn(
        { sendMessageStream: mockSendMessageStream } as unknown as LlmChat,
        'mode-prompt',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        dispatched,
      );
      for await (const event of isolated.run(
        'test-model',
        [{ text: 'hello' }],
        new AbortController().signal,
      )) {
        expect(event).toBeDefined();
      }
      expect(dispatched).not.toHaveBeenCalled();
      expect(mockSendMessageStream.mock.lastCall?.[4]).toEqual({
        onModelRequestDispatched: dispatched,
      });
    });
    it('forwards isSessionTurn and ledgerTurnKey to the chat send options (R15)', async () => {
      // Interior link of the ledger-key hop: Turn must forward the sender's
      // membership flag and the Goal run's fresh turn key to LlmChat, or the
      // headless runtime Goal boundary never reaches the ledger.
      const onChannelSample = vi.fn();
      const isolated = new Turn(
        { sendMessageStream: mockSendMessageStream } as unknown as LlmChat,
        'goal-prompt',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        'goal-prompt/goal/goal-runtime:t1',
        undefined,
        undefined,
        onChannelSample,
      );
      for await (const event of isolated.run(
        'test-model',
        [{ text: 'hello' }],
        new AbortController().signal,
      )) {
        expect(event).toBeDefined();
      }
      expect(mockSendMessageStream.mock.lastCall?.[4]).toEqual({
        isSessionTurn: true,
        ledgerTurnKey: 'goal-prompt/goal/goal-runtime:t1',
        onChannelSample,
      });
    });
    it('suppresses onChannelSample outside session turns', async () => {
      const isolated = new Turn(
        { sendMessageStream: mockSendMessageStream } as unknown as LlmChat,
        'background-prompt',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        vi.fn(),
      );
      for await (const event of isolated.run(
        'test-model',
        [{ text: 'hello' }],
        new AbortController().signal,
      )) {
        expect(event).toBeDefined();
      }
      expect(mockSendMessageStream.mock.lastCall?.[4]).toEqual({});
    });
    it('forwards onChannelSample through prepared resume in session turns', async () => {
      const onChannelSample = vi.fn();
      const sendPreparedMessageStream = vi
        .fn()
        .mockResolvedValue((async function* () {})());
      const isolated = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          sendPreparedMessageStream,
        } as unknown as LlmChat,
        'prepared-prompt',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        onChannelSample,
      );
      const prepared = {} as unknown as LlmPreparedRequest;
      for await (const event of isolated.run(
        'test-model',
        [],
        new AbortController().signal,
        prepared,
      )) {
        expect(event).toBeDefined();
      }
      expect(sendPreparedMessageStream).toHaveBeenCalledWith(
        prepared,
        'prepared-prompt',
        expect.any(AbortSignal),
        undefined,
        onChannelSample,
      );
    });
    it('forwards deliveredNotificationTurn to the chat send options (#12042)', async () => {
      const isolated = new Turn(
        { sendMessageStream: mockSendMessageStream } as unknown as LlmChat,
        'notif-prompt',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        true,
      );
      for await (const event of isolated.run(
        'test-model',
        [{ text: '<task-notification>done</task-notification>' }],
        new AbortController().signal,
      )) {
        expect(event).toBeDefined();
      }
      expect(mockSendMessageStream.mock.lastCall?.[4]).toEqual({
        deliveredNotificationTurn: true,
      });
    });
    it('should yield content events for text parts', async () => {
      const reqParts: Part[] = [{ text: 'Hi' }];
      const events = await run(
        [textChunk('Hello'), textChunk(' world')],
        reqParts,
      );

      expect(mockSendMessageStream).toHaveBeenCalledWith(
        'test-model',
        {
          message: reqParts,
          config: { abortSignal: expect.any(AbortSignal) },
        },
        'prompt-id-1',
        undefined,
        { promptId: 'stable-prompt-id' },
      );

      expect(events).toEqual([contentEvent('Hello'), contentEvent(' world')]);
    });

    it('forwards retractDeliveredOutputOnRetry to the chat send options', async () => {
      // The Hosted Harness retracts published output on a fresh retry; the
      // flag must reach LlmChat or a post-delivery cut continues instead of
      // replaying (#13319).
      turn = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          getHistory: mockGetHistory,
          getHistoryLength: mockGetHistoryLength,
          getHistoryTailShallow: mockGetHistoryTailShallow,
          maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
        } as unknown as LlmChat,
        'prompt-id-1',
        undefined,
        'stable-prompt-id',
        true,
      );
      await run([textChunk('Hello')]);

      expect(mockSendMessageStream).toHaveBeenCalledWith(
        'test-model',
        expect.objectContaining({
          config: { abortSignal: expect.any(AbortSignal) },
        }),
        'prompt-id-1',
        undefined,
        {
          promptId: 'stable-prompt-id',
          retractDeliveredOutputOnRetry: true,
        },
      );
    });

    it('forwards retractToolCallsOnRetry to the chat send options', async () => {
      turn = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          getHistory: mockGetHistory,
          getHistoryLength: mockGetHistoryLength,
          getHistoryTailShallow: mockGetHistoryTailShallow,
          maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
        } as unknown as LlmChat,
        'prompt-id-1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );
      await run([textChunk('Hello')]);

      expect(mockSendMessageStream).toHaveBeenCalledWith(
        'test-model',
        expect.objectContaining({
          config: { abortSignal: expect.any(AbortSignal) },
        }),
        'prompt-id-1',
        undefined,
        {
          retractToolCallsOnRetry: true,
        },
      );
    });

    it('forwards isExplicitRetry and isSessionTurn to the chat send options', async () => {
      // client.ts passes the explicit-Retry flag as Turn's 10th positional
      // argument and ledger membership as the 11th; pin both slots so a
      // constructor reorder cannot misroute them.
      turn = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          getHistory: mockGetHistory,
          getHistoryLength: mockGetHistoryLength,
          getHistoryTailShallow: mockGetHistoryTailShallow,
          maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
        } as unknown as LlmChat,
        'prompt-id-1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        false,
      );
      await run([textChunk('Hello')]);

      // Distinct values pin the slot mapping: swapping the two adjacent
      // boolean declarations would emit { isSessionTurn: true } instead.
      expect(mockSendMessageStream.mock.lastCall?.[4]).toEqual({
        isExplicitRetry: true,
      });

      turn = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          getHistory: mockGetHistory,
          getHistoryLength: mockGetHistoryLength,
          getHistoryTailShallow: mockGetHistoryTailShallow,
          maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
        } as unknown as LlmChat,
        'prompt-id-1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        true,
      );
      await run([textChunk('Hello')]);

      expect(mockSendMessageStream.mock.lastCall?.[4]).toEqual({
        isSessionTurn: true,
      });
    });

    it('should preserve ordered image parts in content events', async () => {
      const png = {
        inlineData: {
          data: 'aW1hZ2U=',
          mimeType: 'image/png',
          displayName: 'chart.png',
        },
      };
      const webp = { inlineData: { data: 'c2Vjb25k', mimeType: 'image/webp' } };
      const events = await run([
        cand([
          { text: 'before' },
          png,
          { thought: true, text: 'hidden' },
          { text: 'after' },
        ]),
        cand([webp]),
      ]);

      expect(events).toEqual([
        {
          type: LlmEventType.Thought,
          value: { subject: '', description: 'hidden' },
          text: 'hidden',
        },
        {
          type: LlmEventType.Content,
          value: 'beforeafter',
          parts: [{ text: 'before' }, png, { text: 'after' }],
        },
        { type: LlmEventType.Content, value: '', parts: [webp] },
      ]);
    });

    it('should emit Thought events when a thought part is present', async () => {
      const events = await run([
        chunk(
          modelChunk([
            { thought: true, text: 'reasoning...' },
            { text: 'final answer' },
          ]),
        ),
      ]);

      expect(events).toEqual([
        {
          type: LlmEventType.Thought,
          value: { subject: '', description: 'reasoning...' },
          text: 'reasoning...',
        },
        contentEvent('final answer'),
      ]);
    });

    it('should keep OpenAI reasoning markdown as a streaming thought description', async () => {
      const events = await run([
        chunk(
          modelChunk([
            createOpenAIReasoningThoughtPart('**Analyzing the request**'),
          ]),
        ),
      ]);

      expect(events).toEqual([
        {
          type: LlmEventType.Thought,
          value: { subject: '', description: '**Analyzing the request**' },
          text: '**Analyzing the request**',
        },
      ]);
    });

    it('should keep parsing unmarked structured thought subjects', async () => {
      const events = await run([
        chunk(modelChunk([{ thought: true, text: '**Only Subject**' }])),
      ]);

      expect(events).toEqual([
        {
          type: LlmEventType.Thought,
          value: { subject: 'Only Subject', description: '' },
          text: '**Only Subject**',
        },
      ]);
    });

    it('should emit thought descriptions per incoming chunk', async () => {
      const events = await run([
        chunk(modelChunk([{ thought: true, text: 'part1' }])),
        chunk(modelChunk([{ thought: true, text: 'part2' }])),
      ]);

      expect(events).toEqual([
        {
          type: LlmEventType.Thought,
          value: { subject: '', description: 'part1' },
          text: 'part1',
        },
        {
          type: LlmEventType.Thought,
          value: { subject: '', description: 'part2' },
          text: 'part2',
        },
      ]);
    });

    it('should yield tool_call_request events for function calls', async () => {
      const events = await run([
        callsChunk(
          {
            id: 'fc1',
            name: 'tool1',
            args: { arg1: 'val1' },
            isClientInitiated: false,
          },
          { name: 'tool2', args: { arg2: 'val2' }, isClientInitiated: false }, // No ID
        ),
      ]);

      expect(events.length).toBe(2);
      const event1 = events[0] as ServerLlmToolCallRequestEvent;
      expect(event1.type).toBe(LlmEventType.ToolCallRequest);
      expect(event1.value).toEqual(
        expect.objectContaining({
          callId: 'fc1',
          name: 'tool1',
          args: { arg1: 'val1' },
          isClientInitiated: false,
        }),
      );
      expect(turn.pendingToolCalls[0]).toEqual(event1.value);

      const event2 = events[1] as ServerLlmToolCallRequestEvent;
      expect(event2.type).toBe(LlmEventType.ToolCallRequest);
      expect(event2.value).toEqual(
        expect.objectContaining({
          name: 'tool2',
          args: { arg2: 'val2' },
          isClientInitiated: false,
        }),
      );
      expect(event2.value.callId).toEqual(
        expect.stringMatching(/^tool2-\d{13}-\w{10,}$/),
      );
      expect(turn.pendingToolCalls[1]).toEqual(event2.value);
    });

    it('keeps a structured thought as the model sent it', async () => {
      const events = await run([
        chunk(
          modelChunk([
            { thought: true, text: '  **Planning** next  ' },
            { thought: true, text: 'step' },
          ]),
        ),
      ]);

      expect(events).toEqual([
        {
          type: LlmEventType.Thought,
          value: { subject: 'Planning', description: 'next  step' },
          text: '  **Planning** next  step',
        },
      ]);
    });

    const preparingChunk = () => {
      const preparing = cand([]);
      setToolCallPreparations(preparing.value as GenerateContentResponse, [
        { callId: 'fc1', toolName: 'write_file' },
        { callId: 'fc2', toolName: 'read_file' },
      ]);
      return preparing;
    };

    it('keeps tool call preparations to itself by default', async () => {
      expect(await run([preparingChunk()])).toEqual([]);
    });

    it('yields each tool call the model started streaming before its arguments arrive', async () => {
      turn = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          getHistory: mockGetHistory,
          getHistoryLength: mockGetHistoryLength,
          getHistoryTailShallow: mockGetHistoryTailShallow,
          maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
        } as unknown as LlmChat,
        'prompt-id-1',
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );

      const events = await run([preparingChunk()]);

      expect(events).toEqual([
        {
          type: LlmEventType.ToolCallPreparation,
          value: { callId: 'fc1', toolName: 'write_file' },
        },
        {
          type: LlmEventType.ToolCallPreparation,
          value: { callId: 'fc2', toolName: 'read_file' },
        },
      ]);
    });

    it('carries the function call each tool call request was built from', async () => {
      const functionCall = { id: 'fc1', name: 'tool1', args: { a: 1 } };

      const [event] = (await run([
        callsChunk(functionCall),
      ])) as ServerLlmToolCallRequestEvent[];

      expect(event.functionCall).toBe(functionCall);
    });

    it('clears response id state when a model fallback occurs', async () => {
      const events = await run([
        chunk({
          responseId: 'primary-response',
          functionCalls: [{ id: 'primary-call', name: 'tool1', args: {} }],
        }),
        {
          type: StreamEventType.MODEL_FALLBACK,
          info: {
            fromModel: 'primary-model',
            toModel: 'fallback-model',
            fallbackIndex: 1,
          },
        },
        callsChunk({ id: 'fallback-call', name: 'tool2', args: {} }),
      ]);

      const toolCalls = events.filter(
        (event): event is ServerLlmToolCallRequestEvent =>
          event.type === LlmEventType.ToolCallRequest,
      );
      const fallbackEvent = events.find(
        (event): event is ServerLlmModelFallbackEvent =>
          event.type === LlmEventType.ModelFallback,
      );
      expect(fallbackEvent).toEqual({
        type: LlmEventType.ModelFallback,
        fromModel: 'primary-model',
        toModel: 'fallback-model',
        statusCode: undefined,
        fallbackIndex: 1,
      });
      expect(toolCalls[0]!.value.response_id).toBe('primary-response');
      expect(toolCalls[1]!.value.response_id).toBeUndefined();
      expect(turn.pendingToolCalls).toEqual([toolCalls[1]!.value]);
    });

    it('should yield UserCancelled event if signal is aborted', async () => {
      const abortController = new AbortController();
      const stream = (async function* () {
        yield textChunk('First part');
        abortController.abort();
        yield textChunk('Second part - should not be processed');
      })();

      const events = await run(
        stream,
        [{ text: 'Test abort' }],
        abortController.signal,
      );
      expect(events).toEqual([
        contentEvent('First part'),
        { type: LlmEventType.UserCancelled },
      ]);
    });

    it('should yield Error event and report if sendMessageStream throws', async () => {
      const error = new Error('API Error');
      const historyContent: Content[] = [
        { role: 'model', parts: [{ text: 'Previous history' }] },
      ];
      mockGetHistoryLength.mockReturnValue(historyContent.length);
      mockGetHistoryTailShallow.mockReturnValue(historyContent);
      const events = await runFailing(error);

      expect(events.length).toBe(1);
      const errorEvent = events[0] as ServerLlmErrorEvent;
      expect(errorEvent.type).toBe(LlmEventType.Error);
      expect(errorEvent.value).toEqual({
        error: { message: 'API Error', status: undefined },
      });
      expect(getStructuredErrorCause(errorEvent.value.error)).toBe(error);
      expectReported(error, {
        rawLength: 1,
        tail: [summary(1, 'Previous history', { role: 'model' })],
      });
    });

    // The interactive and non-interactive formatters only ever see the
    // StructuredError built here — the original Error (and with it `.headers`)
    // is discarded at this point. A bodyless 400 from a strict
    // OpenAI-compatible backend therefore has to carry its provider request id
    // out through this value, or the user is left with only
    // "[API Error: 400 status code (no body)]" and nothing to quote.
    // See https://github.com/QwenLM/qwen-code/issues/14115
    describe('request id on the Error event', () => {
      it('retains marked subscription quota context for display formatting', async () => {
        const subscriptionQuota = {
          type: 'subscription_quota',
          memberType: 'pro',
        };
        const error = Object.assign(new Error('quota fallback'), {
          status: 402,
          subscriptionQuota,
        });
        const events = await runFailing(error);
        expect((events[0] as ServerLlmErrorEvent).value.error).toMatchObject({
          message: 'quota fallback',
          status: 402,
          subscriptionQuota,
        });
      });
      const REQUEST_ID = 'a30a1854-1925-4da8-8803-73fee2865116';

      it('carries x-request-id from a real Headers instance', async () => {
        const headers = new Headers();
        headers.set('x-request-id', REQUEST_ID);
        const error = Object.assign(new Error('400 status code (no body)'), {
          status: 400,
          headers,
        });

        const events = await runFailing(error);
        const errorEvent = events[0] as ServerLlmErrorEvent;

        expect(errorEvent.type).toBe(LlmEventType.Error);
        expect(errorEvent.value.error.requestId).toBe(REQUEST_ID);
      });

      it('carries x-request-id from a plain header record', async () => {
        const error = Object.assign(new Error('400 status code (no body)'), {
          status: 400,
          headers: { 'X-Request-Id': REQUEST_ID },
        });

        const events = await runFailing(error);
        const errorEvent = events[0] as ServerLlmErrorEvent;

        expect(errorEvent.value.error.requestId).toBe(REQUEST_ID);
      });

      it('omits requestId when the error carries no x-request-id', async () => {
        const events = await runFailing(new Error('400 status code (no body)'));
        const errorEvent = events[0] as ServerLlmErrorEvent;

        expect(errorEvent.value.error).not.toHaveProperty('requestId');
      });
    });

    it('preserves the status of friendly forbidden errors', async () => {
      const events = await runFailing({
        response: {
          data: { error: { code: 403, message: 'Code Assist is not enabled' } },
        },
      });

      expect(events).toEqual([
        {
          type: LlmEventType.Error,
          value: {
            error: { message: 'Code Assist is not enabled', status: 403 },
          },
        },
      ]);
    });

    it.each([
      [{ statusCode: 429 }, 429],
      [{ response: { status: 503, data: {} } }, 503],
      [new Error('upstream :HTTP_STATUS/429'), 429],
    ])('normalizes supported provider status shapes', async (error, status) => {
      const events = await runFailing(error);

      expect(events).toEqual([
        {
          type: LlmEventType.Error,
          value: { error: { message: expect.any(String), status } },
        },
      ]);
    });

    it('should report API errors with empty history summary', async () => {
      const error = new Error('API Error');
      const events = await runFailing(error);

      const errorEvent = events[0] as ServerLlmErrorEvent;
      expect(errorEvent.type).toBe(LlmEventType.Error);
      expect(errorEvent.value).toEqual({
        error: { message: 'API Error', status: undefined },
      });
      expectReported(error, { rawLength: 0, tail: [] });
    });

    it('should report API errors without cloning full history', async () => {
      const error = new Error('API Error');
      const largeText = 'x'.repeat(1024 * 1024);
      mockGetHistory.mockImplementation(() => {
        throw new Error('full history clone should not be used');
      });
      mockGetHistoryLength.mockReturnValue(100);
      mockGetHistoryTailShallow.mockReturnValue([
        content('user', fnResponse('tool', { largeText })),
        content(
          'model',
          { thought: true, text: 'internal reasoning' },
          fnCall('readFile', {}),
          { text: largeText },
        ),
      ] satisfies Content[]);

      const events = await runFailing(error, { text: 'Trigger error' });

      expect(events[0]?.type).toBe(LlmEventType.Error);
      expect(mockGetHistory).not.toHaveBeenCalled();
      expect(mockGetHistoryLength).toHaveBeenCalled();
      expect(mockGetHistoryTailShallow).toHaveBeenCalledWith(8, true);
      const reportedContext = vi.mocked(reportError).mock.calls[0]?.[2];
      expect(JSON.stringify(reportedContext)).not.toContain(largeText);
      expect(JSON.stringify(reportedContext)).not.toContain(
        'internal reasoning',
      );
      expectReported(error, {
        rawLength: 100,
        tail: [
          summary(1, '', { role: 'user', functionResponses: ['tool'] }),
          summary(3, largeText.slice(0, 200), {
            role: 'model',
            functionCalls: ['readFile'],
          }),
        ],
      });
    });

    it('should report API errors when request parts include strings', async () => {
      const error = new Error('API Error');
      const diagnosticFailure: unknown = 'history is unavailable';
      mockGetHistoryLength.mockImplementation(() => {
        throw diagnosticFailure;
      });

      const events = await runFailing(error, ['Trigger ', { text: 'error' }]);

      expect(events[0]?.type).toBe(LlmEventType.Error);
      expectReported(
        error,
        {
          error: 'failed to build diagnostic summary',
          cause: 'history is unavailable',
        },
        2,
      );
    });

    it('should preserve API errors when diagnostic summary fails', async () => {
      const error = new Error('API Error');
      mockGetHistoryLength.mockImplementation(() => {
        throw new Error('history is unavailable');
      });

      const events = await runFailing(error);

      expect(events[0]?.type).toBe(LlmEventType.Error);
      expectReported(error, {
        error: 'failed to build diagnostic summary',
        cause: { message: 'history is unavailable', stack: expect.any(String) },
      });
    });

    it('should handle function calls with undefined name or args', async () => {
      const events = await run([
        chunk({
          candidates: [],
          functionCalls: [
            // Each call carries an `id`, as the code expects.
            { id: 'fc1', name: undefined, args: { arg1: 'val1' } },
            { id: 'fc2', name: 'tool2', args: undefined },
            { id: 'fc3', name: undefined, args: undefined },
          ],
        }),
      ]);

      expect(events.length).toBe(3);
      const [value1, value2, value3] = toolValues(events);
      expect(value1).toMatchObject({
        callId: 'fc1',
        name: 'undefined_tool_name',
        args: { arg1: 'val1' },
      });
      expect(value2).toMatchObject({ callId: 'fc2', name: 'tool2', args: {} });
      expect(value3).toMatchObject({
        callId: 'fc3',
        name: 'undefined_tool_name',
        args: {},
      });
    });

    it('should preserve provider tool-call ids separately from generated call ids', async () => {
      const events = await run([
        chunk({
          candidates: [],
          functionCalls: [
            { id: 'fc1', name: 'tool1', args: { arg1: 'val1' } },
            { name: 'tool2', args: { arg2: 'val2' } },
          ],
        }),
      ]);

      expect(events.length).toBe(2);
      const [value1, value2] = toolValues(events);
      expect(value1).toMatchObject({
        callId: 'fc1',
        providerCallId: 'fc1',
        name: 'tool1',
        args: { arg1: 'val1' },
      });
      expect(value2.callId).toMatch(/^tool2-/);
      expect(value2.providerCallId).toBeUndefined();
      expect(value2).toMatchObject({ name: 'tool2', args: { arg2: 'val2' } });
    });

    it('should preserve raw provider ids for suffixed function call ids', async () => {
      const [normalizedPart] = normalizeModelToolCallIds(
        [fnCall('tool1', { arg1: 'val1' }, 'fc1')],
        new Set(['fc1']),
        new Set<string>(),
      );
      const events = await run([
        chunk({
          candidates: [],
          functionCalls: [normalizedPart!.functionCall],
        }),
      ]);

      expect(events.length).toBe(1);
      expect(toolValues(events)[0]).toMatchObject({
        callId: 'fc1__qwen_dup_2',
        providerCallId: 'fc1',
        name: 'tool1',
        args: { arg1: 'val1' },
      });
    });

    it('should yield finished event when response has finish reason', async () => {
      const usageMetadata = {
        promptTokenCount: 17,
        candidatesTokenCount: 50,
        cachedContentTokenCount: 10,
        thoughtsTokenCount: 5,
      };
      const events = await run([
        chunk({
          candidates: [
            {
              content: { parts: [{ text: 'Partial response' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata,
        }),
      ]);

      expect(events).toEqual([
        contentEvent('Partial response'),
        finished('STOP', usageMetadata),
      ]);
    });

    it('should yield finished event for MAX_TOKENS finish reason', async () => {
      const text = 'This is a long response that was cut off...';
      const events = await run([
        textChunk(text, { finishReason: 'MAX_TOKENS' }),
      ]);

      expect(turn.finishReason).toBe('MAX_TOKENS');
      expect(events).toEqual([contentEvent(text), finished('MAX_TOKENS')]);
    });

    it('should yield finished event for SAFETY finish reason', async () => {
      const events = await run([
        textChunk('Content blocked', { finishReason: 'SAFETY' }),
      ]);

      expect(events).toEqual([
        contentEvent('Content blocked'),
        finished('SAFETY'),
      ]);
    });

    it('should include a provider finish message', async () => {
      const events = await run([
        textChunk('Content blocked', {
          finishReason: 'SAFETY',
          finishMessage: 'Response refused due to cyber-related safety policy.',
        }),
      ]);

      expect(events).toEqual([
        contentEvent('Content blocked'),
        {
          type: LlmEventType.Finished,
          value: {
            reason: 'SAFETY',
            usageMetadata: undefined,
            finishMessage:
              'Response refused due to cyber-related safety policy.',
          },
        },
      ]);
    });

    it('should yield finished event with undefined reason when there is no finish reason', async () => {
      const events = await run([textChunk('Response without finish reason')]);

      expect(events).toEqual([contentEvent('Response without finish reason')]);
    });

    it('should handle multiple responses with different finish reasons', async () => {
      const events = await run([
        textChunk('First part'), // No finish reason on first response
        {
          value: {
            type: StreamEventType.CHUNK,
            candidates: [
              {
                content: { parts: [{ text: 'Second part' }] },
                finishReason: 'OTHER',
              },
            ],
          },
        },
      ]);

      expect(events).toEqual([
        contentEvent('First part'),
        contentEvent('Second part'),
        finished('OTHER'),
      ]);
    });

    /** A 'Some text.' chunk carrying `citations`, plus `extra` candidate fields. */
    const citedChunk = (citations: object[], extra?: object) =>
      cand([{ text: 'Some text.' }], {
        citationMetadata: { citations },
        ...extra,
      });
    const stop = { finishReason: 'STOP' };

    it('should yield citation and finished events when response has citationMetadata', async () => {
      const events = await run([
        citedChunk(
          [{ uri: 'https://example.com/source1', title: 'Source 1 Title' }],
          stop,
        ),
      ]);

      expect(events).toEqual([
        contentEvent('Some text.'),
        {
          type: LlmEventType.Citation,
          value: 'Citations:\n(Source 1 Title) https://example.com/source1',
        },
        finished('STOP'),
      ]);
    });

    it('should yield a single citation event for multiple citations in one response', async () => {
      const events = await run([
        citedChunk(
          [
            { uri: 'https://example.com/source2', title: 'Title2' },
            { uri: 'https://example.com/source1', title: 'Title1' },
          ],
          stop,
        ),
      ]);

      expect(events).toEqual([
        contentEvent('Some text.'),
        {
          type: LlmEventType.Citation,
          value:
            'Citations:\n(Title1) https://example.com/source1\n(Title2) https://example.com/source2',
        },
        finished('STOP'),
      ]);
    });

    it('should not yield citation event if there is no finish reason', async () => {
      const events = await run([
        citedChunk([
          { uri: 'https://example.com/source1', title: 'Source 1 Title' },
        ]),
      ]);

      expect(events).toEqual([contentEvent('Some text.')]);
      // No Citation event (but we do get a Finished event with undefined reason)
      expect(events.some((e) => e.type === LlmEventType.Citation)).toBe(false);
    });

    it('should ignore citations without a URI', async () => {
      const events = await run([
        citedChunk(
          [
            { uri: 'https://example.com/source1', title: 'Good Source' },
            { title: 'Bad Source' }, // uri is undefined
          ],
          stop,
        ),
      ]);

      expect(events).toEqual([
        contentEvent('Some text.'),
        {
          type: LlmEventType.Citation,
          value: 'Citations:\n(Good Source) https://example.com/source1',
        },
        finished('STOP'),
      ]);
    });

    it('should not crash when cancelled request has malformed error', async () => {
      const abortController = new AbortController();
      mockSendMessageStream.mockImplementation(async () => {
        abortController.abort();
        throw { response: { data: undefined } }; // Malformed error data
      });

      const events = await collect(
        turn.run(
          'test-model',
          [{ text: 'Test malformed error handling' }],
          abortController.signal,
        ),
      );

      expect(events).toEqual([{ type: LlmEventType.UserCancelled }]);

      expect(reportError).not.toHaveBeenCalled();
    });

    it('should yield a Retry event when it receives one from the chat stream', async () => {
      const events = await run([
        {
          type: StreamEventType.RETRY,
          retryDiagnostics: {
            kind: 'transport',
            reason: 'transport-error',
            transportCode: 'UND_ERR_SOCKET',
          },
        },
        textChunk('Success'),
      ]);

      expect(events).toEqual([
        {
          type: LlmEventType.Retry,
          retryDiagnostics: {
            kind: 'transport',
            reason: 'transport-error',
            transportCode: 'UND_ERR_SOCKET',
          },
        },
        contentEvent('Success'),
      ]);
    });

    it('bridges a compressed stream event to a ChatCompressed event', async () => {
      const compressionInfo = {
        originalTokenCount: 1000,
        newTokenCount: 200,
        compressionStatus: CompressionStatus.COMPRESSED,
      };
      const events = await run([
        { type: StreamEventType.COMPRESSED, info: compressionInfo },
        textChunk('after'),
      ]);

      expect(events).toEqual([
        { type: LlmEventType.ChatCompressed, value: compressionInfo },
        contentEvent('after'),
      ]);
    });
  });

  describe('wasOutputTruncated flag', () => {
    /** Stream the tool calls, then an empty candidate finishing with `finishReason`. */
    const runCallsThenFinish = (finishReason: string, ...calls: object[]) =>
      run(
        [callsChunk(...calls), cand([], { finishReason })],
        [{ text: 'Test prompt' }],
      );

    it('should set wasOutputTruncated=true on pending tool calls when finishReason is MAX_TOKENS', async () => {
      await runCallsThenFinish('MAX_TOKENS', {
        name: 'write_file',
        args: { file_path: '/test.txt', content: 'hello' },
      });

      expect(turn.pendingToolCalls).toHaveLength(1);
      expect(turn.pendingToolCalls[0].wasOutputTruncated).toBe(true);
      expect(turn.pendingToolCalls[0].name).toBe('write_file');
    });

    it('should NOT set wasOutputTruncated when finishReason is STOP', async () => {
      await runCallsThenFinish('STOP', {
        name: 'read_file',
        args: { file_path: '/test.txt' },
      });

      expect(turn.pendingToolCalls).toHaveLength(1);
      expect(turn.pendingToolCalls[0].wasOutputTruncated).toBeUndefined();
    });

    // #16417: alongside the flag, the turn records the budget numbers — the
    // used tokens from the response's own usageMetadata and the limit from
    // the send layer — so the scheduler's rejection can name them.
    // usageMetadata must be at the response root (not inside candidates[0])
    // because that is where turn.ts reads it.
    it('records the output budget alongside the truncation mark (#16417)', async () => {
      // Wire a chat that returns a limit, so the budget actually lands.
      const budgetTurn = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          getHistory: mockGetHistory,
          getHistoryLength: mockGetHistoryLength,
          getHistoryTailShallow: mockGetHistoryTailShallow,
          maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
          getLastRequestMaxOutputTokens: () => 8192,
        } as unknown as LlmChat,
        'prompt-budget',
      );
      mockSendMessageStream.mockResolvedValue(
        streamOf(
          chunk({
            functionCalls: [
              {
                name: 'write_file',
                args: { file_path: '/big.txt', content: 'x'.repeat(50_000) },
              },
            ],
          }),
          chunk({
            candidates: [
              { content: { parts: [] }, finishReason: 'MAX_TOKENS' },
            ],
            usageMetadata: { totalTokenCount: 9216, promptTokenCount: 1024 },
          }),
        ),
      );
      await collect(
        budgetTurn.run(
          'test-model',
          [{ text: 'Test' }],
          new AbortController().signal,
        ),
      );

      const tc = budgetTurn.pendingToolCalls[0];
      expect(tc.wasOutputTruncated).toBe(true);
      // total − prompt = 9216 − 1024 = 8192 (see R1: includes reasoning)
      expect(tc.outputBudgetAtTruncation).toEqual({
        usedTokens: 8192,
        limitTokens: 8192,
      });
    });

    // M13: the total − prompt preference over candidatesTokenCount is
    // unpinned — when a provider reports both (Gemini-style with separate
    // reasoning tokens in thoughtsTokenCount), the subtraction includes
    // reasoning that a bare candidates count omits. Pin that the
    // subtraction wins when the two disagree.
    it('prefers total − prompt over candidatesTokenCount when both are reported (#16417 M13)', async () => {
      const budgetTurn = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          getHistory: mockGetHistory,
          getHistoryLength: mockGetHistoryLength,
          getHistoryTailShallow: mockGetHistoryTailShallow,
          maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
          getLastRequestMaxOutputTokens: () => 8_192,
        } as unknown as LlmChat,
        'prompt-budget-prefer-subtraction',
      );
      // total − prompt = 9200 − 1000 = 8200, but candidates = 1000 (the
      // bare output count without reasoning). The subtraction must win.
      mockSendMessageStream.mockResolvedValue(
        streamOf(
          chunk({
            functionCalls: [
              {
                name: 'write_file',
                args: { file_path: '/big.txt', content: 'x'.repeat(50_000) },
              },
            ],
          }),
          chunk({
            candidates: [
              { content: { parts: [] }, finishReason: 'MAX_TOKENS' },
            ],
            usageMetadata: {
              totalTokenCount: 9_200,
              promptTokenCount: 1_000,
              candidatesTokenCount: 1_000,
            },
          }),
        ),
      );
      await collect(
        budgetTurn.run(
          'test-model',
          [{ text: 'Test' }],
          new AbortController().signal,
        ),
      );

      const tc = budgetTurn.pendingToolCalls[0];
      expect(tc.wasOutputTruncated).toBe(true);
      // 9200 − 1000 = 8200 (reasoning-inclusive), NOT 1000 (bare candidates).
      expect(tc.outputBudgetAtTruncation).toEqual({
        usedTokens: 8_200,
        limitTokens: 8_192,
      });
    });

    it('falls back to candidatesTokenCount when total or prompt is missing (#16417 R1)', async () => {
      const budgetTurn = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          getHistory: mockGetHistory,
          getHistoryLength: mockGetHistoryLength,
          getHistoryTailShallow: mockGetHistoryTailShallow,
          maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
          getLastRequestMaxOutputTokens: () => 4096,
        } as unknown as LlmChat,
        'prompt-budget-fallback',
      );
      mockSendMessageStream.mockResolvedValue(
        streamOf(
          chunk({
            functionCalls: [
              {
                name: 'write_file',
                args: { file_path: '/x.txt', content: 'y' },
              },
            ],
          }),
          chunk({
            candidates: [
              { content: { parts: [] }, finishReason: 'MAX_TOKENS' },
            ],
            usageMetadata: { candidatesTokenCount: 3500 },
          }),
        ),
      );
      await collect(
        budgetTurn.run(
          'test-model',
          [{ text: 'Test' }],
          new AbortController().signal,
        ),
      );

      expect(budgetTurn.pendingToolCalls[0].outputBudgetAtTruncation).toEqual({
        usedTokens: 3500,
        limitTokens: 4096,
      });
    });

    // R4-1: a MAX_TOKENS cut always consumed output tokens, so a zero or
    // non-finite candidatesTokenCount is a coerced/missing value — the
    // fallback must refuse to certify "used 0 of the N-token limit".
    it('leaves the budget unset when candidatesTokenCount is zero-coerced (#16417 R4-1)', async () => {
      const budgetTurn = new Turn(
        {
          sendMessageStream: mockSendMessageStream,
          getHistory: mockGetHistory,
          getHistoryLength: mockGetHistoryLength,
          getHistoryTailShallow: mockGetHistoryTailShallow,
          maybeIncludeSchemaDepthContext: mockMaybeIncludeSchemaDepthContext,
          getLastRequestMaxOutputTokens: () => 4096,
        } as unknown as LlmChat,
        'prompt-budget-zero-coerced',
      );
      mockSendMessageStream.mockResolvedValue(
        streamOf(
          chunk({
            functionCalls: [
              {
                name: 'write_file',
                args: { file_path: '/x.txt', content: 'y' },
              },
            ],
          }),
          chunk({
            candidates: [
              { content: { parts: [] }, finishReason: 'MAX_TOKENS' },
            ],
            // OpenAI converters stamp every count with `|| 0` when the
            // usage payload is missing.
            usageMetadata: {
              totalTokenCount: 0,
              promptTokenCount: 0,
              candidatesTokenCount: 0,
            },
          }),
        ),
      );
      await collect(
        budgetTurn.run(
          'test-model',
          [{ text: 'Test' }],
          new AbortController().signal,
        ),
      );

      const tc = budgetTurn.pendingToolCalls[0];
      expect(tc.wasOutputTruncated).toBe(true);
      expect(tc.outputBudgetAtTruncation).toBeUndefined();
    });

    it('leaves the budget unset when the chat lacks the getter (#16417)', async () => {
      await runCallsThenFinish('MAX_TOKENS', {
        name: 'write_file',
        args: { file_path: '/test.txt', content: 'hello' },
      });

      const tc = turn.pendingToolCalls[0];
      expect(tc.wasOutputTruncated).toBe(true);
      expect(tc.outputBudgetAtTruncation).toBeUndefined();
    });

    it('should handle multiple pending tool calls with MAX_TOKENS', async () => {
      await runCallsThenFinish(
        'MAX_TOKENS',
        {
          name: 'write_file',
          args: { file_path: '/test1.txt', content: 'content1' },
        },
        {
          name: 'edit',
          args: { file_path: '/test2.txt', original_text: 'old' },
        },
      );

      expect(turn.pendingToolCalls).toHaveLength(2);
      expect(turn.pendingToolCalls[0].wasOutputTruncated).toBe(true);
      expect(turn.pendingToolCalls[1].wasOutputTruncated).toBe(true);
    });

    // The main-session producer of `hadIncompleteArguments` (#12970): the
    // marker — not the finish-reason diagnosis — must arm the scheduler's
    // data-loss guard when the turn was not token-truncated. The finish must
    // be STOP: under MAX_TOKENS `wasOutputTruncated` is set on every pending
    // call and could not distinguish the marker from the truncation flag.
    it('should set hadIncompleteArguments on tool calls whose arguments arrived incomplete', async () => {
      const markedCall = {
        name: 'write_file',
        args: { file_path: '/test.txt', content: 'half-written' },
      };
      // A clean sibling in the same response pins the per-call quantifier:
      // the marker must land on the marked call only — a response-wide
      // `functionCalls.some(...)` read would flag the complete call too, and
      // the scheduler would then reject a well-formed Edit as malformed.
      const cleanCall = {
        name: 'write_file',
        args: { file_path: '/other.txt', content: 'complete' },
      };
      // Mark the same object reference that goes on the stream — the marker
      // is a non-enumerable symbol and does not survive a rebuild.
      markToolCallArgumentsIncomplete([{ functionCall: markedCall }]);
      const mockResponseStream = (async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: {
            functionCalls: [markedCall, cleanCall],
          } as unknown as GenerateContentResponse,
        };
        yield {
          type: StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [] },
              },
            ],
          } as unknown as GenerateContentResponse,
        };
      })();
      mockSendMessageStream.mockResolvedValue(mockResponseStream);

      const reqParts: Part[] = [{ text: 'Test prompt' }];
      const events = [];
      for await (const event of turn.run(
        'test-model',
        reqParts,
        new AbortController().signal,
      )) {
        events.push(event);
      }

      const toolCallEvents = events.filter(
        (event): event is ServerLlmToolCallRequestEvent =>
          event.type === LlmEventType.ToolCallRequest,
      );
      expect(toolCallEvents).toHaveLength(2);
      expect(toolCallEvents[0].value.hadIncompleteArguments).toBe(true);
      expect(toolCallEvents[0].value.wasOutputTruncated).toBeUndefined();
      expect(toolCallEvents[1].value).not.toHaveProperty(
        'hadIncompleteArguments',
      );
      expect(turn.pendingToolCalls).toHaveLength(2);
      expect(turn.pendingToolCalls[0].hadIncompleteArguments).toBe(true);
      expect(turn.pendingToolCalls[0].wasOutputTruncated).toBeUndefined();
      expect(turn.pendingToolCalls[1]).not.toHaveProperty(
        'hadIncompleteArguments',
      );
    });

    it('should set hadCompleteArguments on marked complete calls alongside truncation', async () => {
      const completeCall = {
        name: 'structured_output',
        args: {},
      };
      markToolCallArgumentsComplete([{ functionCall: completeCall }]);
      const mockResponseStream = (async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: {
            functionCalls: [completeCall],
          } as unknown as GenerateContentResponse,
        };
        yield {
          type: StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                finishReason: 'MAX_TOKENS',
                content: { parts: [] },
              },
            ],
          } as unknown as GenerateContentResponse,
        };
      })();
      mockSendMessageStream.mockResolvedValue(mockResponseStream);

      const events = [];
      for await (const event of turn.run(
        'test-model',
        [{ text: 'Test prompt' }],
        new AbortController().signal,
      )) {
        events.push(event);
      }

      const toolCallEvent = events.find(
        (event): event is ServerLlmToolCallRequestEvent =>
          event.type === LlmEventType.ToolCallRequest,
      );
      expect(toolCallEvent?.value.hadCompleteArguments).toBe(true);
      expect(toolCallEvent?.value.wasOutputTruncated).toBe(true);
      expect(turn.pendingToolCalls[0]?.hadCompleteArguments).toBe(true);
      expect(turn.pendingToolCalls[0]?.wasOutputTruncated).toBe(true);
    });

    it('should NOT set hadIncompleteArguments on unmarked tool calls', async () => {
      const mockResponseStream = (async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: {
            functionCalls: [
              {
                name: 'write_file',
                args: { file_path: '/test.txt', content: 'complete' },
              },
            ],
          } as unknown as GenerateContentResponse,
        };
        yield {
          type: StreamEventType.CHUNK,
          value: {
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [] },
              },
            ],
          } as unknown as GenerateContentResponse,
        };
      })();
      mockSendMessageStream.mockResolvedValue(mockResponseStream);

      const reqParts: Part[] = [{ text: 'Test prompt' }];
      const events = [];
      for await (const event of turn.run(
        'test-model',
        reqParts,
        new AbortController().signal,
      )) {
        events.push(event);
      }

      const toolCallEvent = events.find(
        (event): event is ServerLlmToolCallRequestEvent =>
          event.type === LlmEventType.ToolCallRequest,
      );
      expect(toolCallEvent).toBeDefined();
      expect(toolCallEvent!.value).not.toHaveProperty('hadIncompleteArguments');
      expect(turn.pendingToolCalls).toHaveLength(1);
      expect(turn.pendingToolCalls[0]).not.toHaveProperty(
        'hadIncompleteArguments',
      );
    });
  });
});
