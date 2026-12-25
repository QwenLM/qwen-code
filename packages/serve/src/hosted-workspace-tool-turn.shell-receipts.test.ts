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
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { type HttpToolPublicationOwner } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { boundedShellPreview } from './managed-shell-publisher.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import {
  HostedApprovalWaiters,
  type HostedApprovalMode,
} from './hosted-tool-approval.js';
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
const { createTurn, actionIds, hookSession } =
  useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

it('settles the turn over a held Runtime and owes it to the close (#13856)', async () => {
  // The broker refuses the routine release with the designed hold: a live
  // background run keeps its Runtime, the turn settles clean, and the
  // Session's close owes the drain.
  broker.release.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await expect(turn.finish()).resolves.toBeUndefined();
  expect(turn.runtimeHeld).toBe(true);
});

it('keeps a foreground Hook turn out of both detach and ordinary drain obligations', async () => {
  const hooks = hookSession(vi.fn() as unknown as HostedHookSession['fire']);
  turn = createTurn(false, undefined, hooks);
  broker.release.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).not.toHaveBeenCalled();
  expect(hooks.recordBackgroundShell).not.toHaveBeenCalled();
  expect(turn.runtimeHeld).toBe(false);
});

it('keeps the honesty contract for a busy refusal (#13856)', async () => {
  // The unproven busy refusal keeps its exact old meaning: the turn cannot
  // prove its outcome, so the Session parks — only the held arm is soft.
  broker.release.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(turn.runtimeHeld).toBe(false);
});

