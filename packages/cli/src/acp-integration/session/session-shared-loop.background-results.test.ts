/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createStreamWithChunks,
  mockBackgroundShellRegistry,
  mockBackgroundTaskRegistry,
  mockChat,
  mockChatRecordingService,
  mockClient,
  mockMonitorRegistry,
  mockWorkflowRunRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import * as core from '@qwen-code/qwen-code-core';

type Notify = (
  display: string,
  model: string,
  meta: Record<string, unknown>,
) => void;

const completedText = (text: string) =>
  createStreamWithChunks([
    {
      type: core.StreamEventType.CHUNK,
      value: { candidates: [{ content: { parts: [{ text }] } }] },
    },
  ]);

const start = () =>
  session.prompt({
    sessionId: 'test-session-id',
    prompt: [{ type: 'text', text: 'start' }],
  });

// Results that arrive while a prompt runs start notification turns of their
// own once it ends; nothing continues the prompt at its stop point.
describe('background results that arrive during a prompt', () => {
  setupSessionTests();

  it('keeps the overflow summary and the result in history when their notification turn is cancelled', async () => {
    const notify = mockBackgroundTaskRegistry.setNotificationCallback.mock
      .calls[0][0] as Notify;
    mockChat.sendMessageStream = vi.fn().mockImplementationOnce(async () => {
      for (let index = 0; index < 21; index++) {
        notify('worker complete', `<result-${index} />`, {
          agentId: `worker-${index}`,
          status: 'completed',
          sourceTurnId: core.promptIdContext.getStore(),
        });
      }
      return completedText('Initial response');
    });
    vi.mocked(mockClient.sessionUpdate).mockImplementation(
      async ({ update }) => {
        if (update._meta?.backgroundTask?.kind === 'queue')
          await session.cancelPendingPrompt();
      },
    );

    await expect(start()).resolves.toEqual({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(mockChat.addHistory).toHaveBeenCalledOnce());
    await session.waitForActiveTurnsToSettle();

    const [kept] = vi.mocked(mockChat.addHistory).mock.calls[0];
    expect(kept.parts?.[0]?.text).toContain('<kind>queue</kind>');
    expect(kept.parts?.slice(1)).toEqual([{ text: '<result-1 />' }]);
    expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    expect(
      (session as unknown as { notificationQueue: unknown[] })
        .notificationQueue,
    ).toHaveLength(19);
  });

  it.each([59_999, 60_000])(
    'annotates only stale results at %i ms and preserves the original transcript',
    async (delay) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
      const notify = mockBackgroundShellRegistry.setNotificationCallback.mock
        .calls[0][0] as Notify;
      const xml =
        '<task-notification>\n<task-id>bg_test</task-id>\n</task-notification>';
      try {
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(async () => {
            notify('shell complete', xml, {
              shellId: 'bg_test',
              status: 'completed',
            });
            clock.mockReturnValue(100_000 + delay);
            return completedText('Initial response');
          })
          .mockImplementation(async () => completedText('Noted'));
        await start();
        await vi.waitFor(() =>
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
        );
        await session.waitForActiveTurnsToSettle();
        const sent = vi.mocked(mockChat.sendMessageStream).mock.calls[1][1]
          .message;
        expect(sent).toContainEqual({
          text:
            delay < 60_000
              ? xml
              : expect.stringContaining(
                  '<delivery-delay-ms>60000</delivery-delay-ms>',
                ),
        });
        expect(
          mockChatRecordingService.recordNotification.mock.calls.map(
            ([message]) => message,
          ),
        ).toEqual([[{ text: xml }]]);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('delivers monitor, workflow and shell results in a turn each and then releases the shell', async () => {
    const callback = (mock: { mock: { calls: unknown[][] } }) =>
      mock.mock.calls[0][0] as Notify;
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementationOnce(async () => {
        const sourceTurnId = core.promptIdContext.getStore();
        callback(mockMonitorRegistry.setNotificationCallback)(
          'monitor complete',
          'SAME_TURN_MONITOR',
          {
            monitorId: 'monitor',
            status: 'completed',
            eventCount: 1,
            sourceTurnId,
          },
        );
        callback(mockWorkflowRunRegistry.setCompletionCallback)(
          'workflow complete',
          'SAME_TURN_WORKFLOW',
          { runId: 'workflow', status: 'completed', sourceTurnId },
        );
        callback(mockBackgroundShellRegistry.setNotificationCallback)(
          'shell complete',
          'SAME_TURN_SHELL',
          { shellId: 'shell', status: 'completed', sourceTurnId },
        );
        return completedText('Initial response');
      })
      .mockImplementation(async () => completedText('Result incorporated'));
    const shellHeld = () =>
      session
        .collectActiveWorkHolds()
        .some((hold) => hold.category === 'shell');

    await expect(start()).resolves.toEqual({ stopReason: 'end_turn' });
    expect(shellHeld()).toBe(true);
    await vi.waitFor(() => expect(shellHeld()).toBe(false));
    await session.waitForActiveTurnsToSettle();

    expect(
      vi
        .mocked(mockChat.sendMessageStream)
        .mock.calls.slice(1)
        .map(([, request]) => request.message),
    ).toEqual(
      ['SAME_TURN_MONITOR', 'SAME_TURN_WORKFLOW', 'SAME_TURN_SHELL'].map(
        (text) => expect.arrayContaining([{ text }]),
      ),
    );
  });
});

// MCP Events notices come from a task that is still running; plain monitor
// pulses stay dropped in ACP.
describe('MCP Events notices', () => {
  setupSessionTests();

  it('delivers one turn per subscription with its newest notice and holds the next one', async () => {
    mockMonitorRegistry.getAll.mockReturnValue([
      {
        id: 'sub',
        description: 'new issues',
        droppedLines: 0,
        source: { type: 'mcp_events', server: 'tracker', event: 'created' },
      },
      { id: 'tail', description: 'tail logs', droppedLines: 0 },
    ]);
    const notify = (monitorId: string, text: string) =>
      (mockMonitorRegistry.setNotificationCallback.mock.calls[0][0] as Notify)(
        text,
        text,
        { monitorId, status: 'running', eventCount: 1 },
      );
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementationOnce(async () => {
        notify('sub', 'EVENTS_1');
        notify('tail', 'PULSE');
        notify('sub', 'EVENTS_2');
        return completedText('Initial response');
      })
      .mockImplementation(async () => completedText('Read them'));

    await expect(start()).resolves.toEqual({ stopReason: 'end_turn' });
    await vi.waitFor(() =>
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
    );
    const messages = () =>
      vi
        .mocked(mockChat.sendMessageStream)
        .mock.calls.slice(1)
        .map(([, request]) => JSON.stringify(request.message));
    expect(messages()).toEqual([expect.stringContaining('EVENTS_2')]);

    notify('sub', 'EVENTS_3');
    // Without the interval gate the next turn would start at once.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(
      (session as unknown as { notificationQueue: unknown[] })
        .notificationQueue,
    ).toHaveLength(1);
  });
});

// A notice the client fails to show loses only the notice: what its turn took
// still reaches the model and the session record.
describe('a notification turn whose notice fails to display', () => {
  setupSessionTests();

  const notify = () =>
    mockBackgroundTaskRegistry.setNotificationCallback.mock
      .calls[0][0] as Notify;
  const failNotice = (fails: (task: Record<string, unknown>) => boolean) => {
    let failed = 0;
    vi.mocked(mockClient.sessionUpdate).mockImplementation(
      async ({ update }) => {
        if (update._meta?.source !== 'background_notification') return;
        if (!fails(update._meta.backgroundTask ?? {})) return;
        failed++;
        throw new Error('display failed');
      },
    );
    return () => failed;
  };
  const errorNotices = () =>
    vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.filter(
        ([{ update }]) =>
          update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text' &&
          update.content.text.includes('[notification error]'),
      );
  const sends = () =>
    vi
      .mocked(mockChat.sendMessageStream)
      .mock.calls.map(([, request]) => request.message);
  const recorded = () =>
    mockChatRecordingService.recordNotification.mock.calls.map(
      ([message]) => message,
    );

  it('still sends and records a result that arrives while the session is idle', async () => {
    const failed = failNotice((task) => task['taskId'] === 'idle-worker');
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementation(async () => completedText('Result incorporated'));

    notify()('worker complete', '<idle-result />', {
      agentId: 'idle-worker',
      status: 'completed',
    });
    await vi.waitFor(() =>
      expect(mockClient.extNotification).toHaveBeenCalledWith(
        '_qwencode/end_turn',
        expect.objectContaining({ source: 'background_notification' }),
      ),
    );
    await session.waitForActiveTurnsToSettle();

    expect(failed()).toBe(1);
    expect(errorNotices()).toEqual([]);
    expect(sends()).toEqual([
      expect.arrayContaining([{ text: '<idle-result />' }]),
    ]);
    expect(recorded()).toEqual([[{ text: '<idle-result />' }]]);
  });

  it('still sends and records the overflow summary with the first result that arrived during a prompt', async () => {
    const failed = failNotice((task) => task['kind'] === 'queue');
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementationOnce(async () => {
        for (let index = 0; index < 21; index++) {
          notify()('worker complete', `<result-${index} />`, {
            agentId: `worker-${index}`,
            status: 'completed',
            sourceTurnId: core.promptIdContext.getStore(),
          });
        }
        return completedText('Initial response');
      })
      .mockImplementation(async () => completedText('Result incorporated'));

    await expect(start()).resolves.toEqual({ stopReason: 'end_turn' });
    await vi.waitFor(
      () =>
        expect(
          (session as unknown as { notificationQueue: unknown[] })
            .notificationQueue,
        ).toHaveLength(0),
      { timeout: 5_000 },
    );
    await session.waitForActiveTurnsToSettle();

    expect(failed()).toBe(1);
    expect(errorNotices()).toEqual([]);
    expect(sends()).toHaveLength(21);
    const [summary, result] = sends()[1] as Array<{ text: string }>;
    expect(summary.text).toContain('<kind>queue</kind>');
    expect(summary.text).toContain('worker-0');
    expect(result).toEqual({ text: '<result-1 />' });
    expect(recorded().slice(0, 2)).toEqual([[summary], [result]]);
  });
});
