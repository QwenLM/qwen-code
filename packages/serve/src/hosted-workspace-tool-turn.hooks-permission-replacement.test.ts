/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { type ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  HostedHookSession,
} from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import {
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import {
  calls,
  parts,
  answer,
  editA,
  editB,
  editC,
  reportedInputs,
  replaceWith,
  allowWith,
  hookInputs,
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
  requested,
  checkpoint,
  toolResultErrors,
  hookSession,
  durableHooks,
  savedHook,
  toolInputOf,
} = useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

it('runs what a PermissionRequest allow replaced on the input PreToolUse left, without asking', async () => {
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: allowWith(editC),
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(hookInputs(seen)).toEqual([
    [HookEventName.PreToolUse, editA],
    [HookEventName.PermissionRequest, editB],
    [HookEventName.PostToolUse, editC],
    [HookEventName.PostToolBatch, editC],
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editC);
  const intent = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find((event) => event.kind === 'tool.intent')!;
  expect(
    await toolInputOf(
      intent.payload['argsRef'] as unknown as ManagedSessionDurableRef,
    ),
  ).toEqual(editC);
  // Each saved plan names the order and proves the input its Hook ran on.
  const occurrence = `prompt:${calls[1].callId}`;
  for (const [event, input] of [
    [HookEventName.PreToolUse, editA],
    [HookEventName.PermissionRequest, editB],
  ] as const)
    expect((await savedHook(event, occurrence)).plan).toMatchObject({
      toolInputOrder: HOSTED_TOOL_INPUT_ORDER,
      input: { tool_input: input },
    });
  const history = await session.sink.project();
  for (const attempt of [1, 2])
    expect(
      await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
      `attempt ${attempt}`,
    ).toEqual(responses);
  expect(seen).toHaveLength(4);
  expect(await session.sink.project()).toEqual(history);
  expect(broker.execute).toHaveBeenCalledOnce();
});

it.each(['allow', 'deny', 'expire', 'cancel'] as const)(
  'asks once about the final input a PreToolUse ask still owes after a PermissionRequest allow (%s)',
  async (outcome) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () => ({
        hookSpecificOutput: {
          hookEventName: HookEventName.PreToolUse,
          permissionDecision: 'ask',
          updatedInput: editB,
        },
      }),
      [HookEventName.PermissionRequest]: allowWith(editC),
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(
      false,
      { mode: 'default', timeoutMs: outcome === 'expire' ? 1_000 : 60_000 },
      create(),
    );
    const controller = new AbortController();
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      controller.signal,
    );
    if (outcome === 'expire') await running;
    else {
      const approval = await requested();
      expect(broker.prepare).not.toHaveBeenCalled();
      if (outcome === 'cancel') {
        controller.abort(new Error('turn cancelled'));
        await expect(running).rejects.toThrow('turn cancelled');
      } else {
        await resolveHostedAction(session, waiters, approval, answer(outcome));
        await running;
      }
    }
    const [approval, ...others] = actionIds();
    expect(others).toEqual([]);
    expect(session.authority.action(approval)?.state).toBe(
      outcome === 'expire'
        ? 'expired'
        : outcome === 'cancel'
          ? 'cancelled'
          : 'decided',
    );
    const options = JSON.parse(
      (
        await session.resources.read(
          session.authority.action(approval)!.optionsRef!,
        )
      ).toString(),
    );
    expect(await toolInputOf(options.inputRef)).toEqual(editC);
    expect(hookInputs(seen).slice(0, 2)).toEqual([
      [HookEventName.PreToolUse, editA],
      [HookEventName.PermissionRequest, editB],
    ]);
    expect(broker.execute).toHaveBeenCalledTimes(outcome === 'allow' ? 1 : 0);
    if (outcome === 'allow')
      expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editC);
    else expect(broker.prepare).not.toHaveBeenCalled();
  },
);

it('replaces the whole input with each Hook replacement, never merging fields back', async () => {
  const preInput = { file_path: 'b.txt', new_string: 'from PreToolUse' };
  const permissionInput = { file_path: 'c.txt', old_string: 'x' };
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(preInput),
    [HookEventName.PermissionRequest]: allowWith(permissionInput),
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create());
  await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(seen[1].input['tool_input']).toEqual(preInput);
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(
    permissionInput,
  );
});

