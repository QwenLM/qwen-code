/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  createStreamWithChunks,
  mockBackgroundTaskRegistry,
  mockChat,
  mockChatRecordingService,
  mockClient,
  mockConfig,
  mockGoalRuntime,
  mockSettings,
  mockToolRegistry,
  boundGoalHost,
  session,
  setTestSession,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

import { Session } from './Session.js';

import * as core from '@qwen-code/qwen-code-core';
import { createGoalRuntime } from '@qwen-code/qwen-code-core/goals/goal-runtime.js';

const CONTINUE = 'Continue working on the active Goal.';

type ChatRequest = { config: { abortSignal: AbortSignal } };

/** A model stream that stays open until its request is aborted. */
async function openStream(_model: unknown, request: ChatRequest) {
  return (async function* () {
    const { abortSignal } = request.config;
    if (!abortSignal.aborted) {
      await new Promise<void>((resolve) =>
        abortSignal.addEventListener('abort', () => resolve(), { once: true }),
      );
    }
    yield* createEmptyStream();
  })();
}

/**
 * A response that has begun streaming, then stays open until its request is
 * aborted and ends there, or throws the abort reason as LlmChat does.
 */
function abortedResponse(throwOnAbort: boolean) {
  return async (_model: unknown, request: ChatRequest) =>
    (async function* () {
      yield {
        type: core.StreamEventType.CHUNK,
        value: { candidates: [{ content: { parts: [{ text: 'working' }] } }] },
      };
      const { abortSignal } = request.config;
      await new Promise<void>((resolve) =>
        abortSignal.addEventListener('abort', () => resolve(), { once: true }),
      );
      if (throwOnAbort) abortSignal.throwIfAborted();
    })();
}

