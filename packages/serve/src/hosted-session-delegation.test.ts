/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { MANAGED_CHILD_LIMITS } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import type { SessionDelegationRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { decodeDelegationLaunchEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-delegation-operations.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
import { findHostedApprovalContinuation } from './hosted-approval-continuation.js';
import * as hostedPlan from './hosted-plan-mode.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  HostedChildAgentSession,
  childRunEndedText,
} from './hosted-child-agent-session.js';
import {
  applyHostedDelegationOperation,
  DELEGATION_STATUS_UNAVAILABLE,
  HOSTED_DELEGATION_UNAVAILABLE_TEXT,
  hostedDelegationArgumentError,
  type HostedDelegationDispatch,
} from './hosted-session-delegation.js';

const broker = vi.hoisted(() => ({
  provisionerKind: undefined as string | undefined,
  warm: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
}));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    readonly runtimeSessionId = 'prompt';
    get provisionerKind() {
      return broker.provisionerKind;
    }
    resolveCapabilities = async () => {};
    warm = broker.warm;
    acquire = broker.acquire;
    release = broker.release;
  },
}));

const TOOL = 'create_sub_session';
const LIST = 'list_sub_sessions';
const RUN = 'prompt:call-1';
const TARGET = {
  state: 'dispatched' as const,
  targetSessionId: 'target-session',
  targetTurnId: 'target-turn',
};
const REFUSED = {
  state: 'refused' as const,
  code: 'delegation_access_denied',
  message: 'No access.',
};
const ARGS = { workspace: 'workspace-b', prompt: 'Look at <build>.' };

let root: string;
let session: ManagedSession;
let children: HostedChildAgentSession;
let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
let consumed: string[];
/** The kind of each answer the last batch gave, `error` or `output`. */
let answered: string[];
const dispatch = vi.fn<HostedDelegationDispatch>();

function call(
  args: Record<string, unknown> = ARGS,
  callId = 'call-1',
  name = TOOL,
): ToolCallRequestInfo {
  return {
    name,
    callId,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt',
  };
}

function createTurn(
  options: {
    depth?: number;
    offered?: boolean;
    local?: boolean;
    worktree?: boolean;
    delegation?: boolean;
    publicPlanMode?: boolean;
    memberPlanMode?: boolean;
    childWait?: () => () => void;
    allowedToolNames?: string[];
    deny?: string[];
    allow?: string[];
    hooks?: HostedHookSession;
  } = {},
): HostedWorkspaceToolTurn {
  const turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    createManagedHarnessHandle(session),
    'prompt',
    async (type, parts, model, identity) => {
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write({
        uuid,
        parentUuid: null,
        sessionId: sessionKey.sessionId,
        timestamp: identity?.timestamp ?? new Date().toISOString(),
        model,
        type,
        cwd: root,
        version: 'test',
        daemonPromptId: 'prompt',
        message: { role: type === 'assistant' ? 'model' : 'user', parts },
      });
      return uuid;
    },
    () => true,
    undefined,
    { resources: session.resources, assertWritable: async () => undefined },
    options.deny && {
      settings: {
        mode: 'yolo',
        timeoutMs: 1000,
        permissionRules: {
          deny: options.deny,
          ask: [],
          allow: options.allow ?? [],
        },
      },
      waiters: new HostedApprovalWaiters(),
    },
    {
      profile: 'hosted-workspace-shell/1',
      allowedToolNames: options.allowedToolNames,
      hooks: options.hooks,
      publicPlanMode: options.publicPlanMode === true,
      memberPlanMode: options.memberPlanMode === true,
      childAgents: {
        funnel: children,
        depth: options.depth ?? 0,
        childWait: options.childWait,
        queueConsumption: (childRunId) => consumed.push(childRunId),
        ...(options.offered === false ? {} : { delegate: dispatch }),
        worktreeDelegationEnabled: () =>
          options.worktree ?? options.local === true,
        delegationEnabled: () => options.delegation ?? !options.local,
      },
    },
  );
  return turn;
}

