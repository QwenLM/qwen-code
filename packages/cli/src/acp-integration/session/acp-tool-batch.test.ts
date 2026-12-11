/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Config,
  LlmClient,
  ToolCallRequestInfo,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { AgentEventType } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { MockTool } from '@qwen-code/qwen-code-core/test-utils/mock-tool.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { CANCEL_SETTLEMENT_CAP_MS } from '@qwen-code/qwen-code-core/event-bus/conversation.js';
import type {
  AgentLoopToolExecutor,
  AgentLoopToolResult,
  ToolBatchResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import {
  startSharedLoopRound,
  type SharedLoopBatch,
} from '../../ui/hooks/shared-loop-round.js';
import {
  deferredToolUpdateContext,
  runAcpToolBatch,
  type AcpToolBatchHost,
} from './acp-tool-batch.js';
import { ToolCallEmitter } from './emitters/tool-call-emitter.js';

// The emitter's own predicate: a hand-listed copy would only pin the mock.
const machineTitleEmitter = new ToolCallEmitter({
  sessionId: 'session',
  sendUpdate: vi.fn(),
});

type SchedulerOptions = {
  onToolCallsUpdate: (calls: unknown[]) => void;
  outputUpdateHandler: (callId: string, chunk: unknown) => void;
  onToolExecutionStarted: (callId: string, startedAt: number) => void;
  onToolExecutionSettled: (
    callId: string,
    status: string,
    durationMs: number,
  ) => void;
  onManagedToolExecutionSettled?: (callId: string) => void;
  isTrustedTool?: (tool: unknown) => boolean;
  readOnlyRefusalMessage?: string;
};

const batch = vi.hoisted(() => ({
  useRealExecutor: false,
  options: undefined as unknown as SchedulerOptions,
  run: undefined as unknown as (
    shared: SharedLoopBatch,
  ) => Promise<ToolBatchResult>,
  execute: undefined as AgentLoopToolExecutor['run'] | undefined,
}));

vi.mock(
  '@qwen-code/qwen-code-core/core/agent-loop.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/core/agent-loop.js')
      >();
    return {
      ...actual,
      createSchedulerExecutor: (config: Config, options: SchedulerOptions) => {
        if (batch.useRealExecutor) {
          return actual.createSchedulerExecutor(config, options);
        }
        batch.options = options;
        return { run: batch.execute };
      },
    };
  },
);

/** The loop call of the batch's round, which runs what it is handed. */
const loop = { runBatch: (shared: SharedLoopBatch) => batch.run(shared) };

