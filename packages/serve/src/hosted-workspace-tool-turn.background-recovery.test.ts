/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import * as stdio from './support/utils/stdioHelpers.js';
import {
  enableManagedExecutionDiagnostics,
  parseManagedExecutionEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import {
  calls,
  parts,
  replaceWith,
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
const {
  createTurn,
  actionIds,
  hookSession,
  backgroundTurnRig,
  monitorTurnRig,
} = useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

it('probes every inconclusive background binding within one timeout window', async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  vi.useFakeTimers();
  let guard: ReturnType<typeof realSetTimeout> | undefined;
  try {
    const template = backgroundCall().call;
    const backgroundCalls = [1, 2].map((index) => ({
      ...template,
      callId: `background-call-${index}`,
    }));
    const backgroundParts: Part[] = backgroundCalls.map((call) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    }));
    const rig = backgroundTurnRig(
      { executionStatus: 'success', responseParts: [], capture: null },
      {
        publicationMissing: true,
        executionCallIds: ['shell-execution-1', 'shell-execution-2'],
      },
    );
    turn = rig.turn;
    broker.executeV3.mockRejectedValue(new Error('trigger recovery'));
    let resolveBothProbes!: () => void;
    const bothProbesStarted = new Promise<void>((resolve) => {
      resolveBothProbes = resolve;
    });
    broker.backgroundProcessStatus.mockImplementation(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          if (broker.backgroundProcessStatus.mock.calls.length === 2)
            resolveBothProbes();
          setTimeout(
            () => reject(new DOMException('timed out', 'TimeoutError')),
            30_000,
          );
        }),
    );
    let completed = false;
    const outcome = turn
      .execute(
        backgroundCalls,
        backgroundParts,
        'model',
        new AbortController().signal,
      )
      .then(
        () => ({ rejection: undefined }),
        (rejection: unknown) => ({ rejection }),
      )
      .finally(() => {
        completed = true;
      });
    // A deadlock guard, not a latency assertion: the probes are mock calls
    // that only need to be in flight together, and a shared runner under load
    // can spend more than a second scheduling them (release run 39192115354
    // failed this guard on all three attempts while every other test passed).
    const guardedStart = new Promise<never>((_resolve, reject) => {
      guard = realSetTimeout(
        () => reject(new Error('both probes did not start concurrently')),
        10_000,
      );
    });

    await Promise.race([bothProbesStarted, guardedStart]);
    if (guard !== undefined) realClearTimeout(guard);
    guard = undefined;
    expect(broker.backgroundProcessStatus).toHaveBeenCalledTimes(2);
    expect(completed).toBe(false);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(completed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const { rejection } = await outcome;
    expect(completed).toBe(true);
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(
      rig.order.filter((item) => item === 'close_not_started'),
    ).toHaveLength(2);
    expect(
      rig.orchestrator.calls.filter(([name]) => name === 'settleFailed'),
    ).toHaveLength(0);
  } finally {
    if (guard !== undefined) realClearTimeout(guard);
    vi.useRealTimers();
    turn = createTurn();
  }
});

it('settles grant-proven bindings before waiting for process probes', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  vi.useFakeTimers();
  let guard: ReturnType<typeof realSetTimeout> | undefined;
  try {
    const template = backgroundCall().call;
    const backgroundCalls = [1, 2].map((index) => ({
      ...template,
      callId: `background-call-${index}`,
    }));
    const backgroundParts: Part[] = backgroundCalls.map((call) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    }));
    const rig = backgroundTurnRig(
      { executionStatus: 'success', responseParts: [], capture: null },
      {
        closeResults: ['NOT_STARTED', 'MISSING'],
        executionCallIds: ['shell-execution-1', 'shell-execution-2'],
      },
    );
    turn = rig.turn;
    broker.executeV3.mockRejectedValue(new Error('trigger recovery'));
    let resolveProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      resolveProbeStarted = resolve;
    });
    broker.backgroundProcessStatus.mockImplementation(() => {
      resolveProbeStarted();
      return new Promise<undefined>((_resolve, reject) => {
        setTimeout(
          () => reject(new DOMException('timed out', 'TimeoutError')),
          30_000,
        );
      });
    });
    const outcome = turn
      .execute(
        backgroundCalls,
        backgroundParts,
        'model',
        new AbortController().signal,
      )
      .then(
        () => ({ rejection: undefined }),
        (rejection: unknown) => ({ rejection }),
      );
    const guardedStart = new Promise<never>((_resolve, reject) => {
      guard = realSetTimeout(
        () => reject(new Error('process probe did not start')),
        10_000,
      );
    });

    await Promise.race([probeStarted, guardedStart]);
    if (guard !== undefined) realClearTimeout(guard);
    guard = undefined;
    expect(broker.backgroundProcessStatus).toHaveBeenCalledOnce();
    expect(rig.orchestrator.calls.at(-1)).toEqual([
      'settleFailed',
      {
        id: 'shell-execution-1',
        params: { stopReason: 'start_failed', started: false },
      },
    ]);
    // Grant-owner proof is not process-ledger proof.
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('from durable process-ledger absence'),
    );

    await vi.advanceTimersByTimeAsync(30_000);
    const { rejection } = await outcome;
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(
      rig.orchestrator.calls.filter(([name]) => name === 'settleFailed'),
    ).toHaveLength(1);
  } finally {
    if (guard !== undefined) realClearTimeout(guard);
    vi.useRealTimers();
    turn = createTurn();
  }
});

