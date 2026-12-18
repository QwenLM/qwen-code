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
