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
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { readHostedApprovalContinuation } from './hosted-approval-continuation.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
  HOSTED_WORKSPACE_FILE_PROFILE_V2,
} from './hosted-workspace-tool-turn.js';
import {
  HOSTED_READONLY_TOOL_CONCURRENCY,
  runBoundedConcurrencySettled,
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
    readonly runtimeSessionId = 'prompt-parallel-guards';
    readonly provisionerKind = 'local-process';
    readonly sharedLocalRuntime = false;
    private claimed?: string;
    constructor() {
      Object.assign(this, broker);
      Object.defineProperty(this, 'runtime', {
        get: () => broker.runtime,
        set: (value) => {
          broker.runtime = value;
        },
      });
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

async function flushEventLoop(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function createGateTracker() {
  const gates: Array<Deferred<void>> = [];
  let inFlight = 0;
  let peak = 0;
  return {
    gates,
    get peak() {
      return peak;
    },
    get inFlight() {
      return inFlight;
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

function makeReadCalls(count: number, prefix = 'c'): ToolCallRequestInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    name: 'read_file',
    callId: `${prefix}-${i}`,
    args: { file_path: `file-${i}.txt` },
    isClientInitiated: false,
    prompt_id: 'prompt-parallel-guards',
  }));
}

function toParts(calls: readonly ToolCallRequestInfo[]): Part[] {
  return calls.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
}

function responseIds(parts: readonly Part[]): Array<string | undefined> {
  return parts.map((p) => p.functionResponse?.id);
}

describe('HostedWorkspaceToolTurn parallel concurrency & recovery guards', () => {
  let root: string;
  let session: ManagedSession;
  let harness: ReturnType<typeof createManagedHarnessHandle>;
  let turn: HostedWorkspaceToolTurn;
  let committedToolResultIds: string[][];
  let commit: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4];
  const messageFitsInline = vi.fn<
    ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
  >(() => true);

  function createTurn(): HostedWorkspaceToolTurn {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt-parallel-guards',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile: HOSTED_WORKSPACE_FILE_PROFILE_V2 },
    );
  }

  function installSequentialPrepare(): void {
    let nextExec = 0;
    broker.prepare.mockImplementation(async () => `exec-${nextExec++}`);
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

    root = await mkdtemp(path.join(tmpdir(), 'hosted-tool-turn-guards-'));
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
          daemonPromptId: 'prompt-parallel-guards',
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

  it('keeps restored resumeSavedNativeBatch strictly serial in both prepare and execute phases', async () => {
    const calls = makeReadCalls(3);
    broker.prepare.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(
        500,
        'internal_error',
        undefined,
        'transient failure before prepare',
      ),
    );

    const firstAttempt: unknown = await runBatch(calls).catch((cause) => cause);
    expect(firstAttempt).toBeInstanceOf(HostedToolRecoveryRequiredError);

    const planned = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .findLast((event) => event.kind === 'hosted.batch.planned');
    expect(planned).toBeDefined();

    const saved = await readHostedApprovalContinuation(
      session,
      planned!.payload['planRef'] as unknown as ManagedSessionDurableRef,
      'prompt-parallel-guards',
    );
    expect(saved.plan.calls).toHaveLength(3);

    await turn.close();
    turn = createTurn();

    const prepTracker = createGateTracker();
    const execTracker = createGateTracker();
    broker.prepare.mockImplementation(() =>
      prepTracker.wait((idx) => `resumed-exec-${idx}`),
    );
    broker.execute.mockImplementation((id: string) =>
      execTracker.wait(() => ({
        executionStatus: 'success',
        responseParts: [{ text: `resumed:${id}` }],
      })),
    );

    const resuming = turn.resumeSavedNativeBatch(
      saved,
      saved.plan.calls.length,
      new AbortController().signal,
    );

    for (let idx = 0; idx < calls.length; idx++) {
      await waitFor(() => expect(prepTracker.gates).toHaveLength(idx + 1));
      await flushEventLoop();
      expect(prepTracker.gates).toHaveLength(idx + 1);
      expect(prepTracker.peak).toBe(1);
      prepTracker.gates[idx]!.resolve();
    }

    for (let idx = 0; idx < calls.length; idx++) {
      await waitFor(() => expect(execTracker.gates).toHaveLength(idx + 1));
      await flushEventLoop();
      expect(execTracker.gates).toHaveLength(idx + 1);
      expect(execTracker.peak).toBe(1);
      execTracker.gates[idx]!.resolve();
    }

    const responses = await resuming;
    expect(prepTracker.peak).toBe(1);
    expect(execTracker.peak).toBe(1);
    expect(responseIds(responses)).toEqual(['c-0', 'c-1', 'c-2']);
    expect(
      responses.map((p) => p.functionResponse?.response?.['output']),
    ).toEqual([
      'resumed:resumed-exec-0',
      'resumed:resumed-exec-1',
      'resumed:resumed-exec-2',
    ]);
    expect(committedToolResultIds).toEqual([['c-0'], ['c-1'], ['c-2']]);

    await turn.consumeResults();
    await turn.finish();
  });

  it.each([{ withCapturedPlan: true }, { withCapturedPlan: false }])(
    'caps input publish, definition publish, prepare, and execute concurrency at 6 for an 8-call read-only batch (capturedPlan: $withCapturedPlan)',
    async ({ withCapturedPlan }) => {
      if (!withCapturedPlan) broker.runtime = undefined;
      const calls = makeReadCalls(8);
      const originalPublish = session.resources.publish.bind(session.resources);
      const inputPub = createGateTracker();
      const defPub = createGateTracker();
      const prepTracker = createGateTracker();
      const execTracker = createGateTracker();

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
        prepTracker.wait((idx) => `exec-${idx}`),
      );
      broker.execute.mockImplementation((id: string) =>
        execTracker.wait(() => ({
          executionStatus: 'success',
          responseParts: [{ text: `ok:${id}` }],
        })),
      );

      const drainWave = async (
        tracker: ReturnType<typeof createGateTracker>,
      ) => {
        await waitFor(() =>
          expect(tracker.gates).toHaveLength(HOSTED_READONLY_TOOL_CONCURRENCY),
        );
        await flushEventLoop();
        expect(tracker.gates).toHaveLength(HOSTED_READONLY_TOOL_CONCURRENCY);
        expect(tracker.peak).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);

        tracker.gates[0]!.resolve();
        await waitFor(() =>
          expect(tracker.gates).toHaveLength(
            HOSTED_READONLY_TOOL_CONCURRENCY + 1,
          ),
        );
        expect(tracker.peak).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);

        tracker.gates[1]!.resolve();
        await waitFor(() => expect(tracker.gates).toHaveLength(8));
        expect(tracker.peak).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);

        for (let i = 7; i >= 2; i--) tracker.gates[i]!.resolve();
      };

      const running = runBatch(calls);

      await drainWave(inputPub);
      if (withCapturedPlan) {
        await drainWave(defPub);
        await drainWave(prepTracker);
      } else {
        await drainWave(prepTracker);
        await drainWave(defPub);
      }
      await drainWave(execTracker);

      const responses = await running;
      expect(inputPub.peak).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);
      expect(defPub.peak).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);
      expect(prepTracker.peak).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);
      expect(execTracker.peak).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);
      expect(responseIds(responses)).toEqual(calls.map((c) => c.callId));

      await turn.consumeResults();
      await turn.finish();
    },
  );

  it('does not launch queued items beyond the concurrency cap after a mid-flight fatal error and cancels all 8 reservations', async () => {
    const calls = makeReadCalls(8);
    installSequentialPrepare();

    const launchedIds: string[] = [];
    const gates = new Map<string, Deferred>();
    const signals = new Map<string, AbortSignal>();
    broker.execute.mockImplementation(
      async (id: string, _payloadJson: string, execSignal: AbortSignal) => {
        launchedIds.push(id);
        signals.set(id, execSignal);
        const gate = deferred();
        gates.set(id, gate);
        await gate.promise;
        if (id === 'exec-1') throw new Error('fatal-exec-1');
        throw new DOMException('Aborted', 'AbortError');
      },
    );

    const running = runBatch(calls);

    await waitFor(() =>
      expect(gates.size).toBe(HOSTED_READONLY_TOOL_CONCURRENCY),
    );
    expect(launchedIds).toEqual([
      'exec-0',
      'exec-1',
      'exec-2',
      'exec-3',
      'exec-4',
      'exec-5',
    ]);

    gates.get('exec-1')!.resolve();
    await waitFor(() =>
      expect(
        ['exec-0', 'exec-2', 'exec-3', 'exec-4', 'exec-5'].every(
          (id) => signals.get(id)!.aborted,
        ),
      ).toBe(true),
    );
    await flushEventLoop();
    expect(gates.has('exec-6')).toBe(false);
    expect(gates.has('exec-7')).toBe(false);

    for (const id of ['exec-0', 'exec-2', 'exec-3', 'exec-4', 'exec-5']) {
      gates.get(id)!.resolve();
    }

    const rejection: unknown = await running.catch((cause) => cause);
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(
      ((rejection as HostedToolRecoveryRequiredError).cause as Error).message,
    ).toBe('fatal-exec-1');
    expect(launchedIds).toEqual([
      'exec-0',
      'exec-1',
      'exec-2',
      'exec-3',
      'exec-4',
      'exec-5',
    ]);
    expect(launchedIds).not.toContain('exec-6');
    expect(launchedIds).not.toContain('exec-7');
    expect(broker.cancel.mock.calls.map(([id]) => id).sort()).toEqual([
      'exec-0',
      'exec-1',
      'exec-2',
      'exec-3',
      'exec-4',
      'exec-5',
      'exec-6',
      'exec-7',
    ]);
    expect(committedToolResultIds).toEqual([]);
    expect(
      (await session.sink.project()).filter((r) => r.type === 'tool_result'),
    ).toHaveLength(0);
  });

  it('reports the lowest-index real error when a higher-index sibling fails first (helper and end-to-end)', async () => {
    const helperGates = [deferred<string>(), deferred<string>()];
    const err0 = new Error('real-error-index-0');
    const err1 = new Error('real-error-index-1');

    const helperRun = runBoundedConcurrencySettled(
      [0, 1],
      async (item) => await helperGates[item]!.promise,
      { concurrency: 2, abortOnError: true },
    );

    helperGates[1]!.reject(err1);
    await flushEventLoop();
    helperGates[0]!.reject(err0);

    const helperSettled = await helperRun;
    expect(helperSettled.firstError).toEqual({ index: 0, cause: err0 });

    const calls = makeReadCalls(2);
    installSequentialPrepare();

    const turnErr0 = new Error('turn-real-error-0');
    const turnErr1 = new Error('turn-real-error-1');
    const gates = new Map<string, Deferred>();
    const signals = new Map<string, AbortSignal>();
    broker.execute.mockImplementation(
      async (id: string, _payloadJson: string, execSignal: AbortSignal) => {
        signals.set(id, execSignal);
        const gate = deferred();
        gates.set(id, gate);
        await gate.promise;
        throw id === 'exec-0' ? turnErr0 : turnErr1;
      },
    );

    const running = runBatch(calls);
    await waitFor(() => expect(gates.size).toBe(2));

    gates.get('exec-1')!.resolve();
    await waitFor(() => expect(signals.get('exec-0')!.aborted).toBe(true));
    await flushEventLoop();
    gates.get('exec-0')!.resolve();

    const rejection: unknown = await running.catch((cause) => cause);
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect((rejection as HostedToolRecoveryRequiredError).cause).toBe(turnErr0);
    expect(committedToolResultIds).toEqual([]);
    expect(broker.cancel.mock.calls.map(([id]) => id).sort()).toEqual([
      'exec-0',
      'exec-1',
    ]);
  });
});
