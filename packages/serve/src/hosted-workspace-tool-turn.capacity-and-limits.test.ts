/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { readHostedFileHistory } from './hosted-file-history.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import * as stdio from './support/utils/stdioHelpers.js';
import {
  calls,
  parts,
  monitorCall,
  backgroundCall,
  capacityExhausted,
  retentionExhausted,
  CAPACITY_ANSWER,
  BYSTANDER_ANSWER,
  answerText,
  foregroundShell,
  foregroundParts,
  unreachedOutcome,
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
  backgroundTurnRig,
  monitorTurnRig,
  brokerStatusThroughCancel,
  runtimeItemStates,
  toolResultCount,
} = useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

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

it('answers a capacity-refused background Shell once its process ledger proves it never started', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  broker.backgroundProcessStatus.mockResolvedValue(undefined);
  const responses = await turn.execute(
    [call],
    parts,
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual([CAPACITY_ANSWER]);
  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.orchestrator.calls.at(-1)?.[1]).toEqual({
    id: 'shell-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(await runtimeItemStates()).toEqual(['settled']);
  stderr.mockRestore();
});

it('keeps a capacity-refused background Shell recovery-blocked while its process proof is ambiguous', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);

  expect(rig.orchestrator.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
  ]);
  expect(await runtimeItemStates()).toEqual(['in_progress']);
  stderr.mockRestore();
});

it('keeps a capacity-refused background Shell recovery-blocked when its record does not settle', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = backgroundCall();
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  rig.orchestrator.settleFailed = async () => {
    throw new Error('record write refused');
  };
  brokerStatusThroughCancel();
  broker.backgroundProcessStatus.mockResolvedValue(undefined);
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await runtimeItemStates()).toEqual(['in_progress']);
  stderr.mockRestore();
});

it('answers a capacity-refused Monitor on the Broker record that it never started', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = monitorCall();
  const rig = monitorTurnRig(unreachedOutcome, { capacityRefused: true });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const responses = await turn.execute(
    [call],
    parts,
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual([CAPACITY_ANSWER]);
  expect(rig.monitors.calls.map(([name]) => name)).toEqual([
    'admit',
    'dispatchStarted',
    'settleFailed',
  ]);
  expect(rig.monitors.calls.at(-1)?.[1]).toEqual({
    id: 'monitor-execution',
    params: { stopReason: 'start_failed', started: false },
  });
  expect(await runtimeItemStates()).toEqual(['settled']);
  stderr.mockRestore();
});

