/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalJsonlManagedSessionJournalHandle } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import {
  HOSTED_TEAM_TOOLS,
  HOSTED_TEAM_PLAN_TOOL,
} from './hosted-team-session.js';
import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import {
  HostedToolRecoveryRequiredError,
  HOSTED_WORKSPACE_SHELL_TOOLS,
  HOSTED_INPUT_PREVIEW_TOOLS,
  HOSTED_TODO_WRITE_TOOL,
  HOSTED_LOOP_WAKEUP_TOOL,
  HOSTED_CRON_CREATE_TOOL,
  HOSTED_CRON_LIST_TOOL,
  HOSTED_CRON_DELETE_TOOL,
  HOSTED_MEMBER_PLAN_TOOL,
  HOSTED_SEND_MESSAGE_TO_CHILD_TOOL,
  HOSTED_SEND_MESSAGE_TO_PARENT_TOOL,
  HOSTED_AGENT_TOOL,
} from './hosted-workspace-tool-turn.js';
import { HOSTED_WORKFLOW_TOOL } from './hosted-workflow-launch.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  hostedActionAllowed,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import { HOSTED_MEMORY_TOOLS } from './hosted-memory-session.js';
import {
  HOSTED_DELEGATION_TOOL,
  HOSTED_DELEGATION_WAIT_TOOL,
} from './hosted-session-delegation.js';
import {
  calls,
  parts,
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
const {
  createTurn,
  actionIds,
  requested,
  checkpoint,
  toolResults,
  toolResultErrors,
} = setupHostedWorkspaceToolTurnFixture(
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

it('refuses a call whose approval expires unanswered', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 1_000 });
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const [requestId] = actionIds();
  expect(session.authority.action(requestId)?.state).toBe('expired');
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'expired',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
  const publish = vi.spyOn(session.resources, 'publish');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({ status: 409, code: 'action_expired' });
  expect(publish).not.toHaveBeenCalled();
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => true,
    ),
  ).resolves.toEqual({ status: 409, code: 'action_expired' });
});

it('expires an approval that is answered after its expiry', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const late = Date.now() + 60_000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(late);
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({ status: 409, code: 'action_expired' });
  now.mockRestore();
  const responses = await running;
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'expired',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
});

it('cancels a waiting approval and refuses every call when the turn aborts', async () => {
  turn = createTurn(false, { mode: 'default' });
  const controller = new AbortController();
  const running = turn.execute(calls, parts, 'model', controller.signal);
  const requestId = await requested();
  controller.abort(new Error('turn cancelled'));
  await expect(running).rejects.toThrow('turn cancelled');
  expect(session.authority.action(requestId)?.state).toBe('cancelled');
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(await toolResults()).toEqual([['call-0', 'call-1']]);
  expect((await checkpoint()).continuation.phase).toBe(
    'model_output_committed',
  );
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({ status: 409, code: 'action_cancelled' });
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => true,
    ),
  ).resolves.toEqual({ status: 409, code: 'action_cancelled' });
});

it('refuses an Action response that does not match the request', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  for (const id of ['tool_approval_' + '0'.repeat(32), 'call-1'])
    await expect(
      resolveHostedAction(session, waiters, id, answer('allow')),
    ).resolves.toEqual({ status: 404, code: 'action_not_found' });
  for (const body of [
    answer('maybe'),
    answer('allow', { inputRevision: 2 }),
    answer('allow', { policyRevision: 'preapproved-workspace-tools/1' }),
    answer('allow', { note: 'extra' }),
    { optionId: 'allow' },
    null,
    ['allow'],
  ])
    await expect(
      resolveHostedAction(session, waiters, requestId, body),
    ).resolves.toEqual({ status: 400, code: 'invalid_action_response' });
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

it('keeps an answer retryable when it fails before any write', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  vi.spyOn(session.resources, 'read').mockRejectedValueOnce(
    new Error('store unavailable'),
  );
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).rejects.toThrow('store unavailable');
  now.mockRestore();
  expect(session.authority.writesStopped).toBe(false);
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toMatchObject({ status: 200 });
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

it('stops the Turn when a late answer cannot record the expiry', async () => {
  expectWritesStopped = true;
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  vi.spyOn(
    LocalJsonlManagedSessionJournalHandle.prototype,
    'appendTransaction',
  ).mockRejectedValueOnce(new Error('journal down'));
  const notify = vi.spyOn(waiters, 'notify');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'writes_stopped',
  });
  expect(notify).toHaveBeenCalledWith(requestId);
  expect(session.authority.writesStopped).toBe(true);
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(broker.prepare).not.toHaveBeenCalled();
  // Still late and still requested: the answer must not try to write.
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'writes_stopped',
  });
  now.mockRestore();
});

