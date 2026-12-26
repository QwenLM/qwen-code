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
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  enableManagedExecutionDiagnostics,
  parseManagedExecutionEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import type {
  ManagedDeliverableRecord,
  ManagedDeliverableStoreClient,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  BROKER_CLAIM_WAIT_MS,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
  HOSTED_WORKSPACE_FILE_PROFILE_V2,
  HOSTED_WORKSPACE_SHELL_PROFILE,
} from './hosted-workspace-tool-turn.js';
import {
  HOSTED_READONLY_TOOL_CONCURRENCY,
  isHostedReadOnlyBrokerRequest,
  partitionHostedToolBatch,
  runBoundedConcurrencySettled,
  type HostedConcurrencyCandidate,
} from './hosted-workspace-tool-turn-parallel.js';

const broker = vi.hoisted(() => ({
  capabilityDigest:
    'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91',
  runtime: {
    bindingId: 'binding-1',
    generation: '1',
    workspaceGeneration: '1',
  } as
    | { bindingId: string; generation: string; workspaceGeneration: string }
    | undefined,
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
    readonly runtimeSessionId = 'prompt-parallel';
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

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const waitFor = <T>(fn: () => T): Promise<T> =>
  vi.waitFor(fn, { timeout: 10_000 });

function createGateTracker() {
  const gates: Array<Deferred<void>> = [];
  let inFlight = 0;
  let peak = 0;
  return {
    gates,
    get peak() {
      return peak;
    },
    async wait<R>(fn: (index: number) => Promise<R> | R): Promise<R> {
      const idx = gates.length;
      inFlight++;
      peak = Math.max(peak, inFlight);
      const gate = deferred();
      gates.push(gate);
      try {
        await gate.promise;
        return await fn(idx);
      } finally {
        inFlight--;
      }
    },
  };
}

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
    prompt_id: 'prompt-parallel',
  };
}

function makeReadCalls(count: number, prefix = 'c'): ToolCallRequestInfo[] {
  return Array.from({ length: count }, (_, i) =>
    makeCall('read_file', `${prefix}-${i}`, { file_path: `file-${i}.txt` }),
  );
}

function toParts(calls: readonly ToolCallRequestInfo[]): Part[] {
  return calls.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
}

function responseIds(parts: readonly Part[]): Array<string | undefined> {
  return parts.map((p) => p.functionResponse?.id);
}

function makeCandidate(
  overrides: Partial<HostedConcurrencyCandidate> = {},
): HostedConcurrencyCandidate {
  return {
    call: makeCall('read_file', 'c-1', { file_path: 'a.txt' }),
    isShell: false,
    mcp: false,
    payloadJson: '{}',
    inputBytes: Buffer.from('{}'),
    digest: 'sha256:0',
    runtimeCallId: 'rc-1',
    background: false,
    monitoring: false,
    agent: false,
    workflow: false,
    team: false,
    message: false,
    command: false,
    skill: false,
    ...overrides,
  };
}

describe('hosted-workspace-tool-turn parallel helpers', () => {
  it('admits only pure unrefused read-only workspace broker calls', () => {
    for (const name of ['read_file', 'glob', 'grep_search', 'list_directory']) {
      expect(
        isHostedReadOnlyBrokerRequest(
          makeCandidate({ call: makeCall(name, 'c-1', {}) }),
          false,
        ),
      ).toBe(true);
    }
    expect(isHostedReadOnlyBrokerRequest(makeCandidate(), true)).toBe(false);

    for (const mutating of [
      'write_file',
      'edit',
      'run_shell_command',
      'web_fetch',
      'record_artifact',
      'monitor',
      'todo_write',
      'ask_user_question',
    ]) {
      expect(
        isHostedReadOnlyBrokerRequest(
          makeCandidate({ call: makeCall(mutating, 'c-1', {}) }),
          false,
        ),
      ).toBe(false);
    }

    for (const key of [
      'isShell',
      'mcp',
      'background',
      'monitoring',
      'agent',
      'workflow',
      'team',
      'message',
      'command',
      'skill',
      'planExit',
      'question',
      'todo',
      'loop',
      'cronCreate',
      'cronList',
      'cronDelete',
      'memory',
      'clientFiles',
    ] as const) {
      expect(
        isHostedReadOnlyBrokerRequest(makeCandidate({ [key]: true }), false),
      ).toBe(false);
    }
  });

  it('forces single-item sequential batches when forceSerial is true', () => {
    expect(partitionHostedToolBatch(['a', 'b', 'c'], () => true, true)).toEqual(
      [
        { concurrent: false, calls: ['a'] },
        { concurrent: false, calls: ['b'] },
        { concurrent: false, calls: ['c'] },
      ],
    );
  });

  it('prefers the lowest index real error and ignores sibling abort errors', async () => {
    const gates = [deferred<string>(), deferred<string>(), deferred<string>()];
    const aborted = new Set<number>();
    const running = runBoundedConcurrencySettled(
      [0, 1, 2],
      async (item, _index, signal) => {
        signal?.addEventListener('abort', () => aborted.add(item));
        return await gates[item]!.promise;
      },
      { concurrency: 3, abortOnError: true },
    );

    const boom = new Error('real-failure-at-1');
    gates[1]!.reject(boom);
    await waitFor(() => expect(aborted.has(0) && aborted.has(2)).toBe(true));

    gates[0]!.reject(new DOMException('Aborted', 'AbortError'));
    gates[2]!.reject({ name: 'AbortError' });

    const settled = await running;
    expect(settled.firstError).toEqual({ index: 1, cause: boom });
  });
});

describe('HostedWorkspaceToolTurn parallel read-only prep and execution', () => {
  let root: string;
  let session: ManagedSession;
  let harness: ReturnType<typeof createManagedHarnessHandle>;
  let turn: HostedWorkspaceToolTurn;
  let committedToolResultIds: string[][];
  let commit: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4];
  const messageFitsInline = vi.fn<
    ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
  >(() => true);

  function createTurn(options?: {
    profile?:
      | typeof HOSTED_WORKSPACE_FILE_PROFILE_V2
      | typeof HOSTED_WORKSPACE_SHELL_PROFILE;
    shell?: boolean;
    deliverables?: ManagedDeliverableStoreClient;
  }): HostedWorkspaceToolTurn {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt-parallel',
      commit,
      messageFitsInline,
      options?.shell
        ? {
            resources: session.resources,
            assertWritable: async () => undefined,
          }
        : undefined,
      undefined,
      undefined,
      {
        profile: options?.profile ?? HOSTED_WORKSPACE_FILE_PROFILE_V2,
        deliverables: options?.deliverables,
      },
    );
  }

  function installSequentialPrepare(): void {
    let nextExec = 0;
    broker.prepare.mockImplementation(async () => `exec-${nextExec++}`);
  }

  function committedToolIntents() {
    return session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.intent');
  }

  function runBatch(
    calls: ToolCallRequestInfo[],
    signal = new AbortController().signal,
  ) {
    return turn.execute(calls, toParts(calls), 'model', signal);
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    broker.runtime = {
      bindingId: 'binding-1',
      generation: '1',
      workspaceGeneration: '1',
    };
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
    messageFitsInline.mockReturnValue(true);

    root = await mkdtemp(path.join(tmpdir(), 'hosted-tool-turn-parallel-'));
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

    committedToolResultIds = [];
    commit = async (type, messageParts, model, identity, diagnostics) => {
      if (type === 'tool_result') {
        committedToolResultIds.push(
          messageParts
            .map((part) => part.functionResponse?.id)
            .filter((id): id is string => typeof id === 'string'),
        );
      }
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
          daemonPromptId: 'prompt-parallel',
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        },
        diagnostics,
      );
      return uuid;
    };
    turn = createTurn();
  });

  afterEach(async () => {
    await turn?.close();
    vi.restoreAllMocks();
    await session?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('executes contiguous read-only workspace tools concurrently up to the concurrency cap', async () => {
    const calls = [
      makeCall('read_file', 'c-0', { file_path: 'a.txt' }),
      makeCall('glob', 'c-1', { pattern: '**/*.ts' }),
      ...makeReadCalls(6, 'extra'),
    ];
    installSequentialPrepare();

    const gates = new Map<string, Deferred>();
    let inFlight = 0;
    let peakInFlight = 0;
    broker.execute.mockImplementation(async (id: string) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const gate = deferred();
      gates.set(id, gate);
      try {
        await gate.promise;
        return {
          executionStatus: 'success',
          responseParts: [{ text: `body-${id}` }],
        };
      } finally {
        inFlight--;
      }
    });

    const running = runBatch(calls);

    await waitFor(() =>
      expect(gates.size).toBe(HOSTED_READONLY_TOOL_CONCURRENCY),
    );
    expect(peakInFlight).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);
    expect(inFlight).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);
    expect(gates.has('exec-6')).toBe(false);
    expect(gates.has('exec-7')).toBe(false);

    gates.get('exec-0')!.resolve();
    await waitFor(() => expect(gates.has('exec-6')).toBe(true));
    expect(peakInFlight).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);

    gates.get('exec-1')!.resolve();
    await waitFor(() => expect(gates.has('exec-7')).toBe(true));
    for (let i = 7; i >= 2; i--) gates.get(`exec-${i}`)!.resolve();

    const responses = await running;
    expect(responseIds(responses)).toEqual(calls.map((c) => c.callId));
    expect(
      responses.map((p) => p.functionResponse?.response?.['output']),
    ).toEqual(calls.map((_, i) => `body-exec-${i}`));
    // Both steps outlast the claim of a lost Broker, unless the Turn aborts.
    for (const args of broker.prepare.mock.calls)
      expect(args[4]).toBeInstanceOf(AbortSignal);
    for (const args of broker.execute.mock.calls)
      expect(args[6]).toBe(BROKER_CLAIM_WAIT_MS);
    await turn.consumeResults();
    await turn.finish();
  });

  it('commits journal tool_result records, intents, and responses in exact original order despite out-of-order completion', async () => {
    const calls = [
      makeCall('read_file', 'call-0', { file_path: 'first.txt' }),
      makeCall('read_file', 'call-1', { file_path: 'second.txt' }),
      makeCall('glob', 'call-2', { pattern: '*.md' }),
    ];
    installSequentialPrepare();

    const execOrder: string[] = [];
    const gates = new Map<string, Deferred>();
    broker.execute.mockImplementation(async (id: string) => {
      execOrder.push(id);
      const gate = deferred();
      gates.set(id, gate);
      await gate.promise;
      return {
        executionStatus: 'success',
        responseParts: [{ text: `content:${id}` }],
      };
    });

    const running = runBatch(calls);
    await waitFor(() => expect(gates.size).toBe(3));
    expect(execOrder).toEqual(['exec-0', 'exec-1', 'exec-2']);

    gates.get('exec-2')!.resolve();
    gates.get('exec-0')!.resolve();
    gates.get('exec-1')!.resolve();

    const responses = await running;
    expect(responseIds(responses)).toEqual(['call-0', 'call-1', 'call-2']);
    expect(
      responses.map((p) => p.functionResponse?.response?.['output']),
    ).toEqual(['content:exec-0', 'content:exec-1', 'content:exec-2']);
    expect(committedToolResultIds).toEqual([
      ['call-0'],
      ['call-1'],
      ['call-2'],
    ]);

    const projected = (await session.sink.project())
      .filter((r) => r.type === 'tool_result')
      .flatMap((r) =>
        (r.message?.parts ?? []).map((p) => p.functionResponse?.id),
      );
    expect(projected).toEqual(['call-0', 'call-1', 'call-2']);

    const intents = committedToolIntents();
    expect(intents.map((e) => e.payload['ordinal'])).toEqual([0, 1, 2]);
    expect(intents.map((e) => e.payload['executionCallId'])).toEqual([
      'exec-0',
      'exec-1',
      'exec-2',
    ]);

    await turn.consumeResults();
    await turn.finish();
  });

  it('treats mutating tools (edit, shell) as strict serial barriers between parallel read-only runs', async () => {
    turn = createTurn({
      profile: HOSTED_WORKSPACE_SHELL_PROFILE,
      shell: true,
    });
    const calls = [
      makeCall('read_file', 'read-0', { file_path: 'a.txt' }),
      makeCall('read_file', 'read-1', { file_path: 'b.txt' }),
      makeCall('edit', 'edit-2', {
        file_path: 'a.txt',
        old_string: 'x',
        new_string: 'y',
      }),
      makeCall('read_file', 'read-3', { file_path: 'c.txt' }),
      makeCall('glob', 'glob-4', { pattern: '*.ts' }),
      makeCall('run_shell_command', 'shell-5', { command: 'echo hi' }),
      makeCall('read_file', 'read-6', { file_path: 'd.txt' }),
      makeCall('read_file', 'read-7', { file_path: 'e.txt' }),
    ];
    installSequentialPrepare();

    const manifest = await session.resources.publish(
      'managed-tool-result-manifest',
      Buffer.from('{}'),
    );
    const shellOutcomeRef = await session.resources.publish(
      'managed-tool-outcome',
      Buffer.from('{}'),
    );
    vi.spyOn(HostedShellPublisher.prototype, 'receipt').mockResolvedValue({
      executionCallId: 'exec-5',
      manifest,
      deliveryStatus: 'committed',
      historyRevision: 1,
      outcomeRef: shellOutcomeRef,
    });

    const gates = new Map<string, Deferred>();
    let inFlight = 0;
    const inFlightOnStart = new Map<string, number>();
    broker.execute.mockImplementation(
      async (id: string, payloadJson: string) => {
        const { toolName } = JSON.parse(payloadJson) as { toolName: string };
        inFlight++;
        inFlightOnStart.set(id, inFlight);
        const gate = deferred();
        gates.set(id, gate);
        try {
          await gate.promise;
          return {
            executionStatus: 'success',
            responseParts: [{ text: `done:${id}` }],
            ...(toolName === 'run_shell_command'
              ? {
                  capture: {
                    captureStatus: 'complete',
                    captureReason: null,
                    manifest,
                    previewTruncated: false,
                    deliveryStatus: 'committed',
                  },
                }
              : {}),
          };
        } finally {
          inFlight--;
        }
      },
    );

    const running = runBatch(calls);

    await waitFor(() =>
      expect(gates.has('exec-0') && gates.has('exec-1')).toBe(true),
    );
    expect(inFlight).toBe(2);
    expect(gates.has('exec-2')).toBe(false);
    gates.get('exec-1')!.resolve();
    gates.get('exec-0')!.resolve();

    await waitFor(() => expect(gates.has('exec-2')).toBe(true));
    expect([inFlight, inFlightOnStart.get('exec-2')]).toEqual([1, 1]);
    expect(gates.has('exec-3')).toBe(false);
    gates.get('exec-2')!.resolve();

    await waitFor(() =>
      expect(gates.has('exec-3') && gates.has('exec-4')).toBe(true),
    );
    expect(inFlight).toBe(2);
    expect(gates.has('exec-5')).toBe(false);
    gates.get('exec-4')!.resolve();
    gates.get('exec-3')!.resolve();

    await waitFor(() => expect(gates.has('exec-5')).toBe(true));
    expect([inFlight, inFlightOnStart.get('exec-5')]).toEqual([1, 1]);
    expect(gates.has('exec-6')).toBe(false);
    gates.get('exec-5')!.resolve();

    await waitFor(() =>
      expect(gates.has('exec-6') && gates.has('exec-7')).toBe(true),
    );
    expect(inFlight).toBe(2);
    gates.get('exec-7')!.resolve();
    gates.get('exec-6')!.resolve();

    const responses = await running;
    expect(responseIds(responses)).toEqual(calls.map((c) => c.callId));
    expect(committedToolResultIds).toEqual(calls.map((c) => [c.callId]));
    await turn.consumeResults();
    await turn.finish();
  });

  it.each([
    { withCapturedPlan: true, expectedDefinitionPublishes: 3 },
    { withCapturedPlan: false, expectedDefinitionPublishes: 2 },
  ])(
    'parallelizes input publish, broker prepare, and definition publish while preserving per-item 409 conflict refusals and order (capturedPlan: $withCapturedPlan)',
    async ({ withCapturedPlan, expectedDefinitionPublishes }) => {
      if (!withCapturedPlan) broker.runtime = undefined;
      const calls = makeReadCalls(3);
      const originalPublish = session.resources.publish.bind(session.resources);
      const inputPub = createGateTracker();
      const defPub = createGateTracker();
      const prepTracker = createGateTracker();

      vi.spyOn(session.resources, 'publish').mockImplementation(
        async (kind, bytes, resourceId) => {
          if (kind === 'managed-tool-input') {
            return inputPub.wait(() =>
              originalPublish(kind, bytes, resourceId),
            );
          }
          if (kind === 'managed-tool-definition') {
            return defPub.wait(() => originalPublish(kind, bytes, resourceId));
          }
          return originalPublish(kind, bytes, resourceId);
        },
      );

      broker.prepare.mockImplementation(() =>
        prepTracker.wait((idx) => {
          if (idx === 1) {
            throw new HostedWorkspaceBrokerRejection(
              409,
              'runtime_execution_conflict',
              undefined,
              'slot already taken',
            );
          }
          return `exec-${idx}`;
        }),
      );
      broker.execute.mockImplementation(async (id: string) => ({
        executionStatus: 'success',
        responseParts: [{ text: `ok:${id}` }],
      }));

      const running = runBatch(calls);

      await waitFor(() => expect(inputPub.gates).toHaveLength(3));
      expect(inputPub.peak).toBe(3);
      expect(broker.prepare).not.toHaveBeenCalled();
      for (const i of [2, 0, 1]) inputPub.gates[i]!.resolve();

      if (withCapturedPlan) {
        await waitFor(() => expect(defPub.gates).toHaveLength(3));
        expect(defPub.peak).toBe(3);
        for (const i of [2, 0, 1]) defPub.gates[i]!.resolve();
      }

      await waitFor(() => expect(prepTracker.gates).toHaveLength(3));
      expect(prepTracker.peak).toBe(3);
      for (const i of [2, 1, 0]) prepTracker.gates[i]!.resolve();

      if (!withCapturedPlan) {
        await waitFor(() => expect(defPub.gates).toHaveLength(2));
        expect(defPub.peak).toBe(2);
        defPub.gates[1]!.resolve();
        defPub.gates[0]!.resolve();
      }

      const responses = await running;
      expect(defPub.gates).toHaveLength(expectedDefinitionPublishes);
      expect(responseIds(responses)).toEqual(['c-0', 'c-1', 'c-2']);
      expect(responses[0]!.functionResponse?.response?.['output']).toBe(
        'ok:exec-0',
      );
      expect(String(responses[1]!.functionResponse?.response?.['error'])).toBe(
        'Runtime refused this execution reservation before dispatch: slot already taken',
      );
      expect(responses[2]!.functionResponse?.response?.['output']).toBe(
        'ok:exec-2',
      );
      expect(committedToolResultIds).toEqual([['c-0'], ['c-1'], ['c-2']]);

      const intents = committedToolIntents();
      expect(intents.map((e) => e.payload['ordinal'])).toEqual([0, 2]);
      expect(intents.map((e) => e.payload['executionCallId'])).toEqual([
        'exec-0',
        'exec-2',
      ]);

      await turn.consumeResults();
      await turn.finish();
    },
  );

  it('cancels all sibling reservations when a fatal error occurs during parallel prepare', async () => {
    const calls = makeReadCalls(3);
    const prepTracker = createGateTracker();
    broker.prepare.mockImplementation(() =>
      prepTracker.wait((idx) => {
        if (idx === 0) {
          throw new HostedWorkspaceBrokerRejection(
            500,
            'internal_error',
            undefined,
            'broker unavailable',
          );
        }
        return `exec-${idx}`;
      }),
    );

    const running = runBatch(calls);
    await waitFor(() => expect(prepTracker.gates).toHaveLength(3));
    for (const i of [1, 2, 0]) prepTracker.gates[i]!.resolve();

    const rejection: unknown = await running.catch((cause) => cause);

    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect((rejection as HostedToolRecoveryRequiredError).cause).toBeInstanceOf(
      HostedWorkspaceBrokerRejection,
    );
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.cancel.mock.calls.map(([id]) => id).sort()).toEqual([
      'exec-1',
      'exec-2',
    ]);
  });

  it('aborts sibling read-only executions, settles cleanly with no orphaned promises, and commits no out-of-order results on mid-batch fatal error', async () => {
    const calls = makeReadCalls(3);
    installSequentialPrepare();

    const gates = new Map<string, Deferred>();
    const signals = new Map<string, AbortSignal>();
    const settledIds = new Set<string>();
    broker.execute.mockImplementation(
      async (id: string, _payloadJson: string, execSignal: AbortSignal) => {
        signals.set(id, execSignal);
        const gate = deferred();
        gates.set(id, gate);
        try {
          await gate.promise;
          if (id === 'exec-1') throw new Error('broker stream reset');
          if (id === 'exec-2') throw new DOMException('Aborted', 'AbortError');
          return { executionStatus: 'cancelled', responseParts: [] };
        } finally {
          settledIds.add(id);
        }
      },
    );

    const running = runBatch(calls);
    await waitFor(() => expect(gates.size).toBe(3));
    gates.get('exec-1')!.resolve();

    await waitFor(() =>
      expect(
        signals.get('exec-0')!.aborted && signals.get('exec-2')!.aborted,
      ).toBe(true),
    );
    gates.get('exec-0')!.resolve();
    gates.get('exec-2')!.resolve();

    const rejection: unknown = await running.catch((cause) => cause);

    expect(settledIds).toEqual(new Set(['exec-0', 'exec-1', 'exec-2']));
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(
      ((rejection as HostedToolRecoveryRequiredError).cause as Error).message,
    ).toBe('broker stream reset');
    expect(committedToolResultIds).toEqual([]);
    expect(
      (await session.sink.project()).filter((r) => r.type === 'tool_result'),
    ).toHaveLength(0);
    expect(broker.cancel.mock.calls.map(([id]) => id).sort()).toEqual([
      'exec-0',
      'exec-1',
      'exec-2',
    ]);
  });

  it('propagates caller AbortSignal to all concurrent read-only executions and commits cancelled answers in order', async () => {
    const calls = makeReadCalls(3);
    installSequentialPrepare();

    const controller = new AbortController();
    const gates = new Map<string, Deferred>();
    const observedSignals = new Map<string, AbortSignal>();
    broker.execute.mockImplementation(
      async (id: string, _payloadJson: string, execSignal: AbortSignal) => {
        observedSignals.set(id, execSignal);
        const gate = deferred();
        gates.set(id, gate);
        await gate.promise;
        return {
          executionStatus: execSignal.aborted ? 'cancelled' : 'success',
          responseParts: [{ text: `cancelled:${id}` }],
        };
      },
    );

    const running = runBatch(calls, controller.signal);
    await waitFor(() => expect(gates.size).toBe(3));
    controller.abort();
    expect(
      ['exec-0', 'exec-1', 'exec-2'].every(
        (id) => observedSignals.get(id)!.aborted,
      ),
    ).toBe(true);
    for (const id of ['exec-2', 'exec-0', 'exec-1']) gates.get(id)!.resolve();

    const responses = await running;
    expect(responseIds(responses)).toEqual(['c-0', 'c-1', 'c-2']);
    expect(
      responses.map((p) => p.functionResponse?.response?.['executionStatus']),
    ).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(committedToolResultIds).toEqual([['c-0'], ['c-1'], ['c-2']]);
    await turn.consumeResults();
    await turn.finish();
  });

  it('preserves execution diagnostic success marking and deliverable publish ordering for parallel read-only calls', async () => {
    await enableManagedExecutionDiagnostics(session);
    const publishedOrder: string[] = [];
    const deliverablesStore: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        for (const item of req.deliverables) {
          publishedOrder.push(item.toolCallId ?? '');
        }
        return {
          turnId: 'turn-1',
          deliverables: req.deliverables.map(
            (item, idx): ManagedDeliverableRecord => ({
              id: `deliv_${publishedOrder.length}_${idx + 1}`,
              revision: 1,
              storage: item.storage ?? 'workspace',
              content_status: item.contentStatus ?? 'ready',
              workspace_path: item.workspacePath,
            }),
          ),
        };
      },
      async uploadDeliverableContent(req) {
        return {
          id: req.deliverableId,
          revision: 1,
          storage: 'workspace',
          content_status: 'ready',
        };
      },
    };
    turn = createTurn({ deliverables: deliverablesStore });

    const calls = makeReadCalls(2);
    installSequentialPrepare();
    broker.readDeliverableFileChunk.mockImplementation(
      async ({ workspacePath }: { workspacePath: string }) => ({
        status: 'ok',
        workspacePath,
        sizeBytes: 3,
        offset: 0,
        bytesBase64: Buffer.from('abc').toString('base64'),
        eof: true,
        fingerprint: `fp-${workspacePath}`,
        mimeType: 'text/plain',
      }),
    );

    const gates = new Map<string, Deferred>();
    broker.execute.mockImplementation(async (id: string) => {
      const gate = deferred();
      gates.set(id, gate);
      await gate.promise;
      return {
        executionStatus: 'success',
        responseParts: [{ text: `ok:${id}` }],
        artifacts: [
          {
            kind: 'file',
            storage: 'workspace',
            title: `art-${id}`,
            workspacePath: `out/${id}.txt`,
            mimeType: 'text/plain',
            sizeBytes: 3,
          },
        ],
      };
    });

    const running = runBatch(calls);
    await waitFor(() => expect(gates.size).toBe(2));
    gates.get('exec-1')!.resolve();
    gates.get('exec-0')!.resolve();
    await running;

    expect(publishedOrder).toEqual(['c-0', 'c-1']);

    const resultDiagnostics: Array<string | null> = [];
    for (const event of session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((e) => e.kind === 'message.committed')) {
      const ref = event.payload['diagnosticsRef'];
      if (!ref || typeof ref !== 'object') continue;
      const raw = await session.resources.read(
        assertManagedSessionDurableRef(ref, 'diagnosticsRef'),
      );
      for (const obs of parseManagedExecutionEvidence(raw).observations) {
        if (obs.execution === 'success') {
          resultDiagnostics.push(obs.functionCallId);
        }
      }
    }
    expect(resultDiagnostics).toEqual(['c-0', 'c-1']);

    await turn.consumeResults();
    await turn.finish();
  });
});
