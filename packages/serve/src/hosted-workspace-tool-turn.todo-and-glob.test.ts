/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  HostedToolRecoveryRequiredError,
} from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { hostedApprovalAsks } from './hosted-tool-approval.js';
import * as stdio from './support/utils/stdioHelpers.js';
import { writeHostedTodos } from './hosted-todo-session.js';
import * as hostedPlan from './hosted-plan-mode.js';
import {
  calls,
  parts,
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
const { createTurn, createSearchTurn, createV3Turn, hookSession } =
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

it('dispatches an ordinary brace pattern unchanged', async () => {
  // `*.{ts,tsx}` is ordinary input: expansion must not refuse it.
  turn = createSearchTurn();
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: 'src/*.{ts,tsx}' },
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
    input: { pattern: 'src/*.{ts,tsx}' },
  });
  await turn.consumeResults();
  await turn.finish();
});

it('treats a blank glob path as omitted and still dispatches', async () => {
  // The declaration marks `path` optional; an explicit blank must not read
  // as a traversal refusal (which would also poison every valid sibling
  // call in the batch).
  turn = createSearchTurn();
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts', path: '' },
  };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBeUndefined();
  expect(broker.execute).toHaveBeenCalledOnce();
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  expect(payload.input).toEqual({ pattern: '**/*.ts' });
  await turn.consumeResults();
  await turn.finish();
});

it('treats a null glob path as omitted and still dispatches the whole batch', async () => {
  // `null` is one more provider encoding of an unset optional. Argument
  // validation is batch-wide, so refusing it as traversal would also cancel
  // the valid sibling call in the same turn.
  turn = createSearchTurn();
  const nullPath = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts', path: null },
  };
  const sibling = { ...calls[1], name: 'glob', args: { pattern: '*.md' } };
  const responses = await turn.execute(
    [nullPath, sibling],
    [nullPath, sibling].map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  for (const response of responses)
    expect(response.functionResponse?.response?.['error']).toBeUndefined();
  expect(broker.execute).toHaveBeenCalledTimes(2);
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual({
    pattern: '**/*.ts',
  });
  await turn.consumeResults();
  await turn.finish();
});

it('truncates an oversized glob result to a fitting prefix with a narrowing hint', async () => {
  turn = createSearchTurn();
  messageFitsInline.mockImplementation(
    (type, messageParts) =>
      Buffer.byteLength(
        JSON.stringify({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId: session.authority.sessionHeader.sessionKey.sessionId,
          timestamp: new Date().toISOString(),
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: 'prompt',
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        }),
      ) <=
      64 * 1024,
  );
  const lines = Array.from(
    { length: 400 },
    (_, index) =>
      `src/file-${String(index).padStart(3, '0')}-${'x'.repeat(150)}.ts`,
  );
  broker.execute.mockResolvedValue({
    executionStatus: 'success',
    responseParts: [
      {
        text: `Found ${lines.length} file(s) matching "**/*.ts" in the workspace directory, sorted by modification time (newest first):\n---\n${lines.join('\n')}`,
      },
    ],
  });
  const publish = vi.spyOn(session.resources, 'publish');
  const call = {
    ...calls[0],
    name: 'glob',
    args: { pattern: '**/*.ts' },
  };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  const response = responses[0].functionResponse?.response;
  expect(response?.['executionStatus']).toBe('success');
  expect(response?.['outputTruncated']).toBe(true);
  const output = response?.['output'];
  expect(typeof output).toBe('string');
  expect(output).toContain('file-000');
  expect(output).not.toContain('file-399');
  expect(output).toContain('Narrow the pattern or path.');
  expect(response).not.toHaveProperty('outputOmitted');
  const outcome = publish.mock.calls.find(
    ([kind]) => kind === 'managed-tool-outcome',
  )?.[1];
  expect(outcome?.byteLength).toBeLessThanOrEqual(64 * 1024);
  const receipt = (await session.sink.project()).at(-1);
  expect(receipt?.message?.parts).toEqual(
    JSON.parse(JSON.stringify(responses)),
  );
  expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThanOrEqual(
    64 * 1024,
  );
  await turn.consumeResults();
  await turn.finish();
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(broker.release).toHaveBeenCalledOnce();
});

