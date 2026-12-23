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
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  enableManagedExecutionDiagnostics,
  parseManagedExecutionEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import type {
  ManagedDeliverableRecord,
  ManagedDeliverableStoreClient,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
  HOSTED_WORKSPACE_FILE_PROFILE_V2,
} from './hosted-workspace-tool-turn.js';
import { HOSTED_READONLY_TOOL_CONCURRENCY } from './hosted-workspace-tool-turn-parallel.js';
import { MEASURED_WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';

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
    readonly runtimeSessionId = 'prompt-abort';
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

async function flushEventLoop(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeReadCalls(count: number, prefix = 'c'): ToolCallRequestInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    name: 'read_file',
    callId: `${prefix}-${i}`,
    args: { file_path: `file-${i}.txt` },
    isClientInitiated: false,
    prompt_id: 'prompt-abort',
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

/** A Hook lane that decides nothing and only records when it was asked. */
function recordingHooks(log: string[]): HostedHookSession {
  return {
    fire: async (event: HookEventName, occurrence: string) => {
      log.push(`hook:${event}:${occurrence.split(':').at(-1)}`);
      return undefined;
    },
    broker: { ...broker, runtimeSessionId: 'prompt-abort' },
    acquire: () => broker.acquire(),
    mountHeld: false,
    hasMountableToolResultHooks: false,
    hasOnlyPromptHooks: false,
    hasPendingOperations: false,
    mountWorkUnproven: () => false,
    mountHandback: () => undefined,
  } as unknown as HostedHookSession;
}

describe('HostedWorkspaceToolTurn parallel abort, refusal barriers and commit ordering', () => {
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
    hooks?: HostedHookSession;
    deliverables?: ManagedDeliverableStoreClient;
  }): HostedWorkspaceToolTurn {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt-abort',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      {
        profile: HOSTED_WORKSPACE_FILE_PROFILE_V2,
        hooks: options?.hooks,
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
    broker.capabilityDigest =
      'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91';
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

    root = await mkdtemp(path.join(tmpdir(), 'hosted-tool-turn-abort-'));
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
          daemonPromptId: 'prompt-abort',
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

  it('keeps a genuine caller abort distinct from the sibling-abort sentinel: no result commits, every reservation cancelled once, every worker settled', async () => {
    const calls = makeReadCalls(HOSTED_READONLY_TOOL_CONCURRENCY);
    installSequentialPrepare();

    const controller = new AbortController();
    const gates = new Map<string, Deferred>();
    const settled = new Set<string>();
    const observed = new Map<string, AbortSignal>();
    broker.execute.mockImplementation(
      async (id: string, _payload: string, execSignal: AbortSignal) => {
        observed.set(id, execSignal);
        const gate = deferred();
        gates.set(id, gate);
        try {
          await gate.promise;
          throw new DOMException('The operation was aborted.', 'AbortError');
        } finally {
          settled.add(id);
        }
      },
    );

    const running = runBatch(calls, controller.signal);
    await waitFor(() =>
      expect(gates.size).toBe(HOSTED_READONLY_TOOL_CONCURRENCY),
    );

    controller.abort();
    expect([...observed.values()].every((signal) => signal.aborted)).toBe(true);
    for (const gate of gates.values()) gate.resolve();

    const rejection: unknown = await running.catch((cause) => cause);

    // A real caller abort must surface as itself, never be swallowed as a
    // sibling abort (which would leave the batch "successful" with no values).
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    const cause = (rejection as HostedToolRecoveryRequiredError).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).name).toBe('AbortError');
    // Every launched worker already settled when the batch returned: the
    // runner awaits them all, so no promise is orphaned past the rejection.
    expect(settled.size).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);
    await flushEventLoop();
    expect(settled.size).toBe(HOSTED_READONLY_TOOL_CONCURRENCY);
    expect(committedToolResultIds).toEqual([]);
    expect(
      (await session.sink.project()).filter((r) => r.type === 'tool_result'),
    ).toHaveLength(0);
    expect(broker.cancel.mock.calls.map(([id]) => id).sort()).toEqual(
      calls.map((_, i) => `exec-${i}`).sort(),
    );
    // The turn stays uncertain: an aborted outcome is never answered as done.
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
  });

  it('hands an already-aborted signal to read-only calls launched after a caller abort and still commits every cancelled answer in index order', async () => {
    const calls = makeReadCalls(HOSTED_READONLY_TOOL_CONCURRENCY + 2);
    installSequentialPrepare();

    const controller = new AbortController();
    const gates = new Map<string, Deferred>();
    const abortedAtEntry: string[] = [];
    broker.execute.mockImplementation(
      async (id: string, _payload: string, execSignal: AbortSignal) => {
        if (execSignal.aborted) abortedAtEntry.push(id);
        const gate = deferred();
        gates.set(id, gate);
        await gate.promise;
        return {
          executionStatus: execSignal.aborted ? 'cancelled' : 'success',
          responseParts: [{ text: `body:${id}` }],
        };
      },
    );

    const running = runBatch(calls, controller.signal);
    await waitFor(() =>
      expect(gates.size).toBe(HOSTED_READONLY_TOOL_CONCURRENCY),
    );
    expect(abortedAtEntry).toEqual([]);

    controller.abort();
    for (const id of [...gates.keys()].reverse()) gates.get(id)!.resolve();
    await waitFor(() => expect(gates.size).toBe(calls.length));

    // The two calls the cap had not launched yet observe the caller's abort
    // before they are dispatched, exactly as the serial lane would.
    expect(abortedAtEntry).toEqual([
      `exec-${HOSTED_READONLY_TOOL_CONCURRENCY}`,
      `exec-${HOSTED_READONLY_TOOL_CONCURRENCY + 1}`,
    ]);
    for (const id of [...gates.keys()].reverse()) gates.get(id)!.resolve();

    const responses = await running;
    expect(responseIds(responses)).toEqual(calls.map((c) => c.callId));
    expect(
      responses.map((p) => p.functionResponse?.response?.['executionStatus']),
    ).toEqual(calls.map(() => 'cancelled'));
    expect(committedToolResultIds).toEqual(calls.map((c) => [c.callId]));
    expect(broker.cancel).not.toHaveBeenCalled();
    await turn.consumeResults();
    await turn.finish();
  });

  it('cancels every reservation exactly once and orphans no worker when a sibling failure is followed by a caller abort', async () => {
    const calls = makeReadCalls(4);
    installSequentialPrepare();

    const controller = new AbortController();
    const gates = new Map<string, Deferred>();
    const settled = new Set<string>();
    broker.execute.mockImplementation(
      async (id: string, _payload: string, execSignal: AbortSignal) => {
        const gate = deferred();
        gates.set(id, gate);
        try {
          await gate.promise;
          if (id === 'exec-1') throw new Error('broker stream reset');
          throw new DOMException(
            execSignal.aborted ? 'aborted' : 'unexpected',
            'AbortError',
          );
        } finally {
          settled.add(id);
        }
      },
    );

    const running = runBatch(calls, controller.signal);
    await waitFor(() => expect(gates.size).toBe(4));

    gates.get('exec-1')!.resolve();
    await waitFor(() => expect(settled.has('exec-1')).toBe(true));
    controller.abort();
    for (const id of ['exec-3', 'exec-0', 'exec-2']) gates.get(id)!.resolve();

    const rejection: unknown = await running.catch((cause) => cause);
    await flushEventLoop();

    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect((rejection as HostedToolRecoveryRequiredError).cause).toBeInstanceOf(
      Error,
    );
    expect(settled).toEqual(new Set(['exec-0', 'exec-1', 'exec-2', 'exec-3']));
    expect(committedToolResultIds).toEqual([]);
    const cancelled = broker.cancel.mock.calls.map(([id]) => id);
    expect(cancelled.sort()).toEqual(['exec-0', 'exec-1', 'exec-2', 'exec-3']);
    expect(new Set(cancelled).size).toBe(cancelled.length);
  });

  it('treats a Hook-refused read-only call as a partition barrier: never reserved, never dispatched, neighbours never overlap across it', async () => {
    const hookLog: string[] = [];
    const hooks = recordingHooks(hookLog);
    hooks.fire = (async (event: HookEventName, occurrence: string) => {
      hookLog.push(`hook:${event}:${occurrence.split(':').at(-1)}`);
      if (event === HookEventName.PreToolUse && occurrence.endsWith('c-1'))
        return {
          hookSpecificOutput: {
            hookEventName: HookEventName.PreToolUse,
            permissionDecision: 'deny',
            permissionDecisionReason: 'Hook denied this read.',
          },
        };
      return undefined;
    }) as HostedHookSession['fire'];
    turn = createTurn({ hooks });

    const calls = makeReadCalls(4);
    installSequentialPrepare();

    const gates = new Map<string, Deferred>();
    const settledIds = new Set<string>();
    let inFlight = 0;
    const inFlightOnStart = new Map<string, number>();
    broker.execute.mockImplementation(async (id: string) => {
      inFlight++;
      inFlightOnStart.set(id, inFlight);
      const gate = deferred();
      gates.set(id, gate);
      try {
        await gate.promise;
        return {
          executionStatus: 'success',
          responseParts: [{ text: `body:${id}` }],
        };
      } finally {
        inFlight--;
        settledIds.add(id);
      }
    });

    const running = runBatch(calls);
    await waitFor(() => expect(gates.has('exec-0')).toBe(true));
    await flushEventLoop();
    // The refused neighbour splits the run: index 0 stands alone.
    expect(inFlight).toBe(1);
    expect(gates.size).toBe(1);
    gates.get('exec-0')!.resolve();

    await waitFor(() =>
      expect(gates.has('exec-1') && gates.has('exec-2')).toBe(true),
    );
    // Indices 2 and 3 only start once index 0 settled and committed.
    expect(settledIds.has('exec-0')).toBe(true);
    expect(committedToolResultIds).toEqual([['c-0'], ['c-1']]);
    expect(inFlightOnStart.get('exec-1')).toBe(1);
    expect(inFlight).toBe(2);
    gates.get('exec-2')!.resolve();
    gates.get('exec-1')!.resolve();

    const responses = await running;
    // The refused call is never reserved nor dispatched.
    expect(broker.prepare).toHaveBeenCalledTimes(3);
    expect(broker.execute).toHaveBeenCalledTimes(3);
    expect(committedToolIntents().map((e) => e.payload['ordinal'])).toEqual([
      0, 2, 3,
    ]);
    expect(responseIds(responses)).toEqual(['c-0', 'c-1', 'c-2', 'c-3']);
    expect(String(responses[1]!.functionResponse?.response?.['error'])).toBe(
      'Hook denied this read.',
    );
    expect(committedToolResultIds).toEqual([
      ['c-0'],
      ['c-1'],
      ['c-2'],
      ['c-3'],
    ]);
    await turn.consumeResults();
    await turn.finish();
  });

  it('turns a 409 reservation refusal into an execution barrier so later reads never overlap the earlier run', async () => {
    const calls = makeReadCalls(4);
    let prepareIndex = 0;
    broker.prepare.mockImplementation(async () => {
      const index = prepareIndex++;
      if (index === 1)
        throw new HostedWorkspaceBrokerRejection(
          409,
          'runtime_execution_conflict',
          undefined,
          'slot already taken',
        );
      return `exec-${index}`;
    });

    const gates = new Map<string, Deferred>();
    const settledIds = new Set<string>();
    let inFlight = 0;
    broker.execute.mockImplementation(async (id: string) => {
      inFlight++;
      const gate = deferred();
      gates.set(id, gate);
      try {
        await gate.promise;
        return {
          executionStatus: 'success',
          responseParts: [{ text: `body:${id}` }],
        };
      } finally {
        inFlight--;
        settledIds.add(id);
      }
    });

    const running = runBatch(calls);
    await waitFor(() => expect(gates.has('exec-0')).toBe(true));
    await flushEventLoop();
    expect(gates.size).toBe(1);
    expect(inFlight).toBe(1);
    gates.get('exec-0')!.resolve();

    await waitFor(() =>
      expect(gates.has('exec-2') && gates.has('exec-3')).toBe(true),
    );
    expect(settledIds).toEqual(new Set(['exec-0']));
    expect(committedToolResultIds).toEqual([['c-0'], ['c-1']]);
    expect(inFlight).toBe(2);
    gates.get('exec-3')!.resolve();
    gates.get('exec-2')!.resolve();

    const responses = await running;
    expect(responseIds(responses)).toEqual(['c-0', 'c-1', 'c-2', 'c-3']);
    expect(String(responses[1]!.functionResponse?.response?.['error'])).toBe(
      'Runtime refused this execution reservation before dispatch: slot already taken',
    );
    expect(committedToolResultIds).toEqual([
      ['c-0'],
      ['c-1'],
      ['c-2'],
      ['c-3'],
    ]);
    await turn.consumeResults();
    await turn.finish();
  });

  it('lands outcomes, measurements, await_runtime resolutions, deliverables and diagnostics in index order with no cross-call contamination', async () => {
    await enableManagedExecutionDiagnostics(session);
    broker.capabilityDigest = MEASURED_WORKSPACE_CAPABILITY_DIGEST;
    broker.toolMeasurements.mockReturnValue(undefined);

    const outcomeOrder: string[] = [];
    const measurementOrder: string[] = [];
    const releasedOrder: string[] = [];
    const resolved: Array<{ id: string; ref: ManagedSessionDurableRef }> = [];
    const deliverableOrder: string[] = [];
    const originalPublish = session.resources.publish.bind(session.resources);
    vi.spyOn(session.resources, 'publish').mockImplementation(
      async (kind, bytes, resourceId) => {
        if (kind === 'managed-tool-outcome') {
          outcomeOrder.push(
            String(
              (JSON.parse(bytes.toString()) as { executionCallId: string })
                .executionCallId,
            ),
          );
        }
        return originalPublish(kind, bytes, resourceId);
      },
    );
    vi.spyOn(harness, 'resolveAwaitRuntime').mockImplementation(
      async (executionCallId, outcomeRef) => {
        resolved.push({ id: executionCallId, ref: outcomeRef });
        return null;
      },
    );
    broker.toolMeasurements.mockImplementation((id: string) => {
      measurementOrder.push(id);
      return undefined;
    });
    broker.releaseToolMeasurements.mockImplementation((id: string) => {
      releasedOrder.push(id);
    });

    const deliverables: ManagedDeliverableStoreClient = {
      async recordDeliverables(req) {
        for (const item of req.deliverables)
          deliverableOrder.push(item.toolCallId ?? '');
        return {
          turnId: 'turn-1',
          deliverables: req.deliverables.map(
            (item, idx): ManagedDeliverableRecord => ({
              id: `deliv_${deliverableOrder.length}_${idx + 1}`,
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
    turn = createTurn({ deliverables });

    const calls = makeReadCalls(3);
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
      // The middle call produces no artifact at all.
      return {
        executionStatus: 'success',
        responseParts: [{ text: `own:${id}` }],
        ...(id === 'exec-1'
          ? {}
          : {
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
            }),
      };
    });

    const running = runBatch(calls);
    await waitFor(() => expect(gates.size).toBe(3));
    // Settle backwards so completion order is the reverse of index order.
    gates.get('exec-2')!.resolve();
    gates.get('exec-1')!.resolve();
    gates.get('exec-0')!.resolve();
    const responses = await running;

    expect(outcomeOrder).toEqual(['exec-0', 'exec-1', 'exec-2']);
    expect(measurementOrder).toEqual(['exec-0', 'exec-1', 'exec-2']);
    expect(releasedOrder).toEqual(['exec-0', 'exec-1', 'exec-2']);
    expect(resolved.map((r) => r.id)).toEqual(['exec-0', 'exec-1', 'exec-2']);
    expect(deliverableOrder).toEqual(['c-0', 'c-2']);
    expect(responseIds(responses)).toEqual(['c-0', 'c-1', 'c-2']);
    expect(
      responses.map((p) => p.functionResponse?.response?.['output']),
    ).toEqual(['own:exec-0', 'own:exec-1', 'own:exec-2']);

    // Each resolution names its own outcome resource, never a sibling's.
    for (const entry of resolved) {
      const saved = JSON.parse(
        (await session.resources.read(entry.ref)).toString(),
      ) as { executionCallId: string; functionResponse: { id: string } };
      expect(saved.executionCallId).toBe(entry.id);
      expect(saved.functionResponse.id).toBe(
        calls[Number(entry.id.split('-')[1])]!.callId,
      );
    }

    const successDiagnostics: Array<string | null> = [];
    for (const event of session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((e) => e.kind === 'message.committed')) {
      const ref = event.payload['diagnosticsRef'];
      if (!ref || typeof ref !== 'object') continue;
      const raw = await session.resources.read(
        assertManagedSessionDurableRef(ref, 'diagnosticsRef'),
      );
      for (const obs of parseManagedExecutionEvidence(raw).observations) {
        if (obs.execution === 'success')
          successDiagnostics.push(obs.functionCallId);
      }
    }
    expect(successDiagnostics).toEqual(['c-0', 'c-1', 'c-2']);

    await turn.consumeResults();
    await turn.finish();
  });

  it('marks only the succeeded parallel calls as diagnostic successes when a sibling reports a runtime error', async () => {
    await enableManagedExecutionDiagnostics(session);
    const calls = makeReadCalls(3);
    installSequentialPrepare();

    const gates = new Map<string, Deferred>();
    broker.execute.mockImplementation(async (id: string) => {
      const gate = deferred();
      gates.set(id, gate);
      await gate.promise;
      return id === 'exec-1'
        ? {
            executionStatus: 'error',
            responseParts: [{ text: 'permission denied' }],
            error: { message: 'permission denied' },
          }
        : {
            executionStatus: 'success',
            responseParts: [{ text: `own:${id}` }],
          };
    });

    const running = runBatch(calls);
    await waitFor(() => expect(gates.size).toBe(3));
    gates.get('exec-1')!.resolve();
    gates.get('exec-2')!.resolve();
    gates.get('exec-0')!.resolve();
    const responses = await running;

    expect(responseIds(responses)).toEqual(['c-0', 'c-1', 'c-2']);
    expect(
      responses.map((p) => p.functionResponse?.response?.['executionStatus']),
    ).toEqual(['success', 'error', 'success']);

    const executions = new Map<string, string | undefined>();
    for (const event of session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((e) => e.kind === 'message.committed')) {
      const ref = event.payload['diagnosticsRef'];
      if (!ref || typeof ref !== 'object') continue;
      const raw = await session.resources.read(
        assertManagedSessionDurableRef(ref, 'diagnosticsRef'),
      );
      for (const obs of parseManagedExecutionEvidence(raw).observations) {
        const id = obs.functionCallId;
        if (id?.startsWith('c-')) executions.set(id, obs.execution);
      }
    }
    expect(executions.get('c-0')).toBe('success');
    expect(executions.get('c-1')).not.toBe('success');
    expect(executions.get('c-2')).toBe('success');

    await turn.consumeResults();
    await turn.finish();
  });
});
