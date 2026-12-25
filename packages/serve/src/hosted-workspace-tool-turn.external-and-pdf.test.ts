/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { PDF_MAX_PAGES_PER_READ } from '@qwen-code/qwen-code-core/utils/pdf.js';
import { type HttpToolPublicationOwner } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HOSTED_WORKSPACE_FILE_TOOLS,
  cronExecutionId,
} from './hosted-workspace-tool-turn.js';
import {
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import { HostedLoopSession } from './hosted-loop-session.js';
import * as hostedPlan from './hosted-plan-mode.js';
import {
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';
import {
  calls,
  parts,
  publishedSkills,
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
const { createTurn, requested, toolInputOf } =
  useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

it('scopes the cron idempotency identity to Session, turn and call', () => {
  // A re-drive of the same call reuses the identity.
  expect(cronExecutionId('session-a', 'turn-1', 'call_qwen_1')).toBe(
    cronExecutionId('session-a', 'turn-1', 'call_qwen_1'),
  );
  // Two Sessions in a tenant sharing a model call id must not collide: the
  // control plane's idempotency scope is tenant + key, not Session + key.
  expect(cronExecutionId('session-a', 'turn-1', 'call_qwen_1')).not.toBe(
    cronExecutionId('session-b', 'turn-1', 'call_qwen_1'),
  );
  // A different turn with the same call id is a different execution.
  expect(cronExecutionId('session-a', 'turn-1', 'call_qwen_1')).not.toBe(
    cronExecutionId('session-a', 'turn-2', 'call_qwen_1'),
  );
  // The derived key stays within the 1-128 printable-ASCII idempotency bound.
  const key = `loop:${cronExecutionId('session-a', 'turn-1', 'call_qwen_1')}:create`;
  expect(key.length).toBeLessThanOrEqual(128);
  expect(key).toMatch(/^loop:[0-9a-f]{64}:create$/u);
});

it('a lone loop_wakeup batch acquires no Runtime mount', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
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
      { profile: 'hosted-workspace-shell/3', loops, wakeKick: () => {} },
    );
    await turn.declarations(new AbortController().signal);
    const call = {
      ...calls[0],
      callId: 'call-lone-loop',
      name: 'loop_wakeup',
      args: { delaySeconds: 60, prompt: '/loop tick' },
    };
    await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    // The arm only appends to the journal; it must not reserve a Runtime or
    // take a mount a child could need.
    expect(broker.acquire).not.toHaveBeenCalled();
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

it('an auto-mode arm is classified once by the funnel, not the approval path', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
    const approvalClassifier = vi.fn(
      async (): Promise<
        import('@qwen-code/qwen-code-core/permissions/classifier.js').ClassifierResult
      > => ({
        shouldBlock: false,
        unavailable: false,
        reason: '',
        model: 'classifier',
        stage: 'fast',
        durationMs: 0,
      }),
    );
    const funnelClassify = vi.fn(async () => ({ allowed: true, reason: null }));
    const loops = new HostedLoopSession(
      {
        authority: session.authority,
        resources: session.resources,
        sink: session.sink,
      },
      session.authority.sessionHeader.sessionKey,
      { cwd: root, classify: funnelClassify },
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
      { settings: { mode: 'auto', timeoutMs: 60_000 }, waiters },
      { profile: 'hosted-workspace-shell/3', loops, wakeKick: () => {} },
    );
    turn.setPermissionClassifier(approvalClassifier);
    await turn.declarations(new AbortController().signal);
    const call = {
      ...calls[0],
      callId: 'call-auto-arm',
      name: 'loop_wakeup',
      args: { delaySeconds: 60, prompt: '/loop tick' },
    };
    await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    // The funnel admission review is the single classification; the approval
    // path must not run the generic classifier on the same arm.
    expect(approvalClassifier).not.toHaveBeenCalled();
    expect(funnelClassify).toHaveBeenCalledTimes(1);
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

it.each([WORKSPACE_CAPABILITY_DIGEST, RESIDENT_WORKSPACE_CAPABILITY_DIGEST])(
  'uses the existing warm capability after a legacy route 404 (%s)',
  async (digest) => {
    broker.capabilityDigest = digest;
    broker.warm.mockClear();
    turn = createTurn();
    broker.resolveCapabilities.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(404, 'not_found'),
    );
    const names = (await turn.declarations(new AbortController().signal)).map(
      (tool) => tool.name,
    );
    expect(names).toEqual([
      'read_file',
      'write_file',
      'edit',
      ...(digest === WORKSPACE_CAPABILITY_DIGEST ? ['web_fetch'] : []),
    ]);
    expect(broker.warm).toHaveBeenCalledOnce();
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

it.each([403, 503])(
  'does not downgrade a capability HTTP %s to completed warm metadata',
  async (status) => {
    const refusal = new HostedWorkspaceBrokerRejection(status, 'unavailable');
    broker.resolveCapabilities.mockRejectedValueOnce(refusal);
    await expect(turn.declarations(new AbortController().signal)).rejects.toBe(
      refusal,
    );
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

it('preserves resident public Plan approval before restoring file mutations', async () => {
  broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
  const active = vi
    .spyOn(hostedPlan, 'hostedPublicPlanActive')
    .mockResolvedValue(true);
  turn = createTurn(
    false,
    { mode: 'auto-edit' },
    undefined,
    undefined,
    'public',
  );
  const signal = new AbortController().signal;
  expect((await turn.declarations(signal)).map((tool) => tool.name)).toEqual([
    'read_file',
    'exit_plan_mode',
  ]);
  expect(
    JSON.stringify(await turn.execute([calls[1]], [parts[1]], 'model', signal)),
  ).toContain('Plan mode is read-only');
  const plan = {
    ...calls[0],
    name: 'exit_plan_mode',
    callId: 'plan',
    args: { plan: 'Read the file, then edit it after approval.' },
  };
  const running = turn.execute(
    [plan],
    [{ functionCall: { id: plan.callId, name: plan.name, args: plan.args } }],
    'model',
    signal,
  );
  const requestId = await requested();
  active.mockResolvedValue(false);
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  expect(JSON.stringify(await running)).toContain('The user approved the plan');
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect((await turn.declarations(signal)).map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
    'exit_plan_mode',
  ]);
  const edit = { ...calls[1], callId: 'approved-edit' };
  await turn.execute(
    [edit],
    [{ functionCall: { id: edit.callId, name: edit.name, args: edit.args } }],
    'model',
    signal,
  );
  expect(broker.execute).toHaveBeenCalledOnce();
});

it.each(['web_fetch', 'run_shell_command', 'glob', 'todo_write', 'skill'])(
  'records a resident %s refusal before acquiring or preparing any work',
  async (name) => {
    broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
    const resident = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
    );
    const call = { ...calls[0], name, args: {}, isClientInitiated: true };
    const response = await resident.execute(
      [call],
      [{ functionCall: { id: call.callId, name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    expect(JSON.stringify(response)).toContain(
      'Resident Workspace supports only',
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    await resident.consumeResults();
    await resident.finish();
  },
);

it('offers glob under the unified Shell, file-search and read profiles', async () => {
  const signal = new AbortController().signal;
  const advertised = async (profile?: string, shell = false) =>
    (
      await new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        shell
          ? { resources: session.resources, assertWritable: async () => {} }
          : undefined,
        undefined,
        undefined,
        { profile },
      ).declarations(signal)
    ).map((tool) => tool.name);
  const file = ['read_file', 'write_file', 'edit', 'web_fetch'];
  const shellTools = [...file, 'run_shell_command'];
  await expect(advertised()).resolves.toEqual(file);
  await expect(advertised('hosted-workspace-files/1')).resolves.toEqual([
    ...file,
    'glob',
  ]);
  await expect(
    advertised('hosted-workspace-external-files/1'),
  ).resolves.toEqual(['read_file', 'write_file', 'edit', 'glob']);
  await expect(advertised('hosted-workspace-shell/1', true)).resolves.toEqual([
    ...shellTools,
    'glob',
    'todo_write',
  ]);
  await expect(advertised('hosted-workspace-files/2')).resolves.toEqual([
    ...file,
    'glob',
  ]);
  await expect(
    advertised('hosted-workspace-team-lead/1', true),
  ).resolves.toEqual(shellTools);
  // #13753 I3: the read profile declares its two read tools, whatever
  // lane the Session has.
  await expect(advertised('hosted-workspace-read/1')).resolves.toEqual([
    'read_file',
    'glob',
  ]);
  await expect(advertised('hosted-workspace-read/1', true)).resolves.toEqual([
    'read_file',
    'glob',
  ]);
});

it('admits the skill catalog on the external files lane as turn content', async () => {
  broker.warm.mockClear();
  const skills = publishedSkills();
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
    {
      profile: 'hosted-workspace-external-files/1',
      skills,
    },
  );
  const declared = await turn.declarations(new AbortController().signal);
  expect(declared.map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
    'glob',
    'skill',
  ]);
  expect(declared).toContainEqual(skills.declaration());
  // The catalog is served from the pinned definition, so a Skill call resolves
  // without touching the Broker; only the declaration makes it reachable.
  const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: 'skill', args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['output']).toBe(
    skills.response(call.args),
  );
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

it('declares the external Shell tool set: file tools, foreground Shell and glob', async () => {
  const publication = {
    owner: {} as HttpToolPublicationOwner,
    captureBytes: 4096,
  };
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    publication,
    undefined,
    undefined,
    { profile: 'hosted-workspace-external-shell/1' },
  );
  const declared = await turn.declarations(new AbortController().signal);
  expect(declared.map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
    'run_shell_command',
    'glob',
  ]);
  const shell = declared.find((tool) => tool.name === 'run_shell_command')!;
  const schema = shell.parametersJsonSchema as {
    properties?: Record<string, unknown>;
  };
  // The lane's drain proves foreground captures only: no background switch.
  expect(schema.properties?.['is_background']).toBeUndefined();
});

it('refuses a still-closed lane on an external files Turn before warming the Broker', () => {
  // Skills became turn content on this lane; the other optional lanes stay
  // closed, so the refusal arm must still fire for them.
  broker.warm.mockClear();
  expect(
    () =>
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
        {
          profile: 'hosted-workspace-external-files/1',
          mcp: {} as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
        },
      ),
  ).toThrow('External files profile does not support optional lanes.');
  expect(broker.warm).not.toHaveBeenCalled();
});

it('refuses an external Shell Turn without its publication', async () => {
  const build = (
    publication?: { owner: HttpToolPublicationOwner; captureBytes: number },
    extras?: {
      skills?: ReturnType<typeof publishedSkills>;
      mcp?: import('./hosted-mcp-session.js').HostedMcpSession;
    },
  ) =>
    new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      publication,
      undefined,
      undefined,
      { profile: 'hosted-workspace-external-shell/1', ...extras },
    );
  // Deleting the Shell arm of the closedLane ternary (testing presence, not
  // which member) lets the no-publication construction through: red here.
  expect(() => build()).toThrow(
    'External Shell profile requires a publication and no other lanes.',
  );
  // Skills are turn content on this lane; every other optional lane stays
  // closed, so the shared lane list must still refuse them.
  expect(() =>
    build(
      { owner: {} as HttpToolPublicationOwner, captureBytes: 4096 },
      {
        mcp: {} as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      },
    ),
  ).toThrow(
    'External Shell profile requires a publication and no other lanes.',
  );
  const withSkills = build(
    { owner: {} as HttpToolPublicationOwner, captureBytes: 4096 },
    { skills: publishedSkills() },
  );
  const declared = await withSkills.declarations(new AbortController().signal);
  expect(declared.map((tool) => tool.name)).toContain('skill');
});

it('dispatches exactly the external file tools with ordinary capture controls', async () => {
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'yolo', timeoutMs: 60_000 }, waiters },
    { profile: 'hosted-workspace-external-files/1' },
  );
  const batch = [
    { name: 'read_file', args: { file_path: 'a.txt' } },
    { name: 'write_file', args: { file_path: 'b.txt', content: 'new' } },
    {
      name: 'edit',
      args: { file_path: 'a.txt', old_string: 'a', new_string: 'b' },
    },
    { name: 'glob', args: { pattern: '**/*.txt' } },
  ].map((call, index) => ({
    ...calls[0],
    ...call,
    callId: `external-${index}`,
  }));
  await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(
    broker.execute.mock.calls.map(
      (args: unknown[]) => JSON.parse(args[1] as string).toolName,
    ),
  ).toEqual(['read_file', 'write_file', 'edit', 'glob']);
  expect(broker.fileHistory).toHaveBeenCalledWith({
    kind: 'raw-file-history',
    action: 'bind',
    state: null,
  });
  expect(broker.fileHistory).toHaveBeenCalledWith({
    kind: 'raw-file-history',
    action: 'prepare',
    promptId: 'prompt',
    paths: ['b.txt', 'a.txt'],
  });
  await turn.consumeResults();
  await turn.finish();
  expect(broker.fileHistory).toHaveBeenCalledWith({
    kind: 'raw-file-history',
    action: 'snapshot',
  });
});

it.each([
  'web_fetch',
  'run_shell_command',
  'monitor',
  'agent',
  'workflow',
  'skill',
  'send_message',
  'todo_write',
  'exit_plan_mode',
  'mcp_tool',
])('refuses %s on external files before dispatch', async (name) => {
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
    { profile: 'hosted-workspace-external-files/1' },
  );
  const call = { ...calls[0], name, args: {} };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name, args: {} } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

it.each([
  undefined,
  'hosted-workspace-files/1',
  'hosted-workspace-files/2',
  'hosted-workspace-files/3',
  'hosted-workspace-shell/1',
  'hosted-workspace-team-lead/1',
  'hosted-workspace-read/1',
])('advertises PDF pages on the normal Hosted profile %s', async (profile) => {
  const shell =
    profile?.startsWith('hosted-workspace-shell/') ||
    profile === 'hosted-workspace-team-lead/1';
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    shell
      ? { resources: session.resources, assertWritable: async () => {} }
      : undefined,
    undefined,
    undefined,
    { profile },
  );
  const declarations = await turn.declarations(new AbortController().signal);
  expect(
    declarations.find((tool) => tool.name === 'read_file')
      ?.parametersJsonSchema,
  ).toMatchObject({
    properties: {
      pages: {
        type: ['string', 'null'],
        description: expect.stringContaining(
          `at most ${PDF_MAX_PAGES_PER_READ} pages`,
        ),
      },
    },
    required: ['file_path'],
    additionalProperties: false,
  });
  expect(HOSTED_WORKSPACE_FILE_TOOLS[0]).not.toHaveProperty(
    'parametersJsonSchema.properties.pages',
  );
});

