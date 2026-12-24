/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@qwen-code/qwen-code-core';
import {
  boundGoalHost,
  countChatPushes,
  createEmptyStream,
  createFailingStream,
  createStreamWithChunks,
  mockBackgroundShellRegistry,
  mockChat,
  mockClient,
  mockConfig,
  mockGoalRuntime,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

const target = { channelName: 'dingtalk', type: 'chat', id: 'chat-1' };
const interim = {
  sessionId: 'test-session-id',
  deliveryId: 'task-1:2000',
  source: 'scheduled',
  target,
  text: 'Waiting for the batch.',
  taskId: 'task-1',
  firedAt: 2_000,
  stage: 'interim',
};
const final = {
  ...interim,
  deliveryId: 'task-1:2000:final',
  text: '72 rows verified.',
  stage: 'final',
};

type Fire = Record<string, unknown>;

function say(text: string) {
  return createStreamWithChunks([
    {
      type: core.StreamEventType.CHUNK,
      value: {
        candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
        usageMetadata: { totalTokenCount: 10, promptTokenCount: 5 },
      },
    },
  ]);
}

describe('Session scheduled delivery follow-up', () => {
  setupSessionTests();

  let fire: (job: Fire) => void;
  let send: ReturnType<typeof vi.fn>;
  let scheduler: Record<string, unknown>;
  let shells: Array<
    Record<'id' | 'status' | 'description', string> & {
      todoWorkChainId?: string;
    }
  >;

  const delivered = () =>
    vi
      .mocked(mockClient.extMethod)
      .mock.calls.filter(
        ([method]) => method === 'qwen/control/channel-delivery',
      )
      .map(([, params]) => params);

  /** The chain that work started by the latest automatic turn belongs to. */
  const cronChain = () =>
    vi
      .mocked(mockConfig.startAutomaticActiveTodoWorkChain)
      .mock.calls.map(([promptId]) => promptId)
      .find((promptId) => promptId.includes('########cron'))!;

  const finishShell = (id: string) => {
    const shell = shells.find((entry) => entry.id === id)!;
    shell.status = 'completed';
    mockBackgroundShellRegistry.setStatusChangeCallback.mock.calls[0]![0]();
    mockBackgroundShellRegistry.setNotificationCallback.mock.calls[0]![0](
      `Background shell "${id}" completed.`,
      '<task-notification><kind>shell</kind></task-notification>',
      {
        shellId: id,
        status: 'completed',
        todoWorkChainId: shell.todoWorkChainId,
      },
    );
  };

  const idle = () =>
    vi.waitFor(() => {
      expect(session.isTurnIdle()).toBe(true);
    });

  /** Starts the scheduler, then fires the task; its turn starts the shells. */
  const runTask = async (shellIds: string[], reply: string) => {
    send.mockImplementationOnce(async () => {
      shells = shellIds.map((id) => ({
        id,
        status: 'running',
        description: id,
        todoWorkChainId: cronChain(),
      }));
      return say(reply);
    });
    fire({
      id: 'task-1',
      prompt: 'scheduled prompt',
      cronExpr: '* * * * *',
      lastFiredAt: 2_000,
      delivery: { kind: 'channel', target },
    });
    await vi.waitFor(() => expect(delivered()).toHaveLength(1));
    await idle();
  };

  beforeEach(async () => {
    shells = [];
    mockBackgroundShellRegistry.getAll.mockImplementation(() => shells);
    scheduler = {
      size: 1,
      hasPendingWork: true,
      pendingWakeupWorkChainId: undefined,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn((callback: (job: Fire) => void) => {
        fire = callback;
      }),
      stop: vi.fn(),
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    send = vi.fn().mockResolvedValueOnce(createEmptyStream());
    mockChat.sendMessageStream = send;
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start scheduler' }],
    });
    await vi.waitFor(() => expect(scheduler['start']).toHaveBeenCalled());
  });

  it('delivers the report written after the background work finished', async () => {
    await runTask(['batch'], 'Waiting for the batch.');
    expect(delivered()).toEqual([interim]);

    send.mockResolvedValueOnce(say('72 rows verified.'));
    finishShell('batch');
    await vi.waitFor(() => expect(delivered()).toEqual([interim, final]));
  });

  it('waits for all of the work and keeps the report a later reply follows', async () => {
    await runTask(['first', 'second'], 'Waiting for the batch.');

    send
      .mockResolvedValueOnce(say('72 rows verified.'))
      .mockResolvedValueOnce(say('Timer stopped, nothing left to do.'));
    finishShell('first');
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    await idle();
    expect(delivered()).toEqual([interim]);

    finishShell('second');
    await vi.waitFor(() =>
      expect(delivered()).toEqual([
        interim,
        {
          ...final,
          text: '72 rows verified.\n\nTimer stopped, nothing left to do.',
          lastReplyStart: '72 rows verified.\n\n'.length,
        },
      ]),
    );
  });

  it('counts a loop wakeup the run armed as its work', async () => {
    send.mockImplementationOnce(async () => {
      scheduler['pendingWakeupWorkChainId'] = cronChain();
      return say('Waiting for the batch.');
    });
    fire({
      id: 'task-1',
      prompt: 'scheduled prompt',
      cronExpr: '* * * * *',
      lastFiredAt: 2_000,
      delivery: { kind: 'channel', target },
    });
    await vi.waitFor(() => expect(delivered()).toEqual([interim]));
    await idle();

    send.mockResolvedValueOnce(say('72 rows verified.'));
    const todoWorkChainId = scheduler['pendingWakeupWorkChainId'];
    scheduler['pendingWakeupWorkChainId'] = undefined;
    fire({
      id: 'wakeup-1',
      prompt: 'check again',
      cronExpr: '@wakeup',
      todoWorkChainId,
    });
    await vi.waitFor(() => expect(delivered()).toEqual([interim, final]));
  });

  it('keeps replies to other work in the session out of the Channel', async () => {
    await runTask(['batch'], 'Waiting for the batch.');
    shells.push({
      id: 'chat',
      status: 'running',
      description: 'chat',
      todoWorkChainId: 'prompt-9',
    });

    send
      .mockResolvedValueOnce(say('Private chat answer.'))
      .mockResolvedValueOnce(say('72 rows verified.'));
    finishShell('chat');
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    await idle();
    finishShell('batch');
    await vi.waitFor(() => expect(delivered()).toEqual([interim, final]));
  });

  it('delivers nothing more when the turn after the work fails', async () => {
    await runTask(['batch'], 'Waiting for the batch.');

    send.mockResolvedValueOnce(createFailingStream('model unavailable'));
    finishShell('batch');
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    await idle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(delivered()).toEqual([interim]);
  });

  it('leaves queued user input with the host while a report uses tools', async () => {
    await runTask(['batch'], 'Waiting for the batch.');
    const execute = vi.fn().mockResolvedValue({
      llmContent: '72 rows',
      returnDisplay: '72 rows',
    });
    mockToolRegistry.getTool.mockReturnValue({
      name: 'read_file',
      kind: core.Kind.Read,
      build: () => ({
        params: {},
        getDefaultPermission: async () => 'allow',
        getDescription: () => 'Check the batch',
        toolLocations: () => [],
        execute,
      }),
    });
    const drain = vi.fn(() => ({ messages: ['private question'] }));
    vi.mocked(mockClient.extMethod).mockImplementation(async (method) =>
      method === 'craft/drainMidTurnQueue' ? drain() : {},
    );
    send
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [{ id: 'check', name: 'read_file', args: {} }],
            },
          },
        ]),
      )
      .mockResolvedValueOnce(say('72 rows verified.'));

    finishShell('batch');
    await vi.waitFor(() => expect(delivered()).toEqual([interim, final]));
    expect(execute).toHaveBeenCalledOnce();
    expect(drain).not.toHaveBeenCalled();
    expect(JSON.stringify(send.mock.calls[3][1])).not.toContain(
      'private question',
    );
  });

  it('discards a report cancelled while its Goal turn is settling', async () => {
    await runTask(['batch'], 'Waiting for the batch.');
    countChatPushes();
    const permit = { goalId: 'goal-1', revision: 1, turnId: 'report' };
    mockGoalRuntime.getSnapshot.mockReturnValue({
      v: 2,
      activity: 'running',
      goal: { goalId: permit.goalId, revision: 1, status: 'active' },
    });
    mockGoalRuntime.permitForTurn.mockReturnValue(permit);
    // The client releases the permit before Session checks it again.
    mockGoalRuntime.finishTurn.mockImplementationOnce(async () => {
      mockGoalRuntime.permitForTurn.mockReturnValue(undefined);
      vi.mocked(mockConfig.getGoalRuntimeReady).mockImplementationOnce(
        async () => {
          await session.cancelPendingPrompt();
          return mockConfig.getGoalRuntime();
        },
      );
    });
    send.mockResolvedValueOnce(say('72 rows verified.'));
    finishShell('batch');
    await boundGoalHost!.startGoalTurn({
      permit,
      continuationContext: 'verify batch',
    });
    await vi.waitFor(() =>
      expect(mockClient.extNotification).toHaveBeenCalledWith(
        '_qwencode/end_turn',
        expect.objectContaining({
          source: 'background_notification',
          reason: 'cancelled',
        }),
      ),
    );
    await idle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(delivered()).toEqual([interim]);
  });

  it('delivers nothing more when the turn after the work is cancelled as it ends', async () => {
    await runTask(['batch'], 'Waiting for the batch.');

    send.mockResolvedValueOnce(say('72 rows verified.'));
    let cancelled = false;
    vi.mocked(mockClient.sessionUpdate).mockImplementation(
      async ({ update }) => {
        const { notificationAbortController } = session as unknown as {
          notificationAbortController: AbortController | null;
        };
        if (!update._meta?.['usage'] || !notificationAbortController) return;
        notificationAbortController.abort();
        cancelled = true;
      },
    );
    finishShell('batch');
    await vi.waitFor(() => expect(cancelled).toBe(true));
    await idle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(delivered()).toEqual([interim]);
  });
});
