/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Keep this import first so its mocks are registered before importing core.
import {
  createNonInteractiveCliTestFixture,
  createStreamFromEvents,
  setupMetricsMock,
  useSharedLoopWithModToolHooks,
} from './non-interactive-cli.test-support.js';

import type { Config, ServerLlmStreamEvent } from '@qwen-code/qwen-code-core';
import type { CLIMessage } from './nonInteractive/types.js';
import {
  LlmEventType,
  OutputFormat,
  SendMessageType,
  ToolErrorType,
  ToolNames,
} from '@qwen-code/qwen-code-core';
import { FinishReason } from '@google/genai';
import type { LlmChat } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { Turn } from '@qwen-code/qwen-code-core/core/turn.js';
import { EventEmitter } from 'node:events';
import { runNonInteractive } from './nonInteractiveCli.js';
import { vi, type Mock, type MockInstance } from 'vitest';
import type { LoadedSettings } from './config/settings.js';
import { StreamJsonOutputAdapter } from './nonInteractive/io/StreamJsonOutputAdapter.js';

describe('headless output truncation', () => {
  let mockConfig: Config;
  let mockSettings: LoadedSettings;
  let mockMonitorRegistry: {
    setNotificationCallback: ReturnType<typeof vi.fn>;
    setRegisterCallback: ReturnType<typeof vi.fn>;
    getRunning: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    abortAll: ReturnType<typeof vi.fn>;
  };
  let mockCoreExecuteToolCall: Mock;
  let processStdoutSpy: MockInstance;
  let processStderrSpy: MockInstance;
  let mockLlmClient: {
    sendMessageStream: Mock;
    admitUserPrompt: Mock;
    getChatRecordingService: Mock;
    getChat: Mock;
    stripOrphanedUserEntriesFromHistory: Mock;
    getHistoryToolCallFingerprints: Mock;
    consumePendingMemoryTaskPromises: Mock;
    getPendingMemoryTaskPromises: Mock;
    removePendingMemoryTaskPromises: Mock;
    recordCompletedToolCall: Mock;
    addHistory: Mock;
  };
  let mockGetDebugResponses: Mock;

  beforeEach(async () => {
    ({
      mockConfig,
      mockSettings,
      mockMonitorRegistry,
      mockCoreExecuteToolCall,
      processStdoutSpy,
      processStderrSpy,
      mockLlmClient,
      mockGetDebugResponses,
    } = await createNonInteractiveCliTestFixture());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const armMonitorNotification = () => {
    const notificationXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>running</status>\n' +
      '<summary>Monitor emitted event #1.</summary>\n' +
      '<result>ready</result>\n' +
      '</task-notification>';
    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      if (!cb) return;
      cb('Monitor "logs" event #1: ready', notificationXml, {
        monitorId: 'mon_1',
        toolUseId: 'tool_mon_1',
        status: 'running',
        eventCount: 1,
      });
    });
  };

  it.each([OutputFormat.TEXT, OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'reports exhausted output-token recovery in %s mode',
    async (format) => {
      setupMetricsMock();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      const turn = new Turn({} as LlmChat, 'truncated');
      turn.finishReason = FinishReason.MAX_TOKENS;
      if (format === OutputFormat.TEXT) {
        mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
          cb?.('Monitor update', 'Monitor event', {
            monitorId: 'mon-partial',
            status: 'running',
            eventCount: 1,
          });
        });
      }
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents(
          [
            {
              type: LlmEventType.Content,
              value:
                format === OutputFormat.TEXT
                  ? '\x1b[31mPartial\x1b[0m \u202eanswer'
                  : 'Partial answer',
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.MAX_TOKENS,
                usageMetadata: undefined,
              },
            },
          ],
          turn,
        ),
      );

      if (format === OutputFormat.TEXT) {
        mockLlmClient.sendMessageStream.mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Monitor reply' },
          ]),
        );
      }

      await expect(
        runNonInteractive(mockConfig, mockSettings, 'test', 'truncated'),
      ).resolves.toBe(1);

      const message = 'Response truncated due to token limits.';
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(
        format === OutputFormat.TEXT ? 2 : 1,
      );
      if (format === OutputFormat.TEXT) {
        expect(processStderrSpy).toHaveBeenCalledWith(`${message}\n`);
        expect(processStdoutSpy.mock.calls).toEqual([
          ['\\u001b[31mPartial\\u001b[0m answer\n'],
          ['Monitor reply\n'],
        ]);
      } else {
        const frames = processStdoutSpy.mock.calls.flatMap(
          ([chunk]) => JSON.parse(String(chunk)) as CLIMessage | CLIMessage[],
        );
        expect(frames).toContainEqual(
          expect.objectContaining({
            type: 'assistant',
            message: expect.objectContaining({
              content: expect.arrayContaining([
                { type: 'text', text: 'Partial answer' },
              ]),
            }),
          }),
        );
        expect(frames.filter((frame) => frame.type === 'result')).toMatchObject(
          [
            {
              subtype: 'error_during_execution',
              is_error: true,
              terminal_reason: 'max_tokens',
              error: { message },
            },
          ],
        );
      }
    },
  );

  it.each([
    [FinishReason.STOP, FinishReason.MAX_TOKENS, 1],
    [FinishReason.MAX_TOKENS, FinishReason.STOP, 0],
    [FinishReason.MAX_TOKENS, FinishReason.MAX_TOKENS, 1],
  ] as const)(
    'uses the teammate-triggered final answer for truncation (first=%s, final=%s, exit=%s)',
    async (initial, final, expected) => {
      setupMetricsMock();
      let onLeaderMessage: ((message: string) => void) | null = null;
      const teamManager = {
        setLeaderMessageCallback: vi.fn(
          (callback: ((message: string) => void) | null) => {
            onLeaderMessage = callback;
          },
        ),
        getEventEmitter: () => new EventEmitter(),
        hasActiveTeammates: () => false,
        drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(mockConfig.getTeamManager).mockReturnValue(
        teamManager as never,
      );
      const stream = (reason: FinishReason, text: string) => {
        const turn = new Turn({} as LlmChat, 'teammate-final-answer');
        turn.finishReason = reason;
        return createStreamFromEvents(
          [
            { type: LlmEventType.Content, value: text },
            {
              type: LlmEventType.Finished,
              value: { reason, usageMetadata: undefined },
            },
          ],
          turn,
        );
      };
      mockLlmClient.sendMessageStream
        .mockImplementationOnce(() => {
          onLeaderMessage?.('The teammate finished the delegated task.');
          return stream(initial, 'Initial answer');
        })
        .mockImplementationOnce(() => stream(final, 'Final leader answer'));

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Summarize the delegated work',
        'teammate-final-answer',
      );
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(mockLlmClient.sendMessageStream.mock.calls[1]?.[3]).toMatchObject({
        type: SendMessageType.Teammate,
      });
      expect(processStdoutSpy.mock.calls).toEqual([
        ...(initial === FinishReason.STOP ? [['Initial answer\n']] : []),
        ['Final leader answer\n'],
      ]);
      expect(exitCode).toBe(expected);
    },
  );

  it.each([false, true])(
    'sends one truncation result through a reusable adapter and can accept another prompt (continue=%s)',
    async (continueInterrupted) => {
      setupMetricsMock();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      const adapter = new StreamJsonOutputAdapter(mockConfig, false);
      if (continueInterrupted) {
        mockLlmClient.getChat.mockReturnValue({
          getDebugResponses: mockGetDebugResponses,
          getHistoryShallow: vi.fn().mockReturnValue([]),
          getHistory: vi
            .fn()
            .mockReturnValue([
              { role: 'user', parts: [{ text: 'Try again' }] },
            ]),
        });
      }
      const truncated = new Turn({} as LlmChat, 'session-truncated');
      truncated.finishReason = FinishReason.MAX_TOKENS;
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents(
            [{ type: LlmEventType.Content, value: 'Partial' }],
            truncated,
          ),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Complete' },
          ]),
        );

      const first = await runNonInteractive(
        mockConfig,
        mockSettings,
        continueInterrupted ? '' : 'Try a prompt',
        'session-truncated',
        { adapter, continueInterrupted },
      );
      if (continueInterrupted) {
        expect(mockLlmClient.sendMessageStream.mock.calls[0]?.[0]).toEqual([
          { text: 'Try again' },
        ]);
        expect(
          mockLlmClient.sendMessageStream.mock.calls[0]?.[3],
        ).toMatchObject({ type: SendMessageType.Retry });
      }
      const second = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Send another prompt',
        'session-next',
        { adapter },
      );

      const results = processStdoutSpy.mock.calls
        .flatMap(([chunk]) => JSON.parse(String(chunk)) as CLIMessage)
        .filter((message) => message.type === 'result');
      expect(results).toEqual([
        expect.objectContaining({
          subtype: 'error_during_execution',
          is_error: true,
          terminal_reason: 'max_tokens',
          error: { message: 'Response truncated due to token limits.' },
        }),
        expect.objectContaining({
          subtype: 'success',
          is_error: false,
          result: 'Complete',
        }),
      ]);
      expect([first, second]).toEqual([1, 0]);
    },
  );

  it.each([
    [OutputFormat.TEXT, undefined, false],
    [OutputFormat.STREAM_JSON, undefined, false],
    [OutputFormat.TEXT, '', false],
    [OutputFormat.STREAM_JSON, '', false],
    [OutputFormat.STREAM_JSON, 'Complete reply.', false],
    [OutputFormat.STREAM_JSON, 'Partial reply.', true],
  ] as const)(
    'handles a truncated monitor reply in %s with follow-up %j',
    async (format, followUp, truncateLast) => {
      (mockConfig.getOutputFormat as Mock).mockReturnValue(format);
      (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
      setupMetricsMock();

      const writes: string[] = [];
      processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
        if (typeof chunk === 'string') {
          writes.push(chunk);
        } else {
          writes.push(Buffer.from(chunk).toString('utf8'));
        }
        return true;
      });

      const notificationXml =
        '<task-notification>\n' +
        '<task-id>mon_1</task-id>\n' +
        '<kind>monitor</kind>\n' +
        '<status>running</status>\n' +
        '<summary>Monitor emitted event #1.</summary>\n' +
        '<result>ready</result>\n' +
        '</task-notification>';
      const cancelledXml =
        '<task-notification>\n' +
        '<task-id>mon_1</task-id>\n' +
        '<kind>monitor</kind>\n' +
        '<status>cancelled</status>\n' +
        '<summary>Monitor was cancelled.</summary>\n' +
        '</task-notification>';
      let monitorNotificationCallback:
        | ((
            displayText: string,
            modelText: string,
            meta: {
              monitorId: string;
              toolUseId?: string;
              status: 'running' | 'completed' | 'failed' | 'cancelled';
              eventCount: number;
            },
          ) => void)
        | undefined;

      mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
        monitorNotificationCallback = cb ?? undefined;
        if (!cb) {
          return;
        }
        cb('Monitor "logs" event #1: ready', notificationXml, {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'running',
          eventCount: 1,
        });
        if (followUp !== undefined) {
          cb('Next event', notificationXml, {
            monitorId: 'mon_2',
            status: 'running',
            eventCount: 1,
            todoWorkChainId: 'separate-batch',
          });
        }
      });
      mockMonitorRegistry.abortAll.mockImplementation(() => {
        monitorNotificationCallback?.(
          'Monitor "logs" was cancelled.',
          cancelledXml,
          {
            monitorId: 'mon_1',
            toolUseId: 'tool_mon_1',
            status: 'cancelled',
            eventCount: 1,
          },
        );
      });

      const notificationTurn = new Turn(
        {} as LlmChat,
        'prompt-monitor/automatic/2',
      );
      notificationTurn.finishReason = truncateLast
        ? FinishReason.STOP
        : FinishReason.MAX_TOKENS;
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Monitor launched.' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 2 },
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents(
            [
              { type: LlmEventType.Content, value: 'Observed.' },
              {
                type: LlmEventType.Finished,
                value: {
                  reason: notificationTurn.finishReason,
                  usageMetadata: { totalTokenCount: 1 },
                },
              },
            ],
            notificationTurn,
          ),
        );
      if (followUp !== undefined) {
        const turn = new Turn({} as LlmChat, 'prompt-monitor/automatic/3');
        turn.finishReason = truncateLast
          ? FinishReason.MAX_TOKENS
          : FinishReason.STOP;
        const events: ServerLlmStreamEvent[] = [];
        if (followUp)
          events.push({ type: LlmEventType.Content, value: followUp });
        events.push({
          type: LlmEventType.Finished,
          value: { reason: turn.finishReason, usageMetadata: undefined },
        });
        mockLlmClient.sendMessageStream.mockReturnValueOnce(
          createStreamFromEvents(events, turn),
        );
      }

      await expect(
        runNonInteractive(
          mockConfig,
          mockSettings,
          'Watch the logs',
          'prompt-monitor',
        ),
      ).resolves.toBe(0);

      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(
        followUp === undefined ? 2 : 3,
      );
      expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
        2,
        [{ text: notificationXml }],
        expect.any(AbortSignal),
        'prompt-monitor/automatic/2',
        {
          type: SendMessageType.Notification,
          modelOverride: undefined,
          notificationDisplayText: 'Monitor "logs" event #1: ready',
        },
      );

      if (format === OutputFormat.TEXT) {
        expect(writes).toEqual(['Monitor launched.\n']);
        expect(mockMonitorRegistry.abortAll).toHaveBeenCalledTimes(1);
        return;
      }
      const envelopes = writes
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));
      expect(
        envelopes.some(
          (env) =>
            env.type === 'system' &&
            env.subtype === 'task_notification' &&
            env.data?.task_id === 'mon_1',
        ),
      ).toBe(true);
      const cancelledNotificationIndex = envelopes.findIndex(
        (env) =>
          env.type === 'system' &&
          env.subtype === 'task_notification' &&
          env.data?.task_id === 'mon_1' &&
          env.data?.status === 'cancelled',
      );
      const resultIndex = envelopes.findIndex((env) => env.type === 'result');
      expect(cancelledNotificationIndex).toBeGreaterThanOrEqual(0);
      expect(resultIndex).toBeGreaterThan(cancelledNotificationIndex);
      expect(mockMonitorRegistry.abortAll).toHaveBeenCalledTimes(1);
      expect(envelopes.at(-1)).toMatchObject({
        type: 'result',
        is_error: false,
        terminal_reason: 'completed',
        result: truncateLast ? 'Observed.' : followUp || 'Monitor launched.',
      });
    },
  );

  it('does not fail a standalone notification when its reply is truncated', async () => {
    setupMetricsMock();
    const turn = new Turn({} as LlmChat, 'notification-truncated');
    turn.finishReason = FinishReason.MAX_TOKENS;
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents(
        [{ type: LlmEventType.Content, value: 'Partial notification reply' }],
        turn,
      ),
    );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Monitor update',
        'notification-truncated',
        { sendMessageType: SendMessageType.Notification },
      ),
    ).resolves.toBe(0);
    const options = mockLlmClient.sendMessageStream.mock.calls[0]?.[3];
    expect(options).toMatchObject({ type: SendMessageType.Notification });
    expect(processStderrSpy).not.toHaveBeenCalledWith(
      'Response truncated due to token limits.\n',
    );
  });

  it('reports output truncation when a post-tool hook ends the round', async () => {
    useSharedLoopWithModToolHooks();
    setupMetricsMock();
    const turn = new Turn({} as LlmChat, 'prompt-truncated-hook');
    turn.finishReason = FinishReason.MAX_TOKENS;
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'tool result' }],
      hookStopReason: 'stop after this tool',
    });
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents(
        [
          {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'truncated-hook-tool',
              name: 'read_file',
              args: { file_path: 'input.txt' },
              isClientInitiated: false,
              prompt_id: 'prompt-truncated-hook',
              wasOutputTruncated: true,
            },
          },
          {
            type: LlmEventType.Finished,
            value: {
              reason: FinishReason.MAX_TOKENS,
              usageMetadata: undefined,
            },
          },
        ],
        turn,
      ),
    );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Read the input',
        'prompt-truncated-hook',
      ),
    ).resolves.toBe(1);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    expect(processStderrSpy).toHaveBeenCalledWith(
      'Response truncated due to token limits.\n',
    );
  });

  it.each([OutputFormat.TEXT, OutputFormat.JSON])(
    'reports truncation instead of missing structured output in %s mode',
    async (format) => {
      setupMetricsMock();
      vi.mocked(mockConfig.getJsonSchema).mockReturnValue({ type: 'object' });
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      const turn = new Turn({} as LlmChat, 'truncated-with-schema');
      turn.finishReason = FinishReason.MAX_TOKENS;
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents(
          [{ type: LlmEventType.Content, value: 'Partial prose' }],
          turn,
        ),
      );

      await expect(
        runNonInteractive(
          mockConfig,
          mockSettings,
          'test',
          'truncated-with-schema',
        ),
      ).resolves.toBe(1);

      const message = 'Response truncated due to token limits.';
      if (format === OutputFormat.TEXT) {
        expect(processStdoutSpy).not.toHaveBeenCalled();
        expect(processStderrSpy).toHaveBeenCalledWith(message + '\n');
      } else {
        const frames = JSON.parse(
          String(processStdoutSpy.mock.calls.at(-1)?.[0]),
        );
        expect(frames.at(-1)).toMatchObject({
          type: 'result',
          is_error: true,
          error: { message },
        });
        expect(frames.at(-1)).not.toHaveProperty('structured_result');
      }
    },
  );

  it('reports truncation when structured_output succeeds in the truncated foreground round', async () => {
    useSharedLoopWithModToolHooks();
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    });
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    const turn = new Turn({} as LlmChat, 'prompt-structured-truncated');
    turn.finishReason = FinishReason.MAX_TOKENS;
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'ok' }],
    });
    mockLlmClient.sendMessageStream.mockImplementationOnce(
      (_parts, _signal, _id, options) => {
        options.onPromptAdmitted();
        return createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-structured-truncated',
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: 'valid payload' },
                isClientInitiated: false,
                prompt_id: 'prompt-structured-truncated',
                wasOutputTruncated: true,
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.MAX_TOKENS,
                usageMetadata: undefined,
              },
            },
          ],
          turn,
        );
      },
    );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-structured-truncated',
      ),
    ).resolves.toBe(1);

    expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    const frames = processStdoutSpy.mock.calls.flatMap(
      ([chunk]) => JSON.parse(String(chunk)) as CLIMessage[],
    );
    const results = frames.filter((frame) => frame.type === 'result');
    expect(results).toMatchObject([
      {
        is_error: true,
        subtype: 'error_during_execution',
        terminal_reason: 'max_tokens',
        error: { message: 'Response truncated due to token limits.' },
      },
    ]);
    expect(results[0]).not.toHaveProperty('structured_result');
  });

  it('emits the max_tokens envelope when a truncated structured_output rejection is not recovered', async () => {
    useSharedLoopWithModToolHooks();
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    });
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    const turn = new Turn(
      {} as LlmChat,
      'prompt-structured-rejected-truncated',
    );
    turn.finishReason = FinishReason.MAX_TOKENS;
    const retryTurn = new Turn(
      {} as LlmChat,
      'prompt-structured-rejected-truncated',
    );
    retryTurn.finishReason = FinishReason.STOP;
    mockCoreExecuteToolCall.mockResolvedValueOnce({
      error: new Error(
        'Your previous response was truncated due to max_tokens limit',
      ),
      errorType: ToolErrorType.OUTPUT_TRUNCATED,
      resultDisplay: 'truncated structured output rejected',
      responseParts: [
        {
          functionResponse: {
            id: 'tool-structured-rejected-truncated',
            name: ToolNames.STRUCTURED_OUTPUT,
            response: {
              error:
                'Your previous response was truncated due to max_tokens limit',
            },
          },
        },
      ],
    });
    mockLlmClient.sendMessageStream
      .mockImplementationOnce((_parts, _signal, _id, options) => {
        options.onPromptAdmitted();
        return createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-structured-rejected-truncated',
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: 'partial payload' },
                isClientInitiated: false,
                prompt_id: 'prompt-structured-rejected-truncated',
                wasOutputTruncated: true,
                hadIncompleteArguments: true,
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.MAX_TOKENS,
                usageMetadata: undefined,
              },
            },
          ],
          turn,
        );
      })
      .mockReturnValueOnce(
        createStreamFromEvents(
          [{ type: LlmEventType.Content, value: 'Still too large.' }],
          retryTurn,
        ),
      );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-structured-rejected-truncated',
      ),
    ).resolves.toBe(1);

    expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    const frames = processStdoutSpy.mock.calls.flatMap(
      ([chunk]) => JSON.parse(String(chunk)) as CLIMessage[],
    );
    const results = frames.filter((frame) => frame.type === 'result');
    expect(results).toMatchObject([
      {
        is_error: true,
        subtype: 'error_during_execution',
        terminal_reason: 'max_tokens',
        error: { message: 'Response truncated due to token limits.' },
      },
    ]);
    expect(results[0]).not.toHaveProperty('structured_result');
  });

  it('recovers when a retry submits a complete structured_output after a truncated rejection', async () => {
    useSharedLoopWithModToolHooks();
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    });
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    const firstTurn = new Turn({} as LlmChat, 'prompt-structured-recovery');
    firstTurn.finishReason = FinishReason.MAX_TOKENS;
    const retryTurn = new Turn({} as LlmChat, 'prompt-structured-recovery');
    retryTurn.finishReason = FinishReason.STOP;
    mockCoreExecuteToolCall
      .mockResolvedValueOnce({
        error: new Error(
          'Your previous response was truncated due to max_tokens limit',
        ),
        errorType: ToolErrorType.OUTPUT_TRUNCATED,
        resultDisplay: 'truncated structured output rejected',
        responseParts: [{ text: 'truncated structured output rejected' }],
      })
      .mockResolvedValueOnce({ responseParts: [{ text: 'ok' }] });
    mockLlmClient.sendMessageStream
      .mockImplementationOnce((_parts, _signal, _id, options) => {
        options.onPromptAdmitted();
        return createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-structured-rejected',
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: 'partial payload' },
                isClientInitiated: false,
                prompt_id: 'prompt-structured-recovery',
                wasOutputTruncated: true,
                hadIncompleteArguments: true,
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.MAX_TOKENS,
                usageMetadata: undefined,
              },
            },
          ],
          firstTurn,
        );
      })
      .mockReturnValueOnce(
        createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-structured-recovered',
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: 'recovered payload' },
                isClientInitiated: false,
                prompt_id: 'prompt-structured-recovery',
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.STOP,
                usageMetadata: undefined,
              },
            },
          ],
          retryTurn,
        ),
      );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-structured-recovery',
      ),
    ).resolves.toBe(0);

    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(2);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    const frames = processStdoutSpy.mock.calls.flatMap(
      ([chunk]) => JSON.parse(String(chunk)) as CLIMessage[],
    );
    const results = frames.filter((frame) => frame.type === 'result');
    expect(results).toMatchObject([
      {
        is_error: false,
        terminal_reason: 'completed',
        structured_result: { summary: 'recovered payload' },
      },
    ]);
  });

  it.each([
    { reason: FinishReason.STOP, drainReason: undefined, code: 0 },
    { reason: FinishReason.MAX_TOKENS, drainReason: undefined, code: 1 },
    {
      reason: FinishReason.STOP,
      drainReason: FinishReason.MAX_TOKENS,
      code: 1,
    },
  ])(
    'drain output after foreground $reason and drain $drainReason',
    async ({ reason, drainReason, code }) => {
      useSharedLoopWithModToolHooks();
      // A notification can submit structured output after the foreground
      // reply. Only a successful foreground reply can use that submission.
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
      setupMetricsMock();

      const writes: string[] = [];
      processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
        writes.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8'),
        );
        return true;
      });

      // Inject a monitor notification synchronously when the registry
      // wires up — same trick the existing notification tests use to
      // enqueue a drain item before the first turn runs.
      const notificationXml =
        '<task-notification>\n' +
        '<task-id>mon_1</task-id>\n' +
        '<kind>monitor</kind>\n' +
        '<status>running</status>\n' +
        '<summary>Monitor emitted event #1.</summary>\n' +
        '<result>ready</result>\n' +
        '</task-notification>';
      mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
        if (!cb) return;
        cb('Monitor "logs" event #1: ready', notificationXml, {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'running',
          eventCount: 1,
        });
      });

      const drainStructuredArgs = { summary: 'drain-captured' };
      const drainStructuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-drain-structured',
          name: 'structured_output',
          args: drainStructuredArgs,
          isClientInitiated: false,
          prompt_id: 'prompt-drain-struct',
        },
      };

      // First turn: plain text, no tool calls — drains into the queue.
      // Drain turn: model invokes structured_output as the reply to the
      // notification.
      const foregroundTurn = new Turn({} as LlmChat, 'prompt-drain-struct');
      foregroundTurn.finishReason = reason;
      const drainEvents: ServerLlmStreamEvent[] = [drainStructuredCall];
      const drainTurn = new Turn({} as LlmChat, 'prompt-drain-struct');
      if (drainReason) {
        drainTurn.finishReason = drainReason;
        drainEvents.push({
          type: LlmEventType.Finished,
          value: {
            reason: drainReason,
            usageMetadata: undefined,
          },
        });
      }
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents(
            [
              { type: LlmEventType.Content, value: 'Monitor launched.' },
              {
                type: LlmEventType.Finished,
                value: {
                  reason,
                  usageMetadata: { totalTokenCount: 2 },
                },
              },
            ],
            foregroundTurn,
          ),
        )
        .mockReturnValueOnce(
          drainReason
            ? createStreamFromEvents(drainEvents, drainTurn)
            : createStreamFromEvents([drainStructuredCall]),
        );

      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'ok' }],
      });

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Watch the logs',
        'prompt-drain-struct',
      );

      expect(exitCode).toBe(code);

      // Two stream calls: main + drain reply. structured_output executed
      // exactly once (during drain).
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
      const drainCallArg = mockCoreExecuteToolCall.mock.calls[0][1] as {
        name: string;
      };
      expect(drainCallArg.name).toBe('structured_output');

      const events = writes
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));
      const results = events.filter(
        (m: unknown) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string }).type === 'result',
      );
      expect(results).toHaveLength(1);
      const [result] = results;
      if (code === 1) {
        expect(result).toMatchObject({
          is_error: true,
          subtype: 'error_during_execution',
          terminal_reason: 'max_tokens',
          error: { message: 'Response truncated due to token limits.' },
        });
        expect(result.structured_result).toBeUndefined();
      } else {
        expect(result.is_error).toBe(false);
        expect(result.structured_result).toEqual(drainStructuredArgs);
      }
    },
  );

  it('keeps the max_tokens envelope when a drain truncated rejection is not recovered', async () => {
    useSharedLoopWithModToolHooks();
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    });
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    vi.mocked(mockConfig.getIncludePartialMessages).mockReturnValue(false);
    setupMetricsMock();
    armMonitorNotification();
    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      writes.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      );
      return true;
    });
    const foregroundTurn = new Turn({} as LlmChat, 'prompt-drain-rejected');
    foregroundTurn.finishReason = FinishReason.STOP;
    const truncatedTurn = new Turn({} as LlmChat, 'prompt-drain-rejected');
    truncatedTurn.finishReason = FinishReason.MAX_TOKENS;
    const retryTurn = new Turn({} as LlmChat, 'prompt-drain-rejected');
    retryTurn.finishReason = FinishReason.STOP;
    mockCoreExecuteToolCall.mockResolvedValueOnce({
      error: new Error(
        'Your previous response was truncated due to max_tokens limit',
      ),
      errorType: ToolErrorType.OUTPUT_TRUNCATED,
      resultDisplay: 'truncated structured output rejected',
      responseParts: [{ text: 'truncated structured output rejected' }],
    });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents(
          [
            { type: LlmEventType.Content, value: 'Monitor launched.' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.STOP,
                usageMetadata: { totalTokenCount: 2 },
              },
            },
          ],
          foregroundTurn,
        ),
      )
      .mockReturnValueOnce(
        createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-drain-rejected',
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: 'partial payload' },
                isClientInitiated: false,
                prompt_id: 'prompt-drain-rejected',
                wasOutputTruncated: true,
                hadIncompleteArguments: true,
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.MAX_TOKENS,
                usageMetadata: undefined,
              },
            },
          ],
          truncatedTurn,
        ),
      )
      .mockReturnValueOnce(
        createStreamFromEvents(
          [
            {
              type: LlmEventType.Content,
              value: 'Retry produced plain text.',
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.STOP,
                usageMetadata: undefined,
              },
            },
          ],
          retryTurn,
        ),
      );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Watch the logs',
        'prompt-drain-rejected',
      ),
    ).resolves.toBe(1);

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
    const events = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    const results = events.filter(
      (m: unknown) =>
        typeof m === 'object' &&
        m !== null &&
        (m as { type?: string }).type === 'result',
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      is_error: true,
      subtype: 'error_during_execution',
      terminal_reason: 'max_tokens',
      error: { message: 'Response truncated due to token limits.' },
    });
    expect(results[0].structured_result).toBeUndefined();
  });

  it('recovers when a drain retry submits a complete structured_output after a truncated rejection', async () => {
    useSharedLoopWithModToolHooks();
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    });
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    vi.mocked(mockConfig.getIncludePartialMessages).mockReturnValue(false);
    setupMetricsMock();
    armMonitorNotification();
    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      writes.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      );
      return true;
    });
    const foregroundTurn = new Turn({} as LlmChat, 'prompt-drain-recovery');
    foregroundTurn.finishReason = FinishReason.STOP;
    const truncatedTurn = new Turn({} as LlmChat, 'prompt-drain-recovery');
    truncatedTurn.finishReason = FinishReason.MAX_TOKENS;
    const recoveredTurn = new Turn({} as LlmChat, 'prompt-drain-recovery');
    recoveredTurn.finishReason = FinishReason.STOP;
    mockCoreExecuteToolCall
      .mockResolvedValueOnce({
        error: new Error(
          'Your previous response was truncated due to max_tokens limit',
        ),
        errorType: ToolErrorType.OUTPUT_TRUNCATED,
        resultDisplay: 'truncated structured output rejected',
        responseParts: [{ text: 'truncated structured output rejected' }],
      })
      .mockResolvedValueOnce({ responseParts: [{ text: 'ok' }] });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents(
          [
            { type: LlmEventType.Content, value: 'Monitor launched.' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.STOP,
                usageMetadata: { totalTokenCount: 2 },
              },
            },
          ],
          foregroundTurn,
        ),
      )
      .mockReturnValueOnce(
        createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-drain-rejected',
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: 'partial payload' },
                isClientInitiated: false,
                prompt_id: 'prompt-drain-recovery',
                wasOutputTruncated: true,
                hadIncompleteArguments: true,
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.MAX_TOKENS,
                usageMetadata: undefined,
              },
            },
          ],
          truncatedTurn,
        ),
      )
      .mockReturnValueOnce(
        createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-drain-recovered',
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: 'drain-recovered' },
                isClientInitiated: false,
                prompt_id: 'prompt-drain-recovery',
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.STOP,
                usageMetadata: undefined,
              },
            },
          ],
          recoveredTurn,
        ),
      );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Watch the logs',
        'prompt-drain-recovery',
      ),
    ).resolves.toBe(0);

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(2);
    const events = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    const results = events.filter(
      (m: unknown) =>
        typeof m === 'object' &&
        m !== null &&
        (m as { type?: string }).type === 'result',
    );
    expect(results).toHaveLength(1);
    expect(results[0].is_error).toBe(false);
    expect(results[0].structured_result).toEqual({
      summary: 'drain-recovered',
    });
  });

  it('stops retrying after three truncated structured_output rejections in one headless run', async () => {
    useSharedLoopWithModToolHooks();
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    });
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    mockCoreExecuteToolCall.mockResolvedValue({
      error: new Error(
        'Your previous response was truncated due to max_tokens limit',
      ),
      errorType: ToolErrorType.OUTPUT_TRUNCATED,
      resultDisplay: 'truncated structured output rejected',
      responseParts: [{ text: 'truncated structured output rejected' }],
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      const turn = new Turn({} as LlmChat, 'prompt-truncation-cap');
      turn.finishReason = FinishReason.MAX_TOKENS;
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: `tool-truncation-cap-${attempt}`,
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: `partial ${attempt}` },
                isClientInitiated: false,
                prompt_id: 'prompt-truncation-cap',
                wasOutputTruncated: true,
                hadIncompleteArguments: true,
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.MAX_TOKENS,
                usageMetadata: undefined,
              },
            },
          ],
          turn,
        ),
      );
    }

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-truncation-cap',
      ),
    ).resolves.toBe(1);

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(3);
    const frames = processStdoutSpy.mock.calls.flatMap(
      ([chunk]) => JSON.parse(String(chunk)) as CLIMessage[],
    );
    const results = frames.filter((frame) => frame.type === 'result');
    expect(results).toMatchObject([
      {
        is_error: true,
        subtype: 'error_during_execution',
        terminal_reason: 'max_tokens',
        error: { message: 'Response truncated due to token limits.' },
      },
    ]);
    expect(results[0]).not.toHaveProperty('structured_result');
  });

  it('emits the max_tokens envelope when a notification run hits the truncated structured_output cap', async () => {
    useSharedLoopWithModToolHooks();
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    });
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    mockCoreExecuteToolCall.mockResolvedValue({
      error: new Error(
        'Your previous response was truncated due to max_tokens limit',
      ),
      errorType: ToolErrorType.OUTPUT_TRUNCATED,
      resultDisplay: 'truncated structured output rejected',
      responseParts: [{ text: 'truncated structured output rejected' }],
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      const turn = new Turn({} as LlmChat, 'notification-truncation-cap');
      turn.finishReason = FinishReason.MAX_TOKENS;
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: `tool-notification-truncation-cap-${attempt}`,
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: `partial ${attempt}` },
                isClientInitiated: false,
                prompt_id: 'notification-truncation-cap',
                wasOutputTruncated: true,
                hadIncompleteArguments: true,
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.MAX_TOKENS,
                usageMetadata: undefined,
              },
            },
          ],
          turn,
        ),
      );
    }

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'notification-truncation-cap',
        { sendMessageType: SendMessageType.Notification },
      ),
    ).resolves.toBe(1);

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(3);
    const frames = processStdoutSpy.mock.calls.flatMap(
      ([chunk]) => JSON.parse(String(chunk)) as CLIMessage[],
    );
    const results = frames.filter((frame) => frame.type === 'result');
    expect(results).toMatchObject([
      {
        is_error: true,
        subtype: 'error_during_execution',
        terminal_reason: 'max_tokens',
        error: { message: 'Response truncated due to token limits.' },
      },
    ]);
    expect(results[0]).not.toHaveProperty('structured_result');
  });

  it('clears a foreground truncation rejection after a drain recovers structured_output', async () => {
    useSharedLoopWithModToolHooks();
    vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    });
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    armMonitorNotification();
    const rejectedTurn = new Turn(
      {} as LlmChat,
      'prompt-foreground-drain-recovery',
    );
    rejectedTurn.finishReason = FinishReason.MAX_TOKENS;
    const plainTurn = new Turn(
      {} as LlmChat,
      'prompt-foreground-drain-recovery',
    );
    plainTurn.finishReason = FinishReason.STOP;
    const recoveredTurn = new Turn(
      {} as LlmChat,
      'prompt-foreground-drain-recovery',
    );
    recoveredTurn.finishReason = FinishReason.STOP;
    mockCoreExecuteToolCall
      .mockResolvedValueOnce({
        error: new Error(
          'Your previous response was truncated due to max_tokens limit',
        ),
        errorType: ToolErrorType.OUTPUT_TRUNCATED,
        resultDisplay: 'truncated structured output rejected',
        responseParts: [{ text: 'truncated structured output rejected' }],
      })
      .mockResolvedValueOnce({ responseParts: [{ text: 'ok' }] });
    mockLlmClient.sendMessageStream
      .mockImplementationOnce((_parts, _signal, _id, options) => {
        options.onPromptAdmitted();
        return createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-foreground-rejected',
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: 'partial payload' },
                isClientInitiated: false,
                prompt_id: 'prompt-foreground-drain-recovery',
                wasOutputTruncated: true,
                hadIncompleteArguments: true,
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.MAX_TOKENS,
                usageMetadata: undefined,
              },
            },
          ],
          rejectedTurn,
        );
      })
      .mockReturnValueOnce(
        createStreamFromEvents(
          [{ type: LlmEventType.Content, value: 'Still too large.' }],
          plainTurn,
        ),
      )
      .mockReturnValueOnce(
        createStreamFromEvents(
          [
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-drain-recovered',
                name: ToolNames.STRUCTURED_OUTPUT,
                args: { summary: 'drain-recovered' },
                isClientInitiated: false,
                prompt_id: 'prompt-foreground-drain-recovery',
              },
            },
            {
              type: LlmEventType.Finished,
              value: {
                reason: FinishReason.STOP,
                usageMetadata: undefined,
              },
            },
          ],
          recoveredTurn,
        ),
      );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Watch the logs',
        'prompt-foreground-drain-recovery',
      ),
    ).resolves.toBe(0);

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(2);
    const frames = processStdoutSpy.mock.calls.flatMap(
      ([chunk]) => JSON.parse(String(chunk)) as CLIMessage[],
    );
    const results = frames.filter((frame) => frame.type === 'result');
    expect(results).toMatchObject([
      {
        is_error: false,
        terminal_reason: 'completed',
        structured_result: { summary: 'drain-recovered' },
      },
    ]);
  });
});