it('stops a waiting Turn soon after another write stops the Session', async () => {
  expectWritesStopped = true;
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  await requested();
  vi.spyOn(
    LocalJsonlManagedSessionJournalHandle.prototype,
    'appendTransaction',
  ).mockRejectedValueOnce(new Error('journal down'));
  await expect(
    commit('assistant', [{ text: 'title' }], 'model'),
  ).rejects.toThrow('journal down');
  const started = Date.now();
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(broker.prepare).not.toHaveBeenCalled();
});

it('answers what a blocked Session already recorded but writes nothing', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const batch = [
    {
      ...calls[1],
      name: 'write_file',
      callId: 'call-0',
      args: { file_path: 'new.txt', content: 'new' },
    },
    calls[1],
  ];
  const running = turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  const decided = await requested(1);
  await resolveHostedAction(session, waiters, decided, answer('allow'));
  const waiting = await requested(2);
  await expect(
    resolveHostedAction(session, waiters, decided, answer('allow'), () => true),
  ).resolves.toMatchObject({ status: 200 });
  await expect(
    resolveHostedAction(session, waiters, decided, answer('deny'), () => true),
  ).resolves.toEqual({ status: 409, code: 'action_already_resolved' });
  const publish = vi.spyOn(session.resources, 'publish');
  await expect(
    resolveHostedAction(session, waiters, waiting, answer('allow'), () => true),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'turn_blocked',
  });
  expect(publish).not.toHaveBeenCalled();
  expect(session.authority.action(waiting)?.state).toBe('requested');
  await resolveHostedAction(session, waiters, waiting, answer('deny'));
  await running;
});