it('keeps PDF pages out of resident declarations', async () => {
  broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
  turn = createTurn();
  const declarations = await turn.declarations(new AbortController().signal);
  expect(declarations.map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
  ]);
  expect(declarations[0]).toEqual(HOSTED_WORKSPACE_FILE_TOOLS[0]);
  expect(declarations[0]).not.toHaveProperty(
    'parametersJsonSchema.properties.pages',
  );
});

it('dispatches PDF pages with the original input and declaration persisted', async () => {
  const call = {
    ...calls[0],
    args: { file_path: 'document.pdf', pages: '2' },
  };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(JSON.parse(broker.execute.mock.calls[0][1])).toEqual({
    toolName: 'read_file',
    input: call.args,
  });
  const intent = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find((event) => event.kind === 'tool.intent');
  const inputRef = assertManagedSessionDurableRef(
    intent!.payload['argsRef'],
    'PDF input',
  );
  expect(await toolInputOf(inputRef)).toEqual(call.args);
  const definitionRef = assertManagedSessionDurableRef(
    intent!.payload['toolDefinitionRef'],
    'PDF declaration',
  );
  expect(
    JSON.parse((await session.resources.read(definitionRef)).toString()),
  ).toHaveProperty('parametersJsonSchema.properties.pages');
  await turn.consumeResults();
  await turn.finish();
});

