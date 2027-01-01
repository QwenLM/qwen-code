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
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { HostedMcpSession } from './hosted-mcp-session.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';

const broker = vi.hoisted(() => ({
  provisionerKind: 'external-workspace',
  fileHistory: vi.fn(),
  acquire: vi.fn(),
  registerPublisher: vi.fn(),
  prepare: vi.fn(),
  execute: vi.fn(),
}));

vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    readonly runtimeSessionId = 'prompt';
    readonly capabilityDigest =
      'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91';
    readonly runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    get provisionerKind() {
      return broker.provisionerKind;
    }
    mountClaim = () => undefined;
    toolMeasurements = () => undefined;
    releaseToolMeasurements = () => undefined;
    readWorkspaceContext = async () => undefined;
    resolveCapabilities = async () => undefined;
    authorizeLifecycle = async () => undefined;
    warm = async () => undefined;
    cancel = async () => undefined;
    release = async () => undefined;
    acknowledge = async () => undefined;
    fileHistory = broker.fileHistory;
    acquire = broker.acquire;
    registerPublisher = broker.registerPublisher;
    prepare = broker.prepare;
    execute = broker.execute;
  },
}));

const rejection = (status: number, code: string) =>
  new HostedWorkspaceBrokerRejection(status, code);

/** What one External worker process holds in memory for the Session. */
let worker: {
  up: boolean;
  context: boolean;
  history: boolean;
  publisher: boolean;
};
let log: string[];
let root: string;
let session: ManagedSession;
let turn: HostedWorkspaceToolTurn;
let waiters: HostedApprovalWaiters;

const restart = () => {
  worker = { up: true, context: false, history: false, publisher: false };
};

function call(
  name: 'read_file' | 'write_file' | 'run_shell_command',
  callId: string,
): ToolCallRequestInfo {
  return {
    name,
    callId,
    args:
      name === 'run_shell_command'
        ? { command: 'make', is_background: false }
        : {
            file_path: 'file.txt',
            ...(name === 'write_file' ? { content: 'new' } : {}),
          },
    isClientInitiated: false,
    prompt_id: 'prompt',
  };
}

function run(...calls: ToolCallRequestInfo[]): Promise<Part[]> {
  return turn.execute(
    calls,
    calls.map((item) => ({
      functionCall: { id: item.callId, name: item.name, args: item.args },
    })),
    'model',
    new AbortController().signal,
  );
}

async function allowAfter(action: () => void): Promise<void> {
  let requestId = '';
  await vi.waitFor(
    () => {
      requestId = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'action.changed')
        .at(-1)?.payload['requestId'] as string;
      expect(session.authority.action(requestId)?.state).toBe('requested');
    },
    { timeout: 10_000 },
  );
  action();
  await expect(
    resolveHostedAction(session, waiters, requestId, {
      optionId: 'allow',
      inputRevision: 1,
      policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
    }),
  ).resolves.toMatchObject({ status: 200 });
}

const errors = (parts: Part[]) =>
  parts.map((part) => part.functionResponse?.response?.['error']);

function createTurn(
  approval = false,
  extras: ConstructorParameters<typeof HostedWorkspaceToolTurn>[9] = {},
  shell?: ConstructorParameters<typeof HostedWorkspaceToolTurn>[6],
): HostedWorkspaceToolTurn {
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    createManagedHarnessHandle(session),
    'prompt',
    async (type, parts, model, identity, diagnostics) => {
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write(
        {
          uuid,
          parentUuid: null,
          sessionId: session.authority.sessionHeader.sessionKey.sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: 'prompt',
          message: { role: type === 'assistant' ? 'model' : 'user', parts },
        },
        diagnostics,
      );
      return uuid;
    },
    () => true,
    shell,
    undefined,
    approval
      ? { settings: { mode: 'default', timeoutMs: 60_000 }, waiters }
      : undefined,
    extras,
  );
}

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(path.join(tmpdir(), 'hosted-worker-restart-'));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  await createManagedHarnessHandle(session).ensureRunnable();
  waiters = new HostedApprovalWaiters();
  restart();
  log = [];
  broker.provisionerKind = 'external-workspace';
  broker.acquire.mockImplementation(async () => {
    log.push('acquire');
    if (!worker.up) throw rejection(503, 'managed_runtime_unavailable');
    worker.context = true;
  });
  broker.fileHistory.mockImplementation(async ({ action }) => {
    log.push(action);
    if (!worker.up) throw rejection(503, 'managed_runtime_unreachable');
    if (!worker.context) throw rejection(409, 'managed_context_unavailable');
    if (action === 'bind') worker.history = true;
    if (!worker.history)
      throw rejection(409, 'managed_runtime_identity_conflict');
    return {
      ownerSessionId: sessionKey.sessionId,
      snapshots: [],
      files: {},
    };
  });
  broker.registerPublisher.mockImplementation(async () => {
    log.push('publisher');
    worker.publisher = true;
    return '1';
  });
  broker.prepare.mockImplementation(async () => randomUUID());
  broker.execute.mockImplementation(async (_id, payloadJson: string) => {
    log.push('execute');
    if (payloadJson.includes('run_shell_command'))
      return {
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          type: 'fixture',
          message: worker.publisher ? 'Command refused.' : 'No publisher.',
        },
      };
    const type = !worker.up
      ? 'managed_runtime_unreachable'
      : worker.context
        ? undefined
        : 'managed_context_unavailable';
    return type
      ? {
          executionStatus: 'not_started',
          responseParts: [],
          error: { type, message: 'This tool was not started.' },
        }
      : { executionStatus: 'success', responseParts: [{ text: 'ok' }] };
  });
});