async function shellReceiptScenario(
  mode:
    | 'normal'
    | 'abandoned'
    | 'mismatched'
    | 'truncated'
    | 'large'
    | 'sentinel'
    | 'lost-admission'
    | 'lost-reserve',
  foregroundOnly = false,
  approval?: { mode: HostedApprovalMode },
) {
  const shellCall = {
    ...calls[0],
    name: 'run_shell_command',
    callId: 'shell-call',
    args: { command: 'printf hi' },
  };
  const shellParts: Part[] = [
    {
      functionCall: {
        id: shellCall.callId,
        name: shellCall.name,
        args: shellCall.args,
      },
    },
  ];
  const manifest = await session.resources.publish(
    'managed-tool-result-manifest',
    Buffer.from('{}'),
  );
  const sentinelOutput =
    'Tool output was too large and has been truncated.\nreal payload\n';
  const envelope = {
    executionStatus: 'success' as const,
    responseParts:
      mode === 'truncated'
        ? boundedShellPreview([{ text: `HEAD\n${'x'.repeat(10_000)}\nTAIL` }])
        : [
            {
              text:
                mode === 'sentinel'
                  ? sentinelOutput
                  : mode === 'large'
                    ? `HEAD\n${'x'.repeat(66_000)}\nExit Code: 2`
                    : 'hi',
            },
          ],
    capture: {
      manifest,
      captureStatus: 'complete' as const,
      captureReason: null,
      previewTruncated: mode === 'truncated' || mode === 'large',
      deliveryStatus: 'pending' as const,
    },
  };
  const order: string[] = [];
  let originalBinding: unknown;
  broker.prepareV3.mockResolvedValue({
    executionCallId: 'shell-execution',
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  });
  broker.executeV3.mockImplementation(async () => {
    order.push('execute');
    expect(session.authority.latestCheckpoint?.boundary).toBe('durable_wait');
    if (
      mode !== 'normal' &&
      mode !== 'truncated' &&
      mode !== 'large' &&
      mode !== 'sentinel' &&
      mode !== 'lost-admission' &&
      mode !== 'lost-reserve'
    )
      throw new HostedWorkspaceBrokerRejection(
        409,
        'runtime_broker_execution_unknown',
      );
    return envelope;
  });
  broker.acknowledgeV3.mockImplementation(async () => {
    order.push('ack');
    expect((await session.sink.project()).at(-1)?.type).toBe('tool_result');
    expect(session.authority.latestCheckpoint?.boundary).toBeNull();
    if (mode === 'abandoned')
      throw new HostedWorkspaceBrokerRejection(
        409,
        'runtime_broker_execution_unknown',
      );
  });
  let admissionRef: ManagedSessionDurableRef | undefined;
  let admissionBody: string | undefined;
  const request = vi.fn(async (route: string, body: unknown) => {
    if (route === '/grants') {
      order.push(
        (body as { operation: string }).operation === 'renew'
          ? 'renew'
          : 'reserve',
      );
      if ((body as { operation: string }).operation === 'reserve')
        originalBinding = (body as { binding: unknown }).binding;
      if (
        mode === 'lost-reserve' &&
        order.filter((step) => step === 'reserve').length === 1
      )
        throw new TypeError('Reservation response lost.');
      return { state: 'OPEN' };
    }
    if (route.endsWith('/finished')) {
      order.push('finished');
      return {
        binding:
          mode === 'mismatched'
            ? { ...(originalBinding as object), captureId: randomUUID() }
            : originalBinding,
        result: envelope,
      };
    }
    if (route.endsWith('/admissions/prepare')) {
      order.push('admission');
      const bytes = JSON.stringify(body);
      if (admissionBody && admissionBody !== bytes)
        throw new Error('Admission changed on replay.');
      admissionBody = bytes;
      admissionRef ??= await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from(bytes),
      );
      if (
        mode === 'lost-admission' &&
        order.filter((step) => step === 'admission').length === 1
      )
        throw new TypeError('Admission response lost.');
      return admissionRef;
    }
    throw new Error('Unexpected publication route ' + route);
  });
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    request,
    rememberAdmission: vi.fn(),
  } as unknown as HttpToolPublicationOwner;
  const originalAppend = session.authority.appendExecutionEvent.bind(
    session.authority,
  );
  vi.spyOn(session.authority, 'appendExecutionEvent').mockImplementation(
    async (...args) => {
      if (args[0].operation === 'recordToolResult') order.push('receipt');
      return originalAppend(...args);
    },
  );
  const shellTurn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    async (type, messageParts, model, identity) => {
      order.push(type);
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write({
        uuid,
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: identity?.timestamp ?? new Date().toISOString(),
        type,
        cwd: root,
        version: 'test',
        daemonPromptId: 'prompt',
        model,
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts: messageParts,
        },
      });
      return uuid;
    },
    (_type, messageParts) =>
      mode !== 'large' ||
      Buffer.byteLength(JSON.stringify(messageParts)) <= 64 * 1024,
    { owner, captureBytes: 1024 * 1024 },
    undefined,
    approval
      ? { settings: { mode: approval.mode, timeoutMs: 1000 }, waiters }
      : undefined,
    { foregroundOnly },
  );
  const execution = shellTurn.execute(
    [shellCall],
    shellParts,
    'model',
    new AbortController().signal,
  );
  if (mode === 'mismatched') {
    await expect(execution).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.executeV3).toHaveBeenCalledOnce();
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'tool.receipt'),
    ).toHaveLength(0);
    expect(broker.acknowledgeV3).not.toHaveBeenCalled();
    return;
  }
  const result = await execution;
  expect(broker.executeV3).toHaveBeenCalledOnce();
  expect(result[0]?.functionResponse?.response).toMatchObject({
    output:
      mode === 'truncated'
        ? expect.stringContaining('TAIL')
        : mode === 'large'
          ? expect.stringContaining('Exit Code: 2')
          : mode === 'sentinel'
            ? sentinelOutput
            : 'hi',
    manifestRef: manifest,
    captureStatus: 'complete',
    previewTruncated: mode === 'truncated' || mode === 'large',
  });
  if (mode === 'truncated')
    expect(JSON.stringify(result)).toContain('preview truncated');
  expect(order).toEqual([
    'assistant',
    'reserve',
    ...(mode === 'lost-reserve' ? ['reserve'] : []),
    'execute',
    ...(mode === 'abandoned' ? ['finished'] : []),
    'finished',
    'admission',
    ...(mode === 'lost-admission' ? ['admission'] : []),
    'receipt',
    'tool_result',
    'ack',
  ]);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.receipt'),
  ).toHaveLength(1);
  expect(broker.acknowledgeV3.mock.calls[0]?.[0]).toBe('shell-execution');
  const publicationId = broker.prepareV3.mock.calls[0]?.[3] as string;
  if (mode === 'lost-reserve') {
    const reservations = request.mock.calls.filter(
      ([route, body]) =>
        route === '/grants' &&
        (body as { operation: string }).operation === 'reserve',
    );
    expect(reservations).toHaveLength(2);
    expect(reservations[0]).toEqual(reservations[1]);
  }
  broker.acknowledgeV3.mockRejectedValueOnce(new Error('ACK transport down'));
  const replayed = await (
    shellTurn as unknown as {
      acceptShell: (
        call: typeof shellCall,
        executionCallId: string,
        publicationId: string,
        publicationToken: string,
        result: typeof envelope,
        model: string,
      ) => Promise<Part[]>;
    }
  ).acceptShell(
    shellCall,
    'shell-execution',
    publicationId,
    'unused-token',
    envelope,
    'model',
  );
  expect(JSON.parse(JSON.stringify(replayed))).toEqual(
    JSON.parse(JSON.stringify(result)),
  );
  expect(
    request.mock.calls.filter(([route]) =>
      String(route).endsWith('/admissions/prepare'),
    ),
  ).toHaveLength(mode === 'lost-admission' ? 2 : 1);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.receipt'),
  ).toHaveLength(1);
}

