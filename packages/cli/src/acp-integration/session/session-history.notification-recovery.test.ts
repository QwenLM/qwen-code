/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { Content, Part } from '@google/genai';
import * as core from '@qwen-code/qwen-code-core';
import { markApiHistoryDeliveredNotificationTurn } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import {
  setupSessionTests,
  chatRecord,
  mockChat,
  mockConfig,
  mockChatRecordingService,
  mockClient,
  mockLlmClient,
  mockBackgroundShellRegistry,
  session,
  pinLegacyLoop,
} from './__tests__/session-test-fixture.js';

function backgroundTurnEnded(): boolean {
  return vi
    .mocked(mockClient.extNotification)
    .mock.calls.some(
      ([method, params]) =>
        method === '_qwencode/end_turn' &&
        (params as { source?: string } | undefined)?.source ===
          'background_notification',
    );
}

describe('Session daemon notification recovery (#12042)', () => {
  setupSessionTests();

  it('reports interrupted_prompt for a restored session whose tail is a delivered daemon notification', async () => {
    const envelope =
      '<task-notification><task-id>worker-1</task-id>' +
      '<status>completed</status><summary>Worker completed.</summary>' +
      '</task-notification>';
    const baseRecords = [
      chatRecord({
        uuid: 'm-0',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'start background work' }] },
      }),
      chatRecord({
        uuid: 'm-1',
        parentUuid: 'm-0',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Started.' }] },
      }),
    ];
    const strictNotice = chatRecord({
      uuid: 'm-2',
      parentUuid: 'm-1',
      type: 'user',
      subtype: 'notification',
      provenance: 'system',
      notificationAwaitingDelivery: true,
      message: { role: 'user', parts: [{ text: envelope }] },
      systemPayload: {
        displayText: 'Worker completed.',
        backgroundTask: {
          taskId: 'worker-1',
          kind: 'agent',
          status: 'completed',
        },
      },
    });
    const deliveryRecord = (deliveredTurn?: true) =>
      chatRecord({
        uuid: deliveredTurn ? 'm-3-sent' : 'm-3-cold',
        parentUuid: 'm-2',
        type: 'system',
        subtype: 'background_notification_delivery',
        provenance: 'system',
        systemPayload: {
          taskId: 'worker-1',
          ...(deliveredTurn ? { deliveredTurn: true } : {}),
        },
      });

    // Control: a delivery record without deliveredTurn (restore or pre-send
    // cancel) stays cold and reports clean.
    const coldRestored = core.buildSessionHistoryFromConversation({
      messages: [...baseRecords, strictNotice, deliveryRecord()],
    });
    vi.mocked(mockChat.getHistory).mockReturnValue(coldRestored.apiHistory);
    vi.mocked(mockChat.getHistoryShallow).mockReturnValue(
      coldRestored.apiHistory,
    );
    expect(session.getRecoveryStatus()).toEqual({
      kind: 'clean',
      canContinue: false,
    });

    // Pre-persisted strict notification + deliveredTurn delivery record.
    const strictDelivered = core.buildSessionHistoryFromConversation({
      messages: [...baseRecords, strictNotice, deliveryRecord(true)],
    });
    vi.mocked(mockChat.getHistory).mockReturnValue(strictDelivered.apiHistory);
    vi.mocked(mockChat.getHistoryShallow).mockReturnValue(
      strictDelivered.apiHistory,
    );
    mockChatRecordingService.readActiveTranscriptChain.mockResolvedValue([
      ...baseRecords,
      strictNotice,
      deliveryRecord(true),
    ]);
    expect(session.getRecoveryStatus()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
    expect(await session.continueLastTurn()).toEqual({
      accepted: true,
      interruption: 'interrupted_prompt',
    });

    // Callback notification stamped directly with deliveredTurn: true.
    const callbackDelivered = core.buildSessionHistoryFromConversation({
      messages: [
        ...baseRecords,
        chatRecord({
          uuid: 'm-2-cb',
          parentUuid: 'm-1',
          type: 'user',
          subtype: 'notification',
          provenance: 'system',
          deliveredTurn: true,
          message: { role: 'user', parts: [{ text: envelope }] },
          systemPayload: {
            displayText: 'Worker completed.',
            backgroundTask: {
              taskId: 'agent-1',
              kind: 'agent',
              status: 'completed',
            },
          },
        }),
      ],
    });
    vi.mocked(mockChat.getHistory).mockReturnValue(
      callbackDelivered.apiHistory,
    );
    vi.mocked(mockChat.getHistoryShallow).mockReturnValue(
      callbackDelivered.apiHistory,
    );
    expect(session.getRecoveryStatus()).toEqual({
      kind: 'interrupted_prompt',
      canContinue: true,
    });
    expect(await session.continueLastTurn()).toEqual({
      accepted: true,
      interruption: 'interrupted_prompt',
    });
  });

  it.each([
    ['enqueueBackgroundNotification', false],
    ['enqueueBackgroundNotification', true],
    ['callback', false],
    ['callback', true],
  ] as const)(
    'recovers a failed live daemon notification turn as interrupted_prompt (%s, shared=%s)',
    async (ingress, shared) => {
      if (!shared) pinLegacyLoop();
      const envelope =
        '<task-notification><task-id>task-fail-1</task-id>' +
        '<status>completed</status><summary>done</summary></task-notification>';
      const liveHistory: Content[] = [
        { role: 'user', parts: [{ text: 'start background work' }] },
        { role: 'model', parts: [{ text: 'Started.' }] },
      ];
      const persisted: core.ChatRecord[] = [
        chatRecord({
          uuid: 'u-0',
          parentUuid: null,
          type: 'user',
          message: liveHistory[0],
        }),
        chatRecord({
          uuid: 'a-1',
          parentUuid: 'u-0',
          type: 'assistant',
          message: liveHistory[1],
        }),
      ];
      let pushCount = 0;
      let nextUuid = 2;
      const appendRecord = (partial: Partial<core.ChatRecord>) => {
        const prev = persisted.at(-1)?.uuid ?? null;
        persisted.push(
          chatRecord({
            uuid: `r-${nextUuid++}`,
            parentUuid: prev,
            ...partial,
          }),
        );
      };
      vi.mocked(
        mockChatRecordingService.recordNotificationStrict,
      ).mockImplementation(async (message, displayText, backgroundTask) => {
        const parts = Array.isArray(message)
          ? (message as Part[])
          : [{ text: String(message) }];
        appendRecord({
          type: 'user',
          subtype: 'notification',
          provenance: 'system',
          notificationAwaitingDelivery: true,
          message: { role: 'user', parts },
          systemPayload: {
            displayText: displayText ?? '',
            ...(backgroundTask ? { backgroundTask } : {}),
          },
        });
      });
      vi.mocked(mockChatRecordingService.recordNotification).mockImplementation(
        (message, displayText, backgroundTask, _goal, deliveredTurn) => {
          const parts = Array.isArray(message)
            ? (message as Part[])
            : [{ text: String(message) }];
          appendRecord({
            type: 'user',
            subtype: 'notification',
            provenance: 'system',
            ...(deliveredTurn ? { deliveredTurn: true } : {}),
            message: { role: 'user', parts },
            systemPayload: {
              displayText: displayText ?? '',
              ...(backgroundTask ? { backgroundTask } : {}),
            },
          });
        },
      );
      vi.mocked(
        mockChatRecordingService.recordBackgroundNotificationDelivery,
      ).mockImplementation((taskId, deliveredTurn) => {
        appendRecord({
          type: 'system',
          subtype: 'background_notification_delivery',
          provenance: 'system',
          systemPayload: {
            taskId,
            ...(deliveredTurn ? { deliveredTurn: true } : {}),
          },
        });
      });
      mockChatRecordingService.readActiveTranscriptChain.mockImplementation(
        async () => [...persisted],
      );

      vi.mocked(mockChat.getHistory).mockImplementation(() => [...liveHistory]);
      vi.mocked(mockChat.getHistoryShallow).mockImplementation(() => [
        ...liveHistory,
      ]);
      vi.mocked(mockChat.getHistoryTail).mockImplementation((count) =>
        liveHistory.slice(-count),
      );
      vi.mocked(mockChat.peekLastHistoryEntry).mockImplementation(() =>
        liveHistory.at(-1),
      );
      Object.assign(mockChat, {
        getUserContentPushCount: vi.fn(() => pushCount),
      });

      if (shared) {
        vi.mocked(mockLlmClient.sendMessageStream).mockImplementation(
          async function* (request, _signal, _promptId, options) {
            const parts = Array.isArray(request)
              ? (request as Part[])
              : [{ text: String(request) }];
            const entry: Content = { role: 'user', parts };
            if (options?.type === core.SendMessageType.Notification) {
              markApiHistoryDeliveredNotificationTurn(entry);
            }
            liveHistory.push(entry);
            pushCount++;
            yield* [];
            throw new Error('simulated mid-stream provider failure');
          },
        );
      } else {
        mockChat.sendMessageStream = vi.fn(
          async (_model, request, _promptId, _goal, options) => {
            const parts = Array.isArray(request.message)
              ? (request.message as Part[])
              : [{ text: String(request.message) }];
            const entry: Content = { role: 'user', parts };
            if (options?.deliveredNotificationTurn) {
              markApiHistoryDeliveredNotificationTurn(entry);
            }
            liveHistory.push(entry);
            pushCount++;
            return (async function* () {
              yield* [];
              throw new Error('simulated mid-stream provider failure');
            })();
          },
        );
      }

      if (ingress === 'enqueueBackgroundNotification') {
        await expect(
          session.enqueueBackgroundNotification({
            displayText: 'Worker completed.',
            modelText: envelope,
            taskId: 'task-fail-1',
            status: 'completed',
            kind: 'agent',
          }),
        ).resolves.toEqual({ accepted: true });
      } else {
        const callback = vi.mocked(
          mockConfig.getBackgroundTaskRegistry().setNotificationCallback,
        ).mock.calls[0]?.[0];
        expect(callback).toBeTypeOf('function');
        callback?.('Agent completed.', envelope, {
          agentId: 'task-fail-1',
          status: 'completed',
        });
        await vi.waitFor(() => expect(pushCount).toBe(1));
      }

      await session.waitForActiveTurnsToSettle();

      // Live recovery sees the failed delivered notification turn.
      expect(session.getRecoveryStatus()).toEqual({
        kind: 'interrupted_prompt',
        canContinue: true,
      });
      expect(await session.continueLastTurn()).toEqual({
        accepted: true,
        interruption: 'interrupted_prompt',
      });

      // Persisted transcript recovery agrees across cold reload.
      const plan = core.buildSessionRecoveryPlan({
        sessionId: 'test-session-id',
        conversation: {
          sessionId: 'test-session-id',
          projectHash: 'hash',
          startTime: '2026-09-16T00:00:00.000Z',
          lastUpdated: '2026-09-16T00:00:05.000Z',
          messages: persisted,
        },
      });
      expect(plan.kind).toBe('interrupted_prompt');
      expect(plan.canContinue).toBe(true);
      expect(plan.continuation?.mode).toBe('retry_user_parts');
    },
  );

  it.each([
    ['enqueueBackgroundNotification', false],
    ['enqueueBackgroundNotification', true],
    ['callback', false],
    ['callback', true],
  ] as const)(
    'persists an unmarked record when a daemon notification turn is refused before send commits (%s, shared=%s)',
    async (ingress, shared) => {
      if (!shared) pinLegacyLoop();
      const envelope =
        '<task-notification><task-id>task-refused-1</task-id>' +
        '<status>completed</status><summary>done</summary></task-notification>';
      const persisted: core.ChatRecord[] = [
        chatRecord({
          uuid: 'u-0',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'start work' }] },
        }),
        chatRecord({
          uuid: 'a-1',
          parentUuid: 'u-0',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'Started.' }] },
        }),
      ];
      vi.mocked(
        mockChatRecordingService.recordNotificationStrict,
      ).mockImplementation(async (message, displayText, backgroundTask) => {
        const parts = Array.isArray(message)
          ? (message as Part[])
          : [{ text: String(message) }];
        persisted.push(
          chatRecord({
            uuid: 'n-2',
            parentUuid: 'a-1',
            type: 'user',
            subtype: 'notification',
            provenance: 'system',
            notificationAwaitingDelivery: true,
            message: { role: 'user', parts },
            systemPayload: {
              displayText: displayText ?? '',
              ...(backgroundTask ? { backgroundTask } : {}),
            },
          }),
        );
      });
      vi.mocked(mockChatRecordingService.recordNotification).mockImplementation(
        (message, displayText, backgroundTask, _goal, deliveredTurn) => {
          const parts = Array.isArray(message)
            ? (message as Part[])
            : [{ text: String(message) }];
          persisted.push(
            chatRecord({
              uuid: 'n-2',
              parentUuid: 'a-1',
              type: 'user',
              subtype: 'notification',
              provenance: 'system',
              ...(deliveredTurn ? { deliveredTurn: true } : {}),
              message: { role: 'user', parts },
              systemPayload: {
                displayText: displayText ?? '',
                ...(backgroundTask ? { backgroundTask } : {}),
              },
            }),
          );
        },
      );
      vi.mocked(
        mockChatRecordingService.recordBackgroundNotificationDelivery,
      ).mockImplementation((taskId, deliveredTurn) => {
        persisted.push(
          chatRecord({
            uuid: 'd-3',
            parentUuid: 'n-2',
            type: 'system',
            subtype: 'background_notification_delivery',
            provenance: 'system',
            systemPayload: {
              taskId,
              ...(deliveredTurn ? { deliveredTurn: true } : {}),
            },
          }),
        );
      });

      vi.mocked(mockConfig.getSessionTokenLimit).mockReturnValue(10);
      vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(100);
      if (shared) {
        Object.assign(mockChat, {
          getUserContentPushCount: vi.fn(() => 0),
        });
        vi.mocked(mockLlmClient.sendMessageStream).mockImplementation(
          async function* () {
            yield {
              type: core.LlmEventType.SessionTokenLimitExceeded,
              value: {
                currentTokens: 100,
                limit: 10,
                message: 'limit exceeded',
              },
            };
          },
        );
      }

      if (ingress === 'enqueueBackgroundNotification') {
        await expect(
          session.enqueueBackgroundNotification({
            displayText: 'Worker completed.',
            modelText: envelope,
            taskId: 'task-refused-1',
            status: 'completed',
            kind: 'agent',
          }),
        ).resolves.toEqual({ accepted: true });
      } else {
        const callback = vi.mocked(
          mockConfig.getBackgroundTaskRegistry().setNotificationCallback,
        ).mock.calls[0]?.[0];
        expect(callback).toBeTypeOf('function');
        callback?.('Worker completed.', envelope, {
          agentId: 'task-refused-1',
          status: 'completed',
        });
      }
      // The end-turn notice is published after the record write on every bail
      // path, so it is the arm-independent signal that the refusal completed.
      await vi.waitFor(() => expect(backgroundTurnEnded()).toBe(true));
      await session.waitForActiveTurnsToSettle();

      expect(
        mockChatRecordingService.recordBackgroundNotificationDelivery,
      ).not.toHaveBeenCalledWith('task-refused-1', true);
      // The refusal must still write the cold record a reload reads: the client
      // was already shown this completion.
      if (ingress === 'enqueueBackgroundNotification') {
        expect(
          mockChatRecordingService.recordBackgroundNotificationDelivery,
        ).toHaveBeenCalledWith('task-refused-1');
      } else {
        // Three arguments only — the delivered overload passes deliveredTurn as
        // the fifth, so this also pins the restored record as unmarked.
        expect(
          mockChatRecordingService.recordNotification,
        ).toHaveBeenCalledWith(
          [{ text: envelope }],
          'Worker completed.',
          expect.objectContaining({ taskId: 'task-refused-1' }),
        );
      }
      expect(
        persisted.filter((record) => record.subtype === 'notification'),
      ).toHaveLength(1);
      const plan = core.buildSessionRecoveryPlan({
        sessionId: 'test-session-id',
        conversation: {
          sessionId: 'test-session-id',
          projectHash: 'hash',
          startTime: '2026-09-16T00:00:00.000Z',
          lastUpdated: '2026-09-16T00:00:05.000Z',
          messages: persisted,
        },
      });
      expect(plan.kind).toBe('clean');
      expect(plan.canContinue).toBe(false);
    },
  );

  it.each([false, true] as const)(
    'persists the dropped-notification summary when the turn carrying it is refused before send commits (shared=%s)',
    async (shared) => {
      if (!shared) pinLegacyLoop();
      const internals = session as unknown as {
        pendingPrompt: AbortController | null;
        notificationQueue: Array<{ taskId: string }>;
        droppedNotifications: { count: number };
      };
      // Park the queue so the overflow tally builds without a turn draining it.
      internals.pendingPrompt = new AbortController();
      const shellCallback = mockBackgroundShellRegistry.setNotificationCallback
        .mock.calls[0]?.[0] as
        | ((
            displayText: string,
            modelText: string,
            meta: { shellId: string; status: string },
          ) => void)
        | undefined;
      expect(shellCallback).toBeTypeOf('function');
      for (
        let index = 0;
        index <= core.MAX_BACKGROUND_NOTIFICATION_QUEUE;
        index++
      ) {
        shellCallback?.('shell done', `<shell-${index} />`, {
          shellId: `shell-${index}`,
          status: 'completed',
        });
      }
      expect(internals.droppedNotifications.count).toBe(1);
      internals.notificationQueue = [];
      internals.pendingPrompt = null;
      vi.mocked(mockChatRecordingService.recordNotification).mockClear();

      vi.mocked(mockConfig.getSessionTokenLimit).mockReturnValue(10);
      vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(100);
      if (shared) {
        Object.assign(mockChat, {
          getUserContentPushCount: vi.fn(() => 0),
        });
        vi.mocked(mockLlmClient.sendMessageStream).mockImplementation(
          async function* () {
            yield {
              type: core.LlmEventType.SessionTokenLimitExceeded,
              value: {
                currentTokens: 100,
                limit: 10,
                message: 'limit exceeded',
              },
            };
          },
        );
      }

      await expect(
        session.enqueueBackgroundNotification({
          displayText: 'Worker completed.',
          modelText:
            '<task-notification><task-id>task-refused-2</task-id>' +
            '<status>completed</status><summary>done</summary></task-notification>',
          taskId: 'task-refused-2',
          status: 'completed',
          kind: 'agent',
        }),
      ).resolves.toEqual({ accepted: true });
      await vi.waitFor(() => expect(backgroundTurnEnded()).toBe(true));
      await session.waitForActiveTurnsToSettle();

      // `droppedNotifications.take()` destroyed the tally and the summary was
      // already displayed, so this record is the only copy that can survive.
      const summaryCalls = vi
        .mocked(mockChatRecordingService.recordNotification)
        .mock.calls.filter((call) =>
          String(call[1] ?? '').includes('Dropped 1 background notification'),
        );
      expect(summaryCalls).toHaveLength(1);
      // Two arguments only — the delivered overload passes deliveredTurn as the
      // fifth, so this also pins the summary record as unmarked.
      expect(summaryCalls[0]).toHaveLength(2);
    },
  );

  it.each([
    ['enqueueBackgroundNotification', false],
    ['enqueueBackgroundNotification', true],
    ['callback', false],
    ['callback', true],
  ] as const)(
    'persists an unmarked record when the notification send throws before returning (%s, shared=%s)',
    async (ingress, shared) => {
      if (!shared) pinLegacyLoop();
      const envelope =
        '<task-notification><task-id>task-throw-1</task-id>' +
        '<status>completed</status><summary>done</summary></task-notification>';
      const persisted: core.ChatRecord[] = [
        chatRecord({
          uuid: 'u-0',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'start work' }] },
        }),
        chatRecord({
          uuid: 'a-1',
          parentUuid: 'u-0',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'Started.' }] },
        }),
      ];
      vi.mocked(
        mockChatRecordingService.recordNotificationStrict,
      ).mockImplementation(async (message, displayText, backgroundTask) => {
        const parts = Array.isArray(message)
          ? (message as Part[])
          : [{ text: String(message) }];
        persisted.push(
          chatRecord({
            uuid: 'n-2',
            parentUuid: 'a-1',
            type: 'user',
            subtype: 'notification',
            provenance: 'system',
            notificationAwaitingDelivery: true,
            message: { role: 'user', parts },
            systemPayload: {
              displayText: displayText ?? '',
              ...(backgroundTask ? { backgroundTask } : {}),
            },
          }),
        );
      });
      vi.mocked(mockChatRecordingService.recordNotification).mockImplementation(
        (message, displayText, backgroundTask, _goal, deliveredTurn) => {
          const parts = Array.isArray(message)
            ? (message as Part[])
            : [{ text: String(message) }];
          persisted.push(
            chatRecord({
              uuid: 'n-2',
              parentUuid: 'a-1',
              type: 'user',
              subtype: 'notification',
              provenance: 'system',
              ...(deliveredTurn ? { deliveredTurn: true } : {}),
              message: { role: 'user', parts },
              systemPayload: {
                displayText: displayText ?? '',
                ...(backgroundTask ? { backgroundTask } : {}),
              },
            }),
          );
        },
      );
      vi.mocked(
        mockChatRecordingService.recordBackgroundNotificationDelivery,
      ).mockImplementation((taskId, deliveredTurn) => {
        persisted.push(
          chatRecord({
            uuid: 'd-3',
            parentUuid: 'n-2',
            type: 'system',
            subtype: 'background_notification_delivery',
            provenance: 'system',
            systemPayload: {
              taskId,
              ...(deliveredTurn ? { deliveredTurn: true } : {}),
            },
          }),
        );
      });

      // The send rejects before it returns, so nothing reaches history and no
      // response stream exists: neither loop reaches its own recording site.
      const preSendFailure = new Error('simulated pre-send failure');
      if (shared) {
        Object.assign(mockChat, {
          getUserContentPushCount: vi.fn(() => 0),
        });
        vi.mocked(mockLlmClient.sendMessageStream).mockImplementation(
          async function* () {
            yield* [];
            throw preSendFailure;
          },
        );
      } else {
        mockChat.sendMessageStream = vi.fn(async () => {
          throw preSendFailure;
        });
      }

      if (ingress === 'enqueueBackgroundNotification') {
        await expect(
          session.enqueueBackgroundNotification({
            displayText: 'Worker completed.',
            modelText: envelope,
            taskId: 'task-throw-1',
            status: 'completed',
            kind: 'agent',
          }),
        ).resolves.toEqual({ accepted: true });
      } else {
        const callback = vi.mocked(
          mockConfig.getBackgroundTaskRegistry().setNotificationCallback,
        ).mock.calls[0]?.[0];
        expect(callback).toBeTypeOf('function');
        callback?.('Worker completed.', envelope, {
          agentId: 'task-throw-1',
          status: 'completed',
        });
      }
      await vi.waitFor(() => expect(backgroundTurnEnded()).toBe(true));
      await session.waitForActiveTurnsToSettle();

      expect(
        mockChatRecordingService.recordBackgroundNotificationDelivery,
      ).not.toHaveBeenCalledWith('task-throw-1', true);
      // The throw must still leave the cold record a reload reads: the client
      // was already shown this completion.
      if (ingress === 'enqueueBackgroundNotification') {
        expect(
          mockChatRecordingService.recordBackgroundNotificationDelivery,
        ).toHaveBeenCalledWith('task-throw-1');
      } else {
        // Three arguments only — the delivered overload passes deliveredTurn as
        // the fifth, so this also pins the restored record as unmarked.
        expect(
          mockChatRecordingService.recordNotification,
        ).toHaveBeenCalledWith(
          [{ text: envelope }],
          'Worker completed.',
          expect.objectContaining({ taskId: 'task-throw-1' }),
        );
      }
      expect(
        persisted.filter((record) => record.subtype === 'notification'),
      ).toHaveLength(1);
      const plan = core.buildSessionRecoveryPlan({
        sessionId: 'test-session-id',
        conversation: {
          sessionId: 'test-session-id',
          projectHash: 'hash',
          startTime: '2026-09-16T00:00:00.000Z',
          lastUpdated: '2026-09-16T00:00:05.000Z',
          messages: persisted,
        },
      });
      expect(plan.kind).toBe('clean');
      expect(plan.canContinue).toBe(false);
    },
  );

  it.each([false, true] as const)(
    'persists the dropped-notification summary when the send throws before returning (shared=%s)',
    async (shared) => {
      if (!shared) pinLegacyLoop();
      const internals = session as unknown as {
        pendingPrompt: AbortController | null;
        notificationQueue: Array<{ taskId: string }>;
        droppedNotifications: { count: number };
      };
      // Park the queue so the overflow tally builds without a turn draining it.
      internals.pendingPrompt = new AbortController();
      const shellCallback = mockBackgroundShellRegistry.setNotificationCallback
        .mock.calls[0]?.[0] as
        | ((
            displayText: string,
            modelText: string,
            meta: { shellId: string; status: string },
          ) => void)
        | undefined;
      expect(shellCallback).toBeTypeOf('function');
      for (
        let index = 0;
        index <= core.MAX_BACKGROUND_NOTIFICATION_QUEUE;
        index++
      ) {
        shellCallback?.('shell done', `<shell-${index} />`, {
          shellId: `shell-${index}`,
          status: 'completed',
        });
      }
      expect(internals.droppedNotifications.count).toBe(1);
      internals.notificationQueue = [];
      internals.pendingPrompt = null;
      vi.mocked(mockChatRecordingService.recordNotification).mockClear();

      const preSendFailure = new Error('simulated pre-send failure');
      if (shared) {
        Object.assign(mockChat, {
          getUserContentPushCount: vi.fn(() => 0),
        });
        vi.mocked(mockLlmClient.sendMessageStream).mockImplementation(
          async function* () {
            yield* [];
            throw preSendFailure;
          },
        );
      } else {
        mockChat.sendMessageStream = vi.fn(async () => {
          throw preSendFailure;
        });
      }

      await expect(
        session.enqueueBackgroundNotification({
          displayText: 'Worker completed.',
          modelText:
            '<task-notification><task-id>task-throw-2</task-id>' +
            '<status>completed</status><summary>done</summary></task-notification>',
          taskId: 'task-throw-2',
          status: 'completed',
          kind: 'agent',
        }),
      ).resolves.toEqual({ accepted: true });
      await vi.waitFor(() => expect(backgroundTurnEnded()).toBe(true));
      await session.waitForActiveTurnsToSettle();

      // The tally was already taken and displayed, so this record is the only
      // copy of the summary that can survive the throw.
      const summaryCalls = vi
        .mocked(mockChatRecordingService.recordNotification)
        .mock.calls.filter((call) =>
          String(call[1] ?? '').includes('Dropped 1 background notification'),
        );
      expect(summaryCalls).toHaveLength(1);
      expect(summaryCalls[0]).toHaveLength(2);
    },
  );
});
