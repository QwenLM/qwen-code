/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import {
  HostedApprovalWaiters,
  hostedApprovalAsks,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import { writeHostedTodos } from './hosted-todo-session.js';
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
const { createSearchTurn, createV3Turn, actionIds, requested, hookSession } =
  useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

// S5 (#18149): a Hooks plan resumes only on a Hooks Session, and only while
// the journal still holds exactly the Hook results the plan recorded. An
// occurrence with a record but no result reads as undefined.
it.each([
  ['a Session without Hooks', false, [] as const],
  ['an occurrence with no result', true, undefined],
  [
    'a different result',
    true,
    [{ event: 'PreToolUse', resultDigest: 'b'.repeat(64) }] as const,
  ],
])('declines a saved Hooks batch on %s', async (_, hooks, current) => {
  const call = { ...calls[0], args: { file_path: 'a.txt' } };
  const saved = {
    plan: {
      promptId: 'prompt',
      runtime: {
        runtimeSessionId: 'extensions-components-owner',
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      },
      calls: [
        {
          call,
          hookResults: [{ event: 'PreToolUse', resultDigest: 'a'.repeat(64) }],
        },
      ],
    },
  };
  const receiver = {
    session,
    hooks: hooks
      ? { broker: { runtimeSessionId: 'extensions-components-owner' } }
      : undefined,
    broker: { ...broker, runtimeSessionId: 'extensions-components-owner' },
    promptId: 'prompt',
    savedToolHookResults: vi.fn().mockReturnValue(current),
    executeNative: vi.fn(),
  };
  await expect(
    Reflect.apply(
      HostedWorkspaceToolTurn.prototype.resumeSavedNativeBatch,
      receiver,
      [saved, 1, new AbortController().signal],
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(receiver.executeNative).not.toHaveBeenCalled();
});

// #13753 I3: the read profile's two tools dispatch like any profile's.
it('dispatches read_file and glob on the read profile', async () => {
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
    { profile: 'hosted-workspace-read/1' },
  );
  const reads = [
    { ...calls[0], name: 'read_file', args: { file_path: 'a.txt' } },
    {
      ...calls[0],
      callId: 'call-glob',
      name: 'glob',
      args: { pattern: '**/*.ts' },
    },
  ];
  await turn.execute(
    reads,
    reads.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(
    broker.execute.mock.calls.map(
      (args: unknown[]) => JSON.parse(args[1] as string).toolName,
    ),
  ).toEqual(['read_file', 'glob']);
  await turn.consumeResults();
  await turn.finish();
});

// #13753 I3: every tool that writes, and every other tool, is refused on
// the read profile before the Broker is acquired.
it.each([
  ['web_fetch', { url: 'https://example.com/docs', prompt: 'Summarize' }],
  ['write_file', { file_path: 'a.txt', content: 'x' }],
  ['edit', { file_path: 'a.txt', old_string: 'a', new_string: 'b' }],
  ['run_shell_command', { command: 'touch a.txt' }],
  ['monitor', { command: 'tail -f a.txt' }],
  ['agent', { description: 'd', prompt: 'p' }],
  ['send_message', { to: 'parent', message: 'm' }],
])('refuses %s on the read profile before the Broker', async (name, args) => {
  const reader = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    { resources: session.resources, assertWritable: async () => {} },
    undefined,
    undefined,
    { profile: 'hosted-workspace-read/1' },
  );
  await reader.declarations(new AbortController().signal);
  const call = { ...calls[0], name, args };
  await expect(
    reader.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(broker.acquire).not.toHaveBeenCalled();
});

// Native glob follows the Session profile; namespaced MCP tools still ask.
it.each([
  ['hosted-workspace-files/1', 'default'],
  ['hosted-workspace-files/1', 'auto-edit'],
  ['hosted-workspace-read/1', 'default'],
  ['hosted-workspace-external-files/1', 'default'],
  ['hosted-workspace-shell/1', 'default'],
  ['hosted-workspace-shell/1', 'auto-edit'],
] as const)(
  'pre-approves native glob on %s in %s mode',
  async (profile, mode) => {
    const globCall = {
      ...calls[0],
      callId: 'call-glob',
      name: 'glob',
      args: { pattern: '**/*.ts' },
    };
    const globParts: Part[] = [
      {
        functionCall: {
          id: globCall.callId,
          name: globCall.name,
          args: globCall.args,
        },
      },
    ];
    const native = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      profile === 'hosted-workspace-shell/1'
        ? { resources: session.resources, assertWritable: async () => {} }
        : undefined,
      undefined,
      { settings: { mode, timeoutMs: 60_000 }, waiters },
      { profile },
    );
    const responses = await native.execute(
      [globCall],
      globParts,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBeUndefined();
    expect(actionIds()).toEqual([]);
    expect(
      broker.execute.mock.calls.map(
        (args: unknown[]) => JSON.parse(args[1] as string).toolName,
      ),
    ).toEqual(['glob']);
    await native.consumeResults();
    await native.finish();
  },
);

it('asks before an MCP glob on the ordinary file profile', async () => {
  const name = `mcp_${'a'.repeat(32)}`;
  const mcp = {
    broker,
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name, parametersJsonSchema: { type: 'object' } }],
    toolInput: (tool: string) =>
      tool === name ? { toolName: 'managed_mcp_call', input: {} } : undefined,
  };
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
      profile: 'hosted-workspace-files/1',
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
    },
  );
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['glob', name]),
  );
  const call = {
    ...calls[0],
    callId: 'call-glob-mcp',
    name,
    args: { pattern: '**/*.ts' },
  };
  const running = turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  expect(actionIds()).toEqual([requestId]);
  expect(broker.execute).not.toHaveBeenCalled();
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
  await turn.consumeResults();
  await turn.finish();
});

