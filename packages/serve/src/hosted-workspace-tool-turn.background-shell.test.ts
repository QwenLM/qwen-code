/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Part } from '@google/genai';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  HostedToolRecoveryRequiredError,
  type HostedShellTurnOptions,
  type HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import * as stdio from './support/utils/stdioHelpers.js';
import {
  calls,
  replaceWith,
  monitorCall,
  backgroundCall,
  capacityExhausted,
  retentionExhausted,
  CAPACITY_ANSWER,
  answerText,
  foregroundShell,
  foregroundParts,
  unreachedOutcome,
  setupHostedWorkspaceToolTurnFixture,
  type HostedBrokerMock,
  type HostedCommit,
  type HostedHarness,
  type HostedMessageFitsInline,
} from './__tests__/hosted-workspace-tool-turn-fixture.js';

const broker = vi.hoisted(() => {
  // Data properties, which the get trap below must not fabricate as mocks.
  const fns: Record<string, unknown> = {
    capabilityDigest: '',
    runtimeSessionId: undefined,
  };
  return new Proxy(fns, {
    get: (t, k: string) => (k in t ? t[k] : (t[k] = vi.fn())),
  }) as unknown as HostedBrokerMock;
});
const enablement = vi.hoisted(() => ({ childRun: true, monitorRun: true }));
const bound = vi.hoisted(() => ({
  runtime: undefined as { bindingId: string; generation: string } | undefined,
}));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => {
  const mocked = await (
    await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
  ).mockHostedWorkspaceBroker(importOriginal, broker);
  return {
    ...mocked,
    HostedWorkspaceBroker: class extends mocked.HostedWorkspaceBroker {
      readonly runtime = bound.runtime;
    },
  };
});
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) =>
    (
      await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
    ).mockManagedSessionRecords(importOriginal, enablement),
);

let root: string;
let session: ManagedSession;
let harness: HostedHarness;
let turn: HostedWorkspaceToolTurn;
let commit: HostedCommit;
let waiters: HostedApprovalWaiters;
let expectWritesStopped: boolean;
const messageFitsInline = vi.fn<HostedMessageFitsInline>(() => true);
const {
  createTurn,
  hookSession,
  backgroundTurnRig,
  monitorTurnRig,
  brokerStatusThroughCancel,
  runtimeItemStates,
  toolResultCount,
} = setupHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  () => ({
    root,
    session,
    harness,
    turn,
    commit,
    waiters,
    expectWritesStopped,
  }),
  (s) =>
    ({ root, session, harness, turn, commit, waiters, expectWritesStopped } =
      s),
  messageFitsInline,
);

it('only advertises foreground Shell on a Session without publication', async () => {
  turn = createTurn(true);
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).not.toContain('monitor');
  const shell = declarations.find((tool) => tool.name === 'run_shell_command');
  expect(shell?.parametersJsonSchema).not.toHaveProperty(
    'properties.is_background',
  );
  expect(shell?.description).not.toContain('detached');
  expect(shell?.description).toContain(
    'Shell file mutations are not backed up',
  );
});

it.each([true, false])(
  'advertises background Shell only while its kind is enabled (%s)',
  async (enabled) => {
    const rig = backgroundTurnRig({
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
    });
    turn = rig.turn;
    enablement.childRun = enabled;
    const declarations = await turn.declarations(new AbortController().signal);
    const shell = declarations.find(
      (tool) => tool.name === 'run_shell_command',
    );
    if (enabled)
      expect(shell?.parametersJsonSchema).toHaveProperty(
        'properties.is_background',
      );
    else
      expect(shell?.parametersJsonSchema).not.toHaveProperty(
        'properties.is_background',
      );
    expect(declarations.map((tool) => tool.name)).not.toContain('monitor');
  },
);