it.each([false, true])(
  'requires the current read_file declaration for pending reads (legacy: %s)',
  async (legacy) => {
    const signal = new AbortController().signal;
    const declarations = await turn.declarations(signal);
    const definition = structuredClone(
      legacy
        ? HOSTED_WORKSPACE_FILE_TOOLS[0]
        : declarations.find((tool) => tool.name === 'read_file')!,
    );
    const definitionRef = await session.resources.publish(
      'managed-tool-definition',
      Buffer.from(JSON.stringify(definition)),
    );
    const input = { file_path: 'document.pdf' };
    const call = { ...calls[0], args: input };
    const payloadJson = JSON.stringify({ toolName: call.name, input });
    const bytes = Buffer.from(
      JSON.stringify({
        harnessSessionId: session.authority.sessionHeader.sessionKey.sessionId,
        runtimeSessionId: 'prompt',
        payloadJson,
      }),
    );
    const argsDigest = `sha256:${managedToolDigest(input)}`;
    const requestDigest = `sha256:${createHash('sha256').update(payloadJson).digest('hex')}`;
    const inputRef = await session.resources.publish(
      'managed-tool-input',
      bytes,
    );
    const saved = {
      plan: {
        promptId: 'prompt',
        calls: [
          {
            call,
            definitionRef,
            inputRef,
            argsDigest,
            runtimeCallId: call.callId,
            requestDigest,
          },
        ],
        runtime: {
          runtimeSessionId: 'prompt',
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        },
        round: 1,
        model: 'model',
      },
      inputs: [{ input, bytes, payloadJson }],
      parts: [
        { functionCall: { id: call.callId, name: call.name, args: input } },
      ],
    };
    const receiver = {
      session,
      broker: { ...broker, runtimeSessionId: 'prompt' },
      workerRestart: { loadPackages: vi.fn() },
      warmed: Promise.resolve(),
      promptId: 'prompt',
      declarations: vi.fn().mockResolvedValue(declarations),
      executeNative: vi.fn().mockResolvedValue([]),
      residentWorkspace: false,
    };
    const resumed = Reflect.apply(
      HostedWorkspaceToolTurn.prototype.resumeSavedNativeBatch,
      receiver,
      [saved, 0, signal],
    );
    if (legacy) {
      await expect(resumed).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: 'Original native tool definition changed.',
        }),
      });
      expect(receiver.executeNative).not.toHaveBeenCalled();
    } else {
      await expect(resumed).resolves.toEqual([]);
      expect(receiver.executeNative).toHaveBeenCalledWith(
        [call],
        saved.parts,
        'model',
        signal,
        {
          saved,
          requests: [
            expect.objectContaining({
              input,
              inputBytes: bytes,
              payloadJson,
              argsDigest,
              digest: requestDigest,
            }),
          ],
          nextApprovalOrdinal: 0,
        },
      );
    }
    expect(
      JSON.parse((await session.resources.read(definitionRef)).toString()),
    ).toEqual(definition);
    expect(await session.resources.read(inputRef)).toEqual(bytes);
  },
);
