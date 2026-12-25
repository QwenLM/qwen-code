/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { type ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { type ManagedMemoryQuery } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import {
  HostedApprovalWaiters,
  resolveHostedAction,
  readHostedActionOptions,
  type HostedApprovalMode,
} from './hosted-tool-approval.js';
import {
  HostedMemorySession,
  HOSTED_MEMORY_TOOLS,
  findHostedMemoryResults,
} from './hosted-memory-session.js';
import { readHostedApprovalContinuation } from './hosted-approval-continuation.js';
import * as hostedPlan from './hosted-plan-mode.js';
import {
  calls,
  answer,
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
const { actionIds, requested } = useHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  fixtureAccessors,
);

function createMemoryTurn(
  query: (input: ManagedMemoryQuery) => Promise<unknown>,
  mode: HostedApprovalMode = 'yolo',
  planMode = false,
) {
  broker.warm.mockClear();
  return new HostedWorkspaceToolTurn(
    planMode ? { baseUrl: 'http://127.0.0.1:1', token: 'test' } : undefined,
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode, timeoutMs: 60_000 }, waiters },
    {
      memory: new HostedMemorySession({ memory: query }, 'memstore_personal'),
      memoryOnly: !planMode,
      ...(planMode
        ? { profile: 'hosted-workspace-files/1', publicPlanMode: true }
        : {}),
    },
  );
}

const personalMemoryCall = (
  name = 'context_remember',
  args: Record<string, unknown> = { content: 'remember this' },
): ToolCallRequestInfo => ({
  ...calls[0],
  name,
  args,
});

const memoryParts = (call: ToolCallRequestInfo): Part[] => [
  { functionCall: { id: call.callId, name: call.name, args: call.args } },
];

const memoryQuery = (result: Record<string, unknown>) =>
  vi.fn(async (request: ManagedMemoryQuery) =>
    request.operation === 'binding'
      ? { enabled: true, memoryStoreId: 'memstore_personal' }
      : result,
  );

it('does not declare personal memory tools without an explicit binding', async () => {
  const names = (await turn.declarations(new AbortController().signal)).map(
    (tool) => tool.name,
  );
  expect(
    names.some((name) =>
      HOSTED_MEMORY_TOOLS.includes(
        name as (typeof HOSTED_MEMORY_TOOLS)[number],
      ),
    ),
  ).toBe(false);
});

it('runs personal memory without a Broker and persists a runtime-free continuation', async () => {
  const query = memoryQuery({ status: 'unknown' });
  turn = createMemoryTurn(query);
  const call = personalMemoryCall();
  const result = await turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response).toMatchObject({
    status: 'unknown',
    executionStatus: 'error',
  });
  expect(broker.warm).not.toHaveBeenCalled();
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  expect(saved.plan.runtime).toBeNull();
  expect(saved.plan.calls[0].call.name).toBe('context_remember');
  expect(await findHostedMemoryResults(session, 'prompt')).toEqual(
    JSON.parse(JSON.stringify(result)),
  );
  await turn.resumeCommittedResults();
  await turn.finish();
  await turn.cleanup();
  expect(
    query.mock.calls.filter(([request]) => request.operation === 'remember'),
  ).toHaveLength(1);
});

it('requires personal memory write approval and does not dispatch denied content', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  turn = createMemoryTurn(query, 'default');
  const call = personalMemoryCall();
  const running = turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  expect(JSON.stringify(await running)).toContain('denied');
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('preapproves personal memory reads under the ordinary default policy', async () => {
  const query = memoryQuery({
    status: 'ok',
    items: [{ memoryId: 'entry', content: 'known' }],
  });
  turn = createMemoryTurn(query, 'default');
  const call = personalMemoryCall('context_search', { query: 'known' });
  const result = await turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['status']).toBe('ok');
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .some(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      ),
  ).toBe(false);
  expect(broker.warm).not.toHaveBeenCalled();
});

