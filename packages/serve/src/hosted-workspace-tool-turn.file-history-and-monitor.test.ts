/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { readManagedSessionRecords } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-projection.js';
import {
  readHostedFileHistory,
  commitHostedFileHistory,
  type HostedFileHistorySettleBlocker,
} from './hosted-file-history.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
  type HostedShellTurnOptions,
} from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { monitorUnitNameOf } from '@qwen-code/qwen-code-core/managed-runtime/managed-monitor-protocol.js';
import {
  calls,
  parts,
  monitorCall,
  backgroundCall,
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
    runtime: undefined,
  };
  return new Proxy(fns, {
    get: (t, k: string) => (k in t ? t[k] : (t[k] = vi.fn())),
  }) as unknown as HostedBrokerMock;
});
const enablement = vi.hoisted(() => ({ childRun: true, monitorRun: true }));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => {
  const mocked = await (
    await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
  ).mockHostedWorkspaceBroker(importOriginal, broker);
  return {
    ...mocked,
    HostedWorkspaceBroker: class extends mocked.HostedWorkspaceBroker {
      get runtime() {
        return (broker as unknown as Record<string, unknown>)['runtime'];
      }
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
const { createTurn, backgroundTurnRig, monitorTurnRig } =
  setupHostedWorkspaceToolTurnFixture(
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

it('persists the prepared history before effects and settled history before continuation', async () => {
  (broker as unknown as Record<string, unknown>)['runtime'] = {
    bindingId: 'binding-1',
    generation: '1',
    workspaceGeneration: '1',
  };
  try {
    broker.execute.mockImplementation(async () => {
      const prepared = await readHostedFileHistory(session);
      expect(prepared?.pendingTurn).toBe('prompt');
      expect(prepared?.runtimeBindingId).toBe('binding-1');
      return {
        executionStatus: 'success',
        responseParts: [{ text: 'written' }],
      };
    });
    await turn.execute(calls, parts, 'model', new AbortController().signal);
    const settled = await readHostedFileHistory(session);
    expect(settled?.pendingTurn).toBeNull();
    expect(settled?.runtimeBindingId).toBe('binding-1');
    const projected = await readManagedSessionRecords({
      runtimeBaseDir: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionKey: session.authority.sessionHeader.sessionKey,
    });
    expect(
      projected.filter((record) => record.subtype === 'file_history_snapshot'),
    ).toHaveLength(2);
    expect(
      broker.fileHistory.mock.calls.map(([operation]) => operation.action),
    ).toEqual(['bind', 'prepare', 'snapshot']);
  } finally {
    (broker as unknown as Record<string, unknown>)['runtime'] = undefined;
  }
});

it.each(['pendingTurn', 'pendingUndo'] as const)(
  'refuses a fresh turn with durable %s before binding or dispatching',
  async (pending) => {
    await commit('assistant', [{ text: 'previous turn' }], 'model');
    await commitHostedFileHistory(session, {
      schemaVersion: 1,
      state: {
        ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
        snapshots: [],
        files: {},
      },
      pendingTurn: pending === 'pendingTurn' ? 'previous-prompt' : null,
      pendingUndo:
        pending === 'pendingUndo'
          ? { requestId: randomUUID(), promptId: randomUUID() }
          : null,
    });
    const saved = await readHostedFileHistory(session);
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.acquire).toHaveBeenCalledOnce();
    expect(broker.fileHistory).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.release).not.toHaveBeenCalled();
    expect(await readHostedFileHistory(session)).toEqual(saved);
  },
);

it('persists capacity refusals without dispatch or pending history and releases the runtime', async () => {
  const names = Array.from(
    { length: 160 },
    (_, index) => `${index}-${'x'.repeat(60)}.txt`,
  );
  broker.fileHistory.mockImplementation(async (operation) => ({
    ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
    snapshots:
      operation.action === 'prepare'
        ? [
            {
              promptId: 'prompt',
              timestamp: '2026-09-30T00:00:00.000Z',
              trackedFileBackups: Object.fromEntries(
                names.map((file) => [
                  file,
                  {
                    backupFileName: null,
                    version: 1,
                    backupTime: '2026-09-30T00:00:00.000Z',
                  },
                ]),
              ),
            },
          ]
        : [],
    files:
      operation.action === 'prepare'
        ? Object.fromEntries(names.map((file) => [file, null]))
        : {},
  }));
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(JSON.stringify(responses)).toContain('capacity is exhausted');
  expect(
    broker.fileHistory.mock.calls.map(([operation]) => operation.action),
  ).toEqual(['bind', 'prepare']);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(await readHostedFileHistory(session)).toBeUndefined();
  expect(
    (await session.sink.project())
      .filter((record) => record.type === 'tool_result')
      .flatMap((record) => record.message?.parts ?? []),
  ).toEqual(JSON.parse(JSON.stringify(responses)));
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

it.each(['backup', 'persistence'])(
  'never dispatches when prepared-history %s fails',
  async (failure) => {
    if (failure === 'persistence')
      vi.spyOn(session.authority, 'commitDomainRecord').mockRejectedValueOnce(
        new Error('history persistence unavailable'),
      );
    broker.fileHistory.mockImplementation(async (operation) => {
      if (failure === 'backup' && operation.action === 'prepare')
        throw new Error('backup unavailable');
      return {
        ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
        snapshots: [],
        files: {},
      };
    });
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
  },
);

it('keeps a durable pending history when post-execution settlement fails', async () => {
  broker.fileHistory.mockImplementation(async (operation) => {
    if (operation.action === 'snapshot')
      throw new Error('history response lost');
    return {
      ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
      snapshots: [],
      files: {},
    };
  });
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.execute).toHaveBeenCalledTimes(2);
  expect((await readHostedFileHistory(session))?.pendingTurn).toBe('prompt');
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(broker.release).not.toHaveBeenCalled();
});

it.each([false, true])(
  'settles a definite preparation refusal (mixed batch: %s)',
  async (mixed) => {
    broker.fileHistory.mockImplementation(async (operation) => {
      if (operation.action === 'prepare')
        throw new HostedWorkspaceBrokerRejection(
          409,
          'managed_runtime_provider_operation_failed',
          undefined,
          'ordinary files only',
        );
      return {
        ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
        snapshots: [],
        files: {},
      };
    });
    const responses = await turn.execute(
      mixed ? calls : [calls[1]],
      mixed ? parts : [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(responses)).toContain('ordinary files only');
    expect(broker.prepare).toHaveBeenCalledTimes(mixed ? 1 : 0);
    expect(broker.execute).toHaveBeenCalledTimes(mixed ? 1 : 0);
    expect(await readHostedFileHistory(session)).toBeUndefined();
    expect(
      (await session.sink.project())
        .filter((record) => record.type === 'tool_result')
        .flatMap((record) => record.message?.parts ?? []),
    ).toEqual(JSON.parse(JSON.stringify(responses)));
    if (mixed) await turn.consumeResults();
    await turn.finish();
    expect(broker.release).toHaveBeenCalledOnce();
  },
);

it.each([
  [409, 'managed_runtime_provider_operation_failed'],
  [400, 'runtime_control_operation_invalid'],
] as const)(
  'releases a definite bind rejection %s %s without blocking',
  async (status, code) => {
    broker.fileHistory.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(status, code),
    );
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toThrow('Runtime Broker returned HTTP');
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).resolves.toBeUndefined();
    expect(broker.release).toHaveBeenCalledOnce();
    expect(await session.sink.project()).toEqual([]);
  },
);

it.each(['bind', 'prepare', 'release', 'store'] as const)(
  'keeps uncertain history %s failures blocked',
  async (phase) => {
    if (phase === 'store') {
      vi.spyOn(session.authority, 'commitDomainRecord').mockRejectedValueOnce(
        new ManagedSessionStoreHttpError(
          503,
          'store_unavailable',
          'commit outcome unknown',
        ),
      );
    } else {
      broker.fileHistory.mockImplementation(async (operation) => {
        if (
          operation.action === phase ||
          (phase === 'release' && operation.action === 'bind')
        )
          throw new HostedWorkspaceBrokerRejection(
            phase === 'release' ? 409 : 503,
            'managed_runtime_provider_operation_failed',
          );
        return {
          ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
          snapshots: [],
          files: {},
        };
      });
      if (phase === 'release')
        broker.release.mockRejectedValueOnce(
          new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
        );
    }
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.release).toHaveBeenCalledTimes(phase === 'release' ? 1 : 0);
  },
);

it.each([false, true])(
  'settles definite reservation conflicts (mixed: %s)',
  async (mixed) => {
    if (mixed) broker.prepare.mockResolvedValueOnce('read-execution');
    broker.prepare.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(
        409,
        'runtime_execution_conflict',
        undefined,
        'execution identity already in use',
      ),
    );
    const responses = await turn.execute(
      mixed ? calls : [calls[1]],
      mixed ? parts : [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(responses)).toContain('before dispatch');
    expect(broker.execute).toHaveBeenCalledTimes(mixed ? 1 : 0);
    expect((await readHostedFileHistory(session))?.pendingTurn).toBeNull();
    if (mixed) await turn.consumeResults();
    await turn.finish();
    expect(broker.release).toHaveBeenCalledOnce();
  },
);

it('recovers settled file history by observing the original runtime without rebinding or executing', async () => {
  broker.fileHistory.mockImplementation(async (operation) => {
    if (operation.action === 'snapshot') throw new Error('response lost');
    return {
      ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
      snapshots: [],
      files: {},
    };
  });
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const saved = await readHostedFileHistory(session);
  expect(saved?.pendingMessageId).toEqual(
    (await session.sink.project()).find((item) => item.type === 'assistant')
      ?.uuid,
  );
  broker.fileHistory.mockResolvedValue(saved!.state);
  broker.fileHistory.mockClear();
  broker.execute.mockClear();
  const recovered = createTurn();
  await recovered.resumeCommittedResults();
  expect(
    broker.fileHistory.mock.calls.map(([operation]) => operation.action),
  ).toEqual(['snapshot']);
  expect(broker.execute).not.toHaveBeenCalled();
  expect((await readHostedFileHistory(session))?.pendingTurn).toBeNull();
  expect(
    (await readHostedFileHistory(session))?.pendingMessageId,
  ).toBeUndefined();
  await recovered.consumeResults();
  await recovered.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

it.each([
  'previous-batch',
  'missing-message-id',
  'incomplete-results',
  'changed-snapshots',
  'missing-runtime',
  'stranger-turn',
])('does not clear pending history for %s', async (failure) => {
  broker.fileHistory.mockImplementation(async (operation) => {
    if (operation.action === 'snapshot') throw new Error('response lost');
    return {
      ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
      snapshots: [],
      files: {},
    };
  });
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const saved = (await readHostedFileHistory(session))!;
  if (failure === 'previous-batch')
    saved.pendingMessageId = await commit('assistant', parts, 'model');
  if (failure === 'missing-message-id') delete saved.pendingMessageId;
  if (failure === 'stranger-turn') saved.pendingTurn = 'stranger';
  if (failure === 'incomplete-results') {
    const project = session.sink.project.bind(session.sink);
    vi.spyOn(session.sink, 'project').mockImplementation(async (...args) => {
      const records = await project(...args);
      const lastResult = records.findLastIndex(
        (item) => item.type === 'tool_result',
      );
      return records.filter((_, index) => index !== lastResult);
    });
  }
  await commitHostedFileHistory(session, saved);
  broker.fileHistory.mockResolvedValue(
    failure === 'changed-snapshots'
      ? { ...saved.state, snapshots: [{ promptId: 'unexpected' }] }
      : saved.state,
  );
  if (failure === 'missing-runtime')
    broker.fileHistory.mockRejectedValue(
      new HostedWorkspaceBrokerRejection(
        409,
        'managed_runtime_provider_operation_failed',
      ),
    );
  broker.fileHistory.mockClear();
  const recovered = createTurn();
  const rejection: unknown = await recovered
    .resumeCommittedResults()
    .catch((cause: unknown) => cause);
  expect(rejection).toBeInstanceOf(HostedToolRecoveryRequiredError);
  // The settle ground must reach the cause message, or the one site that
  // blocks a live Turn drops the sub-cause it had in hand.
  const grounds: Record<string, HostedFileHistorySettleBlocker> = {
    'previous-batch': 'pending_message_not_ready',
    'missing-message-id': 'no_pending_message',
    'incomplete-results': 'tool_results_mismatch',
    'stranger-turn': 'pending_turn_mismatch',
  };
  const ground = grounds[failure];
  if (ground !== undefined) {
    const cause = (rejection as HostedToolRecoveryRequiredError).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toContain(
      `Hosted file history requires recovery: ${ground}.`,
    );
  }
  expect((await readHostedFileHistory(session))?.pendingTurn).toBe(
    failure === 'stranger-turn' ? 'stranger' : 'prompt',
  );
  expect(broker.release).not.toHaveBeenCalled();
  if (
    [
      'previous-batch',
      'missing-message-id',
      'incomplete-results',
      'stranger-turn',
    ].includes(failure)
  )
    expect(broker.fileHistory).not.toHaveBeenCalled();
});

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