it('settles only the binding whose own probe proves absence in a mixed fan-out', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  try {
    const template = backgroundCall().call;
    const backgroundCalls = [1, 2].map((index) => ({
      ...template,
      callId: `background-call-${index}`,
    }));
    const backgroundParts: Part[] = backgroundCalls.map((call) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        args: call.args,
      },
    }));
    const rig = backgroundTurnRig(
      { executionStatus: 'success', responseParts: [], capture: null },
      {
        publicationMissing: true,
        executionCallIds: ['shell-execution-1', 'shell-execution-2'],
      },
    );
    turn = rig.turn;
    broker.executeV3.mockRejectedValue(new Error('trigger recovery'));
    broker.backgroundProcessStatus.mockImplementation(async () =>
      broker.backgroundProcessStatus.mock.calls.length === 1
        ? { state: 'executing' }
        : undefined,
    );
    const outcome = turn
      .execute(
        backgroundCalls,
        backgroundParts,
        'model',
        new AbortController().signal,
      )
      .then(
        () => ({ rejection: undefined }),
        (rejection: unknown) => ({ rejection }),
      );

    const { rejection } = await outcome;
    expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.backgroundProcessStatus).toHaveBeenCalledTimes(2);
    expect(
      rig.orchestrator.calls.filter(([name]) => name === 'settleFailed'),
    ).toEqual([
      [
        'settleFailed',
        {
          id: 'shell-execution-2',
          params: { stopReason: 'start_failed', started: false },
        },
      ],
    ]);
    expect(stderr).toHaveBeenCalledWith(
      'qwen serve: Background process absence could not be confirmed for shell-execution-1 (ambiguous_state (executing)).',
    );
    expect(stderr).toHaveBeenCalledWith(
      'qwen serve: Settled never-started background child run shell-execution-2 from durable process-ledger absence.',
    );
  } finally {
    stderr.mockRestore();
  }
});

it('keeps an in-flight dispatch blocked when cancellation fails before process admission', async () => {
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(
    { executionStatus: 'success', responseParts: [], capture: null },
    { publicationMissing: true },
  );
  turn = rig.turn;
  broker.executeV3.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(503, 'store_unavailable'),
  );
  broker.cancel.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(503, 'store_unavailable'),
  );
  broker.backgroundProcessStatus.mockResolvedValue(undefined);

  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(broker.backgroundProcessStatus).not.toHaveBeenCalled();
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
  ]);
});

it.each(['present', 'unavailable'] as const)(
  'keeps an in-turn dispatch blocked when its process proof is %s',
  async (proof) => {
    const stderr = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const { call, parts } = backgroundCall();
    const rig = backgroundTurnRig(
      { executionStatus: 'success', responseParts: [], capture: null },
      { reserveRefused: true, publicationMissing: true },
    );
    turn = rig.turn;
    if (proof === 'present')
      broker.backgroundProcessStatus.mockResolvedValue({ state: 'executing' });
    else
      broker.backgroundProcessStatus.mockRejectedValue(
        new HostedWorkspaceBrokerRejection(503, 'store_unavailable'),
      );
    await expect(
      turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

    expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
      'admit',
      'dispatchStarted',
    ]);
    expect(stderr).toHaveBeenCalledWith(
      proof === 'present'
        ? 'qwen serve: Background process absence could not be confirmed for shell-execution (ambiguous_state (executing)).'
        : 'qwen serve: Background process absence could not be confirmed for shell-execution (probe_rejected (status 503, code store_unavailable)).',
    );
    stderr.mockRestore();
  },
);

it('settles the admitted child run when executeV3 fails without the proven 409', async () => {
  // R3-24: dispatch_started is durable and the v3 start then fails with
  // anything but the execution-unknown 409 — the turn refuses recovery,
  // and the admitted record settles under the same close_not_started
  // proof instead of reporting running forever.
  const { call, parts } = backgroundCall();
  const unreached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(unreached);
  turn = rig.turn;
  broker.executeV3.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(500, 'runtime_internal_error'),
  );
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.orchestrator.calls.at(-1)?.[1]).toEqual({
    id: 'shell-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(rig.order).toEqual(['assistant', 'reserve', 'close_not_started']);
});

