/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
  type HostedShellTurnOptions,
} from './hosted-workspace-tool-turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { monitorUnitNameOf } from '@qwen-code/qwen-code-core/managed-runtime/managed-monitor-protocol.js';
import {
  parts,
  monitorCall,
  backgroundCall,
  useHostedWorkspaceToolTurnFixture,
} from './__tests__/hosted-workspace-tool-turn-fixture.js';

const broker = vi.hoisted(() => ({
  capabilityDigest:
    'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91',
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
}));
const enablement = vi.hoisted(() => ({ childRun: true, monitorRun: true }));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    readonly runtimeSessionId = 'prompt';
    readonly capabilityDigest = broker.capabilityDigest;
    private claim?: string;
    mountClaim = () => this.claim;
    toolMeasurements = broker.toolMeasurements;
    releaseToolMeasurements = broker.releaseToolMeasurements;
    fileHistory = broker.fileHistory;
    authorizeLifecycle = broker.authorizeLifecycle;
    readWorkspaceContext = broker.readWorkspaceContext;
    warm = broker.warm;
    resolveCapabilities = broker.resolveCapabilities;
    acquire = (...args: unknown[]) => {
      this.claim = `claim-${broker.acquire.mock.calls.length + 1}`;
      return broker.acquire(...args);
    };
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = broker.release;
    releaseMount = broker.releaseMount;
    registerPublisher = broker.registerPublisher;
    acknowledge = broker.acknowledge;
    backgroundProcessStatus = broker.backgroundProcessStatus;
    status = broker.status;
    monitorControl = broker.monitorControl;
  },
}));
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js')
      >();
    return {
      ...actual,
      assertManagedSessionDomainEnabled: (
        domain: Parameters<typeof actual.assertManagedSessionDomainEnabled>[0],
      ) => {
        if (domain === 'monitor_run' && !enablement.monitorRun) {
          throw new actual.ManagedSessionRecordError(
            'domain monitor_run is registered but not enabled for submission.',
          );
        }
        actual.assertManagedSessionDomainEnabled(domain);
      },
      assertManagedSessionChildRunKindEnabled: (kind: string) => {
        if (kind === 'shell' && !enablement.childRun) {
          throw new actual.ManagedSessionRecordError(
            'domain child_run kind shell is registered but not enabled for submission.',
          );
        }
        actual.assertManagedSessionChildRunKindEnabled(kind);
      },
    };
  },
);

let root: string;
let session: ManagedSession;
let harness: ReturnType<typeof createManagedHarnessHandle>;
let turn: HostedWorkspaceToolTurn;
let commit: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4];
const messageFitsInline = vi.fn<
  ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
>(() => true);
let waiters: HostedApprovalWaiters;
let expectWritesStopped: boolean;
const fixtureAccessors = {
  get root() {
    return root;
  },
  set root(value: string) {
    root = value;
  },
  get session() {
    return session;
  },
  set session(value: ManagedSession) {
    session = value;
  },
  get harness() {
    return harness;
  },
  set harness(value: ReturnType<typeof createManagedHarnessHandle>) {
    harness = value;
  },
  get turn() {
    return turn;
  },
  set turn(value: HostedWorkspaceToolTurn) {
    turn = value;
  },
  get commit() {
    return commit;
  },
  set commit(value: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4]) {
    commit = value;
  },
  messageFitsInline,
  get waiters() {
    return waiters;
  },
  set waiters(value: HostedApprovalWaiters) {
    waiters = value;
  },
  get expectWritesStopped() {
    return expectWritesStopped;
  },
  set expectWritesStopped(value: boolean) {
    expectWritesStopped = value;
  },
};
const { backgroundTurnRig, monitorTurnRig } = useHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  fixtureAccessors,
);