it.each([
  { enabled: true, isBackground: false },
  { enabled: false, isBackground: false },
  { enabled: true, isBackground: 'FaLsE' },
  { enabled: false, isBackground: 'FaLsE' },
])(
  'matches its advertised explicit foreground Shell contract (background enabled: $enabled, input: $isBackground)',
  async ({ enabled, isBackground }) => {
    const rig = backgroundTurnRig({
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
    });
    turn = rig.turn;
    enablement.childRun = enabled;
    const declarations = await turn.declarations(new AbortController().signal);
    const shell = declarations.find(
      (tool) => tool.name === 'run_shell_command',
    );
    const args = { command: 'echo hi', is_background: isBackground };
    const call = { ...calls[0], name: 'run_shell_command', args };
    const results = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    );
    if (enabled)
      expect(shell?.parametersJsonSchema).toHaveProperty(
        'properties.is_background',
      );
    else
      expect(shell?.parametersJsonSchema).not.toHaveProperty(
        'properties.is_background',
      );
    // R2-2: the marker is judged by its VALUE. A shut background gate
    // withdraws the declaration but must not refuse a call that spells the
    // lane's only mode out: the normalized payload still reaches the Broker.
    // The rig's own outcome is a fabricated not_started, so only the refusal
    // text and the forwarded payload are asserted here.
    expect(
      results[0]?.functionResponse?.response?.['error'] ?? '',
    ).not.toContain('foreground command');
    expect(broker.prepareV3).toHaveBeenCalledOnce();
    expect(broker.prepareV3.mock.calls[0]![1]).toBe(
      `sha256:${managedToolDigest({ command: 'echo hi', is_background: false })}`,
    );
    if (enabled) {
      expect(broker.executeV3).toHaveBeenCalledOnce();
      expect(JSON.parse(broker.executeV3.mock.calls[0]![1])).toMatchObject({
        toolName: 'run_shell_command',
        input: { command: 'echo hi', is_background: false },
      });
      expect(
        JSON.parse(broker.executeV3.mock.calls[0]![1]).input.is_background,
      ).toBe(false);
    }
    expect(rig.orchestrator.calls).toEqual([]);
  },
);

it('reports a malformed background flag without hiding admitted capabilities', async () => {
  const rig = backgroundTurnRig({
    executionStatus: 'not_started',
    responseParts: [],
    capture: null,
  });
  turn = rig.turn;
  const args = { command: 'echo hi', is_background: 'yes' };
  const call = { ...calls[0], name: 'run_shell_command', args };
  const results = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  const error = results[0]?.functionResponse?.response?.['error'];
  expect(error).toContain('is_background');
  expect(error).not.toContain('unavailable');
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(rig.orchestrator.calls).toEqual([]);
});

it.each([true, false])(
  'preserves extension Shell pins with background admission enabled (%s)',
  async (enabled) => {
    const pin = {
      extensionId: 'ext_11111111-1111-4111-8111-111111111111',
      packageRevision: 1,
      packageDigest: 'a'.repeat(64),
    };
    const rig = backgroundTurnRig(
      { executionStatus: 'not_started', responseParts: [], capture: null },
      {
        extensionConfig: {
          revision: 1,
          packages: [{ pin, assetRoot: path.join(root, 'extension-assets') }],
        },
      },
    );
    turn = rig.turn;
    enablement.childRun = enabled;
    const declarations = await turn.declarations(new AbortController().signal);
    const shell = declarations.find(
      (tool) => tool.name === 'run_shell_command',
    );
    expect(shell?.parametersJsonSchema).toHaveProperty(
      'properties.extension_context.oneOf',
      [
        {
          properties: Object.fromEntries(
            Object.entries(pin).map(([key, value]) => [key, { const: value }]),
          ),
        },
      ],
    );
    expect(shell?.description).toContain('$QWEN_EXTENSION_ROOT');
    expect(shell?.description).toContain(
      'cwd stays the Session working directory',
    );
    if (enabled)
      expect(shell?.parametersJsonSchema).toHaveProperty(
        'properties.is_background',
      );
    else {
      expect(shell?.parametersJsonSchema).not.toHaveProperty(
        'properties.is_background',
      );
      expect(shell?.description).toContain(
        'Shell file mutations are not backed up',
      );
    }
    expect(declarations.map((tool) => tool.name)).not.toContain('monitor');
  },
);