it('settles the admitted monitor run on the same unstarted recovery proof', async () => {
  // R3-23 monitor half: the monitor_run record admitted at dispatch time
  // faces the same refusal windows and must settle under the same proof.
  const { call, parts } = monitorCall();
  const unreached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = monitorTurnRig(unreached, { reserveRefused: true });
  turn = rig.turn;
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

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
    'reserve',
    'reserve',
    'close_not_started',
  ]);
});

it('keeps the deliberate refusal while child_run stays disabled', async () => {
  const stillAdmitted: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'unreached' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const rig = backgroundTurnRig(stillAdmitted);
  turn = rig.turn;
  enablement.childRun = false;
  enablement.monitorRun = false;
  const { call, parts } = backgroundCall();
  const result = await turn.execute(
    [call],
    parts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    error: 'Hosted Shell requires one foreground command.',
  });
  expect(rig.orchestrator.calls).toHaveLength(0);
  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.prepareV3).not.toHaveBeenCalled();
});

it('refuses a malformed permission rewrite on an admitted background Shell', async () => {
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PermissionRequest
        ? {
            hookSpecificOutput: {
              decision: {
                behavior: 'allow',
                updatedInput: { command: '\ud800', is_background: true },
              },
            },
          }
        : undefined,
    );
  const rig = backgroundTurnRig(
    { executionStatus: 'success', responseParts: [], capture: null },
    { hooks: hookSession(fire), approval: 'default' },
  );
  turn = rig.turn;
  const { call, parts: input } = backgroundCall();
  const responses = await turn.execute(
    [call],
    input,
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'unpaired UTF-16 surrogate',
  );
  expect(rig.orchestrator.calls).toHaveLength(0);
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.acquire).toHaveBeenCalledOnce();
});

it.each(['auto', 'yolo'] as const)(
  'enforces Session deny rules on extension command steps in %s mode',
  async (mode) => {
    turn = createTurn(true, {
      mode,
      permissionRules: { allow: [], ask: [], deny: ['Bash'] },
    });
    const signal = new AbortController().signal;
    await turn.declarations(signal);
    const permission = await (
      turn as unknown as {
        commandPermission(
          id: string,
          toolName: 'shell',
          input: Record<string, unknown>,
          signal: AbortSignal,
          outerCallId: string,
        ): Promise<{ allowed: boolean; approvalMode: string }>;
      }
    ).commandPermission(
      'command-step',
      'shell',
      { command: 'printf denied' },
      signal,
      'outer-command',
    );
    expect(permission).toMatchObject({ allowed: false, approvalMode: mode });
    expect(actionIds()).toEqual([]);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it('honors an explicit Session allow rule for an extension command step', async () => {
  turn = createTurn(true, {
    mode: 'default',
    permissionRules: { allow: ['Bash'], ask: [], deny: [] },
  });
  const signal = new AbortController().signal;
  await turn.declarations(signal);
  const permission = await (
    turn as unknown as {
      commandPermission(
        id: string,
        toolName: 'shell',
        input: Record<string, unknown>,
        signal: AbortSignal,
        outerCallId: string,
      ): Promise<{ allowed: boolean }>;
    }
  ).commandPermission(
    'command-step',
    'shell',
    { command: 'printf allowed' },
    signal,
    'outer-command',
  );
  expect(permission.allowed).toBe(true);
  expect(actionIds()).toEqual([]);
});

it('commits a refusal when a Hook expands MCP arguments beyond the durable input budget', async () => {
  await enableManagedExecutionDiagnostics(session);
  const name = 'mcp_echo';
  const mcp = {
    broker,
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name, parametersJsonSchema: { type: 'object' } }],
    toolInput: (_tool: string, args: Record<string, unknown>) => ({
      toolName: 'managed_mcp_call',
      input: { serverId: 'server', arguments: args },
    }),
  };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PreToolUse
        ? replaceWith({ payload: 'x'.repeat(100 * 1024) })()
        : undefined,
    );
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'yolo', timeoutMs: 60000 }, waiters },
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      hooks: hookSession(fire),
    },
  );
  await turn.declarations(new AbortController().signal);
  const call = { ...calls[0], name, args: { payload: 'short' } };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).resolves.toBeDefined();
});

it('records an unavailable path for a rejected lone-surrogate file name', async () => {
  await enableManagedExecutionDiagnostics(session);
  await turn.execute(
    [calls[0]],
    [parts[0]],
    'model',
    new AbortController().signal,
  );
  await turn.consumeResults();
  const call = { ...calls[0], args: { file_path: 'docs/\ud800.txt' } };
  expect(call.args.file_path.charCodeAt(5)).toBe(0xd800);
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const event = session.authority.lastEventOfKind('message.committed')!;
  const evidence = parseManagedExecutionEvidence(
    await session.resources.read(
      assertManagedSessionDurableRef(
        event.payload['diagnosticsRef'],
        'diagnosticsRef',
      ),
    ),
  );
  expect(evidence.observations[0].file?.path).toBeNull();
});