it.each([
  [
    'an execution already past prepared',
    (_id: string, cancelled: boolean) =>
      cancelled ? null : { state: 'executing' },
    1,
  ],
  [
    'an unreadable execution',
    (_id: string, cancelled: boolean) => {
      if (!cancelled) throw new Error('status unavailable');
      return null;
    },
    1,
  ],
  [
    'a cancelled execution that cannot be read',
    (_id: string, cancelled: boolean) => {
      if (cancelled) throw new Error('status unavailable');
      return null;
    },
    2,
  ],
  [
    'a cancelled execution the Broker no longer knows',
    (_id: string, cancelled: boolean) => (cancelled ? undefined : null),
    2,
  ],
  [
    'a cancelled execution whose outcome is unknown',
    (_id: string, cancelled: boolean) =>
      cancelled ? { state: 'unknown' } : null,
    2,
  ],
  [
    'a cancelled execution the Broker abandoned',
    (_id: string, cancelled: boolean) =>
      cancelled ? { state: 'abandoned' } : null,
    2,
  ],
  [
    'a Shell execution that settled with a result other than not started',
    (_id: string, cancelled: boolean) =>
      cancelled ? { state: 'settled', executionStatus: 'cancelled' } : null,
    2,
  ],
])(
  'keeps a capacity-refused batch recovery-blocked for %s',
  async (_label, override, statusReads) => {
    const rig = backgroundTurnRig(unreachedOutcome, {
      refuse: capacityExhausted,
    });
    turn = rig.turn;
    brokerStatusThroughCancel(override);
    await expect(
      turn.execute(
        [foregroundShell],
        foregroundParts,
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    // Each verdict is final: nothing waits out the window on it.
    expect(broker.status).toHaveBeenCalledTimes(statusReads);
    expect(await runtimeItemStates()).toEqual(['in_progress']);
    expect(await toolResultCount()).toBe(0);
  },
);

it('waits for each cancelled execution to settle before answering', async () => {
  const batch = [foregroundShell, calls[0]];
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  // Each execution's first read after its cancel is still pending.
  const pending = new Set<string>();
  brokerStatusThroughCancel((id, cancelled) => {
    if (!cancelled || pending.has(id)) return null;
    pending.add(id);
    return { state: 'cancel_requested' };
  });
  const responses = await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(answerText(responses)).toEqual([CAPACITY_ANSWER, BYSTANDER_ANSWER]);
  // Two reads before the cancels, then two after each.
  expect(broker.status).toHaveBeenCalledTimes(6);
});

it('keeps the batch recovery-blocked when a later execution does not settle', async () => {
  const shells = ['shell-a', 'shell-b'].map((id) => ({
    ...foregroundShell,
    callId: `${id}-call`,
  }));
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: (id) => (id === 'shell-b' ? capacityExhausted() : undefined),
    executionCallIds: ['shell-a', 'shell-b'],
  });
  turn = rig.turn;
  brokerStatusThroughCancel((id, cancelled) =>
    id === 'shell-b' && cancelled ? { state: 'unknown' } : null,
  );
  await expect(
    turn.execute(
      shells,
      shells.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.status).toHaveBeenCalledTimes(4);
  expect(await toolResultCount()).toBe(0);
});

it('keeps a capacity-refused Monitor recovery-blocked when its record does not settle', async () => {
  const stderr = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  const { call, parts } = monitorCall();
  const rig = monitorTurnRig(unreachedOutcome, { capacityRefused: true });
  turn = rig.turn;
  rig.monitors.settleFailed = async () => {
    throw new Error('record write refused');
  };
  brokerStatusThroughCancel();
  await expect(
    turn.execute([call], parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await runtimeItemStates()).toEqual(['in_progress']);
  stderr.mockRestore();
});

it('gives up at once when an execution could not be cancelled', async () => {
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: capacityExhausted,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  broker.cancel.mockRejectedValue(new Error('cancel lost'));
  await expect(
    turn.execute(
      [foregroundShell],
      foregroundParts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  // Only the read before the cancel: nothing waits on a cancel that failed.
  expect(broker.status).toHaveBeenCalledTimes(1);
});

it.each(['cancel_requested', 'prepared'])(
  'gives up when a cancelled execution stays %s past its window',
  async (state) => {
    const rig = backgroundTurnRig(unreachedOutcome, {
      refuse: capacityExhausted,
    });
    turn = rig.turn;
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const now = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + skew);
    brokerStatusThroughCancel((_id, cancelled) => {
      if (!cancelled) return null;
      skew += 31_000;
      return { state };
    });
    try {
      await expect(
        turn.execute(
          [foregroundShell],
          foregroundParts,
          'model',
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect(broker.status).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  },
);

it('keeps the batch recovery-blocked when a later execution lacks its proof', async () => {
  const shells = ['shell-a', 'shell-b'].map((id) => ({
    ...foregroundShell,
    callId: `${id}-call`,
  }));
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: (id) => (id === 'shell-b' ? capacityExhausted() : undefined),
    executionCallIds: ['shell-a', 'shell-b'],
  });
  turn = rig.turn;
  brokerStatusThroughCancel((id, cancelled) =>
    id === 'shell-b' && !cancelled ? { state: 'executing' } : null,
  );
  await expect(
    turn.execute(
      shells,
      shells.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await runtimeItemStates()).toEqual(['in_progress', 'in_progress']);
  expect(await toolResultCount()).toBe(0);
});

it('keeps a limit refusal raised after the batch started running recovery-blocked', async () => {
  // Only a reservation answers this code in production; one arriving once
  // calls may run proves nothing about which of them started.
  const rig = backgroundTurnRig(unreachedOutcome, {});
  turn = rig.turn;
  brokerStatusThroughCancel();
  broker.executeV3.mockRejectedValue(capacityExhausted());
  await expect(
    turn.execute(
      [foregroundShell],
      foregroundParts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.status).not.toHaveBeenCalled();
  expect(await toolResultCount()).toBe(0);
});

it('wraps a failed answer in the recovery error', async () => {
  // Only the answer, written after the refusal, cannot be stored inline.
  let refused = false;
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: () => {
      refused = true;
      return capacityExhausted();
    },
    fitsInline: (type) => !(refused && type === 'tool_result'),
  });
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

it('answers every call of a mixed batch and closes every reservation', async () => {
  const shells = ['shell-a', 'shell-b'].map((id) => ({
    ...foregroundShell,
    callId: `${id}-call`,
  }));
  const batch = [shells[0]!, calls[0], calls[1], shells[1]!];
  const batchParts: Part[] = batch.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: (id) => (id === 'shell-b' ? capacityExhausted() : undefined),
    executionCallIds: ['shell-a', 'shell-b'],
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  // The read_file is refused before dispatch and keeps that answer.
  broker.prepare.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(
      409,
      'runtime_execution_conflict',
      undefined,
      'conflicting execution',
    ),
  );
  const responses = await turn.execute(
    batch,
    batchParts,
    'model',
    new AbortController().signal,
  );

  expect(broker.executeV3).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(responses.map((part) => part.functionResponse?.id)).toEqual([
    'shell-a-call',
    'call-0',
    'call-1',
    'shell-b-call',
  ]);
  const answers = answerText(responses);
  expect(answers[1]).toContain(
    'Runtime refused this execution reservation before dispatch',
  );
  // Both Shells reserve, so fewer of them may fit; the Edit reserves
  // nothing and can go without them.
  const shellAnswer =
    'This call was not started: Tool publication reservation refused at the active_captures limit. Retry after the running tools finish, or send fewer run_shell_command calls in one batch.';
  expect([answers[0], answers[2], answers[3]]).toEqual([
    shellAnswer,
    BYSTANDER_ANSWER,
    shellAnswer,
  ]);
  expect(rig.closed).toEqual([
    rig.publications.get('shell-a'),
    rig.publications.get('shell-b'),
  ]);
  // The Edit's prepared file history is settled like a finished batch's.
  expect(broker.fileHistory).toHaveBeenLastCalledWith({
    kind: 'raw-file-history',
    action: 'snapshot',
  });
  expect((await readHostedFileHistory(session))?.pendingTurn).toBeNull();
  expect(await runtimeItemStates()).toEqual(['settled', 'settled', 'settled']);
});

// #14518: the store says how many reservations of this size the Session
// could ever hold at once, so a batch needing more is told to send fewer
// calls instead of to wait.
function limitRefusal(
  limit: string,
  admits: number | string,
  status: 429 | 409 = 429,
) {
  return new ManagedSessionStoreHttpError(
    status,
    status === 429
      ? 'managed_tool_publication_capacity_exhausted'
      : 'managed_tool_publication_retention_exhausted',
    `Tool publication reservation refused at the ${limit} limit`,
    undefined,
    { request_id: 'request-1', limit, admits },
  );
}

function shellBatch(count: number) {
  const shells = Array.from({ length: count }, (_, index) => ({
    ...foregroundShell,
    callId: `shell-${index}-call`,
  }));
  return {
    shells,
    parts: shells.map(
      (call): Part => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      }),
    ),
    ids: shells.map((_, index) => `shell-${index}`),
  };
}

it.each(['active_captures', 'tenant_bytes', 'session_bytes'])(
  'tells a batch of more Shells than its Session could ever hold at the %s limit to send fewer, without retrying',
  async (limit) => {
    const batch = shellBatch(3);
    const cause = limitRefusal(limit, 2);
    // The last of the three reservations is the one the limit refuses.
    const rig = backgroundTurnRig(unreachedOutcome, {
      refuse: (id) => (id === 'shell-2' ? cause : undefined),
      executionCallIds: batch.ids,
    });
    turn = rig.turn;
    brokerStatusThroughCancel();
    const responses = await turn.execute(
      batch.shells,
      batch.parts,
      'model',
      new AbortController().signal,
    );

    expect(answerText(responses)).toEqual(
      Array(3).fill(
        `This call was not started: Tool publication reservation refused at the ${limit} limit. This batch has 3 run_shell_command calls, but this Session can run at most 2 of them at a time, so retrying the same batch will not succeed. Send at most 2 of them in one batch.`,
      ),
    );
    // Waiting cannot make the batch fit, so its refusal is not retried.
    expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(3);
    expect(rig.closed).toEqual(batch.ids.map((id) => rig.publications.get(id)));
    expect(await runtimeItemStates()).toEqual([
      'settled',
      'settled',
      'settled',
    ]);
  },
);

it('does not retry the first reservation of a batch its Session could never hold', async () => {
  const batch = shellBatch(3);
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: (id) =>
      id === 'shell-0' ? limitRefusal('session_bytes', 2) : undefined,
    executionCallIds: batch.ids,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const responses = await turn.execute(
    batch.shells,
    batch.parts,
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual(
    Array(3).fill(
      'This call was not started: Tool publication reservation refused at the session_bytes limit. This batch has 3 run_shell_command calls, but this Session can run at most 2 of them at a time, so retrying the same batch will not succeed. Send at most 2 of them in one batch.',
    ),
  );
  expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(1);
});

it.each([
  ['admits the whole batch at once', limitRefusal('active_captures', 2)],
  ['does not say', capacityExhausted()],
  ['says it as text', limitRefusal('active_captures', '1')],
  ['says a fraction', limitRefusal('tenant_bytes', 1.5)],
  // A 429 always admits one; a smaller count is not acted on.
  ['admits none', limitRefusal('session_bytes', 0)],
])(
  'retries a batch whose refusal %s and says fewer calls may fit sooner',
  async (_label, cause) => {
    const batch = shellBatch(2);
    const rig = backgroundTurnRig(unreachedOutcome, {
      refuse: (id) => (id === 'shell-1' ? cause : undefined),
      executionCallIds: batch.ids,
    });
    turn = rig.turn;
    brokerStatusThroughCancel();
    const responses = await turn.execute(
      batch.shells,
      batch.parts,
      'model',
      new AbortController().signal,
    );

    expect(answerText(responses)).toEqual(
      Array(2).fill(
        `This call was not started: ${cause.message}. Retry after the running tools finish, or send fewer run_shell_command calls in one batch.`,
      ),
    );
    // One grant, then the refused reservation's three attempts.
    expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(4);
  },
);

it('keeps the retention answer for a batch its Session could never hold, and frees the call that reserves nothing', async () => {
  const batch = shellBatch(3);
  const all = [...batch.shells, calls[0]];
  // Another Session's used bytes fill the tenant: the Session could hold
  // two later, but none fits now, so the retention answer wins.
  const rig = backgroundTurnRig(unreachedOutcome, {
    refuse: () => limitRefusal('tenant_bytes', 2, 409),
    executionCallIds: batch.ids,
  });
  turn = rig.turn;
  brokerStatusThroughCancel();
  const responses = await turn.execute(
    all,
    all.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );

  expect(answerText(responses)).toEqual([
    ...Array(3).fill(
      'This call was not started: Tool publication reservation refused at the tenant_bytes limit. Tool output already retained fills that limit and stays charged until the Session that produced it is deleted, so retrying now will not succeed.',
    ),
    'This call was not started: another call in its batch was refused before any call ran (Tool publication reservation refused at the tenant_bytes limit). This call needs no tool output capacity, so it can be retried in a batch without the refused calls.',
  ]);
  expect(rig.order.filter((item) => item === 'reserve')).toHaveLength(1);
});
