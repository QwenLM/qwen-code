/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  debugLoggerWarnSpy,
  runAcpToolBatchSpy,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  mockChatRecordingService,
  mockLlmClient,
  mockBackgroundTaskRegistry,
  mockMonitorRegistry,
  mockBackgroundShellRegistry,
  mockToolRegistry,
  mockWorkflowRunRegistry,
  setTestSession,
  pinLegacyLoop,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

import { registerCreateSubSessionTool, Session } from './Session.js';

import type { Part } from '@google/genai';

import {
  ApprovalMode,
  MAX_BACKGROUND_NOTIFICATION_QUEUE,
} from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import {
  getCurrentAgentId,
  runWithAgentContext,
} from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';

import type {
  PermissionOption,
  SessionNotification,
} from '@agentclientprotocol/sdk';

import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    describe('background execution lifecycle', () => {
      const completedText = (text: string) =>
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text }] } }],
            },
          },
        ]);
      const notification = () =>
        mockBackgroundTaskRegistry.setNotificationCallback.mock.calls[0][0] as (
          display: string,
          model: string,
          meta: { agentId: string; status: string; sourceTurnId?: string },
        ) => void;
      const monitorNotification = () =>
        mockMonitorRegistry.setNotificationCallback.mock
          .calls[0][0] as core.MonitorNotificationCallback;
      const workflowNotification = () =>
        mockWorkflowRunRegistry.setCompletionCallback.mock.calls[0][0] as (
          display: string,
          model: string,
          meta: {
            runId: string;
            status: string;
            sourceTurnId?: string;
          },
        ) => void;

      it.each(['session cancel', 'admission cancel'])(
        'keeps notifications paused when a waiting successor ends via %s',
        async (mode) => {
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              (async function* () {
                yield {
                  type: core.StreamEventType.CHUNK,
                  value: { candidates: [{ content: { parts: [] } }] },
                };
                await gate;
              })(),
            )
            .mockImplementation(async () => createEmptyStream());
          const first = session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first' }],
          });
          let successor: Promise<unknown> | undefined;
          const cancel = new AbortController();
          try {
            await vi.waitFor(() =>
              expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1),
            );
            await session.cancelPendingPrompt();
            successor = session.prompt(
              {
                sessionId: 'test-session-id',
                prompt: [{ type: 'text', text: 'cancelled successor' }],
              },
              undefined,
              cancel.signal,
            );
            await vi.waitFor(() =>
              expect(
                (
                  session as unknown as {
                    pendingPrompt: AbortController | null;
                  }
                ).pendingPrompt?.signal.aborted,
              ).toBe(false),
            );
            if (mode === 'session cancel') await session.cancelPendingPrompt();
            else cancel.abort();
            release();
            await first;
            await successor;
            notification()('worker complete', 'RETAINED_RESULT', {
              agentId: 'paused-worker',
              status: 'completed',
            });
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
            expect(session.collectActiveWorkHolds()).toContainEqual({
              category: 'notification',
              id: 'paused-worker',
            });
            expect(mockClient.extMethod).not.toHaveBeenCalledWith(
              '_qwencode/start_turn',
              expect.anything(),
            );
            await session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'resume' }],
            });
            await vi.waitFor(() =>
              expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3),
            );
            expect(
              vi.mocked(mockChat.sendMessageStream).mock.calls[2][1].message,
            ).toContainEqual({ text: 'RETAINED_RESULT' });
            await vi.waitFor(() =>
              expect(session.getBackgroundTurn()).toBeUndefined(),
            );
          } finally {
            release();
            await Promise.allSettled([first, successor]);
          }
        },
      );

      it.each(['inner check', 'bridge request'] as const)(
        'retries one transient %s failure without another user prompt',
        async (failureAt) => {
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementation(async () => createEmptyStream());
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'start' }],
          });
          vi.useFakeTimers();
          try {
            if (failureAt === 'inner check')
              mockConfig.assertCanStartTurn = vi
                .fn()
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new Error('temporary'))
                .mockResolvedValue(undefined);
            else
              vi.mocked(mockClient.extMethod).mockRejectedValueOnce(
                new Error('temporary'),
              );
            notification()('done', 'RESULT', {
              agentId: 'retry-worker',
              status: 'completed',
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1100);
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
            expect(session.getFinishedBackgroundTurnId()).toEqual(
              expect.any(String),
            );
            expect(
              session
                .collectActiveWorkHolds()
                .some((hold) => hold.id === 'retry-worker'),
            ).toBe(false);
          } finally {
            vi.useRealTimers();
          }
        },
      );

      it('defers admission when the host never answers the start_turn request', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(async () => createEmptyStream());
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
          if (method === '_qwencode/start_turn')
            return new Promise(() => undefined);
          return { messages: [], hasQueuedPrompt: false };
        });
        vi.useFakeTimers();
        try {
          notification()('done', 'RESULT', {
            agentId: 'silent-host-worker',
            status: 'completed',
          });
          await vi.advanceTimersByTimeAsync(0);
          const starts = () =>
            vi
              .mocked(mockClient.extMethod)
              .mock.calls.filter(
                ([method]) => method === '_qwencode/start_turn',
              );
          expect(starts()).toHaveLength(1);
          // The admission deadline releases the turn: the item is retained
          // via the defer path (same turnId on the retry) rather than lost,
          // and the notification pipeline is not wedged.
          await vi.advanceTimersByTimeAsync(2100);
          expect(
            (session as unknown as { notificationProcessing: boolean })
              .notificationProcessing,
          ).toBe(false);
          expect(
            session
              .collectActiveWorkHolds()
              .some((hold) => hold.id === 'silent-host-worker'),
          ).toBe(true);
          // The defer path retries with the SAME turnId after the backoff.
          await vi.advanceTimersByTimeAsync(1100);
          expect(starts().length).toBeGreaterThan(1);
          expect(
            new Set(starts().map(([, params]) => params['turnId'])).size,
          ).toBe(1);
          // Let the second silent attempt hit its own admission deadline so
          // no fake-timer race is left dangling across the switch below.
          await vi.advanceTimersByTimeAsync(2100);
          expect(
            (session as unknown as { notificationProcessing: boolean })
              .notificationProcessing,
          ).toBe(false);
        } finally {
          vi.useRealTimers();
        }
        const followUp = await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'next question' }],
        });
        expect(followUp.stopReason).toBe('end_turn');
      });

      it.each([false, true])(
        'bounds admission retries and honors explicit stop=%s',
        async (stop) => {
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementation(async () => createEmptyStream());
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'start' }],
          });
          vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
            if (method === '_qwencode/start_turn')
              throw new Error('unavailable');
            return { messages: [], hasQueuedPrompt: false };
          });
          vi.useFakeTimers();
          try {
            notification()('done', 'RESULT', {
              agentId: 'retry-worker',
              status: 'completed',
            });
            await vi.advanceTimersByTimeAsync(0);
            if (stop) {
              // A retrying result has no executing model; the cancellation path still needs to pause it.
              await session.cancelPendingPrompt();
            }
            await vi.advanceTimersByTimeAsync(60000);
            const starts = vi
              .mocked(mockClient.extMethod)
              .mock.calls.filter(
                ([method]) => method === '_qwencode/start_turn',
              );
            expect(starts).toHaveLength(stop ? 1 : 4);
            expect(
              new Set(starts.map(([, params]) => params['turnId'])).size,
            ).toBe(1);
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
            expect(
              session
                .collectActiveWorkHolds()
                .some((hold) => hold.id === 'retry-worker'),
            ).toBe(true);
          } finally {
            vi.useRealTimers();
          }
        },
      );

      it('retains a result cancelled during the inner automatic admission check', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(async () => createEmptyStream());
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        let releaseAdmission!: () => void;
        const admission = new Promise<void>((resolve) => {
          releaseAdmission = resolve;
        });
        mockConfig.assertCanStartTurn = vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockReturnValueOnce(admission)
          .mockResolvedValue(undefined);
        notification()('worker complete', 'RETAIN_AFTER_CANCEL', {
          agentId: 'cancelled-admission-worker',
          status: 'completed',
        });
        await vi.waitFor(() =>
          expect(mockConfig.assertCanStartTurn).toHaveBeenCalledTimes(2),
        );
        await session.cancelPendingPrompt();
        releaseAdmission();
        await vi.waitFor(() =>
          expect(session.collectActiveWorkHolds()).toEqual(
            expect.arrayContaining([
              { category: 'notification', id: 'cancelled-admission-worker' },
            ]),
          ),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'resume' }],
        });
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3),
        );
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[2][1].message,
        ).toEqual(expect.arrayContaining([{ text: 'RETAIN_AFTER_CANCEL' }]));
      });

      it.each(['inner check', 'bridge request'])(
        'retains a result when the automatic admission %s rejects',
        async (failureAt) => {
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementation(async () => createEmptyStream());
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'start' }],
          });
          const failure = new Error('admission unavailable');
          if (failureAt === 'inner check') {
            mockConfig.assertCanStartTurn = vi
              .fn()
              .mockResolvedValueOnce(undefined)
              .mockRejectedValueOnce(failure)
              .mockResolvedValue(undefined);
          } else {
            vi.mocked(mockClient.extMethod).mockRejectedValueOnce(failure);
          }
          notification()('worker complete', 'RETAIN_AFTER_ERROR', {
            agentId: 'rejected-admission-worker',
            status: 'completed',
          });
          await vi.waitFor(() =>
            expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
              'Background turn could not start; retaining result:',
              expect.any(Error),
            ),
          );
          await vi.waitFor(() =>
            expect(session.collectActiveWorkHolds()).toEqual(
              expect.arrayContaining([
                { category: 'notification', id: 'rejected-admission-worker' },
              ]),
            ),
          );
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'retry' }],
          });
          await vi.waitFor(() =>
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3),
          );
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[2][1].message,
          ).toEqual(expect.arrayContaining([{ text: 'RETAIN_AFTER_ERROR' }]));
        },
      );

      it('preserves a same-turn result when cancelled while displaying its consumption', async () => {
        pinLegacyLoop();
        mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
          notification()('worker complete', 'RESULT_DURING_CANCEL', {
            agentId: 'same-worker',
            status: 'completed',
            sourceTurnId: core.promptIdContext.getStore(),
          });
          return completedText('Initial answer');
        });
        vi.mocked(mockClient.sessionUpdate).mockImplementation(
          async ({ update }) => {
            if (update._meta?.['source'] === 'background_notification')
              await session.cancelPendingPrompt();
          },
        );
        const result = await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        expect(result.stopReason).toBe('cancelled');
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(mockChat.addHistory).toHaveBeenCalledWith({
          role: 'user',
          parts: [{ text: 'RESULT_DURING_CANCEL' }],
        });
      });

      it('preserves steering cancelled after the automatic final-boundary drain', async () => {
        pinLegacyLoop();
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(async () => completedText('answer'));
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
          if (method === '_qwencode/start_turn') return { accepted: true };
          if (method === 'craft/drainMidTurnQueue') {
            await session.cancelPendingPrompt();
            return {
              messages: ['STEERING_DURING_CANCEL'],
              hasQueuedPrompt: false,
            };
          }
          return {};
        });
        notification()('worker complete', 'RESULT', {
          agentId: 'worker',
          status: 'completed',
        });
        await vi.waitFor(() =>
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            '_qwencode/end_turn',
            expect.objectContaining({
              source: 'background_notification',
              reason: 'cancelled',
            }),
          ),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(
          JSON.stringify(vi.mocked(mockChat.addHistory).mock.calls),
        ).toContain('STEERING_DURING_CANCEL');
      });

      it('falls back for legacy hosts returning a raw ACP method-not-found error', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(async () => completedText('done'));
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
          if (method === '_qwencode/start_turn')
            throw { code: -32601, message: 'Method not found' };
          return { messages: [], hasQueuedPrompt: false };
        });
        notification()('worker complete', 'LEGACY_RESULT', {
          agentId: 'legacy-worker',
          status: 'completed',
        });
        await vi.waitFor(() =>
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            '_qwencode/end_turn',
            expect.objectContaining({ source: 'background_notification' }),
          ),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
        ).toEqual(expect.arrayContaining([{ text: 'LEGACY_RESULT' }]));
      });

      it.each(['delivered', 'cancelled', 'display failed'])(
        'preserves the same-turn overflow summary when %s',
        async (mode) => {
          pinLegacyLoop();
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(async () => {
              for (let index = 0; index < 21; index++) {
                notification()('worker complete', `<result-${index} />`, {
                  agentId: `worker-${index}`,
                  status: 'completed',
                  sourceTurnId: core.promptIdContext.getStore(),
                });
              }
              return completedText('Initial response');
            })
            .mockResolvedValue(completedText('Results incorporated'));
          vi.mocked(mockClient.sessionUpdate).mockImplementation(
            async ({ update }) => {
              if (update._meta?.backgroundTask?.kind !== 'queue') return;
              if (mode === 'cancelled') await session.cancelPendingPrompt();
              if (mode === 'display failed') throw new Error('display failed');
            },
          );

          const result = await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'start' }],
          });
          const calls = vi.mocked(mockChat.sendMessageStream).mock.calls;
          expect(calls).toHaveLength(mode === 'cancelled' ? 1 : 2);
          expect(result.stopReason).toBe(
            mode === 'cancelled' ? 'cancelled' : 'end_turn',
          );
          const parts = (
            mode === 'cancelled'
              ? vi.mocked(mockChat.addHistory).mock.calls.at(-1)?.[0].parts
              : calls[1][1].message
          ) as Array<{ text: string }>;
          expect(parts).toHaveLength(21);
          expect(parts[0].text).toContain('<kind>queue</kind>');
          expect(parts[0].text).toContain('worker-0');
          expect(parts.slice(1)).toEqual(
            Array.from({ length: 20 }, (_, index) => ({
              text: `<result-${index + 1} />`,
            })),
          );
          expect(
            mockChatRecordingService.recordNotification.mock.calls[0][0],
          ).toEqual([parts[0]]);
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({
                _meta: expect.objectContaining({
                  source: 'background_notification',
                  backgroundTask: expect.objectContaining({
                    taskId: 'worker-1',
                  }),
                }),
              }),
            }),
          );
          const internals = session as unknown as {
            notificationQueue: unknown[];
            droppedNotifications: { count: number };
          };
          expect(internals.notificationQueue).toHaveLength(0);
          expect(internals.droppedNotifications.count).toBe(0);
          expect(mockClient.extMethod).not.toHaveBeenCalledWith(
            '_qwencode/start_turn',
            expect.anything(),
          );
        },
      );

      it('consumes a same-turn result before final completion without automatic rerun', async () => {
        pinLegacyLoop();
        const notify = notification();
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(async () => {
            notify('worker complete', 'SAME_TURN_RESULT', {
              agentId: 'same-worker',
              status: 'completed',
              sourceTurnId: core.promptIdContext.getStore(),
            });
            return completedText('Initial response');
          })
          .mockResolvedValue(completedText('Result incorporated'));
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
        ).toEqual(expect.arrayContaining([{ text: 'SAME_TURN_RESULT' }]));
        expect(
          vi
            .mocked(mockClient.extMethod)
            .mock.calls.some(([method]) => method === '_qwencode/start_turn'),
        ).toBe(false);
        expect(
          session
            .collectActiveWorkHolds()
            .some((hold) => hold.id === 'same-worker'),
        ).toBe(false);
      });

      it('consumes same-turn monitor and workflow results before final completion', async () => {
        pinLegacyLoop();
        const notifyMonitor = monitorNotification();
        const notifyWorkflow = workflowNotification();
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(async () => {
            const sourceTurnId = core.promptIdContext.getStore();
            notifyMonitor('monitor complete', 'SAME_TURN_MONITOR', {
              monitorId: 'same-monitor',
              status: 'completed',
              eventCount: 1,
              sourceTurnId,
            });
            notifyWorkflow('workflow complete', 'SAME_TURN_WORKFLOW', {
              runId: 'same-workflow',
              status: 'completed',
              sourceTurnId,
            });
            return completedText('Initial response');
          })
          .mockResolvedValue(completedText('Results incorporated'));
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
        ).toEqual(
          expect.arrayContaining([
            { text: 'SAME_TURN_MONITOR' },
            { text: 'SAME_TURN_WORKFLOW' },
          ]),
        );
        expect(
          vi
            .mocked(mockClient.extMethod)
            .mock.calls.some(([method]) => method === '_qwencode/start_turn'),
        ).toBe(false);
      });

      it('consumes same-turn monitor and workflow results under a bridge invocation context', async () => {
        pinLegacyLoop();
        const notifyMonitor = monitorNotification();
        const notifyWorkflow = workflowNotification();
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(async () => {
            const sourceTurnId = 'bridge-turn';
            notifyMonitor('monitor complete', 'BRIDGE_TURN_MONITOR', {
              monitorId: 'bridge-monitor',
              status: 'completed',
              eventCount: 1,
              sourceTurnId,
            });
            notifyWorkflow('workflow complete', 'BRIDGE_TURN_WORKFLOW', {
              runId: 'bridge-workflow',
              status: 'completed',
              sourceTurnId,
            });
            return completedText('Initial response');
          })
          .mockResolvedValue(completedText('Results incorporated'));
        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'start' }],
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'bridge-turn',
          },
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
        ).toEqual(
          expect.arrayContaining([
            { text: 'BRIDGE_TURN_MONITOR' },
            { text: 'BRIDGE_TURN_WORKFLOW' },
          ]),
        );
        expect(
          vi
            .mocked(mockClient.extMethod)
            .mock.calls.some(([method]) => method === '_qwencode/start_turn'),
        ).toBe(false);
      });

      it.each([
        {
          kind: 'monitor',
          notify: (sourceTurnId: string) =>
            monitorNotification()('monitor complete', 'TOOL_MONITOR', {
              monitorId: 'tool-monitor',
              status: 'completed',
              eventCount: 1,
              sourceTurnId,
            }),
          result: 'TOOL_MONITOR',
        },
        {
          kind: 'workflow',
          notify: (sourceTurnId: string) =>
            workflowNotification()('workflow complete', 'TOOL_WORKFLOW', {
              runId: 'tool-workflow',
              status: 'completed',
              sourceTurnId,
            }),
          result: 'TOOL_WORKFLOW',
        },
      ])(
        'consumes a same-turn $kind result in the next tool continuation',
        async ({ notify, result }) => {
          const execute = vi.fn(async (_signal?: AbortSignal) => {
            const sourceTurnId = core.promptIdContext.getStore();
            if (!sourceTurnId) throw new Error('missing prompt context');
            notify(sourceTurnId);
            return {
              llmContent: 'TOOL_RESULT',
              returnDisplay: 'TOOL_RESULT',
            };
          });
          mockToolRegistry.getTool.mockReturnValue({
            name: 'run_shell_command',
            kind: core.Kind.Execute,
            displayName: 'Run shell command',
            description: 'Run a shell command',
            build: vi.fn().mockReturnValue({
              params: { command: 'echo hi' },
              execute,
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue('echo hi'),
              toolLocations: vi.fn().mockReturnValue([]),
            }),
            canUpdateOutput: false,
            isOutputMarkdown: false,
          });
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          runAcpToolBatchSpy
            .mockReset()
            .mockImplementation(
              async (
                _host: unknown,
                { requests }: { requests: core.ToolCallRequestInfo[] },
              ) => {
                const [request] = requests;
                if (!request) throw new Error('missing tool request');
                const output = await execute(new AbortController().signal);
                const part = {
                  functionResponse: {
                    id: request.callId,
                    name: request.name,
                    response: { output: output.llmContent },
                  },
                };
                return {
                  parts: [part],
                  results: [
                    {
                      request,
                      executionRequest: request,
                      response: {
                        callId: request.callId,
                        responseParts: [part],
                        resultDisplay: output.returnDisplay,
                        executionStatus: 'success',
                      },
                      status: 'success',
                      origin: 'executed',
                    },
                  ],
                  stopAfterPermissionCancel: false,
                };
              },
            );
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    functionCalls: [
                      {
                        id: 'tool-call',
                        name: 'run_shell_command',
                        args: { command: 'echo hi' },
                      },
                    ],
                  },
                },
              ]),
            )
            .mockResolvedValue(completedText('Tool result incorporated'));

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'start' }],
          });

          expect(execute).toHaveBeenCalledOnce();
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          const [firstRequest, secondRequest] = vi.mocked(
            mockChat.sendMessageStream,
          ).mock.calls;
          expect(
            (firstRequest[1].message as Part[]).some(
              (part) => part.text === result,
            ),
          ).toBe(false);
          expect(secondRequest[1].message).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                functionResponse: expect.objectContaining({
                  response: expect.objectContaining({ output: 'TOOL_RESULT' }),
                }),
              }),
              expect.objectContaining({ text: result }),
            ]),
          );
          expect(
            (secondRequest[1].message as Part[]).filter(
              (part) => part.text === result,
            ),
          ).toHaveLength(1);
        },
      );

      it('consumes a same-turn shell result without an automatic rerun', async () => {
        pinLegacyLoop();
        const notifyShell = mockBackgroundShellRegistry.setNotificationCallback
          .mock.calls[0][0] as (
          display: string,
          model: string,
          meta: {
            shellId: string;
            status: string;
            sourceTurnId?: string;
          },
        ) => void;
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(async () => {
            notifyShell('shell complete', 'SAME_TURN_SHELL_RESULT', {
              shellId: 'same-shell',
              status: 'completed',
              sourceTurnId: core.promptIdContext.getStore(),
            });
            return completedText('Initial response');
          })
          .mockResolvedValue(completedText('Shell result incorporated'));
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        expect(
          session
            .collectActiveWorkHolds()
            .some((hold) => hold.category === 'shell'),
        ).toBe(false);
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
        ).toEqual(expect.arrayContaining([{ text: 'SAME_TURN_SHELL_RESULT' }]));
        expect(
          vi
            .mocked(mockClient.extMethod)
            .mock.calls.some(([method]) => method === '_qwencode/start_turn'),
        ).toBe(false);
      });

      it.each([
        {
          kind: 'monitor',
          notify: () =>
            monitorNotification()('monitor complete', 'OLDER_MONITOR', {
              monitorId: 'older-monitor',
              status: 'completed',
              eventCount: 1,
              sourceTurnId: 'older-turn',
            }),
          taskId: 'older-monitor',
          result: 'OLDER_MONITOR',
          sourceTurnId: 'older-turn',
        },
        {
          kind: 'workflow',
          notify: () =>
            workflowNotification()('workflow complete', 'OLDER_WORKFLOW', {
              runId: 'older-workflow',
              status: 'completed',
              sourceTurnId: 'older-turn',
            }),
          taskId: 'older-workflow',
          result: 'OLDER_WORKFLOW',
          sourceTurnId: 'older-turn',
        },
        {
          kind: 'monitor',
          notify: () =>
            monitorNotification()('monitor complete', 'UNATTRIBUTED_MONITOR', {
              monitorId: 'unattributed-monitor',
              status: 'completed',
              eventCount: 1,
            }),
          taskId: 'unattributed-monitor',
          result: 'UNATTRIBUTED_MONITOR',
          sourceTurnId: undefined,
        },
        {
          kind: 'workflow',
          notify: () =>
            workflowNotification()(
              'workflow complete',
              'UNATTRIBUTED_WORKFLOW',
              {
                runId: 'unattributed-workflow',
                status: 'completed',
              },
            ),
          taskId: 'unattributed-workflow',
          result: 'UNATTRIBUTED_WORKFLOW',
          sourceTurnId: undefined,
        },
      ])(
        'leaves an earlier-turn or unattributed $kind result for automatic admission',
        async ({ notify, taskId, result, sourceTurnId }) => {
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(async () => {
              notify();
              return completedText('New user answer');
            })
            .mockResolvedValue(completedText('Earlier result handled'));
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'new question' }],
          });
          await vi.waitFor(() =>
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
          );
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            '_qwencode/start_turn',
            expect.objectContaining({
              source: 'background_notification',
              taskId,
            }),
          );
          const startTurn = vi
            .mocked(mockClient.extMethod)
            .mock.calls.find(([method]) => method === '_qwencode/start_turn');
          if (sourceTurnId) {
            expect(startTurn?.[1]).toEqual(
              expect.objectContaining({ sourceTurnId }),
            );
          } else {
            expect(startTurn?.[1]).not.toHaveProperty('sourceTurnId');
          }
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
          ).toEqual(expect.arrayContaining([{ text: result }]));
          await vi.waitFor(() =>
            expect(session.getBackgroundTurn()).toBeUndefined(),
          );
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          const startTurnIndex = vi
            .mocked(mockClient.extMethod)
            .mock.calls.findIndex(
              ([method]) => method === '_qwencode/start_turn',
            );
          expect(
            vi.mocked(mockClient.extMethod).mock.invocationCallOrder[
              startTurnIndex
            ],
          ).toBeLessThan(
            vi.mocked(mockChat.sendMessageStream).mock.invocationCallOrder[1],
          );
        },
      );

      it('leaves an earlier-turn result for a separately admitted automatic execution', async () => {
        const notify = notification();
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(async () => {
            notify('older worker complete', 'OLDER_RESULT', {
              agentId: 'old-worker',
              status: 'completed',
              sourceTurnId: 'older-turn',
            });
            return completedText('New user answer');
          })
          .mockResolvedValue(completedText('Older result handled'));
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'new question' }],
        });
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
        );
        expect(mockClient.extMethod).toHaveBeenCalledWith(
          '_qwencode/start_turn',
          expect.objectContaining({
            source: 'background_notification',
            taskId: 'old-worker',
            sourceTurnId: 'older-turn',
          }),
        );
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
        ).toEqual(expect.arrayContaining([{ text: 'OLDER_RESULT' }]));
        await vi.waitFor(() =>
          expect(session.getBackgroundTurn()).toBeUndefined(),
        );
      });

      it('consumes steering at a tool-free final boundary before emitting the terminal', async () => {
        pinLegacyLoop();
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(completedText('First automatic answer'))
          .mockResolvedValue(completedText('Steering incorporated'));
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        let steered = false;
        vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
          if (method === '_qwencode/start_turn') return { accepted: true };
          if (method === 'craft/drainMidTurnQueue' && !steered) {
            steered = true;
            return { messages: ['USER_STEERING'], hasQueuedPrompt: false };
          }
          return { messages: [], hasQueuedPrompt: false };
        });
        notification()('worker complete', 'RESULT', {
          agentId: 'worker',
          status: 'completed',
        });
        await vi.waitFor(() =>
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            '_qwencode/end_turn',
            expect.objectContaining({ source: 'background_notification' }),
          ),
        );
        const start = vi
          .mocked(mockClient.extMethod)
          .mock.calls.find(([method]) => method === '_qwencode/start_turn')!;
        expect(mockClient.extMethod).toHaveBeenCalledWith(
          'craft/drainMidTurnQueue',
          expect.objectContaining({ promptId: start[1]['turnId'] }),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
        expect(
          JSON.stringify(
            vi.mocked(mockChat.sendMessageStream).mock.calls[2][1].message,
          ),
        ).toContain('USER_STEERING');
        const responses = vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.map(([call]) => call.update)
          .filter(
            (update) =>
              update._meta?.['source'] === 'background_notification_response',
          );
        expect(
          responses.map(
            (update) =>
              (update._meta?.['backgroundTask'] as { turnComplete: boolean })
                .turnComplete,
          ),
        ).toEqual([false, false, true]);
      });

      it('retains waiting results on explicit stop and resumes only after user input', async () => {
        let automaticSignal: AbortSignal | undefined;
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockImplementationOnce(async (_model, request) => {
            automaticSignal = request.config.abortSignal;
            await new Promise<void>((resolve) =>
              automaticSignal!.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            );
            return createEmptyStream();
          })
          .mockImplementation(async () => createEmptyStream());
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start' }],
        });
        const notify = notification();
        notify('one', 'ONE', { agentId: 'one', status: 'completed' });
        await vi.waitFor(() => expect(automaticSignal).toBeDefined());
        notify('two', 'TWO', { agentId: 'two', status: 'completed' });
        await session.cancelPendingPrompt();
        await vi.waitFor(() =>
          expect(session.getBackgroundTurn()).toBeUndefined(),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(session.collectActiveWorkHolds()).toEqual(
          expect.arrayContaining([{ category: 'notification', id: 'two' }]),
        );
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'resume' }],
        });
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(4),
        );
        expect(
          vi.mocked(mockChat.sendMessageStream).mock.calls[3][1].message,
        ).toEqual(expect.arrayContaining([{ text: 'TWO' }]));
      });
    });

    it('drains background task notifications through ACP after the prompt is idle', async () => {
      pinLegacyLoop();
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  {
                    content: {
                      parts: [{ text: 'I saw the background result.' }],
                    },
                  },
                ],
              },
            },
          ]),
        );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: {
          agentId: string;
          status: string;
          toolUseId?: string;
          todoWorkChainId?: string;
          label?: string;
        },
      ) => void;

      callback(
        'Background agent "worker" completed.',
        '<task-notification><status>completed</status></task-notification>',
        {
          agentId: 'agent-1',
          status: 'completed',
          toolUseId: 'tool-1',
          todoWorkChainId: 'work-chain-1',
          label: 'worker',
        },
      );

      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      expect(mockChat.sendMessageStream).toHaveBeenNthCalledWith(
        2,
        'qwen3-code-plus',
        {
          message: [
            {
              text: '<task-notification><status>completed</status></task-notification>',
            },
          ],
          config: { abortSignal: expect.any(AbortSignal) },
        },
        expect.stringMatching(/^test-session-id########notification[\w-]+$/),
        undefined,
        { isSessionTurn: false, retractToolCallsOnRetry: true },
      );
      expect(mockChatRecordingService.recordNotification).toHaveBeenCalledWith(
        [
          {
            text: '<task-notification><status>completed</status></task-notification>',
          },
        ],
        'Background agent "worker" completed.',
        {
          taskId: 'agent-1',
          status: 'completed',
          kind: 'agent',
          toolUseId: 'tool-1',
        },
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Background agent "worker" completed.',
          },
          _meta: {
            backgroundTurn: expect.objectContaining({
              taskId: 'agent-1',
              kind: 'agent',
              turnId: expect.any(String),
            }),
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: {
              taskId: 'agent-1',
              status: 'completed',
              kind: 'agent',
              toolUseId: 'tool-1',
            },
          },
        },
      });
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'I saw the background result.' },
          _meta: {
            backgroundTurn: expect.objectContaining({
              taskId: 'agent-1',
              kind: 'agent',
              turnId: expect.any(String),
            }),
            source: 'background_notification_response',
            qwenDiscreteMessage: true,
            backgroundTask: {
              taskId: 'agent-1',
              status: 'completed',
              kind: 'agent',
              toolUseId: 'tool-1',
              label: 'worker',
              turnId: expect.stringMatching(
                /^test-session-id########notification[\w-]+$/,
              ),
              turnComplete: false,
            },
          },
        },
      });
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

    it('emits one terminal marker after all background notification response segments', async () => {
      pinLegacyLoop();
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/test.txt' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'file contents',
          }),
        }),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'I will inspect first.' }] } },
                ],
                functionCalls: [
                  {
                    id: 'call-1',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'The final finding.' }] } },
                ],
              },
            },
          ]),
        );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      mockChatRecordingService.recordTurnStarted.mockClear();

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; label?: string },
      ) => void;
      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
        label: 'worker',
      });

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            _meta: expect.objectContaining({
              source: 'background_notification_response',
              backgroundTask: expect.objectContaining({ turnComplete: true }),
            }),
          }),
        });
      });
      const responses = (
        mockClient.sessionUpdate as ReturnType<typeof vi.fn>
      ).mock.calls
        .map(([params]) => params as SessionNotification)
        .filter(
          (params) =>
            params.update._meta?.['source'] ===
            'background_notification_response',
        );
      const responseTurnIds = responses.map(
        (params) =>
          (
            params.update._meta?.['backgroundTask'] as
              | { turnId?: string }
              | undefined
          )?.turnId,
      );
      expect(responseTurnIds[0]).toMatch(
        /^test-session-id########notification[\w-]+$/,
      );
      expect(responseTurnIds[1]).toBe(responseTurnIds[0]);
      expect(responseTurnIds[2]).toBe(responseTurnIds[0]);
      // The notification and its tool-result continuation both stay out of the
      // foreground ledger (P2): every notification send carries isSessionTurn
      // false, so a fallback the notification exhausts cannot skip a recovered
      // fallback for the live turn. Call 0 is the user prompt; the rest are the
      // notification's own sends.
      const notificationSends = (
        mockChat.sendMessageStream as ReturnType<typeof vi.fn>
      ).mock.calls.slice(1);
      expect(notificationSends.length).toBeGreaterThanOrEqual(2);
      expect(mockChatRecordingService.recordTurnStarted).toHaveBeenCalledOnce();
      for (const send of notificationSends) {
        expect(send[4]).toMatchObject({ isSessionTurn: false });
      }
      expect(responses).toEqual([
        expect.objectContaining({
          update: expect.objectContaining({
            content: { type: 'text', text: 'I will inspect first.' },
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'agent-1',
                turnComplete: false,
              }),
            }),
          }),
        }),
        expect.objectContaining({
          update: expect.objectContaining({
            content: { type: 'text', text: 'The final finding.' },
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'agent-1',
                turnComplete: false,
              }),
            }),
          }),
        }),
        expect.objectContaining({
          update: expect.objectContaining({
            content: { type: 'text', text: '' },
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'agent-1',
                turnComplete: true,
              }),
            }),
          }),
        }),
      ]);
    });

    it('marks a buffered background response partial when a later model iteration fails', async () => {
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/test.txt' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'file contents',
          }),
        }),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'Partial finding.' }] } },
                ],
                functionCalls: [
                  {
                    id: 'call-1',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]),
        )
        .mockRejectedValueOnce(new Error('model failed'));

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; label?: string },
      ) => void;
      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
        label: 'worker',
      });

      const sessionUpdate = mockClient.sessionUpdate as ReturnType<
        typeof vi.fn
      >;
      await vi.waitFor(() => {
        expect(
          sessionUpdate.mock.calls.filter(
            ([params]) =>
              (params as SessionNotification).update._meta?.['source'] ===
              'background_notification_response',
          ),
        ).toHaveLength(2);
      });
      const responseCallIndexes = sessionUpdate.mock.calls
        .map(([params], index) => ({
          index,
          params: params as SessionNotification,
        }))
        .filter(
          ({ params }) =>
            params.update._meta?.['source'] ===
            'background_notification_response',
        );
      const responses = responseCallIndexes.map(({ params }) => params);
      expect(responses).toEqual([
        expect.objectContaining({
          update: expect.objectContaining({
            content: { type: 'text', text: 'Partial finding.' },
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'agent-1',
                turnComplete: false,
              }),
            }),
          }),
        }),
        expect.objectContaining({
          update: expect.objectContaining({
            content: { type: 'text', text: '' },
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'agent-1',
                turnComplete: true,
                partial: true,
              }),
            }),
          }),
        }),
      ]);
      const endTurnCallIndex = (
        mockClient.extNotification as ReturnType<typeof vi.fn>
      ).mock.calls.findIndex(
        ([method, params]) =>
          method === '_qwencode/end_turn' &&
          (params as { source?: string }).source === 'background_notification',
      );
      expect(endTurnCallIndex).toBeGreaterThanOrEqual(0);
      expect(
        sessionUpdate.mock.invocationCallOrder[
          responseCallIndexes.at(-1)!.index
        ],
      ).toBeLessThan(
        (mockClient.extNotification as ReturnType<typeof vi.fn>).mock
          .invocationCallOrder[endTurnCallIndex]!,
      );
    });

    it('completes a buffered response when the final model iteration is empty', async () => {
      const sessionUpdate = mockClient.sessionUpdate as ReturnType<
        typeof vi.fn
      >;
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/test.txt' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'file contents',
          }),
        }),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'Buffered finding.' }] } },
                ],
                functionCalls: [
                  {
                    id: 'call-1',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });
      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string },
      ) => void;
      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
      });

      await vi.waitFor(() => {
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          '_qwencode/end_turn',
          expect.objectContaining({ source: 'background_notification' }),
        );
      });
      const terminalUpdateIndex = sessionUpdate.mock.calls.findIndex(
        ([{ update }]) => {
          const content = (
            update as { content?: { type?: string; text?: string } }
          ).content;
          const backgroundTask = update._meta?.['backgroundTask'] as
            | { turnComplete?: boolean }
            | undefined;
          return (
            content?.type === 'text' &&
            content.text === '' &&
            backgroundTask?.turnComplete === true
          );
        },
      );
      const endTurnCallIndex = (
        mockClient.extNotification as ReturnType<typeof vi.fn>
      ).mock.calls.findIndex(
        ([method, params]) =>
          method === '_qwencode/end_turn' &&
          (params as { source?: string }).source === 'background_notification',
      );
      expect(terminalUpdateIndex).toBeGreaterThanOrEqual(0);
      // The terminal marker reaches the client before end_turn.
      expect(
        sessionUpdate.mock.invocationCallOrder[terminalUpdateIndex],
      ).toBeLessThan(
        (mockClient.extNotification as ReturnType<typeof vi.fn>).mock
          .invocationCallOrder[endTurnCallIndex]!,
      );
    });

    it('completes a buffered background response when the turn is cancelled', async () => {
      let toolStarted!: () => void;
      const toolRunning = new Promise<void>((resolve) => {
        toolStarted = resolve;
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/test.txt' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn(async (...args: unknown[]) => {
            const signal = args.find(
              (arg): arg is AbortSignal => arg instanceof AbortSignal,
            );
            toolStarted();
            if (signal && !signal.aborted) {
              await new Promise<void>((resolve) => {
                signal.addEventListener('abort', () => resolve(), {
                  once: true,
                });
              });
            }
            return {
              llmContent: 'file contents',
              returnDisplay: 'file contents',
            };
          }),
        }),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'Partial finding.' }] } },
                ],
                functionCalls: [
                  {
                    id: 'call-1',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; label?: string },
      ) => void;
      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
        label: 'worker',
      });

      await toolRunning;
      await session.cancelPendingPrompt();

      const extNotification = mockClient.extNotification as ReturnType<
        typeof vi.fn
      >;
      await vi.waitFor(() => {
        expect(extNotification).toHaveBeenCalledWith('_qwencode/end_turn', {
          sessionId: 'test-session-id',
          reason: 'cancelled',
          source: 'background_notification',
          turnId: expect.stringMatching(
            /^test-session-id########notification[\w-]+$/,
          ),
        });
      });

      const sessionUpdate = mockClient.sessionUpdate as ReturnType<
        typeof vi.fn
      >;
      const markerIndex = sessionUpdate.mock.calls.findIndex(([params]) => {
        const update = (params as SessionNotification).update;
        const backgroundTask = update._meta?.['backgroundTask'] as
          | { turnComplete?: boolean; partial?: boolean }
          | undefined;
        return (
          update._meta?.['source'] === 'background_notification_response' &&
          backgroundTask?.turnComplete === true &&
          backgroundTask?.partial === true
        );
      });
      expect(markerIndex).toBeGreaterThanOrEqual(0);
      expect(
        (sessionUpdate.mock.calls[markerIndex]![0] as SessionNotification)
          .update,
      ).toMatchObject({
        content: { type: 'text', text: '' },
      });
      const endTurnIndex = extNotification.mock.calls.findIndex(
        ([method, params]) =>
          method === '_qwencode/end_turn' &&
          (params as { source?: string }).source === 'background_notification',
      );
      expect(endTurnIndex).toBeGreaterThanOrEqual(0);
      expect(sessionUpdate.mock.invocationCallOrder[markerIndex]).toBeLessThan(
        extNotification.mock.invocationCallOrder[endTurnIndex]!,
      );
    });

    it('completes a buffered background response cancelled mid-stream', async () => {
      let thirdStreamStarted!: () => void;
      const thirdStream = new Promise<void>((resolve) => {
        thirdStreamStarted = resolve;
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/test.txt' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'file contents',
          }),
        }),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'Partial finding.' }] } },
                ],
                functionCalls: [
                  {
                    id: 'call-1',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]),
        )
        .mockImplementationOnce(
          async (
            _model: string,
            params: { config: { abortSignal: AbortSignal } },
          ) => {
            const signal = params.config.abortSignal;
            thirdStreamStarted();
            return (async function* () {
              await new Promise<void>((resolve) => {
                if (signal.aborted) {
                  resolve();
                  return;
                }
                signal.addEventListener('abort', () => resolve(), {
                  once: true,
                });
              });
              yield {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    { content: { parts: [{ text: 'Never delivered.' }] } },
                  ],
                },
              };
            })();
          },
        );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; label?: string },
      ) => void;
      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
        label: 'worker',
      });

      await thirdStream;
      await session.cancelPendingPrompt();

      const extNotification = mockClient.extNotification as ReturnType<
        typeof vi.fn
      >;
      await vi.waitFor(() => {
        expect(extNotification).toHaveBeenCalledWith('_qwencode/end_turn', {
          sessionId: 'test-session-id',
          reason: 'cancelled',
          source: 'background_notification',
          turnId: expect.stringMatching(
            /^test-session-id########notification[\w-]+$/,
          ),
        });
      });

      const sessionUpdate = mockClient.sessionUpdate as ReturnType<
        typeof vi.fn
      >;
      const markerIndex = sessionUpdate.mock.calls.findIndex(([params]) => {
        const update = (params as SessionNotification).update;
        const backgroundTask = update._meta?.['backgroundTask'] as
          | { turnComplete?: boolean; partial?: boolean }
          | undefined;
        return (
          update._meta?.['source'] === 'background_notification_response' &&
          backgroundTask?.turnComplete === true &&
          backgroundTask?.partial === true
        );
      });
      expect(markerIndex).toBeGreaterThanOrEqual(0);
      const endTurnIndex = extNotification.mock.calls.findIndex(
        ([method, params]) =>
          method === '_qwencode/end_turn' &&
          (params as { source?: string }).source === 'background_notification',
      );
      expect(sessionUpdate.mock.invocationCallOrder[markerIndex]).toBeLessThan(
        extNotification.mock.invocationCallOrder[endTurnIndex]!,
      );
      expect(
        sessionUpdate.mock.calls.some(
          ([params]) =>
            (
              (params as SessionNotification).update as {
                content?: { text?: string };
              }
            ).content?.text === 'Never delivered.',
        ),
      ).toBe(false);
    });

    it('labels a background shell response from its registry entry', async () => {
      mockBackgroundShellRegistry.getAll.mockReturnValue([
        { id: 'shell-1', status: 'completed', description: 'npm test' },
      ]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  {
                    content: {
                      parts: [{ text: 'The shell finished successfully.' }],
                    },
                  },
                ],
              },
            },
          ]),
        );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background shell' }],
      });

      const callback = mockBackgroundShellRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { shellId: string; status: string },
      ) => void;
      callback(
        'Background shell "npm test" completed.',
        '<task-notification><kind>shell</kind></task-notification>',
        { shellId: 'shell-1', status: 'completed' },
      );

      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'The shell finished successfully.',
            },
            _meta: {
              backgroundTurn: expect.objectContaining({
                taskId: 'shell-1',
                kind: 'shell',
                turnId: expect.any(String),
                startedAt: expect.any(Number),
              }),
              source: 'background_notification_response',
              qwenDiscreteMessage: true,
              backgroundTask: {
                taskId: 'shell-1',
                status: 'completed',
                kind: 'shell',
                toolUseId: undefined,
                label: 'npm test',
                turnId: expect.stringMatching(
                  /^test-session-id########notification[\w-]+$/,
                ),
                turnComplete: false,
              },
            },
          },
        });
      });
    });

    it('does not emit an empty completion marker without buffered response text', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string },
      ) => void;
      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
      });

      await vi.waitFor(() => {
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          '_qwencode/end_turn',
          expect.objectContaining({ source: 'background_notification' }),
        );
      });
      expect(
        (mockClient.sessionUpdate as ReturnType<typeof vi.fn>).mock.calls.some(
          ([params]) =>
            (params as SessionNotification).update._meta?.['source'] ===
            'background_notification_response',
        ),
      ).toBe(false);
    });

    it('attaches structured agent metadata built from the canonical entry label', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [{ content: { parts: [{ text: 'done' }] } }],
              },
            },
          ]),
        );
      mockBackgroundTaskRegistry.getAll.mockReturnValue([
        {
          id: 'agent-1',
          description: 'worker task',
          subagentType: 'Explore',
          isBackgrounded: true,
          status: 'completed',
          notified: false,
        },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;

      callback(
        'Background agent "Explore: worker task" completed.',
        '<task-notification><status>completed</status></task-notification>',
        {
          agentId: 'agent-1',
          status: 'completed',
          toolUseId: 'tool-1',
        },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            _meta: expect.objectContaining({
              source: 'background_notification',
              backgroundTask: expect.objectContaining({
                taskId: 'agent-1',
                status: 'completed',
                kind: 'agent',
                description: 'Explore: worker task',
              }),
            }),
          }),
        });
      });
      expect(mockChatRecordingService.recordNotification).toHaveBeenCalledWith(
        expect.any(Array),
        'Background agent "Explore: worker task" completed.',
        expect.objectContaining({
          taskId: 'agent-1',
          status: 'completed',
          kind: 'agent',
          description: 'Explore: worker task',
        }),
      );
      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            content: { type: 'text', text: 'done' },
            _meta: expect.objectContaining({
              source: 'background_notification_response',
              backgroundTask: expect.objectContaining({
                label: 'worker task',
                turnComplete: false,
              }),
            }),
          }),
        });
      });
    });

    it('does not use an agent description as the response label', async () => {
      mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'done' }] } }],
            },
          },
        ]),
      );

      await expect(
        session.enqueueBackgroundNotification({
          displayText: 'Background agent completed.',
          modelText: '<task-notification />',
          taskId: 'agent-without-label',
          status: 'completed',
          kind: 'agent',
          structured: { description: 'Explore: worker task' },
        }),
      ).resolves.toEqual({ accepted: true });

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            content: { type: 'text', text: 'done' },
            _meta: expect.objectContaining({
              source: 'background_notification_response',
              backgroundTask: expect.not.objectContaining({
                label: expect.anything(),
              }),
            }),
          }),
        });
      });
    });

    it('attaches structured monitor metadata with event and dropped-line counts', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      mockMonitorRegistry.getAll.mockReturnValue([
        { id: 'monitor-1', description: 'logs', droppedLines: 3 },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start monitor' }],
      });

      const callback = mockMonitorRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: {
          monitorId: string;
          status: string;
          eventCount?: number;
          toolUseId?: string;
        },
      ) => void;

      callback(
        'Monitor "logs" completed. (5 events, 3 lines dropped due to throttling)',
        '<task-notification><kind>monitor</kind></task-notification>',
        { monitorId: 'monitor-1', status: 'completed', eventCount: 5 },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            _meta: expect.objectContaining({
              source: 'background_notification',
              backgroundTask: expect.objectContaining({
                taskId: 'monitor-1',
                status: 'completed',
                kind: 'monitor',
                description: 'logs',
                eventCount: 5,
                droppedLines: 3,
              }),
            }),
          }),
        });
      });
    });

    it('attaches structured shell metadata from the shell registry entry', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      mockBackgroundShellRegistry.getAll.mockReturnValue([
        { id: 'shell-1', description: 'npm test' },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background shell' }],
      });

      const callback = mockBackgroundShellRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { shellId: string; status: string },
      ) => void;

      callback(
        'Background shell "npm test" completed.',
        '<task-notification><kind>shell</kind></task-notification>',
        { shellId: 'shell-1', status: 'completed' },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            _meta: expect.objectContaining({
              source: 'background_notification',
              backgroundTask: expect.objectContaining({
                taskId: 'shell-1',
                status: 'completed',
                kind: 'shell',
                commandLabel: 'npm test',
              }),
            }),
          }),
        });
      });
    });

    it('sanitizes, collapses, and truncates structured notification labels', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      // Bidi override + newline must be stripped, TAB collapsed, and labels
      // over 80 chars truncated to exactly 80 ending in '...'.
      mockMonitorRegistry.getAll.mockReturnValue([
        {
          id: 'monitor-1',
          description: `a\u202eb\tc\n${'x'.repeat(90)}`,
          droppedLines: 0,
        },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start monitor' }],
      });

      const callback = mockMonitorRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { monitorId: string; status: string; eventCount?: number },
      ) => void;

      callback(
        'Monitor "a..." completed.',
        '<task-notification><kind>monitor</kind></task-notification>',
        { monitorId: 'monitor-1', status: 'completed', eventCount: 1 },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            _meta: expect.objectContaining({
              backgroundTurn: expect.objectContaining({
                kind: 'monitor',
                taskId: 'monitor-1',
                label: 'ab c ' + 'x'.repeat(72) + '...',
              }),
              backgroundTask: expect.objectContaining({
                taskId: 'monitor-1',
                description: 'ab c ' + 'x'.repeat(72) + '...',
              }),
            }),
          }),
        });
      });
    });

    it('sanitizes and truncates the shell commandLabel branch', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      // The shell branch reads the raw registry entry description (the
      // registry only sanitizes its own displayText), so it must pin the
      // same bidi/control stripping and 80-code-point cap independently.
      mockBackgroundShellRegistry.getAll.mockReturnValue([
        {
          id: 'shell-1',
          description: `a\u202eb\tc\n${'x'.repeat(90)}`,
          toolUseId: 'call_shell_1',
        },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background shell' }],
      });

      const callback = mockBackgroundShellRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { shellId: string; status: string; toolUseId?: string },
      ) => void;

      callback(
        'Background shell "a..." completed.',
        '<task-notification><kind>shell</kind></task-notification>',
        { shellId: 'shell-1', status: 'completed', toolUseId: 'call_shell_1' },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            _meta: expect.objectContaining({
              backgroundTurn: expect.objectContaining({
                kind: 'shell',
                taskId: 'shell-1',
                label: 'ab c ' + 'x'.repeat(72) + '...',
                toolUseId: 'call_shell_1',
              }),
              backgroundTask: expect.objectContaining({
                taskId: 'shell-1',
                kind: 'shell',
                commandLabel: 'ab c ' + 'x'.repeat(72) + '...',
              }),
            }),
          }),
        });
      });
    });

    it('sanitizes the agent description branch built from the entry label', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      // buildBackgroundEntryLabel pre-truncates the description at 40
      // chars; bidi controls inside that window must still be stripped by
      // the Session-side sanitization of the composed agent label.
      mockBackgroundTaskRegistry.getAll.mockReturnValue([
        {
          id: 'agent-1',
          description: `a\u202eb\tc\n${'x'.repeat(90)}`,
          subagentType: 'Explore',
          isBackgrounded: true,
          status: 'completed',
          notified: false,
        },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;

      callback(
        'Background agent "a..." completed.',
        '<task-notification><status>completed</status></task-notification>',
        {
          agentId: 'agent-1',
          status: 'completed',
          toolUseId: 'tool-1',
        },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'agent-1',
                kind: 'agent',
                description: 'Explore: ab c ' + 'x'.repeat(33) + '\u2026',
              }),
            }),
          }),
        });
      });
    });

    it('truncates astral (emoji) labels on a code-point boundary', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      // 90 code points / 180 UTF-16 units — the cut must land on a whole
      // code point (77 emoji + '...'), never splitting a surrogate pair.
      mockMonitorRegistry.getAll.mockReturnValue([
        {
          id: 'monitor-1',
          description: '\u{1F600}'.repeat(90),
          droppedLines: 0,
        },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start monitor' }],
      });

      const callback = mockMonitorRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { monitorId: string; status: string; eventCount?: number },
      ) => void;

      callback(
        'Monitor "…" completed.',
        '<task-notification><kind>monitor</kind></task-notification>',
        { monitorId: 'monitor-1', status: 'completed', eventCount: 1 },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'monitor-1',
                description: '\u{1F600}'.repeat(77) + '...',
              }),
            }),
          }),
        });
      });
    });

    it('leaves an exactly-80-char label unchanged', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      // Exactly at the cap: the boundary is inclusive, no fake ellipsis.
      mockMonitorRegistry.getAll.mockReturnValue([
        { id: 'monitor-1', description: 'x'.repeat(80), droppedLines: 0 },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start monitor' }],
      });

      const callback = mockMonitorRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { monitorId: string; status: string; eventCount?: number },
      ) => void;

      callback(
        'Monitor "…" completed.',
        '<task-notification><kind>monitor</kind></task-notification>',
        { monitorId: 'monitor-1', status: 'completed', eventCount: 1 },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'monitor-1',
                description: 'x'.repeat(80),
              }),
            }),
          }),
        });
      });
    });

    it('leaves an astral label at the 80-code-point cap unchanged', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      // 80 code points but 160 UTF-16 units: the cap is measured in code
      // points, so this must NOT be "truncated" into a longer string.
      mockMonitorRegistry.getAll.mockReturnValue([
        {
          id: 'monitor-1',
          description: '\u{1F600}'.repeat(80),
          droppedLines: 0,
        },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start monitor' }],
      });

      const callback = mockMonitorRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { monitorId: string; status: string; eventCount?: number },
      ) => void;

      callback(
        'Monitor "…" completed.',
        '<task-notification><kind>monitor</kind></task-notification>',
        { monitorId: 'monitor-1', status: 'completed', eventCount: 1 },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'monitor-1',
                description: '\u{1F600}'.repeat(80),
              }),
            }),
          }),
        });
      });
    });

    it('collapses whitespace in short structured labels', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      mockMonitorRegistry.getAll.mockReturnValue([
        { id: 'monitor-1', description: 'logs\t\tserver', droppedLines: 0 },
      ]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start monitor' }],
      });

      const callback = mockMonitorRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { monitorId: string; status: string; eventCount?: number },
      ) => void;

      callback(
        'Monitor "logs server" completed.',
        '<task-notification><kind>monitor</kind></task-notification>',
        { monitorId: 'monitor-1', status: 'completed', eventCount: 1 },
      );

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            _meta: expect.objectContaining({
              backgroundTask: expect.objectContaining({
                taskId: 'monitor-1',
                description: 'logs server',
              }),
            }),
          }),
        });
      });
    });

    it('fires MessageDisplay with cumulative text and a single is_final for a background notification response', async () => {
      // The background-notification loop (Session.ts ~line 3638) creates its
      // own MessageDisplayDispatcher, independent of the ACP prompt path's —
      // a regression here would not be caught by the prompt-path test alone.
      const messageBus = { request: vi.fn().mockResolvedValue({}) };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation(
          (eventName: string) => eventName === 'MessageDisplay',
        );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  {
                    content: {
                      parts: [{ text: 'I saw the background result.' }],
                    },
                  },
                ],
              },
            },
          ]),
        );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;

      callback(
        'Background agent "worker" completed.',
        '<task-notification><status>completed</status></task-notification>',
        {
          agentId: 'agent-1',
          status: 'completed',
          toolUseId: 'tool-1',
        },
      );

      await vi.waitFor(() => {
        const finals = messageBus.request.mock.calls.filter(
          ([request]) =>
            request.eventName === 'MessageDisplay' && request.input.is_final,
        );
        expect(finals).toHaveLength(1);
      });

      const messageDisplayCalls = messageBus.request.mock.calls.filter(
        ([request]) => request.eventName === 'MessageDisplay',
      );
      const finalCall = messageDisplayCalls[messageDisplayCalls.length - 1][0];
      expect(finalCall.input).toMatchObject({
        displayed_text: 'I saw the background result.',
        is_final: true,
      });
    });

    it('suppresses is_final for MessageDisplay when a background notification response is cancelled mid-stream', async () => {
      let releaseNotification: () => void;
      const notificationGate = new Promise<void>((resolve) => {
        releaseNotification = resolve;
      });
      async function* notificationStream() {
        yield {
          type: core.StreamEventType.CHUNK,
          value: {
            candidates: [
              { content: { parts: [{ text: 'partial background reply' }] } },
            ],
          },
        };
        await notificationGate;
      }

      const messageBus = { request: vi.fn().mockResolvedValue({}) };
      mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation(
          (eventName: string) => eventName === 'MessageDisplay',
        );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(notificationStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;

      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
      });

      // Wait until the notification's own streamed send has started (the
      // dispatcher exists and has received the first chunk) rather than for
      // a mid-stream MessageDisplay flush, which is debounced (~200ms) and
      // may not be due yet by the time we cancel.
      await vi.waitFor(() =>
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
      );

      await session.cancelPendingPrompt();
      releaseNotification!();

      const finals = messageBus.request.mock.calls.filter(
        ([request]) =>
          request.eventName === 'MessageDisplay' && request.input.is_final,
      );
      expect(finals).toHaveLength(0);
    });

    it('completes buffered notification output when cancellation stops a tool run', async () => {
      let releaseTool!: () => void;
      let reportToolStarted!: () => void;
      const toolStarted = new Promise<void>((resolve) => {
        reportToolStarted = resolve;
      });
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/test.txt' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn(async () => {
            reportToolStarted();
            await toolGate;
            return {
              llmContent: 'file contents',
              returnDisplay: 'file contents',
            };
          }),
        }),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'Buffered finding.' }] } },
                ],
                functionCalls: [
                  {
                    id: 'call-1',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]),
        );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });
      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string },
      ) => void;
      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
      });

      await toolStarted;
      const cancel = session.cancelPendingPrompt();
      releaseTool();
      await cancel;
      await vi.waitFor(() => {
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          '_qwencode/end_turn',
          {
            sessionId: 'test-session-id',
            reason: 'cancelled',
            source: 'background_notification',
            turnId: expect.stringMatching(
              /^test-session-id########notification[\w-]+$/,
            ),
          },
        );
      });

      const sessionUpdate = mockClient.sessionUpdate as ReturnType<
        typeof vi.fn
      >;
      const markerIndex = sessionUpdate.mock.calls.findIndex(([params]) => {
        const update = (params as SessionNotification).update;
        const content = (
          update as { content?: { type?: string; text?: string } }
        ).content;
        const backgroundTask = update._meta?.['backgroundTask'] as
          | { partial?: boolean; turnComplete?: boolean }
          | undefined;
        return (
          content?.type === 'text' &&
          content.text === '' &&
          update._meta?.['source'] === 'background_notification_response' &&
          backgroundTask?.turnComplete === true &&
          backgroundTask.partial === true
        );
      });
      const endTurnIndex = (
        mockClient.extNotification as ReturnType<typeof vi.fn>
      ).mock.calls.findIndex(
        ([method, params]) =>
          method === '_qwencode/end_turn' &&
          (params as { source?: string }).source === 'background_notification',
      );
      expect(markerIndex).toBeGreaterThanOrEqual(0);
      expect(sessionUpdate.mock.invocationCallOrder[markerIndex]).toBeLessThan(
        (mockClient.extNotification as ReturnType<typeof vi.fn>).mock
          .invocationCallOrder[endTurnIndex]!,
      );
    });

    it('cancels an in-flight background notification prompt', async () => {
      pinLegacyLoop();
      const notificationCompression = {
        signal: undefined as AbortSignal | undefined,
      };
      mockLlmClient.tryCompressChat = vi
        .fn()
        .mockResolvedValueOnce({
          originalTokenCount: 0,
          newTokenCount: 0,
          compressionStatus: core.CompressionStatus.NOOP,
        })
        .mockImplementationOnce(
          async (_promptId: string, _force: boolean, signal: AbortSignal) => {
            notificationCompression.signal = signal;
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
            return {
              originalTokenCount: 0,
              newTokenCount: 0,
              compressionStatus: core.CompressionStatus.NOOP,
            };
          },
        );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;

      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
      });

      await vi.waitFor(() => {
        expect(mockLlmClient.tryCompressChat).toHaveBeenCalledTimes(2);
      });

      await session.cancelPendingPrompt();

      expect(notificationCompression.signal?.aborted).toBe(true);
      await vi.waitFor(() => {
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          '_qwencode/end_turn',
          {
            sessionId: 'test-session-id',
            reason: 'cancelled',
            source: 'background_notification',
            turnId: expect.stringMatching(
              /^test-session-id########notification[\w-]+$/,
            ),
          },
        );
      });
    });

    it('aborts an in-flight background notification before accepting a user prompt', async () => {
      pinLegacyLoop();
      const noopCompression = {
        originalTokenCount: 0,
        newTokenCount: 0,
        compressionStatus: core.CompressionStatus.NOOP,
      };
      let notificationSignal: AbortSignal | undefined;
      mockLlmClient.tryCompressChat = vi
        .fn()
        .mockResolvedValueOnce(noopCompression)
        .mockImplementationOnce(
          async (_promptId: string, _force: boolean, signal: AbortSignal) => {
            notificationSignal = signal;
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
            return noopCompression;
          },
        )
        .mockResolvedValue(noopCompression);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;

      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
      });

      await vi.waitFor(() => {
        expect(notificationSignal).toBeDefined();
      });

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'interrupt notification' }],
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(notificationSignal?.aborted).toBe(true);
    });

    it('persists an accepted daemon completion before a user prompt can abort its turn', async () => {
      pinLegacyLoop();
      const noopCompression = {
        originalTokenCount: 0,
        newTokenCount: 0,
        compressionStatus: core.CompressionStatus.NOOP,
      };
      let notificationSignal: AbortSignal | undefined;
      mockLlmClient.tryCompressChat = vi
        .fn()
        .mockImplementationOnce(
          async (_promptId: string, _force: boolean, signal: AbortSignal) => {
            notificationSignal = signal;
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
            return noopCompression;
          },
        )
        .mockResolvedValue(noopCompression);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await expect(
        session.enqueueBackgroundNotification({
          displayText: 'Worker completed.',
          modelText: '<task-notification />',
          taskId: 'worker-race',
          status: 'completed',
          kind: 'agent',
        }),
      ).resolves.toEqual({ accepted: true });
      expect(
        mockChatRecordingService.recordNotificationStrict,
      ).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(notificationSignal).toBeDefined());

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'interrupt notification' }],
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(notificationSignal?.aborted).toBe(true);
      expect(
        mockChatRecordingService.recordNotification,
      ).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'records a daemon completion kept in history after cancellation (shared=%s)',
      async (shared) => {
        if (!shared) pinLegacyLoop();
        let markDisplayStarted!: () => void;
        const displayStarted = new Promise<void>((resolve) => {
          markDisplayStarted = resolve;
        });
        let finishDisplay!: () => void;
        const displayDone = new Promise<void>((resolve) => {
          finishDisplay = resolve;
        });
        const modelText = 'The background picnic plan is ready.';
        vi.mocked(mockClient.sessionUpdate).mockImplementation(
          async (params) => {
            if (params.update._meta?.['source'] === 'background_notification') {
              markDisplayStarted();
              await displayDone;
            }
          },
        );

        await expect(
          session.enqueueBackgroundNotification({
            displayText: 'Worker completed.',
            modelText,
            taskId: 'worker-kept',
            status: 'completed',
            kind: 'agent',
          }),
        ).resolves.toEqual({ accepted: true });
        try {
          await displayStarted;
          await session.cancelPendingPrompt();
        } finally {
          finishDisplay();
        }
        await session.waitForActiveTurnsToSettle();

        expect(mockChat.addHistory).toHaveBeenCalledWith(
          expect.objectContaining({
            role: 'user',
            parts: expect.arrayContaining([{ text: modelText }]),
          }),
        );
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordBackgroundNotificationDelivery,
        ).toHaveBeenCalledExactlyOnceWith('worker-kept');
      },
    );

    it('returns the per-prompt task id from create', async () => {
      const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock.calls[0][0];
      const result = { sessionId: 'worker', taskId: 'prompt-2' };
      vi.mocked(mockClient.extMethod).mockResolvedValueOnce(result);
      await expect(
        spawn?.({ prompt: 'p', completion: 'sent' }),
      ).resolves.toEqual(result);
    });

    it('binds queries to the current caller and aborts without waiting for ACP', async () => {
      const query = vi.mocked(mockConfig.setSubSessionQuerier).mock.calls[0][0];
      const controller = new AbortController();
      const ext = vi.mocked(mockClient.extMethod);
      ext.mockReturnValueOnce(new Promise(() => {}));
      const params = {
        taskIds: ['t'],
        mode: 'all' as const,
        timeoutMs: 30000,
        callerSessionId: 'forged',
      };
      const pending = query?.(params, controller.signal);
      const requestId = ext.mock.lastCall?.[1]?.['requestId'];
      expect(requestId).toBeTypeOf('string');
      expect(ext).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.querySubSessions,
        {
          ...params,
          callerSessionId: 'test-session-id',
          requestId,
        },
      );
      controller.abort();
      await expect(pending).rejects.toBe(controller.signal.reason);
      expect(ext).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.cancelSubSessionQuery,
        {
          callerSessionId: 'test-session-id',
          requestId,
        },
      );
    });

    it('registers query tools independently of create and honors their permissions', async () => {
      mockConfig.getSubSessionQuerier = vi.fn().mockReturnValue(vi.fn());
      mockConfig.getPermissionManager = vi.fn().mockReturnValue({
        getToolRegistrationStatus: (name: string) =>
          name === 'list_sub_sessions' ? 'registered' : 'deferred',
      });
      await registerCreateSubSessionTool(mockConfig);
      expect(mockToolRegistry.registerTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'list_sub_sessions' }),
      );
      expect(
        mockToolRegistry.registerPermissionDeferredFactory,
      ).toHaveBeenCalledWith('wait_sub_sessions', expect.any(Function));
      expect(mockToolRegistry.revealDeferredTool).not.toHaveBeenCalledWith(
        'wait_sub_sessions',
      );
      expect(mockLlmClient.setTools).toHaveBeenCalledTimes(1);
    });

    it('preserves Todo Stop Guard lineage for a sent sub-session completion', async () => {
      (
        session as unknown as {
          pendingPrompt: AbortController | null;
        }
      ).pendingPrompt = new AbortController();
      vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
        sessionId: 'worker-related',
      });
      const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock
        .calls[0]?.[0];
      expect(spawn).toBeTypeOf('function');
      await spawn?.({
        prompt: 'finish the delegated work',
        completion: 'sent',
      });

      await expect(
        session.enqueueBackgroundNotification({
          displayText: 'Worker completed.',
          modelText: '<task-notification />',
          taskId: 'worker-related',
          status: 'completed',
          kind: 'agent',
        }),
      ).resolves.toEqual({ accepted: true });

      expect(
        (
          session as unknown as {
            notificationQueue: Array<{
              taskId: string;
              continuesTodoStopGuardWorkChain: boolean;
            }>;
          }
        ).notificationQueue,
      ).toContainEqual(
        expect.objectContaining({
          taskId: 'worker-related',
          continuesTodoStopGuardWorkChain: true,
        }),
      );
    });

    it('forwards a target workspace and its YOLO requirement, surfacing the daemon refusal text', async () => {
      const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock
        .calls[0]?.[0];
      expect(spawn).toBeTypeOf('function');
      vi.mocked(mockClient.extMethod).mockRejectedValueOnce({
        code: -32603,
        message: 'Internal error',
        data: { details: 'No registered workspace matches "/x".' },
      });
      await expect(
        spawn?.({
          prompt: 'p',
          completion: 'first-turn',
          workspace: '/x',
          workspaceGeneration: 'generation-x',
          requiresYolo: true,
        }),
      ).rejects.toThrow('No registered workspace matches "/x".');
      expect(mockClient.extMethod).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        {
          prompt: 'p',
          completion: 'first-turn',
          workspace: '/x',
          workspaceGeneration: 'generation-x',
          requiresYolo: true,
          callerSessionId: 'test-session-id',
        },
      );
    });

    it('forwards AUTO approval markers on actual spawner requests', async () => {
      const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock
        .calls[0]?.[0];
      expect(spawn).toBeTypeOf('function');
      vi.mocked(mockClient.extMethod).mockResolvedValue({
        sessionId: 'child-auto',
        workspaceCwd: '/repos/b',
      });
      await spawn?.({
        prompt: 'delegate',
        completion: 'sent',
        workspace: 'repo-b-id',
        workspaceGeneration: 'generation-b',
        requiresAutoMode: true,
      });
      expect(mockClient.extMethod).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        expect.objectContaining({ requiresAutoMode: true }),
      );

      vi.mocked(mockClient.extMethod).mockClear();
      await spawn?.({
        prompt: 'delegate again',
        completion: 'sent',
        workspace: 'repo-b-id',
        workspaceGeneration: 'generation-b',
      });
      const [, params] = vi.mocked(mockClient.extMethod).mock.calls.at(-1)!;
      expect(params).not.toHaveProperty('requiresAutoMode');
      expect(params).not.toHaveProperty('requiresYolo');
    });

    it.each([true, false])(
      'returns the resolved workspace from the daemon with sameWorkspace: %s',
      async (expectedSameWorkspace) => {
        const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock
          .calls[0]?.[0];
        const resolveWorkspace = vi.mocked(mockConfig.setSubSessionSpawner).mock
          .calls[0]?.[1];
        expect(resolveWorkspace).toBeTypeOf('function');
        vi.mocked(mockClient.extMethod)
          .mockResolvedValueOnce({
            workspaceId: 'b-id',
            workspaceCwd: '/repos/b',
            workspaceGeneration: 'generation-b',
            sameWorkspace: expectedSameWorkspace,
          })
          .mockResolvedValueOnce({
            sessionId: 'child-id',
            workspaceCwd: '/repos/b',
          });
        const destination = await resolveWorkspace?.('b-id');
        expect(destination).toEqual({
          workspaceId: 'b-id',
          workspaceCwd: '/repos/b',
          workspaceGeneration: 'generation-b',
          sameWorkspace: expectedSameWorkspace,
        });
        expect(mockClient.extMethod).toHaveBeenLastCalledWith(
          SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace,
          { workspace: 'b-id', callerSessionId: 'test-session-id' },
        );
        await expect(
          spawn?.({
            prompt: 'p',
            completion: 'first-turn',
            workspace: 'b-id',
            workspaceGeneration: destination?.workspaceGeneration,
          }),
        ).resolves.toEqual({ sessionId: 'child-id', workspaceCwd: '/repos/b' });
      },
    );

    it.each([undefined, 'false', 0])(
      'rejects a non-boolean sameWorkspace binding (%s)',
      async (sameWorkspace) => {
        const resolveWorkspace = vi.mocked(mockConfig.setSubSessionSpawner).mock
          .calls[0]?.[1];
        vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
          workspaceId: 'b-id',
          workspaceCwd: '/repos/b',
          workspaceGeneration: 'generation-b',
          sameWorkspace,
        });
        await expect(resolveWorkspace?.('b-id')).rejects.toThrow(
          'create_sub_session: invalid workspace binding',
        );
      },
    );

    it.each([
      {
        label: 'Default',
        mode: ApprovalMode.DEFAULT,
        asks: true,
        launches: true,
      },
      {
        label: 'Auto Edit',
        mode: ApprovalMode.AUTO_EDIT,
        asks: true,
        launches: true,
      },
      {
        label: 'Auto classifier approval despite legacy allow',
        mode: ApprovalMode.AUTO,
        classify: true,
        asks: false,
        launches: true,
      },
      {
        label: 'manual confirmation in AUTO keeps its human provenance',
        mode: ApprovalMode.AUTO,
        askRule: '/repo-b',
        noAllow: true,
        asks: true,
        launches: true,
      },
      {
        label: 'Auto classifier block despite legacy allow',
        mode: ApprovalMode.AUTO,
        classify: true,
        block: true,
        asks: false,
        launches: false,
      },
      { label: 'YOLO', mode: ApprovalMode.YOLO, asks: false, launches: true },
      {
        label: 'same workspace Default',
        mode: ApprovalMode.DEFAULT,
        selector: 'repo-a-id',
        sameWorkspace: true,
        asks: false,
        launches: true,
      },
      {
        label: 'same workspace Auto Edit',
        mode: ApprovalMode.AUTO_EDIT,
        selector: 'repo-a-id',
        sameWorkspace: true,
        asks: false,
        launches: true,
      },
      {
        label: 'same workspace resolved ask',
        mode: ApprovalMode.DEFAULT,
        selector: 'repo-a-id',
        sameWorkspace: true,
        askRule: '/repo-a',
        noAllow: true,
        asks: true,
        launches: true,
      },
      {
        label: 'same workspace Plan',
        mode: ApprovalMode.PLAN,
        selector: 'repo-a-id',
        sameWorkspace: true,
        noAllow: true,
        asks: false,
        launches: false,
      },
      { label: 'Plan', mode: ApprovalMode.PLAN, asks: false, launches: false },
      {
        label: 'deny rule on requested selector',
        mode: ApprovalMode.YOLO,
        deny: 'repo-b-id',
        asks: false,
        launches: false,
      },
      {
        label: 'deny rule on resolved path',
        mode: ApprovalMode.YOLO,
        deny: '/repo-b',
        asks: false,
        launches: false,
      },
      {
        label: 'deny rule on resolved workspace ID',
        mode: ApprovalMode.YOLO,
        selector: '/repo-b',
        deny: 'repo-b-id',
        asks: false,
        launches: false,
      },
      {
        label: 'unoffered persistent selection',
        mode: ApprovalMode.DEFAULT,
        persist: true,
        asks: true,
        launches: false,
      },
      {
        label: 'ask rule on resolved path in YOLO',
        mode: ApprovalMode.YOLO,
        askRule: '/repo-b',
        noAllow: true,
        asks: true,
        launches: true,
      },
      {
        label: 'ask rule on resolved workspace ID in YOLO',
        mode: ApprovalMode.YOLO,
        selector: '/repo-b',
        askRule: 'repo-b-id',
        noAllow: true,
        asks: true,
        launches: true,
      },
      {
        label: 'omitted workspace',
        mode: ApprovalMode.DEFAULT,
        local: true,
        asks: false,
        launches: true,
      },
    ])(
      'honors sub-session approval for $label',
      async ({
        mode,
        deny,
        selector,
        local,
        persist,
        asks,
        launches,
        sameWorkspace = false,
        classify = false,
        block = false,
        askRule,
        noAllow = false,
      }) => {
        pinLegacyLoop();
        const workspace = selector ?? 'repo-b-id';
        const workspaceGeneration = sameWorkspace
          ? 'generation-a'
          : 'generation-b';
        const resolveWorkspace = vi.fn().mockResolvedValue({
          workspaceId: sameWorkspace ? 'repo-a-id' : 'repo-b-id',
          workspaceCwd: sameWorkspace ? '/repo-a' : '/repo-b',
          workspaceGeneration,
          sameWorkspace,
        });
        const toolName = core.ToolNames.CREATE_SUB_SESSION;
        const args = { prompt: 'summarize', ...(local ? {} : { workspace }) };
        const spawn = vi.fn().mockResolvedValue({ sessionId: 'child-id' });
        const persistRule = vi.fn();
        const pm = new core.PermissionManager({
          getPermissionsAllow: () => (noAllow ? [] : [toolName]),
          getPermissionsAsk: () =>
            askRule ? [`${toolName}(workspace:${askRule})`] : [],
          getPermissionsDeny: () =>
            deny ? [`${toolName}(workspace:${deny})`] : [],
          getApprovalMode: () => mode,
        });
        pm.initialize();
        mockConfig.getCwd = vi.fn(() => '/repo-a');
        mockConfig.getApprovalMode = vi.fn(() => mode);
        mockConfig.getPermissionManager = vi.fn(() => pm);
        mockConfig.getOnPersistPermissionRule = vi.fn(() => persistRule);
        mockConfig.getSubSessionSpawner = vi.fn(() => spawn);
        mockConfig.getSubSessionWorkspaceResolver = vi.fn(
          () => resolveWorkspace,
        );
        mockConfig.getDisableAllHooks = vi.fn(() => false);
        mockConfig.getMessageBus = vi.fn().mockReturnValue({});
        mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
        mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
          consecutiveBlock: 0,
          consecutiveUnavailable: 0,
          totalBlock: 0,
          totalUnavailable: 0,
        });
        mockConfig.setAutoModeDenialState = vi.fn();
        mockConfig.getLlmClient = vi.fn().mockReturnValue({
          ...mockLlmClient,
          getHistoryTail: () => [],
        });
        const generateJson =
          classify || mode === ApprovalMode.AUTO
            ? vi
                .fn()
                .mockResolvedValueOnce({ shouldBlock: block })
                .mockResolvedValueOnce({
                  thinking: 'test review',
                  shouldBlock: block,
                  reason: block ? 'test block' : '',
                })
            : undefined;
        if (generateJson) {
          mockConfig.getBaseLlmClient = vi
            .fn()
            .mockReturnValue({ generateJson });
        }
        vi.spyOn(core, 'firePreToolUseHook').mockResolvedValue({
          shouldProceed: true,
        });
        const permissionHook = vi
          .spyOn(core, 'firePermissionRequestHook')
          .mockResolvedValue({ hasDecision: true, shouldAllow: true });
        mockToolRegistry.getTool.mockReturnValue(
          new core.CreateSubSessionTool(mockConfig),
        );
        const request = vi.mocked(mockClient.requestPermission);
        request.mockResolvedValueOnce({
          outcome: {
            outcome: 'selected',
            optionId: persist
              ? core.ToolConfirmationOutcome.ProceedAlwaysProject
              : core.ToolConfirmationOutcome.ProceedOnce,
          },
        });
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  { id: 'call-sub-session', name: toolName, args },
                ],
              },
            },
          ]),
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'Delegate' }],
        });

        if (generateJson) {
          if (!classify) {
            expect(generateJson).not.toHaveBeenCalled();
          }
          if (classify) {
            expect(generateJson).toHaveBeenCalledTimes(block ? 2 : 1);
            const contents = generateJson.mock.calls.map(([request]) =>
              JSON.stringify(request.contents),
            );
            expect(
              contents.every(
                (text) =>
                  text.includes('summarize') && text.includes('repo-b-id'),
              ),
            ).toBe(true);
          }
        }
        expect(permissionHook).toHaveBeenCalledTimes(asks ? 1 : 0);
        expect(request).toHaveBeenCalledTimes(asks ? 1 : 0);
        if (deny && deny !== workspace) {
          expect(resolveWorkspace).toHaveBeenCalledExactlyOnceWith(
            workspace,
            undefined,
          );
        }
        if (asks) {
          const { options, toolCall } = request.mock.calls[0]![0];
          const expectedWorkspaceCwd = sameWorkspace ? '/repo-a' : '/repo-b';
          expect(toolCall.rawInput).toEqual(args);
          expect(toolCall.title).toBe(
            `[first-turn] in "${expectedWorkspaceCwd}": summarize`,
          );
          if (sameWorkspace) {
            expect(toolCall.content).toEqual([]);
          } else {
            expect(toolCall.content).toContainEqual({
              type: 'content',
              content: {
                type: 'text',
                text: `Workspace: "${expectedWorkspaceCwd}"\n\nsummarize`,
              },
            });
          }
          expect(resolveWorkspace).toHaveBeenCalledExactlyOnceWith(
            workspace,
            undefined,
          );
          expect(resolveWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
            request.mock.invocationCallOrder[0],
          );
          expect(
            options.map((option: PermissionOption) => option.optionId),
          ).toEqual([
            core.ToolConfirmationOutcome.ProceedOnce,
            core.ToolConfirmationOutcome.Cancel,
          ]);
        }
        if (launches) {
          expect(spawn).toHaveBeenCalledExactlyOnceWith({
            ...args,
            ...(local ? {} : { workspaceGeneration }),
            ...(!local && mode === ApprovalMode.YOLO && !asks
              ? { requiresYolo: true }
              : {}),
            ...(!local && !sameWorkspace && mode === ApprovalMode.AUTO && !asks
              ? { requiresAutoMode: true }
              : {}),
            completion: 'first-turn',
          });
          if (asks) {
            expect(request.mock.invocationCallOrder[0]).toBeLessThan(
              spawn.mock.invocationCallOrder[0],
            );
          }
        } else {
          expect(spawn).not.toHaveBeenCalled();
        }
        expect(persistRule).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        label: 'replacement preserves the automatic YOLO launcher guard',
        replacement: true,
        initialMode: ApprovalMode.DEFAULT,
        shouldBlock: false,
        launches: true,
        modeAfterDestination: ApprovalMode.YOLO,
      },
      {
        label: 'replacement YOLO callback overrides an older DEFAULT snapshot',
        replacement: true,
        initialMode: ApprovalMode.DEFAULT,
        shouldBlock: false,
        launches: true,
        modeAfterPermissionSnapshot: ApprovalMode.YOLO,
      },

      {
        label: 'new ask blocks the completed AUTO decision',
        replacement: false,
        initialMode: ApprovalMode.AUTO,
        shouldBlock: false,
        launches: false,
        addAskAfterClassification: true,
      },
      {
        label: 'direct call follows the completed AUTO decision',
        replacement: false,
        initialMode: ApprovalMode.YOLO,
        shouldBlock: false,
        launches: true,
      },
      {
        label: 'direct AUTO callback overrides an older YOLO snapshot',
        replacement: false,
        initialMode: ApprovalMode.YOLO,
        shouldBlock: false,
        launches: true,
        modeAfterPermissionSnapshot: ApprovalMode.AUTO,
      },
      {
        label: 'stale automatic grant stops at destination confirmation',
        replacement: false,
        initialMode: ApprovalMode.DEFAULT,
        shouldBlock: false,
        launches: false,
        modeAfterPermissionSnapshot: ApprovalMode.AUTO,
        modeAfterConfirmationDetails: ApprovalMode.DEFAULT,
      },
      {
        label: 'confirmation cancellation after details',
        replacement: false,
        initialMode: ApprovalMode.DEFAULT,
        shouldBlock: false,
        launches: false,
        modeAfterPermissionSnapshot: ApprovalMode.AUTO,
        abortDuringConfirmation: true,
      },
      {
        label: 'confirmation cancellation after auto confirmation',
        replacement: false,
        initialMode: ApprovalMode.DEFAULT,
        shouldBlock: false,
        launches: false,
        modeAfterPermissionSnapshot: ApprovalMode.AUTO,
        abortAfterAutoConfirmation: true,
      },
      {
        label: 'hook-allowed AUTO grant carries its automatic provenance',
        replacement: true,
        initialMode: ApprovalMode.DEFAULT,
        shouldBlock: false,
        launches: true,
      },
      {
        label: 'replacement cannot use a stale DEFAULT decision',
        replacement: true,
        initialMode: ApprovalMode.DEFAULT,
        shouldBlock: true,
        launches: false,
      },
      {
        label: 'direct DEFAULT snapshot to AUTO approval, then YOLO',
        replacement: false,
        initialMode: ApprovalMode.DEFAULT,
        shouldBlock: false,
        launches: true,
        modeAfterPermissionSnapshot: ApprovalMode.AUTO,
        modeAfterClassification: ApprovalMode.YOLO,
      },
      {
        label:
          'replacement cannot inherit AUTO after switching back to DEFAULT',
        replacement: true,
        initialMode: ApprovalMode.DEFAULT,
        shouldBlock: false,
        launches: false,
        modeAfterClassification: ApprovalMode.DEFAULT,
      },
      {
        label:
          'automatic grant cannot execute after changing mode at the guard',
        replacement: false,
        initialMode: ApprovalMode.YOLO,
        shouldBlock: false,
        launches: false,
        changeBeforeExecution: ApprovalMode.DEFAULT,
      },
    ])(
      '$label',
      async ({
        replacement,
        initialMode,
        shouldBlock,
        launches,
        modeAfterClassification,
        modeAfterDestination,
        modeAfterPermissionSnapshot,
        modeAfterConfirmationDetails,
        abortDuringConfirmation,
        abortAfterAutoConfirmation,
        changeBeforeExecution,
        addAskAfterClassification,
      }) => {
        pinLegacyLoop();
        const toolName = core.ToolNames.CREATE_SUB_SESSION;
        const args = {
          prompt: 'summarize',
          ...(replacement ? {} : { workspace: 'repo-b-id' }),
        };
        const updatedInput = { prompt: 'summarize', workspace: 'repo-b-id' };
        let approvalMode = initialMode;
        let releaseDestination!: (
          value: core.SubSessionWorkspaceBinding,
        ) => void;
        const destination = new Promise<core.SubSessionWorkspaceBinding>(
          (resolve) => {
            releaseDestination = resolve;
          },
        );
        let releasePermissionSnapshot!: () => void;
        const permissionSnapshot = vi.fn();
        const resolveWorkspace = vi.fn().mockReturnValue(destination);
        const spawn = vi.fn().mockResolvedValue({ sessionId: 'child-id' });
        const pm = new core.PermissionManager({
          getPermissionsAllow: () =>
            replacement ? [`${toolName}(workspace:repo-b-id)`] : [toolName],
          getPermissionsAsk: () => [],
          getPermissionsDeny: () => [],
          getApprovalMode: () => approvalMode,
        });
        pm.initialize();
        mockConfig.getCwd = vi.fn(() => '/repo-a');
        mockConfig.getApprovalMode = vi.fn(() => approvalMode);
        mockConfig.getPermissionManager = vi.fn(() => pm);
        mockConfig.getSubSessionSpawner = vi.fn(() => spawn);
        mockConfig.getSubSessionWorkspaceResolver = vi.fn(
          () => resolveWorkspace,
        );
        mockConfig.getDisableAllHooks = vi.fn(() => false);
        mockConfig.getMessageBus = vi.fn().mockReturnValue({});
        mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
        mockConfig.getAutoModeDenialState = vi.fn().mockReturnValue({
          consecutiveBlock: 0,
          consecutiveUnavailable: 0,
          totalBlock: 0,
          totalUnavailable: 0,
        });
        mockConfig.setAutoModeDenialState = vi.fn();
        mockConfig.getLlmClient = vi.fn().mockReturnValue({
          ...mockLlmClient,
          getHistoryTail: () => [],
        });
        let finishClassification!: () => void;
        const classificationGate = new Promise<void>((resolve) => {
          finishClassification = resolve;
        });
        const classify = vi
          .spyOn(core, 'evaluateAutoMode')
          .mockImplementation(async () => {
            if (modeAfterClassification) await classificationGate;
            if (addAskAfterClassification) {
              pm.addPersistentRule(`${toolName}(workspace:repo-b-id)`, 'ask');
            }
            if (changeBeforeExecution) {
              return {
                via: 'fallback' as const,
                reason: 'classifier_unavailable' as const,
                message: 'Test classifier unavailable',
              };
            }
            return {
              via: 'classifier' as const,
              shouldBlock,
              reason: shouldBlock ? 'test replacement block' : 'test approval',
              unavailable: false,
              stage: 'fast' as const,
              durationMs: 0,
            };
          });
        const invocationGuard = changeBeforeExecution
          ? vi.fn(async () => {
              approvalMode = changeBeforeExecution;
              return { allowed: true };
            })
          : undefined;
        mockConfig.getToolInvocationGuard = vi.fn(() => invocationGuard);
        vi.spyOn(core, 'firePreToolUseHook').mockResolvedValue({
          shouldProceed: true,
        });
        vi.spyOn(core, 'firePermissionRequestHook').mockResolvedValue({
          hasDecision: true,
          shouldAllow: true,
          ...(replacement ? { updatedInput } : {}),
        });
        const realTool = new core.CreateSubSessionTool(mockConfig);
        const automaticConfirmation = vi.fn();
        let confirmationInvocation:
          | ReturnType<typeof realTool.build>
          | undefined;
        const build = realTool.build.bind(realTool);
        vi.spyOn(realTool, 'build').mockImplementation((params) => {
          const invocation = build(params);
          if (
            modeAfterConfirmationDetails ||
            abortDuringConfirmation ||
            abortAfterAutoConfirmation ||
            addAskAfterClassification
          ) {
            confirmationInvocation = invocation;
            vi.spyOn(invocation, 'execute');
          }
          const getConfirmationDetails =
            invocation.getConfirmationDetails.bind(invocation);
          vi.spyOn(invocation, 'getConfirmationDetails').mockImplementation(
            async (signal) => {
              const details = await getConfirmationDetails(signal);
              if (modeAfterConfirmationDetails) {
                expect(classify).toHaveBeenCalledOnce();
                approvalMode = modeAfterConfirmationDetails;
              }
              if (abortDuringConfirmation) {
                expect(classify).toHaveBeenCalledOnce();
                await session.cancelPendingPrompt();
              }
              return {
                ...details,
                onAutoConfirm: details.onAutoConfirm
                  ? async (approvalMode) => {
                      await details.onAutoConfirm?.(approvalMode);
                      automaticConfirmation(approvalMode);
                      if (abortAfterAutoConfirmation) {
                        await session.cancelPendingPrompt();
                      }
                    }
                  : undefined,
              };
            },
          );
          if (modeAfterPermissionSnapshot) {
            const permissionSnapshotGate = new Promise<void>((resolve) => {
              releasePermissionSnapshot = resolve;
            });
            const getDefaultPermission =
              invocation.getDefaultPermission.bind(invocation);
            vi.spyOn(invocation, 'getDefaultPermission').mockImplementation(
              async (signal) => {
                const permission = await getDefaultPermission(signal);
                if (invocation.requiresAutoReviewOnAllow?.()) {
                  expect(approvalMode).toBe(initialMode);
                  permissionSnapshot();
                  await permissionSnapshotGate;
                }
                return permission;
              },
            );
          }
          return invocation;
        });
        mockToolRegistry.getTool.mockReturnValue(realTool);
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  { id: 'call-sub-session', name: toolName, args },
                ],
              },
            },
          ]),
        );

        const prompting = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'Delegate' }],
        });
        await vi.waitFor(
          () =>
            expect(resolveWorkspace).toHaveBeenCalledExactlyOnceWith(
              'repo-b-id',
              undefined,
            ),
          { timeout: 1_000 },
        );
        approvalMode =
          modeAfterDestination ??
          (modeAfterPermissionSnapshot ? initialMode : ApprovalMode.AUTO);
        releaseDestination({
          workspaceId: 'repo-b-id',
          workspaceCwd: '/repo-b',
          workspaceGeneration: 'generation-b',
          sameWorkspace: false,
        });
        if (modeAfterPermissionSnapshot) {
          await vi.waitFor(
            () => expect(permissionSnapshot).toHaveBeenCalledOnce(),
            { timeout: 1_000 },
          );
          approvalMode = modeAfterPermissionSnapshot;
          releasePermissionSnapshot();
        }
        if (modeAfterClassification) {
          await vi.waitFor(() => expect(classify).toHaveBeenCalledOnce(), {
            timeout: 1_000,
          });
          approvalMode = modeAfterClassification;
          finishClassification();
        }
        await prompting;

        const expectsYoloWaiver =
          modeAfterDestination === ApprovalMode.YOLO ||
          modeAfterPermissionSnapshot === ApprovalMode.YOLO;
        const expectsYoloMarker =
          expectsYoloWaiver ||
          (!replacement && modeAfterClassification === ApprovalMode.YOLO);
        const expectedClassifierCalls = expectsYoloWaiver ? 0 : 1;

        if (replacement && launches) {
          expect(automaticConfirmation).toHaveBeenCalledExactlyOnceWith(
            approvalMode,
          );
        }
        expect(classify).toHaveBeenCalledTimes(expectedClassifierCalls);
        if (expectedClassifierCalls === 1) {
          expect(classify.mock.calls[0]?.[0]).toMatchObject({
            toolParams: replacement ? updatedInput : args,
          });
        }
        if (launches) {
          expect(spawn).toHaveBeenCalledExactlyOnceWith({
            ...args,
            ...(replacement ? { workspace: updatedInput.workspace } : {}),
            workspaceGeneration: 'generation-b',
            ...(expectsYoloMarker ? { requiresYolo: true } : {}),
            ...(approvalMode === ApprovalMode.AUTO
              ? { requiresAutoMode: true }
              : {}),
            completion: 'first-turn',
          });
        } else {
          expect(spawn).not.toHaveBeenCalled();
          if (addAskAfterClassification) {
            expect(
              mockChatRecordingService.recordToolResult,
            ).toHaveBeenCalledWith(
              expect.arrayContaining([
                expect.objectContaining({
                  functionResponse: expect.objectContaining({
                    response: expect.objectContaining({
                      error: expect.stringContaining('one-time human approval'),
                    }),
                  }),
                }),
              ]),
              expect.objectContaining({ executionStatus: 'not_started' }),
            );
          }
          if (changeBeforeExecution || abortAfterAutoConfirmation) {
            expect(automaticConfirmation).toHaveBeenCalledExactlyOnceWith(
              ApprovalMode.AUTO,
            );
          } else {
            expect(automaticConfirmation).not.toHaveBeenCalled();
          }
          if (
            modeAfterConfirmationDetails ||
            abortDuringConfirmation ||
            abortAfterAutoConfirmation ||
            addAskAfterClassification
          ) {
            expect(confirmationInvocation).toBeDefined();
            expect(
              vi.mocked(confirmationInvocation!.execute),
            ).not.toHaveBeenCalled();
            if (modeAfterConfirmationDetails) {
              expect(
                mockChatRecordingService.recordToolResult,
              ).toHaveBeenCalledWith(
                expect.arrayContaining([
                  expect.objectContaining({
                    functionResponse: expect.objectContaining({
                      response: expect.objectContaining({
                        error:
                          'Approval mode changed before confirmation. Please retry.',
                      }),
                    }),
                  }),
                ]),
                expect.objectContaining({
                  executionStatus: 'not_started',
                }),
              );
            }
            if (abortDuringConfirmation || abortAfterAutoConfirmation) {
              expect(
                mockChatRecordingService.recordToolResult,
              ).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({
                  status: 'cancelled',
                  executionStatus: 'not_started',
                }),
              );
            }
          }
        }
        if (changeBeforeExecution) {
          expect(invocationGuard).toHaveBeenCalledOnce();
        }
        expect(mockClient.requestPermission).not.toHaveBeenCalled();
      },
    );

    it('links a follow-up completion by the task id the daemon reports', async () => {
      (
        session as unknown as {
          pendingPrompt: AbortController | null;
        }
      ).pendingPrompt = new AbortController();
      vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
        sessionId: 'kid',
        taskId: 'kid:prompt-2',
      });
      const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock
        .calls[0]?.[0];
      await spawn?.({
        prompt: 'again',
        completion: 'sent',
        sessionId: 'kid',
      });
      expect(mockClient.extMethod).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        expect.objectContaining({ sessionId: 'kid' }),
      );
      await session.enqueueBackgroundNotification({
        displayText: 'Sub-session completed.',
        modelText: '<task-notification />',
        taskId: 'kid:prompt-2',
        status: 'completed',
        kind: 'agent',
      });
      expect(
        (
          session as unknown as {
            notificationQueue: Array<{
              taskId: string;
              continuesTodoStopGuardWorkChain: boolean;
            }>;
          }
        ).notificationQueue,
      ).toContainEqual(
        expect.objectContaining({
          taskId: 'kid:prompt-2',
          continuesTodoStopGuardWorkChain: true,
        }),
      );
    });

    it('registers the create_sub_session tool on the daemon session registry', async () => {
      // The tool is daemon-only: it must exist on every session the daemon
      // creates so the model can call it, and nowhere else.
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getSubSessionSpawner = vi
        .fn()
        .mockReturnValue(async () => ({ sessionId: 'sub-1' }));

      await registerCreateSubSessionTool(mockConfig);

      expect(mockToolRegistry.registerTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'create_sub_session' }),
      );
    });

    it('refreshes declarations after registering all three tools without revealing them', async () => {
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getSubSessionSpawner = vi.fn().mockReturnValue(vi.fn());
      mockConfig.getSubSessionQuerier = vi.fn().mockReturnValue(vi.fn());

      await registerCreateSubSessionTool(mockConfig);

      for (const name of [
        'create_sub_session',
        'list_sub_sessions',
        'wait_sub_sessions',
      ]) {
        expect(mockToolRegistry.registerTool).toHaveBeenCalledWith(
          expect.objectContaining({
            name,
            shouldDefer: true,
            alwaysLoad: false,
          }),
        );
      }
      expect(mockToolRegistry.revealDeferredTool).not.toHaveBeenCalled();
      expect(mockLlmClient.setTools).toHaveBeenCalledTimes(1);
      expect(
        mockToolRegistry.registerTool.mock.invocationCallOrder[2],
      ).toBeLessThan(mockLlmClient.setTools.mock.invocationCallOrder[0]);
    });

    it('skips create_sub_session when no sub-session spawner is wired', async () => {
      // No spawner means the peer cannot reach the daemon bridge (standalone
      // `--acp` editor session, or any non-daemon path): declaring the tool
      // there would only advertise an action that always fails with
      // JSON-RPC -32601.
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getSubSessionSpawner = vi.fn().mockReturnValue(undefined);

      await registerCreateSubSessionTool(mockConfig);

      expect(mockToolRegistry.registerTool).not.toHaveBeenCalled();
      expect(mockLlmClient.setTools).not.toHaveBeenCalled();
    });

    it('skips create_sub_session when the permission manager disables it', async () => {
      // A `tools.core` allowlist that omits the tool, or a whole-tool deny
      // rule, must keep it out of the declarations too — advertising a tool
      // whose every call ends in EXECUTION_DENIED is the pollution the
      // daemon-only gate exists to remove.
      const getToolRegistrationStatus = vi.fn().mockResolvedValue('disabled');
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue({ getToolRegistrationStatus });
      mockConfig.getSubSessionSpawner = vi
        .fn()
        .mockReturnValue(async () => ({ sessionId: 'sub-1' }));

      await registerCreateSubSessionTool(mockConfig);

      expect(getToolRegistrationStatus).toHaveBeenCalledWith(
        'create_sub_session',
      );
      expect(mockToolRegistry.registerTool).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: 'create_sub_session' }),
      );
    });

    it('registers create_sub_session when the permission manager enables it', async () => {
      // The PM-present path must consult the manager and then register: a
      // gate that skips whenever a manager exists would drop the tool from
      // every daemon session that runs with permission management on.
      const getToolRegistrationStatus = vi.fn().mockResolvedValue('registered');
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue({ getToolRegistrationStatus });
      mockConfig.getSubSessionSpawner = vi
        .fn()
        .mockReturnValue(async () => ({ sessionId: 'sub-1' }));

      await registerCreateSubSessionTool(mockConfig);

      expect(getToolRegistrationStatus).toHaveBeenCalledWith(
        'create_sub_session',
      );
      expect(mockToolRegistry.registerTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'create_sub_session' }),
      );
      expect(mockToolRegistry.revealDeferredTool).not.toHaveBeenCalled();
    });

    it('keeps permission-deferred create_sub_session behind ToolSearch', async () => {
      const getToolRegistrationStatus = vi.fn().mockResolvedValue('deferred');
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue({ getToolRegistrationStatus });
      mockConfig.getSubSessionSpawner = vi
        .fn()
        .mockReturnValue(async () => ({ sessionId: 'sub-1' }));

      await registerCreateSubSessionTool(mockConfig);

      expect(
        mockToolRegistry.registerPermissionDeferredFactory,
      ).toHaveBeenCalledWith('create_sub_session', expect.any(Function));
      expect(mockToolRegistry.registerTool).not.toHaveBeenCalled();
      expect(mockToolRegistry.revealDeferredTool).not.toHaveBeenCalled();
      expect(mockLlmClient.setTools).toHaveBeenCalledTimes(1);
    });

    it('wires the sub-session spawner only on daemon-backed sessions', () => {
      // The daemon stamps every child it spawns with QWEN_CODE_SERVE=1. A
      // standalone `--acp` session (an editor companion spawning the same
      // command line) lacks the stamp, and its peer answers the bridge's
      // `qwen/control/*` ext methods with JSON-RPC -32601 — so no spawner
      // may be wired there.
      expect(mockConfig.setSubSessionSpawner).toHaveBeenCalledTimes(1); // beforeEach session, stamp set

      delete process.env['QWEN_CODE_SERVE'];
      vi.mocked(mockConfig.setSubSessionSpawner).mockClear();
      vi.mocked(mockConfig.setCurrentSessionScheduledTaskCreator).mockClear();
      const standalone = new Session(
        'standalone-acp-session',
        mockConfig,
        mockClient,
        mockSettings,
      );
      expect(standalone).toBeDefined();
      expect(mockConfig.setSubSessionSpawner).not.toHaveBeenCalled();
      expect(
        mockConfig.setCurrentSessionScheduledTaskCreator,
      ).not.toHaveBeenCalled();
    });

    it('uses the trusted daemon prompt id for a current-session task', async () => {
      vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
        id: 'cron-1',
        cron: '5 9 * * *',
      });
      const create = vi.mocked(mockConfig.setCurrentSessionScheduledTaskCreator)
        .mock.calls[0]?.[0];
      expect(create).toBeTypeOf('function');

      await expect(
        core.runWithInvocationContext(
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'daemon-prompt-id',
          },
          () =>
            create?.({
              cron: '5 9 * * *',
              prompt: 'continue',
              recurring: true,
              promptId: 'test-session-id########1',
            }),
        ),
      ).resolves.toEqual({ id: 'cron-1', cron: '5 9 * * *' });
      expect(mockClient.extMethod).toHaveBeenCalledWith(
        'qwen/control/scheduled-task/create-current',
        {
          callerSessionId: 'test-session-id',
          promptId: 'daemon-prompt-id',
          cron: '5 9 * * *',
          prompt: 'continue',
          recurring: true,
        },
      );
    });

    it('forwards a gate to the daemon only when the task has one', async () => {
      vi.mocked(mockClient.extMethod).mockResolvedValue({
        id: 'cron-1',
        cron: '*/2 * * * *',
      });
      vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
        id: 'cron-1',
        cron: '*/2 * * * *',
        gate: './probe.sh --gate',
      });
      const create = vi.mocked(mockConfig.setCurrentSessionScheduledTaskCreator)
        .mock.calls[0]?.[0];
      expect(create).toBeTypeOf('function');

      // The daemon's echo of the stored gate reaches cron_create; an older
      // daemon's answer has none, which cron_create reads as a dropped gate.
      await expect(
        create?.({
          cron: '*/2 * * * *',
          prompt: 'handle the events below',
          recurring: true,
          promptId: 'prompt-1',
          gate: './probe.sh --gate',
        }),
      ).resolves.toEqual({
        id: 'cron-1',
        cron: '*/2 * * * *',
        gate: './probe.sh --gate',
      });
      expect(mockClient.extMethod).toHaveBeenLastCalledWith(
        'qwen/control/scheduled-task/create-current',
        expect.objectContaining({ gate: './probe.sh --gate' }),
      );
      await create?.({
        cron: '*/2 * * * *',
        prompt: 'plain',
        recurring: true,
        promptId: 'prompt-1',
      });
      expect(
        vi.mocked(mockClient.extMethod).mock.lastCall?.[1],
      ).not.toHaveProperty('gate');
    });

    it('reports an explicit unavailable error for an older daemon bridge', async () => {
      vi.mocked(mockClient.extMethod).mockRejectedValueOnce({
        code: -32601,
        message: 'Method not found',
      });
      const create = vi.mocked(mockConfig.setCurrentSessionScheduledTaskCreator)
        .mock.calls[0]?.[0];

      await expect(
        create?.({
          cron: '5 9 * * *',
          prompt: 'continue',
          recurring: true,
          promptId: 'prompt-1',
        }),
      ).rejects.toThrow(/current_session_scheduling_unavailable/);
    });

    it('surfaces structured daemon rejections to the current-session tool', async () => {
      vi.mocked(mockClient.extMethod).mockRejectedValueOnce({
        code: -32602,
        message: 'Invalid params',
        data: {
          errorKind: 'session_busy',
          status: 409,
          hint: 'The caller session has a pending interaction',
        },
      });
      const create = vi.mocked(mockConfig.setCurrentSessionScheduledTaskCreator)
        .mock.calls[0]?.[0];

      await expect(
        create?.({
          cron: '5 9 * * *',
          prompt: 'continue',
          recurring: true,
          promptId: 'prompt-1',
        }),
      ).rejects.toThrow(
        'session_busy: The caller session has a pending interaction',
      );
    });

    it('drops oldest background notifications when the queue reaches its cap', () => {
      (
        session as unknown as {
          pendingPrompt: AbortController | null;
        }
      ).pendingPrompt = new AbortController();

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;

      for (let index = 0; index < 25; index++) {
        callback(
          `done ${index}`,
          `<task-notification>${index}</task-notification>`,
          {
            agentId: `agent-${index}`,
            status: 'completed',
          },
        );
      }

      const queued = (
        session as unknown as {
          notificationQueue: Array<{ taskId: string }>;
        }
      ).notificationQueue;
      expect(queued).toHaveLength(20);
      expect(queued[0]?.taskId).toBe('agent-5');
      expect(queued.at(-1)?.taskId).toBe('agent-24');
    });

    it('keeps an accepted daemon completion durable across overflow and deduplicates retries', async () => {
      (
        session as unknown as {
          pendingPrompt: AbortController | null;
        }
      ).pendingPrompt = new AbortController();

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string },
      ) => void;
      for (let index = 0; index < 20; index++) {
        callback(
          `done ${index}`,
          `<task-notification>${index}</task-notification>`,
          {
            agentId: `agent-${index}`,
            status: 'completed',
          },
        );
      }

      const completion = {
        displayText: 'Worker completed.',
        modelText: '<task-notification />',
        taskId: 'worker-overflow',
        status: 'completed',
        kind: 'agent' as const,
      };
      await expect(
        session.enqueueBackgroundNotification(completion),
      ).resolves.toEqual({ accepted: true });

      for (let index = 20; index < 45; index++) {
        callback(
          `done ${index}`,
          `<task-notification>${index}</task-notification>`,
          {
            agentId: `agent-${index}`,
            status: 'completed',
          },
        );
      }
      await expect(
        session.enqueueBackgroundNotification(completion),
      ).resolves.toEqual({ accepted: true });

      expect(
        mockChatRecordingService.recordNotificationStrict,
      ).toHaveBeenCalledTimes(1);
      expect(
        mockChatRecordingService.recordBackgroundNotificationDelivery,
      ).not.toHaveBeenCalled();
      const queued = (
        session as unknown as {
          notificationQueue: Array<{ taskId: string }>;
        }
      ).notificationQueue;
      expect(
        queued.filter((item) => item.taskId === completion.taskId),
      ).toHaveLength(0);
    });

    it.each([
      ['missing from history', false],
      ['already in history', true],
    ])('relays a send receipt %s', async (_scenario, receiptInHistory) => {
      pinLegacyLoop();
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      const modelText =
        '<task-notification><result>Done</result></task-notification>';
      const sentMessageContext =
        '<sent-message task-id="worker-reply">Original request</sent-message>';
      const fromSession = { sessionId: 'worker', workspaceCwd: '/work/target' };
      if (receiptInHistory) {
        vi.mocked(mockChat.getHistory).mockReturnValue([
          { role: 'user', parts: [{ text: sentMessageContext }] },
        ]);
      }

      await expect(
        session.enqueueBackgroundNotification({
          displayText: 'Worker replied.',
          modelText,
          sentMessageContext,
          taskId: 'worker-reply',
          status: 'completed',
          kind: 'agent',
          structured: { fromSession },
        }),
      ).resolves.toEqual({ accepted: true });

      expect(
        mockChatRecordingService.recordNotificationStrict,
      ).toHaveBeenCalledExactlyOnceWith(
        [{ text: modelText }],
        'Worker replied.',
        expect.objectContaining({ fromSession }),
      );
      const expectedText = receiptInHistory
        ? modelText
        : `<task-notification><result>Done</result>${sentMessageContext}</task-notification>`;
      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            message: expect.arrayContaining([{ text: expectedText }]),
          }),
          expect.any(String),
          undefined,
          // Background notifications opt out of the foreground ledger (P2).
          expect.objectContaining({ isSessionTurn: false }),
        );
      });
      expect(
        mockChatRecordingService.recordBackgroundNotificationDelivery,
      ).toHaveBeenCalledExactlyOnceWith('worker-reply');
      expect(
        mockChatRecordingService.recordNotification,
      ).not.toHaveBeenCalled();
    });

    it('coalesces concurrent retries while daemon completion persistence is in flight', async () => {
      (
        session as unknown as {
          pendingPrompt: AbortController | null;
        }
      ).pendingPrompt = new AbortController();
      let finishPersistence!: () => void;
      mockChatRecordingService.recordNotificationStrict.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishPersistence = resolve;
          }),
      );
      const completion = {
        displayText: 'Worker completed.',
        modelText: '<task-notification />',
        taskId: 'worker-concurrent',
        status: 'completed',
        kind: 'agent' as const,
      };

      const first = session.enqueueBackgroundNotification(completion);
      const retry = session.enqueueBackgroundNotification(completion);
      await vi.waitFor(() =>
        expect(
          mockChatRecordingService.recordNotificationStrict,
        ).toHaveBeenCalledOnce(),
      );
      finishPersistence();

      await expect(Promise.all([first, retry])).resolves.toEqual([
        { accepted: true },
        { accepted: true },
      ]);
      expect(
        mockChatRecordingService.recordNotificationStrict,
      ).toHaveBeenCalledOnce();
      const queued = (
        session as unknown as {
          notificationQueue: Array<{ taskId: string }>;
        }
      ).notificationQueue;
      expect(
        queued.filter((item) => item.taskId === completion.taskId),
      ).toHaveLength(1);
    });

    it('does not acknowledge a daemon completion when the recorder is inactive', async () => {
      mockChatRecordingService.recordNotificationStrict.mockRejectedValueOnce(
        new core.SessionWriterUnavailableError(),
      );

      await expect(
        session.enqueueBackgroundNotification({
          displayText: 'Worker completed.',
          modelText: '<task-notification />',
          taskId: 'worker-inactive-recorder',
          status: 'completed',
          kind: 'agent',
        }),
      ).resolves.toEqual({ accepted: false });
      expect(
        (
          session as unknown as {
            notificationQueue: Array<{ taskId: string }>;
          }
        ).notificationQueue,
      ).toHaveLength(0);
    });

    it('deduplicates a daemon completion already persisted before parent reaping', async () => {
      session.primeTurnFromHistory([
        {
          uuid: 'record-1',
          parentUuid: null,
          sessionId: 'test-session-id',
          timestamp: new Date(0).toISOString(),
          type: 'user',
          subtype: 'notification',
          cwd: '/tmp',
          version: 'test',
          message: { role: 'user', parts: [{ text: '<task-notification />' }] },
          systemPayload: {
            displayText: 'Worker completed.',
            backgroundTask: {
              taskId: 'worker-reaped',
              status: 'completed',
              kind: 'agent',
            },
          },
        },
      ]);

      await expect(
        session.enqueueBackgroundNotification({
          displayText: 'Worker completed.',
          modelText: '<task-notification />',
          taskId: 'worker-reaped',
          status: 'completed',
          kind: 'agent',
        }),
      ).resolves.toEqual({ accepted: true });
      expect(
        mockChatRecordingService.recordNotificationStrict,
      ).not.toHaveBeenCalled();
      expect(
        (
          session as unknown as {
            notificationQueue: Array<{ taskId: string }>;
          }
        ).notificationQueue,
      ).toHaveLength(0);
    });

    it('emits end_turn even when notification error display fails', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockRejectedValueOnce(new Error('notification blew up'));
      mockClient.sessionUpdate = vi.fn().mockImplementation(async (params) => {
        const text = (
          (params as SessionNotification).update as {
            content?: { text?: string };
          }
        )?.content?.text;
        if (text?.includes('[notification error]')) {
          throw new Error('display failed');
        }
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });

      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;

      callback('done', '<task-notification />', {
        agentId: 'agent-1',
        status: 'completed',
      });

      await vi.waitFor(() => {
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: expect.objectContaining({
            content: expect.objectContaining({
              text: expect.stringContaining('[notification error]'),
            }),
          }),
        });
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
    });

    it('does not enqueue running monitor notifications for model follow-up', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start monitor' }],
      });

      const callback = mockMonitorRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { monitorId: string; status: string; toolUseId?: string },
      ) => void;

      callback(
        'Monitor "dev server" event #1: ready',
        '<task-notification><status>running</status></task-notification>',
        {
          monitorId: 'monitor-1',
          status: 'running',
          toolUseId: 'tool-1',
        },
      );

      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      expect(
        mockChatRecordingService.recordNotification,
      ).not.toHaveBeenCalled();
      expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: expect.objectContaining({
          _meta: expect.objectContaining({
            backgroundTask: expect.objectContaining({
              taskId: 'monitor-1',
              status: 'running',
            }),
          }),
        }),
      });
    });

    it('drains background shell notifications through ACP after the prompt is idle', async () => {
      pinLegacyLoop();
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  {
                    content: {
                      parts: [{ text: 'The shell finished successfully.' }],
                    },
                  },
                ],
              },
            },
          ]),
        );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background shell' }],
      });

      const callback = mockBackgroundShellRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { shellId: string; status: string },
      ) => void;

      callback(
        'Background shell "npm test" completed.',
        '<task-notification><kind>shell</kind></task-notification>',
        {
          shellId: 'shell-1',
          status: 'completed',
        },
      );

      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      expect(mockChat.sendMessageStream).toHaveBeenNthCalledWith(
        2,
        'qwen3-code-plus',
        {
          message: [
            {
              text: '<task-notification><kind>shell</kind></task-notification>',
            },
          ],
          config: { abortSignal: expect.any(AbortSignal) },
        },
        expect.stringMatching(/^test-session-id########notification[\w-]+$/),
        undefined,
        { isSessionTurn: false, retractToolCallsOnRetry: true },
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Background shell "npm test" completed.',
          },
          _meta: {
            backgroundTurn: expect.objectContaining({
              taskId: 'shell-1',
              kind: 'shell',
              turnId: expect.any(String),
              startedAt: expect.any(Number),
            }),
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: {
              taskId: 'shell-1',
              status: 'completed',
              kind: 'shell',
              toolUseId: undefined,
            },
          },
        },
      });
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'The shell finished successfully.',
          },
          _meta: {
            backgroundTurn: expect.objectContaining({
              taskId: 'shell-1',
              kind: 'shell',
              turnId: expect.any(String),
              startedAt: expect.any(Number),
            }),
            source: 'background_notification_response',
            qwenDiscreteMessage: true,
            backgroundTask: {
              taskId: 'shell-1',
              status: 'completed',
              kind: 'shell',
              toolUseId: undefined,
              turnId: expect.stringMatching(
                /^test-session-id########notification[\w-]+$/,
              ),
              turnComplete: false,
            },
          },
        },
      });
    });

    it('runs the automatic turn outside the notifying agent frame', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background shell' }],
      });

      const callback = mockBackgroundShellRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { shellId: string; status: string },
      ) => void;

      const observedAgentIds: Array<string | null> = [];
      vi.mocked(mockConfig.assertCanStartTurn).mockImplementation(async () => {
        observedAgentIds.push(getCurrentAgentId());
      });

      // A background shell a subagent started exits while still inside the
      // subagent's AsyncLocalStorage frame; the shell registry deliberately
      // does not exit it (unlike the task/workflow registries).
      await runWithAgentContext('sub-agent-1', async () =>
        callback(
          'Background shell "npm test" completed.',
          '<task-notification><kind>shell</kind></task-notification>',
          { shellId: 'shell-1', status: 'completed' },
        ),
      );

      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      // The automatic turn's own turn-start check is the last one to run. It
      // must observe no agent frame, or every record the turn persists loses
      // its backgroundTurn attribution and the turn resolves the subagent's
      // model (#7156 shape).
      expect(observedAgentIds.length).toBeGreaterThan(0);
      expect(observedAgentIds[observedAgentIds.length - 1]).toBeNull();
    });

    // The queue is bounded. ACP filters interim monitor pulses before they
    // are ever queued, so every queued entry here is a terminal result and
    // eviction stays oldest-first; what changes is that the loss is recorded
    // instead of vanishing into a debug log.
    it('records what queue overflow discarded instead of losing it silently', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      vi.mocked(mockConfig.assertCanStartTurn).mockRejectedValue(
        new Error('turn admission closed for overflow test'),
      );

      const shellCallback = mockBackgroundShellRegistry.setNotificationCallback
        .mock.calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { shellId: string; status: string },
      ) => void;

      // Enqueued synchronously, so all 21 land before any drain runs.
      for (let index = 0; index < 20; index++) {
        shellCallback('shell done', `<shell-${index} />`, {
          shellId: `shell-${index}`,
          status: 'completed',
        });
      }
      debugLoggerWarnSpy.mockClear();
      shellCallback('shell done', '<shell-20 />', {
        shellId: 'shell-20',
        status: 'completed',
      });

      const internals = session as unknown as {
        notificationQueue: Array<{ taskId: string }>;
        notificationProcessing: boolean;
        droppedNotifications: { count: number };
      };
      expect(internals.notificationQueue).toHaveLength(20);
      expect(internals.notificationQueue[0]?.taskId).toBe('shell-1');
      expect(
        internals.notificationQueue.some((item) => item.taskId === 'shell-20'),
      ).toBe(true);
      expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
        'Notification queue overflow: evicting task=shell-0 kind=shell',
      );
      // The eviction is remembered, so the next turn can report it.
      expect(internals.droppedNotifications.count).toBe(1);

      internals.notificationProcessing = true;
      await session.cancelPendingPrompt();
      expect(internals.notificationQueue).toHaveLength(20);
      expect(internals.droppedNotifications.count).toBe(1);
      session.dispose();
      expect(internals.notificationQueue).toHaveLength(0);
      expect(internals.droppedNotifications.count).toBe(0);
      internals.notificationProcessing = false;
    });

    it('gives peers a separate queue allowance and records them only when taken for a turn', () => {
      vi.mocked(mockConfig.assertCanStartTurn).mockRejectedValue(
        new Error('turn admission closed for peer queue test'),
      );
      const shellCallback = mockBackgroundShellRegistry.setNotificationCallback
        .mock.calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { shellId: string; status: string },
      ) => void;
      const deliveries = Array.from(
        { length: MAX_BACKGROUND_NOTIFICATION_QUEUE },
        (_, index) => ({ msgId: `peer-${index}` }),
      );
      for (const delivery of deliveries) {
        expect(
          session.enqueuePeerMessage(
            '<peer model />',
            'peer display',
            delivery,
          ),
        ).toBe(true);
      }
      // A waiting message keeps a conditional close from discarding it.
      expect(session.collectActiveWorkHolds()).toContainEqual({
        category: 'session',
        id: 'session:active-turn',
      });
      expect(
        mockChatRecordingService.recordBackgroundTaskCompleted,
      ).not.toHaveBeenCalled();
      expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            content: { type: 'text', text: 'peer display' },
            _meta: expect.objectContaining({
              source: 'background_task_completed',
              backgroundTask: expect.objectContaining({
                kind: 'peer',
              }),
            }),
          }),
        }),
      );

      for (let index = 0; index <= MAX_BACKGROUND_NOTIFICATION_QUEUE; index++) {
        shellCallback('shell done', `<shell-${index} />`, {
          shellId: `shell-${index}`,
          status: 'completed',
        });
      }
      const internals = session as unknown as {
        notificationQueue: Array<{ taskId: string; kind: string }>;
      };
      expect(
        internals.notificationQueue.filter((item) => item.kind === 'shell'),
      ).toHaveLength(MAX_BACKGROUND_NOTIFICATION_QUEUE);
      expect(
        session.enqueuePeerMessage('<peer model />', 'peer display', {
          msgId: 'overflow',
        }),
      ).toBe(false);
      expect(session.takeQueuedPeerDeliveries()).toEqual(deliveries);
      expect(session.takeQueuedPeerDeliveries()).toEqual([]);
      expect(internals.notificationQueue).toHaveLength(
        MAX_BACKGROUND_NOTIFICATION_QUEUE,
      );

      session.dispose();
      expect(
        session.enqueuePeerMessage('<peer model />', 'peer display', {
          msgId: 'peer-3',
        }),
      ).toBe(false);
    });

    it('gives a queued peer message to the model as a turn of its own', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      expect(
        session.enqueuePeerMessage('<peer model />', 'peer display', {
          msgId: 'peer-turn',
        }),
      ).toBe(true);

      const sendMessageStream = vi.mocked(mockChat.sendMessageStream);
      await vi.waitFor(() => {
        expect(sendMessageStream).toHaveBeenCalledTimes(1);
      });
      const parts = (
        sendMessageStream.mock.calls[0]![1] as {
          message: Array<{ text: string }>;
        }
      ).message;
      expect(parts.some((part) => part.text === '<peer model />')).toBe(true);
      expect(session.takeQueuedPeerDeliveries()).toEqual([]);
      // Clients that show a turn's label alone show who sent it.
      expect(
        vi
          .mocked(mockClient.sessionUpdate)
          .mock.calls.some(
            ([{ update }]) =>
              update._meta?.['backgroundTurn']?.kind === 'peer' &&
              update._meta?.['backgroundTurn']?.label === 'peer display',
          ),
      ).toBe(true);
    });

    it('rejects new peer messages after Stop until the next prompt', async () => {
      const internals = session as unknown as {
        notificationProcessing: boolean;
      };
      internals.notificationProcessing = true;
      await session.cancelPendingPrompt();

      expect(
        session.enqueuePeerMessage('model', 'display', { msgId: 'paused' }),
      ).toBe(false);
      expect(session.takeQueuedPeerDeliveries()).toEqual([]);
      expect(session.collectActiveWorkHolds()).toEqual([]);

      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'resume' }],
      });
      expect(
        session.enqueuePeerMessage('model', 'display', { msgId: 'resumed' }),
      ).toBe(true);
      await vi.waitFor(() =>
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
      );
    });

    it('expires queued peer deliveries from the old conversation on /clear', async () => {
      const expired = vi.fn();
      session.dispose();
      setTestSession(
        new Session(
          'test-session-id',
          mockConfig,
          mockClient,
          mockSettings,
          undefined,
          undefined,
          [],
          undefined,
          expired,
        ),
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      const previous = { msgId: 'previous-conversation' };
      vi.mocked(
        nonInteractiveCliCommands.handleSlashCommand,
      ).mockImplementationOnce(
        async (_query, _abort, _config, _settings, hooks) => {
          expect(
            session.enqueuePeerMessage('previous', 'previous', previous),
          ).toBe(true);
          vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
          expect(
            session.enqueuePeerMessage('current', 'current', {
              msgId: 'current',
            }),
          ).toBe(true);
          hooks?.startNewSession?.('new-session-id');
          return { type: 'message', messageType: 'info', content: 'Cleared.' };
        },
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: '/clear' }],
      });

      expect(expired).toHaveBeenCalledExactlyOnceWith([previous]);
      const send = vi.mocked(mockChat.sendMessageStream);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0]![1]).toMatchObject({
        message: expect.arrayContaining([{ text: 'current' }]),
      });
    });

    it('records a queued daemon completion in the conversation that receives it after /clear', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      const nextRecorder = {
        ...mockChatRecordingService,
        recordBackgroundNotificationDelivery: vi.fn(),
        recordNotification: vi.fn(),
      };
      const modelText = 'The background picnic plan is ready.';
      vi.mocked(
        nonInteractiveCliCommands.handleSlashCommand,
      ).mockImplementationOnce(
        async (_query, _abort, _config, _settings, hooks) => {
          await expect(
            session.enqueueBackgroundNotification({
              displayText: 'Worker completed.',
              modelText,
              taskId: 'worker-before-clear',
              status: 'completed',
              kind: 'agent',
            }),
          ).resolves.toEqual({ accepted: true });
          vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
          vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(
            nextRecorder as unknown as NonNullable<
              ReturnType<typeof mockConfig.getChatRecordingService>
            >,
          );
          hooks?.startNewSession?.('new-session-id');
          return { type: 'message', messageType: 'info', content: 'Cleared.' };
        },
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: '/clear' }],
      });
      await vi.waitFor(() =>
        expect(mockChat.sendMessageStream).toHaveBeenCalledOnce(),
      );
      expect(
        vi.mocked(mockChat.sendMessageStream).mock.calls[0]?.[1],
      ).toMatchObject({
        message: expect.arrayContaining([{ text: modelText }]),
      });
      expect(
        mockChatRecordingService.recordNotificationStrict,
      ).toHaveBeenCalledOnce();
      expect(nextRecorder.recordNotification).toHaveBeenCalledExactlyOnceWith(
        [{ text: modelText }],
        'Worker completed.',
        expect.objectContaining({ taskId: 'worker-before-clear' }),
      );
      expect(
        nextRecorder.recordBackgroundNotificationDelivery,
      ).not.toHaveBeenCalled();
    });

    it('tells the model what queue overflow discarded on the next notification turn', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start background work' }],
      });
      mockBackgroundShellRegistry.getAll.mockReturnValue([
        { id: 'shell-1', description: 'npm test' },
      ]);

      const shellCallback = mockBackgroundShellRegistry.setNotificationCallback
        .mock.calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { shellId: string; status: string },
      ) => void;

      for (let index = 0; index < 21; index++) {
        shellCallback('shell done', `<shell-${index} />`, {
          shellId: `shell-${index}`,
          status: 'completed',
        });
      }

      const sendMessageStream = vi.mocked(mockChat.sendMessageStream);
      await vi.waitFor(() => {
        expect(sendMessageStream.mock.calls.length).toBeGreaterThanOrEqual(2);
      });

      // The evicted result never reaches the model, but its loss does — ahead
      // of the notification that displaced it, so the model reads it first.
      const notificationCall = sendMessageStream.mock.calls[1];
      const parts = (
        notificationCall[1] as { message: Array<{ text: string }> }
      ).message;
      expect(parts[0]?.text).toContain('<kind>queue</kind>');
      expect(parts[0]?.text).toContain('1 shell result (shell-0)');
      expect(parts[0]?.text).toContain(
        'The affected tasks were not stopped or deleted.',
      );
      expect(parts[1]?.text).toBe('<shell-1 />');

      const sessionUpdateCalls = vi.mocked(mockClient.sessionUpdate).mock.calls;
      const summaryUpdateIndex = sessionUpdateCalls.findIndex(
        ([{ update }]) =>
          update._meta?.backgroundTask?.kind === 'queue' &&
          update._meta.backgroundTask.status === 'dropped',
      );
      const survivingUpdateIndex = sessionUpdateCalls.findIndex(
        ([{ update }]) =>
          update._meta?.source === 'background_notification' &&
          update._meta.backgroundTask?.taskId === 'shell-1',
      );
      expect(summaryUpdateIndex).toBeGreaterThanOrEqual(0);
      expect(summaryUpdateIndex).toBeLessThan(survivingUpdateIndex);
      const recordingCalls = mockChatRecordingService.recordNotification.mock
        .calls as unknown as Array<
        [Array<{ text: string }>, string, { taskId: string } | undefined]
      >;
      const summaryRecordIndex = recordingCalls.findIndex(([recordedParts]) =>
        recordedParts[0]?.text.includes('<kind>queue</kind>'),
      );
      const itemRecordIndex = recordingCalls.findIndex(([recordedParts]) =>
        recordedParts[0]?.text.includes('<shell-1 />'),
      );
      expect(summaryRecordIndex).toBeGreaterThanOrEqual(0);
      expect(summaryRecordIndex).toBeLessThan(itemRecordIndex);
      expect(recordingCalls[summaryRecordIndex]?.[1]).toBe(
        'Dropped 1 background notification (queue full): 1 shell result (shell-0).',
      );
      expect(recordingCalls[summaryRecordIndex]?.[2]).toBeUndefined();
      expect(recordingCalls[itemRecordIndex]).toEqual([
        [{ text: '<shell-1 />' }],
        'shell done',
        expect.objectContaining({
          taskId: 'shell-1',
          commandLabel: 'npm test',
        }),
      ]);

      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Dropped 1 background notification (queue full): 1 shell result (shell-0).',
          },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            backgroundTask: { kind: 'queue', status: 'dropped' },
            backgroundTurn:
              sessionUpdateCalls[survivingUpdateIndex][0].update._meta
                ?.backgroundTurn,
          },
        },
      });
    });
  });
});