it('refuses a glob call without an admitted search profile', async () => {
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts' },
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
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(broker.acquire).not.toHaveBeenCalled();
});

it('declares todo_write on hosted-workspace-files/3', async () => {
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
    { profile: 'hosted-workspace-files/3' },
  );
  const declarations = await turn.declarations(new AbortController().signal);
  const names = declarations.map((tool) => tool.name);
  expect(names).toContain('todo_write');
  expect(names).toContain('glob');
  // files/3 keeps everything files/2 declares, including the shipped fetch.
  expect(names).toContain('web_fetch');
  expect(names).not.toContain('run_shell_command');
  // The byte budget is enforced, so the declaration has to expose it too.
  expect(
    JSON.stringify(
      declarations.find((tool) => tool.name === 'todo_write')
        ?.parametersJsonSchema,
    ),
  ).toContain('16,000 bytes');
});

it.each(['hosted-workspace-files/1', 'hosted-workspace-files/2'])(
  'never offers todo_write on %s',
  async (profile) => {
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
      { profile },
    );
    const names = (await turn.declarations(new AbortController().signal)).map(
      (tool) => tool.name,
    );
    expect(names).not.toContain('todo_write');
  },
);

it('refuses todo_write on a /2 profile before the Broker', async () => {
  turn = createSearchTurn('hosted-workspace-files/2');
  const call = {
    ...calls[0],
    name: 'todo_write',
    args: { todos: [{ id: 'a', content: 'a', status: 'pending' }] },
  };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(broker.acquire).not.toHaveBeenCalled();
});

