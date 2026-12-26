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
} from './hosted-harness-session.test-helper.js';
import {
  BOOT_ID_2,
  CALL,
  FILE_PROFILE,
  replacementApp,
  replacementHeaders,
  spyOnAcquire,
  storeFor,
  useRuntimeTakeover,
} from './hosted-harness-session-takeover.test-helper.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import type {
  ManagedHookControl,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

type ModelInput = Parameters<typeof runHostedHarnessTextTurn>[0];

const HOOKS = { toolProfile: FILE_PROFILE, hookCatalog: hookPin };
const MCP = {
  toolProfile: 'hosted-workspace-mcp/1',
  mcpServers: [
    { serverId: 'demo', serverRevision: 1, definitionDigest: 'a'.repeat(64) },
  ],
};
const never = () => new Promise<never>(() => {});

async function journal() {
  const { events } = await LocalJsonlManagedSessionJournalStore.read({
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    runtimeBaseDir: state.root,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    },
  });
  return events;
}

async function outcome() {
  return (await journal()).find(({ kind }) => kind === 'turn.settled')?.payload[
    'outcome'
  ];
}

/** The published text that no retraction took back. */
async function visibleText() {
  const events = await journal();
  const retracted = new Set(
    events
      .filter(({ kind }) => kind === 'message.retracted')
      .map(({ payload }) => payload['messageId']),
  );
  return events
    .filter(
      ({ kind, payload }) =>
        kind === 'message.delta' && !retracted.has(payload['messageId']),
    )
    .map(({ payload }) => payload['text']);
}

/** Asks for one round as the model loop does, and publishes some of it. */
async function reply(
  input: ModelInput,
  round: number,
  text: string,
  pendingToolResults = false,
) {
  const history = [{ role: 'user', parts: [{ text: `request ${round}` }] }];
  const attempt = await input.modelScope!.beginMainAttempt(
    'fixture',
    await input.prepareModel?.(
      {
        request: { model: 'fixture', contents: history, config: {} },
        history,
        completedToolCallIds: [],
        routeSelector: 'openai:fixture',
        providerPin: 'a'.repeat(64),
        promptTokensForClamp: 0,
      },
      round,
      pendingToolResults,
      undefined,
    ),
  );
  await input.textDeltas!.delta(text);
  await input.textDeltas!.flush();
  return attempt;
}