it.each([
  ['file-first', false],
  ['file-last-with-shell', true],
] as const)(
  'refuses a mixed %s batch, then executes only the corrected call',
  async (_scenario, shell) => {
    turn = createTurn(shell);
    const invalid = {
      ...calls[0],
      callId: 'invalid-path',
      args: { file_path: '/private/secret-host-path' },
    };
    const sibling = shell
      ? {
          ...calls[0],
          callId: 'valid-shell',
          name: 'run_shell_command',
          args: { command: 'touch should-not-run' },
        }
      : {
          ...calls[0],
          callId: 'valid-write',
          name: 'write_file',
          args: { file_path: 'valid.txt', content: 'one effect' },
        };
    const batch = shell ? [sibling, invalid] : [invalid, sibling];
    const original = batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));
    const responses = await turn.execute(
      batch,
      original,
      'model',
      new AbortController().signal,
    );
    expect(responses.map((part) => part.functionResponse?.id)).toEqual(
      batch.map((call) => call.callId),
    );
    expect(
      responses.find((part) => part.functionResponse?.id === invalid.callId)
        ?.functionResponse?.response?.['error'],
    ).toContain('file_path');
    expect(
      responses.find((part) => part.functionResponse?.id === sibling.callId)
        ?.functionResponse?.response?.['error'],
    ).toContain('not executed');
    expect(JSON.stringify(responses)).not.toContain('invalid Shell arguments');
    expect((await session.sink.project()).map((record) => record.type)).toEqual(
      ['assistant', 'tool_result'],
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(broker.registerPublisher).not.toHaveBeenCalled();
    await turn.consumeResults();

    const corrected = {
      ...sibling,
      callId: 'corrected-write',
      name: 'write_file',
      args: { file_path: 'valid.txt', content: 'one effect' },
    };
    await turn.execute(
      [corrected],
      [
        {
          functionCall: {
            id: corrected.callId,
            name: corrected.name,
            args: corrected.args,
          },
        },
      ],
      'model',
      new AbortController().signal,
    );
    await turn.consumeResults();
    await turn.finish();
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(broker.release).toHaveBeenCalledOnce();
  },
);

it('keeps release failures recovery blocked', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.release.mockRejectedValue(new Error('lost release'));
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
});

it('hands back only the Workspace mount on the recovery-block path', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  expect(broker.acquire).toHaveBeenCalledOnce();
  await turn.releaseForRecoveryBlock();
  // #13800: the mount lease goes back so later Sessions on the same
  // storage are never wedged by this turn's block; the Runtime Session
  // itself never sees the RELEASED-forever full release, and the handback
  // names the claim of the acquire that owes it.
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  expect(broker.releaseMount).toHaveBeenCalledWith('claim-1');
  expect(broker.release).not.toHaveBeenCalled();
  // A repeated block-side handback is a no-op.
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
});

it('keeps the block verdict deliverable when the mount handback fails, and keeps the handback owed until it lands', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  );
  const log = vi
    .spyOn(stdio, 'writeStderrLineSafe')
    .mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    // The failure is logged, never thrown: the recovery-block verdict must
    // still reach the Session.
    await expect(turn.releaseForRecoveryBlock()).resolves.toBeUndefined();
    expect(broker.releaseMount).toHaveBeenCalledOnce();
    // Owed until it lands: the cadence keeps asking on a widening backoff
    // and then a steady one-minute tail instead of dropping the debt after
    // two gaps — the freeze stays honest while the turn's work is unproven.
    for (const [gap, calls] of [
      [1000, 2],
      [3000, 3],
      [5000, 4],
      [10000, 5],
      [30000, 6],
      [60000, 7],
      [60000, 8],
    ] as const) {
      await vi.advanceTimersByTimeAsync(gap);
      expect(broker.releaseMount).toHaveBeenCalledTimes(calls);
    }
    // One line for the repeated refusal, not one per minute.
    expect(log).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('hands the mount back once a busy refusal settles', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount
    .mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
    )
    .mockResolvedValue(undefined);
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  await turn.blockMountRetry;
  expect(broker.releaseMount).toHaveBeenCalledTimes(2);
});

it.each([
  [503, 'runtime_reconciliation_required'],
  [409, 'runtime_session_conflict'],
  [409, 'runtime_admission_closed'],
  [409, 'workspace_writer_unproven'],
])(
  'makes one attempt for a final %s %s refusal without retrying',
  async (status, code) => {
    await turn.execute(calls, parts, 'model', new AbortController().signal);
    // A Session the Broker no longer holds, a claim a re-drive superseded,
    // a lifecycle drain that frees the mount itself, or a writer that never
    // proved it stopped: waiting settles none of them.
    broker.releaseMount.mockRejectedValue(
      new HostedWorkspaceBrokerRejection(status, code),
    );
    await turn.releaseForRecoveryBlock();
    expect(broker.releaseMount).toHaveBeenCalledOnce();
    await turn.blockMountRetry;
    expect(broker.releaseMount).toHaveBeenCalledOnce();
  },
);

