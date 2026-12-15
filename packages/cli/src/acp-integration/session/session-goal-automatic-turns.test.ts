/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  session,
  currentModel,
  mockBackgroundTaskRegistry,
  mockChatRecordingService,
  mockToolRegistry,
  mockGoalRuntime,
  boundGoalHost,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

import {
  ApprovalMode,
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  Kind,
  StreamEventType,
  type GoalSnapshotV2,
  type GoalTurnPermit,
} from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import {
  GetGoalTool,
  UpdateGoalTool,
} from '@qwen-code/qwen-code-core/goals/goal-tools.js';

function activeGoalSnapshot(
  activity: GoalSnapshotV2['activity'] = 'idle',
  status: 'active' | 'paused' = 'active',
): GoalSnapshotV2 {
  return {
    v: 2,
    activity,
    goal: {
      goalId: 'goal-1',
      revision: 1,
      objective: 'check weather',
      status,
      evidenceCursor: { recordId: 'cursor-1' },
      turnCount: 0,
      activeTimeMs: 0,
      tokensUsed: 0,
      createdAt: 1234,
      updatedAt: 1234,
    },
  };
}

function getNotificationCallback() {
  return mockBackgroundTaskRegistry.setNotificationCallback.mock
    .calls[0]?.[0] as (
    displayText: string,
    modelText: string,
    meta: { agentId: string; status: string },
  ) => void;
}

async function setupCronScheduler() {
  let fireCron!: (job: { prompt: string; cronExpr: string }) => void;
  const scheduler = {
    hasPendingWork: true,
    enableDurable: vi.fn().mockResolvedValue(undefined),
    start: vi.fn(
      (callback: (job: { prompt: string; cronExpr: string }) => void) => {
        fireCron = callback;
      },
    ),
    stop: vi.fn(),
    list: vi.fn().mockReturnValue([]),
    getExitSummary: vi.fn().mockReturnValue(undefined),
  };
  mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
  mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
  session.startCronScheduler();
  await vi.waitFor(() => expect(scheduler.start).toHaveBeenCalled());
  return fireCron;
}

function emittedTexts(): string[] {
  return vi.mocked(mockClient.sessionUpdate).mock.calls.flatMap(([payload]) => {
    const update = payload.update as { content?: { text?: string } };
    return update?.content?.text ? [update.content.text] : [];
  });
}

function requestText(callIndex: number): string {
  const req = vi.mocked(mockChat.sendMessageStream).mock.calls[
    callIndex
  ]?.[1] as
    | { message?: Array<{ text?: string }> | { text?: string } }
    | undefined;
  const parts = Array.isArray(req?.message)
    ? req.message
    : req?.message
      ? [req.message]
      : [];
  return parts.map((p) => p.text ?? '').join('\n');
}

