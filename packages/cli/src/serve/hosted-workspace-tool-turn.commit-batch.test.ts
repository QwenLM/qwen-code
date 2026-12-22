/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import {
  HostedWorkspaceToolTurn,
  HOSTED_WORKSPACE_SHELL_PROFILE,
} from './hosted-workspace-tool-turn.js';

const broker = vi.hoisted(() => ({
  capabilityDigest:
    'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91',
  runtime: {
    bindingId: 'binding-1',
    generation: '1',
    workspaceGeneration: '1',
  },
  toolMeasurements: vi.fn(),
  releaseToolMeasurements: vi.fn(),
  fileHistory: vi.fn(),
  authorizeLifecycle: vi.fn(),
  readWorkspaceContext: vi.fn(),
  warm: vi.fn(),
  resolveCapabilities: vi.fn(),
  acquire: vi.fn(),
  prepare: vi.fn(),
  prepareV3: vi.fn(),
  execute: vi.fn(),
  executeV3: vi.fn(),
  acknowledgeV3: vi.fn(),
  cancel: vi.fn(),
  release: vi.fn(),
  releaseMount: vi.fn(),
  registerPublisher: vi.fn(),
  acknowledge: vi.fn(),
  backgroundProcessStatus: vi.fn(),
  status: vi.fn(),
  monitorControl: vi.fn(),
  readDeliverableFileChunk: vi.fn(),
}));

vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    readonly runtimeSessionId = 'prompt-batch';
    readonly provisionerKind = 'local-process';
    readonly sharedLocalRuntime = false;
    private claimed?: string;
    constructor() {
      Object.assign(this, broker);
      Object.defineProperty(this, 'runtime', { get: () => broker.runtime });
    }
    mountClaim = () => this.claimed;
    acquire = async (...args: unknown[]) => {
      this.claimed = randomUUID();
      return broker.acquire(...args);
    };
  },
}));

function makeCall(
  name: string,
  callId: string,
  args: Record<string, unknown>,
): ToolCallRequestInfo {
  return {
    name,
    callId,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt-batch',
  };
}

function toParts(calls: readonly ToolCallRequestInfo[]): Part[] {
  return calls.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
}