describe('hosted Monitor admission arm', () => {
  const DETACHED: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Monitor watch started under unit qwen-mon-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
      },
    ],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };

  it('admits, dispatches and attaches through the monitor funnel', async () => {
    const { call, parts } = monitorCall();
    const rig = monitorTurnRig(DETACHED);
    turn = rig.turn;
    const result = await rig.turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );

    expect(result[0]?.functionResponse?.response).toMatchObject({
      executionStatus: 'success',
    });
    expect(rig.monitors.calls.map(([name]) => name)).toEqual([
      'admit',
      'dispatchStarted',
      'attach',
    ]);
    const [admit] = rig.monitors.calls;
    expect(admit?.[1]).toMatchObject({
      monitorId: 'monitor-execution',
      ownerScopeId: session.authority.sessionHeader.sessionKey.sessionId,
      executionCallId: 'monitor-execution',
      maxEvents: 1_000,
      idleTimeoutMs: 300_000,
      debounceMs: 1_000,
    });
    const [, , attach] = rig.monitors.calls;
    expect(attach?.[1]).toMatchObject({
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    const receipt = (attach?.[1] as { receipt: Record<string, unknown> })
      .receipt;
    expect(receipt['executionCallId']).toBe('monitor-execution');
    expect(receipt['bindingGeneration']).toBe('1');
    expect(receipt['unitName']).toMatch(/^qwen-mon-/);
    expect(broker.acknowledgeV3).toHaveBeenCalledWith('monitor-execution', {
      executionCallId: 'monitor-execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    const receipts = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.receipt');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.payload).toMatchObject({
      executionCallId: 'monitor-execution',
      resultRef: null,
      resources: [],
    });
    // A fresh accept starts exactly one observation lifecycle on the Session.
    expect(rig.options.monitorLoops?.has('monitor-execution')).toBe(true);
  });

  it("stops the watch through its own Runtime call on the turn's broker (#13896)", async () => {
    const { call, parts } = monitorCall();
    const rig = monitorTurnRig(DETACHED);
    turn = rig.turn;
    await rig.turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );
    const runtimeCallId = broker.prepareV3.mock.calls.at(-1)![0];
    broker.monitorControl.mockResolvedValue({
      operationId: runtimeCallId,
      state: 'unknown',
    });
    Object.assign(rig.monitors, { blockedRuntimeLost: vi.fn(async () => {}) });
    // The worker derived the watch's unit from the Runtime call, not from
    // the execution id: the stop must name that call to reach the watch.
    await rig.options
      .monitorLoops!.get('monitor-execution')!
      .stop('runtime_lost');
    expect(broker.monitorControl).toHaveBeenCalledExactlyOnceWith({
      kind: 'monitor-stop',
      sessionKey: session.authority.sessionHeader.sessionKey,
      operationId: 'monitor-execution',
      targetOperationId: runtimeCallId,
    });
    expect(runtimeCallId).not.toBe('monitor-execution');
    // ...the very unit the start receipt recorded.
    const attach = rig.monitors.calls.find(([name]) => name === 'attach')!;
    expect(
      (attach[1] as { receipt: Record<string, unknown> }).receipt['unitName'],
    ).toBe(monitorUnitNameOf(runtimeCallId));
  });

  it('drives a Monitor through the publication lane exactly where production admits it', async () => {
    const { call, parts } = monitorCall();
    const descriptor = { url: 'http://127.0.0.1:9/lane-mon', token: 'tok' };
    const lane: HostedShellTurnOptions = {
      resources: {} as never,
      assertWritable: async () => undefined,
      monitorLoops: undefined as Map<string, unknown> | undefined,
      publisher: {
        start: async () => descriptor,
        register: vi.fn(),
        setMonitorObserver: vi.fn(),
        settleAttached: async () => undefined,
        close: async () => undefined,
      } as never,
    } as unknown as HostedShellTurnOptions;
    const rig = monitorTurnRig(DETACHED, { lane });
    turn = rig.turn;
    const result = await turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );
    expect(result[0]?.functionResponse?.response).toMatchObject({
      executionStatus: 'success',
    });
    // The lane carries the Session publisher for the detached family:
    // installed once, fed with the monitoring capture, and its attach
    // drives the observation loop to resume through the same lane.
    expect(broker.registerPublisher).toHaveBeenCalledTimes(1);
    expect(broker.prepareV3).toHaveBeenCalledTimes(1);
    expect(broker.executeV3).toHaveBeenCalledTimes(1);
    expect(rig.monitors.calls.map(([name]) => name)).toEqual([
      'admit',
      'dispatchStarted',
      'attach',
    ]);
    const register = lane.publisher!.register as ReturnType<typeof vi.fn>;
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]![0]).toMatchObject({
      capture: {
        executionCallId: 'monitor-execution',
        background: true,
        monitoring: true,
      },
    });
    // Same identity rule as the background Shell: the registered reference
    // is the v3 dispatch reference the worker replays at prepare (#13532 A4).
    expect(
      (register.mock.calls[0]![0] as { reference: { argsDigest: string } })
        .reference.argsDigest,
    ).toBe(broker.prepareV3.mock.calls[0]![1]);
    expect(rig.options.monitorLoops?.has('monitor-execution')).toBe(true);
  });

  it('settles a proven-unstarted monitor as start_failed', async () => {
    const { call, parts } = monitorCall();
    const rejectedStart: ToolResultEnvelope = {
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: {
        message:
          'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
      },
    };
    const rig = monitorTurnRig(rejectedStart);
    turn = rig.turn;
    await rig.turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );
    expect(rig.monitors.calls.map(([name]) => name)).toEqual([
      'admit',
      'dispatchStarted',
      'settleFailed',
    ]);
    expect(rig.monitors.calls.at(-1)?.[1]).toEqual({
      id: 'monitor-execution',
      params: { stopReason: 'start_failed', started: false },
    });
    expect(rig.order).toEqual([
      'assistant',
      'reserve',
      'execute',
      'close_not_started',
      'tool_result',
    ]);
  });

  it('rejects an unproven not_started refuse before settling the watch record', async () => {
    const { call, parts } = monitorCall();
    const rejectedStart: ToolResultEnvelope = {
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: {
        message:
          'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
      },
    };
    const rig = monitorTurnRig(rejectedStart, { notStartedProven: false });
    turn = rig.turn;
    await expect(
      rig.turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    // The authoritative proof failed: the record stays un-settled rather
    // than claiming a failure that never happened.
    expect(rig.monitors.calls.some(([name]) => name === 'settleFailed')).toBe(
      false,
    );
  });

  it('never borrows the Shell process ledger to settle an unproven watch record', async () => {
    // The absence fallback is scoped to `request?.background`. A monitor_run
    // record has a separate lifecycle owner, so an unproven grant close must
    // not be rescued by the background process ledger — not even when that
    // ledger reports no process at all.
    const { call, parts } = monitorCall();
    const rejectedStart: ToolResultEnvelope = {
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: {
        message:
          'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
      },
    };
    const rig = monitorTurnRig(rejectedStart, { notStartedProven: false });
    turn = rig.turn;
    // Even a ledger answer that *would* prove absence for a background Shell
    // must never be read on the Monitor path.
    broker.backgroundProcessStatus.mockResolvedValue(undefined);
    await expect(
      rig.turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

    expect(broker.backgroundProcessStatus).not.toHaveBeenCalled();
    expect(rig.monitors.calls.some(([name]) => name === 'settleFailed')).toBe(
      false,
    );
  });

  it('does not override a grant owner that reports the Shell started', async () => {
    const { call, parts } = backgroundCall();
    const rejectedStart: ToolResultEnvelope = {
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: {
        message:
          'Background Shell requires a delegated Linux cgroup v2 directory on this Runtime.',
      },
    };
    const rig = backgroundTurnRig(rejectedStart, { notStartedProven: false });
    turn = rig.turn;
    broker.backgroundProcessStatus.mockResolvedValue(undefined);
    await expect(
      rig.turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.backgroundProcessStatus).not.toHaveBeenCalled();
    expect(
      rig.orchestrator.calls.some(([name]) => name === 'settleFailed'),
    ).toBe(false);
  });

  it('resumes a live watch on an accept replay whose loop was lost', async () => {
    const { call, parts } = monitorCall();
    const rig = monitorTurnRig(DETACHED);
    turn = rig.turn;
    await rig.turn.execute(
      [call],
      parts,
      'model',
      new AbortController().signal,
    );
    expect(rig.options.monitorLoops?.has('monitor-execution')).toBe(true);
    // The process that owned the observation loop is gone; the journal
    // keeps the record running and its receipt, so the next accept for it
    // must resume the loop or the run never settles again.
    rig.options.monitorLoops = new Map();
    const accept = (
      rig.turn as unknown as {
        acceptMonitor(
          request: {
            call: ToolCallRequestInfo;
            input: Record<string, unknown>;
          },
          executionCallId: string,
          saved: Record<string, string>,
          result: ToolResultEnvelope,
          model: string,
        ): Promise<Part[]>;
      }
    ).acceptMonitor.bind(rig.turn);
    const retried = await accept(
      { call, input: call.args as Record<string, unknown> },
      'monitor-execution',
      {
        publicationId: 'publication-1',
        publicationToken: 'token-1',
        runtimeBindingId: 'binding-1',
        bindingGeneration: '1',
        runtimeCallId: 'rt',
      },
      DETACHED,
      'model',
    );
    expect(retried[0]?.functionResponse?.response).toMatchObject({
      executionStatus: 'success',
    });
    expect(rig.options.monitorLoops?.has('monitor-execution')).toBe(true);
    expect(
      rig.monitors.calls.filter(([name]) => name === 'attach'),
    ).toHaveLength(1);
  });

  it('refuses a background request on a Session whose flow has no publication lane', async () => {
    enablement.childRun = true;
    const { call: shellCall, parts } = backgroundCall();
    const bare = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      {
        resources: {} as never,
        assertWritable: async () => undefined,
      } as never,
      undefined,
      undefined,

      {
        childRuns: {
          admit: async () => undefined,
          dispatchStarted: async () => undefined,
          attach: async () => undefined,
          settleFailed: async () => undefined,
          record: () => undefined,
          settleExited: async () => undefined,
        } as never,
      },
    );
    const result = await bare.execute(
      [shellCall],
      parts,
      'model',
      new AbortController().signal,
    );
    // shell-mode has no publication lane for the detached family, so the
    // request refuses at admission instead of travelling v2 and failing 409.
    expect(result[0]?.functionResponse?.response).toMatchObject({
      error:
        'Hosted Shell requires a foreground command in the saved directory. Background jobs and Monitor are unavailable; correct the arguments before retrying.',
    });
  });

  it('does not let one failed resume poison every later one', async () => {
    const publisher = {
      setMonitorObserver: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('observer bridge gone');
        })
        .mockImplementation(() => undefined),
    };
    const commandRef = await session.resources.publish(
      'managed-tool-args',
      Buffer.from(JSON.stringify({ command: 'true' }), 'utf8'),
    );
    const record = {
      monitorId: 'monitor-x',
      commandRef,
      maxEvents: 100,
      idleTimeoutMs: 60_000,
      debounceMs: 1_000,
      startReceiptRef: {
        resourceId: 'receipt-monitor-x',
        kind: 'managed-runtime-receipt',
        schemaVersion: 1,
        byteLength: 2,
        digest: 'a'.repeat(64),
      },
      stopReason: null,
      run: { runtime: { runtimeBindingId: 'binding-1', generation: '1' } },
    };
    const monitors = {
      record: (id: string) => (id === 'monitor-x' ? record : undefined),
    } as never;
    const shell: {
      monitorLoops: Map<string, unknown>;
      monitorWakeKick: () => void;
    } = {
      monitorLoops: new Map<string, unknown>(),
      monitorWakeKick: () => undefined,
    };
    const bare = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      {
        resources: {} as never,
        assertWritable: async () => undefined,
        ...shell,
      } as never,
      undefined,
      undefined,
      { monitors },
    );
    (bare as unknown as { publisher: unknown }).publisher = publisher;
    const resume = (
      bare as unknown as {
        resumeMonitorWatch: (
          executionCallId: string,
          runtimeCallId: string,
        ) => Promise<void>;
      }
    ).resumeMonitorWatch.bind(bare);
    await expect(resume('monitor-x', 'runtime-call-x')).rejects.toThrow(
      'observer bridge gone',
    );
    // The failed start leaves no dead loop behind to short-circuit the
    // retry that comes from a fresh accept.
    expect(shell.monitorLoops.has('monitor-x')).toBe(false);
    await expect(
      resume('monitor-x', 'runtime-call-x'),
    ).resolves.toBeUndefined();
    expect(shell.monitorLoops.has('monitor-x')).toBe(true);
  });

  it('records a monitor refusal without any funnel call on an empty session', async () => {
    const { call, parts } = monitorCall();
    const bare = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      {
        resources: {} as never,
        assertWritable: async () => {},
      } as never,
      undefined,
      undefined,
    );
    await expect(
      bare.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepareV3).not.toHaveBeenCalled();
  });

  it('refuses a Monitor on a Session that owns monitors but no v3 lane', async () => {
    enablement.monitorRun = true;
    const { call, parts } = monitorCall();
    const bare = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      async () => randomUUID(),
      () => true,
      {
        resources: {} as never,
        assertWritable: async () => undefined,
      } as never,
      undefined,
      undefined,
      { monitors: { record: () => undefined } as never },
    );
    await expect(
      bare.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
    // Owning monitors without a v3 lane must never send the Monitor
    // travelling v2 to the Runtime: it refuses at admission, accurately.
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepareV3).not.toHaveBeenCalled();
  });
});
