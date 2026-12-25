/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { type HttpToolPublicationOwner } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { LocalJsonlManagedSessionJournalHandle } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { HostedHookSession } from './hosted-hook-session.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import {
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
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
const { createTurn, requested, hookSession } =
  useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

it.each(['decision', 'expiry'])(
  'writes nothing when the Session blocks while the %s waits in the queue',
  async (resolution) => {
    turn = createTurn(false, { mode: 'default' });
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    const requestId = await requested();
    // Hold another write inside the authority's queue.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const inQueue = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const append =
      LocalJsonlManagedSessionJournalHandle.prototype.appendTransaction;
    vi.spyOn(
      LocalJsonlManagedSessionJournalHandle.prototype,
      'appendTransaction',
    ).mockImplementationOnce(async function (
      this: LocalJsonlManagedSessionJournalHandle,
      records,
    ) {
      entered();
      await gate;
      return append.call(this, records);
    });
    const held = commit('assistant', [{ text: 'held' }], 'model');
    await inQueue;
    let signalQueued!: () => void;
    const actionQueued = new Promise<void>((resolve) => {
      signalQueued = resolve;
    });
    const resolveAction = session.authority.resolveAction.bind(
      session.authority,
    );
    const queued = vi
      .spyOn(session.authority, 'resolveAction')
      .mockImplementationOnce((...args) => {
        const result = resolveAction(...args);
        signalQueued();
        return result;
      });
    const now =
      resolution === 'expiry'
        ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
        : undefined;
    // Observe only the answer's write; the Turn settles its own Action later.
    const notify = vi.spyOn(waiters, 'notify').mockImplementation(() => {});
    let blocked = false;
    const answering = resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => blocked,
    );
    try {
      await Promise.race([actionQueued, answering]);
      expect(queued).toHaveBeenCalled();
      blocked = true;
    } finally {
      release();
    }
    await held;
    await expect(answering).resolves.toEqual({
      status: 409,
      code: 'hosted_turn_recovery_required',
      reason: 'turn_blocked',
    });
    expect(session.authority.action(requestId)?.state).toBe('requested');
    expect(session.authority.writesStopped).toBe(false);
    expect(notify).toHaveBeenCalledWith(requestId);
    now?.mockRestore();
    notify.mockRestore();
    await resolveHostedAction(session, waiters, requestId, answer('deny'));
    await running;
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it('executes corrected Unicode after a refused batch with exact command bytes', async () => {
  turn = createTurn(true);
  const invalid = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  const run = (call: ToolCallRequestInfo) =>
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
  await run(invalid);
  await turn.consumeResults();
  broker.execute.mockResolvedValue({
    executionStatus: 'not_started',
    responseParts: [],
    error: { message: 'fixture stop' },
    capture: null,
  });
  const args = {
    command: ' printf 中文😀é\\ud800\x1b\x01\x7f\u2028\u2029 ',
    description: '中文😀',
  };
  await run({ ...invalid, callId: 'corrected-unicode', args });
  const input = JSON.parse(broker.execute.mock.calls[0][1]).input;
  expect(input).toEqual({ ...args, is_background: false });
  expect(broker.execute).toHaveBeenCalledOnce();
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

it('refuses an oversized assistant record on the early Unicode refusal path', async () => {
  turn = createTurn(true);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  messageFitsInline.mockImplementation((type) => type !== 'assistant');
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow(
    'Hosted assistant record exceeds the inline Session Store limit.',
  );
  expect(await session.sink.project()).toEqual([]);
});

it('refuses an oversized tool refusal on the early Unicode refusal path', async () => {
  turn = createTurn(true);
  const call = {
    ...calls[0],
    name: 'run_shell_command',
    args: { command: '\ud800' },
  };
  messageFitsInline.mockImplementation((type) => type !== 'tool_result');
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow(
    'Hosted tool refusal exceeds the inline Session Store limit.',
  );
  expect(await session.sink.project()).toEqual([]);
});

it.each([false, true])(
  'preserves an acquired owner for a later Unicode refusal (commit failure: %s)',
  async (failCommit) => {
    const original = commit;
    let resultCommits = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result' && ++resultCommits === 2 && failCommit)
        throw new Error('refusal commit failed');
      return original(...args);
    };
    turn = createTurn(true);
    await turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
    const call = {
      ...calls[0],
      callId: 'later-invalid',
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    const execution = turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    if (failCommit)
      await expect(execution).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
    else {
      const response = await execution;
      expect(response[0].functionResponse?.response?.['error']).toContain(
        'unpaired UTF-16 surrogate',
      );
      await turn.consumeResults();
    }
    expect(broker.acquire).toHaveBeenCalledOnce();
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(broker.release).not.toHaveBeenCalled();
    if (failCommit)
      await expect(turn.finish()).rejects.toBeInstanceOf(
        HostedToolRecoveryRequiredError,
      );
    else await turn.finish();
    expect(broker.release).toHaveBeenCalledTimes(failCommit ? 0 : 1);
  },
);

it.each(
  [false, true].flatMap((publication) =>
    [1, 2].flatMap((version) =>
      ['command', 'description'].flatMap((field) =>
        ['\ud800', '\udc00', '😀\ud800', '\udc00\ud800'].flatMap((value) =>
          [false, true].map((invalidLast) => ({
            publication,
            version,
            field,
            value,
            invalidLast,
          })),
        ),
      ),
    ),
  ),
)(
  'durably refuses malformed Shell Unicode before Hooks and acquisition: %j',
  async ({ publication, version, field, value, invalidLast }) => {
    const owner = {
      owner: vi.fn(),
      request: vi.fn(),
      rememberAdmission: vi.fn(),
    } as unknown as HttpToolPublicationOwner;
    const fire = vi.fn<HostedHookSession['fire']>();
    const makeTurn = () =>
      new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        publication
          ? { owner, captureBytes: 1024 }
          : {
              resources: session.resources,
              assertWritable: async () => undefined,
            },
        undefined,
        { settings: { mode: 'default', timeoutMs: 100 }, waiters },
        {
          hooks: hookSession(fire),
          profile: 'hosted-workspace-shell/' + version,
        },
      );
    turn = makeTurn();
    const invalid = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: 'printf valid', [field]: value },
    };
    const siblingShell = {
      ...invalid,
      callId: 'valid-shell',
      args: { command: 'pwd' },
    };
    const siblingWrite = {
      ...calls[1],
      name: 'write_file',
      args: { file_path: 'sibling.txt', content: 'unexecuted' },
    };
    const batch = invalidLast
      ? [siblingShell, siblingWrite, invalid]
      : [invalid, siblingShell, siblingWrite];
    const invalidIndex = invalidLast ? 2 : 0;
    const input = batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));
    const responses = await turn.execute(
      batch,
      input,
      'model',
      new AbortController().signal,
    );
    expect(responses.map((part) => part.functionResponse?.id)).toEqual(
      batch.map((call) => call.callId),
    );
    expect(responses[invalidIndex].functionResponse?.response?.['error']).toBe(
      'Hosted Shell ' +
        field +
        ' contains an unpaired UTF-16 surrogate. Provide valid Unicode and retry.',
    );
    for (const [index, response] of responses.entries())
      if (index !== invalidIndex)
        expect(response.functionResponse?.response?.['error']).toContain(
          'not executed',
        );
    expect(fire).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.registerPublisher).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.prepareV3).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(owner.request).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(history[0].message?.parts).toEqual(input);
    expect(history[1].message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    const restored = makeTurn();
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect(await session.sink.project()).toEqual(history);
    await expect(
      restored.resumeHookResults(
        responses.slice(0, 1),
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(fire).not.toHaveBeenCalled();
    await turn.finish();
    await restored.close();
  },
);

it.each([
  {
    name: 'run_shell_command',
    args: { command: 'pwd', timeout: 0 },
    error: 'Hosted Shell timeout must be an integer from 1 to 600000 ms.',
  },
  {
    name: 'run_shell_command',
    args: { command: 'pwd', description: 7 },
    error: 'Hosted Shell description must be a string.',
  },
])(
  'preserves the $name validation error beside malformed Unicode',
  async ({ name, args, error }) => {
    turn = createTurn(true);
    const batch = [
      { ...calls[0], name, args },
      { ...calls[1], name: 'run_shell_command', args: { command: '\ud800' } },
    ];
    const responses = await turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(error);
    expect(responses[1].functionResponse?.response?.['error']).toContain(
      'unpaired UTF-16 surrogate',
    );
    expect((await session.sink.project())[1].message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'replays a Unicode refusal with optional sibling args (omitted: %s)',
  async (omitted) => {
    const fire = vi.fn<HostedHookSession['fire']>();
    const makeTurn = () =>
      createTurn(true, { mode: 'default' }, hookSession(fire));
    turn = makeTurn();
    const batch = [
      { ...calls[0], name: 'run_shell_command', args: { command: '\ud800' } },
      { ...calls[1], name: 'read_file', args: {} },
    ];
    const input = batch.map((call, index) => ({
      functionCall: {
        id: call.callId,
        name: call.name,
        ...(omitted && index === 1 ? {} : { args: call.args }),
      },
    }));
    const responses = await turn.execute(
      batch,
      input,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'unpaired UTF-16 surrogate',
    );
    expect(responses[1].functionResponse?.response?.['error']).toContain(
      'require file_path',
    );
    const restored = makeTurn();
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    expect((await session.sink.project())[0].message?.parts).toEqual(input);
    expect(fire).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await turn.finish();
    await restored.close();
  },
);

it.each([false, true])(
  'checks malformed Shell before permission Hooks on an MCP turn (declared: %s)',
  async (declared) => {
    const fire = vi.fn<HostedHookSession['fire']>();
    const mcp = {
      broker: { ...broker, runtimeSessionId: 'prompt' },
      ensureReady: async () => undefined,
      refresh: vi.fn(async () => undefined),
      tools: () => [],
      toolInput: () => undefined,
    };
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      declared
        ? {
            resources: session.resources,
            assertWritable: async () => undefined,
          }
        : undefined,
      undefined,
      { settings: { mode: 'default', timeoutMs: 100 }, waiters },
      {
        profile: declared
          ? 'hosted-workspace-shell/1'
          : 'hosted-workspace-files/1',
        hooks: hookSession(fire),
        mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      },
    );
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    const batch = declared ? [call, calls[1]] : [call];
    const execution = turn.execute(
      batch,
      batch.map((item) => ({
        functionCall: { id: item.callId, name: item.name, args: item.args },
      })),
      'model',
      new AbortController().signal,
    );
    if (declared) {
      const responses = await execution;
      expect(responses[0].functionResponse?.response?.['error']).toContain(
        'unpaired UTF-16 surrogate',
      );
      expect(responses[1].functionResponse?.response?.['error']).toContain(
        'not executed',
      );
      expect((await session.sink.project()).map((entry) => entry.type)).toEqual(
        ['assistant', 'tool_result'],
      );
      await turn.finish();
    } else {
      await expect(execution).rejects.toThrow(
        'Hosted Workspace profile refused a tool call.',
      );
      expect(await session.sink.project()).toEqual([]);
    }
    expect(mcp.refresh).toHaveBeenCalled();
    expect(fire).not.toHaveBeenCalled();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.release).not.toHaveBeenCalled();
  },
);

it.each(
  ['assistant', 'tool_result'].flatMap((failedType) =>
    [false, true].map((lostReply) => ({ failedType, lostReply })),
  ),
)(
  'keeps malformed Shell Unicode recovery blocked after $failedType commit failure (lost reply: $lostReply)',
  async ({ failedType, lostReply }) => {
    const original = commit;
    commit = async (...args) => {
      if (args[0] === failedType) {
        if (lostReply) await original(...args);
        throw new Error('lost Unicode refusal commit');
      }
      return original(...args);
    };
    turn = createTurn(true);
    const call = {
      ...calls[0],
      name: 'run_shell_command',
      args: { command: '\ud800' },
    };
    await expect(
      turn.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    await expect(turn.finish()).rejects.toBeInstanceOf(
      HostedToolRecoveryRequiredError,
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual(
      failedType === 'assistant'
        ? lostReply
          ? ['assistant']
          : []
        : lostReply
          ? ['assistant', 'tool_result']
          : ['assistant'],
    );
  },
);
