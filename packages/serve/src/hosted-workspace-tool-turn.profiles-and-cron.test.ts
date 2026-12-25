/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { type ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { type HttpToolPublicationOwner } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import {
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import { HostedLoopSession } from './hosted-loop-session.js';
import { HostedCronSession } from './hosted-cron-session.js';
import { RESIDENT_WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import {
  calls,
  parts,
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
const { createTurn, requested, checkpoint } = useHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  fixtureAccessors,
);

it('closes proven unstarted reservations after a later batch reservation fails', async () => {
  const shellCalls = [0, 1].map((index) => ({
    ...calls[index],
    name: 'run_shell_command',
    args: { command: `printf ${index}` },
  }));
  const shellParts: Part[] = shellCalls.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
  broker.prepareV3.mockImplementation(async () => ({
    executionCallId: `shell-execution-${broker.prepareV3.mock.calls.length}`,
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  }));
  const events: string[] = [];
  const request = vi.fn(async (route: string, body: unknown) => {
    expect(route).toBe('/grants');
    const operation = (body as { operation: string }).operation;
    events.push(operation);
    if (
      operation === 'reserve' &&
      events.filter((e) => e === 'reserve').length === 2
    )
      throw new Error('Publication capacity exhausted');
    return {
      state: operation === 'close_not_started' ? 'NOT_STARTED' : 'OPEN',
    };
  });
  broker.cancel.mockImplementation(async () => {
    events.push('cancel');
  });
  const owner = {
    owner: async () => ({ writerId: 'worker', writerGeneration: 1 }),
    request,
  } as unknown as HttpToolPublicationOwner;
  const shellTurn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    async (type, messageParts) => {
      const uuid = randomUUID();
      await session.sink.write({
        uuid,
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type,
        cwd: root,
        version: 'test',
        daemonPromptId: 'prompt',
        message: { role: 'model', parts: messageParts },
      });
      return uuid;
    },
    () => true,
    { owner, captureBytes: 1024 * 1024 },
  );
  await expect(
    shellTurn.execute(
      shellCalls,
      shellParts,
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(events).toEqual([
    'reserve',
    'reserve',
    'cancel',
    'cancel',
    'close_not_started',
    'close_not_started',
  ]);
  expect(
    request.mock.calls
      .filter(
        ([, body]) =>
          (body as { operation: string }).operation === 'close_not_started',
      )
      .map(([, body]) => (body as { publicationId: string }).publicationId)
      .sort(),
  ).toEqual(broker.prepareV3.mock.calls.map((call) => call[3]).sort());
  expect(broker.executeV3).not.toHaveBeenCalled();
});

it.each(['input', 'intent', 'wait', 'result'] as const)(
  'blocks without inventing settlement after %s persistence failure',
  async (point) => {
    if (point === 'intent') {
      const append = session.authority.appendExecutionEvent.bind(
        session.authority,
      );
      vi.spyOn(session.authority, 'appendExecutionEvent').mockImplementation(
        async (command, event, actor) => {
          if (command.operation === 'toolIntent') throw new Error('store down');
          return append(command, event, actor);
        },
      );
    } else if (point === 'wait')
      vi.spyOn(harness, 'commitAwaitRuntimeBatch').mockRejectedValue(
        new Error('store down'),
      );
    else {
      const publish = session.resources.publish.bind(session.resources);
      vi.spyOn(session.resources, 'publish').mockImplementation(
        async (kind, bytes) => {
          if (
            kind ===
            (point === 'input' ? 'managed-tool-input' : 'managed-tool-outcome')
          )
            throw new Error('store down');
          return publish(kind, bytes);
        },
      );
    }
    await expect(
      turn.execute(calls, parts, 'model', new AbortController().signal),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(broker.execute).toHaveBeenCalledTimes(point === 'result' ? 1 : 0);
    expect(broker.release).not.toHaveBeenCalled();
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
  },
);

it('anchors every exact input through an intent before dispatch across multiple batches', async () => {
  const seen: string[] = [];
  broker.execute.mockImplementation(async (id, payloadJson) => {
    const intent = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .find(
        (event) =>
          event.kind === 'tool.intent' &&
          event.payload['executionCallId'] === id,
      );
    expect(intent).toBeDefined();
    const ref = intent!.payload[
      'argsRef'
    ] as unknown as ManagedSessionDurableRef;
    const input = JSON.parse((await session.resources.read(ref)).toString());
    expect(input.payloadJson).toBe(payloadJson);
    seen.push(id);
    return { executionStatus: 'success', responseParts: [{ text: 'done' }] };
  });
  for (let round = 0; round < 2; round++) {
    const batch = calls.map((call) => ({
      ...call,
      callId: `${call.callId}-${round}`,
    }));
    await turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
  }
  await turn.finish();
  expect(seen).toHaveLength(4);
  expect(new Set(seen).size).toBe(4);
});

it('does not consume an unknown outcome or continue a partly executed batch', async () => {
  broker.execute.mockRejectedValueOnce(new Error('unknown'));
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(broker.cancel).toHaveBeenCalledTimes(2);
  const authorization = await session.authority.harnessRunAuthorization();
  expect(
    authorization.status === 'runnable' &&
      authorization.checkpoint.continuation.phase,
  ).toBe('await_runtime');
  expect(
    (await session.sink.project()).filter(
      (record) => record.type === 'tool_result',
    ),
  ).toHaveLength(0);
});

it('refuses unsupported profile calls before acquiring or reserving work', async () => {
  for (const call of [
    { ...calls[0], name: 'run_shell_command' },
    { ...calls[0], wasOutputTruncated: true },
    // Arguments that arrived unterminated are refused even when the output
    // token limit was not what cut them: this profile writes to a remote
    // Workspace with no undo backup (#12970).
    { ...calls[0], hadIncompleteArguments: true },
  ]) {
    await expect(
      turn.execute([call], parts, 'model', new AbortController().signal),
    ).rejects.toThrow();
  }
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
});

it.each(['read_file', 'write_file', 'edit'])(
  'persists correctable file_path errors for %s without dispatch',
  async (name) => {
    const invalidPaths: unknown[] = [
      undefined,
      null,
      '',
      '   ',
      123,
      '/private/secret-host-path',
      ' /private/secret-host-path ',
      '../escape',
      'a\\b',
      'C:/secret-host-path',
      'a\u0000b',
      '\ud800',
    ];
    for (const [index, file] of invalidPaths.entries()) {
      const args = file === undefined ? {} : { file_path: file };
      const call = { ...calls[0], name, callId: `invalid-${index}`, args };
      const original = [
        { functionCall: { id: call.callId, name, args: call.args } },
      ];
      const responses = await turn.execute(
        [call],
        original,
        'model',
        new AbortController().signal,
      );
      const error = responses[0].functionResponse?.response?.['error'];
      expect(responses[0].functionResponse?.id).toBe(call.callId);
      expect(error).toContain('file_path');
      expect(error).toContain('retry');
      expect(error).not.toContain('cwdRelative');
      expect(error).not.toContain('secret-host-path');
      const history = await session.sink.project();
      expect(history.slice(-2).map((record) => record.type)).toEqual([
        'assistant',
        'tool_result',
      ]);
      expect(history.at(-2)?.message?.parts).toEqual(original);
      expect(history.at(-1)?.message?.parts).toEqual(
        JSON.parse(JSON.stringify(responses)),
      );
    }
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).resolves.toBeUndefined();
  },
);

it('preserves trimmed and normalized valid file paths', async () => {
  const call = { ...calls[0], args: { file_path: ' ./dir//file.txt ' } };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  expect(payload.input.file_path).toBe('dir/file.txt');
  await turn.consumeResults();
  await turn.finish();
});

it.each([
  { url: 'http://example.com', prompt: 'Read' },
  { url: 'https://user:secret@example.com', prompt: 'Read' },
  { url: 'https://example.com', prompt: '' },
  { url: 'https://example.com', prompt: 'Read', format: 'json' },
  { url: 'https://example.com', prompt: 'Read', headers: {} },
])(
  'refuses invalid web_fetch arguments before acquiring a Runtime: %j',
  async (args) => {
    const call = { ...calls[0], name: 'web_fetch', args };
    const result = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(result)).toContain('Hosted web_fetch requires');
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it.each(['default', 'auto-edit'] as const)(
  'requires %s web_fetch approval with the actual destination and persists the result',
  async (mode) => {
    turn = createTurn(false, { mode });
    const call = {
      ...calls[0],
      name: 'web_fetch',
      args: {
        url: 'https://github.com/QwenLM/qwen-code/blob/main/README.md',
        prompt: 'Summarize',
      },
    };
    const running = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    const requestId = await requested();
    const input = JSON.parse(
      (
        await session.resources.read(
          (await checkpoint()).approval!.invocationRef!,
        )
      ).toString(),
    );
    expect(JSON.parse(input.payloadJson).input.url).toBe(
      'https://raw.githubusercontent.com/QwenLM/qwen-code/main/README.md',
    );
    expect(broker.prepare).not.toHaveBeenCalled();
    await resolveHostedAction(session, waiters, requestId, answer('allow'));
    const result = await running;
    expect(broker.execute).toHaveBeenCalledTimes(1);
    expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toMatchObject({
      url: 'https://raw.githubusercontent.com/QwenLM/qwen-code/main/README.md',
      prompt: 'Summarize',
    });
    expect(result[0].functionResponse?.response?.['executionStatus']).toBe(
      'success',
    );
    expect((await session.sink.project()).at(-1)?.message?.parts).toEqual(
      JSON.parse(JSON.stringify(result)),
    );
    await turn.consumeResults();
    await turn.finish();
  },
);

it('does not dispatch a denied web_fetch', async () => {
  turn = createTurn(false, { mode: 'default' });
  const call = {
    ...calls[0],
    name: 'web_fetch',
    args: { url: 'https://example.com/docs', prompt: 'Summarize' },
  };
  const running = turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  expect(JSON.stringify(await running)).toContain('denied');
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
});

it('declares only resident file tools without waiting for runtime warmup', async () => {
  broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
  broker.warm.mockReturnValueOnce(new Promise(() => {}));
  const resident = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
  );
  expect(
    (await resident.declarations(new AbortController().signal)).map(
      (tool) => tool.name,
    ),
  ).toEqual(['read_file', 'write_file', 'edit']);
  expect(broker.resolveCapabilities).toHaveBeenCalledOnce();
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('refuses unresolved capability instead of advertising ordinary tools', async () => {
  broker.resolveCapabilities.mockRejectedValueOnce(
    new Error('scope unavailable'),
  );
  await expect(turn.declarations(new AbortController().signal)).rejects.toThrow(
    'scope unavailable',
  );
  expect(broker.acquire).not.toHaveBeenCalled();
});

it.each([
  'hosted-workspace-shell/1',
  'hosted-workspace-files/2',
  'hosted-workspace-files/3',
  'hosted-workspace-read/1',
  'hosted-workspace-mcp/1',
])(
  'keeps %s declarations independent of capability lookup and warmup',
  async (profile) => {
    broker.warm.mockReturnValueOnce(new Promise(() => {}));
    broker.resolveCapabilities.mockRejectedValue(new Error('must not query'));
    const ordinary = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile },
    );
    expect(
      await ordinary.declarations(new AbortController().signal),
    ).not.toEqual([]);
    expect(broker.resolveCapabilities).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

it('declares loop_wakeup and the cron union on shell/3 but not on shell/1', async () => {
  const mk = (profile: string) =>
    new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile },
    );
  const shell3 = (
    await mk('hosted-workspace-shell/3').declarations(
      new AbortController().signal,
    )
  ).map((tool) => tool.name);
  const shell1 = (
    await mk('hosted-workspace-shell/1').declarations(
      new AbortController().signal,
    )
  ).map((tool) => tool.name);
  // The revision is its /1 counterpart plus the loop surface — nothing the
  // twin declares (todo_write, glob, the file tools) may be dropped.
  expect([...shell3].sort()).toEqual(
    [...shell1, 'loop_wakeup', 'cron_list', 'cron_delete'].sort(),
  );
  expect(shell3).toContain('todo_write');
  expect(shell1).not.toContain('loop_wakeup');
  expect(shell1).not.toContain('cron_list');
  expect(shell1).not.toContain('cron_delete');
});

it('admits public Plan mode on the loop Shell revision shell/3', async () => {
  const mk = (profile: string) =>
    new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile, publicPlanMode: true },
    );
  expect(() => mk('hosted-workspace-shell/3')).not.toThrow();
  expect(() => mk('hosted-workspace-shell/1')).not.toThrow();
});

it('admits ask_user_question on the loop Shell revision shell/3', async () => {
  const mk = (profile: string) =>
    new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
      { profile },
    );
  for (const profile of [
    'hosted-workspace-shell/1',
    'hosted-workspace-shell/3',
  ]) {
    const names = (
      await mk(profile).declarations(new AbortController().signal)
    ).map((tool) => tool.name);
    expect(names).toContain('ask_user_question');
  }
});

it('cron_list and cron_delete drive the loop funnel end to end on shell/3', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
    const wakeKick = vi.fn();
    const loops = new HostedLoopSession(
      {
        authority: session.authority,
        resources: session.resources,
        sink: session.sink,
      },
      session.authority.sessionHeader.sessionKey,
      { cwd: root, classify: async () => ({ allowed: true, reason: null }) },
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
      undefined,
      { profile: 'hosted-workspace-shell/3', loops, wakeKick },
    );
    await turn.declarations(new AbortController().signal);
    const drive = async (name: string, args: Record<string, unknown>) => {
      const call = { ...calls[0], callId: `call-${name}`, name, args };
      const responses = await turn.execute(
        [call],
        [{ functionCall: { id: call.callId, name, args } }],
        'model',
        new AbortController().signal,
      );
      return responses[0].functionResponse?.response;
    };
    expect((await drive('cron_list', {}))?.['wakeups']).toEqual([]);
    const arm = await drive('loop_wakeup', {
      delaySeconds: 60,
      prompt: '/loop check the deploy',
    });
    expect(arm?.['executionStatus']).toBe('success');
    expect(wakeKick).toHaveBeenCalledTimes(1);
    const id = arm?.['id'] as string;
    const listed = (await drive('cron_list', {}))?.['wakeups'] as Array<{
      id: string;
      prompt: string;
    }>;
    expect(listed).toEqual([
      { id, fireAt: arm?.['fireAt'], prompt: '/loop check the deploy' },
    ]);
    // A committed journal wakeup is durable, not session-only; the rendered
    // line must agree with loop_wakeup's survives-a-restart description.
    const listCall = {
      ...calls[0],
      callId: 'call-cron-list-text',
      name: 'cron_list',
      args: {},
    };
    const listResponses = await turn.execute(
      [listCall],
      [{ functionCall: { id: listCall.callId, name: 'cron_list', args: {} } }],
      'model',
      new AbortController().signal,
    );
    const rendered = JSON.stringify(listResponses[0].functionResponse);
    expect(rendered).toContain('[durable]');
    expect(rendered).not.toContain('session-only');
    const del = await drive('cron_delete', { id });
    expect(del?.['cancelled']).toBe(true);
    expect(wakeKick).toHaveBeenCalledTimes(2);
    expect((await drive('cron_list', {}))?.['wakeups']).toEqual([]);
    // An unknown id answers not-cancelled rather than throwing.
    const missing = await drive('cron_delete', { id: 'loop:does-not-exist' });
    expect(missing?.['cancelled']).toBe(false);
    // A padded id is trimmed to the exact wakeup id before cancel (D4): the
    // funnel matches by exact id, so an untrimmed dispatch would silently
    // answer not-cancelled.
    const arm2 = await drive('loop_wakeup', {
      delaySeconds: 60,
      prompt: '/loop padded id',
    });
    const id2 = arm2?.['id'] as string;
    const paddedDel = await drive('cron_delete', { id: `  ${id2}  ` });
    expect(paddedDel?.['cancelled']).toBe(true);
    expect((await drive('cron_list', {}))?.['wakeups']).toEqual([]);
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

it('cron_create/list/delete drive the automation union on shell/4', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
    const created: Array<{ definition: unknown; key: string }> = [];
    const retired: Array<{ id: string; key: string }> = [];
    const automation = {
      id: 'asch_x',
      sessionId: 'session-a',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      goal: 'check the deploy',
      state: 'active',
      enabled: true,
    };
    const store = {
      automationsCreate: async (definition: unknown, key: string) => {
        created.push({ definition, key });
        return { automation, replayed: false };
      },
      automationsList: async () => ({
        data: [automation],
        hasMore: false,
        nextCursor: null,
      }),
      automationsRetire: async (id: string, key: string) => {
        retired.push({ id, key });
        return {
          automation: { ...automation, state: 'retired' },
          replayed: false,
        };
      },
    };
    const loops = new HostedLoopSession(
      {
        authority: session.authority,
        resources: session.resources,
        sink: session.sink,
      },
      session.authority.sessionHeader.sessionKey,
      { cwd: root, classify: async () => ({ allowed: true, reason: null }) },
    );
    const crons = new HostedCronSession(store, loops, {
      classify: async () => ({ allowed: true, reason: null }),
    });
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile: 'hosted-workspace-shell/4', loops, crons },
    );
    const declared = await turn.declarations(new AbortController().signal);
    expect(declared.map((tool) => tool.name)).toContain('cron_create');
    const drive = async (name: string, args: Record<string, unknown>) => {
      const call = { ...calls[0], callId: `call-${name}`, name, args };
      const responses = await turn.execute(
        [call],
        [{ functionCall: { id: call.callId, name, args } }],
        'model',
        new AbortController().signal,
      );
      return responses[0].functionResponse?.response;
    };
    const createdResp = await drive('cron_create', {
      cron: '*/5 * * * *',
      prompt: '/loop check the deploy',
      recurring: true,
    });
    expect(createdResp?.['executionStatus']).toBe('success');
    expect(created).toHaveLength(1);
    // The key is scoped to the Session + turn + call identity (a bounded hash),
    // not the bare model call id, so two Sessions cannot collide on it.
    const scopedKey = (callId: string, verb: string) =>
      'loop:' +
      createHash('sha256')
        .update(
          `${session.authority.sessionHeader.sessionKey.sessionId}\u0000prompt\u0000${callId}`,
          'utf8',
        )
        .digest('hex') +
      `:${verb}`;
    expect(created[0]?.key).toBe(scopedKey('call-cron_create', 'create'));
    expect(created[0]?.key).not.toBe('loop:call-cron_create:create');
    // The union lists the definition plus a pending wakeup.
    await drive('loop_wakeup', { delaySeconds: 60, prompt: '/loop tick' });
    const listed = await drive('cron_list', {});
    expect(
      (listed?.['definitions'] as Array<{ id: string }>).map((d) => d.id),
    ).toEqual(['asch_x']);
    expect((listed?.['wakeups'] as unknown[]).length).toBe(1);
    // A definition id routes to the ledger retire, not the wakeup cancel.
    const del = await drive('cron_delete', { id: 'asch_x' });
    expect(del?.['retired']).toBe(true);
    expect(retired).toEqual([
      { id: 'asch_x', key: scopedKey('call-cron_delete', 'retire') },
    ]);
    // A one-shot is refused with a typed tool error, not a store call.
    const oneShot = await drive('cron_create', {
      cron: '*/5 * * * *',
      prompt: '/loop once',
      recurring: false,
    });
    expect(oneShot?.['executionStatus']).not.toBe('success');
    expect(created).toHaveLength(1);
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

it('cron_create rides its arm-time review, not the interactive approval dialog', async () => {
  const automation = {
    id: 'asch_y',
    sessionId: 'session-a',
    cron: '*/5 * * * *',
    timezone: 'UTC',
    goal: 'check',
    state: 'active',
    enabled: true,
  };
  const store = {
    automationsCreate: async () => ({ automation, replayed: false }),
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => ({ automation, replayed: false }),
  };
  const crons = new HostedCronSession(store, undefined, {
    classify: async () => ({ allowed: true, reason: null }),
  });
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'auto', timeoutMs: 60_000 }, waiters },
    { profile: 'hosted-workspace-shell/4', crons },
  );
  // A blocking auto-approval classifier would refuse an ordinary tool; the
  // schedule's arm-time review is its single classification, so it is exempt.
  turn.setPermissionClassifier(async () => ({
    shouldBlock: true,
    reason: 'would block an ordinary tool',
    unavailable: false,
    model: 'test',
    durationMs: 0,
    stage: 'fast',
  }));
  await turn.declarations(new AbortController().signal);
  const call = {
    ...calls[0],
    callId: 'call-cron_create',
    name: 'cron_create',
    args: { cron: '*/5 * * * *', prompt: '/loop check', recurring: true },
  };
  const responses = await turn.execute(
    [call],
    [
      {
        functionCall: { id: call.callId, name: 'cron_create', args: call.args },
      },
    ],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['executionStatus']).toBe(
    'success',
  );
});
