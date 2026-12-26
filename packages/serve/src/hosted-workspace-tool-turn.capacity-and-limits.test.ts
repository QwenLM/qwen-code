/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { readHostedFileHistory } from './hosted-file-history.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import * as stdio from './support/utils/stdioHelpers.js';
import {
  calls,
  monitorCall,
  backgroundCall,
  capacityExhausted,
  CAPACITY_ANSWER,
  BYSTANDER_ANSWER,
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
vi.mock('./hosted-workspace-broker.js', async (importOriginal) =>
  (
    await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
  ).mockHostedWorkspaceBroker(importOriginal, broker),
);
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
