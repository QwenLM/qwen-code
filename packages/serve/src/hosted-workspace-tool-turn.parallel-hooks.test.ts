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
import type { HttpToolPublicationOwner } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import type { HostedMcpSession } from './hosted-mcp-session.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
  HOSTED_WORKSPACE_FILE_PROFILE_V2,
  HOSTED_WORKSPACE_SHELL_PROFILE,
  type HostedShellTurnOptions,
} from './hosted-workspace-tool-turn.js';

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
    readonly runtimeSessionId = 'prompt-hooks';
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
    prompt_id: 'prompt-hooks',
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

const MCP_INVOKE = {
  toolName: 'mcp__invoke',
  input: {
    kind: 'mcp-invoke',
    serverId: 'srv',
    request: { name: 'read_file', arguments: { file_path: 'a.txt' } },
    grant: { resourceScope: { recordRef: { digest: 'sha256:0' } } },
  },
};

function mcpSession(
  toolInput: (name: string) => typeof MCP_INVOKE | undefined,
): HostedMcpSession {
  return {
    broker: { ...broker, runtimeSessionId: 'prompt-hooks' },
    toolInput,
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [],
    mountHeld: false,
    mountHandback: () => undefined,
  } as unknown as HostedMcpSession;
}

describe('HostedWorkspaceToolTurn parallel hooks, MCP parity and lease renewal', () => {
  let root: string;
  let session: ManagedSession;
  let harness: ReturnType<typeof createManagedHarnessHandle>;
  let turn: HostedWorkspaceToolTurn;
  let timeline: string[];
  let committedToolResultIds: string[][];
  let commit: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4];
  let shellLanes: HostedShellTurnOptions[];
  const messageFitsInline = vi.fn<
    ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
  >(() => true);

  function createTurn(options?: {
    hooks?: HostedHookSession;
    mcp?: HostedMcpSession;
    publication?: { owner: HttpToolPublicationOwner; captureBytes: number };
    shell?: boolean;
  }): HostedWorkspaceToolTurn {
    const shellLane = options?.shell
      ? {
          resources: session.resources,
          assertWritable: async () => undefined,
        }
      : undefined;
    if (shellLane) shellLanes.push(shellLane);
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt-hooks',
      commit,
      messageFitsInline,
      options?.publication,
      shellLane,
      undefined,
      {
        profile: options?.shell
          ? HOSTED_WORKSPACE_SHELL_PROFILE
          : HOSTED_WORKSPACE_FILE_PROFILE_V2,
        hooks: options?.hooks,
        mcp: options?.mcp,
      },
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

  /** Records every Hook invocation into the shared timeline. */
  function recordingHooks(): HostedHookSession {
    return {
      fire: async (event: HookEventName, occurrence: string) => {
        timeline.push(
          `hook:${event}:${occurrence.replace(/^prompt-hooks:/, '')}`,
        );
        return undefined;
      },
      broker: { ...broker, runtimeSessionId: 'prompt-hooks' },
      acquire: () => broker.acquire(),
      mountHeld: false,
      hasMountableToolResultHooks: false,
      hasOnlyPromptHooks: false,
      hasPendingOperations: false,
      mountWorkUnproven: () => false,
      mountHandback: () => undefined,
    } as unknown as HostedHookSession;
  }

  /** Gates every read execution and records its start/end in the timeline. */
  function gatedReads() {
    const gates = new Map<string, Deferred>();
    let inFlight = 0;
    let peak = 0;
    broker.execute.mockImplementation(async (id: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      timeline.push(`exec-start:${id}`);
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
        timeline.push(`exec-end:${id}`);
      }
    });
    return {
      gates,
      get peak() {
        return peak;
      },
      get inFlight() {
        return inFlight;
      },
    };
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
      broker.acknowledgeV3,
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
    timeline = [];
    shellLanes = [];

    root = await mkdtemp(path.join(tmpdir(), 'hosted-tool-turn-hooks-'));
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
        const ids = messageParts
          .map((part) => part.functionResponse?.id)
          .filter((id): id is string => typeof id === 'string');
        committedToolResultIds.push(ids);
        timeline.push(`commit:${ids.join(',')}`);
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
          daemonPromptId: 'prompt-hooks',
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
    for (const lane of shellLanes) await lane.publisher?.close();
    vi.restoreAllMocks();
    await session?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('keeps every Hook invocation outside the parallel read-only window while still parallelizing the reads', async () => {
    turn = createTurn({ hooks: recordingHooks() });
    const calls = makeReadCalls(4);
    installSequentialPrepare();
    const reads = gatedReads();
    const range = vi.spyOn(session.authority, 'eventsInSequenceRange');

    const running = runBatch(calls);
    await waitFor(() => expect(reads.gates.size).toBe(4));
    // Hooks present must not silently force the read-only run serial.
    expect(reads.peak).toBe(4);
    for (const id of ['exec-3', 'exec-1', 'exec-2', 'exec-0'])
      reads.gates.get(id)!.resolve();
    const responses = await running;
    // A whole-log read would decode all compressed history on every batch.
    expect(range.mock.calls.filter(([from]) => from <= 1)).toEqual([]);

    expect(responseIds(responses)).toEqual(['c-0', 'c-1', 'c-2', 'c-3']);
    const firstExec = timeline.findIndex((e) => e.startsWith('exec-start:'));
    const lastExecEnd = timeline
      .map((e) => e.startsWith('exec-end:'))
      .lastIndexOf(true);
    const preTool = timeline
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) =>
        entry.startsWith(`hook:${HookEventName.PreToolUse}:`),
      );
    const postTool = timeline
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) =>
        entry.startsWith(`hook:${HookEventName.PostToolUse}:`),
      );

    // Every PreToolUse decision precedes the first dispatch, in model order.
    expect(preTool.map(({ entry }) => entry)).toEqual(
      calls.map((c) => `hook:${HookEventName.PreToolUse}:${c.callId}`),
    );
    expect(Math.max(...preTool.map(({ index }) => index))).toBeLessThan(
      firstExec,
    );
    // Every outcome Hook follows the last execution and every result commit,
    // in model order, with the batch Hook last.
    expect(postTool.map(({ entry }) => entry)).toEqual(
      calls.map((c) => `hook:${HookEventName.PostToolUse}:${c.callId}`),
    );
    expect(Math.min(...postTool.map(({ index }) => index))).toBeGreaterThan(
      lastExecEnd,
    );
    expect(committedToolResultIds).toEqual([
      ['c-0'],
      ['c-1'],
      ['c-2'],
      ['c-3'],
    ]);
    expect(timeline.at(-1)).toBe(
      `hook:${HookEventName.PostToolBatch}:${calls.map((c) => c.callId).join(':')}`,
    );
    // No Hook ever ran between two executions of the same batch.
    const window = timeline.slice(firstExec, lastExecEnd + 1);
    expect(window.filter((e) => e.startsWith('hook:'))).toEqual([]);

    await turn.consumeResults();
    await turn.finish();
  });

  it('selects PostToolUseFailure per call in model order even when the failing read settles first', async () => {
    turn = createTurn({ hooks: recordingHooks() });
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
            responseParts: [{ text: 'denied' }],
            error: { message: 'denied' },
          }
        : {
            executionStatus: 'success',
            responseParts: [{ text: `body:${id}` }],
          };
    });

    const running = runBatch(calls);
    await waitFor(() => expect(gates.size).toBe(3));
    gates.get('exec-1')!.resolve();
    gates.get('exec-2')!.resolve();
    gates.get('exec-0')!.resolve();
    await running;

    const outcomeHooks = timeline.filter(
      (e) =>
        e.startsWith(`hook:${HookEventName.PostToolUse}:`) ||
        e.startsWith(`hook:${HookEventName.PostToolUseFailure}:`),
    );
    expect(outcomeHooks).toEqual([
      `hook:${HookEventName.PostToolUse}:c-0`,
      `hook:${HookEventName.PostToolUseFailure}:c-1`,
      `hook:${HookEventName.PostToolUse}:c-2`,
    ]);
    await turn.consumeResults();
    await turn.finish();
  });

  it.each([{ mcpPresent: true }, { mcpPresent: false }])(
    'passes the serial lane broker timeout and unknown-wait flag to parallel reads (mcpPresent: $mcpPresent)',
    async ({ mcpPresent }) => {
      turn = createTurn({
        mcp: mcpPresent ? mcpSession(() => undefined) : undefined,
      });
      const calls = makeReadCalls(3);
      installSequentialPrepare();
      const reads = gatedReads();

      const running = runBatch(calls);
      await waitFor(() => expect(reads.gates.size).toBe(3));
      expect(reads.peak).toBe(3);
      for (const id of ['exec-2', 'exec-0', 'exec-1'])
        reads.gates.get(id)!.resolve();
      await running;

      expect(broker.execute).toHaveBeenCalledTimes(3);
      expect(
        broker.execute.mock.calls.map(([id, , , timeout, waitUnknown]) => [
          id,
          timeout,
          waitUnknown,
        ]),
      ).toEqual([
        ['exec-0', mcpPresent ? 630_000 : undefined, mcpPresent],
        ['exec-1', mcpPresent ? 630_000 : undefined, mcpPresent],
        ['exec-2', mcpPresent ? 630_000 : undefined, mcpPresent],
      ]);
      await turn.consumeResults();
      await turn.finish();
    },
  );

  it('never parallelizes a read-only tool name that the MCP owner claims', async () => {
    turn = createTurn({ mcp: mcpSession(() => MCP_INVOKE) });
    const calls = makeReadCalls(3);
    installSequentialPrepare();

    let inFlight = 0;
    let peak = 0;
    const gates = new Map<string, Deferred>();
    broker.execute.mockImplementation(async (id: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      const gate = deferred();
      gates.set(id, gate);
      try {
        await gate.promise;
        return { executionStatus: 'success', responseParts: [{ text: 'ok' }] };
      } finally {
        inFlight--;
      }
    });

    const running = runBatch(calls);
    for (let i = 0; i < calls.length; i++) {
      await waitFor(() => expect(gates.size).toBe(i + 1));
      await flushEventLoop();
      expect(gates.size).toBe(i + 1);
      expect(peak).toBe(1);
      gates.get(`exec-${i}`)!.resolve();
    }
    const responses = await running;
    expect(peak).toBe(1);
    expect(responseIds(responses)).toEqual(['c-0', 'c-1', 'c-2']);
    expect(
      broker.execute.mock.calls.map(([, , , timeout, waitUnknown]) => [
        timeout,
        waitUnknown,
      ]),
    ).toEqual([
      [630_000, true],
      [630_000, true],
      [630_000, true],
    ]);
    await turn.consumeResults();
    await turn.finish();
  });

  /** A publication owner whose renew arm the test drives by hand. */
  function publicationFixture(renew: () => Promise<unknown>) {
    const grantOps: string[] = [];
    let originalBinding: unknown;
    let envelope: unknown;
    const request = vi.fn(async (route: string, body: unknown) => {
      if (route === '/grants') {
        const operation = (body as { operation: string }).operation;
        grantOps.push(operation);
        if (operation === 'reserve') {
          originalBinding = (body as { binding: unknown }).binding;
          return { state: 'OPEN' };
        }
        if (operation === 'renew') return await renew();
        return { state: 'NOT_STARTED' };
      }
      if (route.endsWith('/finished'))
        return { binding: originalBinding, result: envelope };
      if (route.endsWith('/admissions/prepare'))
        return session.resources.publish(
          'managed-tool-outcome',
          Buffer.from(JSON.stringify(body)),
        );
      throw new Error('Unexpected publication route ' + route);
    });
    const owner = {
      owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
      request,
      rememberAdmission: vi.fn(),
    } as unknown as HttpToolPublicationOwner;
    return {
      owner,
      grantOps,
      setEnvelope: (value: unknown) => {
        envelope = value;
      },
    };
  }

  async function shellBatchFixture(renew: () => Promise<unknown>) {
    const fixture = publicationFixture(renew);
    const manifest = await session.resources.publish(
      'managed-tool-result-manifest',
      Buffer.from('{}'),
    );
    const envelope = {
      executionStatus: 'success' as const,
      responseParts: [{ text: 'hi' }],
      capture: {
        manifest,
        captureStatus: 'complete' as const,
        captureReason: null,
        previewTruncated: false,
        deliveryStatus: 'pending' as const,
      },
    };
    fixture.setEnvelope(envelope);
    broker.prepareV3.mockResolvedValue({
      executionCallId: 'exec-shell',
      runtimeBindingId: 'binding-1',
      bindingGeneration: '1',
    });
    broker.executeV3.mockResolvedValue(envelope);
    turn = createTurn({
      publication: { owner: fixture.owner, captureBytes: 1024 * 1024 },
      shell: true,
    });
    const shellCall: ToolCallRequestInfo = {
      name: 'run_shell_command',
      callId: 'shell-6',
      args: { command: 'printf hi' },
      isClientInitiated: false,
      prompt_id: 'prompt-hooks',
    };
    return { fixture, shellCall };
  }

  it('renews the publication lease while six read-only executions are in flight without disturbing them', async () => {
    const renewGate = deferred<unknown>();
    const { fixture, shellCall } = await shellBatchFixture(
      async () => await renewGate.promise,
    );
    const calls = [...makeReadCalls(6), shellCall];
    installSequentialPrepare();
    const reads = gatedReads();
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const clears = vi.spyOn(globalThis, 'clearInterval');

    const running = runBatch(calls);
    await waitFor(() => expect(reads.gates.size).toBe(6));
    expect(reads.peak).toBe(6);
    expect(broker.executeV3).not.toHaveBeenCalled();

    const renewal = intervals.mock.calls.find(([, ms]) => ms === 10_000);
    expect(renewal).toBeDefined();
    expect(fixture.grantOps).toEqual(['reserve']);
    (renewal![0] as () => void)();
    await waitFor(() => expect(fixture.grantOps).toEqual(['reserve', 'renew']));

    // The in-flight renewal neither aborts nor serializes the reads.
    expect(reads.inFlight).toBe(6);
    renewGate.resolve({ state: 'OPEN' });
    for (const id of [
      'exec-5',
      'exec-3',
      'exec-1',
      'exec-4',
      'exec-2',
      'exec-0',
    ])
      reads.gates.get(id)!.resolve();

    const responses = await running;
    expect(responseIds(responses)).toEqual(calls.map((c) => c.callId));
    expect(committedToolResultIds).toEqual(calls.map((c) => [c.callId]));
    expect(broker.cancel).not.toHaveBeenCalled();
    const handle = intervals.mock.results[
      intervals.mock.calls.indexOf(renewal!)
    ]?.value as NodeJS.Timeout;
    expect(clears.mock.calls.filter(([id]) => id === handle)).toHaveLength(1);
    await turn.consumeResults();
    await turn.finish();
  });

  it('keeps a failed lease renewal from disturbing the parallel reads', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const { fixture, shellCall } = await shellBatchFixture(async () => {
      throw new Error('renew refused');
    });
    const calls = [...makeReadCalls(6), shellCall];
    installSequentialPrepare();
    const reads = gatedReads();
    const intervals = vi.spyOn(globalThis, 'setInterval');

    const running = runBatch(calls);
    await waitFor(() => expect(reads.gates.size).toBe(6));
    (intervals.mock.calls.find(([, ms]) => ms === 10_000)![0] as () => void)();
    await waitFor(() =>
      expect(
        stderr.mock.calls.some(([line]) =>
          String(line).includes('Tool publication renewal failed'),
        ),
      ).toBe(true),
    );
    expect(fixture.grantOps).toEqual(['reserve', 'renew']);
    expect(reads.inFlight).toBe(6);
    expect(broker.cancel).not.toHaveBeenCalled();

    for (const gate of reads.gates.values()) gate.resolve();
    const responses = await running;
    expect(responseIds(responses)).toEqual(calls.map((c) => c.callId));
    expect(committedToolResultIds).toEqual(calls.map((c) => [c.callId]));
    await turn.consumeResults();
    await turn.finish();
  });

  it('settles an in-flight renewal before cancelling reservations, clears the renewal timer once, and cancels each reservation once', async () => {
    const renewGate = deferred<unknown>();
    let renewSettled = false;
    const { fixture, shellCall } = await shellBatchFixture(async () => {
      try {
        return await renewGate.promise;
      } finally {
        renewSettled = true;
      }
    });
    const calls = [...makeReadCalls(6), shellCall];
    installSequentialPrepare();

    const gates = new Map<string, Deferred>();
    const settled = new Set<string>();
    broker.execute.mockImplementation(async (id: string) => {
      const gate = deferred();
      gates.set(id, gate);
      try {
        await gate.promise;
        if (id === 'exec-2') throw new Error('fatal read failure');
        return { executionStatus: 'success', responseParts: [{ text: 'ok' }] };
      } finally {
        settled.add(id);
      }
    });
    const cancelOrder: string[] = [];
    const renewSettledAtCancel: boolean[] = [];
    broker.cancel.mockImplementation(async (id: string) => {
      renewSettledAtCancel.push(renewSettled);
      cancelOrder.push(id);
    });
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const clears = vi.spyOn(globalThis, 'clearInterval');

    const running = runBatch(calls);
    await waitFor(() => expect(gates.size).toBe(6));
    const renewal = intervals.mock.calls.find(([, ms]) => ms === 10_000)!;
    (renewal[0] as () => void)();
    await waitFor(() => expect(fixture.grantOps).toEqual(['reserve', 'renew']));

    gates.get('exec-2')!.resolve();
    await waitFor(() => expect(settled.has('exec-2')).toBe(true));
    for (const id of ['exec-0', 'exec-1', 'exec-3', 'exec-4', 'exec-5'])
      gates.get(id)!.resolve();
    await flushEventLoop();
    renewGate.resolve({ state: 'OPEN' });

    const rejection: unknown = await running.catch((cause) => cause);
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(
      ((rejection as HostedToolRecoveryRequiredError).cause as Error).message,
    ).toBe('fatal read failure');
    expect(settled.size).toBe(6);
    expect(committedToolResultIds).toEqual([]);
    // No reservation is cancelled while a renewal is still in flight.
    expect(renewSettledAtCancel).toEqual(cancelOrder.map(() => true));
    expect(cancelOrder.sort()).toEqual([
      'exec-0',
      'exec-1',
      'exec-2',
      'exec-3',
      'exec-4',
      'exec-5',
      'exec-shell',
    ]);
    expect(new Set(cancelOrder).size).toBe(cancelOrder.length);
    const handle = intervals.mock.results[intervals.mock.calls.indexOf(renewal)]
      ?.value as NodeJS.Timeout;
    expect(clears.mock.calls.filter(([id]) => id === handle)).toHaveLength(1);
    expect(broker.executeV3).not.toHaveBeenCalled();
  });
});
