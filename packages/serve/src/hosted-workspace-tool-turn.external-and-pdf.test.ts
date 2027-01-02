/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { PDF_MAX_PAGES_PER_READ } from '@qwen-code/qwen-code-core/utils/pdf.js';
import { type HttpToolPublicationOwner } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
  HOSTED_WORKSPACE_FILE_TOOLS,
} from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { resolveHostedAction } from './hosted-tool-approval.js';
import { RESIDENT_WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import {
  calls,
  publishedSkills,
  answer,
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
const { createTurn, actionIds, requested, toolInputOf } =
  setupHostedWorkspaceToolTurnFixture(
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
  await expect(advertised()).resolves.toEqual([...file, 'get_worker_info']);
  await expect(advertised('hosted-workspace-files/1')).resolves.toEqual([
    ...file,
    'glob',
    'get_worker_info',
  ]);
  await expect(
    advertised('hosted-workspace-external-files/1'),
  ).resolves.toEqual(['read_file', 'write_file', 'edit', 'glob']);
  await expect(advertised('hosted-workspace-shell/1', true)).resolves.toEqual([
    ...shellTools,
    'glob',
    'todo_write',
    'get_worker_info',
  ]);
  await expect(advertised('hosted-workspace-files/2')).resolves.toEqual([
    ...file,
    'glob',
    'get_worker_info',
  ]);
  await expect(
    advertised('hosted-workspace-team-lead/1', true),
  ).resolves.toEqual([...shellTools, 'get_worker_info']);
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

it.each([
  'hosted-workspace-external-files/1',
  'hosted-workspace-external-shell/1',
  'hosted-workspace-files/4',
  'hosted-workspace-shell/4',
])('keeps grep_search closed despite glob on %s', async (profile) => {
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    profile === 'hosted-workspace-external-shell/1'
      ? { owner: {} as HttpToolPublicationOwner, captureBytes: 4096 }
      : profile === 'hosted-workspace-shell/4'
        ? { resources: session.resources, assertWritable: async () => {} }
        : undefined,
    undefined,
    undefined,
    { profile },
  );
  const signal = new AbortController().signal;
  const names = (await turn.declarations(signal)).map((tool) => tool.name);
  expect(names).toContain('glob');
  expect(names).not.toContain('grep_search');
  const name = 'grep_search';
  const args = { pattern: 'needle' };
  const call = { ...calls[0], name, args };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name, args } }],
      'model',
      signal,
    ),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(broker.prepareV3).not.toHaveBeenCalled();
  expect(broker.executeV3).not.toHaveBeenCalled();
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