it.each([false, true])(
  'runs Full Access Shell without ordinary Actions through durable result and replay acceptance (foreground-only: %s)',
  async (foregroundOnly) => {
    await shellReceiptScenario('normal', foregroundOnly, { mode: 'yolo' });
    expect(actionIds()).toEqual([]);
  },
);

it.each([
  'normal',
  'abandoned',
  'mismatched',
  'truncated',
  'large',
  'sentinel',
  'lost-admission',
  'lost-reserve',
] as const)(
  'uses only the original Shell publication after Broker %s',
  (mode) => shellReceiptScenario(mode),
);

it('publishes foreground SSH Shell output through its original capture and ACK', async () => {
  await shellReceiptScenario('normal', true);
});

it('renews Shell grants before executeV3 once 5s have elapsed since reserve', async () => {
  let now = Date.now();
  const clockSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const shellCall = {
      ...calls[1],
      name: 'run_shell_command',
      callId: 'shell-call',
      args: { command: 'printf hi' },
    };
    const batchCalls = [calls[0], shellCall];
    const batchParts: Part[] = batchCalls.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));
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
    const order: string[] = [];
    let originalBinding: unknown;
    broker.prepare.mockResolvedValue('first-execution');
    broker.execute.mockImplementation(async () => {
      order.push('first-execute');
      now += 6_000;
      return { executionStatus: 'success', responseParts: [{ text: 'ok' }] };
    });
    broker.prepareV3.mockResolvedValue({
      executionCallId: 'shell-execution',
      runtimeBindingId: 'binding-1',
      bindingGeneration: '1',
    });
    broker.executeV3.mockImplementation(async () => {
      order.push('shell-execute');
      return envelope;
    });
    broker.acknowledgeV3.mockResolvedValue(undefined);
    const request = vi.fn(async (route: string, body: unknown) => {
      if (route === '/grants') {
        const op = (body as { operation: string }).operation;
        order.push(op);
        if (op === 'reserve')
          originalBinding = (body as { binding: unknown }).binding;
        return { state: 'OPEN' };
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
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      { owner, captureBytes: 1024 * 1024 },
    );
    await turn.execute(
      batchCalls,
      batchParts,
      'model',
      new AbortController().signal,
    );
    expect(order).toEqual([
      'reserve',
      'first-execute',
      'renew',
      'shell-execute',
    ]);
  } finally {
    clockSpy.mockRestore();
  }
});

it('records a durable receipt for a proven unstarted Shell', async () => {
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    callId: 'shell-call',
    args: { command: 'printf hi' },
  };
  const shellParts: Part[] = [
    {
      functionCall: { id: call.callId, name: call.name, args: call.args },
    },
  ];
  const envelope = {
    executionStatus: 'not_started' as const,
    responseParts: [],
    error: { message: 'Blocked: split the command into two calls.' },
    capture: null,
  };
  broker.prepareV3.mockResolvedValue({
    executionCallId: 'shell-execution',
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  });
  broker.executeV3.mockResolvedValue(envelope);
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    request: vi.fn(async (route: string, body: { operation: string }) => {
      expect(route).toBe('/grants');
      return {
        state: body.operation === 'close_not_started' ? 'NOT_STARTED' : 'OPEN',
      };
    }),
  } as unknown as HttpToolPublicationOwner;
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { owner, captureBytes: 1024 * 1024 },
  );
  const result = await turn.execute(
    [call],
    shellParts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'not_started',
    error: envelope.error.message,
  });
  expect(
    (await session.sink.project()).at(-1)?.message?.parts?.[0]?.functionResponse
      ?.response?.['error'],
  ).toBe(envelope.error.message);
  const receipts = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .filter((event) => event.kind === 'tool.receipt');
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.payload['resultRef']).toBeNull();
  const ref = assertManagedSessionDurableRef(
    receipts[0]?.payload['toolOutcomeRef'],
    'unstarted Shell outcome',
  );
  expect(
    JSON.parse((await session.resources.read(ref)).toString()),
  ).toMatchObject({
    schemaVersion: 1,
    decision: 'blocked',
    envelope,
    manifestRef: null,
    history: { model: 'model', parts: result },
  });
  expect(broker.acknowledgeV3).not.toHaveBeenCalled();
});

