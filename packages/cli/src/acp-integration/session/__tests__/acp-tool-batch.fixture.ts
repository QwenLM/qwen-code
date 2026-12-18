/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { beforeEach, vi } from 'vitest';
import type {
  Config,
  LlmClient,
  ToolBlockedSource,
  ToolCallRequestInfo,
} from '@qwen-code/qwen-code-core';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import type {
  AgentLoopToolExecutor,
  AgentLoopToolResult,
  ToolBatchResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import {
  startSharedLoopRound,
  type SharedLoopBatch,
} from '../../../ui/hooks/shared-loop-round.js';
import { runAcpToolBatch, type AcpToolBatchHost } from '../acp-tool-batch.js';
import { ToolCallEmitter } from '../emitters/tool-call-emitter.js';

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
  shouldEmitPermissionPromptTerminalSequence?: () => boolean;
  beforeHookContexts?: () => Promise<void>;
  isTrustedTool?: (tool: unknown) => boolean;
  readOnlyRefusalMessage?: string;
  confirmationSource?: ToolBlockedSource;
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

let log: Array<[string, unknown]>;
let host: AcpToolBatchHost;
let requestPermission: ReturnType<typeof vi.fn>;
const isEventBusAgentLoopEnabled = vi.fn();
const getToolOutputBatchBudget = vi.fn();
const recordToolResult = vi.fn();
const recordCompletedToolCall = vi.fn();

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
    onTodoWriteSettled: vi.fn(),
    continueRelatedAgent: () => undefined,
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

export {
  batch,
  loop,
  read,
  write,
  invocation,
  shell,
  shellInvocation,
  execDetails,
  editDetails,
  response,
  executed,
  deferred,
  log,
  host,
  requestPermission,
  isEventBusAgentLoopEnabled,
  getToolOutputBatchBudget,
  recordToolResult,
  recordCompletedToolCall,
  events,
  runOnKernel,
};