it.each([true, false])(
  'advertises Monitor only while its domain is enabled (%s)',
  async (enabled) => {
    const rig = monitorTurnRig({
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
    });
    turn = rig.turn;
    enablement.monitorRun = enabled;
    const declarations = await turn.declarations(new AbortController().signal);
    expect(declarations.some((tool) => tool.name === 'monitor')).toBe(enabled);
  },
);

it('keeps the SSH foreground-only declaration and admission free of detached tools', async () => {
  const outcome: ToolResultEnvelope = {
    executionStatus: 'not_started',
    responseParts: [],
    capture: null,
  };
  const rig = backgroundTurnRig(outcome, { foregroundOnly: true });
  turn = rig.turn;
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
    'web_fetch',
    'run_shell_command',
    'get_worker_info',
  ]);
  const shell = declarations.find((tool) => tool.name === 'run_shell_command');
  expect(shell?.parametersJsonSchema).not.toHaveProperty(
    'properties.is_background',
  );
  expect(shell?.description).not.toContain('detached');
  const background = backgroundCall();
  const result = await turn.execute(
    [background.call],
    background.parts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toHaveProperty('error');
  expect(rig.orchestrator.calls).toEqual([]);
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
});

it('refuses SSH foreground-only Monitor before any Runtime or publication admission', async () => {
  const rig = monitorTurnRig(
    { executionStatus: 'not_started', responseParts: [], capture: null },
    { foregroundOnly: true },
  );
  turn = rig.turn;
  const monitor = monitorCall();
  await expect(
    turn.execute(
      [monitor.call],
      monitor.parts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(rig.monitors.calls).toEqual([]);
  expect(rig.order).toEqual([]);
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
});

describe('on a Worker that runs packages in plain process groups', () => {
  const signal = new AbortController().signal;
  const unstarted: ToolResultEnvelope = {
    executionStatus: 'not_started',
    responseParts: [],
    capture: null,
  };
  const lane = (): HostedShellTurnOptions => ({
    resources: {} as never,
    assertWritable: async () => undefined,
  });
  const refused = 'are unavailable on this Worker';

  it('refuses a background Shell alone and keeps its declaration', async () => {
    const declared = await backgroundTurnRig(unstarted, {
      lane: lane(),
    }).turn.declarations(signal);
    broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
    const rig = backgroundTurnRig(unstarted, { lane: lane() });
    turn = rig.turn;
    // A saved approval is checked against the declaration.
    expect(await turn.declarations(signal)).toEqual(declared);
    const { call, parts } = backgroundCall();
    const result = await turn.execute(
      [foregroundShell, call],
      [...foregroundParts, ...parts],
      'model',
      signal,
    );
    expect(result[1]?.functionResponse?.response?.['error']).toContain(refused);
    expect(broker.prepareV3).toHaveBeenCalledOnce();
    expect(rig.orchestrator.calls).toEqual([]);
    expect(broker.registerPublisher).not.toHaveBeenCalled();
    expect(broker.resolveCapabilities).not.toHaveBeenCalled();
  });

  it('refuses a Monitor', async () => {
    broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
    const rig = monitorTurnRig(unstarted, { lane: lane() });
    turn = rig.turn;
    const { call, parts } = monitorCall();
    const result = await turn.execute([call], parts, 'model', signal);
    expect(result[0]?.functionResponse?.response?.['error']).toContain(refused);
    expect(rig.monitors.calls).toEqual([]);
    expect(broker.prepareV3).not.toHaveBeenCalled();
  });

  it('refuses a background Shell that a Hook asked for', async () => {
    broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
    const hooks = hookSession(
      vi
        .fn<HostedHookSession['fire']>()
        .mockImplementation(async (event) =>
          event === HookEventName.PreToolUse
            ? replaceWith({ command: 'echo hi', is_background: true })()
            : undefined,
        ),
    );
    const rig = backgroundTurnRig(unstarted, { lane: lane(), hooks });
    turn = rig.turn;
    const result = await turn.execute(
      [foregroundShell],
      foregroundParts,
      'model',
      signal,
    );
    expect(result[0]?.functionResponse?.response?.['error']).toContain(refused);
    expect(rig.orchestrator.calls).toEqual([]);
    expect(broker.prepareV3).not.toHaveBeenCalled();
  });

  it.each(['background Shell', 'Monitor'])(
    'starts a %s once the Worker declared it, and reads its output from the Broker',
    async (kind) => {
      broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
      broker.backgroundWork = true;
      bound.runtime = { bindingId: 'binding-1', generation: '1' };
      onTestFinished(() => {
        bound.runtime = undefined;
      });
      const started: ToolResultEnvelope = {
        executionStatus: 'success',
        responseParts: [{ text: 'Started.' }],
        capture: {
          captureStatus: 'detached',
          captureReason: null,
          manifest: null,
          previewTruncated: false,
          deliveryStatus: 'pending',
        },
      };
      const order: string[] = [];
      const followed = {
        ...lane(),
        followStaged: () => order.push('followStaged'),
        publisher: {
          start: vi.fn(),
          register: vi.fn(),
          settleAttached: async () => order.push('settleAttached'),
          close: async () => undefined,
        } as never,
      };
      const isMonitor = kind === 'Monitor';
      const shellRig = isMonitor
        ? undefined
        : backgroundTurnRig(started, { lane: followed });
      const monitorRig = isMonitor
        ? monitorTurnRig(started, { lane: followed })
        : undefined;
      turn = (shellRig ?? monitorRig)!.turn;
      const { call, parts } = isMonitor ? monitorCall() : backgroundCall();
      const result = await turn.execute([call], parts, 'model', signal);

      expect(result[0]?.functionResponse?.response).toMatchObject({
        executionStatus: 'success',
      });
      expect(
        (shellRig?.orchestrator ?? monitorRig!.monitors).calls.map(
          ([name]) => name,
        ),
      ).toEqual(['admit', 'dispatchStarted', 'attach']);
      // The Worker cannot reach the publisher of this Harness.
      expect(broker.registerPublisher).not.toHaveBeenCalled();
      expect(order).toEqual(['settleAttached', 'followStaged']);
      expect(broker.monitorControl).not.toHaveBeenCalled();
    },
  );
});

it('admits a background Shell through its child_run orchestrator and lands the detached receipt family', async () => {
  const { call, parts } = backgroundCall();
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Background shell started under unit qwen-bg-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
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
  const rig = backgroundTurnRig(detached);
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
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'attach',
  ]);
  const [admit] = rig.orchestrator.calls;
  expect(admit?.[1]).toMatchObject({
    shellId: 'shell-execution',
    executionCallId: 'shell-execution',
    args: { command: 'echo hi', is_background: true },
  });
  const [, dispatch] = rig.orchestrator.calls;
  expect(dispatch).toMatchObject([
    'dispatchStarted',
    {
      id: 'shell-execution',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    },
  ]);
  const [, , attach] = rig.orchestrator.calls;
  expect(attach?.[1]).toMatchObject({
    runtime: { runtimeBindingId: 'binding-1', generation: '1' },
  });
  const receipt = (attach?.[1] as { receipt: Record<string, unknown> }).receipt;
  expect(receipt['executionCallId']).toBe('shell-execution');
  expect(receipt['bindingGeneration']).toBe('1');
  expect(receipt['unitName']).toMatch(/^qwen-bg-/);
  expect(broker.acknowledgeV3).toHaveBeenCalledWith('shell-execution', {
    executionCallId: 'shell-execution',
    manifest: null,
    deliveryStatus: 'blocked',
    historyRevision: null,
  });
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'execute',
    'tool_result',
    'ack',
  ]);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
  expect(receipts[0]!.payload).toMatchObject({
    executionCallId: 'shell-execution',
    resultRef: null,
    resources: [],
  });
  const outcomeRef = assertManagedSessionDurableRef(
    receipts[0]!.payload['toolOutcomeRef'],
    'background outcome',
  );
  const savedOutcome = JSON.parse(
    (await session.resources.read(outcomeRef)).toString('utf8'),
  ) as Record<string, unknown>;
  expect(savedOutcome).toMatchObject({
    schemaVersion: 1,
    decision: 'blocked',
    manifestRef: null,
  });
  expect(savedOutcome['envelope']).toEqual(detached);
});

