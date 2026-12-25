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
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type {
  ManagedHookControl,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';

const RUNTIME = {
  bindingId: 'binding',
  generation: '1',
  workspaceGeneration: '1',
};

async function outcome() {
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
      event.kind === 'turn.settled' && event.payload['turnId'] === PROMPT_ID,
  )?.payload['outcome'];
}

describe('Hosted Harness recheck of a blocked Turn', () => {
  useHostedTextSession();

  let controls: ManagedHookControl[];
  let unknown: HookEventName | undefined;

  beforeEach(() => {
    controls = [];
    unknown = undefined;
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
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...definition,
      })
      .expect(200);
    let clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'hello' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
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
    return { blocks, load, recheck };
  }

  const hooked = { toolProfile: FILE_PROFILE, hookCatalog: hookPin };

  it('continues once the outcome of a PostToolUse Hook is known', async () => {
    unknown = HookEventName.PostToolUse;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      '66666666-6666-4666-8666-666666666666',
    );
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'read' }],
      } as never);
    const call = { ...CALL, name: 'read_file', args: { file_path: 'a.txt' } };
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

  it('repeats a model call without progress only once', async () => {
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
    const { blocks, recheck } = await blockTurn();

    expect(await recheck()).toBe(false);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2));
    await blocks();
    expect(await recheck()).toBe(false);
    await blocks();
    expect(state.model).toHaveBeenCalledTimes(2);
  });

  it('never declines a Turn whose Session has stopped its writes', async () => {
    const answer = state.model.getMockImplementation()!;
    state.model.mockImplementationOnce(async (input) => {
      state.appendFault = async () => {
        throw new Error('store gone');
      };
      return answer(input);
    });
    const { load } = await blockTurn();
    state.appendFault = undefined;

    const { body } = await load().expect(409);
    expect(body).toMatchObject({
      code: 'hosted_turn_recovery_required',
      reason: 'writes_stopped',
    });
    expect(state.model).toHaveBeenCalledOnce();
  });
});