it.each([
  {
    name: 'deny with a replacement',
    output: {
      hookSpecificOutput: {
        decision: { behavior: 'deny', updatedInput: editC },
      },
    },
    refusal: 'PermissionRequest Hook denied the call.',
  },
  {
    name: 'stop with an allowed replacement',
    output: {
      continue: false,
      hookSpecificOutput: {
        decision: { behavior: 'allow', updatedInput: editC },
      },
    },
    refusal: 'PermissionRequest Hook denied the call.',
  },
  {
    name: 'block with an allowed replacement',
    output: {
      decision: 'block',
      hookSpecificOutput: {
        decision: { behavior: 'allow', updatedInput: editC },
      },
    },
    refusal: 'PermissionRequest Hook denied the call.',
  },
  ...[null, 'text', ['x'], 0, false].map((updatedInput) => ({
    name: `allow with updatedInput ${JSON.stringify(updatedInput)}`,
    output: allowWith(updatedInput)(),
    refusal:
      'PermissionRequest Hook allowed the call with an updatedInput that is not a JSON object, so the call did not run.',
  })),
])(
  'refuses a PermissionRequest $name and reports the input PreToolUse left',
  async ({ output, refusal }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PermissionRequest]: () => output,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const signal = new AbortController().signal;
    const responses = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBe(refusal);
    expect(hookInputs(seen)).toEqual([
      [HookEventName.PreToolUse, editA],
      [HookEventName.PermissionRequest, editB],
      [HookEventName.PostToolBatch, editB],
    ]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(
      await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
    ).toEqual(responses);
    expect(seen).toHaveLength(3);
    expect(await session.sink.project()).toEqual(history);
  },
);

it.each([
  {
    name: 'without updatedInput',
    output: allowWith(),
    runs: editB,
    asks: false,
  },
  {
    name: 'with no allow and a lone updatedInput',
    output: () => ({
      hookSpecificOutput: {
        hookEventName: HookEventName.PermissionRequest,
        decision: { updatedInput: editC },
      },
    }),
    runs: editB,
    asks: true,
  },
])(
  'runs the input PreToolUse left after a PermissionRequest $name',
  async ({ output, runs, asks }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PermissionRequest]: output,
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    if (asks) {
      const approval = await requested();
      expect(
        await toolInputOf((await checkpoint()).approval!.invocationRef!),
      ).toEqual(runs);
      await resolveHostedAction(session, waiters, approval, answer('allow'));
    }
    await running;
    expect(actionIds()).toHaveLength(asks ? 1 : 0);
    expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(runs);
    expect(hookInputs(seen).slice(2)).toEqual([
      [HookEventName.PostToolUse, runs],
      [HookEventName.PostToolBatch, runs],
    ]);
  },
);

it.each([
  {
    name: 'PreToolUse',
    pre: replaceWith({ ...editB, file_path: '../outside' }),
    permission: allowWith(editC),
    events: [HookEventName.PreToolUse, HookEventName.PostToolBatch],
    reported: { ...editB, file_path: '../outside' },
  },
  {
    name: 'PermissionRequest',
    pre: replaceWith(editB),
    permission: allowWith({ ...editC, file_path: '../outside' }),
    events: [
      HookEventName.PreToolUse,
      HookEventName.PermissionRequest,
      HookEventName.PostToolBatch,
    ],
    reported: { ...editC, file_path: '../outside' },
  },
])(
  'refuses an object a $name Hook left that fails admission, never running an earlier input',
  async ({ pre, permission, events, reported }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: pre,
      [HookEventName.PermissionRequest]: permission,
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const responses = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'relative to the saved Session working directory',
    );
    expect(seen.map(({ event }) => event)).toEqual(events);
    expect(reportedInputs(seen.at(-1))).toEqual([reported]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it('refuses a Hook replacement whose encoding exceeds the inline Session Store limit', async () => {
  const large = { ...editC, new_string: '"'.repeat(20_000) };
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: allowWith(large),
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create());
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'inline Session Store limit',
  );
  expect(reportedInputs(seen.at(-1))).toEqual([large]);
  expect(broker.prepare).not.toHaveBeenCalled();
  // The refusal settles the call; the Turn itself never needs recovery.
  expect(await toolResultErrors()).toEqual([
    expect.stringContaining('inline Session Store limit'),
  ]);
});

it.each([
  { mode: 'yolo', call: 1, pre: undefined, permission: false, asks: false },
  { mode: 'yolo', call: 1, pre: 'ask', permission: false, asks: true },
  { mode: 'default', call: 0, pre: undefined, permission: false, asks: false },
  { mode: 'default', call: 0, pre: 'allow', permission: false, asks: false },
  { mode: 'default', call: 0, pre: 'ask', permission: false, asks: true },
  { mode: 'default', call: 1, pre: undefined, permission: true, asks: true },
  { mode: 'default', call: 1, pre: 'allow', permission: true, asks: true },
  {
    mode: 'default',
    call: 1,
    pre: undefined,
    permission: true,
    allow: true,
    asks: false,
  },
  {
    mode: 'default',
    call: 1,
    pre: 'ask',
    permission: true,
    allow: true,
    asks: true,
  },
  {
    mode: 'auto-edit',
    call: 1,
    pre: undefined,
    permission: false,
    asks: false,
  },
  { mode: 'auto-edit', call: 1, pre: 'ask', permission: false, asks: true },
] as const)(
  'keeps who is asked in $mode mode for call $call (PreToolUse $pre, PermissionRequest allow $allow)',
  async ({ mode, call, pre, permission, asks, ...rest }) => {
    const allow = 'allow' in rest;
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () =>
        pre && {
          hookSpecificOutput: {
            hookEventName: HookEventName.PreToolUse,
            permissionDecision: pre,
          },
        },
      [HookEventName.PermissionRequest]: allow ? allowWith() : () => undefined,
      [HookEventName.PostToolUse]: () => undefined,
    });
    turn = createTurn(false, { mode }, create());
    const running = turn.execute(
      [calls[call]],
      [parts[call]],
      'model',
      new AbortController().signal,
    );
    if (asks)
      await resolveHostedAction(
        session,
        waiters,
        await requested(),
        answer('allow'),
      );
    await running;
    expect(
      seen.filter(({ event }) => event === HookEventName.PermissionRequest),
    ).toHaveLength(permission ? 1 : 0);
    expect(actionIds()).toHaveLength(asks ? 1 : 0);
    expect(broker.execute).toHaveBeenCalledOnce();
  },
);