it('registers the Session capture lane for a background turn in publication mode', async () => {
  const { call, parts } = backgroundCall();
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Background shell started under unit qwen-bg-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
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
  const descriptor = { url: 'http://127.0.0.1:9/lane', token: 'lane-token' };
  const order2: string[] = [];
  const lane: HostedShellTurnOptions = {
    resources: {} as never,
    assertWritable: async () => undefined,
    publisher: {
      start: async () => descriptor,
      register: vi.fn(),
      settleAttached: async (id: string) => {
        order2.push(`settleAttached:${id}`);
      },
      close: async () => undefined,
    } as never,
  };
  const rig = backgroundTurnRig(detached, { lane });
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
  // The production lane owns the detached family's funnel from admission:
  // installed on the Runtime, fed this call's register, and its
  // settleAttached is the hook the attach arm drives — it fires right
  // after the attach, without any client retry anywhere in the turn.
  expect(broker.registerPublisher).toHaveBeenCalledWith(descriptor, 1);
  expect(broker.registerPublisher).toHaveBeenCalledTimes(1);
  const register = lane.publisher!.register as ReturnType<typeof vi.fn>;
  expect(register).toHaveBeenCalledTimes(1);
  expect(register.mock.calls[0]![0]).toMatchObject({
    capture: {
      executionCallId: 'shell-execution',
      background: true,
    },
  });
  // The registered reference must be exactly the v3 dispatch reference the
  // worker replays at prepare — the prefixed argsDigest handed to
  // prepareV3, never the bare inputDigest of the legacy prepare (#13532 A4).
  expect(
    (register.mock.calls[0]![0] as { reference: { argsDigest: string } })
      .reference.argsDigest,
  ).toBe(broker.prepareV3.mock.calls[0]![1]);
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'attach',
  ]);
  expect(order2).toEqual(['settleAttached:shell-execution']);
});