const read: ToolCallRequestInfo = {
  callId: 'call_read',
  name: 'read_file',
  args: { file_path: 'a.txt' },
  isClientInitiated: false,
  prompt_id: 'prompt',
};
const write: ToolCallRequestInfo = {
  callId: 'call_write',
  name: 'write_file',
  args: { file_path: 'a.txt', content: 'x' },
  isClientInitiated: false,
  prompt_id: 'prompt',
};
const invocation = {
  getDescription: () => 'Writing to a.txt',
  toolLocations: () => [],
};
const shell: ToolCallRequestInfo = {
  callId: 'call_shell',
  name: 'run_shell_command',
  args: { command: 'npm test', timeout: 60000 },
  isClientInitiated: false,
  prompt_id: 'prompt',
};
const shellInvocation = {
  getDescription: () => 'npm test [timeout: 60000ms]',
  toolLocations: () => [],
};
const execDetails = (onConfirm = vi.fn().mockResolvedValue(undefined)) => ({
  type: 'exec' as const,
  title: 'Shell',
  command: 'npm test',
  rootCommand: 'npm',
  onConfirm,
});
const editDetails = (onConfirm = vi.fn().mockResolvedValue(undefined)) => ({
  type: 'edit' as const,
  title: 'Edit',
  fileName: 'a.txt',
  filePath: 'a.txt',
  fileDiff: '',
  originalContent: '',
  newContent: 'x',
  onConfirm,
});
const response = (
  request: ToolCallRequestInfo,
  fields: Record<string, unknown> = {},
) => ({
  callId: request.callId,
  responseParts: [
    {
      functionResponse: {
        id: request.callId,
        name: request.name,
        response: { output: 'ok' },
      },
    },
  ],
  resultDisplay: 'ok',
  error: undefined,
  errorType: undefined,
  executionStatus: 'success',
  ...fields,
});
const executed = (
  request: ToolCallRequestInfo,
  status = 'success',
): AgentLoopToolResult =>
  ({
    request,
    executionRequest: request,
    response: response(request),
    status,
    origin: 'executed',
  }) as AgentLoopToolResult;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('runAcpToolBatch', () => {
  let log: Array<[string, unknown]>;
  let host: AcpToolBatchHost;
  let requestPermission: ReturnType<typeof vi.fn>;
  const isEventBusAgentLoopEnabled = vi.fn();
  const getToolOutputBatchBudget = vi.fn();
  const recordToolResult = vi.fn();
  const recordCompletedToolCall = vi.fn();

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    'records interrupted question results (deadline=%s, preserve=%s)',
    async (deadline, preserve) => {
      const question: ToolCallRequestInfo = {
        ...read,
        name: 'ask_user_question',
        args: {
          questions: [
            {
              header: 'Approach',
              question: 'Which approach?',
              options: [
                { label: 'Polling', description: 'Poll the API' },
                { label: 'Webhook', description: 'Use a webhook' },
              ],
            },
          ],
        },
      };
      const recorded = vi.fn();
      batch.run = async (shared) => {
        shared.onToolResult(executed(question, 'cancelled'));
        return {
          parts: [],
          stop: 'cancelled',
          ...(!deadline
            ? {
                responses: [
                  { callId: question.callId, parts: [], record: recorded },
                ],
              }
            : {}),
        };
      };
      await runAcpToolBatch(host, {
        requests: [question],
        loop,
        signal: AbortSignal.abort('qwen:prompt-interrupted'),
        duplicates: { handled: new Map(), responded: new Set() },
        preserveInterruptedQuestion: () => preserve,
      });
      expect(recordToolResult).toHaveBeenCalledTimes(
        deadline && !preserve ? 1 : 0,
      );
      expect(recorded).toHaveBeenCalledTimes(!deadline && !preserve ? 1 : 0);
    },
  );

  it.each([
    ['direct decline control', undefined, false, true],
    ['direct decline then interrupt', undefined, true, true],
    ['Serve voter decline then interrupt', 'agent_cancelled', true, true],
    [
      'decline interrupted during confirmation',
      'agent_cancelled',
      true,
      true,
      true,
    ],
    [
      'sibling batch decline then interrupt',
      'agent_cancelled',
      true,
      true,
      false,
      2,
    ],
    ['unattended timeout then interrupt', 'timeout', true, false],
    ['unattended close then interrupt', 'session_closed', true, false],
    ['unattended close before abort', 'session_closed', false, false],
  ])(
    '%s retains the question decision before deferred recording',
    async (
      _name,
      cancelReason,
      interrupt,
      recordsDecline,
      duringConfirmation = false,
      questionCount = 1,
    ) => {
      const question: ToolCallRequestInfo = {
        ...read,
        name: 'ask_user_question',
        args: {
          questions: [
            {
              header: 'Approach',
              question: 'Which approach?',
              options: [
                { label: 'Polling', description: 'Poll the API' },
                { label: 'Webhook', description: 'Use a webhook' },
              ],
            },
          ],
        },
      };
      const questions = Array.from({ length: questionCount }, (_, i) => ({
        ...question,
        callId: i === 0 ? question.callId : `call_question_${i}`,
      }));
      requestPermission.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        ...(cancelReason
          ? { _meta: { 'qwen.daemon.permissionCancelReason': cancelReason } }
          : {}),
      });
      const confirmed = deferred<void>();
      const onConfirm = vi.fn(async () => {
        if (duringConfirmation) {
          emitting.resolve();
          await release.promise;
        }
        confirmed.resolve();
      });
      batch.execute = async () => {
        batch.options.onToolCallsUpdate([
          {
            status: 'awaiting_approval',
            request: question,
            tool: { kind: 'think' },
            invocation,
            confirmationDetails: {
              type: 'ask_user_question',
              title: 'Choose an approach',
              questions: question.args['questions'],
              onConfirm,
            },
          },
        ]);
        await confirmed.promise;
        const cancelled = questions.map(
          (request): AgentLoopToolResult => ({
            ...executed(request, 'cancelled'),
            response: {
              ...executed(request, 'cancelled').response,
              executionStatus: 'not_started',
              responseParts: [
                {
                  functionResponse: {
                    id: request.callId,
                    name: request.name,
                    response: { error: 'Question declined.' },
                  },
                },
              ],
            },
          }),
        );
        batch.options.onToolCallsUpdate(cancelled);
        return cancelled;
      };
      const emitting = deferred<void>();
      const release = deferred<void>();
      host.toolCallEmitter.emitError = vi.fn(async () => {
        emitting.resolve();
        await release.promise;
      });
      const abort = new AbortController();
      const client = {
        async *sendMessageStream() {
          for (const request of questions) {
            yield { type: LlmEventType.ToolCallRequest, value: request };
          }
        },
        recordCompletedToolCall,
      } as unknown as LlmClient;
      const round = startSharedLoopRound(
        client,
        {
          parts: [{ text: 'choose an approach' }],
          promptId: 'prompt',
          options: { type: SendMessageType.UserQuery },
        },
        {
          config: host.ctx.config,
          signal: abort.signal,
          deferRecording: true,
          useEventBus: false,
          onModelEvent: () => {},
        },
      );
      await round.model;
      const result = runAcpToolBatch(host, {
        requests: questions,
        loop: round,
        signal: abort.signal,
        preserveInterruptedQuestion: (sessionClosed: boolean) =>
          sessionClosed || abort.signal.aborted,
        duplicates: { handled: new Map(), responded: new Set() },
      });
      try {
        await emitting.promise;
        expect(onConfirm).toHaveBeenCalledOnce();
        expect(onConfirm).toHaveBeenCalledWith(
          ToolConfirmationOutcome.Cancel,
          expect.anything(),
        );
        if (interrupt) abort.abort('qwen:prompt-interrupted');
      } finally {
        release.resolve();
      }
      expect((await result).stopAfterPermissionCancel).toBe(true);
      expect(recordToolResult).toHaveBeenCalledTimes(
        recordsDecline ? questionCount : 0,
      );
      if (recordsDecline) {
        expect(
          recordToolResult.mock.calls.flatMap((call) =>
            (call[0] as Array<{ functionResponse?: { id?: string } }>).flatMap(
              (part) => part.functionResponse?.id ?? [],
            ),
          ),
        ).toEqual(questions.map((request) => request.callId));
        expect(recordToolResult.mock.calls[0]?.[0]).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: question.callId,
                response: { error: 'Question declined.' },
              }),
            }),
          ]),
        );
      }
    },
  );

  beforeEach(() => {
    batch.useRealExecutor = false;
    batch.execute = undefined;
    recordToolResult.mockClear();
    recordCompletedToolCall.mockClear();
    isEventBusAgentLoopEnabled.mockReturnValue(false);
    getToolOutputBatchBudget.mockReturnValue(Number.POSITIVE_INFINITY);
    log = [];
    const record =
      (name: string, result?: unknown) =>
      async (...args: unknown[]) => {
        log.push([name, args.length === 1 ? args[0] : args]);
        return result;
      };
    requestPermission = vi.fn().mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    const config = {
      getSessionId: () => 'session',
      getChatRecordingService: () => ({ recordToolResult }),
      getApprovalMode: () => 'default',
      setApprovalMode: vi.fn(),
      getLlmClient: () => ({ recordCompletedToolCall }),
      isEventBusAgentLoopEnabled,
      getToolRegistry: () => ({ getTool: () => undefined }),
      getToolOutputBatchBudget,
    };
    host = {
      ctx: { sessionId: 'session', config, sendUpdate: vi.fn() },
      client: {},
      toolCallEmitter: {
        emitStart: record('start', true),
        emitResult: record('result'),
        emitError: record('error'),
        emitLifecycle: record('lifecycle'),
        mapToolKind: () => 'edit',
        isMachineTitleTool: (name: string, args?: Record<string, unknown>) =>
          machineTitleEmitter.isMachineTitleTool(name, args),
      },
      messageEmitter: { emitAgentMessage: record('message') },
      sendUpdate: record('update'),
      requestPermission: async (...args: unknown[]) => {
        log.push(['permission', args[0]]);
        return requestPermission(...args);
      },
      sendModeUpdate: record('mode'),
      onPlanModeEntered: vi.fn(),
      todoPlanApproval: () => undefined,
      isTodoPlanApprovalStale: () => false,
      onTodoWriteSettled: vi.fn(),
      continueRelatedAgent: () => undefined,
      sendTerminalSequence: vi.fn(),
      refuseToolCall: () => undefined,
    } as unknown as AcpToolBatchHost;
  });

  const events = () =>
    log.map(([name, value]) => [
      name,
      name === 'lifecycle'
        ? (value as { phase: string }).phase
        : name === 'start'
          ? (value as { status: string }).status
          : name === 'result'
            ? (value as { success: boolean }).success
            : undefined,
    ]);

  async function runOnKernel(
    requests: ToolCallRequestInfo[],
    signal: AbortSignal,
  ) {
    isEventBusAgentLoopEnabled.mockReturnValue(true);
    const client = {
      async *sendMessageStream() {
        for (const request of requests) {
          yield { type: LlmEventType.ToolCallRequest, value: request };
        }
      },
      recordCompletedToolCall,
    } as unknown as LlmClient;
    const round = startSharedLoopRound(
      client,
      {
        parts: [{ text: 'test' }],
        promptId: 'prompt',
        options: { type: SendMessageType.UserQuery },
      },
      {
        config: host.ctx.config,
        signal,
        deferRecording: false,
        useEventBus: true,
        onModelEvent: () => {},
      },
    );
    await round.model;
    return runAcpToolBatch(host, {
      requests,
      loop: round,
      signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });
  }

  it('returns at the kernel cancellation deadline while an approved tool is still running', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const started = deferred<void>();
    const tool = deferred<[]>();
    batch.execute = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: write,
          invocation,
          tool: { kind: 'edit' },
          confirmationDetails: editDetails(
            vi.fn(async () => {
              started.resolve();
              await tool.promise;
            }),
          ),
        },
      ]);
      return tool.promise;
    };
    const settled = vi.fn();
    const result = runOnKernel([write], abort.signal).then(settled);
    try {
      await started.promise;
      abort.abort();
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ stop: 'cancelled', parts: [] }),
      );
    } finally {
      tool.resolve([]);
      await result;
      vi.useRealTimers();
    }
  });

  it('keeps the scheduler response when cancellation settles before confirmation returns', async () => {
    const abort = new AbortController();
    const confirming = deferred<void>();
    const confirmation = deferred<void>();
    const cancelled = {
      ...executed(write),
      status: 'cancelled' as const,
      response: {
        ...response(write),
        executionStatus: 'not_started' as const,
      },
    };
    batch.execute = async (_requests, signal) => {
      const onConfirm = vi.fn(async () => {
        confirming.resolve();
        await confirmation.promise;
      });
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: write,
          invocation,
          tool: { kind: 'edit' },
          confirmationDetails: editDetails(onConfirm),
        },
      ]);
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      batch.options.onToolCallsUpdate([cancelled]);
      return [cancelled];
    };
    const settled = vi.fn();
    const running = runOnKernel([write], abort.signal).then(settled);
    try {
      await confirming.promise;
      abort.abort();
      await vi.waitFor(() =>
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({
            stop: 'cancelled',
            parts: cancelled.response.responseParts,
          }),
        ),
      );
      expect(events()).toContainEqual(['error', undefined]);
      expect(recordToolResult).toHaveBeenCalledTimes(1);
      // This cancellation settles with a recorded response, so it takes the
      // fallback path that reads the kernel switch for the 'acp' surface; a
      // wrong-but-valid label there must red this, not pass silently.
      const kernelCalls = isEventBusAgentLoopEnabled.mock.calls;
      expect(kernelCalls.length).toBeGreaterThan(0);
      expect(kernelCalls.every(([surface]) => surface === 'acp')).toBe(true);
    } finally {
      confirmation.resolve();
      await running;
    }
  });

  it.each([Number.POSITIVE_INFINITY, 512])(
    'keeps and delivers the completed sibling once after the cancellation deadline (budget %s)',
    async (budget) => {
      vi.useFakeTimers();
      getToolOutputBatchBudget.mockReturnValue(budget);
      const abort = new AbortController();
      const started = deferred<void>();
      const stalled = deferred<[]>();
      const pendingUpdate = deferred<void>();
      const emitStart = host.toolCallEmitter.emitStart;
      host.toolCallEmitter.emitStart = async (params) => {
        const emitted = await emitStart(params);
        await pendingUpdate.promise;
        return emitted;
      };
      const emitResult = host.toolCallEmitter.emitResult;
      const deferredDelivery = vi.fn();
      host.toolCallEmitter.emitResult = (params) => {
        deferredDelivery(deferredToolUpdateContext.getStore());
        return emitResult(params);
      };
      const fullOutput = 'abcdefghij'.repeat(120);
      const readResult = executed(read);
      const completed = {
        ...readResult,
        status: 'success' as const,
        response: {
          ...readResult.response,
          responseParts: [
            {
              functionResponse: {
                id: read.callId,
                name: read.name,
                response: { output: fullOutput },
              },
            },
          ],
        },
      };
      batch.execute = async (_requests, _signal, hooks) => {
        hooks.beforeLaunch(read, []);
        batch.options.onToolCallsUpdate([
          { status: 'executing', request: read },
        ]);
        batch.options.onToolExecutionStarted(read.callId, 1);
        batch.options.onToolCallsUpdate([completed]);
        hooks.beforeLaunch(write, [completed]);
        started.resolve();
        await stalled.promise;
        return [completed];
      };
      const running = runOnKernel([read, write], abort.signal);
      const settled = vi.fn<(result: Awaited<typeof running>) => void>();
      void running.then(settled);
      try {
        await started.promise;
        abort.abort();
        await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS);
        expect(events()).toContainEqual(['start', 'in_progress']);
        expect(events()).not.toContainEqual(['result', true]);
        const result = settled.mock.calls[0]?.[0];
        expect(result?.stop).toBe('cancelled');
        if (!result) throw new Error('Batch did not return at the deadline');
        const output = result.parts[0]?.functionResponse?.response?.['output'];
        if (typeof output !== 'string') throw new Error('Missing tool output');
        if (Number.isFinite(budget)) {
          expect(output.length).toBeLessThanOrEqual(budget);
          expect(output).toContain('Tool output truncated.');
        } else {
          expect(output).toBe(fullOutput);
        }
        expect(result.results).toEqual([
          {
            ...completed,
            response: { ...completed.response, responseParts: result.parts },
          },
        ]);
        expect(recordToolResult).toHaveBeenCalledExactlyOnceWith(
          result.parts,
          expect.objectContaining({ callId: read.callId, status: 'success' }),
          undefined,
        );
        expect(recordCompletedToolCall).toHaveBeenCalledExactlyOnceWith(
          read.name,
          read.args,
        );
        pendingUpdate.resolve();
        stalled.resolve([]);
        await vi.advanceTimersByTimeAsync(0);
        expect(events().filter(([name]) => name === 'result')).toEqual([
          ['result', true],
        ]);
        expect(deferredDelivery).toHaveBeenCalledExactlyOnceWith(true);
        expect(recordToolResult).toHaveBeenCalledTimes(1);
        expect(recordCompletedToolCall).toHaveBeenCalledTimes(1);
      } finally {
        pendingUpdate.resolve();
        stalled.resolve([]);
        await running;
        vi.useRealTimers();
      }
    },
  );

  it('reports a call as it starts and as it settles', async () => {
    batch.run = async (shared) => {
      const { onToolCallsUpdate, onToolExecutionStarted } = batch.options;
      onToolCallsUpdate([{ status: 'scheduled', request: read, invocation }]);
      onToolCallsUpdate([{ status: 'executing', request: read, invocation }]);
      onToolExecutionStarted(read.callId, 1);
      batch.options.onToolExecutionSettled(read.callId, 'success', 2);
      onToolCallsUpdate([
        { status: 'success', request: read, response: response(read) },
      ]);
      shared.onToolResult(executed(read));
      return { parts: response(read).responseParts };
    };

    const result = await runAcpToolBatch(host, {
      requests: [read],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(events()).toEqual([
      ['start', 'in_progress'],
      ['lifecycle', 'started'],
      ['lifecycle', 'ended'],
      ['result', true],
    ]);
    expect(result.results).toHaveLength(1);
    expect(result.stopAfterPermissionCancel).toBe(false);
  });

  it('reports promotion and settlement only for top-level calls', async () => {
    const shell: ToolCallRequestInfo = {
      ...read,
      callId: 'call_shell',
      name: 'run_shell_command',
      args: { command: 'npm test' },
    };
    const promote = new AbortController();
    const nestedShell = {
      ...shell,
      callId: 'call_exec:code:1',
      parentCallId: 'call_exec',
    };
    const onShellMovable = vi.fn();
    const onCallSettled = vi.fn();
    batch.run = async (shared) => {
      const { onToolCallsUpdate } = batch.options;
      onToolCallsUpdate([
        { status: 'executing', request: read, invocation },
        { status: 'executing', request: shell, invocation },
      ]);
      expect(onShellMovable.mock.calls).toEqual([[shell.callId, undefined]]);
      onToolCallsUpdate([
        { status: 'executing', request: read, invocation },
        {
          status: 'executing',
          request: shell,
          invocation,
          promoteAbortController: promote,
        },
        {
          status: 'executing',
          request: nestedShell,
          invocation,
          promoteAbortController: new AbortController(),
        },
      ]);
      expect(onShellMovable.mock.calls).toEqual([
        [shell.callId, undefined],
        [shell.callId, promote],
      ]);
      expect(onCallSettled).not.toHaveBeenCalled();
      onToolCallsUpdate([
        { status: 'executing', request: shell, invocation },
        {
          status: 'success',
          request: nestedShell,
          response: response(nestedShell),
        },
      ]);
      expect(onShellMovable).toHaveBeenLastCalledWith(shell.callId, undefined);
      expect(onCallSettled).not.toHaveBeenCalled();
      onToolCallsUpdate([
        { status: 'success', request: read, response: response(read) },
        { status: 'success', request: shell, response: response(shell) },
      ]);
      shared.onToolResult(executed(read));
      shared.onToolResult(executed(shell));
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [read, shell],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
      onShellMovable,
      onCallSettled,
    });

    expect(onCallSettled.mock.calls).toEqual([
      [read.callId, 'success'],
      [shell.callId, 'success'],
    ]);
  });

  it('reports the status each call settles with', async () => {
    const shell: ToolCallRequestInfo = {
      ...read,
      callId: 'call_shell',
      name: 'run_shell_command',
      args: { command: 'npm test' },
    };
    const onCallSettled = vi.fn();
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'error',
          request: read,
          response: response(read, { error: new Error('Rejected.') }),
        },
        {
          status: 'cancelled',
          request: shell,
          response: response(shell, { responseParts: [] }),
        },
      ]);
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [read, shell],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
      onCallSettled,
    });

    expect(onCallSettled.mock.calls).toEqual([
      [read.callId, 'error'],
      [shell.callId, 'cancelled'],
    ]);
  });

  it('asks the client for an approval and answers the scheduler', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: write,
          tool: { kind: 'edit' },
          invocation,
          confirmationDetails: editDetails(onConfirm),
        },
      ]);
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [write],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(log[0]).toEqual([
      'permission',
      expect.objectContaining({
        sessionId: 'session',
        toolCall: expect.objectContaining({
          toolCallId: 'call_write',
          status: 'pending',
          title: 'Writing to a.txt',
          rawInput: write.args,
          _meta: expect.objectContaining({
            toolName: 'write_file',
            titleIsMachine: true,
          }),
        }),
      }),
    ]);
    expect(onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      {
        answers: undefined,
      },
    );
  });

  it('stamps machine provenance on a decorated shell approval', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: shell,
          tool: { kind: 'execute' },
          invocation: shellInvocation,
          confirmationDetails: execDetails(onConfirm),
        },
      ]);
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [shell],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(log[0]).toEqual([
      'permission',
      expect.objectContaining({
        toolCall: expect.objectContaining({
          toolCallId: 'call_shell',
          title: 'npm test [timeout: 60000ms]',
          _meta: expect.objectContaining({
            toolName: 'run_shell_command',
            titleIsMachine: true,
          }),
        }),
      }),
    ]);
  });

  it('leaves a shell approval carrying model prose without machine provenance', async () => {
    const proseShell: ToolCallRequestInfo = {
      ...shell,
      args: { command: 'npm test', description: 'شغّل الاختبارات' },
    };
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: proseShell,
          tool: { kind: 'execute' },
          invocation: {
            getDescription: () => 'npm test (شغّل الاختبارات)',
            toolLocations: () => [],
          },
          confirmationDetails: execDetails(onConfirm),
        },
      ]);
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [proseShell],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    const [, request] = log[0] as [string, { toolCall: { _meta: object } }];
    expect(request.toolCall._meta).not.toHaveProperty('titleIsMachine');
  });

  it.each([undefined, 'Keep the original file.'])(
    'stops the rest of the batch when the user cancels an approval (reason: %s)',
    async (rejectionReason) => {
      requestPermission.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        ...(rejectionReason ? { _meta: { rejectionReason } } : {}),
      });
      const cancelMessage =
        rejectionReason ?? 'Tool "write_file" was canceled by the user.';
      const onConfirm = vi.fn().mockResolvedValue(undefined);
      let toolSignal: AbortSignal | undefined;
      batch.run = async (shared) => {
        toolSignal = shared.toolSignal;
        batch.options.onToolCallsUpdate([
          {
            status: 'awaiting_approval',
            request: write,
            tool: { kind: 'edit' },
            invocation,
            confirmationDetails: editDetails(onConfirm),
          },
        ]);
        await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
        batch.options.onToolCallsUpdate([
          {
            status: 'cancelled',
            request: write,
            response: response(write, {
              executionStatus: 'not_started',
              responseParts: [],
            }),
          },
        ]);
        return { parts: [] };
      };

      const result = await runAcpToolBatch(host, {
        requests: [write],
        loop,
        signal: new AbortController().signal,
        duplicates: { handled: new Map(), responded: new Set() },
      });

      expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        cancelMessage,
      });
      expect(toolSignal?.aborted).toBe(true);
      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(log.at(-1)).toEqual([
        'error',
        [
          'call_write',
          'write_file',
          new Error(
            rejectionReason === undefined
              ? cancelMessage
              : 'Tool "write_file" was canceled by the user. Reason: ' +
                rejectionReason,
          ),
        ],
      ]);
    },
  );

  it.each([
    { outcome: 'cancelled' },
    { outcome: 'selected', optionId: ToolConfirmationOutcome.Cancel },
  ] as const)(
    'preserves the rejection reason in the model result from the real scheduler ($outcome)',
    async (outcome) => {
      batch.useRealExecutor = true;
      const config = makeFakeConfig({
        approvalMode: ApprovalMode.DEFAULT,
        chatRecording: false,
        interactive: true,
        cwd: process.cwd(),
        targetDir: process.cwd(),
      });
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      vi.spyOn(config, 'isEventBusAgentLoopEnabled').mockReturnValue(true);
      host = { ...host, ctx: { ...host.ctx, config } };
      const rejected = { ...write, name: 'write_probe', args: {} };
      const remaining = { ...read, name: 'read_probe', args: {} };
      const executeRejected = vi.fn();
      const executeRemaining = vi.fn();
      registry.registerTool(
        new MockTool({
          name: rejected.name,
          getDefaultPermission: async () => 'ask',
          getConfirmationDetails: async () => editDetails(),
          execute: executeRejected,
        }),
      );
      registry.registerTool(
        new MockTool({ name: remaining.name, execute: executeRemaining }),
      );
      const rejectionReason = 'Use a read-only operation.';
      requestPermission.mockResolvedValue({
        outcome,
        _meta: { 'qwen-code/rejectionReason': rejectionReason },
      });
      const turn = new AbortController();
      const result = await runOnKernel([rejected, remaining], turn.signal);

      expect(
        result.parts.find(
          (part) => part.functionResponse?.id === rejected.callId,
        )?.functionResponse?.response,
      ).toEqual({ error: `[Operation Cancelled] Reason: ${rejectionReason}` });
      expect(log).toContainEqual([
        'error',
        [
          rejected.callId,
          rejected.name,
          new Error(
            `Tool "${rejected.name}" was canceled by the user. Reason: ${rejectionReason}`,
          ),
        ],
      ]);
      expect(requestPermission).toHaveBeenCalledOnce();
      expect(executeRejected).not.toHaveBeenCalled();
      expect(executeRemaining).not.toHaveBeenCalled();
      expect(turn.signal.aborted).toBe(false);
      expect(result.stopAfterPermissionCancel).toBe(true);
    },
  );

  it.each([undefined, 'Leave the workspace as is.'])(
    'shares the nested cancellation result across Agent card, model and recording (reason: %s)',
    async (rejectionReason) => {
      batch.useRealExecutor = true;
      const config = makeFakeConfig({
        approvalMode: ApprovalMode.DEFAULT,
        chatRecording: false,
        interactive: true,
        cwd: process.cwd(),
        targetDir: process.cwd(),
      });
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      vi.spyOn(config, 'isEventBusAgentLoopEnabled').mockReturnValue(true);
      vi.spyOn(config, 'getChatRecordingService').mockReturnValue(
        host.ctx.config.getChatRecordingService(),
      );
      host = { ...host, ctx: { ...host.ctx, config } };

      const agent = {
        ...read,
        name: ToolNames.AGENT,
        args: { subagent_type: 'explore' },
      };
      const eventEmitter = new EventEmitter();
      const respond = vi.fn().mockResolvedValue(undefined);
      const execute = vi.fn(async (signal: AbortSignal) => {
        eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
          subagentId: 'child',
          round: 1,
          callId: 'nested_call',
          name: ToolNames.SHELL,
          description: 'Shell permission',
          args: {},
          confirmationDetails: {
            type: 'info',
            title: 'Shell permission',
            prompt: 'Allow shell?',
          },
          respond,
          timestamp: Date.now(),
        });
        await vi.waitFor(() => expect(signal.aborted).toBe(true));
        return {
          llmContent: 'Agent stopped.',
          returnDisplay: 'Agent stopped.',
        };
      });
      const agentTool = new MockTool({ name: agent.name });
      const build = agentTool.build.bind(agentTool);
      vi.spyOn(agentTool, 'build').mockImplementation((args) =>
        Object.assign(build(args), { eventEmitter, execute }),
      );
      registry.registerTool(agentTool);

      requestPermission.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        ...(rejectionReason === undefined
          ? {}
          : { _meta: { 'qwen-code/rejectionReason': rejectionReason } }),
      });
      const turn = new AbortController();
      const result = await runOnKernel([agent], turn.signal);

      expect(result.stopAfterPermissionCancel).toBe(true);
      expect(turn.signal.aborted).toBe(false);
      expect(execute).toHaveBeenCalledOnce();
      await expect(execute.mock.results[0]?.value).resolves.toMatchObject({
        llmContent: 'Agent stopped.',
      });
      expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        answers: undefined,
        cancelMessage: rejectionReason,
      });
      const parentResult = result.parts.find(
        (part) => part.functionResponse?.id === agent.callId,
      );
      expect(parentResult?.functionResponse?.response).toEqual({
        error:
          '[Operation Cancelled] Reason: User intentionally cancelled this tool call. Stop and await further instructions; do not retry or work around it.' +
          (rejectionReason === undefined
            ? ''
            : '\nRejection reason: ' + rejectionReason),
      });
      const parentCards = log.filter(
        ([kind, payload]) =>
          kind === 'result' &&
          (payload as { callId: string }).callId === agent.callId,
      );
      expect(parentCards).toEqual([
        [
          'result',
          expect.objectContaining({
            callId: agent.callId,
            message: [parentResult],
          }),
        ],
      ]);
      expect(
        recordToolResult.mock.calls.map(([parts]) => parts).flat(),
      ).toContainEqual(parentResult);
    },
  );

  it.each(['terminal update', 'managed fallback'])(
    'keeps the same nested rejection reason in the deadline result and card (%s)',
    async (source) => {
      vi.useFakeTimers();
      if (source === 'managed fallback') {
        host.ctx.config.getSessionExecutionEngine = () => 'managed';
      }
      const turn = new AbortController();
      const rejected = deferred<void>();
      const stalled = deferred<[]>();
      const agent = {
        ...read,
        name: ToolNames.AGENT,
        args: { subagent_type: 'explore' },
      };
      const eventEmitter = new EventEmitter();
      const reason = 'Leave the workspace as is.';
      requestPermission.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen-code/rejectionReason': reason },
      });
      batch.execute = async (_requests, signal, hooks) => {
        hooks.beforeLaunch(agent, []);
        batch.options.onToolCallsUpdate([
          {
            status: 'executing',
            request: agent,
            invocation: { ...invocation, eventEmitter },
          },
        ]);
        const cancelled = new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
          subagentId: 'child',
          round: 1,
          callId: 'nested_call',
          name: ToolNames.SHELL,
          description: 'Shell permission',
          args: {},
          confirmationDetails: {
            type: 'info',
            title: 'Shell permission',
            prompt: 'Allow shell?',
          },
          respond: vi.fn().mockResolvedValue(undefined),
          timestamp: Date.now(),
        });
        await cancelled;
        if (source === 'managed fallback') {
          batch.options.onToolExecutionSettled(agent.callId, 'success', 10);
          batch.options.onManagedToolExecutionSettled!(agent.callId);
        } else {
          batch.options.onToolCallsUpdate([
            {
              status: 'cancelled',
              request: agent,
              response: response(agent, {
                responseParts: [
                  {
                    functionResponse: {
                      id: agent.callId,
                      name: agent.name,
                      response: {
                        error:
                          '[Operation Cancelled] Reason: The tool had already completed; its output was discarded. User intentionally cancelled. Stop and await further instructions; do not retry.\n\nFailure hook context.',
                      },
                    },
                  },
                ],
              }),
            },
          ]);
        }
        rejected.resolve();
        return stalled.promise;
      };

      const running = runOnKernel([agent], turn.signal);
      try {
        await Promise.race([
          rejected.promise,
          running.then(() => {
            throw new Error(
              'Batch returned before the nested rejection settled',
            );
          }),
        ]);
        turn.abort();
        await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS);
        const result = await running;
        expect(result.stop).toBe('cancelled');
        const notice =
          source === 'managed fallback'
            ? 'The turn was cancelled before the tool output was ready. Stop and await further instructions; do not retry.'
            : 'User intentionally cancelled this tool call. Stop and await further instructions; do not retry or work around it.\n\nFailure hook context.';
        expect(result.parts[0]?.functionResponse?.response).toEqual({
          error: `[Operation Cancelled] Reason: ${notice}\nRejection reason: ${reason}`,
        });
        expect(log.filter(([kind]) => kind === 'result')).toEqual([
          [
            'result',
            expect.objectContaining({
              callId: agent.callId,
              message: result.parts,
            }),
          ],
        ]);
        expect(
          recordToolResult.mock.calls.map(([parts]) => parts).flat(),
        ).toContainEqual(result.parts[0]);
      } finally {
        turn.abort();
        stalled.resolve([]);
        await running;
        vi.useRealTimers();
      }
    },
  );

  it('stops the batch at a call whose plan approval went stale before its launch', async () => {
    const exitPlan: ToolCallRequestInfo = {
      callId: 'call_exit',
      name: 'exit_plan_mode',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt',
    };
    let stale = false;
    host.todoPlanApproval = () => ({
      revision: { planId: 'plan', sourceCallId: 'call_todo' },
      generation: 1,
    });
    host.isTodoPlanApprovalStale = () => stale;
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    let launched: boolean | undefined;
    batch.run = async (shared) => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: exitPlan,
          tool: { kind: 'think' },
          invocation,
          confirmationDetails: editDetails(onConfirm),
        },
      ]);
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
      stale = true;
      launched = shared.beforeToolLaunch?.(exitPlan, []);
      return { parts: [] };
    };

    const result = await runAcpToolBatch(host, {
      requests: [exitPlan],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(launched).toBe(false);
    expect(result.stopAfterPermissionCancel).toBe(true);
  });

  it('tells the client the mode changed before an edit allowed always starts', async () => {
    requestPermission.mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'proceed_always' },
    });
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: write,
          tool: { kind: 'edit' },
          invocation,
          confirmationDetails: editDetails(onConfirm),
        },
      ]);
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
      batch.options.onToolCallsUpdate([
        { status: 'executing', request: write, invocation },
      ]);
      batch.options.onToolExecutionStarted(write.callId, 1);
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [write],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(events().slice(1, 3)).toEqual([
      ['mode', undefined],
      ['start', 'in_progress'],
    ]);
  });

  it('reports a call refused before it ran as an error, without a start', async () => {
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'error',
          request: write,
          response: response(write, {
            executionStatus: 'not_started',
            error: new Error('Denied.'),
          }),
        },
      ]);
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [write],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(events()).toEqual([
      ['lifecycle', 'ended'],
      ['error', undefined],
    ]);
    expect(log.at(-1)?.[1]).toEqual([
      'call_write',
      'write_file',
      new Error('Denied.'),
    ]);
  });

  it('reports a replayed call as failed', async () => {
    const onCallSettled = vi.fn();
    batch.run = async (shared) => {
      shared.onToolResult({
        ...executed(read),
        status: 'error',
        origin: 'replayed',
      });
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [read],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
      onCallSettled,
    });

    expect(events()).toEqual([['result', false]]);
    expect(onCallSettled).toHaveBeenCalledExactlyOnceWith(read.callId, 'error');
  });

  it('forwards shell heartbeats of a running call', async () => {
    const heartbeat = { type: 'shell_progress', elapsedMs: 5 };
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        { status: 'executing', request: read, invocation },
      ]);
      batch.options.outputUpdateHandler(read.callId, heartbeat);
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [read],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(log).toContainEqual([
      'update',
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_read',
        status: 'in_progress',
        _meta: { toolName: 'read_file', shellProgress: heartbeat },
      },
    ]);
  });

  it('forwards live-tool trust and read-only refusal to the scheduler', async () => {
    const trustedTool = { name: 'capture_screen_context' };
    batch.run = async () => ({ parts: [] });

    await runAcpToolBatch(
      {
        ...host,
        isTrustedLiveTool: (tool) => tool === trustedTool,
        readOnlyRefusalMessage: 'read-only host refusal for __name__',
      },
      {
        requests: [read],
        loop,
        signal: new AbortController().signal,
        duplicates: { handled: new Map(), responded: new Set() },
      },
    );

    expect(batch.options.isTrustedTool?.(trustedTool)).toBe(true);
    expect(batch.options.isTrustedTool?.({ name: 'other' })).toBe(false);
    expect(batch.options.readOnlyRefusalMessage).toBe(
      'read-only host refusal for __name__',
    );
  });
});
