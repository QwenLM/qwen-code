/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  createStreamWithChunks,
  createFailingStream,
  mockChat,
  mockConfig,
  mockClient,
  mockBackgroundTaskRegistry,
  mockToolRegistry,
  textParts,
  session,
  reportLastPromptTokens,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

import { LOOP_DETECTED_TURN_ERROR_MESSAGE } from './Session.js';

import type { Part } from '@google/genai';
import * as core from '@qwen-code/qwen-code-core';

import {
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_TASK_OUTPUT_META_KEY,
  CHANNEL_TASK_RESULT_META_KEY,
} from '@qwen-code/channel-base';

import { EventBus } from '@qwen-code/acp-bridge/eventBus';
import {
  BridgeClient,
  type BridgeClientSessionEntry,
} from '@qwen-code/acp-bridge/bridgeClient';

describe('Session', () => {
  setupSessionTests();

  describe('turn continuation and settlement', () => {
    const pendingTodos = [
      { id: 'task-1', content: 'finish task', status: 'pending' as const },
    ];
    let promptCounter = 0;

    function installPendingTodoTool() {
      const execute = vi.fn().mockResolvedValue({
        llmContent: JSON.stringify(pendingTodos),
        returnDisplay: {
          type: 'todo_list',
          todos: pendingTodos,
          changes: {},
        },
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: core.ToolNames.TODO_WRITE,
        kind: core.Kind.Think,
        displayName: 'TodoWrite',
        description: 'Write todos',
        build: vi.fn().mockImplementation((args) => ({
          params: args,
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Write todos'),
          toolLocations: vi.fn().mockReturnValue([]),
        })),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      });
      return execute;
    }

    function queuePendingTodoThenNaturalStops() {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'todo-1',
                    name: core.ToolNames.TODO_WRITE,
                    args: { todos: pendingTodos },
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValue(createEmptyStream());
    }

    async function runPrompt() {
      return session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'finish everything' }],
        },
        {
          version: 1,
          sessionId: 'test-session-id',
          promptId: `test-session-id########turn-${++promptCounter}`,
        },
      );
    }

    it('counts Auto todo reviews without sending tool approval updates', async () => {
      const { uiTelemetryService } = await import(
        '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js'
      );
      const record = vi.spyOn(uiTelemetryService, 'recordAutoApproval');
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(core.ApprovalMode.AUTO);
      mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
        consecutiveBlock: 0,
        consecutiveUnavailable: 0,
        totalBlock: 0,
        totalUnavailable: 0,
      });
      mockConfig.setAutoModeDenialState = vi.fn();
      const execute = installPendingTodoTool();
      await session['runTool'](new AbortController().signal, 'todo-auto', {
        id: 'todo-1',
        name: core.ToolNames.TODO_WRITE,
        args: { todos: pendingTodos },
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(record).toHaveBeenCalledWith(
        'test-session-id',
        'todo-1',
        expect.objectContaining({ result: 'approved' }),
      );
      expect(
        vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.some(
            ([{ update }]) =>
              update.sessionUpdate === 'tool_call_update' &&
              update.toolCallId === 'todo-1' &&
              update._meta?.['autoApproval'] !== undefined,
          ),
      ).toBe(false);
    });

    /** A Stop hook that blocks only the nth time a response stops. */
    function blockNthStop(nth: number) {
      let stopCalls = 0;
      mockConfig.getMessageBus = vi.fn().mockReturnValue({
        request: vi.fn().mockImplementation(async (request) => ({
          success: true,
          output:
            request.eventName === 'Stop' && ++stopCalls === nth
              ? { decision: 'block', reason: 'Finish the remaining work' }
              : {},
        })),
      });
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((name: string) => name === 'Stop');
    }

    // Streams the calls' preparations ahead of them, as OpenAI-compatible
    // and Anthropic responses do.
    function withToolCallPreparations<
      T extends { functionCalls: Array<{ id: string; name: string }> },
    >(value: T): T {
      core.setToolCallPreparations(
        value as never,
        value.functionCalls.map(({ id, name }) => ({
          callId: id,
          toolName: name,
        })),
      );
      return value;
    }

    function loopSkippedCallIds(): unknown[] {
      return vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([params]) => params.update)
        .filter((update) => update.sessionUpdate === 'tool_call_update')
        .filter(
          (update) =>
            update.status === 'failed' &&
            JSON.stringify(update.content).includes(
              'Skipped because loop detection stopped the current turn',
            ),
        )
        .map((update) => update.toolCallId);
    }

    function bindDaemonBridge(promptId: string) {
      const entry: Pick<
        BridgeClientSessionEntry,
        | 'sessionId'
        | 'promptActive'
        | 'activePromptId'
        | 'midTurnMessageQueue'
        | 'settledMidTurnMessageIds'
        | 'events'
        | 'backgroundTurn'
      > = {
        sessionId: 'test-session-id',
        promptActive: true,
        activePromptId: promptId,
        midTurnMessageQueue: [],
        settledMidTurnMessageIds: [],
        events: new EventBus(),
      };
      const client = new BridgeClient(
        () => entry as BridgeClientSessionEntry,
        () => undefined,
        {
          request: vi.fn(),
          cancelForPrompt: vi.fn(),
          cancelWorkflowApproval: vi.fn(),
          policy: 'first-responder',
        },
        0,
        Infinity,
      );
      vi.mocked(mockClient.extMethod).mockImplementation((method, params) =>
        method === 'craft/drainMidTurnQueue' ||
        method === '_qwencode/start_turn'
          ? client.extMethod(method, params)
          : Promise.resolve({}),
      );
      vi.mocked(mockClient.extNotification).mockImplementation(
        (method, params) => client.extNotification(method, params),
      );
      return entry;
    }

    it('returns actionable Todo enablement guidance from daemon tool calls', async () => {
      mockToolRegistry.getTool.mockReturnValue(undefined);
      queuePendingTodoThenNaturalStops();

      await runPrompt();

      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      const followUp = vi.mocked(mockChat.sendMessageStream).mock
        .calls[1][1] as {
        message: unknown;
      };
      expect(JSON.stringify(followUp.message)).toContain(
        'tools.todoWrite.enabled',
      );
    });

    it('surfaces an AbortError when the prompt signal was not aborted', async () => {
      const error = new Error('provider aborted unexpectedly');
      error.name = 'AbortError';
      async function* failingStream() {
        yield* [];
        throw error;
      }
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(failingStream());

      await expect(runPrompt()).rejects.toThrow(
        'provider aborted unexpectedly',
      );
    });

    it('ends a turn cancelled, without a StopFailure hook, when the session is disposed mid-stream', async () => {
      const fireStopFailureEvent = vi.fn().mockResolvedValue(undefined);
      mockConfig.getHookSystem = vi.fn().mockReturnValue({
        fireStopFailureEvent,
      });
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((name: string) => name === 'StopFailure');
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let failStream!: (error: Error) => void;
      const failure = new Promise<never>((_resolve, reject) => {
        failStream = reject;
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        (async function* () {
          markStarted();
          yield await failure;
        })(),
      );

      const prompt = runPrompt();
      await started;
      session.dispose();
      failStream(new Error('aborted'));

      await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });
      expect(fireStopFailureEvent).not.toHaveBeenCalled();
    });

    it('does not publish rejected Todo arguments as a live plan', async () => {
      const execute = installPendingTodoTool();
      execute.mockResolvedValue({
        llmContent: 'Failed to modify todos',
        returnDisplay:
          'Error writing todos: Todo dependency graph contains a cycle',
      });
      queuePendingTodoThenNaturalStops();

      await runPrompt();

      expect(
        vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.some(
            ([params]) => params.update.sessionUpdate === 'plan',
          ),
      ).toBe(false);
    });

    it('reports the Stop hook loop before the token limit rejects the turn', async () => {
      mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
      mockConfig.getStopHookBlockingCap = vi.fn().mockReturnValue(3);
      reportLastPromptTokens(101, 2);
      const highUsageStream = () =>
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              usageMetadata: {
                totalTokenCount: 101,
                promptTokenCount: 101,
              },
            },
          },
        ]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(highUsageStream())
        .mockResolvedValueOnce(highUsageStream());
      const messageBus = {
        request: vi.fn().mockImplementation(async (request) => ({
          success: true,
          output:
            request.eventName === 'Stop'
              ? {
                  decision: 'block',
                  reason: 'hook continuation',
                }
              : {},
        })),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((name: string) => name === 'Stop');

      await expect(runPrompt()).resolves.toEqual({
        stopReason: 'max_tokens',
      });

      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(
        vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.map(([params]) => params.update._meta?.['stopHookLoop'])
          .filter((meta) => meta !== undefined),
      ).toContainEqual(
        expect.objectContaining({
          iterationCount: 2,
          reasons: ['hook continuation', 'hook continuation'],
        }),
      );
    });

    it('reports cancellation before a Stop loop starts', async () => {
      // Cancelled as the response ends, before the Stop loop runs.
      mockChat.sendMessageStream = vi.fn().mockImplementationOnce(async () =>
        (async function* () {
          yield* createEmptyStream();
          void session.cancelPendingPrompt();
        })(),
      );

      await expect(runPrompt()).resolves.toMatchObject({
        stopReason: 'cancelled',
      });
    });

    it('rejects a foreground turn whose Stop continuation trips loop protection', async () => {
      mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  { id: 'loop-1', name: 'read_file', args: { path: 'a' } },
                  { id: 'loop-2', name: 'read_file', args: { path: 'b' } },
                ],
              },
            },
          ]),
        );
      const messageBus = {
        request: vi.fn().mockResolvedValue({
          success: true,
          output: { decision: 'block', reason: 'continue once' },
        }),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((name: string) => name === 'Stop');
      mockClient.extMethod = vi.fn(async () => ({ messages: [] }));

      await expect(runPrompt()).rejects.toMatchObject({
        message: LOOP_DETECTED_TURN_ERROR_MESSAGE,
        data: expect.objectContaining({
          code: 'LOOP_DETECTED',
          loopType: core.LoopType.TURN_TOOL_CALL_CAP,
        }),
      });
    });

    it('drains a mid-turn background completion when its turn errors out', async () => {
      const callback =
        mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0] as (
          displayText: string,
          modelText: string,
          meta: { agentId: string; status: string },
        ) => void;
      const failedStream = createFailingStream('stream failed', () => {
        callback('background done', '<done-mid-turn />', {
          agentId: 'agent-done-mid-turn',
          status: 'completed',
        });
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(failedStream)
        .mockResolvedValue(createEmptyStream());

      await expect(runPrompt()).rejects.toThrow('stream failed');

      // A background completion queued mid-turn must not be stranded when the
      // owning turn errors out: the error path drains it so the session can
      // return to idle instead of holding activeWorkState forever.
      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });
      const automaticCall = vi.mocked(mockChat.sendMessageStream).mock
        .calls[1]?.[1] as { message: Part[] };
      expect(textParts(automaticCall.message).join('\n')).toContain(
        '<done-mid-turn />',
      );
    });

    it('leaves mid-turn input with the host when PostToolUse stops the turn', async () => {
      installPendingTodoTool();
      queuePendingTodoThenNaturalStops();
      vi.mocked(mockClient.extMethod).mockImplementation(async () => ({
        messages: ['new direction after the stopped tool'],
      }));
      const messageBus = {
        request: vi.fn().mockImplementation(async (request) => ({
          success: true,
          output:
            request.eventName === 'PostToolUse'
              ? { continue: false, reason: 'stop after Todo' }
              : { continue: true },
        })),
      };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((name: string) => name === 'PostToolUse');

      await runPrompt();

      // The stopped turn ends with the Todo write; the input stays with the
      // host, which sends it as its next prompt.
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      expect(mockClient.extMethod).not.toHaveBeenCalledWith(
        'craft/drainMidTurnQueue',
        expect.anything(),
      );
      expect(messageBus.request).toHaveBeenCalledWith(
        expect.objectContaining({ eventName: 'PostToolUse' }),
        expect.anything(),
      );
    });

    it.each([
      { label: 'a newer prompt supersedes the turn', cancel: false },
      { label: 'the user cancels the turn', cancel: true },
    ])(
      'preserves the tool responses of a Stop-hook continuation when $label',
      async ({ cancel }) => {
        const execute = installPendingTodoTool();
        const toolResult = {
          llmContent: JSON.stringify(pendingTodos),
          returnDisplay: {
            type: 'todo_list',
            todos: pendingTodos,
            changes: {},
          },
        };
        let secondToolStarted!: () => void;
        const secondToolStart = new Promise<void>((resolve) => {
          secondToolStarted = resolve;
        });
        let releaseSecondTool!: () => void;
        const secondToolGate = new Promise<void>((resolve) => {
          releaseSecondTool = resolve;
        });
        let toolCallCount = 0;
        execute.mockImplementation(async () => {
          if (++toolCallCount === 2) {
            secondToolStarted();
            await secondToolGate;
          }
          return toolResult;
        });
        const toolCallStream = (id: string) =>
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id,
                    name: core.ToolNames.TODO_WRITE,
                    args: { todos: pendingTodos },
                  },
                ],
              },
            },
          ]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(toolCallStream('first-tool'))
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(toolCallStream('continuation-tool'))
          .mockResolvedValue(createEmptyStream());
        let stopCalls = 0;
        const messageBus = {
          request: vi.fn().mockImplementation(async (request) => {
            if (request.eventName !== 'Stop') {
              return { success: true, output: {} };
            }
            return ++stopCalls === 1
              ? {
                  success: true,
                  output: {
                    decision: 'block',
                    reason: 'continue before supersession',
                  },
                }
              : { success: true, output: {} };
          }),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((name: string) => name === 'Stop');

        const firstPrompt = runPrompt();
        await secondToolStart;
        let secondPrompt: ReturnType<typeof session.prompt> | undefined;
        if (cancel) {
          await session.cancelPendingPrompt();
        } else {
          const internals = session as unknown as {
            pendingPrompt: AbortController | null;
          };
          const firstOwner = internals.pendingPrompt;
          secondPrompt = session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'superseding prompt' }],
          });
          await vi.waitFor(() => {
            expect(internals.pendingPrompt).not.toBe(firstOwner);
          });
        }
        releaseSecondTool();

        const firstResult = await firstPrompt;
        await secondPrompt;

        expect(mockChat.addHistory).toHaveBeenCalledWith({
          role: 'user',
          parts: [
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'continuation-tool',
              }),
            }),
          ],
        });
        expect(firstResult).toMatchObject({ stopReason: 'cancelled' });
      },
    );

    it('drains related per_task output before admitting an unrelated queue head', async () => {
      const daemonPromptId = 'waiting-channel-with-unrelated-head';
      const daemon = bindDaemonBridge(daemonPromptId);
      const task = {
        id: 'related-task',
        description: 'Related task',
        status: 'running',
        isBackgrounded: true,
        notified: false,
        todoWorkChainId: 'test-session-id########1',
      };
      mockBackgroundTaskRegistry.getAll.mockReturnValue([task]);
      const textStream = (text: string) =>
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: { candidates: [{ content: { parts: [{ text }] } }] },
          },
        ]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(textStream('Main result'))
        .mockResolvedValueOnce(textStream('Related result'))
        .mockResolvedValueOnce(textStream('Unrelated result'));
      const resultPromise = session
        .prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'start' }],
            _meta: {
              [CHANNEL_PROMPT_META_KEY]: true,
              [CHANNEL_OUTPUT_MODE_META_KEY]: 'per_task',
            },
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: daemonPromptId,
          },
        )
        .finally(() => {
          daemon.promptActive = false;
          daemon.activePromptId = undefined;
        });
      try {
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          expect(
            (session as unknown as { pendingPromptCompletion: unknown })
              .pendingPromptCompletion,
          ).toBeNull();
        });
        const notify =
          mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.at(
            -1,
          )![0];
        notify('unrelated done', '<unrelated-result />', {
          agentId: 'unrelated-task',
          status: 'completed',
          todoWorkChainId: 'another-chain',
        });
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(mockClient.extMethod).not.toHaveBeenCalledWith(
          '_qwencode/start_turn',
          expect.anything(),
        );
        task.status = 'completed';
        task.notified = true;
        notify('related done', '<related-result />', {
          agentId: task.id,
          status: 'completed',
          todoWorkChainId: task.todoWorkChainId,
        });
        const result = await resultPromise;
        expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBe(
          'Related result',
        );
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3),
        );
        expect(mockClient.extMethod).toHaveBeenCalledWith(
          '_qwencode/start_turn',
          expect.objectContaining({ taskId: 'unrelated-task' }),
        );
        const responses = vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.map(([params]) => params.update)
          .filter(
            (update) =>
              update._meta?.['source'] === 'background_notification_response',
          );
        expect(responses).toContainEqual(
          expect.objectContaining({
            content: { type: 'text', text: 'Related result' },
            _meta: expect.objectContaining({
              [CHANNEL_TASK_OUTPUT_META_KEY]: true,
            }),
          }),
        );
        await vi.waitFor(() => {
          const unrelated = vi
            .mocked(mockClient.sessionUpdate)
            .mock.calls.map(([params]) => params.update)
            .find(
              (update) =>
                update.sessionUpdate === 'agent_message_chunk' &&
                update.content.type === 'text' &&
                update.content.text === 'Unrelated result',
            );
          expect(unrelated?._meta?.['backgroundTurn']).toMatchObject({
            taskId: 'unrelated-task',
          });
          expect(
            unrelated?._meta?.[CHANNEL_TASK_OUTPUT_META_KEY],
          ).toBeUndefined();
        });
      } finally {
        session.dispose();
        await resultPromise;
      }
    });

    it('readmits a notification independently when its per_task owner cancels during admission', async () => {
      const daemonPromptId = 'cancelled-before-background-admission';
      const daemon = bindDaemonBridge(daemonPromptId);
      const task = {
        id: 'admission-task',
        description: 'Related task',
        status: 'running',
        isBackgrounded: true,
        notified: false,
        todoWorkChainId: 'test-session-id########1',
      };
      mockBackgroundTaskRegistry.getAll.mockReturnValue([task]);
      mockChat.sendMessageStream = vi.fn().mockImplementation(async () =>
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [
                { content: { parts: [{ text: 'Background result' }] } },
              ],
            },
          },
        ]),
      );
      const cancellation = new AbortController();
      const resultPromise = session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
          _meta: {
            [CHANNEL_PROMPT_META_KEY]: true,
            [CHANNEL_OUTPUT_MODE_META_KEY]: 'per_task',
          },
        },
        { version: 1, sessionId: 'test-session-id', promptId: daemonPromptId },
        cancellation.signal,
      );
      let releaseAdmission!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      let admissionStarted = false;
      try {
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          expect(
            (session as unknown as { pendingPromptCompletion: unknown })
              .pendingPromptCompletion,
          ).toBeNull();
        });
        mockConfig.assertCanStartTurn = vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(async () => {
            admissionStarted = true;
            await gate;
          })
          .mockResolvedValue(undefined);
        task.status = 'completed';
        task.notified = true;
        mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0]('done', '<task-notification />', {
          agentId: task.id,
          status: 'completed',
          todoWorkChainId: task.todoWorkChainId,
        });
        await vi.waitFor(() => expect(admissionStarted).toBe(true));
        cancellation.abort();
        expect((await resultPromise).stopReason).toBe('cancelled');
        daemon.promptActive = false;
        daemon.activePromptId = undefined;
        releaseAdmission();
        await vi.waitFor(() =>
          expect(
            (session as unknown as { notificationAdmissionDeferred: boolean })
              .notificationAdmissionDeferred,
          ).toBe(true),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(session.getBackgroundTurn()).toBeUndefined();
        await vi.waitFor(
          () =>
            expect(mockClient.extNotification).toHaveBeenCalledWith(
              '_qwencode/end_turn',
              expect.objectContaining({
                source: 'background_notification',
                turnId: expect.any(String),
              }),
            ),
          { timeout: 2500 },
        );
        expect(mockClient.extMethod).toHaveBeenCalledWith(
          '_qwencode/start_turn',
          expect.objectContaining({ taskId: task.id }),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        const response = vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.map(([params]) => params.update)
          .find(
            (update) =>
              update._meta?.['source'] === 'background_notification_response',
          );
        expect(response?._meta?.[CHANNEL_TASK_OUTPUT_META_KEY]).toBeUndefined();
        expect(response?._meta?.['backgroundTurn']).toMatchObject({
          taskId: task.id,
        });
      } finally {
        releaseAdmission();
        session.dispose();
        await resultPromise;
      }
    });

    it.each([undefined, 'per_task'] as const)(
      'routes a background notification continued by a Stop hook with one final boundary in %s mode',
      async (outputMode) => {
        // The main turn stops first; the notification's own first stop is next.
        blockNthStop(2);
        const daemonPromptId = 'stop-hook-channel-prompt';
        const daemon = bindDaemonBridge(daemonPromptId);
        const completedTodos = pendingTodos.map((todo) => ({
          ...todo,
          status: 'completed' as const,
        }));
        const execute = installPendingTodoTool();
        const todoResult = (
          todos: typeof pendingTodos | typeof completedTodos,
        ) => ({
          llmContent: JSON.stringify(todos),
          returnDisplay: { type: 'todo_list', todos, changes: {} },
        });
        const toolContexts: unknown[] = [];
        execute.mockImplementation(async () => {
          toolContexts.push(core.getInvocationContext());
          return todoResult(
            toolContexts.length === 1 ? pendingTodos : completedTodos,
          );
        });
        const textStream = (...texts: string[]) =>
          createStreamWithChunks(
            texts.map((text) => ({
              type: core.StreamEventType.CHUNK,
              value: { candidates: [{ content: { parts: [{ text }] } }] },
            })),
          );
        const largeResultPrefix = 'B'.repeat(
          core.TURN_RESULT_TEXT_MAX_CHARS + 1,
        );
        const finalResponse = `${largeResultPrefix}Result B after continuation`;
        const todoStream = (
          id: string,
          todos: typeof pendingTodos | typeof completedTodos,
        ) =>
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  { id, name: core.ToolNames.TODO_WRITE, args: { todos } },
                ],
              },
            },
          ]);
        const workChainId = 'test-session-id########1';
        const task = {
          id: 'related-background',
          description: 'Related background task',
          isBackgrounded: true,
          status: 'running',
          notified: false,
          todoWorkChainId: workChainId,
        };
        mockBackgroundTaskRegistry.getAll.mockReturnValue([task]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(textStream('Main result'))
          .mockResolvedValueOnce(todoStream('notification-todo', pendingTodos))
          .mockResolvedValueOnce(textStream('Result A before continuation'))
          .mockResolvedValueOnce(
            todoStream('continuation-todo', completedTodos),
          )
          .mockResolvedValueOnce(
            textStream(largeResultPrefix, 'Result B after continuation'),
          )
          .mockResolvedValue(createEmptyStream());
        const resultPromise = session
          .prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'finish the task' }],
              _meta: {
                [CHANNEL_PROMPT_META_KEY]: true,
                ...(outputMode
                  ? { [CHANNEL_OUTPUT_MODE_META_KEY]: outputMode }
                  : {}),
              },
            },
            {
              version: 1,
              sessionId: 'test-session-id',
              promptId: daemonPromptId,
            },
          )
          .finally(() => {
            daemon.promptActive = false;
            daemon.activePromptId = undefined;
          });
        try {
          await vi.waitFor(() => {
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
            expect(
              (session as unknown as { pendingPromptCompletion: unknown })
                .pendingPromptCompletion,
            ).toBeNull();
          });
          task.status = 'completed';
          task.notified = true;
          const callback =
            mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.at(
              -1,
            )?.[0];
          callback('background done', '<task-notification />', {
            agentId: task.id,
            status: 'completed',
            todoWorkChainId: workChainId,
          });
          await vi.waitFor(() => {
            expect(mockClient.extNotification).toHaveBeenCalledWith(
              '_qwencode/end_turn',
              {
                sessionId: 'test-session-id',
                reason: 'end_turn',
                source: 'background_notification',
                ...(!outputMode ? { turnId: expect.any(String) } : {}),
              },
            );
          });
          const result = await resultPromise;
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(5);
          expect(toolContexts).toEqual([undefined, undefined]);
          const backgroundStart = vi
            .mocked(mockClient.extMethod)
            .mock.calls.find(([method]) => method === '_qwencode/start_turn');
          expect(Boolean(backgroundStart)).toBe(!outputMode);
          expect(result._meta?.[CHANNEL_TASK_RESULT_META_KEY]).toBe(
            outputMode ? finalResponse : undefined,
          );
          const backgroundResponses = vi
            .mocked(mockClient.sessionUpdate)
            .mock.calls.map(([params]) => params.update)
            .filter(
              (update) =>
                update._meta?.['source'] === 'background_notification_response',
            );
          expect(backgroundResponses).toEqual([
            expect.objectContaining({
              content: {
                type: 'text',
                text: 'Result A before continuation',
              },
              _meta: expect.objectContaining({
                backgroundTask: expect.objectContaining({
                  turnComplete: false,
                }),
              }),
            }),
            expect.objectContaining({
              content: {
                type: 'text',
                text: finalResponse,
              },
              _meta: expect.objectContaining({
                backgroundTask: expect.objectContaining({
                  turnComplete: false,
                }),
              }),
            }),
            expect.objectContaining({
              content: { type: 'text', text: '' },
              _meta: expect.objectContaining({
                backgroundTask: expect.objectContaining({ turnComplete: true }),
              }),
            }),
          ]);
          expect(
            backgroundResponses.map(
              (update) => update._meta?.[CHANNEL_TASK_OUTPUT_META_KEY],
            ),
          ).toEqual(
            outputMode ? [true, true, true] : [undefined, undefined, undefined],
          );
          expect(
            vi.mocked(mockClient.sessionUpdate).mock.calls.some(([params]) => {
              const update = params.update;
              return (
                update.sessionUpdate === 'agent_message_chunk' &&
                update.content.type === 'text' &&
                update.content.text === finalResponse &&
                update._meta?.['source'] !== 'background_notification_response'
              );
            }),
          ).toBe(false);
        } finally {
          session.dispose();
          await resultPromise;
        }
      },
    );

    it('keeps a cron turn graceful when its Stop continuation trips loop protection', async () => {
      let fireCron!: (job: {
        prompt: string;
        cronExpr: string;
        missed?: boolean;
      }) => void;
      const scheduler = {
        hasPendingWork: true,
        enableDurable: vi.fn().mockResolvedValue(undefined),
        start: vi.fn(
          (
            callback: (job: {
              prompt: string;
              cronExpr: string;
              missed?: boolean;
            }) => void,
          ) => {
            fireCron = callback;
          },
        ),
        stop: vi.fn(),
        list: vi.fn().mockReturnValue([]),
        getExitSummary: vi.fn().mockReturnValue(undefined),
      };
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
      // The prompt stops first; the cron turn's own first stop is next.
      blockNthStop(2);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: withToolCallPreparations({
                functionCalls: [
                  {
                    id: 'cron-loop-1',
                    name: 'read_file',
                    args: { path: 'a' },
                  },
                  {
                    id: 'cron-loop-2',
                    name: 'read_file',
                    args: { path: 'b' },
                  },
                ],
              }),
            },
          ]),
        )
        .mockResolvedValue(createEmptyStream());

      await runPrompt();
      // Explicit one-call cap: the cron turn's continuation calls past
      // it.
      mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
      fireCron({ prompt: 'scheduled work', cronExpr: '* * * * *' });

      await vi.waitFor(() => {
        expect(loopSkippedCallIds()).toEqual(['cron-loop-1', 'cron-loop-2']);
      });
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
      expect(
        vi.mocked(mockClient.sessionUpdate).mock.calls.some(([params]) => {
          const update = params.update;
          return (
            update.sessionUpdate === 'agent_message_chunk' &&
            update.content.type === 'text' &&
            update.content.text.includes('[cron error]')
          );
        }),
      ).toBe(false);
    });

    it('keeps a background-notification turn graceful when its Stop continuation trips loop protection', async () => {
      // The prompt stops first; the notification's own first stop is next.
      blockNthStop(2);
      // Each request pushes its user content, so the continuation's response
      // is shown as its own message.
      Object.assign(mockChat, {
        getUserContentPushCount: vi.fn(
          () => vi.mocked(mockChat.sendMessageStream).mock.calls.length,
        ),
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: withToolCallPreparations({
                candidates: [
                  {
                    content: { parts: [{ text: 'Partial finding.' }] },
                  },
                ],
                functionCalls: [
                  {
                    id: 'notification-loop-1',
                    name: 'read_file',
                    args: { path: 'a' },
                  },
                  {
                    id: 'notification-loop-2',
                    name: 'read_file',
                    args: { path: 'b' },
                  },
                ],
              }),
            },
          ]),
        )
        .mockResolvedValue(createEmptyStream());

      await runPrompt();
      // Explicit one-call cap: the notification turn's continuation calls
      // past it.
      mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
      const callback =
        mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.at(
          -1,
        )?.[0] as (
          displayText: string,
          modelText: string,
          meta: { agentId: string; status: string },
        ) => void;

      callback('background done', '<task-notification />', {
        agentId: 'automatic-agent',
        status: 'completed',
      });

      await vi.waitFor(() => {
        expect(loopSkippedCallIds()).toEqual([
          'notification-loop-1',
          'notification-loop-2',
        ]);
      });
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
      expect(
        vi.mocked(mockClient.sessionUpdate).mock.calls.some(([params]) => {
          const update = params.update;
          return (
            update.sessionUpdate === 'agent_message_chunk' &&
            update.content.type === 'text' &&
            update.content.text.includes('[notification error]')
          );
        }),
      ).toBe(false);
      await vi.waitFor(() => {
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          '_qwencode/end_turn',
          {
            sessionId: 'test-session-id',
            reason: 'end_turn',
            source: 'background_notification',
            turnId: expect.stringMatching(
              /^test-session-id########notification[\w-]+$/,
            ),
          },
        );
      });
      const responses = vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([params]) => params.update)
        .filter(
          (update) =>
            update._meta?.['source'] === 'background_notification_response',
        );
      expect(responses).toEqual([
        expect.objectContaining({
          content: { type: 'text', text: 'Partial finding.' },
          _meta: expect.objectContaining({
            backgroundTask: expect.objectContaining({ turnComplete: false }),
          }),
        }),
        expect.objectContaining({
          content: { type: 'text', text: '' },
          _meta: expect.objectContaining({
            backgroundTask: expect.objectContaining({
              turnComplete: true,
              partial: true,
            }),
          }),
        }),
      ]);
    });
  });
});