it('picks the background lane from the input a PreToolUse Hook left, not the model input', async () => {
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [{ text: 'Background shell started.' }],
    capture: {
      captureStatus: 'detached',
      captureReason: null,
      manifest: null,
      previewTruncated: false,
      deliveryStatus: 'pending',
    },
  };
  const descriptor = { url: 'http://127.0.0.1:9/lane', token: 'lane-token' };
  const register = vi.fn();
  const lane: HostedShellTurnOptions = {
    resources: {} as never,
    assertWritable: async () => undefined,
    publisher: {
      start: async () => descriptor,
      register,
      settleAttached: async () => undefined,
      close: async () => undefined,
    } as never,
  };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) =>
      event === HookEventName.PreToolUse
        ? replaceWith({ command: 'echo hi', is_background: true })()
        : undefined,
    );
  const hooks = hookSession(fire);
  const rig = backgroundTurnRig(detached, { lane, hooks });
  turn = rig.turn;
  const { call } = backgroundCall();
  const foreground = { ...call, args: { command: 'echo hi' } };
  const result = await turn.execute(
    [foreground],
    [
      {
        functionCall: {
          id: foreground.callId,
          name: foreground.name,
          args: foreground.args,
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'success',
  });
  expect(broker.registerPublisher).toHaveBeenCalledWith(descriptor, 1);
  expect(hooks.recordBackgroundShell).toHaveBeenCalledWith(
    hooks.broker.runtimeSessionId,
  );
  expect(register).toHaveBeenCalledOnce();
  expect(register.mock.calls[0]![0]).toMatchObject({
    capture: { background: true },
  });
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'attach',
  ]);
});