describe('a reply that was cut off in a Session with Hooks or MCP servers', () => {
  useRuntimeTakeover();

  let asynchronous: HookEventName | undefined;
  let answers: Partial<
    Record<string, Omit<ManagedHookOperationView, 'operationId'>>
  >;

  beforeEach(() => {
    asynchronous = undefined;
    answers = {};
    state.allowUnsealedTakeover = true;
    const broker = HostedWorkspaceBroker.prototype;
    vi.spyOn(broker, 'warm').mockResolvedValue();
    vi.spyOn(broker, 'release').mockResolvedValue();
    vi.spyOn(broker, 'authorizeLifecycle').mockResolvedValue();
    vi.spyOn(broker, 'prepare').mockResolvedValue(
      '66666666-6666-4666-8666-666666666666',
    );
    vi.spyOn(broker, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    spyOnAcquire().mockImplementation(async function (
      this: HostedWorkspaceBroker,
    ) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    });
    vi.spyOn(broker, 'control').mockImplementation(async (operation) => ({
      operationId: operation.operationId,
      state: 'settled',
      catalog: {
        ...MCP.mcpServers[0]!,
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
    }));
    const hookOf = new Map<string, string>();
    vi.spyOn(broker, 'hookControl').mockImplementation(
      async (operation: ManagedHookControl) => {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...operation.pin,
              hooks: [
                HookEventName.UserPromptSubmit,
                HookEventName.Stop,
                HookEventName.MessageDisplay,
              ].map((eventName) => ({
                hookId: eventName,
                eventName,
                sequential: false,
                async: eventName === asynchronous,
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
        return {
          operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
          ...answers[hookOf.get(operationId)!],
        };
      },
    );
  });

  /**
   * Loses the Harness while it runs `model`, which calls `reached` at the point
   * of the loss, and lets another one claim the Session.
   */
  async function loseHarness(
    definition: Record<string, unknown>,
    model: (input: ModelInput, reached: () => void) => Promise<unknown>,
  ) {
    const reached = vi.fn();
    state.model.mockImplementationOnce(
      async (input) => (await model(input as never, reached)) as never,
    );
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        approvalMode: 'yolo',
        ...definition,
      })
      .expect(200);
    const prompt = [{ type: 'text', text: 'hello' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(() => expect(reached).toHaveBeenCalled(), {
      timeout: settleTimeoutMs(),
    });

    const replacement = await replacementApp();
    const load = async (drive = false) => {
      const { body } = await replacementHeaders(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: storeFor(BOOT_ID_2),
          ...definition,
          [drive ? 'driveRuntimeRecovery' : 'passiveManagedRuntimeRecovery']:
            true,
        })
        .expect(200);
      return async () =>
        (
          await replacementHeaders(
            supertest(replacement).get(`/session/${SESSION_ID}/status`),
          )
            .set('X-Qwen-Client-Id', body.clientId)
            .expect(200)
        ).body.recoveryBlocked;
    };
    return { blocked: await load(), load };
  }

  const completes = () =>
    vi.waitFor(async () => expect(await outcome()).toBe('completed'), {
      timeout: settleTimeoutMs(),
    });
  const resumed = () =>
    (state.model.mock.calls[1]![0] as unknown as ModelInput).resumeModel;

  /** Runs one tool, which leaves its result for the next request. */
  const runTool = (input: ModelInput) =>
    input.toolTurn!.execute(
      [CALL],
      [
        {
          functionCall: { id: CALL.callId, name: CALL.name, args: CALL.args },
        },
      ],
      'test-model',
      input.signal,
    );

  it.each([
    ['the first reply', HOOKS, 0, async () => {}],
    ['the first reply with MCP servers', MCP, 0, async () => {}],
    ['a reply after a tool', HOOKS, 1, runTool],
    [
      'a reply after a Stop Hook continued the Turn',
      HOOKS,
      1,
      async (input: ModelInput) => {
        const attempt = await reply(input, 0, 'draft');
        await attempt(true, []);
        answers[HookEventName.Stop] = {
          state: 'settled',
          result: {
            success: true,
            outcome: 'blocking',
            duration: 0,
            output: { decision: 'block', reason: 'go on' },
          },
        };
        await input.hooks!.fire(
          HookEventName.Stop,
          attempt.attemptId,
          { prompt_id: PROMPT_ID },
          input.signal,
        );
        await input.textDeltas!.retract();
      },
    ],
  ])('asks again for %s', async (_, definition, round, before) => {
    await loseHarness(definition, async (input, reached) => {
      await before(input);
      await reply(input, round, 'old text', before === runTool);
      reached();
      await never();
    });

    await completes();
    expect(state.model).toHaveBeenCalledTimes(2);
    expect(resumed()?.round).toBe(round);
    expect(await visibleText()).toEqual([]);
    expect(
      (await journal()).filter(({ kind }) => kind === 'model.attempt').at(-1)
        ?.payload['state'],
    ).toBe('abandoned');
  });

  it.each([HookEventName.Stop, HookEventName.MessageDisplay])(
    'does not ask again once a %s Hook may have seen the reply',
    async (event) => {
      const { blocked } = await loseHarness(HOOKS, async (input, reached) => {
        const attempt = await reply(input, 0, 'old text');
        await attempt(true, []);
        await input.hooks!.fire(
          event,
          attempt.attemptId,
          { prompt_id: PROMPT_ID },
          input.signal,
        );
        reached();
        await never();
      });

      expect(await blocked()).toBe(true);
      expect(state.model).toHaveBeenCalledOnce();
      expect(await visibleText()).toEqual(['old text']);
    },
  );

  /** A Hook of an earlier step that still runs while the reply is written. */
  const replyBesideHook = async (input: ModelInput, ends: () => unknown) => {
    answers[HookEventName.UserPromptSubmit] = { state: 'running' };
    await input.hooks!.fire(
      HookEventName.UserPromptSubmit,
      PROMPT_ID,
      { prompt_id: PROMPT_ID },
      input.signal,
    );
    await reply(input, 0, 'old text');
    await vi.waitFor(ends, { timeout: settleTimeoutMs() });
  };

  it('asks again when an earlier Hook ended during the reply', async () => {
    asynchronous = HookEventName.UserPromptSubmit;
    await loseHarness(HOOKS, async (input, reached) => {
      await replyBesideHook(input, () => {
        delete answers[HookEventName.UserPromptSubmit];
        expect(input.hooks!.hasUnsettledExecutions).toBe(false);
      });
      reached();
      await never();
    });

    await completes();
    expect(await visibleText()).toEqual([]);
  });

  it('asks again only when the outcome of every Hook is known', async () => {
    asynchronous = HookEventName.UserPromptSubmit;
    const { blocked, load } = await loseHarness(
      HOOKS,
      async (input, reached) => {
        await replyBesideHook(input, () => {
          answers[HookEventName.UserPromptSubmit] = {
            state: 'outcome_unknown',
          };
          expect(input.hooks!.hasPendingOperations).toBe(true);
        });
        reached();
        await never();
      },
    );

    expect(await blocked()).toBe(true);
    expect(state.model).toHaveBeenCalledOnce();
    expect(await visibleText()).toEqual(['old text']);

    delete answers[HookEventName.UserPromptSubmit];
    await load(true);
    await completes();
    expect(state.model).toHaveBeenCalledTimes(2);
    expect(await visibleText()).toEqual([]);
  });

  it.each([
    ['Hooks', HOOKS],
    ['MCP servers', MCP],
  ])('settles a Turn with %s whose answer was saved', async (_, definition) => {
    const write = ManagedSessionRecordSink.prototype.write;
    let reachedEnd!: () => void;
    let lost = false;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, record, ...rest) {
        if (record.subtype === 'turn_result' && !lost) {
          lost = true;
          reachedEnd();
          return never();
        }
        return write.call(this, record, ...rest);
      },
    );
    await loseHarness(definition, async (input, reached) => {
      reachedEnd = reached;
      const attempt = await reply(input, 0, 'answer');
      await attempt(true, []);
      return { text: 'answer', model: 'test-model' };
    });

    await completes();
    expect(state.model).toHaveBeenCalledOnce();
    expect(await visibleText()).toEqual(['answer']);
  });
});
