/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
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
} from './hosted-workspace-tool-turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  calls,
  parts,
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
const { createTurn } = useHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  fixtureAccessors,
);

it('persists the prepared history before effects and settled history before continuation', async () => {
  broker.execute.mockImplementation(async () => {
    expect((await readHostedFileHistory(session))?.pendingTurn).toBe('prompt');
    return { executionStatus: 'success', responseParts: [{ text: 'written' }] };
  });
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  expect((await readHostedFileHistory(session))?.pendingTurn).toBeNull();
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