it('registers a foreground Shell capture with the legacy lane’s bare input digest', async () => {
  turn = createTurn(true);
  broker.prepare.mockResolvedValue('execution-shell');
  const manifest = await session.resources.publish(
    'managed-tool-result-manifest',
    Buffer.from('{}'),
  );
  const envelope = {
    executionStatus: 'success' as const,
    responseParts: [{ text: 'ok' }],
    capture: {
      captureStatus: 'complete' as const,
      captureReason: null,
      manifest,
      previewTruncated: false,
      deliveryStatus: 'committed' as const,
    },
  };
  const outcomeRef = await session.resources.publish(
    'managed-tool-outcome',
    Buffer.from(JSON.stringify({ envelope })),
  );
  vi.spyOn(HostedShellPublisher.prototype, 'receipt').mockResolvedValue({
    executionCallId: 'execution-shell',
    manifest,
    deliveryStatus: 'committed',
    historyRevision: 1,
    outcomeRef,
  });
  const register = vi.spyOn(HostedShellPublisher.prototype, 'register');
  broker.execute.mockResolvedValue(envelope);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: 'echo ok' },
  };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['executionStatus']).toBe(
    'success',
  );
  // This rig has no publication lane, so the shell takes the legacy
  // prepare; the worker replays that lane's bare input digest at capture
  // prepare, and the registration must carry exactly that value — the
  // prefixed v3 argsDigest would never match it (#13532 A4).
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.prepare).toHaveBeenCalledOnce();
  expect(register).toHaveBeenCalledOnce();
  const registered = register.mock.calls[0]![0] as {
    reference: { argsDigest: string };
  };
  expect(registered.reference.argsDigest).toBe(
    broker.prepare.mock.calls[0]![2],
  );
  expect(registered.reference.argsDigest).not.toContain('sha256:');
});

it('answers a retried accept from the journal without minting a rerun', async () => {
  const { call, parts } = backgroundCall();
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Background shell started under unit qwen-bg-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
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
  const rig = backgroundTurnRig(detached);
  turn = rig.turn;
  await turn.execute([call], parts, 'model', new AbortController().signal);

  const accept = (
    rig.turn as unknown as {
      acceptBackgroundShell(
        request: { call: ToolCallRequestInfo; input: Record<string, unknown> },
        executionCallId: string,
        saved: Record<string, string>,
        result: ToolResultEnvelope,
        model: string,
      ): Promise<Part[]>;
    }
  ).acceptBackgroundShell.bind(rig.turn);
  const retried = await accept(
    { call, input: call.args as Record<string, unknown> },
    'shell-execution',
    {
      publicationId: 'publication-1',
      publicationToken: 'token-1',
      runtimeBindingId: 'binding-1',
      bindingGeneration: '1',
      runtimeCallId: 'rt',
    },
    detached,
    'model',
  );
  expect(retried[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'success',
  });
  expect(
    rig.orchestrator.calls.filter(([name]) => name === 'attach'),
  ).toHaveLength(1);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
});

it('tolerates a crash between attach and journal instead of a rerun', async () => {
  const { call, parts } = backgroundCall();
  const detached: ToolResultEnvelope = {
    executionStatus: 'success',
    responseParts: [
      {
        text: 'Background shell started under unit qwen-bg-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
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
  const rig = backgroundTurnRig(detached, { attached: true });
  turn = rig.turn;
  await turn.execute([call], parts, 'model', new AbortController().signal);
  expect(
    rig.orchestrator.calls.filter(([name]) => name === 'attach'),
  ).toHaveLength(0);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
  expect(broker.acknowledgeV3).toHaveBeenCalledWith('shell-execution', {
    executionCallId: 'shell-execution',
    manifest: null,
    deliveryStatus: 'blocked',
    historyRevision: null,
  });
});

it('records a proven-unstarted background refuse as start_failed and lands the unstarted family', async () => {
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
  const hooks = hookSession(vi.fn().mockResolvedValue(undefined));
  const rig = backgroundTurnRig(rejectedStart, { hooks });
  turn = rig.turn;
  await turn.execute([call], parts, 'model', new AbortController().signal);

  expect(hooks.recordBackgroundShell).not.toHaveBeenCalled();
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.orchestrator.calls.at(-1)?.[1]).toEqual({
    id: 'shell-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'execute',
    'close_not_started',
    'tool_result',
  ]);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
  expect(receipts[0]!.payload).toMatchObject({
    resultRef: null,
    resources: [],
  });
  expect(broker.acknowledgeV3).not.toHaveBeenCalled();
});

it('settles the admitted child run when grant reservation exhausts its retries', async () => {
  // R3-23: the checkpoint committed, dispatch_started is durable, and the
  // /grants reserve then refuses three times — the recovery catch closes
  // the grant as NOT_STARTED, which is also the proof under which the
  // admitted run record must settle instead of staying dispatch_started
  // forever.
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
  const rig = backgroundTurnRig(unreached, { reserveRefused: true });
  turn = rig.turn;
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
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'reserve',
    'reserve',
    'close_not_started',
  ]);
});

