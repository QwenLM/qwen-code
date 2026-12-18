/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  sharedLlmClient,
  runVisionBridgeSpy,
  TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
  createEmptyStream,
  createStreamWithChunks,
  createPreparationResponse,
  createOpenStream,
  mockChat,
  mockConfig,
  mockClient,
  session,
  mockChatRecordingService,
  mockLlmClient,
  mockBackgroundTaskRegistry,
  mockBackgroundShellRegistry,
  mockToolRegistry,
  mockGoalRuntime,
  boundGoalHost,
  stopHookNotices,
  pinLegacyLoop,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';

import { runAgentLoop } from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { userContentPushAcceptedKey } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { ShellToolInvocation } from '@qwen-code/qwen-code-core/tools/shell.js';
import { DATE_REMINDER_METADATA } from '@qwen-code/qwen-code-core/core/environmentContext.js';

import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '@qwen-code/qwen-code-core/services/session-api-history.js';

import type { Content, Part } from '@google/genai';

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import {
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_TASK_RESULT_META_KEY,
} from '@qwen-code/channel-base';

import { MID_TURN_GOAL_HANDOFF_METHOD } from '@qwen-code/acp-bridge/bridgeTypes';

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    describe('auto-compress', () => {
      describe('queued input during a streaming response', () => {
        const interruptPrefix =
          '\n[User message received while you were responding; your response was interrupted]: ';
        const responsePrefix =
          '\n[User message received while you were responding]: ';
        const readFileTool = (
          execute: ReturnType<typeof vi.fn>,
          permission: 'allow' | 'ask' = 'allow',
        ) => ({
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue(permission),
            ...(permission === 'ask' && {
              getConfirmationDetails: vi.fn().mockResolvedValue({
                type: 'info',
                title: 'Read file',
                prompt: 'Read /tmp/test.txt?',
                onConfirm: vi.fn(),
              }),
            }),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute,
          }),
        });
        const readFileCall = {
          type: core.StreamEventType.CHUNK,
          value: {
            functionCalls: [
              { id: 'c', name: 'read_file', args: { path: '/tmp/test.txt' } },
            ],
          },
        };
        const textChunk = {
          type: core.StreamEventType.CHUNK,
          value: { candidates: [{ content: { parts: [{ text: 'plan A' }] } }] },
        };
        const finishChunk = {
          type: core.StreamEventType.CHUNK,
          value: { candidates: [{ finishReason: FinishReason.STOP }] },
        };
        const imageItem = {
          messageId: 'm-image',
          displayText: 'look at this',
          content: [
            { type: 'text', text: 'look at this' },
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          ],
        };
        const drainCalls = () =>
          vi
            .mocked(mockClient.extMethod)
            .mock.calls.filter((call) => call[0] === 'craft/drainMidTurnQueue');
        const nextTick = () =>
          new Promise<void>((resolve) => setImmediate(resolve));
        // Drives the mid-turn drain deadlines; everything else stays real.
        const useFakeDrainTimers = () =>
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const pastDrainTimeout = () => vi.advanceTimersByTimeAsync(2_100);

        /** Opens send number `emptyBefore + 1`; every other send is empty. */
        function openResponse(
          chunks: Array<{ type: unknown; value?: unknown }>,
          emptyBefore = 0,
        ) {
          let markStreaming!: () => void;
          const streaming = new Promise<void>((resolve) => {
            markStreaming = resolve;
          });
          let release!: () => void;
          const released = new Promise<void>((resolve) => {
            release = resolve;
          });
          const state: { signal?: AbortSignal } = {};
          let sends = 0;
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementation(
              async (
                _model: string,
                request: { config: { abortSignal: AbortSignal } },
              ) => {
                if (sends++ !== emptyBefore) return createEmptyStream();
                state.signal = request.config.abortSignal;
                const open = createOpenStream(
                  chunks,
                  request.config.abortSignal,
                  released,
                  markStreaming,
                );
                // A provider ends a response with its finish reason.
                return (async function* () {
                  yield* open;
                  yield finishChunk;
                })();
              },
            );
          return { streaming, release, state };
        }

        const startPrompt = () =>
          session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'do it' }],
            },
            {
              version: 1,
              sessionId: 'test-session-id',
              promptId: 'rpc-steer',
            },
          );

        describe.each([true, false])('ACP steering (shared=%s)', (shared) => {
          it.each([true, false])(
            'credits only accepted input (%s)',
            async (accepted) => {
              if (!shared) pinLegacyLoop();
              const client = sharedLlmClient();
              mockConfig.getLlmClient = vi.fn(() => client);
              const messages = ['change course'];
              vi.mocked(mockClient.extMethod).mockResolvedValue({ messages });
              mockChat.sendMessageStream = vi
                .fn()
                .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
                .mockImplementationOnce(async (_model, { message }) => {
                  if (accepted)
                    message[userContentPushAcceptedKey] = [...message];
                  return createEmptyStream();
                });
              const execute = vi.fn().mockResolvedValue({ llmContent: 'ok' });
              mockToolRegistry.getTool.mockReturnValue(readFileTool(execute));
              await startPrompt();
              expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
              expect(client['experienceSignals'].userSteer).toBe(accepted);
              expect(client['toolCallCount']).toBe(accepted ? 1 : 0);
            },
          );
        });

        it('cuts the response short and answers the input in the same turn', async () => {
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValueOnce({ messages: ['use plan B instead'] })
            .mockResolvedValue({ messages: [] });
          const { streaming, state } = openResponse([textChunk]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(state.signal?.aborted).toBe(true);
          expect(drainCalls()[0]).toEqual([
            'craft/drainMidTurnQueue',
            {
              sessionId: 'test-session-id',
              promptId: 'rpc-steer',
              userInputOnly: true,
            },
          ]);
          const midTurnPart = { text: `${interruptPrefix}use plan B instead` };
          const sends = vi.mocked(mockChat.sendMessageStream).mock.calls;
          expect(sends).toHaveLength(2);
          expect(sends[1]?.[1].message).toEqual([midTurnPart]);
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).toHaveBeenCalledWith([midTurnPart], 'use plan B instead');
        });

        it('answers the input when the cut response ends with an error', async () => {
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValueOnce({ messages: ['use plan B instead'] })
            .mockResolvedValue({ messages: [] });
          let markStreaming!: () => void;
          const streaming = new Promise<void>((resolve) => {
            markStreaming = resolve;
          });
          let sends = 0;
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementation(
              async (
                _model: string,
                request: { config: { abortSignal: AbortSignal } },
              ) => {
                if (sends++ > 0) return createEmptyStream();
                const signal = request.config.abortSignal;
                return (async function* () {
                  yield textChunk;
                  markStreaming();
                  await new Promise<void>((resolve) =>
                    signal.addEventListener('abort', () => resolve(), {
                      once: true,
                    }),
                  );
                  throw Object.assign(new Error('upstream 429'), {
                    status: 429,
                  });
                })();
              },
            );

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();

          // The cut response was given up; the input goes out in its place.
          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          const calls = vi.mocked(mockChat.sendMessageStream).mock.calls;
          expect(calls).toHaveLength(2);
          expect(calls[1]?.[1].message).toEqual([
            { text: `${interruptPrefix}use plan B instead` },
          ]);
        });

        describe.each([false, true])('shared round (kernel=%s)', (kernel) => {
          beforeEach(() => {
            mockConfig.isEventBusAgentLoopEnabled = vi
              .fn()
              .mockReturnValue(kernel);
            vi.mocked(runAgentLoop).mockClear();
          });

          afterEach(() => {
            // Each round ran on the kernel when it is on.
            for (const [options] of vi.mocked(runAgentLoop).mock.calls) {
              expect(options).toMatchObject({ useEventBus: kernel });
            }
          });

          /** Streams `plan A`, then holds the response until it is cut. */
          function openSharedResponse(
            endsWithError = false,
            firstEvent: { type: unknown; value: unknown } = {
              type: core.LlmEventType.Content,
              value: 'plan A',
            },
          ) {
            let markStreaming!: () => void;
            const streaming = new Promise<void>((resolve) => {
              markStreaming = resolve;
            });
            const sends: Array<
              [Part[], AbortSignal, string, Record<string, unknown>]
            > = [];
            mockConfig.isUnifiedAgentLoopEnabled = vi
              .fn()
              .mockReturnValue(true);
            Object.assign(mockLlmClient, {
              admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
              sendMessageStream: vi.fn(
                (
                  parts: Part[],
                  signal: AbortSignal,
                  promptId: string,
                  options: Record<string, unknown>,
                ) => {
                  sends.push([parts, signal, promptId, options]);
                  if (sends.length > 1) return createEmptyStream();
                  return (async function* () {
                    yield firstEvent;
                    markStreaming();
                    await new Promise<void>((resolve) =>
                      signal.addEventListener('abort', () => resolve(), {
                        once: true,
                      }),
                    );
                    if (endsWithError) {
                      throw Object.assign(new Error('upstream 429'), {
                        status: 429,
                      });
                    }
                    yield { type: core.LlmEventType.UserCancelled };
                  })();
                },
              ),
            });
            return { streaming, sends };
          }

          it('ends the turn for input sent while a shared round streams a tool call', async () => {
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValue({ messages: ['use plan B instead'] });
            const { streaming, sends } = openSharedResponse(false, {
              type: core.LlmEventType.ToolCallPreparation,
              value: { callId: 'call-write', toolName: 'write_file' },
            });

            const done = startPrompt();
            await streaming;
            session.sendMidTurnInputNow();

            await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
            expect(sends[0][1].aborted).toBe(true);
            expect(sends).toHaveLength(1);
            expect(drainCalls()).toHaveLength(0);
          });

          it.each([
            ['', false],
            [' when the cut response ends with an error', true],
          ])(
            'cuts the response short and answers the input in the same turn%s',
            async (_label, endsWithError) => {
              mockClient.extMethod = vi
                .fn()
                .mockResolvedValueOnce({ messages: ['use plan B instead'] })
                .mockResolvedValue({ messages: [] });
              const { streaming, sends } = openSharedResponse(endsWithError);

              const done = startPrompt();
              await streaming;
              session.sendMidTurnInputNow();

              await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
              expect(sends[0][1].aborted).toBe(true);
              expect(sends).toHaveLength(2);
              expect(sends[1][0]).toEqual([
                { text: `${interruptPrefix}use plan B instead` },
              ]);
              expect(sends[1][3]).toMatchObject({
                type: core.SendMessageType.Steer,
              });
              // The session runs the client's memory tasks once the turn ends.
              expect(
                mockLlmClient.runManagedAutoMemoryBackgroundTasks,
              ).toHaveBeenCalledExactlyOnceWith(
                core.SendMessageType.UserQuery,
                {
                  skipMemoryExtraction: false,
                },
              );
            },
          );

          it('lets the Todo Stop Guard yield to input taken as the response finished', async () => {
            let markStreaming!: () => void;
            const streaming = new Promise<void>((resolve) => {
              markStreaming = resolve;
            });
            let finish!: () => void;
            const finishing = new Promise<void>((resolve) => {
              finish = resolve;
            });
            let policyResult: unknown = 'not asked';
            const sends: Array<[Part[], Record<string, unknown>]> = [];
            mockConfig.isUnifiedAgentLoopEnabled = vi
              .fn()
              .mockReturnValue(true);
            Object.assign(mockLlmClient, {
              admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
              sendMessageStream: vi.fn(
                (
                  parts: Part[],
                  signal: AbortSignal,
                  promptId: string,
                  options: { stopPolicies?: core.StopPolicy[] },
                ) => {
                  sends.push([parts, options]);
                  if (sends.length > 1) return createEmptyStream();
                  return (async function* () {
                    yield { type: core.LlmEventType.Content, value: 'plan A' };
                    markStreaming();
                    await finishing;
                    yield {
                      type: core.LlmEventType.Finished,
                      value: { reason: FinishReason.STOP },
                    };
                    // The client's stop point, after the window closed.
                    policyResult = await options.stopPolicies?.[0]?.continueAt({
                      promptId,
                      signal,
                    });
                  })();
                },
              ),
            });
            let answerDrain!: (value: unknown) => void;
            mockClient.extMethod = vi
              .fn()
              .mockImplementationOnce(
                () =>
                  new Promise((resolve) => {
                    answerDrain = resolve;
                  }),
              )
              .mockResolvedValue({ messages: [] });
            const decide = vi.spyOn(
              (session as unknown as { todoStopGuard: { decide: () => void } })
                .todoStopGuard,
              'decide',
            );

            const done = startPrompt();
            await streaming;
            session.sendMidTurnInputNow();
            await nextTick();
            finish();
            await nextTick();
            answerDrain({ messages: ['also check tests'] });

            await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
            // The guard neither decided nor claimed a continuation.
            expect(policyResult).toBeUndefined();
            expect(decide).not.toHaveBeenCalled();
            expect(
              vi
                .mocked(mockClient.extMethod)
                .mock.calls.some(
                  ([method]) =>
                    method === TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
                ),
            ).toBe(false);
            expect(sends).toHaveLength(2);
            expect(sends[1][0]).toEqual([
              { text: `${responsePrefix}also check tests` },
            ]);
            expect(sends[1][1]).toMatchObject({
              type: core.SendMessageType.Steer,
            });
          });

          describe('in a Goal turn', () => {
            const permit: core.GoalTurnPermit = {
              goalId: 'goal-1',
              revision: 1,
              turnId: 'turn-late-input',
            };
            const turnKey = 'goal-runtime:turn-late-input';

            /**
             * Runs a Goal continuation whose first response takes input that
             * its drain answers after the response finished. Each round ends
             * as the client ends one: its stop point, then `atStop`.
             */
            async function runWithLateInput(
              atStop: (
                options: { stopPolicies?: core.StopPolicy[] },
                signal: AbortSignal,
                promptId: string,
                first: boolean,
              ) => Promise<void>,
            ) {
              let live = true;
              mockGoalRuntime.getSnapshot.mockReturnValue({
                v: 2,
                activity: 'running',
                goal: {
                  goalId: 'goal-1',
                  revision: 1,
                  objective: 'check weather',
                  status: 'active',
                  evidenceCursor: { recordId: 'cursor-1' },
                  turnCount: 0,
                  activeTimeMs: 0,
                  tokensUsed: 0,
                  createdAt: 1234,
                  updatedAt: 1234,
                },
              });
              mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
                live && key === turnKey ? permit : undefined,
              );
              mockGoalRuntime.finishTurn.mockImplementation(async () => {
                live = false;
              });
              let pushCount = 0;
              Object.assign(mockChat, {
                getUserContentPushCount: vi.fn(() => pushCount),
              });
              let markStreaming!: () => void;
              const streaming = new Promise<void>((resolve) => {
                markStreaming = resolve;
              });
              let finish!: () => void;
              const finishing = new Promise<void>((resolve) => {
                finish = resolve;
              });
              const sends: Array<
                [Part[], AbortSignal, Record<string, unknown>]
              > = [];
              const refused: string[] = [];
              mockConfig.isUnifiedAgentLoopEnabled = vi
                .fn()
                .mockReturnValue(true);
              Object.assign(mockLlmClient, {
                admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
                sendMessageStream: vi.fn(
                  (
                    parts: Part[],
                    signal: AbortSignal,
                    promptId: string,
                    options: {
                      stopPolicies?: core.StopPolicy[];
                      goalPermit?: core.GoalTurnPermit;
                      goalTurnKey?: string;
                    },
                  ) => {
                    sends.push([
                      parts,
                      signal,
                      options as Record<string, unknown>,
                    ]);
                    const first = sends.length === 1;
                    return (async function* () {
                      // The client refuses a send under a permit the runtime
                      // no longer holds, before its request goes out.
                      if (
                        options.goalPermit &&
                        !mockGoalRuntime.permitForTurn(options.goalTurnKey!)
                      ) {
                        refused.push(promptId);
                        throw new Error('Goal turn permit is no longer valid');
                      }
                      pushCount++;
                      yield { type: core.LlmEventType.Content, value: 'done' };
                      if (first) {
                        markStreaming();
                        await finishing;
                      }
                      yield {
                        type: core.LlmEventType.Finished,
                        value: { reason: FinishReason.STOP },
                      };
                      await atStop(options, signal, promptId, first);
                    })();
                  },
                ),
              });
              let answerDrain: ((value: unknown) => void) | undefined;
              mockClient.extMethod = vi.fn().mockImplementation((method) => {
                if (method === 'craft/drainMidTurnQueue' && !answerDrain) {
                  return new Promise((resolve) => {
                    answerDrain = resolve;
                  });
                }
                return Promise.resolve({ messages: [] });
              });

              void boundGoalHost!.startGoalTurn({
                permit,
                continuationContext: 'check weather',
              });
              await streaming;
              session.sendMidTurnInputNow();
              await vi.waitFor(() => expect(answerDrain).toBeDefined());
              finish();
              await nextTick();
              answerDrain!({ messages: ['late steer'] });
              await vi.waitFor(() => expect(sends).toHaveLength(2));
              await vi.waitFor(() =>
                expect(mockGoalRuntime.finishTurn).toHaveBeenCalled(),
              );
              return { sends, refused };
            }

            it('keeps the turn to answer input taken as the response finished', async () => {
              const { sends, refused } = await runWithLateInput(
                async (options, signal, promptId) => {
                  // The client's stop point: a stop policy, then a natural end
                  // finishes the Goal turn unless the round's signal ended.
                  await options.stopPolicies?.[0]?.continueAt({
                    promptId,
                    signal,
                  });
                  if (!signal.aborted) await mockGoalRuntime.finishTurn(permit);
                },
              );

              expect(refused).toEqual([]);
              // The finished response was not cut; its round ended so the
              // client left the turn to the session.
              expect(sends[0][1].aborted).toBe(true);
              expect(sends[1][0]).toEqual([
                { text: `${responsePrefix}late steer` },
              ]);
              expect(sends[1][2]).toMatchObject({
                type: core.SendMessageType.Steer,
                goalPermit: permit,
                goalTurnKey: turnKey,
              });
              expect(mockGoalRuntime.finishTurn).toHaveBeenCalledOnce();
            });

            it('answers input taken as the Stop hook capped the turn outside the Goal', async () => {
              const { sends, refused } = await runWithLateInput(
                async (options, _signal, _promptId, first) => {
                  if (!first) return;
                  // The client's Stop-hook cap pauses the Goal and releases
                  // the turn's permit.
                  options.stopPolicies?.[0]?.onStopHookCap?.();
                  await mockGoalRuntime.finishTurn(permit);
                },
              );

              expect(refused).toEqual([]);
              expect(sends[1][0]).toEqual([
                { text: `${responsePrefix}late steer` },
              ]);
              expect(sends[1][2]).toMatchObject({
                type: core.SendMessageType.Steer,
              });
              expect(sends[1][2]['goalPermit']).toBeUndefined();
              expect(mockGoalRuntime.finishTurn).toHaveBeenCalledOnce();
            });
          });

          /**
           * Holds the first request before it reaches history until `push`,
           * then holds its response, after `beforeAnswer` events, until it is
           * cut or released.
           */
          function holdSharedRequest(beforeAnswer: unknown[] = []) {
            let markReached!: () => void;
            const reached = new Promise<void>((resolve) => {
              markReached = resolve;
            });
            let markPushed!: () => void;
            const pushedNow = new Promise<void>((resolve) => {
              markPushed = resolve;
            });
            let push!: () => void;
            const pushGate = new Promise<void>((resolve) => {
              push = resolve;
            });
            let release!: () => void;
            const released = new Promise<void>((resolve) => {
              release = resolve;
            });
            let pushes = 0;
            Object.assign(mockChat, {
              getUserContentPushCount: vi.fn(() => pushes),
            });
            const sends: Array<
              [Part[], AbortSignal, string, Record<string, unknown>]
            > = [];
            mockConfig.isUnifiedAgentLoopEnabled = vi
              .fn()
              .mockReturnValue(true);
            Object.assign(mockLlmClient, {
              admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
              sendMessageStream: vi.fn(
                (
                  parts: Part[],
                  signal: AbortSignal,
                  promptId: string,
                  options: Record<string, unknown>,
                ) => {
                  sends.push([parts, signal, promptId, options]);
                  if (sends.length > 1) {
                    pushes++;
                    return createEmptyStream();
                  }
                  return (async function* () {
                    markReached();
                    await pushGate;
                    pushes++;
                    markPushed();
                    for (const event of beforeAnswer) yield event;
                    await Promise.race([
                      released,
                      new Promise<void>((resolve) =>
                        signal.addEventListener('abort', () => resolve(), {
                          once: true,
                        }),
                      ),
                    ]);
                    if (signal.aborted) {
                      yield { type: core.LlmEventType.UserCancelled };
                    }
                  })();
                },
              ),
            });
            return { reached, pushedNow, push, release, sends };
          }

          it('cuts a response that has not answered yet', async () => {
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValueOnce({ messages: ['use plan B instead'] })
              .mockResolvedValue({ messages: [] });
            const { pushedNow, push, release, sends } = holdSharedRequest();

            const done = startPrompt();
            push();
            await pushedNow;
            // The request is out and the model has not answered yet.
            session.sendMidTurnInputNow();
            try {
              await vi.waitFor(() => expect(sends[0][1].aborted).toBe(true));
            } finally {
              release();
            }

            await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
            expect(sends).toHaveLength(2);
            expect(sends[1][0]).toEqual([
              { text: `${interruptPrefix}use plan B instead` },
            ]);
            expect(sends[1][3]).toMatchObject({
              type: core.SendMessageType.Steer,
            });
          });

          it('takes input sent before the request went out once its response opens', async () => {
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValueOnce({ messages: ['use plan B instead'] })
              .mockResolvedValue({ messages: [] });
            const { reached, push, release, sends } = holdSharedRequest([
              { type: core.LlmEventType.Content, value: 'plan A' },
            ]);

            const done = startPrompt();
            await reached;
            // A cut now would drop the prompt the request carries.
            session.sendMidTurnInputNow();
            await nextTick();
            expect(drainCalls()).toHaveLength(0);
            expect(sends[0][1].aborted).toBe(false);
            push();
            try {
              await vi.waitFor(() => expect(sends[0][1].aborted).toBe(true));
            } finally {
              release();
            }

            await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
            expect(sends).toHaveLength(2);
            expect(sends[1][0]).toEqual([
              { text: `${interruptPrefix}use plan B instead` },
            ]);
          });

          it('leaves a finished response alone while the round goes on', async () => {
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValueOnce({ messages: ['use plan B instead'] })
              .mockResolvedValue({ messages: [] });
            let markFinished!: () => void;
            const finished = new Promise<void>((resolve) => {
              markFinished = resolve;
            });
            let release!: () => void;
            const released = new Promise<void>((resolve) => {
              release = resolve;
            });
            const signals: AbortSignal[] = [];
            mockConfig.isUnifiedAgentLoopEnabled = vi
              .fn()
              .mockReturnValue(true);
            Object.assign(mockLlmClient, {
              admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
              sendMessageStream: vi.fn(
                (_parts: Part[], signal: AbortSignal) => {
                  signals.push(signal);
                  if (signals.length > 1) return createEmptyStream();
                  return (async function* () {
                    yield { type: core.LlmEventType.Content, value: 'plan A' };
                    yield {
                      type: core.LlmEventType.Finished,
                      value: { reason: FinishReason.STOP },
                    };
                    markFinished();
                    // The client's own work after the response, such as a
                    // next-speaker check.
                    await released;
                  })();
                },
              ),
            });

            const done = startPrompt();
            await finished;
            session.sendMidTurnInputNow();
            await new Promise((resolve) => setImmediate(resolve));
            release();

            await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
            expect(signals[0].aborted).toBe(false);
            expect(signals).toHaveLength(1);
          });

          it.each([
            {
              type: core.LlmEventType.HookSystemMessage,
              value:
                'Stop hook blocked continuation 1 consecutive time; overriding and ending the turn.',
            },
            {
              type: core.LlmEventType.StopHookLoop,
              value: {
                iterationCount: 1,
                reasons: ['Finish the requested work'],
                stopHookCount: 1,
              },
            },
          ] as const)(
            'keeps stop-time input queued when the client emits $type',
            async (hookEvent) => {
              mockClient.extMethod = vi
                .fn()
                .mockResolvedValueOnce({ messages: ['use plan B instead'] })
                .mockResolvedValue({ messages: [] });
              let markHookStarted!: () => void;
              const hookStarted = new Promise<void>((resolve) => {
                markHookStarted = resolve;
              });
              let releaseHook!: () => void;
              const hookReleased = new Promise<void>((resolve) => {
                releaseHook = resolve;
              });
              const signals: AbortSignal[] = [];
              mockConfig.isUnifiedAgentLoopEnabled = vi
                .fn()
                .mockReturnValue(true);
              Object.assign(mockLlmClient, {
                admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
                sendMessageStream: vi.fn(
                  (_parts: Part[], signal: AbortSignal) => {
                    signals.push(signal);
                    if (signals.length > 1) return createEmptyStream();
                    return (async function* () {
                      yield {
                        type: core.LlmEventType.Content,
                        value: 'plan A',
                      };
                      yield {
                        type: core.LlmEventType.Finished,
                        value: { reason: FinishReason.STOP },
                      };
                      markHookStarted();
                      await hookReleased;
                      yield hookEvent;
                      await nextTick();
                    })();
                  },
                ),
              });

              const done = startPrompt();
              await hookStarted;
              session.sendMidTurnInputNow();
              releaseHook();

              await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
              expect(signals[0].aborted).toBe(false);
              expect(drainCalls()).toHaveLength(0);
              expect(signals).toHaveLength(1);
            },
          );
        });

        it('cuts a response that has not streamed anything yet', async () => {
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValueOnce({ messages: ['use plan B instead'] })
            .mockResolvedValue({ messages: [] });
          let markSent!: () => void;
          const sent = new Promise<void>((resolve) => {
            markSent = resolve;
          });
          let openResponseNow!: () => void;
          const opened = new Promise<void>((resolve) => {
            openResponseNow = resolve;
          });
          let release!: () => void;
          const released = new Promise<void>((resolve) => {
            release = resolve;
          });
          let signal: AbortSignal | undefined;
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(
              async (
                _model: string,
                request: { config: { abortSignal: AbortSignal } },
              ) => {
                signal = request.config.abortSignal;
                markSent();
                await opened;
                return createOpenStream(
                  [],
                  request.config.abortSignal,
                  released,
                  () => {},
                );
              },
            )
            .mockResolvedValue(createEmptyStream());

          const done = startPrompt();
          await sent;
          // The request is out but no response is open yet: the input cuts
          // the wait for one.
          session.sendMidTurnInputNow();
          await nextTick();
          openResponseNow();
          try {
            await vi.waitFor(() => expect(signal?.aborted).toBe(true));
          } finally {
            release();
          }

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[1]?.[1].message,
          ).toEqual([{ text: `${interruptPrefix}use plan B instead` }]);
        });

        it('cuts a Goal continuation short and answers the input in it', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-send-now',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue({
            v: 2,
            activity: 'running',
            goal: {
              goalId: 'goal-1',
              revision: 1,
              objective: 'check weather',
              status: 'active',
              evidenceCursor: { recordId: 'cursor-1' },
              turnCount: 0,
              activeTimeMs: 0,
              tokensUsed: 0,
              createdAt: 1234,
              updatedAt: 1234,
            },
          });
          mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
            turnKey === 'goal-runtime:turn-send-now' ? permit : undefined,
          );
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValueOnce({ messages: ['use plan B instead'] })
            .mockResolvedValue({ messages: [] });
          const { streaming, state } = openResponse([textChunk]);

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'check weather',
          });
          await streaming;
          session.sendMidTurnInputNow();

          await vi.waitFor(() =>
            expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit),
          );
          expect(state.signal?.aborted).toBe(true);
          // The host does not know a Goal continuation's id.
          expect(drainCalls()[0]).toEqual([
            'craft/drainMidTurnQueue',
            { sessionId: 'test-session-id', userInputOnly: true },
          ]);
          const sends = vi.mocked(mockChat.sendMessageStream).mock.calls;
          expect(sends).toHaveLength(2);
          expect(sends[1]?.[1].message).toEqual([
            { text: `${interruptPrefix}use plan B instead` },
          ]);
        });

        it('lets the response finish when the queue holds nothing', async () => {
          mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
          const { streaming, release, state } = openResponse([textChunk]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(drainCalls()).toHaveLength(1));
          await nextTick();
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(state.signal?.aborted).toBe(false);
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });

        it('keeps Send now bound to the current prompt during Goal preemption', async () => {
          const permit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'retiring',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue({
            v: 2,
            activity: 'running',
            goal: {
              goalId: permit.goalId,
              revision: permit.revision,
              objective: 'check weather',
              status: 'active',
              evidenceCursor: { recordId: 'cursor-1' },
              turnCount: 0,
              activeTimeMs: 0,
              tokensUsed: 0,
              createdAt: 1234,
              updatedAt: 1234,
            },
          });
          mockGoalRuntime.permitForTurn.mockImplementation((key) => {
            if (key === 'goal-runtime:retiring') return permit;
            if (key.startsWith('goal-user:'))
              return { ...permit, turnId: 'incoming' };
            return undefined;
          });
          mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
          let markStreamHeld!: () => void;
          const held = new Promise<void>((resolve) => {
            markStreamHeld = resolve;
          });
          let releaseStream!: () => void;
          const released = new Promise<void>((resolve) => {
            releaseStream = resolve;
          });
          let retiringSignal: AbortSignal | undefined;
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(
              async (
                _model: string,
                request: { config: { abortSignal: AbortSignal } },
              ) => {
                retiringSignal = request.config.abortSignal;
                return (async function* () {
                  yield readFileCall;
                  markStreamHeld();
                  await released;
                })();
              },
            )
            .mockResolvedValue(createEmptyStream());

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'check weather',
          });
          await held;
          const incoming = startPrompt();
          try {
            await vi.waitFor(() => expect(retiringSignal?.aborted).toBe(true));
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
            session.sendMidTurnInputNow();
          } finally {
            releaseStream();
          }

          await expect(incoming).resolves.toEqual({ stopReason: 'end_turn' });
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        });

        it('ends the turn for input sent once the response called a tool', async () => {
          const execute = vi
            .fn()
            .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
          mockToolRegistry.getTool.mockReturnValue(readFileTool(execute));
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['also check tests'] });
          const { streaming, state } = openResponse([readFileCall]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();

          // Nothing is taken: the host sends the input as the next prompt.
          await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
          expect(state.signal?.aborted).toBe(true);
          expect(drainCalls()).toHaveLength(0);
          expect(execute).not.toHaveBeenCalled();
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });

        it('keeps queued cron fires until the Send now handoff settles', async () => {
          type Fire = (job: {
            id: string;
            prompt: string;
            cronExpr: string;
          }) => void;
          let fireCron!: Fire;
          const scheduler = {
            hasPendingWork: true,
            enableDurable: vi.fn().mockResolvedValue(undefined),
            start: vi.fn((callback: Fire) => {
              fireCron = callback;
            }),
            stop: vi.fn(),
            list: vi.fn().mockReturnValue([]),
            getExitSummary: vi.fn().mockReturnValue(undefined),
          };
          mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
          mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
          session.startCronScheduler();
          await vi.waitFor(() => expect(scheduler.start).toHaveBeenCalled());

          let finishHandoff!: () => void;
          const handoff = new Promise<Record<string, unknown>>((resolve) => {
            finishHandoff = () => resolve({});
          });
          mockClient.extMethod = vi.fn((method) =>
            method === MID_TURN_GOAL_HANDOFF_METHOD
              ? handoff
              : Promise.resolve({ messages: [] }),
          );
          const { streaming, release } = openResponse([readFileCall]);
          const foreground = startPrompt();
          await streaming;
          fireCron({
            id: 'first',
            prompt: 'first cron fire',
            cronExpr: '* * * * *',
          });
          fireCron({
            id: 'second',
            prompt: 'second cron fire',
            cronExpr: '* * * * *',
          });

          try {
            session.sendMidTurnInputNow();
            await expect(foreground).resolves.toEqual({
              stopReason: 'cancelled',
            });
            await nextTick();
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
            await expect(
              session.prompt(
                {
                  sessionId: 'test-session-id',
                  prompt: [{ type: 'text', text: 'correct foreground' }],
                },
                {
                  version: 1,
                  sessionId: 'test-session-id',
                  promptId: 'promoted-correction',
                },
              ),
            ).resolves.toEqual({ stopReason: 'end_turn' });
            await nextTick();
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);

            finishHandoff();
            await vi.waitFor(() =>
              expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(4),
            );
            // The client adds a date reminder while history holds none.
            expect(
              vi
                .mocked(mockChat.sendMessageStream)
                .mock.calls.map(([, request]) =>
                  (request.message as Part[]).filter(
                    (part) => !part.partMetadata?.[DATE_REMINDER_METADATA],
                  ),
                ),
            ).toEqual(
              [
                'do it',
                'correct foreground',
                'first cron fire',
                'second cron fire',
              ].map((text) => [{ text }]),
            );
            expect(scheduler.stop).not.toHaveBeenCalled();
          } finally {
            release();
            finishHandoff();
          }
        });

        it('lets a queued per_task channel prompt settle during the Send now handoff', async () => {
          let finishHandoff!: () => void;
          const handoff = new Promise<Record<string, unknown>>((resolve) => {
            finishHandoff = () => resolve({});
          });
          mockClient.extMethod = vi.fn((method) => {
            if (method === MID_TURN_GOAL_HANDOFF_METHOD) return handoff;
            return Promise.resolve(
              method === '_qwencode/start_turn'
                ? { accepted: true }
                : { messages: [] },
            );
          });
          const { streaming, release } = openResponse([readFileCall]);
          const foreground = startPrompt();
          const cancelChannel = new AbortController();
          try {
            await streaming;
            session.sendMidTurnInputNow();
            await expect(foreground).resolves.toEqual({
              stopReason: 'cancelled',
            });
            expect(mockClient.extMethod).toHaveBeenCalledWith(
              MID_TURN_GOAL_HANDOFF_METHOD,
              { sessionId: 'test-session-id' },
            );

            const task = {
              id: 'channel-task',
              description: 'Channel task',
              isBackgrounded: true,
              notified: false,
              status: 'running',
              todoWorkChainId: 'test-session-id########2',
            };
            mockBackgroundTaskRegistry.getAll.mockReturnValue([task]);
            const textStream = (text: string) =>
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: { candidates: [{ content: { parts: [{ text }] } }] },
                },
              ]);
            const send = vi
              .fn()
              .mockResolvedValueOnce(textStream('Channel response'))
              .mockResolvedValueOnce(textStream('Related result'))
              .mockResolvedValueOnce(textStream('Independent result'));
            mockChat.sendMessageStream = send;
            const settled = vi.fn();
            const channelPrompt = session
              .prompt(
                {
                  sessionId: 'test-session-id',
                  prompt: [{ type: 'text', text: 'channel message' }],
                  _meta: {
                    [CHANNEL_PROMPT_META_KEY]: true,
                    [CHANNEL_OUTPUT_MODE_META_KEY]: 'per_task',
                  },
                },
                {
                  version: 1,
                  sessionId: 'test-session-id',
                  promptId: 'queued-channel',
                },
                cancelChannel.signal,
              )
              .then(settled);
            await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));

            const notify =
              mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.at(
                -1,
              )![0];
            notify('independent done', '<independent />', {
              agentId: 'independent-task',
              status: 'completed',
              todoWorkChainId: 'another-chain',
            });
            task.status = 'completed';
            task.notified = true;
            notify('related done', '<related />', {
              agentId: task.id,
              status: 'completed',
              todoWorkChainId: task.todoWorkChainId,
            });
            await vi.waitFor(() =>
              expect(settled).toHaveBeenCalledWith(
                expect.objectContaining({
                  stopReason: 'end_turn',
                  _meta: expect.objectContaining({
                    [CHANNEL_TASK_RESULT_META_KEY]: 'Related result',
                  }),
                }),
              ),
            );
            await channelPrompt;
            await nextTick();
            expect(send).toHaveBeenCalledTimes(2);
            expect(mockClient.extMethod).not.toHaveBeenCalledWith(
              '_qwencode/start_turn',
              expect.anything(),
            );

            // Another prompt can still hold the FIFO after the channel settles.
            finishHandoff();
            await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
            expect(mockClient.extMethod).toHaveBeenCalledWith(
              '_qwencode/start_turn',
              expect.objectContaining({ taskId: 'independent-task' }),
            );
          } finally {
            cancelChannel.abort();
            release();
            finishHandoff();
          }
        });

        it('ends the turn for input sent while its tools run', async () => {
          let toolSignal: AbortSignal | undefined;
          let markRunning!: () => void;
          const running = new Promise<void>((resolve) => {
            markRunning = resolve;
          });
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi.fn().mockImplementation(
                (signal: AbortSignal) =>
                  new Promise((resolve) => {
                    toolSignal = signal;
                    markRunning();
                    signal.addEventListener(
                      'abort',
                      () =>
                        resolve({ llmContent: 'stopped', returnDisplay: '' }),
                      { once: true },
                    );
                  }),
              ),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['also check tests'] });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());

          const done = startPrompt();
          await running;
          session.sendMidTurnInputNow();

          await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
          expect(toolSignal?.aborted).toBe(true);
          expect(drainCalls()).toHaveLength(0);
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          // Only the turn ends: cron and background notifications go on.
          expect(
            (session as unknown as { notificationsPaused: boolean })
              .notificationsPaused,
          ).toBe(false);
        });

        it('ends the turn for input sent while a tool waits for approval', async () => {
          const execute = vi.fn();
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(execute, 'ask'),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.DEFAULT);
          mockClient.requestPermission = vi.fn(
            () => new Promise<never>(() => {}),
          );
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['also check tests'] });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());

          const done = startPrompt();
          await vi.waitFor(() =>
            expect(mockClient.requestPermission).toHaveBeenCalledOnce(),
          );
          session.sendMidTurnInputNow();

          await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
          expect(execute).not.toHaveBeenCalled();
          expect(drainCalls()).toHaveLength(0);
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledExactlyOnceWith(
            expect.arrayContaining([
              expect.objectContaining({
                functionResponse: expect.objectContaining({
                  id: 'c',
                  name: 'read_file',
                }),
              }),
            ]),
            expect.objectContaining({ status: 'cancelled' }),
          );
        });

        it('lets a tool-boundary drain still out take the input into the turn', async () => {
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi
                .fn()
                .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          let answerDrain!: (value: unknown) => void;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerDrain = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());

          const done = startPrompt();
          await vi.waitFor(() => expect(drainCalls()).toHaveLength(1));
          session.sendMidTurnInputNow();
          answerDrain({ messages: ['also check tests'] });

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          const nextMessage = vi.mocked(mockChat.sendMessageStream).mock
            .calls[1]?.[1].message as Part[];
          expect(nextMessage).toContainEqual(
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'c',
                name: 'read_file',
              }),
            }),
          );
          expect(nextMessage).toContainEqual({
            text: '\n[User message received during tool execution]: also check tests',
          });
        });

        describe('with a foreground shell running', () => {
          const shellId = 'bg_0123abcd';
          const shellCall = (
            ...extra: Array<{ id: string; name: string }>
          ) => ({
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'sh',
                  name: 'run_shell_command',
                  args: { command: 'npm test' },
                },
                ...extra.map((call) => ({ ...call, args: {} })),
              ],
            },
          });
          type BackgroundReason = {
            kind: string;
            forUserMessage: boolean;
            onRegistered: (shellId: string) => void;
          };

          /** A shell that runs until it is moved to the background or
           * cancelled; a move settles once `moved` resolves. */
          function useShell(
            moved: Promise<boolean | void> = Promise.resolve(),
          ) {
            const state: { reason?: BackgroundReason; signal?: AbortSignal } =
              {};
            let markRunning!: () => void;
            const running = new Promise<void>((resolve) => {
              markRunning = resolve;
            });
            const execute = vi.fn(
              (
                signal: AbortSignal,
                _onOutput: unknown,
                _config: unknown,
                _setPid: unknown,
                setPromote: (promote: AbortController | undefined) => void,
              ) =>
                new Promise((resolve) => {
                  state.signal = signal;
                  const promote = new AbortController();
                  promote.signal.addEventListener(
                    'abort',
                    () => {
                      state.reason = promote.signal.reason as BackgroundReason;
                      setPromote(undefined);
                      void moved.then((accepted) => {
                        if (accepted === false) {
                          resolve({
                            llmContent: 'process exited',
                            returnDisplay: '',
                          });
                          return;
                        }
                        state.reason!.onRegistered(shellId);
                        resolve({
                          llmContent: `moved as ${shellId}`,
                          returnDisplay: 'Promoted to background',
                          keptWhenCancelled: true,
                        });
                      });
                    },
                    { once: true },
                  );
                  // A moved shell no longer listens to the turn.
                  signal.addEventListener(
                    'abort',
                    () => {
                      if (!promote.signal.aborted) {
                        resolve({ llmContent: 'stopped', returnDisplay: '' });
                      }
                    },
                    { once: true },
                  );
                  setPromote(promote);
                  markRunning();
                }),
            );
            const readExecute = vi
              .fn()
              .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
            const read = readFileTool(readExecute);
            const shell = {
              name: 'run_shell_command',
              kind: core.Kind.Execute,
              // The scheduler hands the move control only to a shell
              // invocation.
              build: vi.fn().mockReturnValue(
                Object.assign(Object.create(ShellToolInvocation.prototype), {
                  params: { command: 'npm test' },
                  getDefaultPermission: vi.fn().mockResolvedValue('allow'),
                  getDescription: vi.fn().mockReturnValue('npm test'),
                  toolLocations: vi.fn().mockReturnValue([]),
                  execute,
                }),
              ),
            };
            mockToolRegistry.getTool.mockImplementation((name: string) =>
              name === 'run_shell_command' ? shell : read,
            );
            mockConfig.getApprovalMode = vi
              .fn()
              .mockReturnValue(ApprovalMode.YOLO);
            const requestCancel = vi.fn();
            Object.assign(mockBackgroundShellRegistry, { requestCancel });
            return { state, running, execute, readExecute, requestCancel };
          }
          function usePostToolHook(
            output: Promise<{ decision: 'allow' | 'block'; continue?: false }>,
          ) {
            let start!: () => void;
            const started = new Promise<void>((resolve) => {
              start = resolve;
            });
            mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
            mockConfig.getMessageBus = vi.fn().mockReturnValue({
              request: async ({ eventName }: { eventName: string }) => {
                if (eventName === 'PostToolUse') {
                  start();
                  return { success: true, output: await output };
                }
                return { success: true, output: { decision: 'allow' } };
              },
            });
            return started;
          }
          const sentMessage = (send: number) =>
            vi.mocked(mockChat.sendMessageStream).mock.calls[send]?.[1]
              .message as Part[];

          it('moves the shell to the background and answers the input in the same turn', async () => {
            const { state, running } = useShell();
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValueOnce({ messages: ['also check tests'] })
              .mockResolvedValue({ messages: [] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await running;
            session.sendMidTurnInputNow();
            // A second click while the shell moves changes nothing.
            session.sendMidTurnInputNow();

            await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
            expect(state.reason).toEqual({
              kind: 'background',
              forUserMessage: true,
              onRegistered: expect.any(Function),
            });
            expect(state.signal?.aborted).toBe(false);
            const next = sentMessage(1);
            expect(next).toContainEqual(
              expect.objectContaining({
                functionResponse: expect.objectContaining({
                  id: 'sh',
                  response: { output: `moved as ${shellId}` },
                }),
              }),
            );
            expect(next).toContainEqual({
              text: '\n[User message received during tool execution]: also check tests',
            });
          });

          it('interrupts once a moved shell settles when drains are off', async () => {
            (
              session as unknown as { midTurnDrainUnavailable: boolean }
            ).midTurnDrainUnavailable = true;
            const { state, running, requestCancel } = useShell();
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await running;
            session.sendMidTurnInputNow();

            await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
            expect(state.reason?.kind).toBe('background');
            expect(requestCancel).not.toHaveBeenCalled();
          });

          it('leaves the shell of a channel turn in the foreground', async () => {
            const { state, running } = useShell();
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValue({ messages: ['not now'] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());

            const done = session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'channel task' }],
              _meta: { [CHANNEL_PROMPT_META_KEY]: true },
            });
            await running;
            session.sendMidTurnInputNow();
            await nextTick();
            const reason = state.reason;
            await session.cancelPendingPrompt();

            await expect(done).resolves.toMatchObject({
              stopReason: 'cancelled',
            });
            expect(reason).toBeUndefined();
          });

          it('ends the turn once a moved shell settles when other tools remain', async () => {
            let settleMove!: () => void;
            const { state, running, readExecute } = useShell(
              new Promise<void>((resolve) => {
                settleMove = resolve;
              }),
            );
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValue({ messages: ['also check tests'] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(
                createStreamWithChunks([
                  shellCall({ id: 'r', name: 'read_file' }),
                ]),
              )
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await running;
            session.sendMidTurnInputNow();
            await nextTick();
            // The turn waits for the moved shell's result before it ends.
            expect(state.signal?.aborted).toBe(false);
            settleMove();

            await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
            expect(readExecute).not.toHaveBeenCalled();
            expect(drainCalls()).toHaveLength(0);
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
            expect(
              mockChatRecordingService.recordToolResult,
            ).toHaveBeenCalledWith(
              [
                expect.objectContaining({
                  functionResponse: expect.objectContaining({
                    id: 'sh',
                    response: { output: `moved as ${shellId}` },
                  }),
                }),
              ],
              expect.objectContaining({ status: 'success' }),
            );
            // The sibling that never ran is recorded as cancelled.
            expect(
              mockChatRecordingService.recordToolResult,
            ).toHaveBeenCalledWith(
              [
                expect.objectContaining({
                  functionResponse: expect.objectContaining({
                    id: 'r',
                    name: 'read_file',
                  }),
                }),
              ],
              expect.objectContaining({ status: 'cancelled' }),
            );
          });

          it('keeps the turn open when the only shell sibling is a replay', async () => {
            const { running, readExecute } = useShell();
            vi.mocked(mockChat.getHistoryToolCallFingerprints).mockReturnValue(
              new Map([
                ['replay', core.getToolCallFingerprint('read_file', {})],
              ]),
            );
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValueOnce({ messages: ['also check tests'] })
              .mockResolvedValue({ messages: [] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(
                createStreamWithChunks([
                  shellCall({ id: 'replay', name: 'read_file' }),
                ]),
              )
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await running;
            session.sendMidTurnInputNow();

            await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
            expect(readExecute).not.toHaveBeenCalled();
            expect(sentMessage(1)).toContainEqual({
              text: '\n[User message received during tool execution]: also check tests',
            });
          });

          it('stops the shells it moved when the turn is stopped', async () => {
            let settleMove!: () => void;
            const { running, requestCancel } = useShell(
              new Promise<void>((resolve) => {
                settleMove = resolve;
              }),
            );
            mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await running;
            session.sendMidTurnInputNow();
            const stopping = session.cancelPendingPrompt(undefined, true);
            await nextTick();
            // The shell has moved but is not registered yet.
            expect(requestCancel).not.toHaveBeenCalled();
            settleMove();

            await stopping;
            await expect(done).resolves.toMatchObject({
              stopReason: 'cancelled',
            });
            await vi.waitFor(() =>
              expect(requestCancel).toHaveBeenCalledExactlyOnceWith(shellId),
            );
          });

          it('stops the shells it moved when the host stops the turn later', async () => {
            const { running, requestCancel } = useShell();
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValueOnce({ messages: ['also check tests'] })
              .mockResolvedValue({ messages: [] });
            let markStreaming!: () => void;
            const streaming = new Promise<void>((resolve) => {
              markStreaming = resolve;
            });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockImplementationOnce(
                async (
                  _model: string,
                  request: { config: { abortSignal: AbortSignal } },
                ) =>
                  createOpenStream(
                    [textChunk],
                    request.config.abortSignal,
                    new Promise<void>(() => {}),
                    markStreaming,
                  ),
              )
              .mockResolvedValue(createEmptyStream());
            const cancellation = new AbortController();
            const done = session.prompt(
              {
                sessionId: 'test-session-id',
                prompt: [{ type: 'text', text: 'do it' }],
              },
              {
                version: 1,
                sessionId: 'test-session-id',
                promptId: 'rpc-steer',
              },
              cancellation.signal,
            );
            await running;
            session.sendMidTurnInputNow();
            // The same turn answers the input, then the host stops it.
            await streaming;
            // A cancel aimed at another prompt leaves the moved shell alone.
            session.cancelPromptAdmission(
              new AbortController(),
              'qwen:user-cancel',
            );
            await nextTick();
            expect(requestCancel).not.toHaveBeenCalled();
            session.cancelPromptAdmission(cancellation, 'qwen:user-cancel');

            await expect(done).resolves.toMatchObject({
              stopReason: 'cancelled',
            });
            await vi.waitFor(() =>
              expect(requestCancel).toHaveBeenCalledExactlyOnceWith(shellId),
            );
          });

          it('honors a host Stop after Send now has already interrupted a mixed batch', async () => {
            const { state, running, requestCancel } = useShell();
            mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(
                createStreamWithChunks([
                  shellCall({ id: 'r', name: 'read_file' }),
                ]),
              )
              .mockResolvedValue(createEmptyStream());
            const cancellation = new AbortController();
            const done = session.prompt(
              {
                sessionId: 'test-session-id',
                prompt: [{ type: 'text', text: 'do it' }],
              },
              {
                version: 1,
                sessionId: 'test-session-id',
                promptId: 'rpc-steer',
              },
              cancellation.signal,
            );
            await running;
            state.signal!.addEventListener(
              'abort',
              () => {
                session.cancelPromptAdmission(cancellation, 'qwen:user-cancel');
              },
              { once: true },
            );
            session.sendMidTurnInputNow();

            await expect(done).resolves.toMatchObject({
              stopReason: 'cancelled',
            });
            expect(requestCancel).toHaveBeenCalledExactlyOnceWith(shellId);
          });

          it('leaves a shell moved in an earlier turn alone when a later turn is stopped', async () => {
            const { running, requestCancel } = useShell();
            mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());
            const first = startPrompt();
            await running;
            session.sendMidTurnInputNow();
            await expect(first).resolves.toEqual({ stopReason: 'end_turn' });

            const { streaming } = openResponse([textChunk]);
            const second = startPrompt();
            await streaming;
            await session.cancelPendingPrompt();

            await expect(second).resolves.toMatchObject({
              stopReason: 'cancelled',
            });
            await nextTick();
            expect(requestCancel).not.toHaveBeenCalled();
          });

          it('interrupts PostToolUse when the foreground process has exited', async () => {
            const { execute } = useShell();
            const promote = new AbortController();
            execute.mockImplementation(
              async (_signal, _output, _config, _pid, setPromote) => {
                setPromote(promote);
                setPromote(undefined);
                return { llmContent: 'process exited', returnDisplay: '' };
              },
            );
            let finishHook!: (output: { decision: 'allow' }) => void;
            const hookStarted = usePostToolHook(
              new Promise((resolve) => {
                finishHook = resolve;
              }),
            );
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await hookStarted;
            session.sendMidTurnInputNow();
            finishHook({ decision: 'allow' });

            await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
            expect(promote.signal.aborted).toBe(false);
          });

          it('keeps the output of a shell whose move was refused and answers in the same turn', async () => {
            const { running, requestCancel } = useShell(Promise.resolve(false));
            let finishHook!: (output: { decision: 'allow' }) => void;
            usePostToolHook(
              new Promise((resolve) => {
                finishHook = resolve;
              }),
            );
            mockClient.extMethod = vi
              .fn()
              .mockResolvedValueOnce({ messages: ['also check tests'] })
              .mockResolvedValue({ messages: [] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await running;
            session.sendMidTurnInputNow();
            await nextTick();
            finishHook({ decision: 'allow' });

            await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
            const next = sentMessage(1);
            expect(next).toContainEqual(
              expect.objectContaining({
                functionResponse: expect.objectContaining({
                  id: 'sh',
                  response: { output: 'process exited' },
                }),
              }),
            );
            expect(next).toContainEqual({
              text: '\n[User message received during tool execution]: also check tests',
            });
            expect(requestCancel).not.toHaveBeenCalled();
          });

          it('keeps a moved shell running when the agent cancels the turn itself', async () => {
            const { running, requestCancel } = useShell();
            let finishHook!: (output: { decision: 'allow' }) => void;
            const hookStarted = usePostToolHook(
              new Promise((resolve) => {
                finishHook = resolve;
              }),
            );
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await running;
            session.sendMidTurnInputNow();
            await hookStarted;
            const cancelling = session.cancelPendingPrompt();
            finishHook({ decision: 'allow' });

            await cancelling;
            await expect(done).resolves.toMatchObject({
              stopReason: 'cancelled',
            });
            expect(requestCancel).not.toHaveBeenCalled();
          });

          /** Starts a prompt under its own admission controller. */
          const admittedPrompt = (promptId: string) => {
            const admission = new AbortController();
            const done = session.prompt(
              {
                sessionId: 'test-session-id',
                prompt: [{ type: 'text', text: 'do it' }],
              },
              { version: 1, sessionId: 'test-session-id', promptId },
              admission.signal,
            );
            return { admission, done };
          };
          /** A shell whose `start` moves it, then supersedes its turn by a
           * new prompt while the shell's PostToolUse hook runs. */
          function useSupersededMove() {
            const shell = useShell();
            let finishHook!: (output: { decision: 'allow' }) => void;
            const hookStarted = usePostToolHook(
              new Promise((resolve) => {
                finishHook = resolve;
              }),
            );
            mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());
            const start = async () => {
              const first = admittedPrompt('rpc-first');
              await shell.running;
              session.sendMidTurnInputNow();
              await hookStarted;
              const second = admittedPrompt('rpc-second');
              await nextTick();
              return { first, second };
            };
            return { ...shell, start, finishHook };
          }

          it('keeps the result of a moved shell whose turn a new prompt supersedes', async () => {
            const { start, finishHook, requestCancel } = useSupersededMove();
            const { first, second } = await start();
            finishHook({ decision: 'allow' });

            await expect(first.done).resolves.toMatchObject({
              stopReason: 'cancelled',
            });
            await second.done;
            expect(mockChat.addHistory).toHaveBeenCalledWith({
              role: 'user',
              parts: expect.arrayContaining([
                expect.objectContaining({
                  functionResponse: expect.objectContaining({
                    id: 'sh',
                    response: { output: `moved as ${shellId}` },
                  }),
                }),
              ]),
            });
            expect(requestCancel).not.toHaveBeenCalled();
          });

          it.each(['session/cancel', 'prompt-cancel'] as const)(
            'stops the shells of a superseded turn still settling on %s',
            async (stop) => {
              const { start, finishHook, requestCancel } = useSupersededMove();
              const { first, second } = await start();
              if (stop === 'session/cancel') {
                await session.cancelPendingPrompt(undefined, true);
              } else {
                // Stopping only the newer prompt leaves the older turn's shells.
                session.cancelPromptAdmission(
                  second.admission,
                  'qwen:user-cancel',
                );
                await nextTick();
                expect(requestCancel).not.toHaveBeenCalled();
                session.cancelPromptAdmission(
                  first.admission,
                  'qwen:user-cancel',
                );
              }
              const stoppedBeforeHookFinished =
                requestCancel.mock.calls.slice();
              finishHook({ decision: 'allow' });

              await first.done;
              await second.done;
              expect(stoppedBeforeHookFinished).toEqual([[shellId]]);
              expect(requestCancel).toHaveBeenCalledOnce();
            },
          );

          it('cancels an already registered background shell before PostToolUse settles', async () => {
            const { running, requestCancel } = useShell();
            let finishHook!: (output: { decision: 'allow' }) => void;
            const hookStarted = usePostToolHook(
              new Promise((resolve) => {
                finishHook = resolve;
              }),
            );
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await running;
            session.sendMidTurnInputNow();
            await hookStarted;
            const stopping = session.cancelPendingPrompt(undefined, true);
            const cancelledBeforeHookFinished =
              requestCancel.mock.calls.slice();
            finishHook({ decision: 'allow' });

            await stopping;
            await expect(done).resolves.toMatchObject({
              stopReason: 'cancelled',
            });
            expect(cancelledBeforeHookFinished).toEqual([[shellId]]);
          });

          it('cancels a promoted shell whose result PostToolUse rejects', async () => {
            const { running, requestCancel } = useShell();
            // Only a blocking decision rejects the result; `continue: false`
            // alone keeps it and ends the turn.
            usePostToolHook(
              Promise.resolve({ decision: 'block', continue: false }),
            );
            mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createStreamWithChunks([shellCall()]))
              .mockResolvedValue(createEmptyStream());

            const done = startPrompt();
            await running;
            session.sendMidTurnInputNow();
            await done;

            expect(requestCancel).toHaveBeenCalledExactlyOnceWith(shellId);
          });
        });

        async function verifyGoalHandoff(
          origin: 'runtime' | 'user',
          outcome: 'resolved' | 'rejected',
        ) {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-send-now',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue({
            v: 2,
            activity: 'running',
            goal: {
              goalId: 'goal-1',
              revision: 1,
              objective: 'check weather',
              status: 'active',
              evidenceCursor: { recordId: 'cursor-1' },
              turnCount: 0,
              activeTimeMs: 0,
              tokensUsed: 0,
              createdAt: 1234,
              updatedAt: 1234,
            },
          });
          const nextPermit = { ...permit, turnId: 'next-goal-turn' };
          mockGoalRuntime.permitForTurn.mockImplementation(
            (turnKey: string) => {
              if (origin === 'user' && turnKey.startsWith('goal-user:')) {
                return permit;
              }
              return [permit, nextPermit].find(
                ({ turnId }) => turnKey === `goal-runtime:${turnId}`,
              );
            },
          );
          let finishHandoff!: () => void;
          const handoff = new Promise<Record<string, unknown>>(
            (resolve, reject) => {
              finishHandoff = () => {
                if (outcome === 'rejected') {
                  reject(new Error('Goal handoff failed'));
                } else {
                  resolve({});
                }
              };
            },
          );
          mockClient.extMethod = vi.fn((method) =>
            method === MID_TURN_GOAL_HANDOFF_METHOD
              ? handoff
              : Promise.resolve({ messages: [] }),
          );
          const execute = vi.fn();
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(execute, 'ask'),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.DEFAULT);
          mockClient.requestPermission = vi.fn(
            () => new Promise<never>(() => {}),
          );
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());

          mockGoalRuntime.beginTurn.mockReturnValue(permit);
          const userTurn = origin === 'user' ? startPrompt() : undefined;
          if (!userTurn) {
            await boundGoalHost!.startGoalTurn({
              permit,
              continuationContext: 'check weather',
            });
          }
          await vi.waitFor(() =>
            expect(mockClient.requestPermission).toHaveBeenCalledOnce(),
          );
          if (origin === 'runtime') {
            expect(mockClient.requestPermission).toHaveBeenCalledWith(
              expect.objectContaining({ _meta: { goalTurnId: permit.turnId } }),
            );
          }
          session.sendMidTurnInputNow();
          if (userTurn) {
            await expect(userTurn).resolves.toEqual({
              stopReason: 'cancelled',
            });
          }

          // A handoff to the input, as when a new prompt preempts the turn.
          await vi.waitFor(() =>
            expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit, {
              interruptedForUserInput: true,
            }),
          );
          expect(execute).not.toHaveBeenCalled();
          expect(mockGoalRuntime.dispatch).not.toHaveBeenCalledWith(
            expect.objectContaining({ action: 'pause' }),
          );
          expect(drainCalls()).toHaveLength(0);
          // The host promotes the input once it learns the Goal turn ended.
          if (origin === 'runtime') {
            await vi.waitFor(() =>
              expect(mockClient.extNotification).toHaveBeenCalledWith(
                '_qwencode/end_turn',
                expect.objectContaining({
                  source: 'goal',
                  reason: 'cancelled',
                  turnId: permit.turnId,
                }),
              ),
            );
          }
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            MID_TURN_GOAL_HANDOFF_METHOD,
            { sessionId: 'test-session-id' },
          );
          await boundGoalHost!.startGoalTurn({
            permit: nextPermit,
            continuationContext: 'check weather',
          });
          await nextTick();
          expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
          finishHandoff();
          await vi.waitFor(() =>
            expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(nextPermit),
          );
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        }

        it.each([
          ['runtime', 'resolved'],
          ['user', 'resolved'],
          ['runtime', 'rejected'],
        ] as const)(
          'hands off a %s Goal turn waiting for approval on Send now (%s)',
          verifyGoalHandoff,
        );

        it('answers input whose drain returns after the response ended', async () => {
          let answerDrain: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerDrain = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          const { streaming, release, state } = openResponse([textChunk]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(answerDrain).toBeDefined());
          release();
          await nextTick();
          answerDrain!({ messages: ['late steer'] });

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(state.signal?.aborted).toBe(false);
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[1]?.[1].message,
          ).toEqual([
            {
              text: '\n[User message received while you were responding]: late steer',
            },
          ]);
        });

        it('cuts a Stop-hook continuation short as well', async () => {
          let stopCalls = 0;
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getMessageBus = vi.fn().mockReturnValue({
            request: vi.fn().mockImplementation(async (request) => {
              if (request.eventName !== 'Stop') {
                return { success: true, output: {} };
              }
              stopCalls++;
              return stopCalls === 1
                ? {
                    success: true,
                    output: { decision: 'block', reason: 'Keep working' },
                  }
                : { success: true, output: {} };
            }),
          });
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((name: string) => name === 'Stop');
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValueOnce({ messages: ['stop here'] })
            .mockResolvedValue({ messages: [] });
          const { streaming, state } = openResponse([textChunk], 1);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(state.signal?.aborted).toBe(true);
          const sends = vi.mocked(mockChat.sendMessageStream).mock.calls;
          expect(sends[1]?.[1].message).toEqual([{ text: 'Keep working' }]);
          expect(sends[2]?.[1].message).toEqual([
            { text: `${interruptPrefix}stop here` },
          ]);
        });

        it('restarts the Stop-hook block count for input that cut a forced continuation', async () => {
          mockConfig.getStopHookBlockingCap = vi.fn().mockReturnValue(3);
          let stopCalls = 0;
          const stopActiveFlags: unknown[] = [];
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getMessageBus = vi.fn().mockReturnValue({
            request: vi.fn().mockImplementation(async (request) => {
              if (request.eventName !== 'Stop') {
                return { success: true, output: {} };
              }
              stopCalls++;
              stopActiveFlags.push(request.input?.stop_hook_active);
              return stopCalls <= 3
                ? {
                    success: true,
                    output: { decision: 'block', reason: `block ${stopCalls}` },
                  }
                : { success: true, output: {} };
            }),
          });
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((name: string) => name === 'Stop');
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValueOnce({ messages: ['do this instead'] })
            .mockResolvedValue({ messages: [] });
          const { streaming, state } = openResponse([textChunk], 1);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(state.signal?.aborted).toBe(true);
          // The user's input replaced the hook-forced turn: the next Stop
          // check is not hook-forced, and its block starts a new run.
          expect(stopActiveFlags).toEqual([false, false, true, true]);
          const stopHookLoops = vi
            .mocked(mockClient.sessionUpdate)
            .mock.calls.map(([params]) => params.update._meta?.['stopHookLoop'])
            .filter((meta) => meta !== undefined);
          expect(stopHookLoops).toEqual([
            expect.objectContaining({
              iterationCount: 2,
              reasons: ['block 2', 'block 3'],
            }),
          ]);
          expect(stopHookNotices()).not.toContain(
            'Stop hook blocked continuation 3 consecutive times; overriding and ending the turn.',
          );
        });

        it('restarts the Stop-hook state for input that cut a background-result continuation', async () => {
          // On the shared loop a background result starts a notification
          // turn instead of continuing the prompt.
          pinLegacyLoop();
          let stopCalls = 0;
          const stopActiveFlags: unknown[] = [];
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getMessageBus = vi.fn().mockReturnValue({
            request: vi.fn().mockImplementation(async (request) => {
              if (request.eventName !== 'Stop') {
                return { success: true, output: {} };
              }
              stopCalls++;
              stopActiveFlags.push(request.input?.stop_hook_active);
              return stopCalls === 1
                ? {
                    success: true,
                    output: { decision: 'block', reason: 'Keep working' },
                  }
                : { success: true, output: {} };
            }),
          });
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((name: string) => name === 'Stop');
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValueOnce({ messages: ['look at the result'] })
            .mockResolvedValue({ messages: [] });
          const { streaming, state } = openResponse([textChunk], 2);
          const send = mockChat.sendMessageStream as (
            ...args: unknown[]
          ) => unknown;
          const notify = mockBackgroundTaskRegistry.setNotificationCallback.mock
            .calls[0]?.[0] as (
            display: string,
            model: string,
            meta: { agentId: string; status: string; sourceTurnId?: string },
          ) => void;
          let sends = 0;
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementation(async (...args: unknown[]) => {
              // A background result arrives during the hook-forced
              // continuation, so the next send answers it.
              if (++sends === 2) {
                notify('worker done', 'BACKGROUND RESULT', {
                  agentId: 'worker',
                  status: 'completed',
                  sourceTurnId: 'rpc-steer',
                });
              }
              return send(...args);
            });

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(state.signal?.aborted).toBe(true);
          expect(
            JSON.stringify(
              vi.mocked(mockChat.sendMessageStream).mock.calls[2]?.[1],
            ),
          ).toContain('BACKGROUND RESULT');
          // The user's input replaced the turn that the hook had forced.
          expect(stopActiveFlags).toEqual([false, false]);
        });
        it('ends the turn for input sent while a tool call is still streaming', async () => {
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['also check tests'] });
          const { streaming, state } = openResponse([
            {
              type: core.StreamEventType.CHUNK,
              value: createPreparationResponse('c', 'write_file'),
            },
          ]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();

          await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
          expect(state.signal?.aborted).toBe(true);
          expect(drainCalls()).toHaveLength(0);
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });

        it('ends the turn for input sent while a Stop-hook continuation streams a tool call', async () => {
          let stopCalls = 0;
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getMessageBus = vi.fn().mockReturnValue({
            request: vi.fn().mockImplementation(async (request) => {
              if (request.eventName !== 'Stop') {
                return { success: true, output: {} };
              }
              stopCalls++;
              return stopCalls === 1
                ? {
                    success: true,
                    output: { decision: 'block', reason: 'Keep working' },
                  }
                : { success: true, output: {} };
            }),
          });
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((name: string) => name === 'Stop');
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['also check tests'] });
          const { streaming, state } = openResponse(
            [
              {
                type: core.StreamEventType.CHUNK,
                value: createPreparationResponse('c', 'write_file'),
              },
            ],
            1,
          );

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();

          await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
          expect(state.signal?.aborted).toBe(true);
          expect(drainCalls()).toHaveLength(0);
        });

        it('does not drain when the host cannot answer drains', async () => {
          (
            session as unknown as { midTurnDrainUnavailable: boolean }
          ).midTurnDrainUnavailable = true;
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['not served'] });
          const { streaming, release, state } = openResponse([textChunk]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await nextTick();
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(drainCalls()).toHaveLength(0);
          expect(state.signal?.aborted).toBe(false);
        });

        it('leaves input with the host when the turn it ends had a tool to end it', async () => {
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi.fn().mockResolvedValue({
                llmContent: 'ok',
                returnDisplay: 'ok',
                terminateTurn: true,
              }),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['urgent: stop'] });
          const { streaming } = openResponse([readFileCall]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();

          // Nothing was taken from the host, so it promotes the message when
          // the turn ends instead of the turn swallowing it.
          await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
          expect(drainCalls()).toHaveLength(0);
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).not.toHaveBeenCalled();
        });

        it('leaves a turn that is finishing after its tools alone', async () => {
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi.fn().mockResolvedValue({
                llmContent: 'ok',
                returnDisplay: 'ok',
                terminateTurn: true,
              }),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['urgent: stop'] });
          // The tool batch has settled and the tool ended the turn: its
          // responses are being kept when the person sends now.
          vi.mocked(mockChat.addHistory).mockImplementation((content) => {
            if (content.parts?.some((part) => part.functionResponse))
              session.sendMidTurnInputNow();
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());

          const done = startPrompt();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(mockChat.addHistory).toHaveBeenCalledWith(
            expect.objectContaining({
              parts: expect.arrayContaining([
                expect.objectContaining({
                  functionResponse: expect.anything(),
                }),
              ]),
            }),
          );
        });

        it('leaves input recovered from a timed-out drain to the tool boundary', async () => {
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi
                .fn()
                .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          let answerLate: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerLate = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());
          useFakeDrainTimers();
          try {
            // The tool-boundary drain times out; its answer lands afterwards.
            const first = startPrompt();
            await vi.waitFor(() => expect(answerLate).toBeDefined());
            await pastDrainTimeout();
            await first;
            answerLate!({ messages: ['recovered late'] });
            await nextTick();
          } finally {
            vi.useRealTimers();
          }
          const drainsBefore = drainCalls().length;
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createStreamWithChunks([textChunk as never]));

          await expect(startPrompt()).resolves.toEqual({
            stopReason: 'end_turn',
          });
          expect(drainCalls()).toHaveLength(drainsBefore);
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });

        it('keeps a turn calling tools while input a timed-out drain handed over waits', async () => {
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi
                .fn()
                .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          let answerLate: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerLate = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());
          useFakeDrainTimers();
          try {
            const first = startPrompt();
            await vi.waitFor(() => expect(answerLate).toBeDefined());
            await pastDrainTimeout();
            await first;
            answerLate!({ messages: ['recovered late'] });
            await nextTick();
          } finally {
            vi.useRealTimers();
          }
          const { streaming, release, state } = openResponse([readFileCall]);

          const done = startPrompt();
          await streaming;
          // Ending the turn would leave the late input for a later turn, after
          // the newer input the host promotes.
          session.sendMidTurnInputNow();
          await nextTick();
          expect(state.signal?.aborted).toBe(false);
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          const nextMessage = vi.mocked(mockChat.sendMessageStream).mock
            .calls[1]?.[1].message as Part[];
          expect(nextMessage).toContainEqual({
            text: '\n[User message received during tool execution]: recovered late',
          });
        });

        it('never interrupts a channel turn', async () => {
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['not now'] });
          const { streaming, release, state } = openResponse([textChunk]);

          const done = session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'channel task' }],
            _meta: { [CHANNEL_PROMPT_META_KEY]: true },
          });
          await streaming;
          session.sendMidTurnInputNow();
          await nextTick();
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(drainCalls()).toHaveLength(0);
          expect(state.signal?.aborted).toBe(false);
        });

        it('never interrupts a Stop-hook continuation of a channel turn', async () => {
          let stopCalls = 0;
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getMessageBus = vi.fn().mockReturnValue({
            request: vi.fn().mockImplementation(async (request) => {
              if (request.eventName !== 'Stop') {
                return { success: true, output: {} };
              }
              stopCalls++;
              return stopCalls === 1
                ? {
                    success: true,
                    output: { decision: 'block', reason: 'Keep working' },
                  }
                : { success: true, output: {} };
            }),
          });
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((name: string) => name === 'Stop');
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValue({ messages: ['not now'] });
          const { streaming, release, state } = openResponse([textChunk], 1);

          const done = session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'channel task' }],
            _meta: { [CHANNEL_PROMPT_META_KEY]: true },
          });
          await streaming;
          session.sendMidTurnInputNow();
          await nextTick();
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(drainCalls()).toHaveLength(0);
          expect(state.signal?.aborted).toBe(false);
        });

        it('never interrupts a background-notification turn', async () => {
          mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
          const { streaming, release, state } = openResponse([textChunk]);

          await expect(
            session.enqueueBackgroundNotification({
              displayText: 'Agent completed.',
              modelText: '<task-notification />',
              taskId: 'agent-send-now',
              status: 'completed',
              kind: 'agent',
            }),
          ).resolves.toEqual({ accepted: true });
          await streaming;
          const internals = session as unknown as {
            pullForOpenResponse?: () => void;
            midTurnSendNowFor?: AbortSignal;
          };
          // Nothing opens this response to interruption, and a send-now
          // request arms nothing while it streams.
          expect(internals.pullForOpenResponse).toBeUndefined();
          session.sendMidTurnInputNow();
          expect(internals.midTurnSendNowFor).toBeUndefined();
          await nextTick();
          release();

          await vi.waitFor(() => expect(session.isIdle()).toBe(true));
          expect(
            drainCalls().filter((call) => call[1]?.['userInputOnly']),
          ).toEqual([]);
          expect(state.signal?.aborted).toBe(false);
        });

        it('never interrupts a cron turn', async () => {
          let cronCallback: ((job: { prompt: string }) => void) | undefined;
          mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
          mockConfig.getCronScheduler = vi.fn().mockReturnValue({
            size: 1,
            hasPendingWork: true,
            start: vi.fn((callback: (job: { prompt: string }) => void) => {
              cronCallback = callback;
            }),
            stop: vi.fn(),
            getExitSummary: vi.fn().mockReturnValue(undefined),
          });
          mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
          const { streaming, release, state } = openResponse([textChunk], 1);
          const internals = session as unknown as {
            cronCompletion: Promise<void> | null;
            pullForOpenResponse?: () => void;
            midTurnSendNowFor?: AbortSignal;
          };

          // The first prompt starts the scheduler and settles, so the cron
          // turn can run.
          await expect(startPrompt()).resolves.toEqual({
            stopReason: 'end_turn',
          });
          cronCallback!({ prompt: 'scheduled prompt' });
          await streaming;
          expect(internals.pullForOpenResponse).toBeUndefined();
          session.sendMidTurnInputNow();
          expect(internals.midTurnSendNowFor).toBeUndefined();
          await nextTick();
          release();

          await vi.waitFor(() => expect(internals.cronCompletion).toBeNull());
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          expect(
            drainCalls().filter((call) => call[1]?.['userInputOnly']),
          ).toEqual([]);
          expect(state.signal?.aborted).toBe(false);
        });

        it('still cuts the response when a timed-out send-now drain answers late', async () => {
          let answerLate: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerLate = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          const { streaming, release, state } = openResponse([textChunk]);

          useFakeDrainTimers();
          try {
            const done = startPrompt();
            await streaming;
            session.sendMidTurnInputNow();
            await vi.waitFor(() => expect(answerLate).toBeDefined());
            // Past the drain timeout, with the answer still streaming.
            await pastDrainTimeout();
            expect(
              (session as unknown as { midTurnDrainTimeoutStrikes: number })
                .midTurnDrainTimeoutStrikes,
            ).toBe(1);
            answerLate!({ messages: ['late steer'] });
            try {
              await vi.waitFor(() => expect(state.signal?.aborted).toBe(true));
            } finally {
              release();
            }

            await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          } finally {
            vi.useRealTimers();
          }
          expect(state.signal?.aborted).toBe(true);
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[1]?.[1].message,
          ).toEqual([{ text: `${interruptPrefix}late steer` }]);
        });

        it('leaves a late answer that lands after its turn to the tool boundary', async () => {
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi
                .fn()
                .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          let answerLate: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerLate = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          const { streaming, release } = openResponse([textChunk]);

          useFakeDrainTimers();
          try {
            const first = startPrompt();
            await streaming;
            session.sendMidTurnInputNow();
            await vi.waitFor(() => expect(answerLate).toBeDefined());
            release();
            // The turn ends once the drain times out; the answer lands later.
            await pastDrainTimeout();
            await expect(first).resolves.toEqual({ stopReason: 'end_turn' });
            answerLate!({ messages: ['late steer'] });
            await nextTick();
          } finally {
            vi.useRealTimers();
          }
          vi.mocked(mockChat.addHistory).mockClear();

          // A turn without a tool boundary leaves it alone...
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());
          await expect(startPrompt()).resolves.toEqual({
            stopReason: 'end_turn',
          });
          expect(
            JSON.stringify(vi.mocked(mockChat.addHistory).mock.calls),
          ).not.toContain('late steer');
          // ...and the next tool boundary delivers it.
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());
          await expect(startPrompt()).resolves.toEqual({
            stopReason: 'end_turn',
          });
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[1]?.[1]
              .message as Part[],
          ).toContainEqual({
            text: '\n[User message received during tool execution]: late steer',
          });
        });

        it('leaves a late answer that lands after its response to the tool boundary', async () => {
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi
                .fn()
                .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          let reachStop!: () => void;
          const stopReached = new Promise<void>((resolve) => {
            reachStop = resolve;
          });
          let finishStop!: () => void;
          const stopFinished = new Promise<void>((resolve) => {
            finishStop = resolve;
          });
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getMessageBus = vi.fn().mockReturnValue({
            request: vi.fn().mockImplementation(async (request) => {
              if (request.eventName === 'Stop') {
                reachStop();
                await stopFinished;
              }
              return { success: true, output: {} };
            }),
          });
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((name: string) => name === 'Stop');
          let answerLate: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerLate = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          const { streaming, release } = openResponse([textChunk]);

          useFakeDrainTimers();
          try {
            const first = startPrompt();
            await streaming;
            session.sendMidTurnInputNow();
            await vi.waitFor(() => expect(answerLate).toBeDefined());
            release();
            // The response has ended and the drain timed out; the answer
            // lands while the turn is still in its Stop hook.
            await pastDrainTimeout();
            await stopReached;
            answerLate!({ messages: ['late steer'] });
            await nextTick();
            finishStop();
            await expect(first).resolves.toEqual({ stopReason: 'end_turn' });
          } finally {
            vi.useRealTimers();
          }
          expect(
            JSON.stringify(vi.mocked(mockChat.addHistory).mock.calls),
          ).not.toContain('late steer');

          mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(false);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());
          await expect(startPrompt()).resolves.toEqual({
            stopReason: 'end_turn',
          });
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[1]?.[1]
              .message as Part[],
          ).toContainEqual({
            text: '\n[User message received during tool execution]: late steer',
          });
        });

        it('does not cut a response whose tool call starts while the drain is out', async () => {
          let answerDrain: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerDrain = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          let markStreaming!: () => void;
          const streaming = new Promise<void>((resolve) => {
            markStreaming = resolve;
          });
          let announce!: () => void;
          const announced = new Promise<void>((resolve) => {
            announce = resolve;
          });
          let markPrepared!: () => void;
          const prepared = new Promise<void>((resolve) => {
            markPrepared = resolve;
          });
          let release!: () => void;
          const released = new Promise<void>((resolve) => {
            release = resolve;
          });
          let signal: AbortSignal | undefined;
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(
              async (
                _model: string,
                request: { config: { abortSignal: AbortSignal } },
              ) => {
                signal = request.config.abortSignal;
                return (async function* () {
                  yield textChunk;
                  markStreaming();
                  await announced;
                  yield {
                    type: core.StreamEventType.CHUNK,
                    value: createPreparationResponse('c', 'write_file'),
                  };
                  markPrepared();
                  await Promise.race([
                    released,
                    new Promise<void>((resolve) =>
                      request.config.abortSignal.addEventListener(
                        'abort',
                        () => resolve(),
                        { once: true },
                      ),
                    ),
                  ]);
                  request.config.abortSignal.throwIfAborted();
                })();
              },
            )
            .mockResolvedValue(createEmptyStream());

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(answerDrain).toBeDefined());
          announce();
          await prepared;
          // The drain still out brings the input into this turn, so a second
          // request does not end it.
          session.sendMidTurnInputNow();
          answerDrain!({ messages: ['also check tests'] });
          await nextTick();
          expect(signal?.aborted).toBe(false);
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[1]?.[1].message,
          ).toEqual([{ text: `${responsePrefix}also check tests` }]);
        });

        it('surfaces an error from a response its drain did not cut', async () => {
          let answerDrain: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerDrain = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          let markStreaming!: () => void;
          const streaming = new Promise<void>((resolve) => {
            markStreaming = resolve;
          });
          let announce!: () => void;
          const announced = new Promise<void>((resolve) => {
            announce = resolve;
          });
          let markPrepared!: () => void;
          const prepared = new Promise<void>((resolve) => {
            markPrepared = resolve;
          });
          let fail!: () => void;
          const failing = new Promise<void>((resolve) => {
            fail = resolve;
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(async () =>
              (async function* () {
                yield textChunk;
                markStreaming();
                await announced;
                yield {
                  type: core.StreamEventType.CHUNK,
                  value: createPreparationResponse('c', 'write_file'),
                };
                markPrepared();
                await failing;
                throw new Error('upstream 500');
              })(),
            )
            .mockResolvedValue(createEmptyStream());

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(answerDrain).toBeDefined());
          announce();
          await prepared;
          // The drain takes input, but the tool call keeps the response
          // from being cut, so its error is the turn's.
          answerDrain!({ messages: ['also check tests'] });
          await nextTick();
          fail();

          await expect(done).rejects.toThrow('upstream 500');
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });

        it('drains once at a time however often send-now arrives', async () => {
          let answerFirst: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerFirst = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          const { streaming, release } = openResponse([textChunk]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          session.sendMidTurnInputNow();
          await nextTick();
          expect(drainCalls()).toHaveLength(1);
          // The second request arrived while the first drain was out, so it
          // gets a drain of its own once that one lands.
          answerFirst!({ messages: [] });
          await vi.waitFor(() => expect(drainCalls()).toHaveLength(2));
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
        });

        it('lets the tool-boundary drain wait for an early drain still out', async () => {
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi
                .fn()
                .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          let answerEarly: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerEarly = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          let markStreaming!: () => void;
          const streaming = new Promise<void>((resolve) => {
            markStreaming = resolve;
          });
          let callTool!: () => void;
          const toolCalled = new Promise<void>((resolve) => {
            callTool = resolve;
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(async () =>
              (async function* () {
                yield textChunk;
                markStreaming();
                await toolCalled;
                yield readFileCall;
              })(),
            )
            .mockResolvedValue(createEmptyStream());

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(answerEarly).toBeDefined());
          // The tool call arrives while the early drain is still out.
          callTool();
          await new Promise((resolve) => setTimeout(resolve, 20));
          answerEarly!({ messages: ['also check tests'] });

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          const toolResultMessage = vi.mocked(mockChat.sendMessageStream).mock
            .calls[1]?.[1].message as Part[];
          expect(
            toolResultMessage.some(
              (part) => part.functionResponse !== undefined,
            ),
          ).toBe(true);
          expect(toolResultMessage).toContainEqual({
            text: '\n[User message received during tool execution]: also check tests',
          });
        });

        it('keeps taken input when the turn is stopped while the tool boundary resolves it', async () => {
          const execute = vi
            .fn()
            .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
          mockToolRegistry.getTool.mockReturnValue(readFileTool(execute));
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          let answerEarly: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerEarly = resolve;
                }),
            )
            .mockResolvedValueOnce({
              items: [
                {
                  ...imageItem,
                  messageId: 'm-boundary',
                  displayText: 'and this',
                  content: [
                    { type: 'text', text: 'and this' },
                    imageItem.content[1],
                  ],
                },
              ],
            })
            .mockResolvedValue({ messages: [] });
          let markStreaming!: () => void;
          const streaming = new Promise<void>((resolve) => {
            markStreaming = resolve;
          });
          let callTool!: () => void;
          const toolCalled = new Promise<void>((resolve) => {
            callTool = resolve;
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(async () =>
              (async function* () {
                yield textChunk;
                markStreaming();
                await toolCalled;
                yield readFileCall;
              })(),
            )
            .mockResolvedValue(createEmptyStream());
          // The turn is stopped once the boundary has built the first
          // message, while it resolves the next one.
          mockChatRecordingService.recordMidTurnUserMessage.mockImplementationOnce(
            () => {
              void session.cancelPendingPrompt();
            },
          );

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(answerEarly).toBeDefined());
          // The tool call arrives while the early drain is out, so nothing
          // is cut and the tool boundary takes the input.
          callTool();
          await vi.waitFor(() => expect(execute).toHaveBeenCalled());
          answerEarly!({
            items: [
              {
                messageId: 'm-first',
                displayText: 'first',
                content: [{ type: 'text', text: 'first' }],
              },
              imageItem,
            ],
          });

          await expect(done).resolves.toMatchObject({
            stopReason: 'cancelled',
          });
          const recorded = vi.mocked(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).mock.calls;
          expect(recorded.filter((call) => call[1] === 'first')).toHaveLength(
            1,
          );
          const kept = [
            { text: `${responsePrefix}look at this` },
            { text: '[Attachment could not be processed]' },
          ];
          expect(mockChat.addHistory).toHaveBeenCalledWith({
            role: 'user',
            parts: kept,
          });
          expect(recorded.filter((call) => call[1] === 'look at this')).toEqual(
            [[kept, 'look at this']],
          );

          // Only what the early drain took is kept; the next turn's tool
          // boundary does not deliver what the boundary drain took.
          const drainsBefore = drainCalls().length;
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());
          await startPrompt();
          expect(drainCalls().length).toBeGreaterThan(drainsBefore);
          const sent = JSON.stringify(
            vi.mocked(mockChat.sendMessageStream).mock.calls,
          );
          expect(sent).not.toContain('look at this');
          expect(sent).not.toContain('and this');
        });

        it('keeps input a cancelled response already took', async () => {
          let answerDrain: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerDrain = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          const { streaming } = openResponse([textChunk]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(answerDrain).toBeDefined());
          void session.cancelPendingPrompt();
          await nextTick();
          answerDrain!({ messages: ['use plan B instead'] });

          await expect(done).resolves.toMatchObject({
            stopReason: 'cancelled',
          });
          const kept = { text: `${responsePrefix}use plan B instead` };
          expect(mockChat.addHistory).toHaveBeenCalledWith({
            role: 'user',
            parts: [kept],
          });
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).toHaveBeenCalledWith([kept], 'use plan B instead');

          // Nothing carries over into the next turn, not even at its tool
          // boundary, where recovered input would be delivered.
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi
                .fn()
                .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          const drainsBefore = drainCalls().length;
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]))
            .mockResolvedValue(createEmptyStream());
          await startPrompt();
          expect(drainCalls().length).toBeGreaterThan(drainsBefore);
          const sent = JSON.stringify(
            vi.mocked(mockChat.sendMessageStream).mock.calls,
          );
          expect(sent).not.toContain('use plan B instead');
        });

        it('keeps taken input with an attachment as text when the turn is cancelled', async () => {
          let answerDrain: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerDrain = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          const { streaming } = openResponse([textChunk]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(answerDrain).toBeDefined());
          void session.cancelPendingPrompt();
          await nextTick();
          answerDrain!({ items: [imageItem] });

          await expect(done).resolves.toMatchObject({
            stopReason: 'cancelled',
          });
          expect(mockChat.addHistory).toHaveBeenCalledWith({
            role: 'user',
            parts: [
              { text: `${responsePrefix}look at this` },
              { text: '[Attachment could not be processed]' },
            ],
          });
        });

        it('keeps input with an attachment it cut in for when the turn stops before sending it', async () => {
          let answerSecond: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockResolvedValueOnce({ items: [imageItem] })
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerSecond = resolve;
                }),
            )
            .mockResolvedValue({ messages: [] });
          const { streaming, state } = openResponse([textChunk]);
          const history: Content[] = [];
          vi.mocked(mockChat.getHistory).mockReturnValue(history);
          vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
          vi.mocked(mockChat.addHistory).mockImplementation((entry) => {
            history.push(entry);
          });

          const done = startPrompt();
          await streaming;
          const firstSend = vi.mocked(mockChat.sendMessageStream).mock
            .calls[0]!;
          const promptId = firstSend[4]?.promptId;
          expect(promptId).toBeTypeOf('string');
          const original: Content = {
            role: 'user',
            parts: firstSend[1].message as Part[],
          };
          markApiHistoryPrompt(original, promptId);
          history.push(original);
          vi.mocked(
            mockChatRecordingService.getRewindTurnIndex,
          ).mockImplementation((id: string) => (id === promptId ? 0 : -1));
          session.sendMidTurnInputNow();
          // The response is cut; the turn is stopped while it drains the
          // rest of the queue.
          await vi.waitFor(() => expect(answerSecond).toBeDefined());
          void session.cancelPendingPrompt();
          await nextTick();
          answerSecond!({ messages: [] });

          await expect(done).resolves.toMatchObject({
            stopReason: 'cancelled',
          });
          expect(state.signal?.aborted).toBe(true);
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          const takeover = vi.mocked(mockChat.addHistory).mock.calls.at(-1)![0];
          expect(getApiHistoryPromptId(takeover)).toBeUndefined();
          expect(session.getRewindCutPoint(promptId!)).toBe(0);
          expect(mockChat.addHistory).toHaveBeenCalledWith(
            expect.objectContaining({
              role: 'user',
              parts: [
                { text: `${interruptPrefix}look at this` },
                { text: '[Attachment could not be processed]' },
              ],
            }),
          );
        });

        it.each([
          'a stuck file read',
          'a stuck media bridge',
          'a slow media bridge',
        ] as const)(
          'keeps unsent input after %s without another prompt check',
          async (hang) => {
            const request = vi.fn().mockResolvedValue({ output: {} });
            mockConfig.getMessageBus = vi.fn().mockReturnValue({ request });
            mockConfig.hasHooksForEvent = vi.fn(
              (event) => event === 'UserPromptSubmit',
            );
            const tempDir = await fs.realpath(
              await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-keep-')),
            );
            const imagePath = path.join(tempDir, 'shot.png');
            await fs.writeFile(imagePath, 'image');
            mockConfig.getEffectiveInputModalities = vi
              .fn()
              .mockReturnValue({});
            mockConfig.getProjectRoot = vi.fn().mockReturnValue(tempDir);
            mockConfig.getWorkspaceContext = vi.fn().mockReturnValue({
              isPathWithinWorkspace: (pathSpec: string) =>
                path
                  .resolve(tempDir, pathSpec)
                  .startsWith(`${tempDir}${path.sep}`),
            });
            mockConfig.getDefaultVisionBridgeModel = vi
              .fn()
              .mockReturnValue({ id: 'qwen3.7-plus' });
            const readManyFilesSpy = vi
              .spyOn(core, 'readManyFiles')
              .mockReturnValue(new Promise(() => {}));
            // Like the real bridge, it answers `skipped` once cancelled.
            runVisionBridgeSpy.mockImplementation(
              ({ signal }: { signal: AbortSignal }) =>
                new Promise((resolve) => {
                  const skip = () =>
                    resolve({
                      applied: false,
                      status: 'skipped',
                      convertedCount: 0,
                      omittedCount: 0,
                    });
                  if (hang === 'a slow media bridge') {
                    setTimeout(skip, 1_950);
                  } else {
                    signal.addEventListener('abort', skip, { once: true });
                  }
                }),
            );
            const started =
              hang === 'a stuck file read'
                ? readManyFilesSpy
                : runVisionBridgeSpy;
            const content =
              hang === 'a stuck file read'
                ? [{ type: 'text', text: `compare with @${imagePath}` }]
                : [
                    { type: 'text', text: 'compare with this' },
                    {
                      type: 'image',
                      mimeType: 'image/png',
                      data: 'iVBORw0KGgo=',
                    },
                  ];
            const kept = {
              role: 'user',
              parts: [
                { text: `${responsePrefix}compare with this` },
                ...(hang === 'a stuck media bridge'
                  ? [{ text: '[Attachment could not be processed]' }]
                  : []),
              ],
            };
            let markToolStarted!: () => void;
            const toolStarted = new Promise<void>((resolve) => {
              markToolStarted = resolve;
            });
            mockToolRegistry.getTool.mockReturnValue(
              readFileTool(
                vi.fn().mockImplementation(async () => {
                  markToolStarted();
                  return {
                    llmContent: 'ok',
                    returnDisplay: 'ok',
                    terminateTurn: true,
                  };
                }),
              ),
            );
            mockConfig.getApprovalMode = vi
              .fn()
              .mockReturnValue(ApprovalMode.YOLO);
            let answerEarly: ((value: unknown) => void) | undefined;
            mockClient.extMethod = vi
              .fn()
              .mockImplementationOnce(
                () =>
                  new Promise((resolve) => {
                    answerEarly = resolve;
                  }),
              )
              .mockResolvedValue({ messages: [] });
            let markStreaming!: () => void;
            const streaming = new Promise<void>((resolve) => {
              markStreaming = resolve;
            });
            let callTool!: () => void;
            const toolCalled = new Promise<void>((resolve) => {
              callTool = resolve;
            });
            mockChat.sendMessageStream = vi
              .fn()
              .mockImplementationOnce(async () =>
                (async function* () {
                  yield textChunk;
                  markStreaming();
                  await toolCalled;
                  yield readFileCall;
                })(),
              )
              .mockResolvedValue(createEmptyStream());

            useFakeDrainTimers();
            try {
              const done = startPrompt();
              await streaming;
              session.sendMidTurnInputNow();
              await vi.waitFor(() => expect(answerEarly).toBeDefined());
              // A tool that ends the turn starts while the drain is out, so
              // what the drain takes is kept but never sent.
              callTool();
              await toolStarted;
              answerEarly!({
                items: [
                  {
                    messageId: 'm-keep',
                    displayText: 'compare with this',
                    content,
                  },
                ],
              });
              for (let i = 0; i < 20 && !started.mock.calls.length; i++) {
                await nextTick();
              }
              expect(started).toHaveBeenCalled();
              expect(mockChat.addHistory).not.toHaveBeenCalledWith(kept);

              await vi.advanceTimersByTimeAsync(2_100);
              const isKept = () =>
                JSON.stringify(
                  vi.mocked(mockChat.addHistory).mock.calls,
                ).includes('compare with this');
              for (let i = 0; i < 20 && !isKept(); i++) await nextTick();
              expect(mockChat.addHistory).toHaveBeenCalledWith(kept);
              const checkedPrompts = request.mock.calls.flatMap(([call]) =>
                call.eventName === 'UserPromptSubmit'
                  ? [call.input?.prompt]
                  : [],
              );
              expect(checkedPrompts).toEqual(['do it']);
              if (hang === 'a stuck media bridge') {
                // The deadline cancels the bridge, so it cannot run on and
                // report after the turn.
                expect(
                  runVisionBridgeSpy.mock.calls[0]?.[0].signal.aborted,
                ).toBe(true);
              }
              await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
            } finally {
              vi.useRealTimers();
              readManyFilesSpy.mockRestore();
              await fs.rm(tempDir, { recursive: true, force: true });
            }
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          },
        );
        it('takes nothing more from the host once the turn is stopped', async () => {
          let answerEarly: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerEarly = resolve;
                }),
            )
            .mockResolvedValue({
              messages: ['typed later with plain Enter'],
            });
          const { streaming, release } = openResponse([textChunk]);

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(answerEarly).toBeDefined());
          release();
          await nextTick();
          void session.cancelPendingPrompt();
          await nextTick();
          answerEarly!({ messages: ['use plan B'] });

          await expect(done).resolves.toMatchObject({
            stopReason: 'cancelled',
          });
          // Later input stays queued for the host to promote.
          expect(drainCalls()).toHaveLength(1);
          const history = JSON.stringify(
            vi.mocked(mockChat.addHistory).mock.calls,
          );
          expect(history).toContain('use plan B');
          expect(history).not.toContain('typed later with plain Enter');
        });

        it('does not drain for a stopped turn whose response still streams', async () => {
          let answerFirst: ((value: unknown) => void) | undefined;
          mockClient.extMethod = vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  answerFirst = resolve;
                }),
            )
            .mockResolvedValue({ messages: ['typed later with plain Enter'] });
          let markStreaming!: () => void;
          const streaming = new Promise<void>((resolve) => {
            markStreaming = resolve;
          });
          let release!: () => void;
          const released = new Promise<void>((resolve) => {
            release = resolve;
          });
          // A provider that keeps the response open after the turn stops.
          mockChat.sendMessageStream = vi
            .fn()
            .mockImplementationOnce(async () =>
              (async function* () {
                yield textChunk;
                markStreaming();
                await released;
              })(),
            )
            .mockResolvedValue(createEmptyStream());

          const done = startPrompt();
          await streaming;
          session.sendMidTurnInputNow();
          await vi.waitFor(() => expect(answerFirst).toBeDefined());
          // A second request waits for the first drain, which lands after
          // the turn is stopped.
          session.sendMidTurnInputNow();
          void session.cancelPendingPrompt();
          answerFirst!({ messages: [] });
          await nextTick();
          await nextTick();
          expect(drainCalls()).toHaveLength(1);
          release();

          await expect(done).resolves.toMatchObject({
            stopReason: 'cancelled',
          });
          expect(drainCalls()).toHaveLength(1);
        });

        it('keeps a send-now request from a stopped turn out of the next', async () => {
          let toolStarted!: () => void;
          const started = new Promise<void>((resolve) => {
            toolStarted = resolve;
          });
          mockToolRegistry.getTool.mockReturnValue(
            readFileTool(
              vi.fn().mockImplementation(
                (signal: AbortSignal) =>
                  new Promise((resolve) => {
                    toolStarted();
                    signal.addEventListener(
                      'abort',
                      () => resolve({ llmContent: 'x', returnDisplay: 'x' }),
                      { once: true },
                    );
                  }),
              ),
            ),
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createStreamWithChunks([readFileCall]));

          const first = startPrompt();
          await started;
          // No response is open while the tool runs, so nothing serves this
          // request before the turn is stopped.
          session.sendMidTurnInputNow();
          await session.cancelPendingPrompt();
          await expect(first).resolves.toMatchObject({
            stopReason: 'cancelled',
          });
          const drainsBefore = drainCalls().length;

          const { streaming, release, state } = openResponse([textChunk]);
          const done = startPrompt();
          await streaming;
          await nextTick();
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(drainCalls()).toHaveLength(drainsBefore);
          expect(state.signal?.aborted).toBe(false);
        });

        it('ignores a send-now request between turns', async () => {
          mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });

          session.sendMidTurnInputNow();
          await nextTick();
          expect(drainCalls()).toHaveLength(0);

          const { streaming, release, state } = openResponse([textChunk]);
          const done = startPrompt();
          await streaming;
          await nextTick();
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(drainCalls()).toHaveLength(0);
          expect(state.signal?.aborted).toBe(false);
        });

        it('drops a send-now request that its turn never served', async () => {
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getMessageBus = vi.fn().mockReturnValue({
            request: vi.fn().mockImplementation(async (request) => {
              // Arrives after the last response ended, with nothing left in
              // the turn to drain the queue.
              if (request.eventName === 'Stop') session.sendMidTurnInputNow();
              return { success: true, output: {} };
            }),
          });
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((name: string) => name === 'Stop');
          mockClient.extMethod = vi.fn().mockResolvedValue({ messages: [] });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createStreamWithChunks([finishChunk]));
          await expect(startPrompt()).resolves.toEqual({
            stopReason: 'end_turn',
          });
          const drainsBefore = drainCalls().length;

          const { streaming, release, state } = openResponse([textChunk]);
          const done = startPrompt();
          await streaming;
          await nextTick();
          release();

          await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
          expect(drainCalls()).toHaveLength(drainsBefore);
          expect(state.signal?.aborted).toBe(false);
        });
      });
    });
  });
});