describe('HostedWorkspaceToolTurn tool_result commit batching', () => {
  let root: string;
  let session: ManagedSession;
  let harness: ReturnType<typeof createManagedHarnessHandle>;
  let turn: HostedWorkspaceToolTurn;
  let createTurn: (hooks?: HostedHookSession) => HostedWorkspaceToolTurn;
  let commits: Array<{
    type: 'assistant' | 'tool_result';
    callIds: string[];
    batchWithNext: boolean | undefined;
  }>;

  beforeEach(async () => {
    vi.resetAllMocks();
    for (const fn of [
      broker.authorizeLifecycle,
      broker.warm,
      broker.resolveCapabilities,
      broker.acquire,
      broker.cancel,
      broker.release,
      broker.releaseMount,
      broker.acknowledge,
    ]) {
      fn.mockResolvedValue(undefined);
    }
    broker.registerPublisher.mockResolvedValue('1');
    broker.readWorkspaceContext.mockResolvedValue({
      cwdRelative: '.',
      contextRevision: '1',
    });
    broker.prepare.mockImplementation(async () => randomUUID());
    broker.execute.mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'ok' }],
    });

    root = await mkdtemp(path.join(tmpdir(), 'hosted-tool-turn-batch-'));
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const definitionRef = await resources.publish(
      'managed-definition',
      Buffer.from('{}'),
    );
    const rootSnapshotRef = await resources.publish(
      'managed-root',
      Buffer.from('{}'),
    );
    session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: sessionKey.sessionId,
      sessionKey,
      version: 'test',
      workerId: 'worker',
      activationLeaseDurationMs: 60_000,
      create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
    });
    broker.fileHistory.mockResolvedValue({
      ownerSessionId: sessionKey.sessionId,
      snapshots: [],
      files: {},
    });
    harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();

    commits = [];
    const commit: ConstructorParameters<
      typeof HostedWorkspaceToolTurn
    >[4] = async (
      type,
      messageParts,
      model,
      identity,
      diagnostics,
      batchWithNext,
    ) => {
      commits.push({
        type,
        callIds: messageParts
          .map((part) => part.functionResponse?.id)
          .filter((id): id is string => typeof id === 'string'),
        batchWithNext,
      });
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write(
        {
          uuid,
          parentUuid: null,
          sessionId: sessionKey.sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: 'prompt-batch',
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        },
        diagnostics,
        batchWithNext ? { batchWithNext } : undefined,
      );
      return uuid;
    };

    createTurn = (hooks) =>
      new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt-batch',
        commit,
        () => true,
        {
          resources: session.resources,
          assertWritable: async () => undefined,
        },
        undefined,
        undefined,
        { profile: HOSTED_WORKSPACE_SHELL_PROFILE, hooks },
      );
    turn = createTurn();
  });

  afterEach(async () => {
    await session.authority.close();
    await rm(root, { recursive: true, force: true });
  });

  it('does not hold tool_result for a Runtime Broker call followed by resolveAwaitRuntime', async () => {
    const calls = [
      makeCall('edit', 'c-edit', {
        file_path: 'proof.txt',
        old_string: 'x',
        new_string: 'xx',
      }),
    ];
    await turn.execute(
      calls,
      toParts(calls),
      'model',
      new AbortController().signal,
    );
    expect(commits).toEqual([
      { type: 'assistant', callIds: [], batchWithNext: true },
      { type: 'tool_result', callIds: ['c-edit'], batchWithNext: false },
    ]);
  });

  it('does not hold tool_result for a read-only Runtime Broker call either', async () => {
    const calls = [makeCall('read_file', 'c-read', { file_path: 'proof.txt' })];
    await turn.execute(
      calls,
      toParts(calls),
      'model',
      new AbortController().signal,
    );
    expect(commits).toEqual([
      { type: 'assistant', callIds: [], batchWithNext: true },
      { type: 'tool_result', callIds: ['c-read'], batchWithNext: false },
    ]);
  });

  it('still holds only the last tool_result when no checkpoint or file-history commit follows', async () => {
    const calls = [
      makeCall('todo_write', 'c-todo-1', {
        todos: [{ id: '1', content: 'first', status: 'pending' }],
      }),
      makeCall('todo_write', 'c-todo-2', {
        todos: [{ id: '1', content: 'second', status: 'in_progress' }],
      }),
    ];
    await turn.execute(
      calls,
      toParts(calls),
      'model',
      new AbortController().signal,
    );
    expect(commits).toEqual([
      { type: 'assistant', callIds: [], batchWithNext: true },
      { type: 'tool_result', callIds: ['c-todo-1'], batchWithNext: false },
      { type: 'tool_result', callIds: ['c-todo-2'], batchWithNext: true },
    ]);
  });

  it('does not hold a trailing non-Runtime tool_result when file-history snapshot follows', async () => {
    const calls = [
      makeCall('edit', 'c-edit', {
        file_path: 'proof.txt',
        old_string: 'x',
        new_string: 'xx',
      }),
      makeCall('todo_write', 'c-todo', {
        todos: [{ id: '1', content: 'done', status: 'completed' }],
      }),
    ];
    await turn.execute(
      calls,
      toParts(calls),
      'model',
      new AbortController().signal,
    );
    expect(commits).toEqual([
      { type: 'assistant', callIds: [], batchWithNext: true },
      { type: 'tool_result', callIds: ['c-edit'], batchWithNext: false },
      { type: 'tool_result', callIds: ['c-todo'], batchWithNext: false },
    ]);
  });

  it('does not hold the last tool_result when PostToolUse Hooks may run', async () => {
    const fired: string[] = [];
    turn = createTurn({
      fire: async (event: HookEventName) => {
        fired.push(event);
        return undefined;
      },
      broker: { ...broker, runtimeSessionId: 'prompt-batch' },
      acquire: () => broker.acquire(),
      mountHeld: false,
      hasMountableToolResultHooks: false,
      hasOnlyPromptHooks: false,
      hasPendingOperations: false,
      mountWorkUnproven: () => false,
      mountHandback: () => undefined,
    } as unknown as HostedHookSession);
    const calls = [
      makeCall('todo_write', 'c-todo', {
        todos: [{ id: '1', content: 'done', status: 'completed' }],
      }),
    ];
    await turn.execute(
      calls,
      toParts(calls),
      'model',
      new AbortController().signal,
    );
    expect(fired).toContain(HookEventName.PostToolUse);
    expect(commits.filter((commit) => commit.type === 'tool_result')).toEqual([
      { type: 'tool_result', callIds: ['c-todo'], batchWithNext: false },
    ]);
  });
});