it('settles an in-turn dispatch with no publication and no durable process row', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(
    { executionStatus: 'success', responseParts: [], capture: null },
    { reserveRefused: true, publicationMissing: true },
  );
  turn = rig.turn;
  broker.backgroundProcessStatus.mockResolvedValue(undefined);
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(rig.order).toContain('close_not_started');
  expect(rig.orchestrator.calls.at(-1)).toEqual([
    'settleFailed',
    {
      id: 'shell-execution',
      params: { stopReason: 'start_failed', started: false },
    },
  ]);
  expect(broker.backgroundProcessStatus).toHaveBeenCalledWith(
    'shell-execution',
  );
  expect(stderr).toHaveBeenCalledWith(
    'qwen serve: Settled never-started background child run shell-execution from durable process-ledger absence.',
  );
  stderr.mockRestore();
});

it('answers a capacity-refused foreground Shell as not started and lets the turn go on', async () => {
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const resolve = harness.resolveAwaitRuntime.bind(harness);
  vi.spyOn(harness, 'resolveAwaitRuntime').mockImplementation(
    async (...args) => {
      rig.order.push('resolve');
      return resolve(...args);
    },
  );
  const responses = await turn.execute(
    [foregroundShell],
    foregroundParts,
    'model',
    new AbortController().signal,
  );

  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.cancel).toHaveBeenCalledWith('shell-execution');
  expect(responses.map((part) => part.functionResponse?.id)).toEqual([
    'foreground-call',
  ]);
  expect(answerText(responses)).toEqual([CAPACITY_ANSWER]);
  expect(
    (responses[0]?.functionResponse?.response as Record<string, unknown>)[
      'executionStatus'
    ],
  ).toBe('not_started');
  // The 429 is retried, the close finds no row, and the answer journals
  // before its await_runtime item resolves.
  expect(rig.order).toEqual([
    'assistant',
    'reserve',
    'reserve',
    'reserve',
    'close_not_started',
    'tool_result',
    'resolve',
  ]);
  expect(await runtimeItemStates()).toEqual(['settled']);
  expect(session.authority.latestCheckpoint?.boundary).toBeNull();
  await expect(turn.finish()).resolves.toBeUndefined();
});

it('answers a retention-refused Shell at once and says a retry will not help', async () => {
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: retentionExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const responses = await turn.execute(
    [foregroundShell],
    foregroundParts,
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual([
    'This call was not started: Tool publication reservation refused at the session_bytes limit. Tool output already retained fills that limit and stays charged until the Session that produced it is deleted, so retrying now will not succeed.',
  ]);
  expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(1);
  expect(await runtimeItemStates()).toEqual(['settled']);
});

it.each([
  [
    'a 429 that is not a limit refusal',
    () =>
      new ManagedSessionStoreHttpError(
        429,
        'managed_tool_publication_busy',
        'Tool publication entry capacity is exhausted',
      ),
  ],
  [
    'a limit code under another status',
    () =>
      new ManagedSessionStoreHttpError(
        400,
        'managed_tool_publication_capacity_exhausted',
        'Tool publication reservation refused at the active_captures limit',
      ),
  ],
  [
    'the retention code under another status',
    () =>
      new ManagedSessionStoreHttpError(
        429,
        'managed_tool_publication_retention_exhausted',
        'Tool publication reservation refused at the session_bytes limit',
      ),
  ],
  [
    'a 409 that is not a limit refusal',
    () =>
      new ManagedSessionStoreHttpError(
        409,
        'managed_session_writer_conflict',
        'The Session writer changed',
      ),
  ],
])('keeps a batch recovery-blocked for %s', async (_label, refusal) => {
  const rig = backgroundTurnRig(unreachedOutcome, { refuse: refusal });
  turn = rig.turn;
  brokerStatusThroughCancel();
  await expect(
    turn.execute(
      [foregroundShell],
      foregroundParts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await runtimeItemStates()).toEqual(['in_progress']);
  expect(await toolResultCount()).toBe(0);
});
