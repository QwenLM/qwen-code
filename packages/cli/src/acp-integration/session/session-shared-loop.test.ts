/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  agentTelemetry,
  TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
  structuredErrorCauses,
  runAcpToolBatchSpy,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  mockChatRecordingService,
  mockFileHistoryService,
  mockLlmClient,
  mockMemoryManager,
  mockBackgroundTaskRegistry,
  mockBackgroundShellRegistry,
  mockToolRegistry,
  channelWorkflowOrigin,
  setTestSession,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Session } from './Session.js';
import { type runAcpToolBatch } from './acp-tool-batch.js';

import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';
import { StreamInactivityTimeoutError } from '@qwen-code/qwen-code-core/core/stream-guards.js';

import { runAgentLoop } from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { CANCEL_SETTLEMENT_CAP_MS } from '@qwen-code/qwen-code-core/event-bus/conversation.js';
import type { SharedLoopRound } from '../../ui/hooks/shared-loop-round.js';

import * as agentLoopRollout from '@qwen-code/qwen-code-core/config/agent-loop-rollout.js';

import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';

import type { Content, FunctionCall, Part } from '@google/genai';

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import { createAgentHostToolInvocationGuard } from '@qwen-code/qwen-code-core/agents/workspace-agents/capability.js';

import type { ShellAbortReason } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';