it('withholds personal memory mutations in Plan Mode', async () => {
  vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  turn = createMemoryTurn(query, 'yolo', true);
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['context_search', 'context_get']),
  );
  expect(declarations.map((tool) => tool.name)).not.toContain(
    'context_remember',
  );
  const call = personalMemoryCall();
  await turn.execute(
    [call],
    memoryParts(call),
    'model',
    new AbortController().signal,
  );
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('replays personal memory results after losing the local tool result without repeating the provider write', async () => {
  let providerWrites = 0;
  const remembered = new Map<string, Record<string, unknown>>();
  const query = vi.fn(async (request: ManagedMemoryQuery): Promise<unknown> => {
    if (request.operation === 'binding')
      return { enabled: true, memoryStoreId: 'memstore_personal' };
    expect(request.operation).toBe('remember');
    const key = JSON.stringify([request.inputId, request.callId]);
    let result = remembered.get(key);
    if (!result) {
      providerWrites++;
      result = { status: 'stored', memoryId: `entry-${providerWrites}` };
      remembered.set(key, result);
    }
    return result;
  });
  const originalCommit = commit;
  let loseResponse = true;
  commit = async (...args) => {
    if (args[0] === 'tool_result' && loseResponse) {
      loseResponse = false;
      throw new Error('lost before tool result persistence');
    }
    return originalCommit(...args);
  };
  turn = createMemoryTurn(query);
  const call = personalMemoryCall();
  await expect(
    turn.execute(
      [call],
      memoryParts(call),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  commit = originalCommit;
  turn = createMemoryTurn(query);
  const result = await turn.resumeSavedNativeBatch(
    saved,
    saved.plan.calls.length,
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['memoryId']).toBe('entry-1');
  expect(
    query.mock.calls
      .filter(([request]) => request.operation === 'remember')
      .map(([request]) => ({
        inputId: request.inputId,
        callId: request.callId,
      })),
  ).toEqual([
    { inputId: 'prompt', callId: call.callId },
    { inputId: 'prompt', callId: call.callId },
  ]);
  expect(providerWrites).toBe(1);
  expect(broker.warm).not.toHaveBeenCalled();
  expect(broker.acquire).not.toHaveBeenCalled();
  await turn.finish();
});

it('reuses committed memory results when recovering a partially completed batch', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  const batch = [
    personalMemoryCall(),
    { ...personalMemoryCall(), callId: 'second', args: { content: 'next' } },
  ];
  const originalCommit = commit;
  let commits = 0;
  commit = async (...args) => {
    if (args[0] === 'tool_result' && ++commits === 2)
      throw new Error('lost second result');
    return originalCommit(...args);
  };
  turn = createMemoryTurn(query);
  await expect(
    turn.execute(
      batch,
      batch.flatMap(memoryParts),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await findHostedMemoryResults(session, 'prompt')).toBeUndefined();
  await session.sink.write({
    uuid: 'umsg_later:1',
    parentUuid: null,
    sessionId: session.authority.sessionHeader.sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    type: 'user',
    subtype: 'mid_turn_user_message',
    cwd: root,
    version: 'test',
    daemonPromptId: 'prompt',
    message: { role: 'user', parts: [{ text: 'A later input' }] },
  });
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  commit = originalCommit;
  turn = createMemoryTurn(query);
  const result = await turn.resumeSavedNativeBatch(
    saved,
    saved.plan.calls.length,
    new AbortController().signal,
  );
  expect(result.map((part) => part.functionResponse?.id)).toEqual([
    'call-0',
    'second',
  ]);
  expect(
    query.mock.calls
      .filter(([request]) => request.operation === 'remember')
      .map(([request]) => [request.callId, request.inputId]),
  ).toEqual([
    ['call-0', 'prompt'],
    ['second', 'prompt'],
    ['second', 'prompt'],
  ]);
  expect(
    (await session.sink.project()).filter(
      (entry) => entry.type === 'tool_result',
    ),
  ).toHaveLength(2);
  expect(await findHostedMemoryResults(session, 'prompt')).toHaveLength(2);
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('associates each memory batch with its preceding queued input', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  turn = createMemoryTurn(query);
  const inputIds = ['umsg_queued:2', 'umsg_next:3'];
  for (const inputId of inputIds) {
    await session.sink.write({
      uuid: inputId,
      parentUuid: null,
      sessionId: session.authority.sessionHeader.sessionKey.sessionId,
      timestamp: new Date().toISOString(),
      type: 'user',
      subtype: 'mid_turn_user_message',
      cwd: root,
      version: 'test',
      daemonPromptId: 'prompt',
      message: { role: 'user', parts: [{ text: 'Please remember this' }] },
    });
    const batch = [0, 1].map((index) => ({
      ...personalMemoryCall(),
      callId: `${inputId}:${index}`,
    }));
    await turn.execute(
      batch,
      batch.flatMap(memoryParts),
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
  }
  expect(
    query.mock.calls
      .filter(([request]) => request.operation === 'remember')
      .map(([request]) => [request.callId, request.inputId]),
  ).toEqual(
    inputIds.flatMap((inputId) =>
      [0, 1].map((index) => [`${inputId}:${index}`, inputId]),
    ),
  );
});

it('refuses restored personal memory mutations while Plan Mode is active', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  const originalCommit = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('lost result');
    return originalCommit(...args);
  };
  turn = createMemoryTurn(query);
  const call = personalMemoryCall();
  await expect(
    turn.execute(
      [call],
      memoryParts(call),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const planned = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .findLast((event) => event.kind === 'hosted.batch.planned')!;
  const saved = await readHostedApprovalContinuation(
    session,
    planned.payload['planRef'] as unknown as ManagedSessionDurableRef,
    'prompt',
  );
  expect(saved.plan.runtime).toBeNull();
  commit = originalCommit;
  vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
  turn = createMemoryTurn(query, 'yolo', true);
  await expect(
    turn.resumeSavedNativeBatch(
      saved,
      saved.plan.calls.length,
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(
    query.mock.calls.filter(([request]) => request.operation === 'remember'),
  ).toHaveLength(1);
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('restores an approved personal memory action without a Runtime or a second approval', async () => {
  const query = memoryQuery({ status: 'stored', memoryId: 'entry' });
  vi.spyOn(waiters, 'wait').mockRejectedValueOnce(
    new Error('Harness replaced'),
  );
  turn = createMemoryTurn(query, 'default');
  const call = personalMemoryCall();
  await expect(
    turn.execute(
      [call],
      memoryParts(call),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  const [actionId] = actionIds();
  const options = await readHostedActionOptions(
    session,
    session.authority.action(actionId)!,
  );
  expect(options.v).toBe(3);
  if (options.v !== 3) throw new Error('Missing saved approval');
  expect(query.mock.calls.map(([request]) => request.operation)).toEqual([
    'binding',
  ]);
  await resolveHostedAction(session, waiters, actionId, answer('allow'));
  await harness.resolveDurableWait();
  const saved = await readHostedApprovalContinuation(
    session,
    options.continuationRef!,
    'prompt',
  );
  expect(saved.plan.runtime).toBeNull();
  turn = createMemoryTurn(query, 'default');
  const result = await turn.resumeSavedNativeBatch(
    saved,
    saved.plan.approvalOrdinal + 1,
    new AbortController().signal,
  );
  expect(result[0].functionResponse?.response?.['status']).toBe('stored');
  expect(actionIds()).toEqual([actionId]);
  expect(
    query.mock.calls.filter(([request]) => request.operation === 'remember'),
  ).toHaveLength(1);
  expect(broker.warm).not.toHaveBeenCalled();
  expect(broker.acquire).not.toHaveBeenCalled();
});