// #15076: a malformed task-list call is refused before the Runtime is
// acquired, so its correction costs no durable work.
it.each([
  {},
  { todos: 'x' },
  { todos: [{}] },
  { todos: [{ id: '', content: 'a', status: 'pending' }] },
  { todos: [{ id: 'a', content: '  ', status: 'pending' }] },
  { todos: [{ id: 'a', content: 'a', status: 'done' }] },
  { todos: [{ id: 'a', content: 'a', status: 'pending', blockedBy: 'b' }] },
  { todos: [{ id: 'a', content: 'a', status: 'pending', extra: 1 }] },
  {
    todos: [{ id: 'a'.repeat(501), content: 'a', status: 'pending' }],
  },
  // The declared and enforced bounds: each trips on its own, so removing a
  // bound turns exactly one case red.
  {
    todos: [{ id: 'a', content: 'x'.repeat(1001), status: 'pending' }],
  },
  {
    todos: Array.from({ length: 65 }, (_, index) => ({
      id: `t${index}`,
      content: 'a',
      status: 'pending',
    })),
  },
  {
    todos: Array.from({ length: 40 }, (_, index) => ({
      id: `t${index}`,
      content: 'x'.repeat(500),
      status: 'pending',
    })),
  },
])(
  'persists a correctable todo_write argument error without dispatch: %j',
  async (args) => {
    turn = createV3Turn();
    const call = { ...calls[0], name: 'todo_write', args };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    const error = responses[0].functionResponse?.response?.['error'];
    expect(responses[0].functionResponse?.id).toBe(call.callId);
    expect(error).toContain('todo_write');
    expect(error).toContain('retry');
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).resolves.toBeUndefined();
  },
);

it.each(['hosted-workspace-files/3', 'hosted-workspace-shell/1'])(
  'persists Todo without a Worker and restores it after reopen on %s',
  async (profile) => {
    turn = createV3Turn(profile);
    const first = { todos: [{ id: 'a', content: 'first', status: 'pending' }] };
    const call = { ...calls[0], name: 'todo_write', args: first };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: first } }],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['todos']).toEqual(
      first.todos,
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const latest = {
      todos: [{ id: 'a', content: 'first', status: 'completed' }],
    };
    await writeHostedTodos(session, 'prompt', 'next-call', latest);
    expect(
      await writeHostedTodos(session, 'prompt', call.callId, first),
    ).toEqual(first.todos);
    await expect(
      writeHostedTodos(session, 'prompt', call.callId, latest),
    ).rejects.toThrow();
    const key = session.authority.sessionHeader.sessionKey;
    await turn.close();
    await session.close();
    session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: key.sessionId,
      sessionKey: key,
      version: 'test',
      workerId: 'reopened-worker',
      activationLeaseDurationMs: 60_000,
    });
    harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    turn = createV3Turn(profile);
    expect(await turn.todoInstructions()).toContain(
      JSON.stringify(latest.todos),
    );
  },
);

it.each(['hosted-workspace-files/1', 'hosted-workspace-shell/1'])(
  'keeps public Plan read-only on %s',
  async (profile) => {
    vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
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
      { profile, publicPlanMode: true },
    );
    expect(
      (await turn.declarations(new AbortController().signal)).map(
        (tool) => tool.name,
      ),
    ).toEqual(['read_file', 'glob', 'exit_plan_mode']);
    const call = {
      ...calls[0],
      name:
        profile === 'hosted-workspace-shell/1' ? 'todo_write' : 'write_file',
      args:
        profile === 'hosted-workspace-shell/1'
          ? { todos: [{ id: 'a', content: 'plan', status: 'pending' }] }
          : { file_path: 'plan.txt', content: 'not yet approved' },
    };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(responses)).toContain('Plan mode is read-only');
    expect(session.authority.domainRecord('todo_state')).toBeUndefined();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it.each(['default', 'auto-edit', 'yolo'] as const)(
  'pre-approves todo_write under %s',
  (mode) => {
    expect(hostedApprovalAsks({ mode, timeoutMs: 60_000 }, 'todo_write')).toBe(
      false,
    );
  },
);

it('fires the success hook for journal-only Todo writes', async () => {
  const fire = vi.fn<HostedHookSession['fire']>(async () => undefined);
  turn = createV3Turn('hosted-workspace-files/3', hookSession(fire));
  const args = { todos: [{ id: 'a', content: 'first', status: 'pending' }] };
  const call = { ...calls[0], name: 'todo_write', args };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args } }],
    'model',
    new AbortController().signal,
  );
  const events = fire.mock.calls.map(([event]) => event);
  expect(events).toContain(HookEventName.PostToolUse);
  expect(events).not.toContain(HookEventName.PostToolUseFailure);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