/** A model stream that ends once `gate` settles. */
function gatedStream(gate: Promise<void>) {
  return (async function* () {
    await gate;
    yield* createEmptyStream();
  })();
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const chatSends = () => vi.mocked(mockChat.sendMessageStream).mock.calls;
const sent = (index: number) => JSON.stringify(chatSends()[index]?.[1]);
const sentPermit = (index: number) => chatSends()[index]?.[3];
const sentSignal = (index: number) =>
  (chatSends()[index]?.[1] as ChatRequest).config.abortSignal;

async function settle() {
  for (let i = 0; i < 3; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function notify(modelText = 'background result') {
  const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock.calls
    .at(-1)
    ?.at(0) as (
    displayText: string,
    modelText: string,
    meta: { agentId: string; status: string },
  ) => void;
  callback('Background task completed.', modelText, {
    agentId: 'agent-1',
    status: 'completed',
  });
}

function mockCronScheduler() {
  let onCronFire!: (job: { prompt: string; cronExpr: string }) => void;
  const scheduler = {
    hasPendingWork: true,
    enableDurable: vi.fn().mockResolvedValue(undefined),
    start: vi.fn((callback: typeof onCronFire) => {
      onCronFire = callback;
    }),
    stop: vi.fn(),
    list: vi.fn().mockReturnValue([]),
    getExitSummary: vi.fn().mockReturnValue(undefined),
  };
  mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
  mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
  return {
    start: scheduler.start,
    fire: (prompt: string) => onCronFire({ prompt, cronExpr: '* * * * *' }),
  };
}

/**
 * Binds a new session to a real Goal runtime and creates a Goal, then waits
 * for its first continuation. `started` collects every continuation permit.
 */
async function startGoal(
  runExclusive?: ConstructorParameters<typeof Session>[4],
  onSession?: () => void,
  waitForFirstSend = true,
) {
  const runtime = createGoalRuntime({
    journal: {
      getTranscriptCursor: () => ({ recordId: 'cursor-1' }),
      recordGoalState: async () => undefined,
    },
  });
  const started: core.GoalTurnPermit[] = [];
  const delivered = vi.spyOn(runtime, 'markTurnDelivered');
  mockConfig.getGoalRuntime = vi.fn(() => runtime);
  mockConfig.getGoalRuntimeReady = vi.fn(async () => runtime);
  mockConfig.bindGoalTurnHost = vi.fn((host: core.GoalTurnHost) =>
    runtime.bindHost({
      ...host,
      startGoalTurn: (input) => {
        started.push(input.permit);
        return host.startGoalTurn(input);
      },
    }),
  );
  // Every send reaches the model.
  Object.assign(mockChat, {
    getUserContentPushCount: vi.fn(() => chatSends().length),
  });
  setTestSession(
    new Session(
      'test-session-id',
      mockConfig,
      mockClient,
      mockSettings,
      runExclusive,
    ),
  );
  onSession?.();
  await runtime.dispatch({ action: 'create', objective: 'ship' });
  if (waitForFirstSend)
    await vi.waitFor(() =>
      expect(mockChat.sendMessageStream).toHaveBeenCalled(),
    );
  return { runtime, started, delivered };
}

/** A Goal the static runtime mock reports as active. */
function activeGoal(
  activity: core.GoalSnapshotV2['activity'] = 'running',
): core.GoalSnapshotV2 {
  return {
    v: 2,
    activity,
    goal: {
      goalId: 'goal-1',
      revision: 1,
      objective: 'check weather',
      status: 'active',
      evidenceCursor: { recordId: 'cursor-1' },
      turnCount: 0,
      activeTimeMs: 0,
      tokensUsed: 0,
      createdAt: 1234,
      updatedAt: 1234,
    },
  };
}

describe('Session automatic turns under a Goal', () => {
  setupSessionTests();

  it('falls back to the legacy start_turn notification when the host rejects the request form', async () => {
    const extMethod = vi.mocked(mockClient.extMethod);
    const answer = extMethod.getMockImplementation()!;
    extMethod.mockImplementation(async (method, params) => {
      if (method === '_qwencode/start_turn' && params?.['source'] === 'goal')
        return { accepted: false };
      return answer(method, params);
    });
    const notification = vi.mocked(mockClient.extNotification);
    notification.mockClear();

    const { started } = await startGoal();

    await vi.waitFor(() =>
      expect(notification).toHaveBeenCalledWith('_qwencode/start_turn', {
        sessionId: 'test-session-id',
        source: 'goal',
        turnId: started[0].turnId,
      }),
    );
  });

  it.each(['cancel', 'prompt', 'paused'] as const)(
    'handles a user %s while a Goal turn is starting',
    async (mode) => {
      const entered = gate();
      const release = gate();
      let releaseAdmission = (_: Record<string, unknown>) => {};
      const extMethod = vi.mocked(mockClient.extMethod);
      if (mode !== 'paused') {
        const admission = new Promise<Record<string, unknown>>((resolve) => {
          releaseAdmission = resolve;
        });
        const answer = extMethod.getMockImplementation()!;
        extMethod.mockImplementation(async (method, params) => {
          if (
            method === '_qwencode/start_turn' &&
            params?.['source'] === 'goal'
          )
            return admission;
          return answer(method, params);
        });
      }
      vi.mocked(mockChat.sendMessageStream).mockClear();
      if (mode !== 'cancel') {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockImplementation(openStream);
      }
      const starting = startGoal(
        undefined,
        () => {
          if (mode !== 'paused') return;
          const check = session.assertCanStartTurn.bind(session);
          vi.spyOn(session, 'assertCanStartTurn')
            .mockImplementationOnce(async () => {
              entered.open();
              await release.promise;
              await check();
            })
            .mockImplementation(() => check());
        },
        mode !== 'cancel',
      );
      if (mode === 'paused') {
        await entered.promise;
      } else {
        await vi.waitFor(() =>
          expect(extMethod).toHaveBeenCalledWith(
            '_qwencode/start_turn',
            expect.objectContaining({ source: 'goal' }),
          ),
        );
      }
      if (mode === 'cancel') {
        const { runtime } = await starting;
        await session.cancelPendingPrompt();
        releaseAdmission({ accepted: true });
        await vi.waitFor(() =>
          expect(runtime.getSnapshot().goal?.status).toBe('paused'),
        );
        expect(runtime.getSnapshot().activity).toBe('idle');
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      } else {
        const userPrompt = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'user input' }],
        });
        await settle();
        if (mode === 'paused') release.open();
        else releaseAdmission({ accepted: true });
        await expect(userPrompt).resolves.toMatchObject({
          stopReason: 'end_turn',
        });
        const { started } = await starting;
        expect(sent(0)).toContain('user input');
        expect(
          chatSends().some(
            (call) =>
              (call[3] as { turnId?: string } | undefined)?.turnId ===
              started[0].turnId,
          ),
        ).toBe(false);
      }
    },
  );

  it.each(['the inner turn check', 'the host admission request'])(
    'stops admitting notifications when the session is disposed during %s',
    async (stage) => {
      const entered = gate();
      const release = gate();
      const waitForDisposal = async () => {
        entered.open();
        await release.promise;
      };
      if (stage === 'the inner turn check') {
        const check = session.assertCanStartTurn.bind(session);
        vi.spyOn(session, 'assertCanStartTurn')
          .mockImplementationOnce(check)
          .mockImplementationOnce(async () => {
            await check();
            await waitForDisposal();
          });
      } else {
        vi.mocked(mockClient.extMethod).mockImplementation(async (method) => {
          if (method !== '_qwencode/start_turn') return {};
          await waitForDisposal();
          return { accepted: true };
        });
      }

      notify();
      await entered.promise;
      const settled = session.waitForActiveTurnsToSettle();
      session.dispose();
      vi.mocked(mockConfig.getGoalRuntime).mockClear();
      release.open();
      await settled;

      expect(mockConfig.getGoalRuntime).not.toHaveBeenCalled();
    },
  );

  it("runs a background result as the Goal's next turn without delivering it", async () => {
    const first = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(first.promise))
      .mockResolvedValueOnce(createEmptyStream())
      .mockImplementation(openStream);
    const { runtime, started, delivered } = await startGoal();

    notify();
    await settle();
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    first.open();

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
    });
    // The result took the second turn in place of its continuation.
    expect(sent(1)).toContain('background result');
    expect(sent(1)).not.toContain(CONTINUE);
    expect(sentPermit(1)).toEqual(started[1]);
    expect(sent(2)).toContain(CONTINUE);
    expect(sentPermit(2)).toEqual(started[2]);
    expect(delivered).toHaveBeenCalledWith(`goal-runtime:${started[0].turnId}`);
    expect(delivered).not.toHaveBeenCalledWith(
      `goal-runtime:${started[1].turnId}`,
    );
    expect(runtime.getSnapshot().goal?.status).toBe('active');
  });

  it("shows a background result's answer before the Goal finishes the turn", async () => {
    const first = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(first.promise))
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'Result answer' }] } }],
            },
          },
        ]),
      )
      .mockImplementation(openStream);
    const { runtime, started } = await startGoal();
    const finishTurn = vi.spyOn(runtime, 'finishTurn');

    notify();
    first.open();
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
    });

    const updates = vi.mocked(mockClient.sessionUpdate).mock;
    const shown = updates.calls.findIndex(([{ update }]) =>
      JSON.stringify(update).includes('Result answer'),
    );
    const finished = finishTurn.mock.calls.findIndex(
      ([permit]) => permit.turnId === started[1].turnId,
    );
    expect(shown).toBeGreaterThanOrEqual(0);
    expect(finished).toBeGreaterThanOrEqual(0);
    expect(updates.invocationCallOrder[shown]).toBeLessThan(
      finishTurn.mock.invocationCallOrder[finished]!,
    );
  });

  it("stamps a background result's tool calls with the Goal turn it took", async () => {
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.YOLO);
    const execute = vi
      .fn()
      .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
    mockToolRegistry.getTool.mockImplementation((name: string) => ({
      name,
      displayName: name,
      kind: core.Kind.Read,
      schema: { name, description: name, parameters: {} },
      build: (params: object) => ({
        params,
        getDefaultPermission: async () => 'allow',
        getDescription: () => name,
        toolLocations: () => [],
        execute,
      }),
    }));
    const first = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(first.promise))
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                { id: 'call-result', name: 'read_file', args: {} },
              ],
            },
          },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream())
      .mockImplementation(openStream);
    const { started } = await startGoal();
    notify();
    first.open();

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(4);
    });
    const record = mockChatRecordingService.recordToolResult.mock.calls.find(
      (call: unknown[]) =>
        (call[1] as { callId?: string } | undefined)?.callId === 'call-result',
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(record?.[1]).toMatchObject({
      status: 'success',
      resultDisplay: 'ok',
    });
    expect(record?.[2]).toEqual({ goalContext: started[1] });
    // The round after the tool call still runs under the taken turn.
    expect(sent(2)).not.toContain(CONTINUE);
    expect(sentPermit(2)).toEqual(started[1]);
    expect(sentPermit(3)).toEqual(started[2]);
  });

  it('releases the Goal turn a background result took when the client refuses that turn', async () => {
    const extMethod = vi.mocked(mockClient.extMethod);
    const answer = extMethod.getMockImplementation()!;
    extMethod.mockImplementation(async (method, params) =>
      method === '_qwencode/start_turn'
        ? { accepted: false }
        : answer(method, params),
    );
    const first = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(first.promise))
      .mockImplementation(openStream);
    const { runtime, started } = await startGoal();
    notify();
    first.open();

    // The released turn is minted again and runs as a continuation, while
    // the deferred result waits for its retry.
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
    });
    expect(sent(1)).toContain(CONTINUE);
    expect(sentPermit(1)).toEqual(started[2]);
    await settle();
    expect(started).toHaveLength(3);
    expect(runtime.getSnapshot().goal?.status).toBe('active');
  });

  it("runs a cron fire as the Goal's next turn", async () => {
    const scheduler = mockCronScheduler();
    const first = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(first.promise))
      .mockResolvedValueOnce(createEmptyStream())
      .mockImplementation(openStream);
    const { started } = await startGoal();
    session.startCronScheduler();
    await vi.waitFor(() => expect(scheduler.start).toHaveBeenCalled());

    scheduler.fire('cron work');
    await settle();
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    first.open();

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
    });
    expect(sent(1)).toContain('cron work');
    expect(sent(1)).not.toContain(CONTINUE);
    expect(sentPermit(1)).toEqual(started[1]);
    expect(sentPermit(2)).toEqual(started[2]);
  });

  it('runs cron next when it fires during a background result that took a Goal turn', async () => {
    // ACP serializes automatic drains on one FIFO history lock.
    let historyTail: Promise<unknown> = Promise.resolve();
    const runExclusive = <T>(operation: () => Promise<T>) => {
      const turn = historyTail.then(operation);
      historyTail = turn.catch(() => undefined);
      return turn;
    };
    const scheduler = mockCronScheduler();
    const first = gate();
    const notification = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(first.promise))
      .mockResolvedValueOnce(gatedStream(notification.promise))
      .mockResolvedValueOnce(createEmptyStream())
      .mockImplementation(openStream);
    const { started } = await startGoal(runExclusive);
    session.startCronScheduler();
    await vi.waitFor(() => expect(scheduler.start).toHaveBeenCalled());

    notify();
    first.open();
    await vi.waitFor(() => expect(chatSends()).toHaveLength(2));
    expect(sent(1)).toContain('background result');
    expect(sentPermit(1)).toEqual(started[1]);

    scheduler.fire('cron after background result');
    notification.open();
    await vi.waitFor(() => expect(chatSends()).toHaveLength(4));
    expect(sent(2)).toContain('cron after background result');
    expect(sentPermit(2)).toEqual(started[2]);
    expect(sent(3)).toContain(CONTINUE);
    expect(sentPermit(3)).toEqual(started[3]);
  });

  it("runs a cron that fires while the session wakes as the Goal's next turn", async () => {
    // ACP serializes automatic drains on one FIFO history lock.
    let historyTail: Promise<unknown> = Promise.resolve();
    const runExclusive = <T>(operation: () => Promise<T>) => {
      const turn = historyTail.then(operation);
      historyTail = turn.catch(() => undefined);
      return turn;
    };
    const scheduler = mockCronScheduler();
    const first = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(first.promise))
      .mockResolvedValueOnce(createEmptyStream())
      .mockImplementation(openStream);
    const { started } = await startGoal(runExclusive);
    session.startCronScheduler();
    await vi.waitFor(() => expect(scheduler.start).toHaveBeenCalled());
    // The next turn's drain reads the transcript to wake a hibernated session.
    const wake = gate();
    const ensureHydrated = vi
      .spyOn(session.hibernation, 'ensureHydrated')
      .mockImplementationOnce(() => wake.promise);
    first.open();
    await vi.waitFor(() => expect(ensureHydrated).toHaveBeenCalled());

    scheduler.fire('cron during wake');
    await settle();
    expect(chatSends()).toHaveLength(1);
    wake.open();

    await vi.waitFor(() => expect(chatSends()).toHaveLength(3));
    expect(sent(1)).toContain('cron during wake');
    expect(sentPermit(1)).toEqual(started[1]);
    expect(sent(2)).toContain(CONTINUE);
    expect(sentPermit(2)).toEqual(started[2]);
  });

  it('keeps nested tool approvals on the cron turn when it takes a Goal permit', async () => {
    const scheduler = mockCronScheduler();
    const events = new core.AgentEventEmitter();
    const approval = gate();
    const respond = vi.fn(async () => approval.open());
    const execute = vi.fn(async () => {
      events.emit(core.AgentEventType.TOOL_WAITING_APPROVAL, {
        subagentId: 'agent-1',
        round: 1,
        callId: 'nested-tool',
        name: core.ToolNames.SHELL,
        description: 'Run nested tool',
        args: {},
        confirmationDetails: {
          type: 'info',
          title: 'Run nested tool',
          prompt: 'Allow this tool?',
        },
        respond,
        timestamp: Date.now(),
      });
      await approval.promise;
      return { llmContent: 'ok', returnDisplay: 'ok' };
    });
    mockToolRegistry.getTool.mockReturnValue({
      name: core.ToolNames.AGENT,
      kind: core.Kind.Other,
      build: () => ({
        eventEmitter: events,
        params: {},
        getDefaultPermission: async () => 'allow',
        getDescription: () => 'agent',
        toolLocations: () => [],
        execute,
      }),
    });
    const first = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(first.promise))
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                { id: 'agent-call', name: core.ToolNames.AGENT, args: {} },
              ],
            },
          },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream())
      .mockImplementation(openStream);
    const { started } = await startGoal();
    session.startCronScheduler();
    await vi.waitFor(() => expect(scheduler.start).toHaveBeenCalled());
    scheduler.fire('run a foreground agent');
    first.open();

    await vi.waitFor(() =>
      expect(mockClient.requestPermission).toHaveBeenCalledOnce(),
    );
    const [request] = vi.mocked(mockClient.requestPermission).mock.calls[0];
    expect(request.toolCall.toolCallId).toBe('nested-tool');
    expect(request._meta?.['goalTurnId']).toBeUndefined();
    expect(sentPermit(1)).toEqual(started[1]);
    await vi.waitFor(() =>
      expect(respond).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.ProceedOnce,
        expect.any(Object),
      ),
    );
  });

  it('pauses the Goal when a background result running as its turn is cancelled', async () => {
    const first = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(first.promise))
      .mockImplementation(openStream);
    const { runtime, started } = await startGoal();
    notify();
    first.open();
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
    });
    expect(sent(1)).toContain('background result');
    expect(sentPermit(1)).toEqual(started[1]);

    await session.cancelPendingPrompt();
    await vi.waitFor(() => {
      expect(runtime.getSnapshot().goal?.status).toBe('paused');
    });
    expect(runtime.getSnapshot().goal?.lastReason).toBe(
      core.GOAL_PAUSE_REASON_USER_INTERRUPT,
    );
    await settle();
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
  });

  it('releases the permit when a prompt arrives during regular Goal turn startup', async () => {
    const firstResponse = gate();
    const secondStart = gate();
    const sendStart = gate();
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(gatedStream(firstResponse.promise))
      .mockResolvedValueOnce(createEmptyStream())
      .mockImplementation(openStream);
    let goalStarts = 0;
    const extMethod = vi.mocked(mockClient.extMethod);
    const answer = extMethod.getMockImplementation()!;
    extMethod.mockImplementation(async (method, params) => {
      if (method === '_qwencode/start_turn' && params?.['source'] === 'goal') {
        goalStarts++;
        if (goalStarts === 2) {
          secondStart.open();
          await sendStart.promise;
        }
        return { accepted: true };
      }
      return answer(method, params);
    });

    const { runtime, started } = await startGoal();
    const beginTurn = vi.spyOn(runtime, 'beginTurn');
    firstResponse.open();
    await secondStart.promise;
    const turnKey = `goal-runtime:${started[1].turnId}`;
    expect(runtime.permitForTurn(turnKey)).toEqual(started[1]);

    const prompt = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'user input' }],
    });
    try {
      await vi.waitFor(() =>
        expect(beginTurn).toHaveBeenCalledWith(
          expect.stringMatching(/^goal-user:/),
        ),
      );
    } finally {
      sendStart.open();
    }
    await prompt;

    await vi.waitFor(() =>
      expect(runtime.permitForTurn(turnKey)).toBeUndefined(),
    );
  });

  it.each([
    ['ends', false],
    ['throws the abort reason', true],
  ])(
    "hands a background result's Goal turn to a new prompt without pausing when its aborted response %s",
    async (_ending, throwOnAbort) => {
      const first = gate();
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(gatedStream(first.promise))
        .mockImplementationOnce(abortedResponse(throwOnAbort))
        .mockResolvedValueOnce(createEmptyStream())
        .mockImplementation(openStream);
      const { runtime, started } = await startGoal();
      const finish = vi.spyOn(runtime, 'finishTurn');
      notify();
      first.open();
      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });
      expect(sent(1)).toContain('background result');
      expect(sentPermit(1)).toEqual(started[1]);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'user input' }],
      });

      expect(sentSignal(1).reason).toBe('qwen:new-prompt');
      expect(finish).toHaveBeenCalledWith(started[1]);
      expect(sent(2)).toContain('user input');
      expect(sentPermit(2)).toBeDefined();
      expect(started).not.toContainEqual(sentPermit(2));
      expect(runtime.getSnapshot().goal?.status).toBe('active');
    },
  );

  it('keeps a background result waiting while an active Goal has no turn queued, until the Goal stops', async () => {
    mockGoalRuntime.getSnapshot.mockReturnValue(activeGoal('idle'));
    const onGoalState = mockGoalRuntime.subscribe.mock.calls.at(-1)?.at(0) as (
      snapshot: core.GoalSnapshotV2,
    ) => void;
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());

    notify();
    await settle();
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();

    const paused = activeGoal('idle');
    paused.goal!.status = 'paused';
    mockGoalRuntime.getSnapshot.mockReturnValue(paused);
    onGoalState(paused);

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    });
    expect(sent(0)).toContain('background result');
    expect(sentPermit(0)).toBeUndefined();
  });

  describe('a background result started before the Goal', () => {
    const permit: core.GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'turn-after-notification',
    };

    /** Runs a result, then queues a Goal turn behind it. */
    async function queueGoalTurnBehindNotification(result: Promise<void>) {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(gatedStream(result))
        .mockResolvedValueOnce(createEmptyStream());
      notify();
      await vi.waitFor(() => {
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      });
      mockGoalRuntime.getSnapshot.mockReturnValue(activeGoal());
      mockGoalRuntime.permitForTurn.mockReturnValue(permit);
      await boundGoalHost!.startGoalTurn({
        permit,
        continuationContext: 'check weather',
      });
      await settle();
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    }

    it('drains a queued Goal turn after the result settles', async () => {
      const result = gate();
      await queueGoalTurnBehindNotification(result.promise);

      result.open();
      await vi.waitFor(() => {
        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
      });
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(sent(1)).toContain(CONTINUE);
      expect(chatSends()[1]?.[4]).toMatchObject({
        isSessionTurn: true,
        retractToolCallsOnRetry: true,
      });
      expect(sentPermit(1)).toEqual(permit);
    });

    it('pauses a Goal turn queued behind a cancelled result', async () => {
      const result = gate();
      await queueGoalTurnBehindNotification(result.promise);

      await session.cancelPendingPrompt();
      result.open();
      await settle();

      expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
        action: 'pause',
        expectedGoalId: permit.goalId,
        expectedRevision: permit.revision,
        reason: core.GOAL_PAUSE_REASON_USER_INTERRUPT,
      });
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
    });
  });
});