it('answers a foreground Shell start failure as not_started when cancel and close_not_started prove it never started', async () => {
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: 'printf hi' },
  };
  const shellParts: Part[] = [
    { functionCall: { id: call.callId, name: call.name, args: call.args } },
  ];
  broker.prepareV3.mockResolvedValue({
    executionCallId: 'shell-start-refused',
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  });
  broker.executeV3.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(
      409,
      'managed_runtime_publication_closed',
    ),
  );
  broker.cancel.mockResolvedValue(undefined);
  broker.status.mockResolvedValue({
    state: 'settled',
    executionStatus: 'not_started',
  });
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    request: vi.fn(async (route: string, body: { operation: string }) => {
      expect(route).toBe('/grants');
      return {
        state: body.operation === 'close_not_started' ? 'NOT_STARTED' : 'OPEN',
      };
    }),
  } as unknown as HttpToolPublicationOwner;
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { owner, captureBytes: 1024 * 1024 },
  );
  const result = await turn.execute(
    [call],
    shellParts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'not_started',
    error: expect.stringContaining('managed_runtime_publication_closed'),
  });
  expect(broker.cancel).toHaveBeenCalledWith('shell-start-refused');
  expect(owner.request).toHaveBeenCalledWith(
    '/grants',
    expect.objectContaining({ operation: 'close_not_started' }),
    expect.any(String),
  );
});

it.each(['unproven', 'aborted', 'native write'] as const)(
  'does not synthesize not_started when recovery is still required (%s)',
  async (scenario) => {
    const shell = {
      ...calls[1],
      name: 'run_shell_command',
      args: { command: 'printf hi' },
    };
    const todo = {
      ...calls[0],
      name: 'todo_write',
      args: {
        todos: [{ id: 'a', content: 'already updated', status: 'pending' }],
      },
    };
    const batch = scenario === 'native write' ? [todo, shell] : [shell];
    const batchParts = batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));
    const controller = new AbortController();
    broker.prepareV3.mockResolvedValue({
      executionCallId: 'shell-start-unproven',
      runtimeBindingId: 'binding-1',
      bindingGeneration: '1',
    });
    broker.executeV3.mockRejectedValue(
      new HostedWorkspaceBrokerRejection(
        409,
        'managed_runtime_publication_closed',
      ),
    );
    broker.status.mockImplementation(async () => {
      if (scenario === 'aborted') controller.abort();
      return {
        state: 'settled',
        executionStatus: scenario === 'unproven' ? 'cancelled' : 'not_started',
      };
    });
    const owner = {
      owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
      request: vi.fn(async (route: string, body: { operation: string }) => {
        expect(route).toBe('/grants');
        return {
          state:
            body.operation === 'close_not_started' ? 'NOT_STARTED' : 'OPEN',
        };
      }),
    } as unknown as HttpToolPublicationOwner;
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      { owner, captureBytes: 1024 * 1024 },
      undefined,
      undefined,
      scenario === 'native write'
        ? { profile: 'hosted-workspace-shell/1' }
        : undefined,
    );
    await expect(
      turn.execute(batch, batchParts, 'model', controller.signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    if (scenario === 'native write') {
      expect(await turn.todoInstructions()).toContain('already updated');
      expect(broker.executeV3).toHaveBeenCalledTimes(1);
    }
  },
);

it('answers a background Shell start failure as not_started when the process ledger proves absence but close_not_started cannot', async () => {
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: 'printf hi', is_background: true },
  };
  const shellParts: Part[] = [
    { functionCall: { id: call.callId, name: call.name, args: call.args } },
  ];
  broker.prepareV3.mockResolvedValue({
    executionCallId: 'shell-start-background',
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  });
  broker.executeV3.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(
      409,
      'managed_runtime_publication_closed',
    ),
  );
  broker.status.mockResolvedValue({
    state: 'settled',
    executionStatus: 'not_started',
  });
  broker.backgroundProcessStatus.mockResolvedValue(undefined);
  const settleFailed = vi.fn(async () => undefined);
  const childRuns = {
    admit: vi.fn(async () => undefined),
    dispatchStarted: vi.fn(async () => undefined),
    settleFailed,
  } as never;
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    request: vi.fn(async (route: string, body: { operation: string }) => {
      expect(route).toBe('/grants');
      if (body.operation === 'close_not_started')
        throw new Error('publication close unavailable');
      return { state: 'OPEN' };
    }),
  } as unknown as HttpToolPublicationOwner;
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { owner, captureBytes: 1024 * 1024 },
    undefined,
    undefined,
    { childRuns },
  );
  const result = await turn.execute(
    [call],
    shellParts,
    'model',
    new AbortController().signal,
  );
  expect(result[0]?.functionResponse?.response).toMatchObject({
    executionStatus: 'not_started',
    error: expect.stringContaining('managed_runtime_publication_closed'),
  });
  expect(settleFailed).toHaveBeenCalledWith('shell-start-background', {
    stopReason: 'start_failed',
    started: false,
  });
  expect(broker.backgroundProcessStatus).toHaveBeenCalledWith(
    'shell-start-background',
  );
});