it('stops asking once an approval in the Turn has expired', async () => {
  const batch = [
    {
      ...calls[1],
      name: 'write_file',
      callId: 'call-0',
      args: { file_path: 'new.txt', content: 'new' },
    },
    calls[1],
  ];
  const batchParts = batch.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
  turn = createTurn(false, { mode: 'default', timeoutMs: 1_000 });
  const responses = await turn.execute(
    batch,
    batchParts,
    'model',
    new AbortController().signal,
  );
  expect(actionIds()).toHaveLength(1);
  expect(
    responses.map((part) => part.functionResponse?.response?.['error']),
  ).toEqual([
    'Nobody answered the approval request before it expired, so this tool call was not run.',
    'An earlier approval request in this turn expired unanswered, so this tool call was not asked about or run.',
  ]);
  const next = await turn.execute(
    [calls[0], calls[1]],
    [parts[0], parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(actionIds()).toHaveLength(1);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(next[1].functionResponse?.response?.['error']).toContain(
    'expired unanswered',
  );
});

it('keeps a decision that lands just before the waiter ends the Action', async () => {
  turn = createTurn(false, { mode: 'default' });
  const controller = new AbortController();
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    controller.signal,
  );
  const requestId = await requested();
  const original = session.authority.resolveAction.bind(session.authority);
  vi.spyOn(session.authority, 'resolveAction').mockImplementationOnce(
    async (command, request) => {
      // The owner's answer is recorded between the waiter's check and its
      // own attempt to end the Action.
      await resolveHostedAction(session, waiters, requestId, answer('allow'));
      return original(command, request);
    },
  );
  controller.abort(new Error('turn cancelled'));
  await expect(running).rejects.toThrow('turn cancelled');
  expect(session.authority.action(requestId)?.state).toBe('decided');
  expect(broker.prepare).not.toHaveBeenCalled();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

it('reports an answer that loses the race to the expiry as expired', async () => {
  turn = createTurn(false, { mode: 'default', timeoutMs: 60_000 });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const original = session.authority.resolveAction.bind(session.authority);
  vi.spyOn(session.authority, 'resolveAction').mockImplementationOnce(
    async (command, request) => {
      await original(
        { ...command, commandId: `${command.commandId}:race` },
        { requestId, state: 'expired', decisionRef: null },
      );
      return original(command, request);
    },
  );
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({ status: 409, code: 'action_expired' });
  waiters.notify(requestId);
  const responses = await running;
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'expired',
  );
  expect(broker.prepare).not.toHaveBeenCalled();
});

it('blocks recovery when a refusal record write fails', async () => {
  turn = createTurn(false, { mode: 'default' });
  const write = session.sink.write.bind(session.sink);
  vi.spyOn(session.sink, 'write').mockImplementation(async (record) => {
    if (record.type === 'tool_result') throw new Error('resource unavailable');
    return write(record);
  });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  await resolveHostedAction(
    session,
    waiters,
    await requested(),
    answer('deny'),
  );
  await expect(running).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect(await toolResults()).toEqual([]);
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
});

it('does not ask about later calls once the turn is cancelled', async () => {
  const batch = [
    {
      ...calls[1],
      name: 'write_file',
      callId: 'call-0',
      args: { file_path: 'new.txt', content: 'new' },
    },
    calls[1],
  ];
  turn = createTurn(false, { mode: 'default' });
  const controller = new AbortController();
  const publish = vi.spyOn(session.resources, 'publish');
  const running = turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    controller.signal,
  );
  const first = await requested();
  controller.abort(new Error('turn cancelled'));
  await expect(running).rejects.toThrow('turn cancelled');
  expect(actionIds()).toEqual([first]);
  expect(
    publish.mock.calls.filter(([kind]) => kind === 'managed-action-options'),
  ).toHaveLength(1);
  expect(session.authority.action(first)?.state).toBe('cancelled');
  expect(await toolResults()).toEqual([['call-0', 'call-1']]);
  expect(await toolResultErrors()).toEqual([
    'The turn was cancelled before this tool call ran.',
    'The turn was cancelled before this tool call ran.',
  ]);
});

it('opens no Action when the turn is cancelled while one is prepared', async () => {
  turn = createTurn(false, { mode: 'default' });
  const controller = new AbortController();
  const publish = session.resources.publish.bind(session.resources);
  vi.spyOn(session.resources, 'publish').mockImplementation(
    async (kind, bytes) => {
      if (kind === 'managed-action-options')
        controller.abort(new Error('turn cancelled'));
      return publish(kind, bytes);
    },
  );
  await expect(
    turn.execute(calls, parts, 'model', controller.signal),
  ).rejects.toThrow('turn cancelled');
  expect(actionIds()).toEqual([]);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(await toolResults()).toEqual([['call-0', 'call-1']]);
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

it('asks before Shell in auto-edit mode and runs the edit when Shell is denied', async () => {
  turn = createTurn(true, { mode: 'auto-edit' });
  const register = vi.spyOn(HostedShellPublisher.prototype, 'register');
  const shell = {
    ...calls[0],
    name: 'run_shell_command',
    callId: 'call-1',
    args: { command: 'rm -rf build' },
  };
  const batch = [calls[1], shell].map((call, index) => ({
    ...call,
    callId: `call-${index}`,
  }));
  const running = turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const action = session.authority.action(requestId)!;
  const options = JSON.parse(
    (await session.resources.read(action.optionsRef!)).toString(),
  );
  expect(options).toMatchObject({
    v: 3,
    functionCallId: 'call-1',
    toolName: 'run_shell_command',
  });
  expect(
    JSON.parse(
      JSON.parse((await session.resources.read(options.inputRef)).toString())
        .payloadJson,
    ).input,
  ).toMatchObject({ command: 'rm -rf build' });
  expect(broker.registerPublisher).toHaveBeenCalledOnce();
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  const responses = await running;
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(register).not.toHaveBeenCalled();
  expect(
    responses.map((part) => part.functionResponse?.response?.['error']),
  ).toEqual([
    undefined,
    'The Session owner denied this tool call, so it was not run.',
  ]);
});

it('admits exactly the declared native tools to the version 3 input preview', () => {
  // The Java reader admits a closed set. A name missing on either side degrades
  // to "Tool arguments are unavailable for this approval." with no error, so the
  // set is pinned here and each name must still be a declared native tool —
  // the child launch declares through HOSTED_AGENT_TOOL, a session message
  // through its two send_message declarations and the team board through
  // HOSTED_TEAM_TOOLS, not the shell set. `todo_write` is appended for `files/3`
  // and `shell/1`, but is absent from HOSTED_WORKSPACE_SHELL_TOOLS itself.
  expect(HOSTED_INPUT_PREVIEW_TOOLS).toEqual([
    'web_fetch',
    'read_file',
    'write_file',
    'edit',
    'run_shell_command',
    'todo_write',
    'loop_wakeup',
    'cron_create',
    'cron_list',
    'cron_delete',
    ...HOSTED_MEMORY_TOOLS,
    'agent',
    'send_message',
    'team_create',
    'task_create',
    'task_update',
    'workflow',
    'create_sub_session',
    'wait_sub_sessions',
    'request_shutdown',
    'exit_plan_mode',
    'team_plan_approval',
  ]);
  const declared = [
    ...HOSTED_WORKSPACE_SHELL_TOOLS.map((tool) => tool.name),
    HOSTED_TODO_WRITE_TOOL.name,
    HOSTED_LOOP_WAKEUP_TOOL.name,
    HOSTED_CRON_CREATE_TOOL.name,
    HOSTED_CRON_LIST_TOOL.name,
    HOSTED_CRON_DELETE_TOOL.name,
    ...HOSTED_MEMORY_TOOLS,
    HOSTED_AGENT_TOOL.name,
    HOSTED_SEND_MESSAGE_TO_CHILD_TOOL.name,
    HOSTED_SEND_MESSAGE_TO_PARENT_TOOL.name,
    ...HOSTED_TEAM_TOOLS.map((tool) => tool.name),
    HOSTED_MEMBER_PLAN_TOOL.name,
    HOSTED_TEAM_PLAN_TOOL.name,
    HOSTED_WORKFLOW_TOOL.name,
    HOSTED_DELEGATION_TOOL.name,
    HOSTED_DELEGATION_WAIT_TOOL.name,
  ];
  for (const name of HOSTED_INPUT_PREVIEW_TOOLS)
    expect(declared).toContain(name);
});

it('writes nothing once the Turn blocks during an answer', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  let blocked = false;
  const read = session.resources.read.bind(session.resources);
  vi.spyOn(session.resources, 'read').mockImplementationOnce(async (ref) => {
    blocked = true;
    return read(ref);
  });
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => blocked,
    ),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'turn_blocked',
  });
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  await running;
});

