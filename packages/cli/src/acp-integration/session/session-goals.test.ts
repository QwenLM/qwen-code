/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  debugLoggerDebugSpy,
  TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  session,
  mockChatRecordingService,
  mockLlmClient,
  mockBackgroundTaskRegistry,
  mockToolRegistry,
  mockGoalRuntime,
  boundGoalHost,
  mockConfirmingTool,
  pinLegacyLoop,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  ApprovalMode,
  GOAL_PAUSE_REASON_SESSION_DISPOSED,
  GOAL_PAUSE_REASON_USER_INTERRUPT,
} from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import type { DaemonTodoStopGuard } from './daemon-todo-stop-guard.js';

describe('Session', () => {
  setupSessionTests();

  describe('ordinary-turn Goal proposals', () => {
    const objective = 'Outcome: tests pass. Done when: npm test exits 0.';
    let pending: core.PendingGoalProposal | undefined;

    function useRealApprovalState() {
      const config = new core.Config({
        cwd: '/tmp',
        targetDir: '/tmp',
        model: 'test-model',
        approvalMode: ApprovalMode.DEFAULT,
        debugMode: false,
        chatRecording: false,
        usageStatisticsEnabled: false,
        overrideExtensions: [],
      });
      Object.assign(mockConfig, {
        getApprovalMode: config.getApprovalMode.bind(config),
        setApprovalMode: config.setApprovalMode.bind(config),
        hasPendingGoalProposal: config.hasPendingGoalProposal.bind(config),
        setPendingGoalProposal: config.setPendingGoalProposal.bind(config),
        takePendingGoalProposal: config.takePendingGoalProposal.bind(config),
      });
      return config;
    }

    function proposalStream() {
      return createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            functionCalls: [
              {
                id: 'goal-proposal',
                name: 'propose_goal',
                args: { objective },
              },
            ],
          },
        },
      ]);
    }

    function prompt(invocationContext?: core.InvocationContextV1) {
      return session.prompt(
        {
          sessionId: 'test-session-id',
          _meta: { 'qwen.goalProposalApproval': true },
          prompt: [
            { type: 'text', text: 'Draft a Goal to make the tests pass.' },
          ],
        },
        invocationContext,
      );
    }

    beforeEach(() => {
      pending = undefined;
      mockConfig.getGoalProposalHostSupported = vi.fn().mockReturnValue(true);
      mockConfig.hasPendingGoalProposal = vi.fn(() => pending !== undefined);
      mockConfig.setPendingGoalProposal = vi.fn((proposal) => {
        if (pending) return false;
        pending = proposal;
        return true;
      });
      mockConfig.takePendingGoalProposal = vi.fn((turnKey) => {
        if (turnKey !== undefined && pending?.turnKey !== turnKey) {
          return undefined;
        }
        const proposal = pending;
        pending = undefined;
        return proposal;
      });
      const tool = new core.ProposeGoalTool(mockConfig);
      mockToolRegistry.getTool.mockImplementation((name) =>
        name === 'propose_goal' ? tool : undefined,
      );
      mockGoalRuntime.dispatch.mockResolvedValue({
        snapshot: {
          v: 2,
          activity: 'idle',
          goal: { goalId: 'approved-goal', revision: 1, status: 'active' },
        },
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(proposalStream())
        .mockImplementation(async () => createEmptyStream());
    });

    it('requires explicit approval in YOLO even with an allow rule, then applies after acknowledgement exactly once', async () => {
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue({
        isToolEnabled: vi.fn().mockResolvedValue(true),
        hasRelevantRules: vi.fn().mockReturnValue(true),
        evaluate: vi.fn().mockResolvedValue('allow'),
      });
      let releaseAcknowledgement!: () => void;
      const acknowledgement = new Promise<void>((resolve) => {
        releaseAcknowledgement = resolve;
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(proposalStream())
        .mockImplementationOnce(async () => {
          expect(pending?.objective).toBe(objective);
          expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
          return (async function* () {
            await acknowledgement;
            yield {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'Goal approved.' }] } },
                ],
              },
            };
          })();
        })
        .mockImplementation(async () => createEmptyStream());

      const result = prompt();
      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(mockClient.requestPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCall: expect.objectContaining({
            content: [
              expect.objectContaining({
                content: expect.objectContaining({
                  text: expect.stringContaining(objective),
                }),
              }),
            ],
          }),
          options: [
            expect.objectContaining({ kind: 'allow_once' }),
            expect.objectContaining({ kind: 'reject_once' }),
          ],
        }),
      );
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      releaseAcknowledgement();
      await expect(result).resolves.toEqual({ stopReason: 'end_turn' });
      expect(mockGoalRuntime.dispatch).toHaveBeenCalledExactlyOnceWith({
        action: 'create',
        objective,
      });
      expect(pending).toBeUndefined();
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            functionResponse: expect.objectContaining({
              id: 'goal-proposal',
              name: 'propose_goal',
            }),
          }),
        ]),
        expect.anything(),
      );
      await prompt();
      expect(mockGoalRuntime.dispatch).toHaveBeenCalledTimes(1);
    });

    it.each(['plan', 'default'])(
      'revokes an approved Goal after entering Plan, even if the final mode is %s',
      async (finalMode) => {
        const config = useRealApprovalState();
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(proposalStream())
          .mockImplementationOnce(async () => {
            expect(config.hasPendingGoalProposal()).toBe(true);
            await session.setMode({
              sessionId: 'test-session-id',
              modeId: 'plan',
            });
            if (finalMode === 'default') {
              await session.setMode({
                sessionId: 'test-session-id',
                modeId: 'default',
              });
            }
            return createEmptyStream();
          });

        await prompt();

        expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
        expect(config.hasPendingGoalProposal()).toBe(false);
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
          expect.objectContaining({
            update: expect.objectContaining({
              sessionUpdate: 'agent_message_chunk',
              content: expect.objectContaining({
                text: expect.stringContaining('approval was revoked'),
              }),
            }),
          }),
        );
      },
    );

    it('revokes approval when Plan mode begins during runtime loading', async () => {
      useRealApprovalState();
      const runtime = mockGoalRuntime as unknown as core.GoalRuntime;
      // The client loads the runtime in each of the two rounds and the tool
      // in its confirmation and execution, so the fifth load is the
      // settlement's.
      vi.mocked(mockConfig.getGoalRuntimeReady)
        .mockReset()
        .mockResolvedValueOnce(runtime)
        .mockResolvedValueOnce(runtime)
        .mockResolvedValueOnce(runtime)
        .mockResolvedValueOnce(runtime)
        .mockImplementationOnce(async () => {
          await session.setMode({
            sessionId: 'test-session-id',
            modeId: 'plan',
          });
          return runtime;
        });

      await prompt();

      expect(mockConfig.getGoalRuntimeReady).toHaveBeenCalledTimes(5);
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
    });

    it('pauses a Goal when Plan mode begins during creation persistence', async () => {
      useRealApprovalState();
      mockGoalRuntime.dispatch.mockImplementationOnce(async () => {
        await session.setMode({ sessionId: 'test-session-id', modeId: 'plan' });
        return {
          snapshot: {
            goal: { goalId: 'approved-goal', revision: 1, status: 'active' },
          },
        };
      });

      await prompt();

      expect(mockGoalRuntime.dispatch).toHaveBeenNthCalledWith(2, {
        action: 'pause',
        expectedGoalId: 'approved-goal',
        expectedRevision: 1,
        reason: GOAL_PAUSE_REASON_USER_INTERRUPT,
      });
    });

    it('arms and clears declarations only for an approval-capable user turn', async () => {
      mockConfig.getGoalProposalHostSupported = vi.fn().mockReturnValue(true);

      await prompt();

      expect(mockConfig.setGoalProposalTurnKey).toHaveBeenNthCalledWith(
        1,
        'test-session-id########1',
      );
      expect(mockConfig.setGoalProposalTurnKey).toHaveBeenNthCalledWith(
        2,
        undefined,
      );
      expect(mockLlmClient.setTools).toHaveBeenCalledTimes(2);
      // propose_goal is natively deferred: the arm/clear pair must also
      // reveal/unreveal it, or the tool is filtered out of every
      // announcement and no ACP/daemon model can ever discover it.
      expect(mockToolRegistry.revealDeferredTool).toHaveBeenCalledWith(
        'propose_goal',
      );
      expect(mockToolRegistry.unrevealDeferredTool).toHaveBeenCalledWith(
        'propose_goal',
      );
      vi.mocked(mockConfig.setGoalProposalTurnKey).mockClear();
      mockLlmClient.setTools.mockClear();
      mockToolRegistry.revealDeferredTool.mockClear();
      mockToolRegistry.unrevealDeferredTool.mockClear();
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'An unarmed turn.' }],
      });
      expect(mockConfig.setGoalProposalTurnKey).toHaveBeenCalledTimes(2);
      expect(mockConfig.setGoalProposalTurnKey).toHaveBeenNthCalledWith(
        1,
        undefined,
      );
      expect(mockConfig.setGoalProposalTurnKey).toHaveBeenNthCalledWith(
        2,
        undefined,
      );
      expect(mockLlmClient.setTools).not.toHaveBeenCalled();
      expect(mockToolRegistry.revealDeferredTool).not.toHaveBeenCalled();
      expect(mockToolRegistry.unrevealDeferredTool).not.toHaveBeenCalled();
    });

    it('cancels an approved proposal with its batch when a sibling permission is rejected', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'goal-proposal',
                    name: 'propose_goal',
                    args: { objective },
                  },
                  {
                    id: 'question',
                    name: core.ToolNames.ASK_USER_QUESTION,
                    args: { questions: [] },
                  },
                ],
              },
            },
          ]),
        )
        .mockImplementation(async () => createEmptyStream());
      const proposalTool = new core.ProposeGoalTool(mockConfig);
      mockToolRegistry.getTool.mockImplementation((name) =>
        name === 'propose_goal'
          ? proposalTool
          : mockConfirmingTool(name, vi.fn()),
      );
      vi.mocked(mockClient.requestPermission)
        .mockResolvedValueOnce({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
        })
        .mockResolvedValueOnce({
          outcome: {
            outcome: 'selected',
            optionId: core.ToolConfirmationOutcome.Cancel,
          },
        });

      await expect(prompt()).resolves.toEqual({ stopReason: 'end_turn' });
      // Every permission is asked before the batch runs, and a rejected one
      // cancels the rest of the batch.
      expect(mockClient.requestPermission).toHaveBeenCalledTimes(2);
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'goal-proposal',
            status: 'failed',
          }),
        }),
      );
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
    });

    it.each(['reject', 'cancel'] as const)(
      'does not create a Goal after permission %s',
      async (outcome) => {
        vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
          outcome:
            outcome === 'reject'
              ? {
                  outcome: 'selected',
                  optionId: core.ToolConfirmationOutcome.Cancel,
                }
              : { outcome: 'cancelled' },
        });
        await prompt();
        expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
        expect(pending).toBeUndefined();
      },
    );

    it('discards approval when the acknowledgement fails', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(proposalStream())
        .mockRejectedValueOnce(new Error('provider failed'));
      await expect(prompt()).rejects.toThrow('provider failed');
      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
      expect(mockConfig.setGoalProposalTurnKey).toHaveBeenLastCalledWith(
        undefined,
      );
      expect(mockLlmClient.setTools).toHaveBeenCalled();
    });

    it('discards approval on cancellation before acknowledgement ends', async () => {
      let finishStream!: () => void;
      const gate = new Promise<void>((resolve) => {
        finishStream = resolve;
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(proposalStream())
        .mockResolvedValueOnce(
          (async function* () {
            await gate;
            yield* createEmptyStream();
          })(),
        );
      const result = prompt();
      await vi.waitFor(() =>
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
      );
      await session.cancelPendingPrompt();
      finishStream();
      await expect(result).resolves.toEqual({ stopReason: 'cancelled' });
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
    });

    it('does not apply after cancellation while the Goal runtime loads', async () => {
      const runtime = mockGoalRuntime as unknown as core.GoalRuntime;
      let finishRuntimeLoad!: () => void;
      const runtimeLoad = new Promise<core.GoalRuntime>((resolve) => {
        finishRuntimeLoad = () => resolve(runtime);
      });
      // The fifth load is the settlement's (see the Plan mode case above).
      vi.mocked(mockConfig.getGoalRuntimeReady)
        .mockReset()
        .mockResolvedValueOnce(runtime)
        .mockResolvedValueOnce(runtime)
        .mockResolvedValueOnce(runtime)
        .mockResolvedValueOnce(runtime)
        .mockReturnValueOnce(runtimeLoad);

      const result = prompt();
      await vi.waitFor(() =>
        expect(mockConfig.getGoalRuntimeReady).toHaveBeenCalledTimes(5),
      );
      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      await session.cancelPendingPrompt();
      finishRuntimeLoad();

      await expect(result).resolves.toEqual({ stopReason: 'end_turn' });
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: `The approved Goal was not started because the turn did not finish normally. To start it, run:\n/goal set ${objective}`,
            }),
          }),
        }),
      );
    });

    it('pauses a Goal if cancellation arrives while its creation is persisted', async () => {
      let completeCreate!: () => void;
      const gate = new Promise<void>((resolve) => {
        completeCreate = resolve;
      });
      mockGoalRuntime.dispatch.mockImplementationOnce(async () => {
        await gate;
        return {
          snapshot: {
            goal: { goalId: 'approved-goal', revision: 1, status: 'active' },
          },
        };
      });
      const result = prompt();
      await vi.waitFor(() =>
        expect(mockGoalRuntime.dispatch).toHaveBeenCalledOnce(),
      );
      await session.cancelPendingPrompt();
      completeCreate();
      await result;
      expect(mockGoalRuntime.dispatch).toHaveBeenNthCalledWith(2, {
        action: 'pause',
        expectedGoalId: 'approved-goal',
        expectedRevision: 1,
        reason: GOAL_PAUSE_REASON_USER_INTERRUPT,
      });
    });

    it('attributes a close during Goal creation to session disposal', async () => {
      let completeCreate!: () => void;
      const gate = new Promise<void>((resolve) => {
        completeCreate = resolve;
      });
      mockGoalRuntime.dispatch.mockImplementationOnce(async () => {
        await gate;
        return {
          snapshot: {
            goal: { goalId: 'approved-goal', revision: 1, status: 'active' },
          },
        };
      });
      const result = prompt();
      await vi.waitFor(() =>
        expect(mockGoalRuntime.dispatch).toHaveBeenCalledOnce(),
      );
      const releaseClose = session.beginClose();
      completeCreate();
      await result;

      expect(mockGoalRuntime.dispatch).toHaveBeenNthCalledWith(2, {
        action: 'pause',
        expectedGoalId: 'approved-goal',
        expectedRevision: 1,
        reason: GOAL_PAUSE_REASON_SESSION_DISPOSED,
      });
      releaseClose();
    });

    it('reports when the approved proposal no longer matches the Goal', async () => {
      mockGoalRuntime.getSnapshot.mockReturnValue({
        v: 2,
        activity: 'idle',
        goal: null,
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(proposalStream())
        .mockImplementationOnce(async () => {
          mockGoalRuntime.getSnapshot.mockReturnValue({
            v: 2,
            activity: 'idle',
            goal: { goalId: 'newer-goal', revision: 2, status: 'paused' },
          });
          return createEmptyStream();
        });

      await prompt();

      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(debugLoggerDebugSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'The Goal changed after the proposal was shown',
        ),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: expect.stringContaining(
                'Goal changed after the proposal was shown',
              ),
            }),
          }),
        }),
      );
      expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: expect.stringContaining('/goal set'),
            }),
          }),
        }),
      );
    });

    it('reports when applying the approved proposal fails', async () => {
      mockGoalRuntime.dispatch.mockRejectedValueOnce(
        new Error('goal journal unavailable'),
      );

      await prompt();

      expect(mockGoalRuntime.dispatch).toHaveBeenCalledOnce();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: `The approved Goal could not be started. Check the Goal status before trying again, or run:\n/goal set ${objective}`,
            }),
          }),
        }),
      );
    });

    it('holds a cancelled Goal when pause persistence fails, then permits a user pause and resume', async () => {
      const goal = {
        goalId: 'approved-goal',
        revision: 1,
        objective,
        status: 'active' as const,
        evidenceCursor: { recordId: 'created-goal' },
        turnCount: 0,
        activeTimeMs: 0,
        tokensUsed: 0,
        createdAt: 1,
        updatedAt: 1,
      };
      const snapshot = { v: 2 as const, activity: 'idle' as const, goal };
      const listener = mockGoalRuntime.subscribe.mock.calls[0][0] as (
        snapshot: core.GoalSnapshotV2,
        cause: core.GoalStateCause,
      ) => void;
      let completeCreate!: () => void;
      const gate = new Promise<void>((resolve) => {
        completeCreate = resolve;
      });
      mockGoalRuntime.dispatch
        .mockImplementationOnce(async () => {
          await gate;
          mockGoalRuntime.getSnapshot.mockReturnValue(snapshot);
          listener(snapshot, 'create');
          await boundGoalHost!.startGoalTurn({
            permit: {
              goalId: goal.goalId,
              revision: 1,
              turnId: 'cancelled-start',
            },
            continuationContext: objective,
          });
          return { snapshot };
        })
        .mockRejectedValueOnce(new Error('pause journal write failed'));

      const result = prompt();
      await vi.waitFor(() =>
        expect(mockGoalRuntime.dispatch).toHaveBeenCalledOnce(),
      );
      await session.cancelPendingPrompt();
      completeCreate();
      await result;
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: 'The Goal was created, but its cancellation could not be saved. Automatic execution is held in this session. Run:\n/goal pause\nThen, when ready:\n/goal resume',
            }),
          }),
        }),
      );

      // A failed settlement would leave the only available permit occupied.
      mockGoalRuntime.beginTurn.mockReturnValueOnce({
        goalId: goal.goalId,
        revision: goal.revision,
        turnId: 'unexpected-user-turn',
      });
      mockGoalRuntime.finishTurn.mockRejectedValue(
        new Error('pause journal write failed'),
      );
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'Sunny',
        returnDisplay: 'Sunny',
      });
      mockToolRegistry.getTool.mockImplementation((name) =>
        mockConfirmingTool(name, execute),
      );
      const sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [{ id: 'forecast', name: 'weather', args: {} }],
              },
            },
          ]),
        )
        .mockImplementation(async () => createEmptyStream());
      mockChat.sendMessageStream = sendMessageStream;
      for (const text of ['What is the weather?', 'And tomorrow?']) {
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
      }
      expect(execute).toHaveBeenCalledOnce();
      expect(sendMessageStream.mock.calls[1][1].message).toContainEqual(
        expect.objectContaining({
          functionResponse: expect.objectContaining({ id: 'forecast' }),
        }),
      );
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
      expect(mockGoalRuntime.beginTurn).not.toHaveBeenCalled();
      expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
      expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(
        'goal-runtime:cancelled-start',
        { requeue: false },
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: 'Automatic Goal execution is still held. Run:\n/goal pause\nThen, when ready:\n/goal resume',
            }),
          }),
        }),
      );

      mockGoalRuntime.finishTurn.mockResolvedValue(undefined);
      const paused = {
        ...snapshot,
        goal: { ...goal, status: 'paused' as const },
      };
      mockGoalRuntime.getSnapshot.mockReturnValue(paused);
      listener(paused, 'pause');
      await boundGoalHost!.preemptGoalTurn('Goal pause');
      mockGoalRuntime.getSnapshot.mockReturnValue(snapshot);
      listener(snapshot, 'resume');
      const permit = {
        goalId: goal.goalId,
        revision: 1,
        turnId: 'resumed-start',
      };
      mockGoalRuntime.permitForTurn.mockReturnValue(permit);
      await boundGoalHost!.startGoalTurn({
        permit,
        continuationContext: objective,
      });
      await vi.waitFor(() =>
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(4),
      );
      await vi.waitFor(() =>
        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit),
      );
    });

    it('does not settle a proposal owned by another turn', async () => {
      mockConfig.setPendingGoalProposal = vi.fn((proposal) => {
        pending = { ...proposal, turnKey: 'another-turn' };
        return true;
      });
      await prompt();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending?.turnKey).toBe('another-turn');
    });

    it('does not start a Goal when a protective Stop-hook cap returns end_turn', async () => {
      mockConfig.getStopHookBlockingCap = vi.fn().mockReturnValue(1);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi.fn((event) => event === 'Stop');
      mockConfig.getMessageBus = vi.fn().mockReturnValue({
        request: vi.fn().mockImplementation(async (request) => ({
          success: true,
          output:
            request.eventName === 'Stop'
              ? {
                  decision: 'block',
                  reason: 'The requested work is unfinished',
                }
              : {},
        })),
      });

      await expect(prompt()).resolves.toEqual({ stopReason: 'end_turn' });

      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: expect.stringContaining('/goal set'),
            }),
          }),
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            content: expect.objectContaining({
              text: expect.stringContaining(objective),
            }),
          }),
        }),
      );
    });

    it('does not start a Goal when a queued prompt takes priority', async () => {
      const internals = session as unknown as {
        todoStopGuardQueuedPromptPriority: boolean;
      };
      const coreSettler = new core.LlmClient(mockConfig) as unknown as {
        settlePendingGoalProposal: (
          turnEnded: boolean,
          signal: AbortSignal,
          loadGoalRuntime: (
            required: boolean,
          ) => Promise<core.GoalRuntime | undefined>,
          turnKey: string,
          reportFailure: (message: string) => void,
        ) => Promise<void>;
      };
      mockConfig.setPendingGoalProposal = vi.fn((proposal) => {
        pending = proposal;
        internals.todoStopGuardQueuedPromptPriority = true;
        return true;
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(proposalStream())
        .mockImplementationOnce(async () => {
          await coreSettler.settlePendingGoalProposal(
            true,
            new AbortController().signal,
            async () => mockGoalRuntime as unknown as core.GoalRuntime,
            'test-session-id########1',
            vi.fn(),
          );
          return createEmptyStream();
        });

      await expect(prompt()).resolves.toEqual({ stopReason: 'end_turn' });

      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
    });

    it('does not start a Goal when an empty drain yields to a queued prompt', async () => {
      const internals = session as unknown as {
        todoStopGuard: DaemonTodoStopGuard;
      };
      Object.defineProperty(internals.todoStopGuard, 'needsStopInspection', {
        configurable: true,
        get: () => true,
      });
      vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
        if (method === 'craft/drainMidTurnQueue') {
          return { messages: [], hasQueuedPrompt: true };
        }
        if (method === TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD) {
          return { claimed: false, hasQueuedPrompt: true };
        }
        return {};
      });

      await expect(
        prompt({
          version: 1,
          sessionId: 'test-session-id',
          promptId: 'queued-prompt-owner',
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
    });

    it('does not start a Goal when a guard continuation yields to a queued prompt before sending', async () => {
      const internals = session as unknown as {
        todoStopGuard: DaemonTodoStopGuard;
      };
      vi.spyOn(internals.todoStopGuard, 'decide').mockReturnValue({
        kind: 'continue',
        attempt: 1,
        maxAttempts: 2,
        unfinishedCount: 1,
      });
      vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
        if (method === 'craft/drainMidTurnQueue') {
          return { messages: [], hasQueuedPrompt: true };
        }
        if (method === TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD) {
          return { claimed: false, hasQueuedPrompt: true };
        }
        return {};
      });

      await expect(
        prompt({
          version: 1,
          sessionId: 'test-session-id',
          promptId: 'queued-prompt-owner',
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: expect.stringContaining('/goal set'),
            }),
          }),
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            content: expect.objectContaining({
              text: expect.stringContaining(objective),
            }),
          }),
        }),
      );
    });

    it('does not start a Goal when a guard continuation stops on an unreliable queue drain', async () => {
      pinLegacyLoop();
      const internals = session as unknown as {
        todoStopGuard: DaemonTodoStopGuard;
      };
      vi.spyOn(internals.todoStopGuard, 'decide').mockReturnValue({
        kind: 'continue',
        attempt: 1,
        maxAttempts: 2,
        unfinishedCount: 1,
      });
      // A response with no 'messages'/'items' payload fails validation, so
      // the continuation is skipped without ever consulting the claim.
      vi.mocked(mockClient.extMethod).mockImplementation(async () => ({}));

      await expect(prompt()).resolves.toEqual({ stopReason: 'end_turn' });

      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: expect.stringContaining('/goal set'),
            }),
          }),
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            content: expect.objectContaining({
              text: expect.stringContaining(objective),
            }),
          }),
        }),
      );
    });

    it('does not start a Goal when a queued prompt claims the guard continuation at send time', async () => {
      const internals = session as unknown as {
        todoStopGuard: DaemonTodoStopGuard;
      };
      vi.spyOn(internals.todoStopGuard, 'decide').mockReturnValue({
        kind: 'continue',
        attempt: 1,
        maxAttempts: 2,
        unfinishedCount: 1,
      });
      vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
        if (method === 'craft/drainMidTurnQueue') {
          return { messages: [], hasQueuedPrompt: false };
        }
        if (method === TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD) {
          return { claimed: false, hasQueuedPrompt: true };
        }
        return {};
      });

      await expect(
        prompt({
          version: 1,
          sessionId: 'test-session-id',
          promptId: 'queued-prompt-owner',
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: expect.stringContaining('/goal set'),
            }),
          }),
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            content: expect.objectContaining({
              text: expect.stringContaining(objective),
            }),
          }),
        }),
      );
    });

    it('does not start a Goal when the Todo Stop Guard is exhausted', async () => {
      const internals = session as unknown as {
        todoStopGuard: {
          decide: () => {
            kind: 'exhausted';
            attempt: number;
            maxAttempts: number;
            unfinishedCount: number;
          };
        };
      };
      vi.spyOn(internals.todoStopGuard, 'decide').mockReturnValue({
        kind: 'exhausted',
        attempt: 2,
        maxAttempts: 2,
        unfinishedCount: 1,
      });

      await expect(prompt()).resolves.toEqual({ stopReason: 'end_turn' });

      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
    });

    it('discards approval when new user input is injected after the tool result', async () => {
      vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
        if (method === 'craft/drainMidTurnQueue' && pending) {
          return {
            messages: ['Do not start yet; first change the objective.'],
            hasQueuedPrompt: false,
          };
        }
        return { messages: [], hasQueuedPrompt: false };
      });

      await prompt();

      expect(mockConfig.setPendingGoalProposal).toHaveBeenCalledOnce();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(pending).toBeUndefined();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'agent_message_chunk',
            content: expect.objectContaining({
              text: expect.stringContaining('/goal set'),
            }),
          }),
        }),
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            content: expect.objectContaining({
              text: expect.stringContaining(objective),
            }),
          }),
        }),
      );
    });

    it('refuses proposals from an automatic background-notification turn', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream())
        .mockResolvedValueOnce(proposalStream())
        .mockImplementation(async () => createEmptyStream());
      await prompt();
      const notify = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string; toolUseId?: string },
      ) => void;
      notify('Background work finished', '<task-notification />', {
        agentId: 'background-agent',
        status: 'completed',
      });
      await vi.waitFor(() =>
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          '_qwencode/end_turn',
          expect.objectContaining({ source: 'background_notification' }),
        ),
      );
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(mockConfig.setPendingGoalProposal).not.toHaveBeenCalled();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            content: expect.arrayContaining([
              expect.objectContaining({
                content: expect.objectContaining({
                  text: expect.stringContaining('/goal set'),
                }),
              }),
            ]),
          }),
        }),
      );
    });

    it('refuses a prompt without a trusted approval responder', async () => {
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'Draft a Goal.' }],
      });
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(mockConfig.setPendingGoalProposal).not.toHaveBeenCalled();
      expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
    });
  });
});
