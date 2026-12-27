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
  /** The chain that armed the wakeup or recurring job still scheduled. */
  let armedBy: string | undefined;
  let gateSkipped: (() => void) | null;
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
    armedBy = undefined;
    gateSkipped = null;
    mockBackgroundShellRegistry.getAll.mockImplementation(() => shells);
    scheduler = {
      size: 1,
      hasPendingWork: true,
      hasWorkFromChain: (chain: string) => chain === armedBy,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn((callback: (job: Fire) => void) => {
        fire = callback;
      }),
      stop: vi.fn(),
      setJobCancelledListener: vi.fn(),
      setGateSkippedListener: (listener: (() => void) | null) => {
        gateSkipped = listener;
      },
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
          replyStarts: ['72 rows verified.\n\n'.length],
        },
      ]),
    );
  });

  it('counts a loop wakeup the run armed as its work', async () => {
    send.mockImplementationOnce(async () => {
      armedBy = cronChain();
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
    const todoWorkChainId = armedBy;
    armedBy = undefined;
    fire({
      id: 'wakeup-1',
      prompt: 'check again',
      cronExpr: '@wakeup',
      todoWorkChainId,
    });
    await vi.waitFor(() => expect(delivered()).toEqual([interim, final]));
  });

  describe('a recurring job', () => {
    const progress = 'Still running, 11 chunks done.';
    let deletion: AbortController;

    /** Fires the job; the check's turn may delete it, as cron_delete does. */
    const check = async (
      createdByWorkChainId: string | undefined,
      reply: string,
      { deletes = false } = {},
    ) => {
      const turns = send.mock.calls.length;
      send.mockImplementationOnce(async () => {
        if (deletes) {
          armedBy = undefined;
          deletion.abort();
        }
        return say(reply);
      });
      fire({
        id: 'loop-1',
        prompt: 'check the batch',
        cronExpr: '*/1 * * * *',
        recurring: true,
        lastFiredAt: 3_000,
        createdByWorkChainId,
        cancelSignal: deletion.signal,
      });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(turns + 1));
      await idle();
    };

    /** Runs the task; its turn creates the job. */
    const runLoopingTask = async () => {
      send.mockImplementationOnce(async () => {
        armedBy = cronChain();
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
      return armedBy!;
    };

    /** Per turn, the chain it continued; a turn registers more than once. */
    const continuedChains = () => [
      ...new Map(
        vi
          .mocked(mockConfig.startAutomaticActiveTodoWorkChain)
          .mock.calls.map(
            ([promptId, continuedFrom]) => [promptId, continuedFrom] as const,
          ),
      ).values(),
    ];

    beforeEach(() => {
      deletion = new AbortController();
    });

    it('delivers the report of the check that deletes it', async () => {
      const chain = await runLoopingTask();
      await check(chain, 'Still running, 5 chunks done.');
      await check(chain, progress);
      expect(delivered()).toEqual([interim]);

      await check(chain, '72 rows verified.', { deletes: true });
      await vi.waitFor(() =>
        expect(delivered()).toEqual([
          interim,
          {
            ...final,
            text: `${progress}\n\n72 rows verified.`,
            replyStarts: [`${progress}\n\n`.length],
          },
        ]),
      );
      expect(continuedChains()).toEqual([undefined, chain, chain, chain]);
    });

    it('delivers what the checks wrote when it is cancelled from outside', async () => {
      const chain = await runLoopingTask();
      await check(chain, '72 rows verified.');
      expect(delivered()).toEqual([interim]);

      armedBy = undefined;
      deletion.abort();
      vi.mocked(
        scheduler['setJobCancelledListener'] as (l: () => void) => void,
      ).mock.calls.at(-1)![0]();
      await vi.waitFor(() => expect(delivered()).toEqual([interim, final]));
    });

    it('stays out of the Channel and of its chain when no run waits for it', async () => {
      await runLoopingTask();
      await check('prompt-9', 'Private check.');
      await check(undefined, 'Another private check.');
      expect(continuedChains()).toEqual([undefined, undefined, undefined]);

      await check(armedBy, '72 rows verified.', { deletes: true });
      await vi.waitFor(() => expect(delivered()).toEqual([interim, final]));
    });
  });

  it('delivers the buffered report when the last cron gate settles without a fire', async () => {
    await runTask(['batch'], 'Waiting for the batch.');
    armedBy = cronChain();

    send.mockResolvedValueOnce(say(final.text));
    finishShell('batch');
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    await idle();
    // Let the background turn's own delivery check see the gate still pending.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(delivered()).toEqual([interim]);

    armedBy = undefined;
    gateSkipped?.();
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