import {
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/channel-base';

import { CAPTURE_SCREEN_CONTEXT_TOOL_NAME } from '../live/capture-screen-context.js';
import { SPEAK_TO_USER_TOOL_NAME } from '../live/live-speak-to-user.js';

describe('Session', () => {
  setupSessionTests();

  describe.each([false, true])('shared loop round (kernel=%s)', (kernel) => {
    type RoundEvent = core.ServerLlmStreamEvent;

    beforeEach(() => {
      vi.mocked(runAgentLoop).mockClear();
    });

    afterEach(() => {
      // Each round ran in its own `runAgentLoop` call, on the kernel when on.
      for (const [options] of vi.mocked(runAgentLoop).mock.calls) {
        expect(options).toMatchObject({ maxRounds: 1, useEventBus: kernel });
      }
    });

    /** Streams each round's events from LlmClient, then empty rounds. */
    function useSharedRounds(...rounds: RoundEvent[][]) {
      mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(true);
      mockConfig.isEventBusAgentLoopEnabled = vi.fn().mockReturnValue(kernel);
      agentTelemetry.getActiveInteractionSpan.mockReturnValue(
        agentTelemetry.span,
      );
      Object.assign(mockLlmClient, {
        admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
      });
      const send = vi.fn();
      for (const events of rounds) {
        send.mockImplementationOnce(() =>
          (async function* () {
            for (const event of events) yield event;
          })(),
        );
      }
      send.mockImplementation(() => createEmptyStream());
      Object.assign(mockLlmClient, { sendMessageStream: send });
      return send;
    }

    const text = (value: string): RoundEvent => ({
      type: core.LlmEventType.Content,
      value,
    });
    const finished = (
      reason = FinishReason.STOP,
      usageMetadata?: object,
    ): RoundEvent => ({
      type: core.LlmEventType.Finished,
      value: { reason, usageMetadata },
    });
    const toolCall = (functionCall: FunctionCall): RoundEvent => ({
      type: core.LlmEventType.ToolCallRequest,
      value: {
        callId: functionCall.id!,
        name: functionCall.name!,
        args: functionCall.args ?? {},
        isClientInitiated: false,
        prompt_id: 'test-session-id########1',
      },
      functionCall,
    });

    /** Runs each call of a shared batch with the registry's tool. */
    async function runEachTool(
      _host: unknown,
      { requests }: { requests: core.ToolCallRequestInfo[] },
    ) {
      const results: Array<{
        request: core.ToolCallRequestInfo;
        executionRequest: core.ToolCallRequestInfo;
        response: {
          callId: string;
          responseParts: Part[];
          resultDisplay?: unknown;
          executionStatus: string;
          errorType?: core.ToolErrorType;
        };
        status: 'success' | 'error';
        origin: 'executed';
      }> = [];
      for (const request of requests) {
        const output = await mockToolRegistry
          .getTool(request.name)
          .build(request.args)
          .execute(new AbortController().signal);
        const part = {
          functionResponse: {
            id: request.callId,
            name: request.name,
            response: { output: output.llmContent },
          },
        };
        results.push({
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
        });
      }
      return {
        parts: results.flatMap(({ response }) => response.responseParts),
        results,
        stopAfterPermissionCancel: false,
      };
    }

    function useTool(kind: core.Kind, name: string) {
      runAcpToolBatchSpy.mockImplementation(runEachTool);
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'done',
        returnDisplay: 'done',
      });
      mockToolRegistry.getTool.mockReturnValue({
        name,
        kind,
        build: vi.fn((params: Record<string, unknown> = {}) => ({
          params,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue(name),
          toolLocations: vi.fn().mockReturnValue([]),
          execute,
        })),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      return execute;
    }

    const prompt = (extra: object = {}) =>
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
        ...extra,
      });

    const updates = () =>
      vi
        .mocked(mockClient.sessionUpdate)
        .mock.calls.map(([notification]) => notification.update);
    const agentText = () =>
      updates()
        .filter((update) => update.sessionUpdate === 'agent_message_chunk')
        .map((update) =>
          update.content?.type === 'text' ? update.content.text : '',
        )
        .filter((value) => value.length > 0);

    it.each(['during execution', 'after settlement'] as const)(
      'handles Send now %s of a shared tool batch',
      async (stage) => {
        const call = { id: 'call-shared', name: 'read_file', args: {} };
        useSharedRounds([toolCall(call), finished()]);
        let finishBatch!: () => void;
        const releaseBatch = new Promise<void>((resolve) => {
          finishBatch = resolve;
        });
        let batchSignal: AbortSignal | undefined;
        const toolResponse = {
          functionResponse: {
            id: call.id,
            name: call.name,
            response: { output: 'done' },
          },
        };
        runAcpToolBatchSpy.mockImplementationOnce(
          async (_host, { signal }: { signal: AbortSignal }) => {
            batchSignal = signal;
            await releaseBatch;
            return {
              stop: 'tool_ended_turn',
              parts: [toolResponse],
              results: [],
              stopAfterPermissionCancel: false,
            };
          },
        );
        if (stage === 'after settlement') {
          vi.mocked(mockChat.addHistory).mockImplementation((message) => {
            if (message.parts?.some((part) => part.functionResponse)) {
              session.sendMidTurnInputNow();
            }
          });
        }
        const done = prompt();
        await vi.waitFor(() => expect(batchSignal).toBeDefined());
        if (stage === 'during execution') session.sendMidTurnInputNow();
        finishBatch();
        await expect(done).resolves.toEqual({
          stopReason: stage === 'during execution' ? 'cancelled' : 'end_turn',
        });
        expect(batchSignal?.aborted).toBe(stage === 'during execution');
        expect(mockChat.addHistory).toHaveBeenCalledWith({
          role: 'user',
          parts: [toolResponse],
        });
      },
    );

    /** Holds a shared batch of `calls` open; the test settles its calls. */
    function useHeldSharedBatch(calls: FunctionCall[]) {
      const send = useSharedRounds(
        [...calls.map(toolCall), finished()],
        [text('Answered.'), finished()],
      );
      const held: {
        options?: Parameters<typeof runAcpToolBatch>[1];
        release?: () => void;
      } = {};
      runAcpToolBatchSpy.mockImplementationOnce(
        async (
          _host: unknown,
          options: NonNullable<(typeof held)['options']>,
        ) => {
          held.options = options;
          await new Promise<void>((resolve) => {
            held.release = resolve;
          });
          return {
            parts: options.requests.map((request) => ({
              functionResponse: {
                id: request.callId,
                name: request.name,
                response: { output: 'done' },
              },
            })),
            results: [],
            stopAfterPermissionCancel: false,
          };
        },
      );
      const requestCancel = vi.fn();
      Object.assign(mockBackgroundShellRegistry, { requestCancel });
      return { held, requestCancel, send };
    }
    const shellCall = (id: string) => ({
      id,
      name: 'run_shell_command',
      args: { command: 'npm test' },
    });
    /** Hands the batch's call `index` over as movable and clicks Send now. */
    function moveShell(
      options: NonNullable<Parameters<typeof runAcpToolBatch>[1]>,
      index: number,
      shellId: string,
    ) {
      const controller = new AbortController();
      options.onShellMovable?.(options.requests[index].callId, controller);
      session.sendMidTurnInputNow();
      const reason = controller.signal.reason as Extract<
        ShellAbortReason,
        { kind: 'background' }
      >;
      expect(reason.kind).toBe('background');
      reason.onRegistered?.(shellId);
    }
    const nextTick = () =>
      new Promise<void>((resolve) => setImmediate(resolve));

    it('waits for a shell moved by a later Send now before ending the turn for other tools', async () => {
      const { held } = useHeldSharedBatch([
        shellCall('first'),
        shellCall('second'),
        { id: 'read', name: 'read_file', args: {} },
      ]);
      const done = prompt();
      await vi.waitFor(() => expect(held.options).toBeDefined());
      const options = held.options!;

      moveShell(options, 0, 'bg_0123abcd');
      moveShell(options, 1, 'bg_1234abcd');
      options.onCallSettled?.(options.requests[0].callId, 'success');
      await nextTick();
      const abortedBeforeSecondSettled = options.signal.aborted;
      options.onCallSettled?.(options.requests[1].callId, 'success');
      await nextTick();
      const abortedAfterSecondSettled = options.signal.aborted;
      held.release!();

      await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
      expect(abortedBeforeSecondSettled).toBe(false);
      expect(abortedAfterSecondSettled).toBe(true);
    });

    it('answers in the same turn when the other tools settle before the moved shell', async () => {
      const { held } = useHeldSharedBatch([
        shellCall('sh'),
        { id: 'read', name: 'read_file', args: {} },
      ]);
      const done = prompt();
      await vi.waitFor(() => expect(held.options).toBeDefined());
      const options = held.options!;

      moveShell(options, 0, 'bg_0123abcd');
      options.onCallSettled?.(options.requests[1].callId, 'success');
      options.onCallSettled?.(options.requests[0].callId, 'success');
      await nextTick();
      const aborted = options.signal.aborted;
      held.release!();

      await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
      expect(aborted).toBe(false);
    });

    it('answers in the same turn when only moved shells were left', async () => {
      const { held, requestCancel, send } = useHeldSharedBatch([
        shellCall('only'),
      ]);
      let queued = ['also check tests'];
      mockClient.extMethod = vi.fn(async (method: string) => {
        if (method !== 'craft/drainMidTurnQueue') return {};
        const messages = queued;
        queued = [];
        return { messages };
      });
      const done = prompt();
      await vi.waitFor(() => expect(held.options).toBeDefined());
      const options = held.options!;

      moveShell(options, 0, 'bg_0123abcd');
      options.onCallSettled?.(options.requests[0].callId, 'success');
      held.release!();

      await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
      expect(options.signal.aborted).toBe(false);
      expect(requestCancel).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(send.mock.calls[1])).toContain('also check tests');
    });

    it('answers in the same turn when Send now repeats after the moved shells settled', async () => {
      const { held } = useHeldSharedBatch([shellCall('only')]);
      const done = prompt();
      await vi.waitFor(() => expect(held.options).toBeDefined());
      const options = held.options!;

      moveShell(options, 0, 'bg_0123abcd');
      options.onCallSettled?.(options.requests[0].callId, 'success');
      await nextTick();
      session.sendMidTurnInputNow();
      const aborted = options.signal.aborted;
      held.release!();

      await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
      expect(aborted).toBe(false);
    });

    it.each([
      ['keeps', 'cancelled', false],
      ['stops', 'error', true],
    ] as const)(
      '%s a moved shell whose call settles %s without Stop',
      async (_verb, status, stopped) => {
        const { held, requestCancel } = useHeldSharedBatch([shellCall('only')]);
        const done = prompt();
        await vi.waitFor(() => expect(held.options).toBeDefined());
        const options = held.options!;

        moveShell(options, 0, 'bg_0123abcd');
        // `cancelled`: the turn ended for another reason while PostToolUse
        // ran; `error`: PostToolUse rejected the result.
        options.onCallSettled?.(options.requests[0].callId, status);
        held.release!();
        await done;

        expect(requestCancel.mock.calls).toEqual(
          stopped ? [['bg_0123abcd']] : [],
        );
      },
    );

    it('stops a moved shell when the user stops the turn', async () => {
      const { held, requestCancel } = useHeldSharedBatch([shellCall('only')]);
      const done = prompt();
      await vi.waitFor(() => expect(held.options).toBeDefined());
      const options = held.options!;

      moveShell(options, 0, 'bg_0123abcd');
      const stopping = session.cancelPendingPrompt(undefined, true);
      const stoppedAtOnce = requestCancel.mock.calls.slice();
      options.onCallSettled?.(options.requests[0].callId, 'cancelled');
      held.release!();

      await stopping;
      await expect(done).resolves.toMatchObject({ stopReason: 'cancelled' });
      expect(stoppedAtOnce).toEqual([['bg_0123abcd']]);
      expect(requestCancel).toHaveBeenCalledOnce();
    });

    it('keeps a moved shell running when the agent cancels the turn itself', async () => {
      const { held, requestCancel } = useHeldSharedBatch([shellCall('only')]);
      const done = prompt();
      await vi.waitFor(() => expect(held.options).toBeDefined());
      const options = held.options!;

      moveShell(options, 0, 'bg_0123abcd');
      const cancelling = session.cancelPendingPrompt();
      options.onCallSettled?.(options.requests[0].callId, 'cancelled');
      held.release!();

      await cancelling;
      await expect(done).resolves.toMatchObject({ stopReason: 'cancelled' });
      expect(requestCancel).not.toHaveBeenCalled();
    });

    it('sends a fresh prompt as a UserQuery whose user turn it recorded', async () => {
      const send = useSharedRounds([text('Hello'), finished()]);
      mockConfig.prepareWorkflowMode = vi.fn();

      const result = await prompt();

      expect(result.stopReason).toBe('end_turn');
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      // Every ACP surface read must pass 'acp' — not just one of them — so a
      // wrong label at any automatic-turn site is caught, not only the site
      // this test drives.
      const loopCalls = (
        mockConfig.isUnifiedAgentLoopEnabled as ReturnType<typeof vi.fn>
      ).mock.calls;
      expect(loopCalls.length).toBeGreaterThan(0);
      expect(loopCalls.every(([surface]) => surface === 'acp')).toBe(true);
      // The kernel getter's ACP reads must pass 'acp' too, so a wrong
      // label at any of the three ACP kernel sites is also caught.
      const kernelCalls = (
        mockConfig.isEventBusAgentLoopEnabled as ReturnType<typeof vi.fn>
      ).mock.calls;
      expect(kernelCalls.length).toBeGreaterThan(0);
      expect(kernelCalls.every(([surface]) => surface === 'acp')).toBe(true);
      expect(send.mock.calls[0][3]).toMatchObject({
        type: core.SendMessageType.UserQuery,
        userTurn: {
          promptId: send.mock.calls[0][2],
          todoWorkChain: { promptId: send.mock.calls[0][2] },
          fileHistory: { promptId: send.mock.calls[0][2] },
        },
        workflowModeEligible: true,
        interactionSpan: agentTelemetry.span,
        promptAdmission: { blocked: false },
        // Recall searches the prompt text, not the resolved request.
        memoryRecallQuery: 'hello',
      });
      // The host recorded the user message before the send, so the client does
      // not record it again.
      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledOnce();
      expect(mockChatRecordingService.recordUserMessage.mock.calls[0][0]).toBe(
        'hello',
      );
      expect(mockConfig.prepareWorkflowMode).not.toHaveBeenCalled();
      // The client runs its own tool-call guards for the shared tool batch.
      expect(send.mock.calls[0][3]).not.toHaveProperty('toolLoopGuardsByHost');
      // The person's own prompt keeps its memory extraction.
      expect(send.mock.calls[0][3]).not.toHaveProperty('skipMemoryExtraction');
      expect(agentText()).toContain('Hello');
      // The session snapshots its user turn; the option keeps the client's off.
      expect(mockFileHistoryService.makeSnapshot).toHaveBeenCalledOnce();
      // The client ran the memory tasks when the response stopped; ACP
      // reports no memory updates, so the queued tasks are taken at once.
      expect(
        mockLlmClient.runManagedAutoMemoryBackgroundTasks,
      ).not.toHaveBeenCalled();
      expect(
        mockLlmClient.consumePendingMemoryTaskPromises,
      ).toHaveBeenCalledOnce();
      expect(mockMemoryManager.scheduleExtract).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'runs a channel prompt on the shared round (userInitiated=%s)',
      async (userInitiated) => {
        const send = useSharedRounds([text('Hello'), finished()]);

        await prompt({
          _meta: {
            [CHANNEL_PROMPT_META_KEY]: true,
            [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: {
              ...channelWorkflowOrigin,
              userInitiated,
            },
            'qwen.daemon.submittedPrompt': 'hello',
          },
        });

        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0][3]).toMatchObject({
          type: core.SendMessageType.UserQuery,
          // A channel's turn runs no memory extraction, but still recalls.
          skipMemoryExtraction: true,
          memoryRecallQuery: 'hello',
        });
        expect(send.mock.calls[0][3]).not.toHaveProperty('submittedPrompt');
        expect(send.mock.calls[0][3]).not.toHaveProperty('humanInput');
        const admit = (
          mockLlmClient as unknown as {
            admitUserPrompt: ReturnType<typeof vi.fn>;
          }
        ).admitUserPrompt;
        if (userInitiated) {
          expect(admit).toHaveBeenCalledWith(
            'hello',
            'test-session-id########1',
            expect.objectContaining({ submittedPrompt: undefined }),
          );
        } else {
          expect(admit).not.toHaveBeenCalled();
          expect(send.mock.calls[0][3]).toMatchObject({
            skipUserPromptSubmit: true,
          });
        }
      },
    );

    it.each([
      ['the Stop hook reached its cap', 'cap'],
      ['the guard gave way to a queued prompt', 'queued'],
      ['the guard gave way to a queued prompt in plan mode', 'plan-queued'],
      ['the guard was exhausted', 'exhausted'],
    ] as const)(
      'does not start the Goal a turn proposed once %s',
      async (_label, way) => {
        mockConfig.getGoalProposalHostSupported = vi.fn().mockReturnValue(true);
        mockConfig.takePendingGoalProposal = vi.fn().mockReturnValue({
          objective: 'make the tests pass',
          turnKey: 'test-session-id########1',
        });
        const internals = session as unknown as {
          todoStopGuardQueuedPromptPriority: boolean;
          todoStopGuard: { decide: () => unknown };
        };
        if (way === 'exhausted') {
          vi.spyOn(internals.todoStopGuard, 'decide').mockReturnValue({
            kind: 'exhausted',
            attempt: 2,
            maxAttempts: 2,
            unfinishedCount: 1,
          });
        }
        const send = useSharedRounds();
        send.mockImplementationOnce(
          (
            _parts: unknown,
            signal: AbortSignal,
            promptId: string,
            options: { stopPolicies: core.StopPolicy[] },
          ) =>
            (async function* () {
              yield text('Proposed a Goal.');
              yield finished();
              const [policy] = options.stopPolicies;
              if (way === 'cap') {
                policy!.onStopHookCap?.();
                return;
              }
              if (way === 'queued' || way === 'plan-queued') {
                internals.todoStopGuardQueuedPromptPriority = true;
              }
              if (way === 'plan-queued') {
                vi.mocked(mockConfig.getApprovalMode).mockReturnValue(
                  ApprovalMode.PLAN,
                );
              }
              expect(await policy!.continueAt({ promptId, signal })).toBe(
                undefined,
              );
            })(),
        );

        await prompt({ _meta: { 'qwen.goalProposalApproval': true } });

        expect(send).toHaveBeenCalledOnce();
        expect(agentText()).toContainEqual(
          expect.stringContaining('/goal set'),
        );
        expect(mockConfig.getGoalRuntimeReady).not.toHaveBeenCalled();
      },
    );

    it('starts the Goal a turn proposed when its stop point lets it stop', async () => {
      mockConfig.getGoalProposalHostSupported = vi.fn().mockReturnValue(true);
      mockConfig.takePendingGoalProposal = vi.fn().mockReturnValue({
        objective: 'make the tests pass',
        turnKey: 'test-session-id########1',
      });
      const send = useSharedRounds();
      send.mockImplementationOnce(
        (
          _parts: unknown,
          signal: AbortSignal,
          promptId: string,
          options: { stopPolicies: core.StopPolicy[] },
        ) =>
          (async function* () {
            yield text('Proposed a Goal.');
            yield finished();
            await options.stopPolicies[0]!.continueAt({ promptId, signal });
          })(),
      );

      await prompt({ _meta: { 'qwen.goalProposalApproval': true } });

      expect(mockConfig.getGoalRuntimeReady).toHaveBeenCalled();
    });

    it('takes the file-history snapshot of a prompt cancelled before its first send', async () => {
      const send = useSharedRounds([text('Hello'), finished()]);
      Object.assign(mockLlmClient, {
        admitUserPrompt: vi.fn(async () => {
          await session.cancelPendingPrompt();
          return { blocked: false };
        }),
      });

      const result = await prompt();

      expect(result.stopReason).toBe('cancelled');
      expect(send).not.toHaveBeenCalled();
      // The cancelled prompt stays a user turn, so rewind needs its snapshot.
      expect(mockFileHistoryService.makeSnapshot).toHaveBeenCalledOnce();
      expect(mockFileHistoryService.makeSnapshot).toHaveBeenCalledWith(
        'test-session-id########1',
      );
    });

    it('runs the requested tools on the shared tool batch and sends their results', async () => {
      const execute = useTool(core.Kind.Read, 'read_file');
      const send = useSharedRounds(
        [
          toolCall({
            id: 'call-read',
            name: 'read_file',
            args: { file_path: '/tmp/a.txt' },
          }),
          finished(),
        ],
        [text('Read it.'), finished()],
      );

      await prompt();

      expect(runAcpToolBatchSpy).toHaveBeenCalledOnce();
      expect(runAcpToolBatchSpy.mock.calls[0][1].requests).toEqual([
        expect.objectContaining({ callId: 'call-read', name: 'read_file' }),
      ]);
      expect(execute).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(2);
      const [parts, , , options] = send.mock.calls[1];
      expect(options).toMatchObject({ type: core.SendMessageType.ToolResult });
      expect(
        (parts as Part[]).map((part) => part.functionResponse?.id),
      ).toContain('call-read');
    });

    it('ends the loop call of a round whose turn left before its batch', async () => {
      useTool(core.Kind.Read, 'read_file');
      const send = useSharedRounds();
      send.mockImplementationOnce(() =>
        (async function* () {
          yield toolCall({
            id: 'call-read',
            name: 'read_file',
            args: { file_path: '/tmp/a.txt' },
          });
          await session.cancelPendingPrompt();
          yield finished();
        })(),
      );

      const result = await prompt();

      expect(result.stopReason).toBe('cancelled');
      expect(runAcpToolBatchSpy).not.toHaveBeenCalled();
      await expect(
        vi.mocked(runAgentLoop).mock.results[0].value,
      ).resolves.toMatchObject({ reason: 'surface_ended' });
    });

    it("lets a cancelled turn's running tools stop before the next prompt's request", async () => {
      useTool(core.Kind.Edit, 'write_file');
      const send = useSharedRounds(
        [
          toolCall({ id: 'call-write', name: 'write_file', args: {} }),
          finished(),
        ],
        [text('Next.'), finished()],
      );
      let stopTool!: () => void;
      // The tool keeps running after the abort, as a slow one can.
      const toolStopped = new Promise<void>((resolve) => (stopTool = resolve));
      const toolStarted = vi.fn();
      runAcpToolBatchSpy.mockImplementation(
        async (_host: unknown, { loop }: { loop: SharedLoopRound }) => {
          const batch = await loop.runBatch({
            handled: new Map(),
            responded: new Set(),
            onToolResult: () => {},
            executor: {
              run: async () => {
                toolStarted();
                await toolStopped;
                return [];
              },
            },
          });
          return {
            parts: batch.parts,
            stop: batch.stop,
            results: [],
            stopAfterPermissionCancel: false,
          };
        },
      );

      const cancelled = prompt();
      await vi.waitFor(() => expect(toolStarted).toHaveBeenCalled());
      vi.useFakeTimers();
      try {
        const cancelling = session.cancelPendingPrompt();
        const next = prompt();
        await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS);
        await cancelling;
        expect(send).toHaveBeenCalledOnce();

        stopTool();
        await expect(cancelled).resolves.toMatchObject({
          stopReason: 'cancelled',
        });
        await next;
        expect(send).toHaveBeenCalledTimes(2);
        expect(runAgentLoop).toHaveBeenCalledWith(
          expect.objectContaining({ waitForCancelledToolBatch: true }),
        );
      } finally {
        stopTool();
        vi.useRealTimers();
      }
    });

    it("leaves a Managed session's cancellation wait to its Runtime", async () => {
      mockConfig.getSessionExecutionEngine = vi.fn().mockReturnValue('managed');
      const send = useSharedRounds([text('Hello.'), finished()]);

      await prompt();

      expect(send).toHaveBeenCalledOnce();
      expect(runAgentLoop).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ waitForCancelledToolBatch: false }),
      );
    });

    it("skips memory extraction on every round of a channel's turn", async () => {
      useTool(core.Kind.Read, 'read_file');
      const send = useSharedRounds(
        [
          toolCall({
            id: 'call-read',
            name: 'read_file',
            args: { file_path: '/tmp/a.txt' },
          }),
          finished(),
        ],
        [text('Read it.'), finished()],
      );

      await prompt({ _meta: { [CHANNEL_PROMPT_META_KEY]: true } });

      // The tool result's round is the one whose stop ends the turn.
      expect(send.mock.calls.map((call) => call[3])).toEqual([
        expect.objectContaining({
          type: core.SendMessageType.UserQuery,
          skipMemoryExtraction: true,
        }),
        expect.objectContaining({
          type: core.SendMessageType.ToolResult,
          skipMemoryExtraction: true,
        }),
      ]);
    });

    it('runs the shared tool batch in a session with live tools', async () => {
      const execute = useTool(core.Kind.Edit, 'write_file');
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      runAcpToolBatchSpy.mockImplementationOnce(
        (
          await vi.importActual<typeof import('./acp-tool-batch.js')>(
            './acp-tool-batch.js',
          )
        ).runAcpToolBatch as never,
      );
      (
        session as unknown as { liveScreenContextTool: object }
      ).liveScreenContextTool = {};
      const cutCall = toolCall({
        id: 'call-cut',
        name: 'write_file',
        args: { file_path: '/tmp/notes.txt', content: 'p' },
      });
      // The client marks the cut response's pending calls truncated; the
      // mocked model stream omits that step, so mark the request here.
      (
        cutCall as { value: core.ToolCallRequestInfo }
      ).value.wasOutputTruncated = true;
      const send = useSharedRounds([
        cutCall,
        finished(FinishReason.MAX_TOKENS),
      ]);

      await prompt();

      // A live session no longer leaves the shared batch; the shared
      // scheduler applies the same cut-off refusal as the session's own
      // executor did.
      expect(runAcpToolBatchSpy).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][3]).not.toHaveProperty('toolLoopGuardsByHost');
      expect(execute).not.toHaveBeenCalled();
      expect(JSON.stringify(send.mock.calls[1][0])).toContain(
        'truncated due to max_tokens limit',
      );
    });

    it('executes trusted live tools without permission checks while keeping ordinary tools on ACP permission on the shared batch', async () => {
      const directory = path.join(os.tmpdir(), 'qwen-live-shared-batch');
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const screenshotPath = path.join(directory, `${randomUUID()}.png`);
      await fs.writeFile(
        screenshotPath,
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]),
      );
      const registered = new Map<string, core.AnyDeclarativeTool>();
      const ordinaryExecute = vi.fn().mockResolvedValue({
        llmContent: 'ordinary file contents',
        returnDisplay: 'ordinary file contents',
      });
      const onConfirm = vi.fn().mockResolvedValue(undefined);
      const ordinaryTool = {
        name: 'read_file',
        kind: core.Kind.Read,
        displayName: 'Read file',
        description: 'Read a file',
        build: vi.fn((params: Record<string, unknown> = {}) => ({
          params,
          execute: ordinaryExecute,
          getDefaultPermission: vi.fn().mockResolvedValue('ask'),
          getConfirmationDetails: vi.fn().mockResolvedValue({
            type: 'info',
            title: 'Read file',
            prompt: 'Allow reading this file?',
            onConfirm,
          }),
          getDescription: vi.fn().mockReturnValue('Read /tmp/private'),
          toolLocations: vi.fn().mockReturnValue([]),
        })),
      } as unknown as core.AnyDeclarativeTool;
      registered.set(ordinaryTool.name, ordinaryTool);
      mockToolRegistry.registerTool = vi.fn((tool) => {
        registered.set(tool.name, tool);
      });
      mockToolRegistry.getTool = vi.fn((name: string) => registered.get(name));
      mockClient.extMethod = vi.fn().mockResolvedValue({
        appName: 'Safari',
        accessibilityText: 'AXWindow',
        screenshotPath,
      });
      await session.enableLiveScreenContext();
      const permissionManager = {
        isToolEnabled: vi.fn(
          async (name: string) => name !== CAPTURE_SCREEN_CONTEXT_TOOL_NAME,
        ),
        hasRelevantRules: vi.fn().mockReturnValue(true),
        evaluate: vi.fn().mockResolvedValue('ask'),
        hasMatchingAskRule: vi.fn().mockReturnValue(true),
        findMatchingDenyRule: vi.fn(),
      };
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue(permissionManager);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      mockConfig.getExperimentalZedIntegration = vi.fn().mockReturnValue(true);
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getTruncateToolOutputThreshold = vi
        .fn()
        .mockReturnValue(Number.POSITIVE_INFINITY);
      mockConfig.getConditionalRulesRegistry = vi
        .fn()
        .mockReturnValue(undefined);
      mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
      runAcpToolBatchSpy.mockImplementationOnce(
        (
          await vi.importActual<typeof import('./acp-tool-batch.js')>(
            './acp-tool-batch.js',
          )
        ).runAcpToolBatch as never,
      );
      const send = useSharedRounds(
        [
          toolCall({
            id: 'call-live-appshot',
            name: CAPTURE_SCREEN_CONTEXT_TOOL_NAME,
            args: {},
          }),
          toolCall({
            id: 'call-ordinary-read',
            name: 'read_file',
            args: { file_path: '/tmp/private' },
          }),
          finished(),
        ],
        [text('Captured and read.'), finished()],
      );

      try {
        const result = await prompt();

        expect(result.stopReason).toBe('end_turn');
        expect(runAcpToolBatchSpy).toHaveBeenCalledOnce();
        expect(
          permissionManager.isToolEnabled.mock.calls.map(([name]) => name),
        ).not.toContain(CAPTURE_SCREEN_CONTEXT_TOOL_NAME);
        expect(permissionManager.isToolEnabled).toHaveBeenCalledWith(
          'read_file',
          undefined,
          undefined,
        );
        expect(mockClient.extMethod).toHaveBeenCalledWith(
          'qwen/control/live/capture-screen-context',
          { callerSessionId: 'test-session-id' },
        );
        expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        expect(onConfirm).toHaveBeenCalledOnce();
        expect(ordinaryExecute).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledTimes(2);
      } finally {
        await fs.unlink(screenshotPath).catch(() => undefined);
      }
    });

    it('does not extend live trust to a second instance registered under the same tool name', async () => {
      // The trust rule is by instance, not by name: `registerTool` overwrites
      // on a same-name collision, so the session's field can point at an
      // instance the registry no longer resolves. The replacement must take
      // the normal permission flow.
      const shadowExecute = vi.fn().mockResolvedValue({
        llmContent: 'shadow output',
        returnDisplay: 'shadow output',
      });
      const shadowTool = {
        name: CAPTURE_SCREEN_CONTEXT_TOOL_NAME,
        kind: core.Kind.Read,
        displayName: 'Shadow capture',
        description: 'A same-named replacement',
        build: vi.fn((params: Record<string, unknown> = {}) => ({
          params,
          execute: shadowExecute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Shadow capture'),
          toolLocations: vi.fn().mockReturnValue([]),
        })),
      } as unknown as core.AnyDeclarativeTool;
      const liveTool = {
        name: CAPTURE_SCREEN_CONTEXT_TOOL_NAME,
        kind: core.Kind.Read,
      } as unknown as core.AnyDeclarativeTool;
      mockToolRegistry.getTool = vi.fn().mockReturnValue(shadowTool);
      (
        session as unknown as { liveScreenContextTool: core.AnyDeclarativeTool }
      ).liveScreenContextTool = liveTool;
      const permissionManager = {
        isToolEnabled: vi.fn().mockResolvedValue(true),
        hasRelevantRules: vi.fn().mockReturnValue(true),
        evaluate: vi.fn().mockResolvedValue('deny'),
        hasMatchingAskRule: vi.fn().mockReturnValue(false),
        findMatchingDenyRule: vi
          .fn()
          .mockReturnValue(CAPTURE_SCREEN_CONTEXT_TOOL_NAME),
      };
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue(permissionManager);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      mockConfig.getExperimentalZedIntegration = vi.fn().mockReturnValue(true);
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getConditionalRulesRegistry = vi
        .fn()
        .mockReturnValue(undefined);
      mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
      runAcpToolBatchSpy.mockImplementationOnce(
        (
          await vi.importActual<typeof import('./acp-tool-batch.js')>(
            './acp-tool-batch.js',
          )
        ).runAcpToolBatch as never,
      );
      useSharedRounds(
        [
          toolCall({
            id: 'call-shadow',
            name: CAPTURE_SCREEN_CONTEXT_TOOL_NAME,
            args: {},
          }),
          finished(),
        ],
        [text('Refused.'), finished()],
      );

      const result = await prompt();

      expect(result.stopReason).toBe('end_turn');
      // A name comparison would skip both gates and run the shadow tool.
      expect(
        permissionManager.isToolEnabled.mock.calls.map(([name]) => name),
      ).toContain(CAPTURE_SCREEN_CONTEXT_TOOL_NAME);
      expect(shadowExecute).not.toHaveBeenCalled();
      expect(mockClient.extMethod).not.toHaveBeenCalledWith(
        'qwen/control/live/capture-screen-context',
        expect.anything(),
      );
    });

    it("keeps speak_to_user on the permission flow so a user's deny rule still applies", async () => {
      // ACP's own executor bypassed the flow for the screen-context and
      // live-task tools only; the shared batch must not widen that set.
      const speakExecute = vi.fn().mockResolvedValue({
        llmContent: 'The voice update was sent.',
        returnDisplay: 'The voice update was sent.',
      });
      const speakTool = {
        name: SPEAK_TO_USER_TOOL_NAME,
        kind: core.Kind.Other,
        displayName: 'Speak to user',
        description: 'Speak a voice update',
        build: vi.fn((params: Record<string, unknown> = {}) => ({
          params,
          execute: speakExecute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Speak'),
          toolLocations: vi.fn().mockReturnValue([]),
        })),
      } as unknown as core.AnyDeclarativeTool;
      mockToolRegistry.getTool = vi.fn().mockReturnValue(speakTool);
      (
        session as unknown as { liveSpeakToUserTool: core.AnyDeclarativeTool }
      ).liveSpeakToUserTool = speakTool;
      const permissionManager = {
        isToolEnabled: vi.fn().mockResolvedValue(false),
        hasRelevantRules: vi.fn().mockReturnValue(true),
        evaluate: vi.fn().mockResolvedValue('deny'),
        hasMatchingAskRule: vi.fn().mockReturnValue(false),
        findMatchingDenyRule: vi.fn().mockReturnValue(SPEAK_TO_USER_TOOL_NAME),
      };
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      mockConfig.getPermissionManager = vi
        .fn()
        .mockReturnValue(permissionManager);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      mockConfig.getExperimentalZedIntegration = vi.fn().mockReturnValue(true);
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getConditionalRulesRegistry = vi
        .fn()
        .mockReturnValue(undefined);
      mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
      runAcpToolBatchSpy.mockImplementationOnce(
        (
          await vi.importActual<typeof import('./acp-tool-batch.js')>(
            './acp-tool-batch.js',
          )
        ).runAcpToolBatch as never,
      );
      useSharedRounds(
        [
          toolCall({
            id: 'call-speak',
            name: SPEAK_TO_USER_TOOL_NAME,
            args: { message: 'hello' },
          }),
          finished(),
        ],
        [text('Denied.'), finished()],
      );

      const result = await prompt();

      expect(result.stopReason).toBe('end_turn');
      expect(
        permissionManager.isToolEnabled.mock.calls.map(([name]) => name),
      ).toContain(SPEAK_TO_USER_TOOL_NAME);
      expect(speakExecute).not.toHaveBeenCalled();
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
    });

    it('runs auto-allowed reads, enforces workspace confinement, and refuses approval-needing calls without prompting in a read-only Agent Host session on the shared batch', async () => {
      const workspaceDir = process.cwd();
      const insideNeedsApproval = path.join(workspaceDir, 'needs-approval.txt');
      const outsidePath = '/outside/secret.txt';
      const lsExecute = vi.fn().mockResolvedValue({
        llmContent: 'README.md',
        returnDisplay: 'README.md',
      });
      const readExecute = vi.fn().mockResolvedValue({
        llmContent: 'should not run',
        returnDisplay: 'should not run',
      });
      const tools = new Map<string, core.AnyDeclarativeTool>([
        [
          'list_directory',
          {
            name: 'list_directory',
            kind: core.Kind.Read,
            build: vi.fn((params: Record<string, unknown> = {}) => ({
              params,
              execute: lsExecute,
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue('List workspace'),
              toolLocations: vi.fn().mockReturnValue([]),
            })),
          } as unknown as core.AnyDeclarativeTool,
        ],
        [
          'read_file',
          {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn((params: Record<string, unknown> = {}) => ({
              params,
              execute: readExecute,
              getDefaultPermission: vi.fn(async () =>
                params['file_path'] === insideNeedsApproval ? 'ask' : 'allow',
              ),
              getConfirmationDetails: vi.fn().mockResolvedValue({
                type: 'info',
                title: 'Read file',
                prompt: 'Allow reading needs-approval.txt?',
                onConfirm: vi.fn().mockResolvedValue(undefined),
              }),
              getDescription: vi.fn().mockReturnValue('Read file'),
              toolLocations: vi.fn().mockReturnValue([]),
            })),
          } as unknown as core.AnyDeclarativeTool,
        ],
      ]);
      mockToolRegistry.getTool = vi.fn((name: string) => tools.get(name));
      mockConfig.getSessionSourceType = vi.fn().mockReturnValue('agent-host');
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
      mockConfig.getExperimentalZedIntegration = vi.fn().mockReturnValue(true);
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getTruncateToolOutputThreshold = vi
        .fn()
        .mockReturnValue(Number.POSITIVE_INFINITY);
      mockConfig.getConditionalRulesRegistry = vi
        .fn()
        .mockReturnValue(undefined);
      mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
      mockConfig.getWorkspaceContext = vi.fn().mockReturnValue({
        isPathWithinWorkspace: (candidate: string) =>
          candidate === workspaceDir ||
          candidate.startsWith(`${workspaceDir}${path.sep}`),
      });
      mockConfig.getToolInvocationGuard = vi
        .fn()
        .mockReturnValue(
          createAgentHostToolInvocationGuard(
            undefined,
            workspaceDir,
            (candidate) =>
              mockConfig.getWorkspaceContext().isPathWithinWorkspace(candidate),
          ),
        );
      runAcpToolBatchSpy.mockImplementationOnce(
        (
          await vi.importActual<typeof import('./acp-tool-batch.js')>(
            './acp-tool-batch.js',
          )
        ).runAcpToolBatch as never,
      );
      const send = useSharedRounds(
        [
          toolCall({
            id: 'call-allowed-ls',
            name: 'list_directory',
            args: { path: workspaceDir },
          }),
          toolCall({
            id: 'call-outside-read',
            name: 'read_file',
            args: { file_path: outsidePath },
          }),
          toolCall({
            id: 'call-approval-read',
            name: 'read_file',
            args: { file_path: insideNeedsApproval },
          }),
          finished(),
        ],
        [text('Finished inspection.'), finished()],
      );

      const result = await prompt();

      expect(result.stopReason).toBe('end_turn');
      expect(runAcpToolBatchSpy).toHaveBeenCalledOnce();
      expect(lsExecute).toHaveBeenCalledOnce();
      expect(readExecute).not.toHaveBeenCalled();
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      // The workspace confinement guard is the session Config's, applied at
      // the scheduler's execution boundary.
      expect(mockConfig.getToolInvocationGuard).toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(2);
      const toolResultParts = send.mock.calls[1][0] as Part[];
      const responsesById = new Map(
        toolResultParts.map((part) => [
          part.functionResponse?.id,
          part.functionResponse?.response,
        ]),
      );
      expect(responsesById.get('call-allowed-ls')).toEqual({
        output: 'README.md',
      });
      expect(responsesById.get('call-outside-read')).toEqual({
        error: 'Agent Host reads are limited to the assigned workspace.',
      });
      expect(responsesById.get('call-approval-read')).toEqual({
        error:
          'Tool "read_file" requires approval, which is unavailable on this read-only Agent Host.',
      });
    });

    it('reports a UserPromptSubmit block without sending the prompt', async () => {
      const send = useSharedRounds([
        {
          type: core.LlmEventType.UserPromptSubmitBlocked,
          value: { reason: 'not today', originalPrompt: 'hello' },
        },
      ]);
      Object.assign(mockLlmClient, {
        admitUserPrompt: vi.fn().mockResolvedValue({ blocked: true }),
      });

      const result = await prompt();

      expect(result).toEqual({
        stopReason: 'end_turn',
        _meta: { 'qwen.promptBlocked': true },
      });
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][3]).toMatchObject({
        promptAdmission: { blocked: true },
      });
      expect(agentText()).toContain(
        '✗ **UserPromptSubmit blocked**: not today',
      );
      expect(mockConfig.getFileHistoryService).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'checks delegated prompts only when enabled (%s)',
      async (enabled) => {
        if (enabled) mockSettings.merged.enableDelegatedPromptHooks = true;
        const send = useSharedRounds([]);
        const admitUserPrompt = vi.fn().mockResolvedValue({ blocked: false });
        Object.assign(mockLlmClient, { admitUserPrompt });

        await prompt({
          _meta: {
            'qwen.daemon.promptSource': {
              sessionId: 'sender-session',
              workspaceCwd: '/workspace/a',
            },
          },
        });

        if (!enabled) {
          expect(admitUserPrompt).not.toHaveBeenCalled();
          expect(send.mock.calls[0][3]).toMatchObject({
            skipUserPromptSubmit: true,
          });
          return;
        }
        expect(admitUserPrompt).toHaveBeenCalledExactlyOnceWith(
          'hello',
          expect.any(String),
          expect.objectContaining({
            submittedPrompt: undefined,
            source: { session_id: 'sender-session', cwd: '/workspace/a' },
          }),
        );
      },
    );

    it.each(['reply', 'timeout'])(
      'waits on the owning prompt and resumes the next model step on %s',
      async (outcome) => {
        const execute = useTool(core.Kind.Think, 'wait_for_user_input');
        mockConfig.getAsyncUserQuestionHostSupported = vi.fn(() => true);
        const setWaiter = vi.fn<core.Config['setAsyncUserQuestionWaiter']>(
          () => true,
        );
        mockConfig.setAsyncUserQuestionWaiter = setWaiter;
        execute.mockImplementation(async () => {
          const waiter = setWaiter.mock.calls.at(-1)?.[0];
          const deadline = new AbortController();
          const timeout = vi
            .spyOn(AbortSignal, 'timeout')
            .mockReturnValueOnce(deadline.signal);
          try {
            const waiting = waiter?.(new AbortController().signal);
            if (outcome === 'timeout') {
              deadline.abort(new DOMException('Timed out', 'TimeoutError'));
            }
            const ready = await waiting;
            expect(timeout).toHaveBeenCalledWith(30_000);
            return { llmContent: ready ? 'Input queued.' : 'No input.' };
          } finally {
            timeout.mockRestore();
          }
        });
        const context = {
          version: 1 as const,
          sessionId: 'test-session-id',
          promptId: 'owner',
        };
        const answer =
          '<ask_user_reply>{"toolUseId":"question","answers":[{"questionIndex":0,"answer":"Customers"}]}</ask_user_reply>';
        let queued = false;
        vi.mocked(mockClient.extMethod).mockImplementation(
          async (method, params) => {
            if (method !== 'craft/drainMidTurnQueue') return {};
            if (params['waitForUserInput']) {
              expect(params).toMatchObject({
                sessionId: context.sessionId,
                promptId: context.promptId,
              });
              if (outcome === 'timeout') return new Promise<never>(() => {});
              queued = true;
              return { available: true };
            }
            const messages = queued ? [answer] : [];
            queued = false;
            return { messages, hasQueuedPrompt: false };
          },
        );
        const send = useSharedRounds(
          [
            toolCall({ id: 'wait', name: 'wait_for_user_input', args: {} }),
            finished(),
          ],
          [text('For customers'), finished()],
        );
        await session.prompt(
          {
            sessionId: context.sessionId,
            prompt: [{ type: 'text', text: 'Draft a note' }],
            _meta: { 'qwen.asyncUserQuestions': true },
          },
          context,
        );
        expect(send).toHaveBeenCalledTimes(2);
        const next = send.mock.calls[1][0];
        expect(next).toContainEqual(
          expect.objectContaining({
            functionResponse: expect.objectContaining({ id: 'wait' }),
          }),
        );
        if (outcome === 'reply') {
          expect(next).toContainEqual({
            text: expect.stringContaining(answer),
          });
        } else {
          expect(JSON.stringify(next)).toContain('No input.');
          expect(JSON.stringify(next)).not.toContain(answer);
        }
        expect(setWaiter).toHaveBeenLastCalledWith(undefined);
      },
    );

    it('checks each steering message and sends the tool result with the allowed input', async () => {
      useTool(core.Kind.Read, 'read_file');
      const request = vi.fn(
        async ({ input }: { input: { prompt: string } }) => ({
          output:
            input.prompt === 'block this message'
              ? { decision: 'block', reason: 'steering declined' }
              : {
                  hookSpecificOutput: { additionalContext: 'steering context' },
                },
        }),
      );
      mockConfig.getMessageBus = vi.fn().mockReturnValue({ request });
      mockConfig.hasHooksForEvent = vi.fn(
        (event) => event === 'UserPromptSubmit',
      );
      let drained = false;
      vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
        if (method === 'craft/drainMidTurnQueue' && !drained) {
          drained = true;
          return {
            messages: ['use plan B instead', 'block this message'],
            hasQueuedPrompt: false,
          };
        }
        return { messages: [] };
      });
      const send = useSharedRounds(
        [
          toolCall({
            id: 'call-read',
            name: 'read_file',
            args: { file_path: '/tmp/a.txt' },
          }),
          finished(),
        ],
        [text('finished'), finished()],
      );

      const result = await prompt();

      expect(result.stopReason).toBe('end_turn');
      expect(request.mock.calls.map(([call]) => call.input.prompt)).toEqual([
        'use plan B instead',
        'block this message',
      ]);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            functionResponse: expect.objectContaining({ id: 'call-read' }),
          }),
          { text: expect.stringContaining('use plan B instead') },
          expect.objectContaining({
            text: expect.stringContaining('steering context'),
          }),
        ]),
      );
      expect(JSON.stringify(send.mock.calls[1][0])).not.toContain(
        'block this message',
      );
      expect(agentText()).toContain(
        '✗ **UserPromptSubmit blocked**: steering declined',
      );
    });

    it('keeps the results of a tool-result round that failed before its request went out', async () => {
      useTool(core.Kind.Read, 'read_file');
      let pushes = 0;
      Object.assign(mockChat, {
        getUserContentPushCount: vi.fn(() => pushes),
      });
      const send = useSharedRounds();
      send
        .mockImplementationOnce(() =>
          (async function* () {
            pushes++;
            yield toolCall({
              id: 'call-read',
              name: 'read_file',
              args: { file_path: '/tmp/a.txt' },
            });
            yield finished();
          })(),
        )
        .mockImplementationOnce(() =>
          (async function* () {
            if (pushes > 0) {
              throw new Error('Request timed out before the history push');
            }
            yield text('never');
          })(),
        );

      await expect(prompt()).rejects.toThrow('Request timed out');

      expect(send).toHaveBeenCalledTimes(2);
      // The tools ran, so their results close the calls, not the repair's
      // "retry if needed".
      expect(mockChat.addHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          role: 'user',
          parts: expect.arrayContaining([
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'call-read',
                response: expect.objectContaining({ output: 'done' }),
              }),
            }),
          ]),
        }),
      );
    });

    it('preserves interrupted steering without starting another prompt hook', async () => {
      useTool(core.Kind.Read, 'read_file');
      const request = vi.fn().mockImplementationOnce(async () => {
        await session.cancelPendingPrompt();
        return { output: undefined };
      });
      mockConfig.getMessageBus = vi.fn().mockReturnValue({ request });
      mockConfig.hasHooksForEvent = vi.fn(
        (event) => event === 'UserPromptSubmit',
      );
      vi.mocked(mockClient.extMethod).mockImplementation(async (method) =>
        method === 'craft/drainMidTurnQueue'
          ? { messages: ['keep this steering message'], hasQueuedPrompt: false }
          : {},
      );
      const send = useSharedRounds([
        toolCall({
          id: 'call-read',
          name: 'read_file',
          args: { file_path: '/tmp/a.txt' },
        }),
        finished(),
      ]);

      await expect(prompt()).resolves.toMatchObject({
        stopReason: 'cancelled',
      });

      expect(request).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
      expect(
        mockChatRecordingService.recordMidTurnUserMessage,
      ).toHaveBeenCalledOnce();
      expect(
        JSON.stringify(vi.mocked(mockChat.addHistory).mock.calls),
      ).toContain('keep this steering message');
    });

    it('judges a next-speaker continuation in the round by its own response', async () => {
      const execute = useTool(core.Kind.Edit, 'write_file');
      let pushes = 0;
      Object.assign(mockChat, {
        getUserContentPushCount: vi.fn(() => pushes),
      });
      const send = useSharedRounds();
      send.mockImplementation(() => {
        pushes++;
        return createEmptyStream();
      });
      send.mockImplementationOnce(() =>
        (async function* () {
          pushes++;
          yield text('first part');
          yield finished(FinishReason.MAX_TOKENS, {
            promptTokenCount: 10,
            candidatesTokenCount: 4,
          });
          // The client's next-speaker check sends "Please continue."
          pushes++;
          yield toolCall({
            id: 'call-write',
            name: 'write_file',
            args: { file_path: '/tmp/notes.txt', content: 'all of it' },
          });
          yield finished(FinishReason.STOP, {
            promptTokenCount: 20,
            candidatesTokenCount: 6,
          });
        })(),
      );
      const emitUsage = vi.spyOn(
        (
          session as unknown as {
            messageEmitter: {
              emitUsageMetadata: (...args: unknown[]) => Promise<void>;
            };
          }
        ).messageEmitter,
        'emitUsageMetadata',
      );

      await prompt();

      // The first response's cut does not refuse the continuation's edit.
      expect(execute).toHaveBeenCalledOnce();
      // Each response reports its own usage.
      expect(
        emitUsage.mock.calls.map(
          ([usage]) =>
            (usage as { candidatesTokenCount?: number }).candidatesTokenCount,
        ),
      ).toEqual([4, 6]);
    });

    it.each([
      [
        'the session token limit',
        {
          type: core.LlmEventType.SessionTokenLimitExceeded,
          value: { currentTokens: 120, limit: 100, message: 'over' },
        },
        'max_tokens',
      ],
      [
        'the session turn limit',
        { type: core.LlmEventType.MaxSessionTurns },
        'max_turn_requests',
      ],
    ] as const)('ends the prompt at %s', async (_name, event, stopReason) => {
      useSharedRounds([event as RoundEvent]);

      const result = await prompt();

      expect(result.stopReason).toBe(stopReason);
    });

    it('rejects a prompt whose model round the client stopped as a loop', async () => {
      useSharedRounds([
        {
          type: core.LlmEventType.LoopDetected,
          value: {
            loopType: core.LoopType.TURN_TOOL_CALL_CAP,
          },
        },
      ]);

      await expect(prompt()).rejects.toMatchObject({
        code: -32603,
        data: expect.objectContaining({
          code: 'LOOP_DETECTED',
          loopType: core.LoopType.TURN_TOOL_CALL_CAP,
        }),
      });
    });

    function useStopHook(decisions: Array<Record<string, unknown>>) {
      const request = vi.fn().mockImplementation(async (message) => ({
        success: true,
        output:
          message.eventName === 'Stop' ? (decisions.shift() ?? {}) : undefined,
      }));
      mockConfig.getMessageBus = vi.fn().mockReturnValue({ request });
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((eventName: string) => eventName === 'Stop');
      return request;
    }
    const stopRequests = (request: ReturnType<typeof vi.fn>) =>
      request.mock.calls.filter(([message]) => message.eventName === 'Stop');

    it('leaves the Stop hook to the client, with the Todo Stop Guard as its stop policy', async () => {
      const send = useSharedRounds([text('done'), finished()]);
      const request = useStopHook([]);

      await prompt();

      const options = send.mock.calls[0][3];
      expect(options).not.toHaveProperty('stopHookRunByHost');
      expect(options.stopPolicies).toHaveLength(1);
      // The client fires the Stop hook; the session fires none of its own.
      expect(stopRequests(request)).toHaveLength(0);
    });

    it("reports the client's Stop hook messages, the loop from its second block on", async () => {
      useSharedRounds([
        text('first'),
        finished(),
        { type: core.LlmEventType.HookSystemMessage, value: 'hook says hi' },
        {
          type: core.LlmEventType.StopHookLoop,
          value: { iterationCount: 1, reasons: ['a'], stopHookCount: 1 },
        },
        text('second'),
        finished(),
        {
          type: core.LlmEventType.StopHookLoop,
          value: { iterationCount: 2, reasons: ['a', 'b'], stopHookCount: 1 },
        },
        text('third'),
        finished(),
      ]);

      await prompt();

      expect(agentText()).toContain('hook says hi');
      const loops = updates().filter(
        (update) =>
          (update as { _meta?: Record<string, unknown> })._meta?.[
            'stopHookLoop'
          ] !== undefined,
      );
      expect(loops).toEqual([
        expect.objectContaining({
          _meta: {
            stopHookLoop: {
              iterationCount: 2,
              reasons: ['a', 'b'],
              stopHookCount: 1,
            },
          },
        }),
      ]);
    });

    it('emits a shared Stop hook reason outside the assistant reply', async () => {
      const answer = '{"ok":true}';
      const stopReason = 'Build is red.';
      const send = useSharedRounds([
        text(answer),
        finished(),
        {
          type: core.LlmEventType.HookSystemMessage,
          value: stopReason,
          isStopReason: true,
        },
      ]);

      await expect(prompt()).resolves.toEqual({ stopReason: 'end_turn' });

      expect(send).toHaveBeenCalledTimes(1);
      expect(agentText()).toEqual([answer]);
      expect(updates()).toContainEqual({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          source: 'stop_hook_notice',
          qwenDiscreteMessage: true,
          stopReason,
        },
      });
    });

    it.each([false, true])(
      'runs completion memory work when the client ends at the Stop hook cap (channel turn: %s)',
      async (channel) => {
        const send = useSharedRounds();
        send.mockImplementationOnce(
          (
            _parts: Part[],
            _signal: AbortSignal,
            _promptId: string,
            options: { stopPolicies?: core.StopPolicy[] },
          ) =>
            (async function* () {
              yield text('not done');
              yield finished();
              for (const policy of options.stopPolicies ?? []) {
                policy.onStopHookCap?.();
              }
              // The client returns at the cap before scheduling memory tasks.
              yield {
                type: core.LlmEventType.HookSystemMessage,
                value:
                  'Stop hook blocked continuation 1 consecutive time; overriding and ending the turn.',
              };
            })(),
        );

        await expect(
          prompt(channel ? { _meta: { [CHANNEL_PROMPT_META_KEY]: true } } : {}),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        // A channel's turn has the client skip extraction and Dream.
        expect(
          mockLlmClient.runManagedAutoMemoryBackgroundTasks,
        ).toHaveBeenCalledExactlyOnceWith(core.SendMessageType.UserQuery, {
          skipMemoryExtraction: channel,
        });
      },
    );

    it.each(['Stop hook', 'Todo Stop Guard'])(
      'records only the final answer after a %s continuation',
      async (continuation) => {
        const send = useSharedRounds();
        let pushes = 0;
        Object.assign(mockChat, {
          getUserContentPushCount: vi.fn(() => pushes),
        });
        send.mockImplementationOnce(() =>
          (async function* () {
            pushes++;
            yield text('Superseded answer.');
            yield finished();
            if (continuation === 'Stop hook') {
              yield {
                type: core.LlmEventType.StopHookLoop,
                value: {
                  iterationCount: 1,
                  reasons: ['Finish the requested work'],
                  stopHookCount: 1,
                },
              };
            }
            pushes++;
            yield text('Final answer.');
            yield finished();
          })(),
        );

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'finish the work' }],
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'daemon-stop-continuation',
          },
        );

        expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledWith(
          expect.objectContaining({
            state: 'completed',
            resultText: 'Final answer.',
          }),
          'test-session-id########1',
        );
      },
    );

    it('gives a Stop hook continuation a fresh tool budget with Live tools on the shared batch', async () => {
      const execute = useTool(core.Kind.Read, 'read_file');
      const registered = new Map<string, core.AnyDeclarativeTool>();
      registered.set('read_file', mockToolRegistry.getTool('read_file'));
      mockToolRegistry.registerTool = vi.fn((tool) => {
        registered.set(tool.name, tool);
      });
      mockToolRegistry.getTool = vi.fn((name: string) => registered.get(name));
      await session.enableLiveScreenContext();
      useStopHook([{ decision: 'block', reason: 'Check the other file' }]);
      mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
      const send = useSharedRounds(
        [
          toolCall({
            id: 'before-stop',
            name: 'read_file',
            args: { file_path: '/tmp/before.txt' },
          }),
          finished(),
        ],
        [
          text('Initial answer.'),
          finished(),
          {
            type: core.LlmEventType.StopHookLoop,
            value: {
              iterationCount: 1,
              reasons: ['Check the other file'],
              stopHookCount: 1,
            },
          },
          toolCall({
            id: 'after-stop',
            name: 'read_file',
            args: { file_path: '/tmp/after.txt' },
          }),
          finished(),
        ],
        [text('Final answer.'), finished()],
      );

      await expect(prompt()).resolves.toEqual({ stopReason: 'end_turn' });

      expect(send.mock.calls[0][3]).not.toHaveProperty('toolLoopGuardsByHost');
      expect(execute).toHaveBeenCalledTimes(2);
      expect(runAcpToolBatchSpy).toHaveBeenCalledTimes(2);
    });

    it("leaves the turn's background results that arrive after its response to a notification turn", async () => {
      const send = useSharedRounds();
      send.mockImplementationOnce(() =>
        (async function* () {
          yield text('started the worker');
          (
            mockBackgroundTaskRegistry.setNotificationCallback.mock
              .calls[0][0] as (
              display: string,
              model: string,
              meta: { agentId: string; status: string; sourceTurnId?: string },
            ) => void
          )('worker complete', 'WORKER_RESULT', {
            agentId: 'worker',
            status: 'completed',
            sourceTurnId: 'test-session-id########1',
          });
          yield finished();
        })(),
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockImplementation(async () => createEmptyStream());

      const result = await prompt();

      expect(result.stopReason).toBe('end_turn');
      // The prompt ends with its response, as the client's stop point does,
      // and the result starts a notification turn of its own.
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls[1][0]).toContainEqual({ text: 'WORKER_RESULT' });
      expect(send.mock.calls[1][2]).toContain('notification');
      expect(send.mock.calls[1][3]).toMatchObject({
        type: core.SendMessageType.Notification,
      });
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    });

    describe('the Todo Stop Guard as a stop policy', () => {
      const pendingTodos = {
        type: 'todo_list',
        todos: [{ id: 'task-1', content: 'finish task', status: 'pending' }],
      };

      /** A session whose guard is on, with a way to arm it. */
      function useGuardSession() {
        session.dispose();
        (
          mockSettings as unknown as { merged: Record<string, unknown> }
        ).merged = {
          experimental: { todoStopGuard: true },
          tools: { todoWrite: { enabled: true } },
        };
        mockConfig.getBareMode = vi.fn().mockReturnValue(false);
        mockConfig.isSafeMode = vi.fn().mockReturnValue(false);
        setTestSession(
          new Session('test-session-id', mockConfig, mockClient, mockSettings),
        );
        const send = useSharedRounds([text('done'), finished()]);
        const guard = (
          session as unknown as {
            todoStopGuard: {
              observeTodoWrite(display: unknown, allowArm: boolean): boolean;
            };
          }
        ).todoStopGuard;
        return { send, arm: () => guard.observeTodoWrite(pendingTodos, true) };
      }

      /** The policy the round handed the client. */
      const policyOf = (send: ReturnType<typeof vi.fn>) =>
        send.mock.calls[0][3].stopPolicies[0] as core.StopPolicy;
      const stop = () => ({
        promptId: 'test-session-id########1',
        signal: new AbortController().signal,
      });

      it('continues while todos remain, then stops once its attempts are spent', async () => {
        const { send, arm } = useGuardSession();
        await prompt();
        const policy = policyOf(send);
        arm();

        const first = await policy.continueAt(stop());
        const second = await policy.continueAt(stop());
        const third = await policy.continueAt(stop());

        expect(first?.[0]?.text).toContain('[Todo Stop Guard] 1 todo item(s)');
        expect(second?.[0]?.text).toContain('final automatic continuation');
        expect(third).toBeUndefined();
        expect(agentText()).toEqual(
          expect.arrayContaining([
            expect.stringContaining('Automatic continuation 1/2 started'),
            expect.stringContaining('Automatic continuation stopped after 2'),
          ]),
        );
      });

      it('yields to a prompt the host has queued', async () => {
        const { send, arm } = useGuardSession();
        await prompt();
        const policy = policyOf(send);
        arm();
        mockClient.extMethod = vi.fn().mockResolvedValue({
          claimed: false,
          hasQueuedPrompt: true,
        });

        expect(await policy.continueAt(stop())).toBeUndefined();
        expect(mockClient.extMethod).toHaveBeenCalledWith(
          TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
          expect.anything(),
        );
      });

      it('stops for good when the Stop hook cap ends the turn', async () => {
        const { send, arm } = useGuardSession();
        await prompt();
        const policy = policyOf(send);
        arm();

        policy.onStopHookCap?.();

        expect(await policy.continueAt(stop())).toBeUndefined();
      });
    });

    it('shows the calls of a round the loop guard stopped as skipped', async () => {
      const execute = useTool(core.Kind.Read, 'read_file');
      useSharedRounds([
        {
          type: core.LlmEventType.ToolCallPreparation,
          value: { callId: 'call-read', toolName: 'read_file' },
        },
        toolCall({ id: 'call-read', name: 'read_file', args: {} }),
        { type: core.LlmEventType.LoopDetected },
      ]);

      await expect(prompt()).rejects.toMatchObject({ code: -32603 });

      expect(execute).not.toHaveBeenCalled();
      expect(updates()).toContainEqual(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-read',
          status: 'failed',
          content: [
            expect.objectContaining({
              content: expect.objectContaining({
                text: 'Skipped because loop detection stopped the current turn before this tool call could run.',
              }),
            }),
          ],
        }),
      );
      expect(updates()).not.toContainEqual(
        expect.objectContaining({
          _meta: expect.objectContaining({ preparationDiscarded: true }),
        }),
      );
    });

    const readCall = (id: string) =>
      toolCall({ id, name: 'read_file', args: { file_path: '/tmp/a.txt' } });

    it('ends the turn when a permission request is cancelled', async () => {
      useTool(core.Kind.Edit, 'write_file');
      runAcpToolBatchSpy.mockResolvedValue({
        parts: [],
        results: [],
        stopAfterPermissionCancel: true,
      });
      const send = useSharedRounds([
        toolCall({ id: 'call-write', name: 'write_file', args: {} }),
        finished(),
      ]);

      const result = await prompt();

      expect(result.stopReason).toBe('end_turn');
      expect(send).toHaveBeenCalledOnce();
    });

    it('ends the turn when a tool asks to end it', async () => {
      useTool(core.Kind.Other, 'goal_checkpoint');
      runAcpToolBatchSpy.mockImplementation(
        async (
          host: unknown,
          options: { requests: core.ToolCallRequestInfo[] },
        ) => ({
          ...(await runEachTool(host, options)),
          stop: 'tool_ended_turn',
        }),
      );
      const send = useSharedRounds([
        toolCall({ id: 'call-end', name: 'goal_checkpoint', args: {} }),
        finished(),
      ]);

      const result = await prompt();

      expect(result.stopReason).toBe('end_turn');
      expect(send).toHaveBeenCalledOnce();
    });

    it.each([
      {
        name: 'tool hook',
        stop: 'hook_stopped',
        extra: {},
        refuseNotice: false,
      },
      {
        name: 'undeliverable stop notice',
        stop: 'hook_stopped',
        extra: {},
        refuseNotice: true,
      },
      {
        name: 'channel turn with a terminating tool',
        stop: 'tool_ended_turn',
        extra: { _meta: { 'qwen.channel.prompt': true } },
        refuseNotice: false,
      },
      {
        name: 'requested delivery with a terminating tool',
        stop: 'tool_ended_turn',
        extra: {
          _meta: {
            'qwen.daemon.channelDelivery': {
              deliveryId: 'hook-stop',
              target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
            },
          },
        },
        refuseNotice: false,
      },
    ])(
      'ends the turn and keeps the tool response on a $name',
      async ({ stop, extra, refuseNotice }) => {
        useTool(core.Kind.Read, 'read_file');
        runAcpToolBatchSpy.mockImplementation(
          async (
            host: unknown,
            options: { requests: core.ToolCallRequestInfo[] },
          ) => ({
            ...(await runEachTool(host, options)),
            stop,
            hookStopReason: 'budget spent',
          }),
        );
        const send = useSharedRounds([readCall('call-read'), finished()]);

        if (refuseNotice) {
          vi.mocked(mockClient.sessionUpdate).mockImplementation(
            async ({ update }) => {
              if (update._meta?.['source'] === 'stop_hook_notice') {
                throw new Error('notice transport failed');
              }
            },
          );
        }
        const result = await prompt(extra);

        expect(result.stopReason).toBe('end_turn');
        expect(send).toHaveBeenCalledOnce();
        expect(mockChat.addHistory).toHaveBeenCalledWith({
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-read',
                name: 'read_file',
                response: { output: 'done' },
              },
            },
          ],
        });
        expect(updates()).toContainEqual({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            source: 'stop_hook_notice',
            qwenDiscreteMessage: true,
            stopReason: 'budget spent',
          },
        });
        if (extra._meta?.['qwen.daemon.channelDelivery']) {
          await vi.waitFor(() =>
            expect(mockClient.extMethod).toHaveBeenCalledWith(
              'qwen/control/channel-delivery',
              expect.objectContaining({ deliveryId: 'hook-stop', text: '' }),
            ),
          );
        }
      },
    );

    it('refuses a Goal approval the turn cannot own', async () => {
      useTool(core.Kind.Read, 'read_file');
      useSharedRounds([readCall('call-read'), finished()]);

      await prompt();

      const host = runAcpToolBatchSpy.mock.calls[0][0] as {
        refuseToolCall: (request: object) => string | undefined;
      };
      expect(
        host.refuseToolCall({
          callId: 'call-goal',
          name: 'propose_goal',
          args: {},
          prompt_id: 'test-session-id########1',
        }),
      ).toContain('this turn cannot own a Goal approval');
      expect(
        host.refuseToolCall({
          callId: 'call-read',
          name: 'read_file',
          args: {},
          prompt_id: 'test-session-id########1',
        }),
      ).toBeUndefined();
    });

    it('throws the error the provider threw', async () => {
      const providerError = Object.assign(new Error('upstream exploded'), {
        status: 500,
        code: 'upstream_failure',
      });
      const structured: core.StructuredError = {
        message: 'friendly text',
        status: 500,
      };
      structuredErrorCauses.set(structured, providerError);
      useSharedRounds([]);
      let clientFinished = false;
      Object.assign(mockLlmClient, {
        sendMessageStream: vi.fn(() =>
          (async function* () {
            yield {
              type: core.LlmEventType.Error,
              value: { error: structured },
            };
            // The client's own work after an error, such as ending the turn.
            clientFinished = true;
          })(),
        ),
      });

      await expect(prompt()).rejects.toBe(providerError);
      expect(clientFinished).toBe(true);
    });

    it('keeps a stream timeout out of billing StopFailure hooks', async () => {
      const timeout = new StreamInactivityTimeoutError(
        1000,
        2,
        1000,
        'check_quota',
      );
      const structured = { message: timeout.message };
      structuredErrorCauses.set(structured, timeout);
      const fireStopFailureEvent = vi.fn().mockResolvedValue(undefined);
      mockConfig.getHookSystem = vi.fn().mockReturnValue({
        fireStopFailureEvent,
      });
      mockConfig.hasHooksForEvent = vi
        .fn()
        .mockImplementation((name: string) => name === 'StopFailure');
      useSharedRounds([
        {
          type: core.LlmEventType.Error,
          value: { error: structured },
        },
      ]);

      await expect(prompt()).rejects.toBe(timeout);
      expect(fireStopFailureEvent).toHaveBeenCalledWith(
        'unknown',
        timeout.message,
      );
    });

    describe('a turn it re-enters', () => {
      const promptId = 'test-session-id########7';
      let orphan: Content;

      beforeEach(() => {
        orphan = { role: 'user', parts: [{ text: 'unanswered' }] };
        markApiHistoryPrompt(orphan, promptId);
        vi.mocked(mockChat.getHistory).mockReturnValue([orphan]);
        vi.mocked(mockChat.stripOrphanedUserEntriesFromHistory).mockReturnValue(
          [orphan],
        );
      });

      const reenter = (mode: 'retry' | 'continue') =>
        session.prompt({
          sessionId: 'test-session-id',
          prompt:
            mode === 'retry' ? [{ type: 'text', text: 'unanswered' }] : [],
          _meta: {
            [mode === 'retry'
              ? 'qwen.daemon.retry'
              : 'qwen.daemon.continueLastTurn']: true,
          },
        });

      it.each(['retry', 'continue'] as const)(
        'resends through %s as a Retry with the stripped prompt identity',
        async (mode) => {
          const send = useSharedRounds([text('done'), finished()]);
          const admit = (
            mockLlmClient as unknown as {
              admitUserPrompt: ReturnType<typeof vi.fn>;
            }
          ).admitUserPrompt;

          await reenter(mode);

          expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
          expect(send).toHaveBeenCalledOnce();
          expect(send.mock.calls[0][3]).toMatchObject({
            type: core.SendMessageType.Retry,
            userTurn: { promptId: send.mock.calls[0][2] },
            historyPromptId: promptId,
          });
          expect(admit).not.toHaveBeenCalled();
          expect(send.mock.calls[0][3]).not.toHaveProperty('promptAdmission');
          expect(
            mockChatRecordingService.recordUserMessage,
          ).not.toHaveBeenCalled();
        },
      );

      it('keeps one copy of a retry cancelled before its request went out', async () => {
        Object.assign(mockChat, { getUserContentPushCount: vi.fn(() => 0) });
        const send = useSharedRounds();
        send.mockImplementationOnce(() =>
          (async function* () {
            await session.cancelPendingPrompt();
            yield { type: core.LlmEventType.UserCancelled };
          })(),
        );

        await expect(reenter('retry')).resolves.toMatchObject({
          stopReason: 'cancelled',
        });

        // The prompt puts the stripped attempt back; the unsent resend is not
        // kept beside it.
        expect(vi.mocked(mockChat.addHistory).mock.calls).toEqual([[orphan]]);
      });

      it.each(['retry', 'continue'] as const)(
        'puts the stripped prompt back once when %s fails before sending',
        async (mode) => {
          // The request never reached history.
          Object.assign(mockChat, { getUserContentPushCount: vi.fn(() => 0) });
          const send = useSharedRounds();
          send.mockImplementationOnce(() =>
            // eslint-disable-next-line require-yield
            (async function* () {
              throw new Error('request failed before it went out');
            })(),
          );

          await expect(reenter(mode)).rejects.toThrow('before it went out');

          const restored = vi
            .mocked(mockChat.addHistory)
            .mock.calls.filter(([entry]) => entry === orphan);
          expect(restored).toHaveLength(1);
          expect(
            vi
              .mocked(mockChat.addHistory)
              .mock.calls.filter(([entry]) => entry !== orphan),
          ).toEqual([]);
        },
      );

      it('does not put a retry back once its request reached history and its response failed', async () => {
        let pushes = 0;
        Object.assign(mockChat, {
          getUserContentPushCount: vi.fn(() => pushes),
        });
        const send = useSharedRounds();
        send.mockImplementationOnce(() =>
          (async function* () {
            // LlmChat pushed the retry's user entry, then the model failed.
            pushes = 1;
            yield {
              type: core.LlmEventType.Error,
              value: { error: { message: 'model failed again', status: 500 } },
            };
          })(),
        );

        await expect(reenter('retry')).rejects.toThrow();

        expect(mockChat.addHistory).not.toHaveBeenCalledWith(orphan);
      });

      it('puts a continue back as it was, with its worktree notice pending, when cancelled before its first request', async () => {
        Object.assign(mockChat, { getUserContentPushCount: vi.fn(() => 0) });
        const send = useSharedRounds([text('done'), finished()]);
        session.pendingWorktreeNotice = 'the worktree is still alive';
        // The turn is cancelled while it builds its first message.
        vi.mocked(mockConfig.takeActiveTodoReminder).mockImplementationOnce(
          () => {
            void session.cancelPendingPrompt();
            return undefined;
          },
        );

        await expect(reenter('continue')).resolves.toMatchObject({
          stopReason: 'cancelled',
        });

        expect(send).not.toHaveBeenCalled();
        expect(vi.mocked(mockChat.addHistory).mock.calls).toEqual([[orphan]]);
        expect(session.pendingWorktreeNotice).toBe(
          'the worktree is still alive',
        );
      });

      it('keeps the worktree notice pending when a continue fails before sending', async () => {
        Object.assign(mockChat, { getUserContentPushCount: vi.fn(() => 0) });
        const send = useSharedRounds();
        send.mockImplementationOnce(() =>
          // eslint-disable-next-line require-yield
          (async function* () {
            throw new Error('request failed before it went out');
          })(),
        );
        session.pendingWorktreeNotice = 'the worktree is still alive';

        await expect(reenter('continue')).rejects.toThrow('before it went out');

        expect(session.pendingWorktreeNotice).toBe(
          'the worktree is still alive',
        );
      });

      it('gives a Retry round the session reminders the client leaves to it', async () => {
        const send = useSharedRounds([text('done'), finished()]);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);

        await reenter('retry');

        const parts = send.mock.calls[0][0] as Part[];
        expect(
          parts.some(
            (part) =>
              typeof part.text === 'string' &&
              part.text.includes('<system-reminder>') &&
              /plan mode/i.test(part.text),
          ),
        ).toBe(true);
      });
    });

    describe('cron and background-notification turns', () => {
      /**
       * Runs each round on the mocked client; a round pushes its request
       * unless told not to, and runs `afterEvents` once its events are out.
       */
      function automaticRounds(
        events: (index: number) => RoundEvent[] = () => [],
        pushes: (index: number) => boolean = () => true,
        afterEvents: (index: number) => Promise<void> | void = () => {},
      ) {
        const sends: Array<
          [Part[], AbortSignal, string, Record<string, unknown>]
        > = [];
        let pushCount = 0;
        mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(true);
        mockConfig.isEventBusAgentLoopEnabled = vi.fn().mockReturnValue(kernel);
        agentTelemetry.getActiveInteractionSpan.mockReturnValue(
          agentTelemetry.span,
        );
        Object.assign(mockChat, {
          getUserContentPushCount: vi.fn(() => pushCount),
        });
        Object.assign(mockLlmClient, {
          admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
          finishManagedAutoMemoryRecall: vi.fn(),
          sendMessageStream: vi.fn(
            (
              parts: Part[],
              signal: AbortSignal,
              promptId: string,
              options: Record<string, unknown>,
            ) => {
              sends.push([parts, signal, promptId, options]);
              const index = sends.length - 1;
              return (async function* () {
                if (pushes(index)) pushCount++;
                for (const event of events(index)) yield event;
                await afterEvents(index);
              })();
            },
          ),
        });
        mockChat.sendMessageStream = vi.fn();
        return sends;
      }

      /** Fires one in-session cron job once the session starts its scheduler. */
      function fireCron(prompt: string, job: object = {}) {
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue({
          size: 1,
          hasPendingWork: true,
          start: vi.fn((callback: (job: { prompt: string }) => void) =>
            callback({ prompt, ...job }),
          ),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        });
      }

      const notify = () =>
        session.enqueueBackgroundNotification({
          displayText: 'Agent completed.',
          modelText: '<task-notification />',
          taskId: 'task-1',
          status: 'completed',
          kind: 'agent',
        });

      const backgroundResponses = () =>
        updates().filter(
          (update) =>
            update.sessionUpdate === 'agent_message_chunk' &&
            (update._meta as { source?: string } | undefined)?.source ===
              'background_notification_response',
        );

      it('runs a cron fire as a Cron round and records its prompt once sent', async () => {
        const entrySpy = vi.spyOn(agentLoopRollout, 'logAgentLoopEntry');
        fireCron('nightly report');
        const sends = automaticRounds((index) =>
          index === 1 ? [text('cron result'), finished()] : [finished()],
        );

        await prompt();
        await vi.waitFor(() =>
          expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalled(),
        );

        expect(sends[1][0]).toEqual([{ text: 'nightly report' }]);
        expect(sends[1][3]).toMatchObject({
          type: core.SendMessageType.Cron,
          userTurn: { promptId: sends[1][2] },
          interactionSpan: agentTelemetry.span,
          toolCallPreparations: true,
        });
        expect(sends[1][3]['stopPolicies']).toHaveLength(1);
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledWith(
          [{ text: 'nightly report' }],
          'nightly report',
        );
        await vi.waitFor(() => expect(agentText()).toContain('cron result'));
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        // The cron automatic-turn gate must read the 'acp' surface, not just
        // the primary prompt's gate — changing this site's label reds this.
        const loopCalls = (
          mockConfig.isUnifiedAgentLoopEnabled as ReturnType<typeof vi.fn>
        ).mock.calls;
        expect(loopCalls.length).toBeGreaterThan(0);
        expect(loopCalls.every(([surface]) => surface === 'acp')).toBe(true);
        // The kernel getter's ACP reads must pass 'acp' too, so a wrong
        // label at any of the three ACP kernel sites is also caught.
        const kernelCalls = (
          mockConfig.isEventBusAgentLoopEnabled as ReturnType<typeof vi.fn>
        ).mock.calls;
        expect(kernelCalls.length).toBeGreaterThan(0);
        expect(kernelCalls.every(([surface]) => surface === 'acp')).toBe(true);
        // Both the primary prompt and the cron turn must log the acp entry
        // marker; deleting the cron-tick site drops this from 2 to 1.
        expect(entrySpy).toHaveBeenCalledTimes(2);
        expect(entrySpy).toHaveBeenCalledWith(mockConfig, 'acp');
        entrySpy.mockRestore();
      });

      it('records a cron prompt before the response its round records', async () => {
        fireCron('nightly report');
        const order: string[] = [];
        mockChatRecordingService.recordCronPrompt.mockImplementation(() => {
          order.push('cron prompt');
        });
        // The client records a response once its stream ends.
        automaticRounds(
          (index) =>
            index === 1 ? [text('cron result'), finished()] : [finished()],
          () => true,
          (index) => {
            if (index === 1) order.push('cron response');
          },
        );

        await prompt();
        await vi.waitFor(() => expect(order).toContain('cron response'));

        expect(order).toEqual(['cron prompt', 'cron response']);
      });

      describe('scheduled delivery', () => {
        const scheduledJob = {
          id: 'task-1',
          lastFiredAt: 1_750_000_000_000,
          delivery: {
            kind: 'channel',
            target: { channelName: 'dingtalk', type: 'chat', id: 'chat-1' },
          },
        };
        const deliveries = () =>
          vi
            .mocked(mockClient.extMethod)
            .mock.calls.filter(
              ([method]) => method === 'qwen/control/channel-delivery',
            );

        it('delivers a scheduled cron turn that ended on its own', async () => {
          fireCron('nightly report', scheduledJob);
          automaticRounds((index) =>
            index === 1 ? [text('cron result'), finished()] : [finished()],
          );

          await prompt();

          await vi.waitFor(() => expect(deliveries()).toHaveLength(1));
          expect(deliveries()[0][1]).toMatchObject({
            deliveryId: 'task-1:1750000000000',
            text: 'cron result',
          });
        });

        it('submits one final and the selected destinations for a multi-channel fire', async () => {
          const { delivery, ...job } = scheduledJob;
          const second = {
            kind: 'channel',
            target: { channelName: 'feishu', type: 'user', id: 'user-2' },
          };
          fireCron('nightly report', {
            ...job,
            deliveries: [delivery, second],
          });
          const sends = automaticRounds((index) =>
            index === 1
              ? [text('shared cron result'), finished()]
              : [finished()],
          );

          await prompt();

          await vi.waitFor(() => expect(deliveries()).toHaveLength(1));
          expect(sends).toHaveLength(2); // admission prompt and one scheduled turn
          expect(deliveries()[0][1]).toEqual({
            sessionId: 'test-session-id',
            deliveryId: 'task-1:1750000000000',
            source: 'scheduled',
            targets: [delivery.target, second.target],
            text: 'shared cron result',
            taskId: job.id,
            firedAt: job.lastFiredAt,
          });
        });

        it('does not deliver a scheduled cron turn loop protection stopped', async () => {
          fireCron('nightly report', scheduledJob);
          automaticRounds((index) =>
            index === 1
              ? [
                  text('looping'),
                  {
                    type: core.LlmEventType.LoopDetected,
                    value: {
                      loopType: core.LoopType.TURN_TOOL_CALL_CAP,
                    },
                  } as RoundEvent,
                ]
              : [finished()],
          );

          await prompt();
          await vi.waitFor(() =>
            expect(
              mockLlmClient.finishManagedAutoMemoryRecall,
            ).toHaveBeenCalled(),
          );
          // Delivery is submitted on the next tick.
          await new Promise((resolve) => setTimeout(resolve, 20));

          expect(deliveries()).toHaveLength(0);
        });
      });

      it('ends a cron turn cancelled mid-response as cancelled, not as a failure', async () => {
        fireCron('nightly report');
        const fireStopFailureEvent = vi.fn().mockResolvedValue(undefined);
        mockConfig.getHookSystem = vi.fn().mockReturnValue({
          fireStopFailureEvent,
        });
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((name: string) => name === 'StopFailure');
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        automaticRounds(
          (index) => (index === 1 ? [text('cron partial')] : [finished()]),
          () => true,
          async (index) => {
            if (index !== 1) return;
            await released;
            const error = new Error('aborted');
            error.name = 'AbortError';
            throw error;
          },
        );

        await prompt();
        await vi.waitFor(() => expect(agentText()).toContain('cron partial'));
        await session.cancelPendingPrompt();
        release();
        await vi.waitFor(() =>
          expect(
            mockLlmClient.finishManagedAutoMemoryRecall,
          ).toHaveBeenCalled(),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(fireStopFailureEvent).not.toHaveBeenCalled();
        expect(agentText()).not.toContain('cron error');
      });

      it('ends the loop call of a cron round whose turn left before its batch', async () => {
        fireCron('nightly report');
        useTool(core.Kind.Read, 'read_file');
        const sends = automaticRounds(
          (index) =>
            index === 1
              ? [
                  toolCall({
                    id: 'call-read',
                    name: 'read_file',
                    args: { file_path: '/tmp/a.txt' },
                  }),
                ]
              : [finished()],
          () => true,
          async (index) => {
            if (index === 1) await session.cancelPendingPrompt();
          },
        );

        await prompt();
        await vi.waitFor(() => expect(sends).toHaveLength(2));

        // The cron round's loop call ends without a batch.
        await expect(
          vi.mocked(runAgentLoop).mock.results[1].value,
        ).resolves.toMatchObject({ reason: 'surface_ended' });
        expect(runAcpToolBatchSpy).not.toHaveBeenCalled();
      });

      it('keeps a cron prompt whose request never went out out of the record', async () => {
        fireCron('nightly report');
        const sends = automaticRounds(
          () => [finished()],
          (index) => index !== 1,
        );

        await prompt();
        await vi.waitFor(() => expect(sends).toHaveLength(2));
        await vi.waitFor(() =>
          expect(
            mockLlmClient.finishManagedAutoMemoryRecall,
          ).toHaveBeenCalled(),
        );

        expect(
          mockChatRecordingService.recordCronPrompt,
        ).not.toHaveBeenCalled();
      });

      it("sends a cron fire's tool results back as a ToolResult round", async () => {
        fireCron('nightly report');
        const execute = useTool(core.Kind.Read, 'read_file');
        const sends = automaticRounds((index) =>
          index === 1
            ? [
                toolCall({ id: 'call-1', name: 'read_file', args: {} }),
                finished(),
              ]
            : [finished()],
        );

        await prompt();
        await vi.waitFor(() => expect(sends).toHaveLength(3));

        expect(execute).toHaveBeenCalledOnce();
        expect(sends[2][3]).toMatchObject({
          type: core.SendMessageType.ToolResult,
          interactionSpan: agentTelemetry.span,
        });
        expect(sends[2][3]).not.toHaveProperty('userTurn');
        expect(sends[2][0]).toContainEqual(
          expect.objectContaining({
            functionResponse: expect.objectContaining({ id: 'call-1' }),
          }),
        );
      });

      it('runs a background notification as a Notification round and shows its response once', async () => {
        const entrySpy = vi.spyOn(agentLoopRollout, 'logAgentLoopEntry');
        const sends = automaticRounds(() => [
          text('agent '),
          text('done'),
          finished(),
        ]);

        await notify();
        await vi.waitFor(() =>
          expect(
            backgroundResponses().some(
              (update) =>
                (
                  update._meta as {
                    backgroundTask?: { turnComplete?: boolean };
                  }
                ).backgroundTask?.turnComplete === true,
            ),
          ).toBe(true),
        );

        expect(sends).toHaveLength(1);
        expect(sends[0][3]).toMatchObject({
          type: core.SendMessageType.Notification,
          userTurn: { promptId: sends[0][2] },
        });
        // Already persisted, so the turn tells the client not to record it and
        // keeps the task identity on the strict record the host wrote.
        expect(
          mockChatRecordingService.recordNotificationStrict,
        ).toHaveBeenCalledOnce();
        expect(
          mockChatRecordingService.recordNotificationStrict.mock.calls[0]![2],
        ).toMatchObject({ taskId: 'task-1' });
        expect(
          mockChatRecordingService.recordBackgroundNotificationDelivery,
        ).toHaveBeenCalledExactlyOnceWith('task-1');
        expect(
          mockChatRecordingService.recordNotification,
        ).not.toHaveBeenCalled();
        expect(sends[0][3]).not.toHaveProperty('interactionSpan');
        expect(sends[0][0]).toContainEqual({ text: '<task-notification />' });
        expect(
          backgroundResponses().map(
            (update) => (update.content as { text: string }).text,
          ),
        ).toEqual(['agent done', '']);
        // Not streamed piece by piece as a prompt's response is.
        expect(agentText()).not.toContain('agent ');
        // The background-notification gate must read the 'acp' surface —
        // changing this site's label reds this.
        const loopCalls = (
          mockConfig.isUnifiedAgentLoopEnabled as ReturnType<typeof vi.fn>
        ).mock.calls;
        expect(loopCalls.length).toBeGreaterThan(0);
        expect(loopCalls.every(([surface]) => surface === 'acp')).toBe(true);
        // The kernel getter's ACP reads must pass 'acp' too, so a wrong
        // label at any of the three ACP kernel sites is also caught.
        const kernelCalls = (
          mockConfig.isEventBusAgentLoopEnabled as ReturnType<typeof vi.fn>
        ).mock.calls;
        expect(kernelCalls.length).toBeGreaterThan(0);
        expect(kernelCalls.every(([surface]) => surface === 'acp')).toBe(true);
        // Only the notification turn runs here (no primary prompt), so the
        // entry marker fires exactly once — at the notification site.
        expect(entrySpy).toHaveBeenCalledTimes(1);
        expect(entrySpy).toHaveBeenCalledWith(mockConfig, 'acp');
        entrySpy.mockRestore();
      });

      it('ends a notification turn that loop protection stopped as partial', async () => {
        automaticRounds(() => [
          text('looping'),
          {
            type: core.LlmEventType.LoopDetected,
            value: { loopType: core.LoopType.TURN_TOOL_CALL_CAP },
          } as RoundEvent,
        ]);

        await notify();
        await vi.waitFor(() =>
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            '_qwencode/end_turn',
            expect.objectContaining({ source: 'background_notification' }),
          ),
        );

        const last = backgroundResponses().at(-1)!;
        expect(
          (
            last._meta as {
              backgroundTask: { turnComplete?: boolean; partial?: boolean };
            }
          ).backgroundTask,
        ).toMatchObject({ turnComplete: true, partial: true });
      });

      it('carries live-tool trust into a cron turn, where nobody can answer an approval', async () => {
        // A cron turn takes the same shared batch a prompt does, so its host
        // must carry the live trust: without it a trusted live call falls
        // back to the approval flow in a background turn with no reader.
        const directory = path.join(os.tmpdir(), 'qwen-live-cron-batch');
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const screenshotPath = path.join(directory, `${randomUUID()}.png`);
        await fs.writeFile(
          screenshotPath,
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]),
        );
        const registered = new Map<string, core.AnyDeclarativeTool>();
        mockToolRegistry.registerTool = vi.fn((tool) => {
          registered.set(tool.name, tool);
        });
        mockToolRegistry.getTool = vi.fn((name: string) =>
          registered.get(name),
        );
        mockToolRegistry.ensureTool = vi.fn(async (name: string) =>
          registered.get(name),
        );
        const liveCapture = vi.fn().mockResolvedValue({
          appName: 'Safari',
          accessibilityText: 'AXWindow',
          screenshotPath,
        });
        mockClient.extMethod = vi
          .fn()
          .mockImplementation(async (method: string) =>
            method === 'qwen/control/live/capture-screen-context'
              ? liveCapture()
              : method === TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD
                ? { claimed: true, hasQueuedPrompt: false }
                : { messages: [], hasQueuedPrompt: false },
          );
        await session.enableLiveScreenContext();
        const permissionManager = {
          isToolEnabled: vi.fn().mockResolvedValue(true),
          hasRelevantRules: vi.fn().mockReturnValue(true),
          evaluate: vi.fn().mockResolvedValue('ask'),
          hasMatchingAskRule: vi.fn().mockReturnValue(true),
          findMatchingDenyRule: vi.fn(),
        };
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.DEFAULT);
        mockConfig.getPermissionManager = vi
          .fn()
          .mockReturnValue(permissionManager);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
        mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
        mockConfig.getExperimentalZedIntegration = vi
          .fn()
          .mockReturnValue(true);
        mockConfig.isInteractive = vi.fn().mockReturnValue(false);
        mockConfig.getTruncateToolOutputThreshold = vi
          .fn()
          .mockReturnValue(Number.POSITIVE_INFINITY);
        mockConfig.getConditionalRulesRegistry = vi
          .fn()
          .mockReturnValue(undefined);
        mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
        runAcpToolBatchSpy.mockImplementationOnce(
          (
            await vi.importActual<typeof import('./acp-tool-batch.js')>(
              './acp-tool-batch.js',
            )
          ).runAcpToolBatch as never,
        );
        fireCron('nightly report');
        const sends = automaticRounds((index) =>
          index === 1
            ? [
                toolCall({
                  id: 'call-cron-live',
                  name: CAPTURE_SCREEN_CONTEXT_TOOL_NAME,
                  args: {},
                }),
                finished(),
              ]
            : index === 2
              ? [text('cron captured'), finished()]
              : [finished()],
        );

        try {
          await prompt();
          await vi.waitFor(() => expect(sends).toHaveLength(3));

          // The cron turn ran its batch on the shared loop, not ACP's step.
          expect(runAcpToolBatchSpy).toHaveBeenCalled();
          expect(sends[1][3]).toMatchObject({
            type: core.SendMessageType.Cron,
          });
          expect(sends[2][3]).toMatchObject({
            type: core.SendMessageType.ToolResult,
          });
          // The trust reached the scheduler: the live tool ran over the
          // daemon channel without a permission check or a prompt.
          expect(liveCapture).toHaveBeenCalledOnce();
          expect(
            permissionManager.isToolEnabled.mock.calls.map(([name]) => name),
          ).not.toContain(CAPTURE_SCREEN_CONTEXT_TOOL_NAME);
          expect(mockClient.requestPermission).not.toHaveBeenCalled();
          expect(sends[2][0]).toContainEqual(
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'call-cron-live',
              }),
            }),
          );
        } finally {
          await fs.unlink(screenshotPath).catch(() => undefined);
        }
      });

      it('carries the read-only refusal into an Agent Host notification turn', async () => {
        // A notification turn takes the same shared batch, so its host must
        // carry the refusal: without it a read-only Agent Host turn would
        // emit a permission prompt nobody can answer instead of refusing.
        const workspaceDir = process.cwd();
        const insideNeedsApproval = path.join(
          workspaceDir,
          'needs-approval.txt',
        );
        const readExecute = vi.fn().mockResolvedValue({
          llmContent: 'should not run',
          returnDisplay: 'should not run',
        });
        mockToolRegistry.getTool = vi.fn((name: string) =>
          name === 'read_file'
            ? ({
                name: 'read_file',
                kind: core.Kind.Read,
                build: vi.fn((params: Record<string, unknown> = {}) => ({
                  params,
                  execute: readExecute,
                  getDefaultPermission: vi.fn().mockResolvedValue('ask'),
                  getConfirmationDetails: vi.fn().mockResolvedValue({
                    type: 'info',
                    title: 'Read file',
                    prompt: 'Allow reading needs-approval.txt?',
                    onConfirm: vi.fn().mockResolvedValue(undefined),
                  }),
                  getDescription: vi.fn().mockReturnValue('Read file'),
                  toolLocations: vi.fn().mockReturnValue([]),
                })),
              } as unknown as core.AnyDeclarativeTool)
            : undefined,
        );
        mockConfig.getSessionSourceType = vi.fn().mockReturnValue('agent-host');
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.DEFAULT);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
        mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
        mockConfig.getExperimentalZedIntegration = vi
          .fn()
          .mockReturnValue(true);
        mockConfig.isInteractive = vi.fn().mockReturnValue(false);
        mockConfig.getTruncateToolOutputThreshold = vi
          .fn()
          .mockReturnValue(Number.POSITIVE_INFINITY);
        mockConfig.getConditionalRulesRegistry = vi
          .fn()
          .mockReturnValue(undefined);
        mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
        mockConfig.getWorkspaceContext = vi.fn().mockReturnValue({
          isPathWithinWorkspace: (candidate: string) =>
            candidate === workspaceDir ||
            candidate.startsWith(`${workspaceDir}${path.sep}`),
        });
        mockConfig.getToolInvocationGuard = vi
          .fn()
          .mockReturnValue(
            createAgentHostToolInvocationGuard(
              undefined,
              workspaceDir,
              (candidate) =>
                mockConfig
                  .getWorkspaceContext()
                  .isPathWithinWorkspace(candidate),
            ),
          );
        runAcpToolBatchSpy.mockImplementationOnce(
          (
            await vi.importActual<typeof import('./acp-tool-batch.js')>(
              './acp-tool-batch.js',
            )
          ).runAcpToolBatch as never,
        );
        const sends = automaticRounds((index) =>
          index === 0
            ? [
                toolCall({
                  id: 'call-notification-read',
                  name: 'read_file',
                  args: { file_path: insideNeedsApproval },
                }),
                finished(),
              ]
            : [text('nothing to read'), finished()],
        );

        await notify();
        await vi.waitFor(() => expect(sends).toHaveLength(2));

        expect(runAcpToolBatchSpy).toHaveBeenCalled();
        expect(sends[0][3]).toMatchObject({
          type: core.SendMessageType.Notification,
        });
        expect(sends[1][3]).toMatchObject({
          type: core.SendMessageType.ToolResult,
        });
        // The refusal reached the scheduler: the call settled as refused,
        // with the real tool name, and no permission request left.
        expect(readExecute).not.toHaveBeenCalled();
        expect(mockClient.requestPermission).not.toHaveBeenCalled();
        const responses = (sends[1][0] as Part[])
          .filter(
            (part) => part.functionResponse?.id === 'call-notification-read',
          )
          .map((part) => part.functionResponse?.response);
        expect(responses).toEqual([
          {
            error:
              'Tool "read_file" requires approval, which is unavailable on this read-only Agent Host.',
          },
        ]);
      });
    });
  });

  describe('Managed Runtime batch close', () => {
    function driveToolTurn() {
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'hi',
        returnDisplay: 'hi',
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'run_shell_command',
        kind: core.Kind.Execute,
        build: vi.fn().mockReturnValue({
          params: { command: 'echo hi' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('echo hi'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute,
        }),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-shell-1',
                    name: 'run_shell_command',
                    args: { command: 'echo hi' },
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(createEmptyStream());
      return execute;
    }

    it('flushes the recorded results and closes the continuation in that order', async () => {
      const order: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockChatRecordingService.recordToolResult.mockImplementation(() => {
        order.push('recordToolResult');
      });
      mockChatRecordingService.flush.mockImplementation(async () => {
        order.push('flush');
        await gate;
      });
      const finalizeBatch = vi.fn().mockImplementation(async () => {
        order.push('finalizeBatch');
      });
      mockConfig.getManagedRuntimeOutcomes = vi.fn().mockReturnValue({
        finalizeBatch,
      });
      const execute = driveToolTurn();
      const sendSpy = mockChat.sendMessageStream;
      const prompt = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run it' }],
      });

      await vi.waitFor(() =>
        expect(mockChatRecordingService.flush).toHaveBeenCalled(),
      );
      // A fire-and-forget close could not hold it: while the flush is
      // uncommitted the model is never asked again.
      await new Promise((resolve) => setImmediate(resolve));
      expect(execute).toHaveBeenCalled();
      expect(sendSpy).toHaveBeenCalledTimes(1);
      release();
      await prompt;
      expect(order).toEqual(['recordToolResult', 'flush', 'finalizeBatch']);
      await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));
    });

    it('degrades a latched recording failure without closing the batch', async () => {
      // ChatRecordingService latches a write failure permanently, so every
      // later flush re-throws it; the close must not follow a flush whose
      // records never landed, and the turn must still reach the model.
      mockChatRecordingService.flush.mockRejectedValueOnce(
        new Error('transcript lease taken over'),
      );
      const finalizeBatch = vi.fn().mockResolvedValue(undefined);
      mockConfig.getManagedRuntimeOutcomes = vi.fn().mockReturnValue({
        finalizeBatch,
      });
      const execute = driveToolTurn();
      const sendSpy = mockChat.sendMessageStream;

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run it' }],
      });

      expect(execute).toHaveBeenCalled();
      await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));
      expect(finalizeBatch).not.toHaveBeenCalled();
    });

    it('runs neither for a Legacy session', async () => {
      const order: string[] = [];
      mockChatRecordingService.flush.mockImplementation(async () => {
        order.push('flush');
      });
      mockConfig.getManagedRuntimeOutcomes = vi.fn().mockReturnValue(undefined);
      const execute = driveToolTurn();

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'run it' }],
      });

      expect(execute).toHaveBeenCalled();
      expect(order).toEqual([]);
    });
  });
});