it('preserves omitted dependencies and replays the original committed list', async () => {
  const first = {
    todos: [
      { id: 'a', content: 'first', status: 'pending' },
      { id: 'b', content: 'second', status: 'pending', blockedBy: ['a'] },
    ],
  };
  await writeHostedTodos(session, 'prompt', 'first', first);
  const next = {
    todos: [
      { id: 'a', content: 'first', status: 'completed' },
      { id: 'b', content: 'second', status: 'in_progress' },
    ],
  };
  const stored = await writeHostedTodos(session, 'prompt', 'next', next);
  expect(stored[1].blockedBy).toEqual(['a']);
  await writeHostedTodos(session, 'prompt', 'clear', { todos: [] });
  expect(await writeHostedTodos(session, 'prompt', 'next', next)).toEqual(
    stored,
  );
  await expect(
    writeHostedTodos(session, 'prompt', 'cycle', {
      todos: [
        { id: 'a', content: 'a', status: 'pending', blockedBy: ['b'] },
        { id: 'b', content: 'b', status: 'pending', blockedBy: ['a'] },
      ],
    }),
  ).rejects.toThrow('cycle');
});

it('declares the preservation rule for omitted dependencies', async () => {
  turn = createV3Turn();
  const todo = (await turn.declarations(new AbortController().signal)).find(
    (tool) => tool.name === 'todo_write',
  );
  const schema = todo?.parametersJsonSchema as
    | {
        properties?: {
          todos?: {
            items?: { properties?: Record<string, { description?: string }> };
          };
        };
      }
    | undefined;
  const description =
    schema?.properties?.todos?.items?.properties?.['blockedBy']?.description;
  expect(description).toContain('preserved');
  expect(description).toContain('[]');
});

it.each([
  {},
  { pattern: '' },
  { pattern: '   ' },
  { pattern: 7 },
  { pattern: '/**/*.ts' },
  { pattern: '../**/*' },
  { pattern: '\\.\\./**/*' },
  { pattern: 'src/{x,\\.\\.}/**/*' },
  // The guard must judge the value it dispatches, which is the trimmed one:
  // leading whitespace otherwise masks both shapes past this pre-acquisition
  // refusal and into a durable Runtime round trip.
  { pattern: ' ../**/*' },
  { pattern: '\t/etc/host*' },
  // Brace expansion composes what the literal segment check cannot see,
  // and its cost is bounded before any expansion runs.
  { pattern: '{/etc,/zz-nonexistent}/host*' },
  { pattern: '{.,..}/**/*' },
  { pattern: 'src/{..,x}/**' },
  // Bounded before anything expands it: nesting deep enough to overflow
  // brace-expansion's recursion, a range glob would search 100000 times,
  // and an alternative product that exhausts memory.
  { pattern: '{a,'.repeat(3400) + 'x' + '}'.repeat(3400) },
  { pattern: '{1..100000}/passwd' },
  { pattern: '{9007199254740992..9007199254740992}/*' },
  { pattern: '{a,b}'.repeat(30) },
  { pattern: 'x'.repeat(1025) },
  { pattern: '**/*.ts', path: '/private/secret-host-path' },
  { pattern: '**/*.ts', path: '../escape' },
  { pattern: '**/*.ts', path: 'a\\b' },
  { pattern: '**/*.ts', path: 5 },
])(
  'persists correctable glob argument errors without dispatch: %j',
  async (args) => {
    turn = createSearchTurn();
    const call = { ...calls[0], name: 'glob', args };
    const original = [
      { functionCall: { id: call.callId, name: call.name, args: call.args } },
    ];
    const responses = await turn.execute(
      [call],
      original,
      'model',
      new AbortController().signal,
    );
    const error = responses[0].functionResponse?.response?.['error'];
    expect(responses[0].functionResponse?.id).toBe(call.callId);
    expect(error).toContain('glob');
    expect(error).toContain('retry');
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
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await expect(turn.finish()).resolves.toBeUndefined();
  },
);

it('normalizes a glob pattern and path before dispatch', async () => {
  turn = createSearchTurn();
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: ' **/*.ts ', path: ' ./src//nested ' },
  };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  expect(payload).toEqual({
    toolName: 'glob',
    input: { pattern: '**/*.ts', path: 'src/nested' },
  });
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});