describe('Session automatic turns while a Goal is active on the shared loop', () => {
  setupSessionTests();

  it('holds a background notification while a Goal is active between turns and runs it under the next Goal turn permit without marking the continuation delivered', async () => {
    const permit1: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-1',
    };
    const permit2: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-2',
    };
    let currentPermit: GoalTurnPermit | undefined;
    mockGoalRuntime.getSnapshot.mockImplementation(() =>
      activeGoalSnapshot(currentPermit ? 'running' : 'idle'),
    );
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      currentPermit && turnKey === `goal-runtime:${currentPermit.turnId}`
        ? currentPermit
        : undefined,
    );
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: StreamEventType.CHUNK,
            value: {
              candidates: [
                { content: { parts: [{ text: 'Noted background result.' }] } },
              ],
            },
          },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream());

    getNotificationCallback()(
      'Background task completed.',
      '<task-notification>background result payload</task-notification>',
      { agentId: 'agent-1', status: 'completed' },
    );

    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    expect(emittedTexts().some((t) => t.includes('[notification error]'))).toBe(
      false,
    );

    currentPermit = permit1;
    await boundGoalHost!.startGoalTurn({
      permit: permit1,
      continuationContext: 'check weather',
    });

    await vi.waitFor(() => {
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit1);
    });
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    expect(mockChat.sendMessageStream).toHaveBeenNthCalledWith(
      1,
      currentModel,
      expect.any(Object),
      expect.any(String),
      permit1,
      expect.objectContaining({ retractToolCallsOnRetry: true }),
    );
    expect(requestText(0)).toContain('background result payload');
    expect(mockGoalRuntime.markTurnDelivered).not.toHaveBeenCalled();
    expect(emittedTexts().some((t) => t.includes('[notification error]'))).toBe(
      false,
    );

    // Next Goal continuation runs normally and marks itself delivered.
    currentPermit = permit2;
    await boundGoalHost!.startGoalTurn({
      permit: permit2,
      continuationContext: 'check weather',
    });
    await vi.waitFor(() => {
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit2);
    });
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(mockGoalRuntime.markTurnDelivered).toHaveBeenCalledWith(
      `goal-runtime:${permit2.turnId}`,
    );
  });

  it('holds a cron fire while a Goal is active between turns and delivers it under the next Goal turn permit', async () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-cron',
    };
    let currentPermit: GoalTurnPermit | undefined = undefined;
    mockGoalRuntime.getSnapshot.mockImplementation(() =>
      activeGoalSnapshot(currentPermit ? 'running' : 'idle'),
    );
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      currentPermit && turnKey === `goal-runtime:${currentPermit.turnId}`
        ? currentPermit
        : undefined,
    );
    mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
      createStreamWithChunks([
        {
          type: StreamEventType.CHUNK,
          value: {
            candidates: [{ content: { parts: [{ text: 'Cron answered.' }] } }],
          },
        },
      ]),
    );

    const fireCron = await setupCronScheduler();
    fireCron({ prompt: 'check the build', cronExpr: '* * * * *' });

    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    expect(emittedTexts().some((t) => t.includes('[cron error]'))).toBe(false);
    expect(emittedTexts().some((t) => t.includes('check the build'))).toBe(
      false,
    );

    currentPermit = permit;
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'check weather',
    });

    await vi.waitFor(() => {
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
    });
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    expect(mockChat.sendMessageStream).toHaveBeenNthCalledWith(
      1,
      currentModel,
      expect.any(Object),
      expect.any(String),
      permit,
      expect.objectContaining({ retractToolCallsOnRetry: true }),
    );
    expect(requestText(0)).toContain('check the build');
    expect(mockGoalRuntime.markTurnDelivered).not.toHaveBeenCalled();
    expect(emittedTexts().some((t) => t.includes('[cron error]'))).toBe(false);
  });

  it('keeps the claimed Goal permit across ToolResult follow-up rounds of a notification turn', async () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-tool-notif',
    };
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    const execute = vi
      .fn()
      .mockResolvedValue({ llmContent: 'file content', returnDisplay: 'ok' });
    mockToolRegistry.getTool.mockImplementation((name: string) => ({
      name,
      displayName: name,
      kind: Kind.Read,
      schema: { name, description: name, parameters: {} },
      validateToolParams: vi.fn().mockReturnValue(null),
      getDefaultPermission: vi.fn().mockResolvedValue('allow'),
      getDescription: vi.fn().mockReturnValue(name),
      toolLocations: vi.fn().mockReturnValue([]),
      // Both invocation builders call `tool.build(...)`, so without it the
      // call throws and the follow-up round carries a build error instead of
      // this tool's result — the retention this case names never happens.
      build: vi.fn().mockReturnValue({
        params: {},
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: name,
          prompt: name,
          onConfirm: vi.fn(),
        }),
        getDescription: vi.fn().mockReturnValue(name),
        toolLocations: vi.fn().mockReturnValue([]),
        execute,
      }),
      execute,
    }));
    mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot('running'));
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      turnKey === `goal-runtime:${permit.turnId}` ? permit : undefined,
    );
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: StreamEventType.CHUNK,
            value: {
              functionCalls: [{ id: 'call-1', name: 'read_file', args: {} }],
            },
          },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream());

    getNotificationCallback()(
      'Background task completed.',
      'check tool under goal permit',
      { agentId: 'agent-tool', status: 'completed' },
    );
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'check weather',
    });

    await vi.waitFor(() => {
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
    });
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(mockChat.sendMessageStream).toHaveBeenNthCalledWith(
      1,
      currentModel,
      expect.any(Object),
      expect.any(String),
      permit,
      expect.any(Object),
    );
    expect(mockChat.sendMessageStream).toHaveBeenNthCalledWith(
      2,
      currentModel,
      expect.any(Object),
      expect.any(String),
      permit,
      expect.any(Object),
    );
    expect(emittedTexts().some((t) => t.includes('[notification error]'))).toBe(
      false,
    );
  });

  it('wakes held notifications and cron turns when the Goal stops owning the model', async () => {
    let snapshot: GoalSnapshotV2 = activeGoalSnapshot('idle', 'active');
    mockGoalRuntime.getSnapshot.mockImplementation(() => snapshot);
    const subscriber = mockGoalRuntime.subscribe.mock.calls[0]?.[0] as (
      next: GoalSnapshotV2,
      cause?: string,
    ) => void;
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(createEmptyStream())
      .mockResolvedValueOnce(createEmptyStream());

    const fireCron = await setupCronScheduler();
    getNotificationCallback()(
      'Background task completed.',
      'held notification payload',
      { agentId: 'agent-held', status: 'completed' },
    );
    fireCron({ prompt: 'held cron prompt', cronExpr: '* * * * *' });

    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();

    snapshot = activeGoalSnapshot('idle', 'paused');
    subscriber(snapshot, 'pause');

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
    });
    const sentTexts = [requestText(0), requestText(1)];
    expect(sentTexts.some((t) => t.includes('held notification payload'))).toBe(
      true,
    );
    expect(sentTexts.some((t) => t.includes('held cron prompt'))).toBe(true);
  });

  it('delivers multiple queued notifications one per Goal turn permit without sending unpermitted turns', async () => {
    const permit1: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-multi-1',
    };
    const permit2: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-multi-2',
    };
    let currentPermit: GoalTurnPermit | undefined;
    mockGoalRuntime.getSnapshot.mockImplementation(() =>
      activeGoalSnapshot(currentPermit ? 'running' : 'idle'),
    );
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      currentPermit && turnKey === `goal-runtime:${currentPermit.turnId}`
        ? currentPermit
        : undefined,
    );
    mockGoalRuntime.finishTurn.mockImplementation(
      async (permit: GoalTurnPermit) => {
        if (currentPermit?.turnId === permit.turnId) {
          currentPermit = undefined;
        }
      },
    );
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(createEmptyStream())
      .mockResolvedValueOnce(createEmptyStream());

    const notify = getNotificationCallback();
    notify('First done.', 'first payload', {
      agentId: 'agent-1',
      status: 'completed',
    });
    notify('Second done.', 'second payload', {
      agentId: 'agent-2',
      status: 'completed',
    });

    currentPermit = permit1;
    await boundGoalHost!.startGoalTurn({
      permit: permit1,
      continuationContext: 'check weather',
    });

    await vi.waitFor(() => {
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit1);
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    expect(requestText(0)).toContain('first payload');
    expect(emittedTexts().some((t) => t.includes('[notification error]'))).toBe(
      false,
    );

    currentPermit = permit2;
    await boundGoalHost!.startGoalTurn({
      permit: permit2,
      continuationContext: 'check weather',
    });

    await vi.waitFor(() => {
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit2);
    });
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(requestText(1)).toContain('second payload');
  });

  it('pauses the Goal when cancelPendingPrompt cancels a notification running under a claimed Goal permit', async () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-cancel-notif',
    };
    let snapshot: GoalSnapshotV2 = activeGoalSnapshot('running', 'active');
    mockGoalRuntime.getSnapshot.mockImplementation(() => snapshot);
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      snapshot.goal?.status === 'active' &&
      turnKey === `goal-runtime:${permit.turnId}`
        ? permit
        : undefined,
    );
    mockGoalRuntime.dispatch.mockImplementation(
      async (req: { action: string }) => {
        if (req.action === 'pause') {
          snapshot = activeGoalSnapshot('idle', 'paused');
        }
        return { snapshot };
      },
    );

    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
      (async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] },
        };
        await gate;
      })(),
    );

    getNotificationCallback()('Background task completed.', 'cancel me', {
      agentId: 'agent-cancel',
      status: 'completed',
    });
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'check weather',
    });
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    });

    await session.cancelPendingPrompt();
    releaseStream();

    await vi.waitFor(() => {
      expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
        action: 'pause',
        expectedGoalId: permit.goalId,
        expectedRevision: permit.revision,
        reason: GOAL_PAUSE_REASON_USER_INTERRUPT,
      });
    });
    expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
  });

  it('hands off cleanly without pausing the Goal when a user prompt preempts a notification running under a claimed Goal permit', async () => {
    const notifPermit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-preempt-notif',
    };
    const userPermit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-user-after-preempt',
    };
    let activeKey: string | undefined = `goal-runtime:${notifPermit.turnId}`;
    let activePermit: GoalTurnPermit | undefined = notifPermit;
    let queuedUserKey: string | undefined;
    const listeners = new Set<() => void>();
    const notifyListeners = () => {
      for (const listener of listeners) listener();
    };

    mockGoalRuntime.getSnapshot.mockImplementation(() =>
      activeGoalSnapshot(activePermit ? 'running' : 'idle', 'active'),
    );
    mockGoalRuntime.subscribe.mockImplementation((listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      turnKey === activeKey ? activePermit : undefined,
    );
    mockGoalRuntime.beginTurn.mockImplementation((turnKey: string) => {
      if (!activePermit) {
        activeKey = turnKey;
        activePermit = userPermit;
        notifyListeners();
        return userPermit;
      }
      queuedUserKey = turnKey;
      return undefined;
    });
    const promoteQueued = () => {
      if (queuedUserKey) {
        activeKey = queuedUserKey;
        activePermit = userPermit;
        queuedUserKey = undefined;
      } else {
        activeKey = undefined;
        activePermit = undefined;
      }
      notifyListeners();
    };
    mockGoalRuntime.finishTurn.mockImplementation(async () => {
      promoteQueued();
    });
    mockGoalRuntime.releaseTurn.mockImplementation(async () => {
      promoteQueued();
      return true;
    });

    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        (async function* () {
          yield {
            type: StreamEventType.CHUNK,
            value: { candidates: [{ content: { parts: [{ text: 'part' }] } }] },
          };
          await gate;
        })(),
      )
      .mockResolvedValueOnce(createEmptyStream());

    getNotificationCallback()('Background task completed.', 'preempt me', {
      agentId: 'agent-preempt',
      status: 'completed',
    });
    await boundGoalHost!.startGoalTurn({
      permit: notifPermit,
      continuationContext: 'check weather',
    });
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    });

    const promptPromise = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'user follow-up' }],
    });
    releaseStream();

    const response = await promptPromise;
    expect(response.stopReason).toBe('end_turn');
    expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
    expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(notifPermit);
    expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(userPermit);
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
  });

  it('pauses the Goal when cancelPendingPrompt cancels a cron turn running under a claimed Goal permit', async () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-cancel-cron',
    };
    let snapshot: GoalSnapshotV2 = activeGoalSnapshot('running', 'active');
    mockGoalRuntime.getSnapshot.mockImplementation(() => snapshot);
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      snapshot.goal?.status === 'active' &&
      turnKey === `goal-runtime:${permit.turnId}`
        ? permit
        : undefined,
    );
    mockGoalRuntime.dispatch.mockImplementation(
      async (req: { action: string }) => {
        if (req.action === 'pause') {
          snapshot = activeGoalSnapshot('idle', 'paused');
        }
        return { snapshot };
      },
    );

    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
      (async function* () {
        yield {
          type: StreamEventType.CHUNK,
          value: { candidates: [{ content: { parts: [{ text: 'cron' }] } }] },
        };
        await gate;
      })(),
    );

    const fireCron = await setupCronScheduler();
    fireCron({ prompt: 'cancelable cron task', cronExpr: '* * * * *' });
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'check weather',
    });
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    });

    await session.cancelPendingPrompt();
    releaseStream();

    await vi.waitFor(() => {
      expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
        action: 'pause',
        expectedGoalId: permit.goalId,
        expectedRevision: permit.revision,
        reason: GOAL_PAUSE_REASON_USER_INTERRUPT,
      });
    });
    expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
  });

  it('attempts a queued Goal continuation when the priority cron drain is refused admission', async () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-cron-refused',
    };
    mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot('idle'));
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      turnKey === `goal-runtime:${permit.turnId}` ? permit : undefined,
    );
    mockConfig.assertCanStartTurn = vi
      .fn()
      .mockRejectedValue(new Error('chat recording write barrier latched'));
    const fireCron = await setupCronScheduler();
    fireCron({ prompt: 'blocked cron', cronExpr: '* * * * *' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();

    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'check weather',
    });

    await vi.waitFor(() => {
      expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(
        `goal-runtime:${permit.turnId}`,
      );
    });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
  });

  it('disarms a deferred cron admission retry when the user presses Stop', async () => {
    // No Goal: the deferral is Goal-independent, and an active Goal would hold
    // the cron drain before it ever reached admission.
    mockGoalRuntime.getSnapshot.mockReturnValue({
      v: 2,
      activity: 'idle',
      goal: undefined,
    });
    mockConfig.assertCanStartTurn = vi
      .fn()
      .mockRejectedValue(new Error('chat recording write barrier latched'));
    const fireCron = await setupCronScheduler();
    // Only the backoff timer is faked: the drain itself settles on real
    // immediates, which `advanceTimersByTimeAsync` would never run.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireCron({ prompt: 'blocked cron', cronExpr: '* * * * *' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Admission recovers inside the retry window, so a timer left armed by
      // the Stop is now able to start a model turn on the retained tick.
      mockConfig.assertCanStartTurn = vi.fn().mockResolvedValue(undefined);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await expect(session.cancelPendingPrompt()).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(2000);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps admitting later cron jobs after one job exhausts its retry ladder', async () => {
    mockGoalRuntime.getSnapshot.mockReturnValue({
      v: 2,
      activity: 'idle',
      goal: undefined,
    });
    mockConfig.assertCanStartTurn = vi
      .fn()
      .mockRejectedValue(new Error('chat recording write barrier latched'));
    const fireCron = await setupCronScheduler();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireCron({ prompt: 'blocked cron', cronExpr: '* * * * *' });
      // 1s + 2s + 4s: the fourth refusal exhausts the ladder.
      for (const ms of [1000, 2000, 4000]) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(ms);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(
        emittedTexts().some((t) => t.includes('Cron prompt retained')),
      ).toBe(true);

      mockConfig.assertCanStartTurn = vi.fn().mockResolvedValue(undefined);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      fireCron({ prompt: 'later cron job', cronExpr: '* * * * *' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      // The drain only reaches admission when `#nextCronQueueIndex()` still
      // finds an admissible item, so a whole-queue park shows up as zero.
      expect(mockConfig.assertCanStartTurn).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a cancelled cron tick still awaiting loop.md resolution instead of re-queueing it', async () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-cancel-before-lease',
    };
    let snapshot: GoalSnapshotV2 = activeGoalSnapshot('idle');
    mockGoalRuntime.getSnapshot.mockImplementation(() => snapshot);
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      turnKey === `goal-runtime:${permit.turnId}` ? permit : undefined,
    );
    const subscriber = mockGoalRuntime.subscribe.mock.calls[0]?.[0] as (
      next: GoalSnapshotV2,
      cause?: string,
    ) => void;
    let releaseResolve!: (value: unknown) => void;
    const pendingResolve = new Promise((resolve) => {
      releaseResolve = resolve;
    });
    const resolveSpy = vi
      .spyOn(core.LoopTickResolver.prototype, 'resolve')
      .mockReturnValue(pendingResolve as never);
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());

    const fireCron = await setupCronScheduler();
    fireCron({ prompt: '<<loop.md>>', cronExpr: '* * * * *' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'check weather',
    });
    await vi.waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledTimes(1);
    });

    await session.cancelPendingPrompt();
    releaseResolve({
      modelText: 'loop tasks from loop.md',
      full: true,
      sourceLabel: 'project loop.md',
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    snapshot = activeGoalSnapshot('idle', 'paused');
    subscriber(snapshot, 'pause');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    expect(emittedTexts().some((t) => t.includes('Loop tick'))).toBe(false);
    expect(emittedTexts().some((t) => t.includes('loop tasks'))).toBe(false);
  });

  it('does not lend the leased Goal permit to goal tools in an automatic turn', async () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-automatic-authority',
    };
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot('running'));
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      turnKey === `goal-runtime:${permit.turnId}` ? permit : undefined,
    );
    const goalRuntimeWithTools = mockGoalRuntime as unknown as {
      getGoalForWorker: ReturnType<typeof vi.fn>;
      getSnapshotForPermit: ReturnType<typeof vi.fn>;
      recordTerminalProposal: ReturnType<typeof vi.fn>;
    };
    goalRuntimeWithTools.getGoalForWorker = vi.fn().mockResolvedValue({
      goalId: 'goal-1',
      revision: 1,
      objective: 'check weather',
      evidenceCursor: { recordId: 'cursor-1' },
    });
    goalRuntimeWithTools.getSnapshotForPermit = vi
      .fn()
      .mockReturnValue(activeGoalSnapshot('running'));
    goalRuntimeWithTools.recordTerminalProposal = vi.fn().mockReturnValue({
      recorded: true,
      readyForVerification: true,
    });
    mockToolRegistry.getTool.mockImplementation((name: string) => {
      if (name === 'get_goal') return new GetGoalTool(mockConfig);
      if (name === 'update_goal') return new UpdateGoalTool(mockConfig);
      return undefined;
    });
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: StreamEventType.CHUNK,
            value: {
              functionCalls: [
                { id: 'call-get-goal', name: 'get_goal', args: {} },
                {
                  id: 'call-update-goal',
                  name: 'update_goal',
                  args: {
                    status: 'complete',
                    reason: 'background finished it',
                  },
                },
              ],
            },
          },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream());

    getNotificationCallback()(
      'Background task completed.',
      'background result',
      {
        agentId: 'agent-goal-tools',
        status: 'completed',
      },
    );
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'check weather',
    });

    await vi.waitFor(() => {
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
    });
    expect(goalRuntimeWithTools.recordTerminalProposal).not.toHaveBeenCalled();
    expect(goalRuntimeWithTools.getGoalForWorker).not.toHaveBeenCalled();
    const recorded = JSON.stringify(
      mockChatRecordingService.recordToolResult.mock.calls,
    );
    expect(recorded).toContain('\\"active\\":false');
    expect(recorded).not.toContain('check weather');
  });

  it('does not attach _meta.goalTurnId to permission requests from a cron turn running under a claimed Goal permit', async () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 1,
      turnId: 'goal-turn-cron-perm',
    };
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.DEFAULT);
    const execute = vi
      .fn()
      .mockResolvedValue({ llmContent: 'edited', returnDisplay: 'ok' });
    mockToolRegistry.getTool.mockImplementation((name: string) => ({
      name,
      displayName: name,
      kind: Kind.Edit,
      build: vi.fn().mockReturnValue({
        params: {},
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'info',
          title: 'Edit file',
          prompt: 'Edit file?',
          onConfirm: vi.fn(),
        }),
        getDescription: vi.fn().mockReturnValue(name),
        toolLocations: vi.fn().mockReturnValue([]),
        execute,
      }),
    }));
    mockClient.requestPermission = vi.fn().mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot('running'));
    mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
      turnKey === `goal-runtime:${permit.turnId}` ? permit : undefined,
    );
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: StreamEventType.CHUNK,
            value: {
              functionCalls: [{ id: 'call-edit', name: 'edit_file', args: {} }],
            },
          },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream());

    const fireCron = await setupCronScheduler();
    fireCron({ prompt: 'run edit under goal', cronExpr: '* * * * *' });
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'check weather',
    });

    await vi.waitFor(() => {
      expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
    });
    expect(mockClient.requestPermission).toHaveBeenCalledTimes(1);
    const permReq = vi.mocked(mockClient.requestPermission).mock
      .calls[0]?.[0] as {
      _meta?: Record<string, unknown>;
    };
    expect(permReq._meta?.['goalTurnId']).toBeUndefined();
  });
});
