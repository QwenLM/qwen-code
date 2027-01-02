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
  hookPin,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  CALL,
  FILE_PROFILE,
  spyOnAcquire,
} from './hosted-harness-session-takeover.test-helper.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmPreparedRequest } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { ManagedSessionStoreTransportError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  ManagedSessionAppendUnsettledError,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type {
  ManagedHookControl,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import * as modelRecovery from './hosted-model-recovery.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
import * as stdio from './support/utils/stdioHelpers.js';

const RUNTIME = {
  bindingId: 'binding',
  generation: '1',
  workspaceGeneration: '1',
};

const LATER_PROMPT_ID = '77777777-7777-4777-8777-777777777777';

async function outcome(promptId = PROMPT_ID) {
  const { events } = await LocalJsonlManagedSessionJournalStore.read({
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    runtimeBaseDir: state.root,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    },
  });
  return events.find(
    (event) =>
      event.kind === 'turn.settled' && event.payload['turnId'] === promptId,
  )?.payload['outcome'];
}

describe('Hosted Harness recheck of a blocked Turn', () => {
  useHostedTextSession();

  let controls: ManagedHookControl[];
  let unknown: HookEventName | undefined;
  let silent: boolean;

  beforeEach(() => {
    controls = [];
    unknown = undefined;
    silent = false;
    // The Store gives the same writer its live lease again.
    state.allowUnsealedTakeover = true;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    spyOnAcquire().mockImplementation(async function (
      this: HostedWorkspaceBroker,
    ) {
      this.runtime = RUNTIME;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'authorizeLifecycle',
    ).mockResolvedValue();
    const hookOf = new Map<string, string>();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async (operation): Promise<ManagedHookOperationView> => {
        controls.push(operation);
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...operation.pin,
              hooks: [
                HookEventName.UserPromptSubmit,
                HookEventName.PostToolUse,
              ].map((eventName) => ({
                hookId: eventName,
                eventName,
                sequential: false,
                async: false,
                failClosed: false,
                onceKey: null,
                config: { type: 'command' as const },
              })),
            },
          };
        const operationId =
          operation.kind === 'hook-execute'
            ? operation.operationId
            : operation.targetOperationId;
        if (operation.kind === 'hook-execute')
          hookOf.set(operationId, operation.hookId);
        else if (silent) return new Promise(() => {});
        return hookOf.get(operationId) === unknown
          ? { operationId, state: 'outcome_unknown' }
          : {
              operationId,
              state: 'settled',
              result: { success: true, outcome: 'success', duration: 0 },
            };
      },
    );
  });

  const executed = (event: HookEventName) =>
    controls.filter(
      (operation) =>
        operation.kind === 'hook-execute' && operation.hookId === event,
    ).length;

  /** Blocks a Turn in a Harness that stays alive. */
  async function blockTurn(
    definition: Record<string, unknown> = {},
    loaded = definition,
  ) {
    let server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...definition,
      })
      .expect(200);
    let clientId = created.body.clientId as string;
    const prompt = async (promptId: string) => {
      const input = [{ type: 'text', text: 'hello' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt: input,
          promptId,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(input)).digest('hex')}`,
        })
        .expect(202);
    };
    await prompt(PROMPT_ID);
    const status = async () =>
      (
        await headers(supertest(server).get(`/session/${SESSION_ID}/status`))
          .set('X-Qwen-Client-Id', clientId)
          .expect(200)
      ).body;
    const blocks = async () =>
      await vi.waitFor(
        async () => {
          const { recoveryBlocked, hasActivePrompt } = await status();
          expect({ recoveryBlocked, hasActivePrompt }).toEqual({
            recoveryBlocked: true,
            hasActivePrompt: false,
          });
        },
        { timeout: settleTimeoutMs() },
      );
    await blocks();
    const load = () =>
      headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
        managedSessionStore: store(),
        driveRuntimeRecovery: true,
        ...loaded,
      });
    /** The takeover load. Tells whether it rebuilt the Session. */
    const recheck = async () => {
      const opened = state.openedJournals.length;
      const { body } = await load().expect(200);
      const rebuilt = state.openedJournals.length > opened;
      expect(body.clientId !== clientId).toBe(rebuilt);
      clientId = body.clientId as string;
      return rebuilt;
    };
    /** Loses this Harness. The next load reaches another one. */
    const restart = async () => {
      server = await app(true);
    };
    /** The control plane asks for the events of the Turn. */
    const push = () =>
      headers(supertest(server).post(`/session/${SESSION_ID}/events/push`))
        .send({
          turnId: 'turn-1',
          promptId: PROMPT_ID,
          eventEpoch: created.body.eventEpoch,
          afterSequence: 0,
        })
        .expect(202);
    /** A whole takeover: the load, and the continuation that it reports. */
    const takeOver = async () => {
      const { body } = await load().expect(200);
      clientId = body.clientId as string;
      const { checkpointId, activationId } =
        body['_meta']['qwen.daemon.managedRuntimeRecovery'];
      return await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ promptId: PROMPT_ID, checkpointId, activationId });
    };
    return { blocks, load, prompt, push, recheck, restart, status, takeOver };
  }

  const hooked = { toolProfile: FILE_PROFILE, hookCatalog: hookPin };

  /** Makes the first model call run one tool. */
  function runsOneTool(
    call = { ...CALL, name: 'read_file', args: { file_path: 'a.txt' } },
  ) {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      '66666666-6666-4666-8666-666666666666',
    );
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'read' }],
      } as never);
    state.model.mockImplementationOnce(
      async ({ toolTurn, signal }) =>
        toolTurn!.execute(
          [call as unknown as typeof CALL],
          [
            {
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            },
          ],
          'test-model',
          signal,
        ) as never,
    );
    return execute;
  }

  it('continues once the outcome of a PostToolUse Hook is known', async () => {
    unknown = HookEventName.PostToolUse;
    const execute = runsOneTool();
    const { recheck } = await blockTurn({ ...hooked, approvalMode: 'yolo' });

    expect(await recheck()).toBe(false);
    expect(await outcome()).toBeUndefined();

    unknown = undefined;
    expect(await recheck()).toBe(true);
    await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
      timeout: settleTimeoutMs(),
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(executed(HookEventName.PostToolUse)).toBe(1);
    expect(state.model).toHaveBeenCalledTimes(2);
  });

  it('continues once a Hook that a takeover left unknown is known', async () => {
    unknown = HookEventName.PostToolUse;
    const execute = runsOneTool();
    const { blocks, recheck, restart } = await blockTurn({
      ...hooked,
      approvalMode: 'yolo',
    });
    await restart();
    // As the real model loop does while the outcome of a Hook is unknown.
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('unknown Hook')),
    );
    expect(await recheck()).toBe(true);
    await blocks();
    expect(await recheck()).toBe(false);

    unknown = undefined;
    expect(await recheck()).toBe(true);
    await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
      timeout: settleTimeoutMs(),
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(state.model).toHaveBeenCalledTimes(3);
  });

  it('gives up on a Hook that nobody answers for and asks again later', async () => {
    unknown = HookEventName.PostToolUse;
    runsOneTool();
    const { load, recheck } = await blockTurn({
      ...hooked,
      approvalMode: 'yolo',
    });
    const asked = () =>
      controls.filter(({ kind }) => kind === 'hook-status').length;
    const before = asked();
    const budget = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 5_000 ? budget.signal : timeout(ms),
    );

    silent = true;
    const first = recheck();
    await vi.waitFor(() => expect(asked()).toBe(before + 1));
    // A concurrent recheck arriving while hooks.reconcileUnsettled is running
    // receives retryable 409 instead of attaching 200 to a resident about to be evicted.
    const overlapping = await load().expect(409);
    expect(overlapping.body.code).toBe('hosted_session_already_attached');
    expect(asked()).toBe(before + 1);
    budget.abort();
    expect(await first).toBe(false);

    silent = false;
    unknown = undefined;
    vi.mocked(AbortSignal.timeout).mockRestore();
    expect(await recheck()).toBe(true);
    await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
      timeout: settleTimeoutMs(),
    });
  });

  it('rebuilds a Turn that no load can continue only once', async () => {
    unknown = HookEventName.UserPromptSubmit;
    state.model.mockImplementationOnce(
      async ({ hooks, signal }) =>
        hooks!.fire(
          HookEventName.UserPromptSubmit,
          PROMPT_ID,
          { prompt_id: PROMPT_ID },
          signal,
        ) as never,
    );
    const { blocks, recheck } = await blockTurn(hooked);

    unknown = undefined;
    expect(await recheck()).toBe(true);
    await blocks();
    expect(await recheck()).toBe(false);
    await blocks();
    expect(executed(HookEventName.UserPromptSubmit)).toBe(1);
    expect(state.model).toHaveBeenCalledOnce();
  });

  it('starts a Turn without Hooks that never reached its model', async () => {
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('unknown outcome')),
    );
    const { recheck } = await blockTurn();

    expect(await recheck()).toBe(true);
    await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
      timeout: settleTimeoutMs(),
    });
    expect(state.model).toHaveBeenCalledTimes(2);
  });

  it('rebuilds a Session once for two rechecks at the same time', async () => {
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('unknown outcome')),
    );
    const { load } = await blockTurn(hooked);
    const opened = state.openedJournals.length;
    // Both rechecks end while the first one still evicts the Session.
    const project = ManagedSessionRecordSink.prototype.project;
    let rechecks = 0;
    let meet!: () => void;
    const met = new Promise<void>((resolve) => (meet = resolve));
    vi.spyOn(ManagedSessionRecordSink.prototype, 'project').mockImplementation(
      async function (this: ManagedSessionRecordSink) {
        if ((rechecks += 1) === 2) meet();
        await met;
        return project.call(this);
      },
    );
    let evict!: () => void;
    state.writerLocalStopHold = new Promise((resolve) => (evict = resolve));

    const loads = [load(), load()].map(async (sent) => (await sent).status);
    expect(await Promise.race(loads)).toBe(409);
    evict();
    expect((await Promise.all(loads)).sort()).toEqual([200, 409]);
    expect(state.openedJournals.length).toBe(opened + 1);
  });

  it('answers a Skill call that lost its response', async () => {
    const skillsRef = await LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    }).publish(
      'managed-agent-skills',
      Buffer.from(
        JSON.stringify([
          {
            name: 'published',
            description: 'Instructions',
            body: 'SKILL_BODY',
            model_invocable: false,
          },
        ]),
      ),
    );
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    const write = vi
      .spyOn(ManagedSessionRecordSink.prototype, 'write')
      .mockImplementation(async function (
        this: ManagedSessionRecordSink,
        record,
      ) {
        if (record.type === 'tool_result') throw new Error('response lost');
        return originalWrite.call(this, record);
      });
    const call = {
      ...CALL,
      name: 'skill',
      args: { skill: 'published' },
      isClientInitiated: true,
    };
    state.model.mockImplementationOnce(
      async ({ toolTurn, signal }) =>
        toolTurn!.execute(
          [call as unknown as typeof CALL],
          [
            {
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            },
          ],
          'test-model',
          signal,
        ) as never,
    );
    const agentDefinition = {
      agentId: `agent_${'a'.repeat(32)}`,
      revision: '1',
      digest: 'b'.repeat(64),
    };
    const { recheck } = await blockTurn(
      {
        toolProfile: FILE_PROFILE,
        agentDefinition: { ...agentDefinition, skillsRef },
      },
      { agentDefinition },
    );
    write.mockRestore();

    expect(await recheck()).toBe(true);
    await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
      timeout: settleTimeoutMs(),
    });
    expect(state.model).toHaveBeenCalledTimes(2);
    expect(
      JSON.stringify(state.model.mock.calls[1]![0].resumeFromToolResults),
    ).toContain('SKILL_BODY');
  });

  /** Every model call is lost, the first one after it saved its request. */
  function losesAnswers() {
    const lost = async () => {
      throw new HostedToolRecoveryRequiredError(new Error('unknown outcome'));
    };
    state.model.mockImplementation(lost);
    state.model.mockImplementationOnce(async (input) => {
      const { prepareModel } = input as unknown as {
        prepareModel(
          prepared: LlmPreparedRequest,
          round: number,
          pending: boolean,
        ): Promise<ManagedSessionDurableRef | undefined>;
      };
      const request = await prepareModel(
        {
          request: {
            model: 'model-b',
            contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
            config: {},
          },
          history: [],
          completedToolCallIds: [],
          routeSelector: 'openai:model-b',
          providerPin: 'a'.repeat(64),
          promptTokensForClamp: 0,
        },
        0,
        false,
      );
      await input.modelScope!.beginMainAttempt('model-b', request);
      return lost();
    });
  }

  it('repeats a model call without progress only once', async () => {
    losesAnswers();
    const { blocks, recheck } = await blockTurn();

    expect(await recheck()).toBe(false);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2));
    await blocks();
    expect(await recheck()).toBe(false);
    await blocks();
    expect(state.model).toHaveBeenCalledTimes(2);
  });

  it('names the Store failure of a recovery in place', async () => {
    losesAnswers();
    const { load, recheck, status } = await blockTurn();
    vi.spyOn(
      modelRecovery,
      'findHostedCommittedModelOutput',
    ).mockRejectedValueOnce(new ManagedSessionStoreTransportError('gone'));
    const stderr = vi.spyOn(stdio, 'writeStderrLineSafe');

    const { body } = await load().expect(409);
    expect(body.code).toBe('hosted_turn_recovery_required');
    expect(await status()).toMatchObject({
      recoveryBlocked: true,
      recoveryReason: 'managed_session_store_unavailable',
    });
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('Hosted recovery redrive failed: '),
    );
    expect(state.model).toHaveBeenCalledOnce();

    expect(await recheck()).toBe(false);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2));
  });

  describe('once a commit had no answer for too long', () => {
    const lost = () =>
      new ManagedSessionAppendUnsettledError(new Error('fetch failed'));
    const shell = {
      toolProfile: 'hosted-workspace-shell/1',
      approvalMode: 'yolo',
    };
    const agent = {
      ...CALL,
      name: 'agent',
      args: {
        description: 'audit',
        prompt: 'review',
        run_in_background: false,
      },
    } as unknown as Parameters<typeof runsOneTool>[0];

    /** The Store gives no answer to the first tool result. */
    function losesAToolResult() {
      const write = ManagedSessionRecordSink.prototype.write;
      let broken = true;
      vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
        async function (this: ManagedSessionRecordSink, record) {
          if (broken && record.type === 'tool_result') {
            broken = false;
            throw lost();
          }
          return write.call(this, record);
        },
      );
    }

    it('continues after the tool whose result was lost', async () => {
      const execute = runsOneTool();
      losesAToolResult();
      const { takeOver } = await blockTurn({
        toolProfile: FILE_PROFILE,
        approvalMode: 'yolo',
      });

      expect((await takeOver()).status).toBe(200);
      await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
        timeout: settleTimeoutMs(),
      });
      // The Broker answers a known id with its saved result.
      expect(new Set(execute.mock.calls.map(([id]) => id)).size).toBe(1);
      expect(state.model).toHaveBeenCalledTimes(2);
    });

    it('continues a Turn that a recovery in place took up before', async () => {
      const answers = state.model.getMockImplementation()!;
      losesAnswers();
      state.model.mockImplementation(answers);
      runsOneTool();
      losesAToolResult();
      const { blocks, recheck, takeOver } = await blockTurn({
        toolProfile: FILE_PROFILE,
        approvalMode: 'yolo',
      });
      expect(await recheck()).toBe(false);
      await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2));
      await blocks();

      expect((await takeOver()).status).toBe(200);
      await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
        timeout: settleTimeoutMs(),
      });
      expect(state.model).toHaveBeenCalledTimes(3);
    });

    it('waits on for a child and reads its result', async () => {
      runsOneTool(agent);
      vi.spyOn(
        HostedWorkspaceToolTurn.prototype as unknown as {
          pollChildToolResult(): Promise<never>;
        },
        'pollChildToolResult',
      ).mockRejectedValueOnce(lost());
      const { takeOver } = await blockTurn(shell);

      vi.spyOn(
        HostedChildAgentSession.prototype,
        'acceptedRun',
      ).mockReturnValue({
        run: { state: 'failed', stopReason: 'child_failed' },
        stopReason: 'child_failed',
      } as never);
      expect((await takeOver()).status).toBe(200);
      await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
        timeout: settleTimeoutMs(),
      });
      expect(state.model).toHaveBeenCalledTimes(2);
    });

    it('takes the next message after a Turn that it cannot continue', async () => {
      vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
      runsOneTool(agent);
      // The model has asked for a tool, and no checkpoint knows of it yet.
      vi.spyOn(
        HostedChildAgentSession.prototype,
        'acceptedRun',
      ).mockImplementationOnce(() => {
        throw lost();
      });
      const { load, prompt, recheck } = await blockTurn(shell);

      await load().expect(409);
      await vi.waitFor(async () => expect(await outcome()).toBe('cancelled'), {
        timeout: settleTimeoutMs(),
      });
      await recheck();
      await prompt(LATER_PROMPT_ID);
      await vi.waitFor(
        async () => expect(await outcome(LATER_PROMPT_ID)).toBe('completed'),
        { timeout: settleTimeoutMs() },
      );
    });
  });

  describe('once the Session has stopped its writes', () => {
    /**
     * The Store refuses the answer of the model, and with it this writer.
     * `held`: only after the authority took the message for committed.
     */
    function refuseAnswer(held = false) {
      const answer = state.model.getMockImplementation()!;
      return async (input: Parameters<typeof answer>[0]) => {
        let holding = held;
        state.appendFault = async (journal, records) => {
          if (!holding) throw new Error('refused');
          holding = false;
          const [first] = records as Array<{
            managedSession: { sequence: number };
          }>;
          Object.assign(journal, {
            durableSequence: () => first!.managedSession.sequence - 1,
          });
          return true;
        };
        return answer(input);
      };
    }

    const cancel = (load: () => supertest.Test, target = {}) =>
      load().send({
        driveRuntimeRecovery: undefined,
        passiveManagedRuntimeRecovery: true,
        cancellationTakeover: true,
        ...target,
      });

    it('continues the Turn with a new writer', async () => {
      state.model.mockImplementationOnce(refuseAnswer());
      const { recheck } = await blockTurn();
      state.appendFault = undefined;

      expect(await recheck()).toBe(true);
      await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
        timeout: settleTimeoutMs(),
      });
      expect(state.model).toHaveBeenCalledTimes(2);
    });

    it('continues a Turn that a takeover already took up', async () => {
      state.model.mockRejectedValueOnce(
        new HostedToolRecoveryRequiredError(new Error('unknown outcome')),
      );
      const { blocks, recheck, restart } = await blockTurn();
      await restart();
      state.model.mockImplementationOnce(refuseAnswer());
      expect(await recheck()).toBe(true);
      await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2));
      await blocks();

      state.appendFault = undefined;
      expect(await recheck()).toBe(true);
      await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
        timeout: settleTimeoutMs(),
      });
      expect(state.model).toHaveBeenCalledTimes(3);
    });

    it('gives a later Turn a new writer of its own', async () => {
      state.model.mockImplementationOnce(refuseAnswer());
      const { blocks, prompt, recheck } = await blockTurn();
      state.appendFault = undefined;
      expect(await recheck()).toBe(true);
      const completes = (promptId?: string) =>
        vi.waitFor(
          async () => expect(await outcome(promptId)).toBe('completed'),
          { timeout: settleTimeoutMs() },
        );
      await completes();

      state.model.mockImplementationOnce(refuseAnswer());
      await vi.waitFor(() => prompt(LATER_PROMPT_ID));
      await blocks();
      state.appendFault = undefined;
      expect(await recheck()).toBe(true);
      await completes(LATER_PROMPT_ID);
    });

    it('continues a Turn with Hooks that a recheck already took up', async () => {
      unknown = HookEventName.PostToolUse;
      const execute = runsOneTool();
      const { blocks, recheck } = await blockTurn({
        ...hooked,
        approvalMode: 'yolo',
      });
      unknown = undefined;
      state.model.mockImplementationOnce(refuseAnswer());
      expect(await recheck()).toBe(true);
      await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2));
      await blocks();

      state.appendFault = undefined;
      expect(await recheck()).toBe(true);
      await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
        timeout: settleTimeoutMs(),
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(state.model).toHaveBeenCalledTimes(3);
    });

    it.each([false, true])(
      'repeats a model call without progress only once (held: %s)',
      async (held) => {
        state.model.mockImplementation(refuseAnswer(held));
        const { blocks, load, recheck } = await blockTurn();

        state.appendFault = undefined;
        expect(await recheck()).toBe(true);
        await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2));
        await blocks();
        state.appendFault = undefined;
        expect(await recheck()).toBe(false);
        vi.spyOn(
          ManagedSessionRecordSink.prototype,
          'project',
        ).mockRejectedValueOnce(new Error('store gone'));
        await load().expect(503);
        expect(state.model).toHaveBeenCalledTimes(2);

        await cancel(load).expect(200);
        expect(await outcome()).toBe('cancelled');
      },
    );

    it('does not repeat it again after a reopen that failed', async () => {
      state.model.mockImplementation(refuseAnswer());
      const { blocks, load, recheck } = await blockTurn();
      state.appendFault = undefined;
      vi.spyOn(
        LocalJsonlManagedSessionJournalStore.prototype,
        'open',
      ).mockRejectedValueOnce(new Error('store gone'));
      await load().expect(503);

      expect(await recheck()).toBe(true);
      await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2));
      await blocks();
      state.appendFault = undefined;
      expect(await recheck()).toBe(false);
      expect(state.model).toHaveBeenCalledTimes(2);
    });

    it('leaves a Turn whose cancellation was refused to the next one', async () => {
      state.model.mockImplementationOnce(refuseAnswer());
      const { load } = await blockTurn(hooked);
      state.appendFault = undefined;
      const target = { cancellationPromptId: PROMPT_ID };
      await cancel(load, target).expect(200);
      state.appendFault = async (_journal, records) => {
        if (JSON.stringify(records).includes('"turn.settled"'))
          throw new Error('refused');
      };
      await cancel(load, target).expect(409);
      state.appendFault = undefined;

      const opened = state.openedJournals.length;
      await load().expect(200);
      expect(state.openedJournals.length).toBe(opened);
      await cancel(load, target).expect(200);
      await cancel(load, target).expect(200);
      expect(await outcome()).toBe('cancelled');
      expect(state.model).toHaveBeenCalledOnce();
    });

    it('opens a Session once for two cancellations at the same time', async () => {
      state.model.mockImplementationOnce(refuseAnswer());
      const { load } = await blockTurn();
      state.appendFault = undefined;
      const opened = state.openedJournals.length;
      let evict!: () => void;
      state.writerLocalStopHold = new Promise((resolve) => (evict = resolve));

      const loads = [cancel(load), cancel(load)].map(
        async (sent) => (await sent).status,
      );
      expect(await Promise.race(loads)).toBe(409);
      evict();
      expect((await Promise.all(loads)).sort()).toEqual([200, 409]);
      expect(state.openedJournals.length).toBe(opened + 1);
      expect(await outcome()).toBe('cancelled');
    });

    it('takes the next message', async () => {
      const server = await app(true);
      const body = { sessionId: SESSION_ID, managedSessionStore: store() };
      const send = async (path: string, sent: object, clientId = '') =>
        await headers(supertest(server).post(path))
          .set('X-Qwen-Client-Id', clientId)
          .send(sent);
      const text = [{ type: 'text', text: 'hello' }];
      const prompt = async (clientId: string) =>
        await send(
          `/session/${SESSION_ID}/prompt`,
          {
            prompt: text,
            promptId: PROMPT_ID,
            payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(text)).digest('hex')}`,
          },
          clientId,
        );
      const created = await send('/session', {
        ...body,
        sessionScope: 'thread',
      });
      state.appendFault = async () => {
        throw new Error('refused');
      };
      expect((await prompt(created.body.clientId)).status).toBe(503);
      state.appendFault = undefined;

      const refused = await prompt(created.body.clientId);
      expect([refused.status, refused.body.code]).toEqual([
        404,
        'hosted_session_not_found',
      ]);
      const loaded = await send(`/session/${SESSION_ID}/load`, body);
      expect((await prompt(loaded.body.clientId)).status).toBe(202);
      await vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
        timeout: settleTimeoutMs(),
      });
      expect(state.model).toHaveBeenCalledOnce();
    });

    it('leaves a Turn with MCP and no Hooks to a cancellation', async () => {
      const mcp = {
        toolProfile: 'hosted-workspace-mcp/1',
        mcpServers: [
          {
            serverId: 'demo',
            serverRevision: 1,
            definitionDigest: 'a'.repeat(64),
          },
        ],
      };
      vi.spyOn(HostedWorkspaceBroker.prototype, 'control').mockImplementation(
        async (operation) =>
          ({
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...mcp.mcpServers[0],
              configRevision: 1,
              connectionGeneration: 1,
              catalogRevision: 1,
              tools: [],
              resources: [],
              prompts: [],
              discovery: {
                tools: 'complete',
                resources: 'complete',
                prompts: 'complete',
              },
            },
          }) as never,
      );
      state.model.mockImplementationOnce(refuseAnswer());
      const { load, recheck } = await blockTurn(mcp);
      state.appendFault = undefined;

      expect(await recheck()).toBe(false);
      expect(await outcome()).toBeUndefined();

      await cancel(load);
      expect(await outcome()).toBe('cancelled');
    });

    it('pushes the cancelled result of a Turn whose block was not reported', async () => {
      state.model.mockImplementationOnce(refuseAnswer());
      const { load, push } = await blockTurn();
      state.appendFault = undefined;
      // The control plane counts on this push until it ends the Turn.
      const opened = state.openedJournals.length;
      state.ingestFault = () =>
        state.openedJournals.length === opened
          ? new ManagedSessionStoreTransportError('lost')
          : undefined;
      await push();
      await vi.waitFor(() => expect(state.ingestRequests).not.toEqual([]));

      await cancel(load).expect(200);
      await vi.waitFor(() =>
        expect(JSON.stringify(state.ingestRequests.at(-1))).toContain(
          '"stopReason":"cancelled"',
        ),
      );
    });

    it('settles the cancellation of a Turn with Hooks', async () => {
      state.model.mockImplementationOnce(refuseAnswer());
      const { load } = await blockTurn(hooked);
      state.appendFault = undefined;

      // As after a crash, the first load attaches and the next one settles.
      const target = { cancellationPromptId: PROMPT_ID };
      const { body: reopened } = await cancel(load, target).expect(200);
      const { body: settled } = await cancel(load, target).expect(200);
      expect(settled.clientId).toBe(reopened.clientId);
      expect(await outcome()).toBe('cancelled');
      expect(state.model).toHaveBeenCalledOnce();
    });
  });
});
