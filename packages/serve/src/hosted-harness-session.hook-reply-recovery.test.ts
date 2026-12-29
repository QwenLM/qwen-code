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
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import path from 'node:path';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type {
  ManagedHookControl,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import * as stdio from './support/utils/stdioHelpers.js';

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

/** The parts of the last committed assistant message in the journal. */
async function committedAssistantParts() {
  const committed = (await journal()).findLast(
    ({ kind, payload }) =>
      kind === 'message.committed' && payload['role'] === 'assistant',
  );
  if (!committed) return undefined;
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    },
  });
  const record = JSON.parse(
    (
      await resources.read(
        assertManagedSessionDurableRef(
          committed.payload['contentRef'],
          'assistant message',
        ),
      )
    ).toString('utf8'),
  ) as ChatRecord;
  return record.message?.parts;
}

/** Asks for one round as the model loop does, and publishes some of it. */
async function reply(
  input: ModelInput,
  round: number,
  text?: string,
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
  if (text !== undefined) {
    await input.textDeltas!.delta(text);
    await input.textDeltas!.flush();
  }
  return attempt;
}

describe('a reply that was cut off in a Session with Hooks or MCP servers', () => {
  useRuntimeTakeover();

  let asynchronous: HookEventName | undefined;
  let catalogEvents: HookEventName[];
  let hookExecutions: Array<{
    hookId: string;
    lastAssistantMessage: unknown;
  }>;
  let answers: Partial<
    Record<string, Omit<ManagedHookOperationView, 'operationId'>>
  >;

  beforeEach(() => {
    asynchronous = undefined;
    catalogEvents = [
      HookEventName.UserPromptSubmit,
      HookEventName.Stop,
      HookEventName.MessageDisplay,
    ];
    hookExecutions = [];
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
              hooks: catalogEvents.map((eventName) => ({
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
        if (operation.kind === 'hook-execute') {
          hookOf.set(operationId, operation.hookId);
          hookExecutions.push({
            hookId: operation.hookId,
            lastAssistantMessage: (
              operation.input as
                | { last_assistant_message?: unknown }
                | undefined
            )?.last_assistant_message,
          });
        }
        return {
          operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
          ...answers[hookOf.get(operationId)!],
        };
      },
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
   * Loses the Harness while it runs `model`, which calls `reached` at the point
   * of the loss, and lets another one claim the Session.
   */
  async function loseHarness(
    definition: Record<string, unknown>,
    model: (input: ModelInput, reached: () => void) => Promise<unknown>,
    initialMode: 'passive' | 'drive' | 'bare' = 'passive',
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
    const load = async (mode: 'passive' | 'drive' | 'bare' = 'passive') => {
      const { body } = await replacementHeaders(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: storeFor(BOOT_ID_2),
          ...definition,
          ...(mode === 'drive'
            ? { driveRuntimeRecovery: true }
            : mode === 'passive'
              ? { passiveManagedRuntimeRecovery: true }
              : {}),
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
    return { blocked: await load(initialMode), load };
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
    ['a reply after a tool with MCP servers', MCP, 1, runTool],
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
    expect(await committedAssistantParts()).toEqual([{ text: 'hello back' }]);
    expect(
      (await journal()).filter(({ kind }) => kind === 'model.attempt').at(-1)
        ?.payload['state'],
    ).toBe('abandoned');
  });

  it('does not ask again once a Stop Hook may have seen the reply', async () => {
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const { blocked } = await loseHarness(HOOKS, async (input, reached) => {
      const attempt = await reply(input, 0, 'old text');
      await attempt(true, []);
      await input.hooks!.fire(
        HookEventName.Stop,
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
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        `model resume skipped (hook_after_request): prompt=${PROMPT_ID} operation=`,
      ),
    );
  });

  it('does not ask again once a MessageDisplay Hook may have seen the buffered reply', async () => {
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const { blocked } = await loseHarness(HOOKS, async (input, reached) => {
      // Production drops textDeltas when an eligible MessageDisplay Hook is
      // active, so the reply is buffered rather than journaled as deltas.
      const attempt = await reply(input, 0);
      await attempt(true, []);
      await input.hooks!.fire(
        HookEventName.MessageDisplay,
        attempt.attemptId,
        { prompt_id: PROMPT_ID },
        input.signal,
      );
      reached();
      await never();
    });

    expect(await blocked()).toBe(true);
    expect(state.model).toHaveBeenCalledOnce();
    expect(
      (await journal()).filter(({ kind }) => kind === 'message.delta'),
    ).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        `model resume skipped (hook_after_request): prompt=${PROMPT_ID} operation=`,
      ),
    );
  });

  it.each(['passive', 'bare'] as const)(
    'does not ask again for a reply after a tool once a Stop Hook has finished (%s load)',
    async (mode) => {
      const log = vi
        .spyOn(stdio, 'writeStderrLineSafe')
        .mockImplementation(() => {});
      const { blocked } = await loseHarness(
        HOOKS,
        async (input, reached) => {
          await runTool(input);
          const attempt = await reply(input, 1, 'old text', true);
          await attempt(true, []);
          await input.hooks!.fire(
            HookEventName.Stop,
            attempt.attemptId,
            { prompt_id: PROMPT_ID },
            input.signal,
          );
          reached();
          await never();
        },
        mode,
      );

      expect(await blocked()).toBe(true);
      expect(state.model).toHaveBeenCalledOnce();
      expect(await outcome()).toBeUndefined();
      expect(await visibleText()).toEqual(['old text']);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          `model resume skipped (hook_after_request): prompt=${PROMPT_ID} operation=`,
        ),
      );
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
    const attempt = await reply(input, 0, 'old text');
    await vi.waitFor(ends, { timeout: settleTimeoutMs() });
    return attempt;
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
    expect(await committedAssistantParts()).toEqual([{ text: 'hello back' }]);
  });

  it('asks again only when the outcome of every Hook is known', async () => {
    asynchronous = HookEventName.UserPromptSubmit;
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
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
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        `model resume skipped (pending_hooks): prompt=${PROMPT_ID} pending_hooks=true`,
      ),
    );

    delete answers[HookEventName.UserPromptSubmit];
    await load('drive');
    await completes();
    expect(state.model).toHaveBeenCalledTimes(2);
    expect(await visibleText()).toEqual([]);
    expect(await committedAssistantParts()).toEqual([{ text: 'hello back' }]);
  });

  it('does not settle a committed reply while a Hook outcome is unknown', async () => {
    asynchronous = HookEventName.UserPromptSubmit;
    const { blocked, load } = await loseHarness(
      HOOKS,
      async (input, reached) => {
        const attempt = await replyBesideHook(input, () => {
          answers[HookEventName.UserPromptSubmit] = {
            state: 'outcome_unknown',
          };
          expect(input.hooks!.hasPendingOperations).toBe(true);
        });
        await input.completeFinalOutput!(
          attempt,
          [],
          [{ text: 'already committed' }],
          'test-model',
        );
        reached();
        await never();
      },
    );

    expect(await blocked()).toBe(true);
    expect(state.model).toHaveBeenCalledOnce();
    expect(await outcome()).toBeUndefined();

    delete answers[HookEventName.UserPromptSubmit];
    await load('drive');
    await completes();
    expect(state.model).toHaveBeenCalledOnce();
    expect(await committedAssistantParts()).toEqual([
      { text: 'already committed' },
    ]);
  });

  it('retracts partial text and runs Stop once for the replacement reply in the real model loop', async () => {
    catalogEvents = [HookEventName.UserPromptSubmit, HookEventName.Stop];
    const actualModel = await vi.importActual<
      typeof import('./hosted-harness-model.js')
    >('./hosted-harness-model.js');
    state.model.mockImplementation(
      actualModel.runHostedHarnessTextTurn as never,
    );

    const openStreams: ServerResponse[] = [];
    let requests = 0;
    const modelServer = createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain request body
      }
      if (req.method !== 'POST') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      requests += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const writeChunk = (
        delta: Record<string, unknown>,
        finishReason: string | null,
      ) =>
        res.write(
          `data: ${JSON.stringify({
            id: `reply-${requests}`,
            object: 'chat.completion.chunk',
            created: 0,
            model: 'hook-reply-fixture',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      if (requests === 1) {
        writeChunk({ role: 'assistant', content: 'partial old text' }, null);
        openStreams.push(res);
        return;
      }
      writeChunk({ role: 'assistant', content: 'complete replacement' }, null);
      writeChunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) =>
      modelServer.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = modelServer.address();
      if (!address || typeof address === 'string')
        throw new Error('Failed to bind local model server');
      const modelBaseUrl = `http://127.0.0.1:${address.port}/v1`;
      const configDir = path.join(state.root, 'qwen-home');
      await mkdir(configDir, { recursive: true });
      await writeFile(
        path.join(configDir, 'settings.json'),
        JSON.stringify({
          security: { auth: { selectedType: 'openai' } },
          model: { name: 'hook-reply-fixture' },
          telemetry: { enabled: false },
          modelProviders: {
            openai: [
              {
                id: 'hook-reply-fixture',
                envKey: 'OPENAI_API_KEY',
                baseUrl: modelBaseUrl,
              },
            ],
          },
        }),
      );
      vi.stubEnv('QWEN_HOME', configDir);
      vi.stubEnv('QWEN_RUNTIME_DIR', path.join(state.root, 'qwen-runtime'));
      vi.stubEnv('OPENAI_API_KEY', 'hook-reply-fixture-key');
      vi.stubEnv('OPENAI_BASE_URL', modelBaseUrl);
      vi.stubEnv('OPENAI_MODEL', 'hook-reply-fixture');
      vi.stubEnv('QWEN_MODEL', 'hook-reply-fixture');

      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          approvalMode: 'yolo',
          ...HOOKS,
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
      await vi.waitFor(
        async () => expect(await visibleText()).toEqual(['partial old text']),
        { timeout: settleTimeoutMs() },
      );

      const replacement = await replacementApp();
      await replacementHeaders(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: storeFor(BOOT_ID_2),
          ...HOOKS,
          passiveManagedRuntimeRecovery: true,
        })
        .expect(200);

      await completes();
      expect(requests).toBe(2);
      expect(await visibleText()).toEqual(['complete replacement']);
      expect(await committedAssistantParts()).toEqual([
        { text: 'complete replacement' },
      ]);
      const stopCalls = hookExecutions.filter(
        ({ hookId }) => hookId === HookEventName.Stop,
      );
      expect(stopCalls).toHaveLength(1);
      expect(stopCalls[0]!.lastAssistantMessage).toBe('complete replacement');
    } finally {
      for (const stream of openStreams) stream.destroy();
      modelServer.closeAllConnections();
      await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    }
  });

  it('saves the model request inside the existing model.attempt transaction with no extra journal append', async () => {
    const runAndCountAppends = async (saveRequest: boolean) => {
      state.model.mockImplementationOnce(async (input) => {
        const modelInput = input as unknown as ModelInput;
        const attempt = saveRequest
          ? await reply(modelInput, 0, 'answer')
          : await (async () => {
              const createdAttempt =
                await modelInput.modelScope!.beginMainAttempt('fixture');
              await modelInput.textDeltas!.delta('answer');
              await modelInput.textDeltas!.flush();
              return createdAttempt;
            })();
        await attempt(true, []);
        return { text: 'answer', model: 'test-model' };
      });
      const server = await app(true);
      const sessionId = saveRequest
        ? SESSION_ID
        : '99999999-9999-4999-8999-999999999999';
      const journalIndex = state.openedJournals.length;
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId,
          sessionScope: 'thread',
          managedSessionStore: store(),
          approvalMode: 'yolo',
          ...HOOKS,
        })
        .expect(200);
      // Scope the spy to this Session's handle and pause its activation
      // renewal timer so leaked or slow-host renewal ticks cannot perturb the
      // per-turn append count.
      (
        server as {
          harnessRegistration?: { stopWriterRenewal: (id: string) => void };
        }
      ).harnessRegistration!.stopWriterRenewal(sessionId);
      const appendSpy = vi.spyOn(
        state.openedJournals[journalIndex]!,
        'appendTransaction',
      );
      const prompt = [{ type: 'text', text: 'hello' }];
      await headers(supertest(server).post(`/session/${sessionId}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${sessionId}/status`),
          )
            .set('X-Qwen-Client-Id', created.body.clientId)
            .expect(200);
          expect(status.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      const count = appendSpy.mock.calls.length;
      appendSpy.mockRestore();
      return count;
    };

    const withSavedRequest = await runAndCountAppends(true);
    const withoutSavedRequest = await runAndCountAppends(false);
    expect(withSavedRequest).toBe(withoutSavedRequest);
    const attemptEvents = (await journal()).filter(
      ({ kind }) => kind === 'model.attempt',
    );
    expect(attemptEvents[0]?.payload['recoveryRef']).toBeDefined();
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