it('replays a decision recorded while the answer was being read', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const read = session.resources.read.bind(session.resources);
  vi.spyOn(session.resources, 'read').mockImplementationOnce(async (ref) => {
    const bytes = await read(ref);
    await resolveHostedAction(session, waiters, requestId, answer('allow'));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    return bytes;
  });
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => true,
    ),
  ).resolves.toMatchObject({ status: 200 });
  vi.mocked(Date.now).mockRestore();
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

it('answers two identical concurrent decisions alike', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const decided = {
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  };
  await expect(
    Promise.all([
      resolveHostedAction(session, waiters, requestId, answer('allow')),
      resolveHostedAction(session, waiters, requestId, answer('allow')),
    ]),
  ).resolves.toEqual([decided, decided]);
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

it('answers the same decision that won a race while it was being written', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const original = session.authority.resolveAction.bind(session.authority);
  vi.spyOn(session.authority, 'resolveAction').mockImplementationOnce(
    async (command, request) => {
      // The same decision is recorded first, and this write then conflicts.
      await original(command, request);
      throw new ManagedSessionConflictError('action already decided.');
    },
  );
  const notify = vi.spyOn(waiters, 'notify');
  await expect(
    resolveHostedAction(session, waiters, requestId, answer('allow')),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  });
  expect(notify).toHaveBeenCalledWith(requestId);
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

it('answers the loser of two different concurrent decisions with a conflict', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  const results = await Promise.all([
    resolveHostedAction(session, waiters, requestId, answer('allow')),
    resolveHostedAction(session, waiters, requestId, answer('deny')),
  ]);
  const recorded = hostedActionAllowed(
    session.authority.action(requestId)!,
    HOSTED_TOOL_APPROVAL_POLICY,
  )
    ? 'allow'
    : 'deny';
  expect(results).toContainEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: recorded },
  });
  expect(results).toContainEqual({
    status: 409,
    code: 'action_already_resolved',
  });
  await running;
  expect(broker.execute).toHaveBeenCalledTimes(recorded === 'allow' ? 1 : 0);
});

it('writes nothing once the Turn blocks while the decision is published', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  let blocked = false;
  const publish = session.resources.publish.bind(session.resources);
  vi.spyOn(session.resources, 'publish').mockImplementationOnce(
    async (kind, bytes) => {
      blocked = true;
      return publish(kind, bytes);
    },
  );
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => blocked,
    ),
  ).resolves.toEqual({
    status: 409,
    code: 'hosted_turn_recovery_required',
    reason: 'turn_blocked',
  });
  expect(session.authority.action(requestId)?.state).toBe('requested');
  await resolveHostedAction(session, waiters, requestId, answer('deny'));
  await running;
  expect(broker.execute).not.toHaveBeenCalled();
});

it('answers what landed while the decision was published, even once blocked', async () => {
  turn = createTurn(false, { mode: 'default' });
  const running = turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  const requestId = await requested();
  let blocked = false;
  const publish = session.resources.publish.bind(session.resources);
  vi.spyOn(session.resources, 'publish').mockImplementationOnce(
    async (kind, bytes) => {
      // Another answer records allow, then the Session blocks.
      await resolveHostedAction(session, waiters, requestId, answer('allow'));
      blocked = true;
      return publish(kind, bytes);
    },
  );
  await expect(
    resolveHostedAction(
      session,
      waiters,
      requestId,
      answer('allow'),
      () => blocked,
    ),
  ).resolves.toEqual({
    status: 200,
    body: { requestId, state: 'decided', optionId: 'allow' },
  });
  await running;
  expect(broker.execute).toHaveBeenCalledOnce();
});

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