async function execute(
  calls: ToolCallRequestInfo[] = [call()],
  options: {
    turn?: HostedWorkspaceToolTurn;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const parts: Part[] = await (options.turn ?? createTurn()).execute(
    calls,
    calls.map((item) => ({
      functionCall: { id: item.callId, name: item.name, args: item.args },
    })),
    'model',
    options.signal ?? new AbortController().signal,
  );
  const responses = parts.map((part) => part.functionResponse!.response!);
  answered = responses.flatMap((response) => Object.keys(response));
  return responses
    .map((response) => String(response['error'] ?? response['output']))
    .join('\n');
}

const offers = async (turn: HostedWorkspaceToolTurn): Promise<boolean> =>
  (await turn.declarations(new AbortController().signal)).some(
    (tool) => tool.name === TOOL,
  );

const record = (id = RUN): SessionDelegationRun | undefined =>
  children.delegation(id);

const operate = (kind: string, body: Record<string, unknown> = {}) =>
  applyHostedDelegationOperation(children, RUN, kind, body);

const launchChildAgent = () =>
  children.admit({
    childRunId: 'prompt:child',
    ownerScopeId: sessionKey.sessionId,
    rootSessionId: sessionKey.sessionId,
    completion: 'sent',
    description: 'look',
    prompt: 'look',
    definition: {
      definitionId: 'hosted-agent/hosted-workspace-files/1',
      definitionRevision: 1,
      definitionDigest: session.authority.sessionHeader.definitionRef.digest,
    },
    workspaceMode: 'shared',
    workingDirectory: '.',
    executionCallId: 'prompt:child',
  });

async function deliver(text: string): Promise<void> {
  await children.settleCompleted(RUN, {
    result: Buffer.from(text),
    receipt: Buffer.from('{"outcome":"settled","turnId":"target-turn"}'),
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  broker.provisionerKind = undefined;
  for (const method of [broker.warm, broker.acquire, broker.release])
    method.mockResolvedValue(undefined);
  dispatch.mockResolvedValue(TARGET);
  root = await mkdtemp(path.join(tmpdir(), 'hosted-delegation-'));
  sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace-a',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  children = new HostedChildAgentSession(
    { authority: session.authority, resources: session.resources },
    sessionKey,
  );
  await createManagedHarnessHandle(session).ensureCheckpoint();
  consumed = [];
});

afterEach(async () => {
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

describe('local worktree follow-up', () => {
  const local = (request: ToolCallRequestInfo) =>
    execute([request], { turn: createTurn({ local: true }) });
  const start = () => local(call({ isolation: 'worktree', prompt: 'Start' }));
  const follow = (sessionId: string, id: string) => {
    const workspace = sessionKey.workspaceId;
    return local(
      call({ workspace, sessionId, prompt: 'Go', completion: 'sent' }, id),
    );
  };
  const wait = (taskId: string, timeoutMs: number, id: string) =>
    local(call({ taskId, timeoutMs }, id, 'wait_sub_sessions'));

  it('waits without dispatch, cancellation or notification consumption and continues the attached target', async () => {
    await start();
    const taskId = children.taskIdOf(RUN);
    expect(JSON.parse(await wait(taskId, 10, 'poll'))).toEqual({
      taskId,
      status: 'running',
      timedOut: true,
    });
    expect(record()!.stopRequested).toBe(false);
    await deliver('done');
    expect(JSON.parse(await wait(taskId, 0, 'snapshot'))).toEqual({
      taskId,
      status: 'settled',
    });
    expect(consumed).toEqual([]);
    for (let i = 0; i < 2; i++)
      await children.accept(RUN, { notification: { description: 'done' } });
    expect(
      session.authority.extensionRecordsInDomain('child_acceptance'),
    ).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledOnce();
    dispatch.mockResolvedValueOnce({ ...TARGET, targetTurnId: 'next-turn' });
    await follow(TARGET.targetSessionId, 'next');
    const next = record('prompt:next')!;
    expect(next.targetTurnId).toBe('next-turn');
    expect(
      decodeDelegationLaunchEnvelope(
        await session.resources.read(next.inputRef),
      ),
    ).toMatchObject({
      targetSessionId: TARGET.targetSessionId,
      prompt: 'Go',
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it.each(['settlement', 'abort', 'timeout', 'revocation'])(
    'yields the turn slot only while polling and restores it on %s',
    async (outcome) => {
      await start();
      let entered!: () => void;
      const polling = new Promise<void>((resolve) => (entered = resolve));
      const endWait = vi.fn();
      const childWait = vi.fn(() => {
        entered();
        return endWait;
      });
      const options = { local: true, childWait };
      const controller = new AbortController();
      const poll = (id: string, timeoutMs: number) =>
        execute(
          [
            call(
              { taskId: children.taskIdOf(RUN), timeoutMs },
              id,
              'wait_sub_sessions',
            ),
          ],
          {
            turn: createTurn(options),
            signal: controller.signal,
          },
        );
      expect(await poll('snapshot', 0)).toContain('timedOut');
      expect(childWait).not.toHaveBeenCalled();
      const waiting = poll('waiting', outcome === 'timeout' ? 100 : 30000);
      if (outcome !== 'timeout') {
        await polling;
        expect(endWait).not.toHaveBeenCalled();
        if (outcome === 'abort') controller.abort();
        else if (outcome === 'revocation') options.local = false;
        else await deliver('done');
      }
      const answer = await waiting;
      if (outcome === 'settlement') expect(answer).toContain('settled');
      if (outcome === 'timeout') expect(answer).toContain('timedOut');
      if (outcome === 'revocation') expect(answer).toContain('unavailable');
      if (outcome === 'abort') {
        expect(answer).toContain('cancelled');
        expect(answer).not.toContain('unavailable');
        const response = (await session.sink.project())
          .filter((entry) => entry.type === 'tool_result')
          .at(-1)?.message?.parts?.[0].functionResponse?.response;
        expect(response?.['error']).toContain('not stopped');
        expect(response?.['error']).not.toBe(DELEGATION_STATUS_UNAVAILABLE);
      }
      expect(childWait).toHaveBeenCalledOnce();
      expect(endWait).toHaveBeenCalledOnce();
      expect(record()!.stopRequested).toBe(false);
      expect(dispatch).toHaveBeenCalledOnce();
    },
  );

  it('refuses foreign tasks, invalid timeouts and unbound or self targets', async () => {
    const task = `task_${'a'.repeat(64)}`;
    for (const n of [-1, 60001])
      expect(await wait(task, n, `poll${n}`)).toContain(
        'wait_sub_sessions requires',
      );
    expect(await wait(task, 0, 'poll0')).toContain('unavailable');
    expect(await wait('bad-shape', 0, 'badShape')).toContain(
      'wait_sub_sessions requires',
    );
    for (const sessionId of [sessionKey.sessionId, 'unrelated']) {
      await follow(sessionId, sessionId);
      expect(record(`prompt:${sessionId}`)).toBeUndefined();
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('reports invalid wait arguments on an existing task as invalid', async () => {
    await start();
    const taskId = children.taskIdOf(RUN);
    const turn = createTurn({ local: true });
    expect(
      await execute(
        [
          call(
            { taskId, timeoutMs: 60001 },
            'bad-timeout',
            'wait_sub_sessions',
          ),
        ],
        { turn },
      ),
    ).toContain('wait_sub_sessions requires');
    expect(
      (
        turn as unknown as {
          diagnosticOverrides: Map<string, { admission?: string }>;
        }
      ).diagnosticOverrides.get('bad-timeout')?.admission,
    ).toBe('invalid');
    expect(await wait(taskId, 0, 'snapshot')).toContain('timedOut');
    expect(record()!.stopRequested).toBe(false);
  });

  it('reports a ledger fault during polling and releases the turn slot', async () => {
    await start();
    const taskId = children.taskIdOf(RUN);
    const endWait = vi.fn();
    let fault = false;
    const read = session.authority.extensionRecordsInDomain.bind(
      session.authority,
    );
    vi.spyOn(session.authority, 'extensionRecordsInDomain').mockImplementation(
      (domain) => {
        if (domain === 'child_run' && fault)
          throw new Error('private journal failure');
        return read(domain);
      },
    );
    const childWait = vi.fn(() => {
      fault = true;
      return endWait;
    });
    const answer = await execute(
      [call({ taskId, timeoutMs: 30000 }, 'faulty', 'wait_sub_sessions')],
      { turn: createTurn({ local: true, childWait }) },
    );
    expect(answer).toContain('unavailable');
    expect(childWait).toHaveBeenCalledOnce();
    expect(endWait).toHaveBeenCalledOnce();
    expect(record()!.stopRequested).toBe(false);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('ignores cross-workspace and foreign-owner records for wait and continuation', async () => {
    await start();
    const entry = session.authority.extensionRecord('child_run', RUN)!;
    const base = record()!;
    const cross = {
      ...base,
      childRunId: 'cross-run',
      targetWorkspaceId: 'workspace-b',
      targetSessionId: 'cross-target',
    };
    const foreign = {
      ...base,
      childRunId: 'foreign-run',
      ownerScopeId: 'other-owner',
      targetSessionId: 'foreign-target',
    };
    const read = session.authority.extensionRecordsInDomain.bind(
      session.authority,
    );
    vi.spyOn(session.authority, 'extensionRecordsInDomain').mockImplementation(
      (domain) =>
        domain === 'child_run'
          ? [entry, { ...entry, record: cross }, { ...entry, record: foreign }]
          : read(domain),
    );
    for (const run of [cross.childRunId, foreign.childRunId]) {
      const taskId = children.taskIdOf(run);
      expect(
        await execute(
          [call({ taskId, timeoutMs: 0 }, `wait-${run}`, 'wait_sub_sessions')],
          { turn: createTurn({ local: true }) },
        ),
      ).toContain('unavailable');
    }
    for (const sessionId of [cross.targetSessionId, foreign.targetSessionId]) {
      await follow(sessionId, `follow-${sessionId}`);
      expect(record(`prompt:follow-${sessionId}`)).toBeUndefined();
      expect(answered).toContain('error');
    }
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('refuses local continuation unless worktree delegation is enabled', async () => {
    await start();
    const turn = createTurn({ worktree: false, delegation: true });
    const answer = await execute(
      [
        call(
          {
            workspace: sessionKey.workspaceId,
            sessionId: TARGET.targetSessionId,
            prompt: 'Go',
            completion: 'sent',
          },
          'cross-only',
        ),
      ],
      { turn },
    );
    expect(answer).toContain('unavailable');
    expect(record('prompt:cross-only')).toBeUndefined();
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('returns a refusal when the journal read fails during local continuation', async () => {
    await start();
    const read = session.authority.extensionRecordsInDomain.bind(
      session.authority,
    );
    vi.spyOn(session.authority, 'extensionRecordsInDomain').mockImplementation(
      (domain) => {
        if (domain === 'child_run') throw new Error('private journal failure');
        return read(domain);
      },
    );
    const answer = await execute(
      [
        call(
          {
            workspace: sessionKey.workspaceId,
            sessionId: TARGET.targetSessionId,
            prompt: 'Go',
            completion: 'sent',
          },
          'faulty-follow',
        ),
      ],
      { turn: createTurn({ local: true }) },
    );
    expect(answer).toContain('could not read its recorded delegations');
    expect(record('prompt:faulty-follow')).toBeUndefined();
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each([
    { worktree: false, delegation: true },
    { deny: ['WaitSubSessions'] },
    { deny: ['wait_sub_sessions'] },
    { deny: ['WaitSubSessions'], allow: [TOOL, 'wait_sub_sessions'] },
    { deny: ['CreateSubSession'], allow: [TOOL, 'wait_sub_sessions'] },
  ])('withholds wait and rejects forced calls: %o', async (options) => {
    const turn = createTurn({ local: true, ...options });
    const tools = await turn.declarations(new AbortController().signal);
    expect(tools.map((tool) => tool.name)).not.toContain('wait_sub_sessions');
    await expect(
      execute(
        [
          call(
            { taskId: children.taskIdOf(RUN), timeoutMs: 0 },
            'forced-wait',
            'wait_sub_sessions',
          ),
        ],
        { turn },
      ),
    ).rejects.toThrow('Hosted Workspace profile refused a tool call');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([{ publicPlanMode: true }, { memberPlanMode: true }])(
    'withholds list and wait in plan mode: %o',
    async (options) => {
      vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(
        options.publicPlanMode === true,
      );
      const turn = createTurn({
        worktree: true,
        delegation: true,
        ...options,
      });
      const tools = await turn.declarations(new AbortController().signal);
      expect(tools.map((tool) => tool.name)).not.toContain(LIST);
      expect(tools.map((tool) => tool.name)).not.toContain('wait_sub_sessions');
      await expect(
        execute([call({}, 'plan-list', LIST)], { turn }),
      ).rejects.toThrow('Hosted Workspace profile refused a tool call');
      await expect(
        execute(
          [
            call(
              { taskId: children.taskIdOf(RUN), timeoutMs: 0 },
              'plan-wait',
              'wait_sub_sessions',
            ),
          ],
          { turn },
        ),
      ).rejects.toThrow('Hosted Workspace profile refused a tool call');
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it('fires PostToolUse and PostToolUseFailure hooks for list and wait', async () => {
    const fire = vi.fn(async (..._args: unknown[]) => undefined);
    const hooks = {
      fire: fire as unknown as HostedHookSession['fire'],
      broker: {
        ...broker,
        runtimeSessionId: 'prompt',
        harnessSessionId: sessionKey.sessionId,
        warm: broker.warm,
      },
      acquire: async () => undefined,
      recordBackgroundShell: vi.fn(),
      mountHeld: false,
      hasMountableToolResultHooks: false,
      mountHandback: () => undefined,
    } as unknown as HostedHookSession;
    const hookTurn = createTurn({
      worktree: true,
      delegation: true,
      hooks,
    });
    expect(
      await execute([call({}, 'hook-list', LIST)], { turn: hookTurn }),
    ).toContain('tasks');
    await start();
    await deliver('done');
    const taskId = children.taskIdOf(RUN);
    expect(
      await execute(
        [call({ taskId, timeoutMs: 0 }, 'hook-wait-ok', 'wait_sub_sessions')],
        { turn: createTurn({ local: true, hooks }) },
      ),
    ).toContain('settled');
    expect(
      await execute(
        [
          call(
            { taskId: `task_${'f'.repeat(64)}`, timeoutMs: 0 },
            'hook-wait-fail',
            'wait_sub_sessions',
          ),
        ],
        { turn: createTurn({ local: true, hooks }) },
      ),
    ).toContain('unavailable');
    const fired = fire.mock.calls.map(([event, , input]) => [
      event,
      (input as unknown as Record<string, unknown>)['tool_name'],
    ]);
    expect(fired).toContainEqual([HookEventName.PostToolUse, LIST]);
    expect(fired).toContainEqual([
      HookEventName.PostToolUse,
      'wait_sub_sessions',
    ]);
    expect(fired).toContainEqual([
      HookEventName.PostToolUseFailure,
      'wait_sub_sessions',
    ]);
  });
});

describe('list_sub_sessions', () => {
  const list = (id = 'check') => call({}, id, LIST);

  it.each([
    { offered: false },
    { depth: 1 },
    { depth: 2 },
    { allowedToolNames: [LIST] },
    { allowedToolNames: [TOOL] },
    { deny: ['CreateSubSession'] },
    { deny: [TOOL] },
    { deny: ['ListSubSessions'] },
    { deny: [LIST] },
    { deny: ['ListSubSessions'], allow: [TOOL, LIST] },
  ])('withholds the tool and rejects forced calls: %o', async (options) => {
    const turn = createTurn(options);
    const tools = await turn.declarations(new AbortController().signal);
    expect(tools.map((tool) => tool.name)).not.toContain(LIST);
    await expect(execute([list()], { turn })).rejects.toThrow(
      'Hosted Workspace profile refused a tool call',
    );
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('withholds list under deny rules even in yolo mode', async () => {
    const turn = createTurn({
      deny: ['ListSubSessions'],
      allow: [TOOL, LIST],
    });
    const read = vi.spyOn(session.authority, 'extensionRecordsInDomain');
    await expect(execute([list()], { turn })).rejects.toThrow(
      'Hosted Workspace profile refused a tool call',
    );
    expect(read).not.toHaveBeenCalledWith('child_run');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('exposes no parameters and journals a result without dispatching', async () => {
    const turn = createTurn();
    const declarations = await turn.declarations(new AbortController().signal);
    expect(
      declarations.find((tool) => tool.name === LIST)?.parametersJsonSchema,
    ).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
    await execute([list()], { turn });
    const entries = await session.sink.project();
    expect(entries.slice(-2).map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(entries.at(-1)?.message?.parts?.[0].functionResponse).toMatchObject({
      name: LIST,
      id: 'check',
      response: { tasks: [], executionStatus: 'success' },
    });
    broker.warm.mockRejectedValueOnce(new Error('no Worker'));
    await createTurn().resumeCommittedResults();
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('rejects selectors rather than using or echoing them', async () => {
    const error = await execute([
      call({ ownerScopeId: '/private', includeResult: true }, 'check', LIST),
    ]);
    expect(error).toBe('list_sub_sessions takes no arguments.');
    expect(answered).toEqual(['error']);
  });

  it('reads only recorded states and never returns the target or result', async () => {
    await launchChildAgent();
    expect(JSON.parse(await execute([list('empty')]))).toEqual({
      tasks: [],
      truncated: false,
    });
    dispatch.mockRejectedValueOnce(
      new ManagedSessionStoreTransportError('private endpoint'),
    );
    const receipt = await execute([call({ ...ARGS, completion: 'sent' })]);
    expect(receipt).toContain(LIST);
    const taskId = children.taskIdOf(RUN);
    const check = async (status: string) => {
      expect(JSON.parse(await execute([list(status)]))).toEqual({
        tasks: [{ taskId, status }],
        truncated: false,
      });
    };
    await check('unconfirmed');
    await operate('attach', TARGET);
    await check('running');
    await deliver('private result');
    const read = vi.spyOn(session.resources, 'read');
    await check('settled');
    expect(read).not.toHaveBeenCalledWith(record()!.resultRef);
    expect(read).not.toHaveBeenCalledWith(record()!.inputRef);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(consumed).toEqual([]);
  });

  it.each([0, 64, 65])(
    'filters owners before bounding %i launches',
    async (count) => {
      await execute([call({ ...ARGS, completion: 'sent' })]);
      const entry = session.authority.extensionRecord('child_run', RUN)!;
      const base = record()!;
      const rows = Array.from({ length: count }, (_, index) => ({
        ...entry,
        record: { ...base, childRunId: `task-${index}` },
      }));
      const read = session.authority.extensionRecordsInDomain.bind(
        session.authority,
      );
      vi.spyOn(
        session.authority,
        'extensionRecordsInDomain',
      ).mockImplementation((domain) =>
        domain === 'child_run'
          ? [
              ...rows,
              { ...entry, record: { ...base, ownerScopeId: 'other-owner' } },
            ]
          : read(domain),
      );
      expect(JSON.parse(await execute([list()]))).toEqual({
        tasks: rows
          .slice(-64)
          .reverse()
          .map(({ record }) => ({
            taskId: children.taskIdOf(record.childRunId),
            status: 'running',
          })),
        truncated: count > 64,
      });
      expect(dispatch).toHaveBeenCalledOnce();
    },
  );

  it('answers a ledger fault as a redacted error, not an empty success', async () => {
    const read = session.authority.extensionRecordsInDomain.bind(
      session.authority,
    );
    vi.spyOn(session.authority, 'extensionRecordsInDomain').mockImplementation(
      (domain) => {
        if (domain === 'child_run') throw new Error('private failure /secret');
        return read(domain);
      },
    );
    const error = await execute([list()]);
    expect(error).toBe(
      'Delegation status is unavailable. Do not resend the task.',
    );
    expect(answered).toContain('error');
    const response = (await session.sink.project()).at(-1)?.message?.parts?.[0]
      .functionResponse?.response;
    expect(response).toMatchObject({ error, executionStatus: 'error' });
    expect(response).not.toHaveProperty('tasks');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('keeps a stop request distinct from cancellation', async () => {
    await execute([call({ ...ARGS, completion: 'sent' })]);
    await operate('cancel');
    const taskId = children.taskIdOf(RUN);
    expect(JSON.parse(await execute([list('stopping')])).tasks).toEqual([
      { taskId, status: 'running' },
    ]);
    await operate('close_scope', { started: true });
    expect(JSON.parse(await execute([list()])).tasks).toEqual([
      { taskId, status: 'cancelled' },
    ]);
  });

  it('replays a committed snapshot and reads only the unanswered call', async () => {
    await execute([call({ ...ARGS, completion: 'sent' })]);
    const turn = createTurn();
    turn['broker'].runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    const write = session.sink.write.bind(session.sink);
    let count = 0;
    const fault = vi
      .spyOn(session.sink, 'write')
      .mockImplementation(async (entry) => {
        if (entry.type === 'tool_result' && ++count === 2)
          throw new Error('interrupted');
        return write(entry);
      });
    await expect(
      execute([list('a'), list('b')], { turn }),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    fault.mockRestore();
    expect(count).toBe(2);
    const saved = await findHostedApprovalContinuation(session, 'prompt');
    expect(saved?.plan.stage).toBe('final');
    await operate('fail', {
      stopReason: 'target_failed',
      reason: null,
      started: true,
    });
    const parts = await createTurn().resumeSavedNativeBatch(
      saved!,
      2,
      new AbortController().signal,
    );
    const taskId = children.taskIdOf(RUN);
    expect(
      parts.map((part) => part.functionResponse?.response?.['tasks']),
    ).toEqual([
      [{ taskId, status: 'running' }],
      [{ taskId, status: 'failed' }],
    ]);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(broker.acquire).not.toHaveBeenCalled();
  });

  it('recovers a failed sent task without another dispatch', async () => {
    const receipt = await execute([call({ ...ARGS, completion: 'sent' })]);
    const taskId = children.taskIdOf(RUN);
    expect(receipt).toContain(taskId);
    await operate('fail', {
      stopReason: 'target_failed',
      reason: null,
      started: true,
    });
    const before = record();
    expect(before?.run).toMatchObject({
      state: 'failed',
      execution: 'settled',
    });
    const output = await execute([list()]);
    expect(JSON.parse(output)).toEqual({
      tasks: [{ taskId, status: 'failed' }],
      truncated: false,
    });
    expect(record()).toEqual(before);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(consumed).toEqual([]);
    expect(broker.acquire).not.toHaveBeenCalled();
  });
});

describe('create_sub_session admission', () => {
  it('offers the tool only while the control plane lets a root Session delegate', async () => {
    expect(await offers(createTurn())).toBe(true);
    expect(await offers(createTurn({ offered: false }))).toBe(false);
    expect(await offers(createTurn({ depth: 1 }))).toBe(false);
  });

  it('accepts only explicit new local worktrees', () => {
    const args = { isolation: 'worktree', prompt: 'x' };
    expect(hostedDelegationArgumentError(args, 'here')).toBeUndefined();
    for (const extra of [
      { isolation: 'shared' },
      { workspace: 'other' },
      { completion: 'first-turn' },
      { sessionId: 'id' },
      { baseRef: 'main' },
      { baseSessionId: '' },
      { dependsOnSessionIds: [] },
      { name: 'n' },
      { prompt: ' ' },
    ]) {
      expect(
        hostedDelegationArgumentError({ ...args, ...extra }, 'here'),
      ).toBeDefined();
    }
  });

  it('names what is wrong with the arguments', () => {
    for (const [args, message] of [
      [{ prompt: 'x' }, 'requires the ID of the destination Workspace'],
      [
        { workspace: 'a\nb', prompt: 'x' },
        'requires the ID of the destination',
      ],
      [{ workspace: 'w'.repeat(129), prompt: 'x' }, 'exceeds 128 characters'],
      [{ workspace: ' workspace-a', prompt: 'x' }, 'begin or end with a space'],
      [{ workspace: 'workspace-a', prompt: 'x' }, 'use the agent tool'],
      [{ workspace: 'workspace-b' }, 'requires a nonempty prompt'],
      [{ workspace: 'workspace-b', prompt: ' ' }, 'requires a nonempty prompt'],
      [{ ...ARGS, completion: 'later' }, 'must be "first-turn" or "sent"'],
      [{ ...ARGS, name: '' }, 'name must be a nonempty string'],
      [{ ...ARGS, model: 'other' }, 'unsupported argument "model"'],
      [
        { prompt: 'x', baseSessionId: 'child-a' },
        'takes baseSessionId only with isolation "worktree"',
      ],
      [
        { prompt: 'x', dependsOnSessionIds: ['child-a'] },
        'takes dependsOnSessionIds only with isolation "worktree"',
      ],
      [
        { ...ARGS, sessionId: 'target-session', name: 'Build' },
        'takes no name with sessionId',
      ],
      [{ ...ARGS, sessionId: '' }, 'must be the ID of an existing Session'],
      [{ ...ARGS, sessionId: 7 }, 'must be the ID of an existing Session'],
      [{ ...ARGS, sessionId: ' ' }, 'sessionId must not begin or end'],
      [{ ...ARGS, sessionId: ' target ' }, 'sessionId must not begin or end'],
      [
        {
          ...ARGS,
          prompt: '好'.repeat(MANAGED_CHILD_LIMITS.maxEnvelopeBytes / 3 + 1),
        },
        'byte_limit',
      ],
    ] as const)
      expect(hostedDelegationArgumentError(args, 'workspace-a')).toContain(
        message,
      );
  });

  it('routes stack arguments without isolation to the worktree refusal', async () => {
    for (const [mode, turn] of [
      createTurn({ local: true }),
      createTurn({}),
    ].entries()) {
      for (const [index, args] of [
        { prompt: 'x', baseSessionId: 'child-a' },
        { prompt: 'x', dependsOnSessionIds: ['child-a'] },
      ].entries()) {
        const id = `stack-no-isolation-${mode}-${index}`;
        const output = await execute([call(args, id)], { turn });
        expect(output).toContain('only with isolation "worktree"');
        expect(output).not.toContain(HOSTED_DELEGATION_UNAVAILABLE_TEXT);
        expect(record(`prompt:${id}`)).toBeUndefined();
      }
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses the own Workspace without a record or a request', async () => {
    expect(
      await execute([call({ workspace: 'workspace-a', prompt: 'x' })]),
    ).toContain('use the agent tool for work here');
    expect(record()).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('refuses a prompt whose envelope only outgrows the limit once encoded', async () => {
    expect(
      await execute([
        call({
          ...ARGS,
          prompt: '"'.repeat(MANAGED_CHILD_LIMITS.maxEnvelopeBytes - 10),
        }),
      ]),
    ).toContain('byte_limit');
    expect(record()).toBeUndefined();
  });

  it('shares the active limit of the scope with child launches', async () => {
    const sent = { ...ARGS, completion: 'sent' };
    const calls = Array.from(
      { length: MANAGED_CHILD_LIMITS.maxActivePerScope - 1 },
      (_, i) => call(sent, `call-${i + 1}`),
    );
    await launchChildAgent();
    await execute(calls);
    expect(children.launchCounts(sessionKey.sessionId)).toEqual({
      activeInScope: MANAGED_CHILD_LIMITS.maxActivePerScope,
      launchedInScope: MANAGED_CHILD_LIMITS.maxActivePerScope,
    });
    expect(await execute([call(sent, 'one-more')])).toContain(
      'refused this launch (count_limit)',
    );
    expect(answered).toEqual(['error']);
    expect(record('prompt:one-more')).toBeUndefined();
  });

  it('refuses to wait beside a call that needs the External Workspace', async () => {
    // Its missing argument leaves the whole batch unexecuted.
    const read = call({}, 'reads', 'read_file');
    const sent = call({ ...ARGS, completion: 'sent' }, 'sent');
    const refusal = 'use completion "sent"';
    broker.provisionerKind = 'external-workspace';
    expect(await execute([call(), read])).toContain(refusal);
    expect(await execute([sent, read])).not.toContain(refusal);
    broker.provisionerKind = 'local-process';
    expect(await execute([call(ARGS, 'local'), read])).not.toContain(refusal);
    expect(dispatch).not.toHaveBeenCalled();
    broker.provisionerKind = 'external-workspace';
    dispatch.mockResolvedValue(REFUSED);
    await execute([call(ARGS, 'alone')]);
    expect(record('prompt:alone')?.stopReason).toBe('target_refused');
  });

  it('refuses to wait while the Turn holds the External Workspace', async () => {
    broker.provisionerKind = 'external-workspace';
    dispatch.mockResolvedValue(REFUSED);
    const holding = createTurn();
    Object.defineProperty(holding, 'acquired', { value: true });
    expect(await execute([call()], { turn: holding })).toContain(
      'use completion "sent"',
    );
    expect(record()).toBeUndefined();
    const sent = call({ ...ARGS, completion: 'sent' }, 'sent');
    await execute([sent], { turn: holding });
    expect(record('prompt:sent')?.stopReason).toBe('target_refused');
  });

  it.each([
    { mcp: { mountHeld: true } },
    { hooks: { mountHeld: true } },
    { hooks: { hasMountableToolResultHooks: true } },
  ])('refuses to wait while the Session may hold it (%#)', async (holder) => {
    broker.provisionerKind = 'external-workspace';
    dispatch.mockResolvedValue(REFUSED);
    const turn = createTurn();
    const calls = {
      fire: async () => undefined,
      refresh: async () => undefined,
      ensureReady: async () => undefined,
      packageTool: () => undefined,
      toolInput: () => undefined,
      tools: () => [],
    };
    for (const [name, held] of Object.entries(holder))
      Object.defineProperty(turn, name, { value: { ...calls, ...held } });
    expect(await execute([call()], { turn })).toContain(
      'use completion "sent"',
    );
    expect(record()).toBeUndefined();
  });

  it('may wait beside another launch, which needs no mount of its own', async () => {
    broker.provisionerKind = 'external-workspace';
    dispatch.mockResolvedValue(REFUSED);
    await execute([call(), call(ARGS, 'beside')]);
    for (const id of [RUN, 'prompt:beside'])
      expect(record(id)?.stopReason).toBe('target_refused');
  });
});

describe('create_sub_session with completion "sent"', () => {
  const sent = [call({ ...ARGS, completion: 'sent', name: ' Build ' })];

  it('binds a local-only call to the root and its prompt before dispatch', async () => {
    const args = { isolation: 'worktree', prompt: 'Build' };
    await execute([call(args, 'legacy')]);
    await execute([call(ARGS, 'cross')], { turn: createTurn({ local: true }) });
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockResolvedValue(TARGET);
    await execute([call(args)], { turn: createTurn({ local: true }) });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(RUN);
    expect(record()).toMatchObject({
      ownerScopeId: sessionKey.sessionId,
      targetWorkspaceId: sessionKey.workspaceId,
      completion: 'sent',
    });
    expect(
      decodeDelegationLaunchEnvelope(
        await session.resources.read(record()!.inputRef),
      ),
    ).toMatchObject({
      ...args,
      sourcePromptId: 'prompt',
      targetWorkspaceId: sessionKey.workspaceId,
    });
  });

  it('commits the intent before it asks, then the target it was given', async () => {
    dispatch.mockImplementation(async (childRunId) => {
      expect(record(childRunId)?.run.execution).toBe('dispatch_started');
      return TARGET;
    });
    const text = await execute(sent);
    expect(text).toContain(
      `Session target-session in Workspace workspace-b started on it as ${children.taskIdOf(RUN)}.`,
    );
    expect(text).toContain('produces no notification');
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(RUN);
    expect(record()).toMatchObject({
      kind: 'session_delegation',
      completion: 'sent',
      targetWorkspaceId: 'workspace-b',
      targetSessionId: 'target-session',
      targetTurnId: 'target-turn',
      run: { state: 'running' },
    });
    expect(
      decodeDelegationLaunchEnvelope(
        await session.resources.read(record()!.inputRef),
      ),
    ).toEqual({
      sourcePromptId: 'prompt',
      targetWorkspaceId: 'workspace-b',
      targetSessionId: null,
      name: 'Build',
      prompt: ARGS.prompt,
    });
  });

  it('asks for a follow-up of the Session it names', async () => {
    await execute([
      call({ ...ARGS, completion: 'sent', sessionId: 'target-session' }),
    ]);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(RUN);
    expect(
      decodeDelegationLaunchEnvelope(
        await session.resources.read(record()!.inputRef),
      ),
    ).toEqual({
      sourcePromptId: 'prompt',
      targetWorkspaceId: 'workspace-b',
      targetSessionId: 'target-session',
      name: null,
      prompt: ARGS.prompt,
    });
  });

  it('answers a refusal as an error and ends the record unstarted', async () => {
    dispatch.mockResolvedValue(REFUSED);
    expect(await execute(sent)).toBe(
      'The delegation was refused (delegation_access_denied): No access. Nothing was started.',
    );
    expect(answered).toEqual(['error']);
    expect(record()).toMatchObject({
      stopReason: 'target_refused',
      targetSessionId: null,
      run: { state: 'failed', execution: 'not_started_proven' },
    });
    expect(JSON.parse(await execute([call({}, 'check', LIST)]))).toEqual({
      tasks: [{ taskId: children.taskIdOf(RUN), status: 'failed' }],
      truncated: false,
    });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each([
    new ManagedSessionStoreTransportError('no answer'),
    new ManagedSessionStoreHttpError(503, 'delegation_harness_unavailable', ''),
  ])('leaves an unanswered start to the relay (%#)', async (cause) => {
    dispatch.mockRejectedValue(cause);
    const text = await execute(sent);
    expect(text).toContain(
      'its start is not confirmed yet; do not send it again',
    );
    expect(answered).toEqual(['output']);
    expect(record()).toMatchObject({
      targetSessionId: null,
      run: { state: 'admitted', execution: 'dispatch_started' },
    });
  });

  it('keeps the end of a Session that closed before its refusal arrived', async () => {
    dispatch.mockImplementation(async () => {
      await operate('close_scope', { started: false });
      return REFUSED;
    });
    expect(await execute(sent)).toContain('(delegation_access_denied)');
    expect(answered).toEqual(['error']);
    expect(record()).toMatchObject({
      stopReason: 'stop_requested',
      run: { state: 'cancelled', execution: 'not_started_proven' },
    });
  });

  it('wakes the Session once with the result and names the Session that did it', async () => {
    await execute(sent);
    await deliver('Fixed <it>.');
    await children.accept(RUN, { notification: { description: 'ignored' } });
    await children.accept(RUN, { notification: { description: 'ignored' } });
    const inputs = session.authority
      .extensionRecordsInDomain('child_acceptance')
      .map((entry) => entry.record);
    expect(inputs).toHaveLength(1);
    const accepted = session.authority
      .readEvents({ afterSequence: 0, limit: 64 })
      .filter((event) => event.kind === 'input.accepted')
      .map((event) => event.payload as Record<string, unknown>);
    expect(accepted.map((input) => input['source'])).toEqual([
      'session_delegation',
    ]);
    const events = (
      await session.resources.read(
        accepted[0]!['contentRef'] as ManagedSessionDurableRef,
      )
    ).toString();
    expect(events.match(/<task-notification>/g)).toHaveLength(1);
    expect(events).toContain('<session-id>target-session</session-id>');
    expect(events).toContain('Build');
    expect(events).toContain('Fixed &lt;it&gt;.');
  });
});

describe('create_sub_session that waits for the first Turn', () => {
  it('returns the accepted result and queues its consumption', async () => {
    dispatch.mockImplementation(async () => {
      setTimeout(async () => {
        await deliver('All green.');
        await children.accept(RUN);
      }, 5);
      return TARGET;
    });
    expect(await execute()).toBe(
      'All green.\n\n[delegated session] This is the answer of Session target-session in Workspace workspace-b; to continue it, pass its ID as sessionId.',
    );
    expect(record()).toMatchObject({
      completion: 'tool',
      run: { state: 'settled', delivery: { state: 'accepted' } },
    });
    expect(consumed).toEqual([RUN]);
  });

  it('says why a refused delegation never started', async () => {
    dispatch.mockResolvedValue({
      state: 'cancelled',
      code: 'stop_requested',
      message: 'Stopped.',
    });
    expect(await execute()).toBe(
      'The delegation was stopped before it started; nothing was started.',
    );
    expect(record()).toMatchObject({
      stopReason: 'stop_requested',
      run: { state: 'cancelled' },
    });
  });

  it('names the open Session when the delegated Turn fails', async () => {
    dispatch.mockImplementation(async () => {
      setTimeout(
        () =>
          void operate('fail', {
            stopReason: 'target_failed',
            reason: null,
            started: true,
          }),
        5,
      );
      return TARGET;
    });
    expect(await execute()).toBe(
      'Delegated Session run failed (target_failed). Session target-session stays open in Workspace workspace-b.',
    );
  });

  it('asks the work to stop when its Turn is cancelled', async () => {
    const abort = new AbortController();
    dispatch.mockImplementation(async () => {
      setTimeout(() => abort.abort(), 5);
      return TARGET;
    });
    expect(await execute([call()], { signal: abort.signal })).toContain(
      'that work was asked to stop',
    );
    expect(record()).toMatchObject({
      stopRequested: true,
      run: { state: 'running' },
    });
  });

  it('records nothing for a Turn that was already cancelled', async () => {
    const abort = new AbortController();
    abort.abort();
    await execute([call()], { signal: abort.signal }).catch(() => undefined);
    expect(record()).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
  });

  async function startUnansweredDispatch() {
    let asked!: () => void;
    const first = new Promise<void>((resolve) => (asked = resolve));
    dispatch.mockImplementationOnce(() => {
      asked();
      return new Promise(() => undefined);
    });
    void execute();
    await first;
    expect(dispatch).toHaveBeenCalledOnce();
    expect(record()?.run.execution).toBe('dispatch_started');
  }

  it('asks again for the same target after the owner that asked died', async () => {
    await startUnansweredDispatch();
    await deliverAfterAttach();
    await resume();
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls.every(([id]) => id === RUN)).toBe(true);
    expect(record()).toMatchObject({
      targetSessionId: 'target-session',
      run: { state: 'settled' },
    });
  });

  it('tells a recovered wait why its delegation was refused', async () => {
    await startUnansweredDispatch();
    dispatch.mockResolvedValue(REFUSED);
    await resume();
    const answers = (await session.sink.project())
      .filter((entry) => entry.type === 'tool_result')
      .map((entry) => JSON.stringify(entry.message?.parts));
    expect(answers).toHaveLength(1);
    expect(answers[0]).toContain('(delegation_access_denied): No access.');
  });

  const resume = () =>
    createTurn().resumeAgentWaitRuns(
      [
        {
          childRunId: RUN,
          functionCallId: 'call-1',
          toolName: TOOL,
          modelMessageId: 'message',
          consumed: false,
        },
      ],
      'model',
      new AbortController().signal,
    );

  async function deliverAfterAttach(): Promise<void> {
    dispatch.mockImplementation(async () => {
      setTimeout(async () => {
        await deliver('Done.');
        await children.accept(RUN);
      }, 5);
      return TARGET;
    });
  }
});

describe('relay operations on a delegation', () => {
  beforeEach(async () => {
    dispatch.mockRejectedValue(new ManagedSessionStoreTransportError('lost'));
    await execute([call({ ...ARGS, completion: 'sent' })]);
  });

  it('attaches the target once and refuses another one', async () => {
    const body = { targetSessionId: 'target-session', targetTurnId: 'turn' };
    expect(await operate('dispatch_started')).toBe('done');
    expect(await operate('attach', body)).toBe('done');
    const before = record();
    expect(await operate('attach', body)).toBe('done');
    expect(await operate('dispatch_started')).toBe('done');
    expect(record()).toEqual(before);
    await expect(
      operate('attach', { ...body, targetSessionId: 'other' }),
    ).rejects.toThrow('already moved on differently');
  });

  it('ends one that has no target, once and the same way', async () => {
    const end = { stopReason: 'target_refused', reason: null, started: false };
    expect(await operate('fail', end)).toBe('done');
    expect(await operate('fail', end)).toBe('done');
    expect(await operate('cancel')).toBe('done');
    expect(record()).toMatchObject({
      stopReason: 'target_refused',
      stopRequested: false,
      run: { state: 'failed' },
    });
    await expect(operate('close_scope', { started: false })).rejects.toThrow(
      'already moved on differently',
    );
    const before = record();
    for (const other of [{ started: true }, { reason: 'byte_limit' }])
      await expect(operate('fail', { ...end, ...other })).rejects.toThrow(
        'already moved on differently',
      );
    expect(record()).toEqual(before);
  });

  it.each([
    [
      'fail',
      { stopReason: 'quota_exceeded', reason: 'byte_limit', started: true },
      'failed (quota_exceeded). Its result is too large to return here.',
    ],
    ['close_scope', { started: true }, 'cancelled (stop_requested).'],
  ])(
    'ends one that has a target by %s and names it',
    async (kind, end, how) => {
      const { targetSessionId, targetTurnId } = TARGET;
      await operate('attach', { targetSessionId, targetTurnId });
      expect(await operate(kind, end)).toBe('done');
      expect(await operate(kind, end)).toBe('done');
      expect(childRunEndedText(record()!)).toBe(
        `Delegated Session run ${how} Session target-session stays open in Workspace workspace-b.`,
      );
    },
  );

  it('stops one whose Session closes and keeps the shared operations shared', async () => {
    expect(await operate('cancel')).toBe('done');
    expect(record()?.stopRequested).toBe(true);
    expect(await operate('close_scope', { started: false })).toBe('done');
    expect(record()?.run.state).toBe('cancelled');
    for (const kind of ['commit_result', 'accept', 'mark_accepted'])
      expect(await operate(kind)).toBe('shared');
  });

  it('answers a malformed operation without a change', async () => {
    const before = record();
    for (const [kind, body] of [
      ['attach', { targetSessionId: 'only-one' }],
      ['attach', { targetSessionId: '', targetTurnId: 'turn' }],
      ['attach', { targetSessionId: 'session', targetTurnId: '' }],
      ['fail', { stopReason: 'other', reason: null, started: true }],
      ['fail', { stopReason: 'target_failed', reason: null }],
      ['close_scope', {}],
      ['recovery_blocked', {}],
    ] as const)
      expect(await operate(kind, body)).toBe('invalid');
    expect(record()).toEqual(before);
  });
});
