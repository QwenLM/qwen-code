/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmClient, ToolCallRequestInfo } from '@qwen-code/qwen-code-core';
import { FileReadCache } from '@qwen-code/qwen-code-core/services/fileReadCache.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { ManagedRuntimeOutcomeUnknownError } from '@qwen-code/qwen-code-core/services/execution-environment.js';
import { CANCEL_SETTLEMENT_CAP_MS } from '@qwen-code/qwen-code-core/event-bus/conversation.js';
import type {
  AgentLoopToolExecutor,
  AgentLoopToolResult,
  ToolBatchResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import {
  CountingReadTool,
  makeStreamingDispatchConfig,
} from '../../test-utils/streaming-dispatch-read-tool.js';
import {
  startSharedLoopRound,
  type SharedLoopBatch,
} from '../../ui/hooks/shared-loop-round.js';
import {
  deferredToolUpdateContext,
  managedOutcomeUnknownError,
  resetAcpToolRetryCounts,
  runAcpToolBatch,
  startAcpSharedLoopRound,
  type AcpToolBatchHost,
} from './acp-tool-batch.js';
import { ToolCallEmitter } from './emitters/tool-call-emitter.js';

// The emitter's own predicate: a hand-listed copy would only pin the mock.
const machineTitleEmitter = new ToolCallEmitter({
  sessionId: 'session',
  sendUpdate: vi.fn(),
});

type SchedulerOptions = {
  hasSessionAccess: (
    request: ToolCallRequestInfo,
    target: string,
  ) => Promise<boolean>;
  onToolCallsUpdate: (calls: unknown[]) => void;
  outputUpdateHandler: (callId: string, chunk: unknown) => void;
  onToolExecutionStarted: (callId: string, startedAt: number) => void;
  onToolExecutionSettled: (
    callId: string,
    status: string,
    durationMs: number,
  ) => void;
  isTrustedTool?: (tool: unknown) => boolean;
  readOnlyRefusalMessage?: string;
  confirmationSource?: string;
  shouldEmitPermissionPromptTerminalSequence?: () => boolean;
  beforeHookContexts?: () => Promise<void>;
};

const batch = vi.hoisted(() => ({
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
      createSchedulerExecutor: (
        _config: unknown,
        options: SchedulerOptions,
      ) => {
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

  it('passes the selected single-choice label to the batch confirmation', async () => {
    const questions = [
      {
        header: 'Color',
        question: 'Which color?',
        options: [
          { label: 'Red', description: 'Warm' },
          { label: 'Blue', description: 'Cool' },
        ],
      },
    ];
    const request = { ...read, name: 'ask_user_question', args: { questions } };
    host.requestPermission = async ({ options }) => ({
      outcome: {
        outcome: 'selected',
        optionId: options.find((option) => option.name === 'Blue')!.optionId,
      },
    });
    const confirmed = deferred<void>();
    const onConfirm = vi.fn(async () => confirmed.resolve());
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request,
          tool: { kind: 'think' },
          invocation,
          confirmationDetails: {
            type: 'ask_user_question',
            title: 'Color',
            questions,
            onConfirm,
          },
        },
      ]);
      await confirmed.promise;
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [request],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });
    expect(onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      {
        answers: { '0': 'Blue' },
      },
    );
  });

  it('uses form elicitation for ask_user_question in shared-loop batches and falls back on non-abort error', async () => {
    const question: ToolCallRequestInfo = {
      ...read,
      callId: 'call-batch-elicit',
      name: 'ask_user_question',
      args: {
        questions: [
          {
            header: 'Approach',
            question: 'Which approaches?',
            options: [
              { label: 'Polling', description: 'Poll the API' },
              { label: 'Webhook', description: 'Use a webhook' },
            ],
            multiSelect: true,
          },
        ],
      },
    };
    const requestElicitation = vi.fn().mockResolvedValueOnce({
      action: 'accept',
      content: { q0: ['Polling', 'Webhook'] },
    });
    const elicitationHost: AcpToolBatchHost = {
      ...host,
      ctx: {
        ...host.ctx,
        clientCapabilities: { elicitation: { form: {} } },
      },
      requestElicitation,
    };
    const confirmed = deferred<void>();
    const onConfirm = vi.fn(async () => {
      confirmed.resolve();
    });
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: question,
          tool: { kind: 'think' },
          invocation,
          confirmationDetails: {
            type: 'ask_user_question',
            title: 'Choose approaches',
            questions: question.args['questions'],
            onConfirm,
          },
        },
      ]);
      await confirmed.promise;
      return { parts: [] };
    };

    await runAcpToolBatch(elicitationHost, {
      requests: [question],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(requestElicitation).toHaveBeenCalledOnce();
    expect(requestPermission).not.toHaveBeenCalled();
    expect(onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      { answers: { '0': 'Polling, Webhook' } },
    );

    // Non-abort elicitation error falls back to requestPermission.
    requestElicitation.mockRejectedValueOnce(new Error('Method not found'));
    requestPermission.mockResolvedValueOnce({
      outcome: {
        outcome: 'selected',
        optionId: ToolConfirmationOutcome.Cancel,
      },
    });
    const fallbackConfirmed = deferred<void>();
    const fallbackOnConfirm = vi.fn(async () => {
      fallbackConfirmed.resolve();
    });
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: question,
          tool: { kind: 'think' },
          invocation,
          confirmationDetails: {
            type: 'ask_user_question',
            title: 'Choose approaches',
            questions: question.args['questions'],
            onConfirm: fallbackOnConfirm,
          },
        },
      ]);
      await fallbackConfirmed.promise;
      return { parts: [] };
    };

    await runAcpToolBatch(elicitationHost, {
      requests: [question],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(requestElicitation).toHaveBeenCalledTimes(2);
    expect(requestPermission).toHaveBeenCalledOnce();
    expect(requestPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        options: [expect.objectContaining({ kind: 'reject_once' })],
      }),
      expect.any(AbortSignal),
    );
    expect(fallbackOnConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.Cancel,
      { cancelMessage: 'Tool "ask_user_question" was canceled by the user.' },
    );
  });

  beforeEach(() => {
    batch.execute = undefined;
    recordToolResult.mockClear();
    recordCompletedToolCall.mockClear();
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
      messageEmitter: { emitNotice: record('message') },
      sendUpdate: record('update'),
      requestPermission: async (...args: unknown[]) => {
        log.push(['permission', args[0]]);
        return requestPermission(...args);
      },
      sendModeUpdate: record('mode'),
      onPlanModeEntered: vi.fn(),
      todoPlanApproval: () => undefined,
      isTodoPlanApprovalStale: () => false,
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

  describe('session access', () => {
    const root = realpathSync(tmpdir());
    const target = join(root, 'a.txt');
    const allowed = () => batch.options.hasSessionAccess(write, target);
    const onConfirm = vi.fn();
    let reason: string;
    const run = (signal = new AbortController().signal) =>
      runAcpToolBatch(host, {
        requests: [write],
        loop,
        signal,
        duplicates: { handled: new Map(), responded: new Set() },
      });

    beforeEach(() => {
      vi.stubEnv('QWEN_CODE_SERVE', '1');
      Object.assign(host.ctx.config, { isTrustedFolder: () => true });
      host.client.extMethod = vi
        .fn()
        .mockResolvedValue({ root, generation: 'v1' });
      const confirmed = deferred<void>();
      reason = 'external_write';
      onConfirm.mockReset();
      batch.run = async () => {
        expect(await allowed()).toBe(false);
        batch.options.onToolCallsUpdate([
          {
            status: 'awaiting_approval',
            request: write,
            tool: { kind: 'edit' },
            invocation,
            confirmationDetails: {
              ...editDetails(),
              autoModeFallback: { reason, message: 'Approval required' },
              onConfirm: async (...args: unknown[]) => {
                await onConfirm(...args);
                confirmed.resolve();
              },
            },
          },
        ]);
        await confirmed.promise;
        return { parts: [] };
      };
    });
    afterEach(() => vi.unstubAllEnvs());

    it.each(['workspace', 'directory'])(
      'keeps a selected %s grant across batches until /clear',
      async (kind) => {
        if (kind === 'directory') {
          host.client.extMethod = vi.fn().mockResolvedValue({ root });
        }
        const optionId = `allow_session_${kind}`;
        requestPermission.mockResolvedValue({
          outcome: { outcome: 'selected', optionId },
        });
        await run();
        const [prompt] = requestPermission.mock.calls[0];
        expect(prompt.options).toContainEqual({
          optionId,
          kind: 'allow_always',
          name: `Allow access to this ${kind} for this session\n${root}`,
        });
        expect(prompt.toolCall.content).toContainEqual({
          type: 'content',
          content: {
            type: 'text',
            text: `Session access (read, write, command working directory): ${root}`,
          },
        });
        batch.run = async () => ({ parts: [] });
        await run();
        expect(await allowed()).toBe(true);
        host.ctx.config.getSessionId = () => 'after-clear';
        await run();
        expect(await allowed()).toBe(false);
      },
    );

    it('retains an accepted grant if execution is interrupted, until rewind', async () => {
      const controller = new AbortController();
      requestPermission.mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'allow_session_workspace' },
      });
      let duringExecution: boolean | undefined;
      onConfirm.mockImplementation(async () => {
        duringExecution = await allowed();
        controller.abort();
      });
      await run(controller.signal);
      expect(duringExecution).toBe(true);
      batch.run = async () => ({ parts: [] });
      await run();
      expect(await allowed()).toBe(true);
      resetAcpToolRetryCounts(host.ctx);
      await run();
      expect(await allowed()).toBe(false);
    });

    it.each(['proceed_once', 'cancel'])(
      'does not store access for %s',
      async (optionId) => {
        requestPermission.mockResolvedValue({
          outcome: { outcome: 'selected', optionId },
        });
        expect((await run()).stopAfterPermissionCancel).toBe(
          optionId === 'cancel',
        );
        expect(onConfirm).toHaveBeenCalledWith(optionId, expect.anything());
        expect(await allowed()).toBe(false);
      },
    );

    it.each(['external_read', 'external_directory', 'ask_rule'])(
      'only offers access for external prompts (%s)',
      async (fallback) => {
        reason = fallback;
        await run();
        expect(host.client.extMethod).toHaveBeenCalledOnce();
        const [prompt] = requestPermission.mock.calls[0];
        const expected = fallback === 'ask_rule' ? expect.not : expect;
        expect(prompt.options).toEqual(
          expected.arrayContaining([
            expect.objectContaining({ optionId: 'allow_session_workspace' }),
          ]),
        );
        expect(prompt.toolCall.content).toEqual(
          expected.arrayContaining([
            expect.objectContaining({
              content: expect.objectContaining({
                text: expect.stringMatching(/^Session access /),
              }),
            }),
          ]),
        );
      },
    );

    it('cancels the batch without a grant if the workspace changes during approval', async () => {
      host.client.extMethod = vi
        .fn()
        .mockResolvedValueOnce({ root, generation: 'v1' })
        .mockResolvedValueOnce({ root, generation: 'v2' })
        .mockResolvedValue({ root, generation: 'v1' });
      requestPermission.mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'allow_session_workspace' },
      });
      expect((await run()).stopAfterPermissionCancel).toBe(true);
      expect(requestPermission.mock.calls[0][1].aborted).toBe(true);
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.Cancel,
        expect.objectContaining({ cancelReason: 'error' }),
      );
      expect(await allowed()).toBe(false);
    });

    it.each([
      ['outside serve', () => vi.stubEnv('QWEN_CODE_SERVE', undefined)],
      [
        'untrusted',
        () => Object.assign(host.ctx.config, { isTrustedFolder: () => false }),
      ],
      [
        'sandboxed',
        () =>
          Object.assign(host.ctx.config, {
            getShellExecutionSandbox: () => ({}),
          }),
      ],
      [
        'managed',
        () =>
          Object.assign(host.ctx.config, {
            getSessionExecutionEngine: () => 'managed',
          }),
      ],
      [
        'restricted',
        () =>
          Object.assign(host, {
            permissionPersistencePolicy: {
              allowUserPersistence: false,
              allowProjectPersistence: false,
            },
          }),
      ],
      [
        'cleared',
        () => {
          host.ctx.config.getSessionId = vi
            .fn()
            .mockReturnValueOnce('session')
            .mockReturnValue('after-clear');
        },
      ],
    ] as const)('omits session options when %s', async (_, restrict) => {
      restrict();
      await run();
      expect(host.client.extMethod).not.toHaveBeenCalled();
      expect(requestPermission.mock.calls[0][0].options).not.toContainEqual(
        expect.objectContaining({
          optionId: expect.stringMatching(/^allow_session_/),
        }),
      );
    });
  });

  it('sends a vision bridge notice as one discrete message', async () => {
    const result = executed(read);
    const completed = {
      ...result,
      status: 'success' as const,
      response: { ...result.response, visionBridgeNotice: 'converted image' },
    };
    batch.execute = async (_requests, _signal, hooks) => {
      hooks.beforeLaunch(read, []);
      batch.options.onToolCallsUpdate([completed]);
      return [completed];
    };
    await runOnKernel([read], new AbortController().signal);
    expect(log.filter(([name]) => name === 'message')).toEqual([
      ['message', 'converted image'],
    ]);
  });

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

  it('drops late reviewing approval updates after the deadline but delivers terminal ones', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const started = deferred<void>();
    const stalled = deferred<[]>();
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
              await stalled.promise;
            }),
          ),
        },
      ]);
      return stalled.promise;
    };
    const running = runOnKernel([write], abort.signal);
    try {
      await started.promise;
      abort.abort();
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS);
      const result = await running;
      expect(result.stop).toBe('cancelled');

      const reviewing = {
        id: '2f000000-0000-4000-8000-000000000010',
        source: 'classifier',
        result: 'reviewing',
        stages: [],
      };
      const approved = { ...reviewing, result: 'approved' };
      const lateCall = { status: 'scheduled', request: read, invocation };
      batch.options.onToolCallsUpdate([
        { ...lateCall, autoApproval: reviewing },
      ]);
      batch.options.onToolCallsUpdate([
        { ...lateCall, autoApproval: approved },
      ]);
      await vi.advanceTimersByTimeAsync(0);

      const sent = log
        .filter(([name]) => name === 'update')
        .map(
          ([, value]) =>
            (value as { _meta?: { autoApproval?: unknown } })._meta
              ?.autoApproval,
        )
        .filter((value) => value !== undefined);
      expect(sent).toEqual([approved]);
    } finally {
      stalled.resolve([]);
      await running;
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

  it('emits each AUTO approval snapshot once and skips todo writes', async () => {
    const reviewing = {
      id: '2f000000-0000-4000-8000-000000000010',
      source: 'classifier',
      result: 'reviewing',
      stages: [],
    };
    const approved = { ...reviewing, result: 'approved' };
    const todo: ToolCallRequestInfo = {
      ...read,
      callId: 'call_todo',
      name: 'todo_write',
      args: {},
    };
    batch.run = async (shared) => {
      const { onToolCallsUpdate } = batch.options;
      const call = {
        status: 'scheduled',
        request: read,
        invocation,
        autoApproval: reviewing,
      };
      onToolCallsUpdate([call]);
      onToolCallsUpdate([{ ...call }]);
      onToolCallsUpdate([{ ...call, autoApproval: approved }]);
      onToolCallsUpdate([
        {
          status: 'scheduled',
          request: todo,
          invocation,
          autoApproval: {
            ...reviewing,
            id: '2f000000-0000-4000-8000-000000000011',
          },
        },
      ]);
      onToolCallsUpdate([
        {
          status: 'success',
          request: read,
          response: response(read),
          autoApproval: approved,
        },
        {
          status: 'success',
          request: todo,
          response: response(todo),
          autoApproval: {
            ...reviewing,
            id: '2f000000-0000-4000-8000-000000000011',
          },
        },
      ]);
      shared.onToolResult(executed(read));
      shared.onToolResult(executed(todo));
      return {
        parts: [
          ...response(read).responseParts,
          ...response(todo).responseParts,
        ],
      };
    };

    await runAcpToolBatch(host, {
      requests: [read, todo],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    const sent = log
      .filter(([name]) => name === 'update')
      .map(
        ([, value]) =>
          (value as { _meta?: { autoApproval?: unknown } })._meta?.autoApproval,
      )
      .filter((value) => value !== undefined);
    expect(sent).toEqual([reviewing, approved]);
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

  it('stops the rest of the batch when the user cancels an approval', async () => {
    requestPermission.mockResolvedValue({ outcome: { outcome: 'cancelled' } });
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    let toolSignal: AbortSignal | undefined;
    batch.run = async (shared) => {
      toolSignal = shared.toolSignal;
      expect(batch.options.shouldEmitPermissionPromptTerminalSequence?.()).toBe(
        true,
      );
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
      cancelMessage: 'Tool "write_file" was canceled by the user.',
    });
    expect(toolSignal?.aborted).toBe(true);
    expect(batch.options.shouldEmitPermissionPromptTerminalSequence?.()).toBe(
      false,
    );
    expect(result.stopAfterPermissionCancel).toBe(true);
    expect(log.at(-1)).toEqual([
      'error',
      [
        'call_write',
        'write_file',
        new Error('Tool "write_file" was canceled by the user.'),
      ],
    ]);
  });

  it.each([
    ['the user refuses it', undefined, undefined],
    ['a voting client declines it', 'agent_cancelled', undefined],
    ['the daemon times it out', 'timeout', 'expired'],
    ['the daemon closes its session', 'session_closed', 'aborted'],
    ['the request fails', new Error('client went away'), 'error'],
  ])(
    'tells the scheduler why an approval ended when %s',
    async (_case, answer, cancelReason) => {
      if (answer instanceof Error) requestPermission.mockRejectedValue(answer);
      else
        requestPermission.mockResolvedValue({
          outcome: { outcome: 'cancelled' },
          ...(answer && {
            _meta: { 'qwen.daemon.permissionCancelReason': answer },
          }),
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
        return { parts: [] };
      };

      await runAcpToolBatch(host, {
        requests: [write],
        loop,
        signal: new AbortController().signal,
        duplicates: { handled: new Map(), responded: new Set() },
      });

      expect(batch.options.confirmationSource).toBe('user');
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.Cancel,
        cancelReason
          ? expect.objectContaining({ cancelReason })
          : expect.not.objectContaining({ cancelReason: expect.anything() }),
      );
    },
  );

  it('tells the scheduler the system withdrew an approval whose plan went stale while it was asked', async () => {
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
    requestPermission.mockImplementation(async () => {
      stale = true;
      return { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
    });
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    batch.run = async () => {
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
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [exitPlan],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
      cancelMessage:
        'Plan approval is stale because its Session Workflow revision changed. No action was taken.',
      cancelReason: 'aborted',
    });
  });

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

  it('rethrows a failure that is not an unknown Managed outcome as it is', async () => {
    const failure = new Error('scheduler failed');
    batch.run = async () => {
      throw failure;
    };

    await expect(
      runAcpToolBatch(host, {
        requests: [read],
        loop,
        signal: new AbortController().signal,
        duplicates: { handled: new Map(), responded: new Set() },
      }),
    ).rejects.toBe(failure);
  });

  it('converts an unknown Managed outcome into a RequestError keeping errorKind', async () => {
    batch.run = async () => {
      throw new ManagedRuntimeOutcomeUnknownError('outcome unknown', {
        cause: new Error('read ECONNRESET'),
      });
    };

    await expect(
      runAcpToolBatch(host, {
        requests: [read],
        loop,
        signal: new AbortController().signal,
        duplicates: { handled: new Map(), responded: new Set() },
      }),
    ).rejects.toMatchObject({
      code: -32603,
      message: 'outcome unknown (read ECONNRESET)',
      data: { errorKind: 'managed_runtime_outcome_unknown' },
    });
  });

  it.each([
    ['local', true],
    ['managed', false],
  ])(
    'waits for the client before taking hook context on a %s engine: %s',
    async (engine, waits) => {
      batch.run = async () => ({ parts: [] });
      const config = {
        ...host.ctx.config,
        getSessionExecutionEngine: () => engine,
      };

      await runAcpToolBatch(
        { ...host, ctx: { ...host.ctx, config } } as AcpToolBatchHost,
        {
          requests: [read],
          loop,
          signal: new AbortController().signal,
          duplicates: { handled: new Map(), responded: new Set() },
        },
      );

      expect(batch.options.beforeHookContexts !== undefined).toBe(waits);
    },
  );
});

describe('managedOutcomeUnknownError', () => {
  it('keeps the message as it is when the outcome has no cause', () => {
    const error = managedOutcomeUnknownError(
      new ManagedRuntimeOutcomeUnknownError(
        'A cancelled Runtime tool call did not settle.',
      ),
    );

    expect(error).toMatchObject({
      code: -32603,
      message: 'A cancelled Runtime tool call did not settle.',
      data: { errorKind: 'managed_runtime_outcome_unknown' },
    });
  });
});

describe('startAcpSharedLoopRound streaming tool dispatch gates', () => {
  it.each([
    {
      label: 'local engine without Mod tool hooks dispatches early',
      hasModToolHooks: false,
      managed: false,
      expectEarly: true,
    },
    {
      label: 'active Mod tool hooks disable early dispatch on ACP',
      hasModToolHooks: true,
      managed: false,
      expectEarly: false,
    },
    {
      label: 'managed remote execution engine disables early dispatch on ACP',
      hasModToolHooks: false,
      managed: true,
      expectEarly: false,
    },
  ])('$label', async ({ hasModToolHooks, managed, expectEarly }) => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-acp-round-stream-'));
    try {
      const fileA = join(dir, 'a.txt');
      writeFileSync(fileA, 'acp-body', 'utf8');
      const cache = new FileReadCache();
      const realConfig = makeStreamingDispatchConfig(
        dir,
        cache,
        'acp-round-stream-test',
      );
      if (managed) {
        vi.spyOn(realConfig, 'getSessionExecutionEngine').mockReturnValue(
          'managed',
        );
      }

      let execCount = 0;
      let streamDone = false;
      let startedBeforeStreamDone = false;
      const registry = new ToolRegistry(realConfig);
      registry.registerTool(
        new CountingReadTool(realConfig, async () => {
          execCount++;
          if (!streamDone) startedBeforeStreamDone = true;
          return { llmContent: 'acp-early-ok', returnDisplay: 'ok' };
        }),
      );
      vi.spyOn(realConfig, 'getToolRegistry').mockReturnValue(registry);

      const client = {
        sendMessageStream: vi.fn(async function* () {
          yield {
            type: 'tool_call_request',
            value: {
              callId: 'acp-c1',
              providerCallId: 'acp-c1',
              name: ToolNames.READ_FILE,
              args: { file_path: fileA },
              isClientInitiated: false,
              prompt_id: 'p1',
              streamingReady: true,
            },
          };
          if (expectEarly) {
            await vi.waitFor(() => {
              expect(execCount).toBe(1);
            });
          } else {
            await new Promise((r) => setTimeout(r, 30));
          }
          streamDone = true;
        }),
        getHistoryToolCallFingerprints: () => new Map<string, string>(),
        recordCompletedToolCall: vi.fn(),
      } as unknown as LlmClient;
      vi.spyOn(realConfig, 'getLlmClient').mockReturnValue(client);

      const { LoopEventBus } = await import(
        '@qwen-code/qwen-code-core/event-bus/bus.js'
      );
      const publishSpy = vi.spyOn(LoopEventBus.prototype, 'publish');

      const round = startAcpSharedLoopRound({
        config: realConfig,
        request: {
          parts: [{ text: 'hi' }],
          promptId: 'p1',
          options: { type: SendMessageType.UserQuery },
        },
        signal: new AbortController().signal,
        hasModToolHooks,
        onModelEvent: () => {},
      });

      await round.model;
      expect(startedBeforeStreamDone).toBe(expectEarly);
      const publishedToolCalls = publishSpy.mock.calls.filter(
        ([ev]) => ev.type === 'llm.tool_call',
      );
      expect(publishedToolCalls).toHaveLength(expectEarly ? 1 : 0);

      if (managed) {
        expect(execCount).toBe(0);
        await round.close();
      } else {
        const actualAgentLoop = await vi.importActual<
          typeof import('@qwen-code/qwen-code-core/core/agent-loop.js')
        >('@qwen-code/qwen-code-core/core/agent-loop.js');
        const settled = await round.runBatch({
          executor: actualAgentLoop.createSchedulerExecutor(realConfig, {}),
          handled: new Map(),
          responded: new Set(),
          onToolResult: () => {},
        });
        expect(execCount).toBe(1);
        expect(JSON.stringify(settled.parts)).toContain('acp-early-ok');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
