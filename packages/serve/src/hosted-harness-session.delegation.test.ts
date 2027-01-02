/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  capturedWakeSession,
  mockBrokerBroker,
} from './hosted-harness-session-wake.test-helper.js';
import {
  mockApprovalTurn,
  statusOf,
} from './hosted-harness-session-suspension.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HOSTED_TOOL_APPROVAL_POLICY } from './hosted-tool-approval.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import { parseChildRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';

const TOOL = 'create_sub_session';
const LIST = 'list_sub_sessions';
const RUN = `${PROMPT_ID}:call-1`;
const TARGET = {
  targetSessionId: '550e8400-e29b-41d4-a716-446655440001',
  targetTurnId: '550e8400-e29b-41d4-a716-446655440002',
};

describe('cross-Workspace delegation on a Hosted Session (#22906)', () => {
  useHostedTextSession();
  beforeEach(() => {
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
  });

  type Server = Parameters<typeof supertest>[0];
  type Tool = NonNullable<
    Parameters<Parameters<typeof state.model.mockImplementationOnce>[0]>[0]
  >['toolTurn'];

  /** Runs one Turn and answers what `during` made of its tools. */
  async function turn<T>(
    server: Server,
    clientId: string,
    during: (toolTurn: NonNullable<Tool>, signal: AbortSignal) => Promise<T>,
    promptId = randomUUID() as string,
  ): Promise<T> {
    let answer: T | undefined;
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      answer = await during(toolTurn!, signal);
      return { text: 'ok', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: promptId }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    return answer!;
  }

  const tools = (server: Server, clientId: string) =>
    turn(server, clientId, async (toolTurn, signal) =>
      (await toolTurn.declarations(signal)).map((tool) => tool.name),
    );

  const list = (
    toolTurn: NonNullable<Tool>,
    signal: AbortSignal,
    promptId: string,
  ) =>
    toolTurn.execute(
      [
        {
          name: LIST,
          callId: 'check',
          args: {},
          isClientInitiated: false,
          prompt_id: promptId,
        },
      ],
      [{ functionCall: { id: 'check', name: LIST, args: {} } }],
      'test-model',
      signal,
    );

  const create = async (server: Server, extra: object): Promise<string> =>
    (
      await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-shell/1',
          captureBytes: 1024 * 1024,
          ...extra,
        })
        .expect(200)
    ).body.clientId;

  const load = async (server: Server, extra: object): Promise<string> =>
    (
      await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
        .send({ managedSessionStore: store(), ...extra })
        .expect(200)
    ).body.clientId;

  const detach = (server: Server, clientId: string) =>
    headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );

  it('offers the tool only while the create or load says the Session may delegate', async () => {
    mockBrokerBroker();
    const server = await app(true);
    let clientId = await create(server, { crossWorkspaceDelegation: true });
    expect(await tools(server, clientId)).toEqual(
      expect.arrayContaining([TOOL, LIST]),
    );
    for (const allowed of [false, true]) {
      await load(server, {
        passiveManagedRuntimeRecovery: true,
        ...(allowed ? { crossWorkspaceDelegation: true } : {}),
      });
      const offered = await tools(server, clientId);
      expect(offered.includes(TOOL)).toBe(allowed);
      expect(offered.includes(LIST)).toBe(allowed);
    }
    for (const value of [undefined, 'true', true]) {
      await detach(server, clientId);
      clientId = await load(server, { crossWorkspaceDelegation: value });
      const offered = await tools(server, clientId);
      expect(offered.includes(TOOL)).toBe(value === true);
      expect(offered.includes(LIST)).toBe(value === true);
    }
    await detach(server, clientId);
  }, 60_000);

  it('refuses a cached declaration after a resident reload revokes delegation', async () => {
    mockBrokerBroker();
    const server = await app(true);
    const clientId = await create(server, { crossWorkspaceDelegation: true });
    const promptId = randomUUID();
    const result = await turn(
      server,
      clientId,
      async (toolTurn, signal) => {
        const offered = await toolTurn.declarations(signal);
        expect(offered.map((tool) => tool.name)).toContain(LIST);
        await load(server, { passiveManagedRuntimeRecovery: true });
        return list(toolTurn, signal, promptId);
      },
      promptId,
    );
    expect(result[0].functionResponse?.response?.['error']).toContain(
      'unavailable',
    );
    expect(result[0].functionResponse?.response).not.toHaveProperty('tasks');
    await detach(server, clientId);
  });

  it('withdraws the tool when a load revokes the last grant during a Turn', async () => {
    mockBrokerBroker();
    const server = await app(true);
    const clientId = await create(server, {
      sameWorkspaceWorktreeDelegation: true,
      suppressChildAgents: true,
    });
    const observed = await turn(server, clientId, async (toolTurn, signal) => {
      const offered = async () =>
        (await toolTurn.declarations(signal))
          .map((tool) => tool.name)
          .filter((name) => name === TOOL || name === 'wait_sub_sessions');
      const before = await offered();
      const reloaded = await load(server, {
        passiveManagedRuntimeRecovery: true,
        suppressChildAgents: true,
      });
      return { before, reloaded, after: await offered() };
    });
    expect(observed).toEqual({
      before: [TOOL, 'wait_sub_sessions'],
      reloaded: clientId,
      after: [],
    });
    await detach(server, clientId);
  });

  it('offers it without the agent tool to a Session that suppresses child agents', async () => {
    mockBrokerBroker();
    const server = await app(true);
    const clientId = await create(server, {
      crossWorkspaceDelegation: true,
      suppressChildAgents: true,
    });
    const offered = await tools(server, clientId);
    expect(offered).toContain(TOOL);
    expect(offered).toContain(LIST);
    for (const other of ['agent', 'workflow', 'send_message', 'team_create'])
      expect(offered).not.toContain(other);
    await detach(server, clientId);
  });

  it('gives a resident Session the tool at the load that first allows it, and only that', async () => {
    mockBrokerBroker();
    const server = await app(true);
    const clientId = await create(server, { suppressChildAgents: true });
    const initial = await tools(server, clientId);
    expect(initial).not.toContain(TOOL);
    expect(initial).not.toContain(LIST);
    for (const extra of [{ suppressChildAgents: true }, {}]) {
      await load(server, {
        passiveManagedRuntimeRecovery: true,
        crossWorkspaceDelegation: true,
        ...extra,
      });
      const offered = await tools(server, clientId);
      expect(offered).toContain(TOOL);
      expect(offered).toContain(LIST);
      for (const other of ['agent', 'workflow', 'team_create'])
        expect(offered).not.toContain(other);
    }
    await detach(server, clientId);
  }, 60_000);

  it.each([false, true])('settles after revoke (local: %s)', async (local) => {
    mockBrokerBroker();
    const server = await app(true);
    let clientId = await create(server, {
      crossWorkspaceDelegation: !local,
      sameWorkspaceWorktreeDelegation: local,
      suppressChildAgents: true,
    });
    state.delegationsDispatch.mockResolvedValue({
      state: 'dispatched',
      ...TARGET,
    });
    const args = local
      ? { isolation: 'worktree', prompt: 'Look.' }
      : { workspace: 'other', prompt: 'Look.', completion: 'sent' };
    const receipt = await turn(
      server,
      clientId,
      (toolTurn, signal) =>
        toolTurn.execute(
          [
            {
              name: TOOL,
              callId: 'call-1',
              args,
              isClientInitiated: false,
              prompt_id: PROMPT_ID,
            },
          ],
          [{ functionCall: { id: 'call-1', name: TOOL, args } }],
          'test-model',
          signal,
        ),
      PROMPT_ID,
    );
    expect((await tools(server, clientId)).includes('wait_sub_sessions')).toBe(
      local,
    );
    const taskId = String(
      receipt[0].functionResponse?.response?.['output'],
    ).match(/task_[a-f0-9]{64}/u)?.[0];
    expect(taskId).toBeDefined();
    expect(state.delegationsDispatch).toHaveBeenCalledExactlyOnceWith(RUN);
    await detach(server, clientId);
    clientId = await load(server, { suppressChildAgents: true });
    const offered = await tools(server, clientId);
    expect(offered).not.toContain(TOOL);
    expect(offered).not.toContain(LIST);
    const operation = async (body: object): Promise<number> =>
      (
        await headers(
          supertest(server).post(`/session/${SESSION_ID}/children/operations`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({ operationId: randomUUID(), childRunId: RUN, ...body })
      ).status;
    expect(await operation({ kind: 'attach', ...TARGET })).toBe(202);
    expect(await operation({ kind: 'attach' })).toBe(400);
    expect(
      await operation({
        kind: 'attach',
        ...TARGET,
        targetTurnId: randomUUID(),
      }),
    ).toBe(409);
    expect(await operation({ kind: 'cancel' })).toBe(202);
    const end = {
      kind: 'fail',
      stopReason: 'target_failed',
      reason: null,
      started: true,
    };
    expect(await operation(end)).toBe(202);
    expect(await operation(end)).toBe(202);
    const committed = capturedWakeSession().managed.authority.extensionRecord(
      'child_run',
      RUN,
    )!;
    expect(parseChildRun(committed.record)).toMatchObject({
      kind: 'session_delegation',
      ...TARGET,
      stopRequested: true,
      stopReason: 'target_failed',
      run: { state: 'failed' },
    });
    await detach(server, clientId);
    clientId = await load(server, { crossWorkspaceDelegation: true });
    const promptId = randomUUID();
    const result = await turn(
      server,
      clientId,
      (toolTurn, signal) => list(toolTurn, signal, promptId),
      promptId,
    );
    expect(result[0].functionResponse?.response?.['tasks']).toEqual([
      { taskId, status: 'failed' },
    ]);
    expect(state.delegationsDispatch).toHaveBeenCalledOnce();
    await detach(server, clientId);
  });

  // Only the relay can end the wait, and it needs this Session loaded first.
  it('answers the load of a Turn that starts the approved delegation again', async () => {
    mockApprovalTurn();
    const args = { workspace: 'other', prompt: 'Look.' };
    const call = { id: 'call-1', name: TOOL, args };
    state.model.mockImplementation(
      async ({ toolTurn, resumeFromToolResults, signal }) => {
        if (!resumeFromToolResults)
          await toolTurn!.execute(
            [
              {
                name: TOOL,
                callId: call.id,
                args,
                isClientInitiated: false,
                prompt_id: PROMPT_ID,
              },
            ],
            [{ functionCall: call }],
            'test-model',
            signal,
          );
        return { text: 'resumed', model: 'test-model' };
      },
    );
    state.delegationsDispatch.mockResolvedValue({
      state: 'dispatched',
      ...TARGET,
    });
    // The first owner dies between the record and the checkpoint.
    const admit = HostedChildAgentSession.prototype.admitDelegation;
    const interrupted = vi
      .spyOn(HostedChildAgentSession.prototype, 'admitDelegation')
      .mockImplementationOnce(async function (
        this: HostedChildAgentSession,
        launch,
      ) {
        await admit.call(this, launch);
        throw new HostedToolRecoveryRequiredError('died');
      });
    try {
      const definition = {
        crossWorkspaceDelegation: true,
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      };
      let server = await app(true);
      let clientId = await create(server, definition);
      const prompt = [{ type: 'text', text: 'delegate' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      const { authority } = capturedWakeSession().managed;
      const requested = await vi.waitFor(() => {
        const event = authority
          .eventsInSequenceRange(1, authority.committedSequence)
          .find(({ kind }) => kind === 'action.changed');
        expect(event).toBeDefined();
        return event!;
      });
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requested.payload['requestId']}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          optionId: 'allow',
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        })
        .expect(200);
      await vi.waitFor(async () =>
        expect((await statusOf(server, clientId)).body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: true,
        }),
      );
      expect(state.delegationsDispatch).not.toHaveBeenCalled();
      await capturedWakeSession().managed.close();

      server = await app(true);
      clientId = await load(server, {
        crossWorkspaceDelegation: true,
        passiveManagedRuntimeRecovery: true,
      });
      expect(state.delegationsDispatch).toHaveBeenCalledExactlyOnceWith(RUN);
      expect((await statusOf(server, clientId)).body).toMatchObject({
        hasActivePrompt: true,
        recoveryBlocked: false,
      });
      await headers(
        supertest(server).post(`/session/${SESSION_ID}/children/operations`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          operationId: randomUUID(),
          childRunId: RUN,
          kind: 'fail',
          stopReason: 'target_failed',
          reason: null,
          started: true,
        })
        .expect(202);
      await vi.waitFor(async () =>
        expect((await statusOf(server, clientId)).body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        }),
      );
      await detach(server, clientId);
    } finally {
      interrupted.mockRestore();
    }
  });
});