it.each([
  ['a lost reply', () => new TypeError('fetch failed')],
  [
    "the Broker's internal error",
    () =>
      new HostedWorkspaceBrokerRejection(500, 'runtime_broker_internal_error'),
  ],
])('re-sends the handback after %s', async (_label, failure) => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount
    .mockRejectedValueOnce(failure())
    .mockResolvedValue(undefined);
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  // Neither decided anything, and the holder-conditioned clear is
  // idempotent, so the chain re-sends on the cadence until it lands.
  await turn.blockMountRetry;
  expect(broker.releaseMount).toHaveBeenCalledTimes(2);
});

it('delivers the block verdict without waiting out a hung handback', async () => {
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  let rejectFirst!: (cause: unknown) => void;
  broker.releaseMount
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectFirst = reject;
        }),
    )
    .mockResolvedValue(undefined);
  vi.useFakeTimers();
  try {
    const verdict = turn.releaseForRecoveryBlock();
    await vi.advanceTimersByTimeAsync(2000);
    // The verdict proceeded on its own short bound, not on the Broker's
    // 30s fetch timeout; the attempt itself is still alive in the chain.
    await expect(verdict).resolves.toBeUndefined();
    expect(broker.releaseMount).toHaveBeenCalledOnce();
    rejectFirst(new TypeError('fetch failed'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(broker.releaseMount).toHaveBeenCalledTimes(2);
    await turn.blockMountRetry;
  } finally {
    vi.useRealTimers();
  }
});

it('hands nothing back when the turn never sent an acquire', async () => {
  // Only an acquire's claim can name a mount: a turn blocked before its
  // first acquire holds nothing.
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).not.toHaveBeenCalled();
  expect(turn.blockMountRetry).toBeUndefined();
});

it('stops the owed handback when the daemon shuts down', async () => {
  const mountHandbacks = new Set<() => void>();
  const owned = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test', mountHandbacks },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
  );
  await owned.execute(calls, parts, 'model', new AbortController().signal);
  broker.releaseMount.mockRejectedValue(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  );
  vi.spyOn(stdio, 'writeStderrLineSafe').mockImplementation(() => {});
  await owned.releaseForRecoveryBlock();
  expect(mountHandbacks.size).toBe(1);
  for (const stop of mountHandbacks) stop();
  await owned.blockMountRetry;
  expect(mountHandbacks.size).toBe(0);
  expect(broker.releaseMount).toHaveBeenCalledOnce();
});

it('hands the mount back even when the acquire answer was lost after the grant', async () => {
  broker.acquire.mockRejectedValue(new TypeError('fetch failed'));
  await expect(
    turn.execute(calls, parts, 'model', new AbortController().signal),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  // The reply loss means no acquired flag — but the Broker may have
  // committed the claim, so the handback still runs under the claim the
  // request carried; the holder-conditioned clear is a no-op when nothing
  // was granted.
  await turn.releaseForRecoveryBlock();
  expect(broker.releaseMount).toHaveBeenCalledOnce();
  expect(broker.releaseMount).toHaveBeenCalledWith('claim-1');
});

it("hands the Hook and MCP lanes' Session-scoped mounts back through their own discipline", async () => {
  const mcpAttempt = vi.fn(async () => undefined);
  const mcpHandback = vi.fn(() => mcpAttempt);
  const mcpTurn = new HostedWorkspaceToolTurn(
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
      mcp: {
        broker: { ...broker, runtimeSessionId: 'mcp:session' },
        ensureReady: async () => undefined,
        refresh: async () => undefined,
        tools: () => [],
        toolInput: () => undefined,
        mountHandback: mcpHandback,
      } as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
    },
  );
  await mcpTurn.releaseForRecoveryBlock();
  expect(mcpHandback).toHaveBeenCalledOnce();
  expect(mcpAttempt).toHaveBeenCalledOnce();
  const hookAttempt = vi.fn(async () => undefined);
  const hooksTurn = createTurn(false, undefined, {
    acquire: vi.fn(async () => undefined),
    mountHandback: () => hookAttempt,
  } as unknown as HostedHookSession);
  await hooksTurn.releaseForRecoveryBlock();
  expect(hookAttempt).toHaveBeenCalledOnce();
  // The lanes' Session-scoped mounts never go back through the turn's
  // own per-turn broker.
  expect(broker.releaseMount).not.toHaveBeenCalled();
});