it('refuses a PreToolUse ask when the Session has no approval policy', async () => {
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: () => ({
      hookSpecificOutput: {
        hookEventName: HookEventName.PreToolUse,
        permissionDecision: 'ask',
      },
    }),
    [HookEventName.PermissionRequest]: allowWith(),
  });
  turn = createTurn(false, undefined, create());
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    'Hook requires approval, but no approval policy is available.',
  );
  expect(seen.map(({ event }) => event)).toEqual([HookEventName.PreToolUse]);
  expect(broker.prepare).not.toHaveBeenCalled();
});

it('refuses the call when the turn is cancelled during its PermissionRequest', async () => {
  const controller = new AbortController();
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: () => {
      controller.abort(new Error('turn cancelled'));
      return allowWith(editC)();
    },
  });
  turn = createTurn(false, { mode: 'default' }, create());
  await expect(
    turn.execute([calls[1]], [parts[1]], 'model', controller.signal),
  ).rejects.toThrow('turn cancelled');
  expect(seen.map(({ event }) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PermissionRequest,
  ]);
  expect(await toolResultErrors()).toEqual([
    'PermissionRequest Hook denied the call.',
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

it('proves an oversized PermissionRequest plan against the input PreToolUse left', async () => {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PermissionRequest]: allowWith(editC),
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PermissionRequest,
  );
  turn = createTurn(false, { mode: 'default' }, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    'PermissionRequest Hook denied the call.',
  );
  expect(hookInputs(seen)).toEqual([
    [HookEventName.PreToolUse, editA],
    [HookEventName.PostToolBatch, editB],
  ]);
  const { plan } = await savedHook(
    HookEventName.PermissionRequest,
    `prompt:${calls[1].callId}`,
  );
  expect(plan).toMatchObject({
    toolInputOrder: HOSTED_TOOL_INPUT_ORDER,
    refusedInputDigest: expect.any(String),
  });
  expect(broker.prepare).not.toHaveBeenCalled();
  const history = await session.sink.project();
  expect(
    await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
      responses,
      'model',
      signal,
    ),
  ).toEqual(responses);
  expect(seen).toHaveLength(2);
  expect(await session.sink.project()).toEqual(history);
});

it('binds an MCP call to the arguments its Hooks left and renews only its grant', async () => {
  let expiresAt = 1;
  const toolInput = vi.fn(
    (_name: string, args: Record<string, unknown>, runtimeCallId: string) => ({
      toolName: 'managed_mcp_call',
      input: {
        server: 'echo',
        arguments: args,
        grant: { expiresAt, runtimeCallId },
      },
    }),
  );
  const mcp = {
    broker,
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [
      { name: 'mcp_echo', parametersJsonSchema: { type: 'object' } },
    ],
    toolInput,
  };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) => {
      if (event === HookEventName.PreToolUse)
        return replaceWith({ text: 'B' })();
      if (event !== HookEventName.PermissionRequest) return undefined;
      expiresAt = 2;
      return allowWith({ text: 'C' })();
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
    { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      hooks: hookSession(fire),
    },
  );
  const call = { ...calls[0], name: 'mcp_echo', args: { text: 'A' } };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(
    fire.mock.calls
      .slice(0, 2)
      .map(([event, , fields]) => [event, fields['tool_input']]),
  ).toEqual([
    [HookEventName.PreToolUse, { text: 'A' }],
    [HookEventName.PermissionRequest, { text: 'B' }],
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.execute).toHaveBeenCalledOnce();
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  const final = toolInput.mock.calls.at(-1)!;
  expect(final[1]).toEqual({ text: 'C' });
  expect(payload).toEqual({
    toolName: 'managed_mcp_call',
    input: {
      server: 'echo',
      arguments: { text: 'C' },
      grant: { expiresAt: 2, runtimeCallId: final[2] },
    },
  });
});