afterEach(async () => {
  await session.authority.close();
  await rm(root, { recursive: true, force: true });
});

describe('a Turn whose External worker restarted', () => {
  it('writes a file approved after the restart', async () => {
    turn = createTurn(true);
    const running = run(call('write_file', 'write'));
    await allowAfter(() => {
      log = [];
      restart();
    });
    expect(errors(await running)).toEqual([undefined]);
    expect(log).toEqual([
      'acquire',
      'prepare',
      'acquire',
      'bind',
      'prepare',
      'execute',
      'snapshot',
    ]);
  });

  it('keeps the bound history when the worker did not restart', async () => {
    turn = createTurn(true);
    const running = run(call('write_file', 'write'));
    await allowAfter(() => (log = []));
    expect(errors(await running)).toEqual([undefined]);
    expect(log).toEqual(['acquire', 'prepare', 'execute', 'snapshot']);
  });

  it('registers the Shell publisher again before an approved command', async () => {
    const shell = {
      resources: session.resources,
      assertWritable: async () => undefined,
      publisher: undefined as { close(): Promise<void> } | undefined,
    };
    turn = createTurn(
      true,
      {},
      shell as ConstructorParameters<typeof HostedWorkspaceToolTurn>[6],
    );
    try {
      const running = run(call('run_shell_command', 'shell'));
      await allowAfter(() => {
        log = [];
        restart();
      });
      expect(errors(await running)).toEqual(['Command refused.']);
      expect(log).toEqual(['acquire', 'publisher', 'execute']);
    } finally {
      await shell.publisher?.close();
    }
  });

  it('writes a file when the restart falls between two batches', async () => {
    turn = createTurn();
    await run(call('read_file', 'read'));
    restart();
    expect(errors(await run(call('write_file', 'write')))).toEqual([undefined]);
  });

  it('prepares the worker again after a call was not started', async () => {
    turn = createTurn();
    await run(call('read_file', 'before'));
    restart();
    expect(errors(await run(call('read_file', 'refused')))).toEqual([
      'This tool was not started.',
    ]);
    log = [];
    expect(errors(await run(call('read_file', 'after')))).toEqual([undefined]);
    expect(log).toEqual(['acquire', 'execute']);
  });

  it('refuses only the file change while the worker is down', async () => {
    turn = createTurn();
    await run(call('read_file', 'before'));
    restart();
    worker.up = false;
    expect(errors(await run(call('write_file', 'refused')))).toEqual([
      expect.stringContaining('the Runtime worker restarted'),
    ]);
    expect(broker.execute).toHaveBeenCalledOnce();
    worker.up = true;
    expect(errors(await run(call('write_file', 'after')))).toEqual([undefined]);
    await turn.finish();
  });

  it('loads packages before it connects MCP servers again', async () => {
    const refresh = vi.fn(async () => void log.push('refresh'));
    turn = createTurn(false, {
      mcp: {
        broker: new HostedWorkspaceBroker(
          { baseUrl: 'http://127.0.0.1:1', token: 'test' },
          session.authority.sessionHeader.sessionKey,
          'mcp',
        ),
        mountHeld: true,
        acquireOwner: () => broker.acquire(),
        ensureReady: async () => undefined,
        refresh,
        tools: () => [],
        toolInput: () => undefined,
      } as unknown as HostedMcpSession,
      restorePackages: async () => void log.push('packages'),
    });
    await turn.declarations(new AbortController().signal);
    expect(log).toEqual(['refresh']);
    await run(call('read_file', 'before'));
    restart();
    await run(call('read_file', 'refused'));
    log = [];
    await turn.declarations(new AbortController().signal);
    expect(log).toEqual(['packages', 'acquire', 'refresh']);
  });

  it('tells the model to repeat an MCP call approved on a lost connection', async () => {
    broker.execute.mockResolvedValue({
      executionStatus: 'not_started',
      responseParts: [],
      error: {
        type: 'managed_mcp_binding_conflict',
        message: 'managed_mcp_binding_conflict',
      },
    });
    turn = createTurn();
    const parts = await run(call('read_file', 'refused'));
    expect(errors(parts)).toEqual([
      'The MCP connection was replaced, so this tool was not started. Call it again.',
    ]);
    expect(parts[0]?.functionResponse?.response).toMatchObject({
      runtimeError: { type: 'managed_mcp_binding_conflict' },
    });
  });

  it('still requires recovery on a worker that cannot restart in place', async () => {
    broker.provisionerKind = 'local-process';
    turn = createTurn();
    await run(call('read_file', 'before'));
    restart();
    log = [];
    await expect(run(call('write_file', 'write'))).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(log).toEqual(['prepare']);
  });
});
