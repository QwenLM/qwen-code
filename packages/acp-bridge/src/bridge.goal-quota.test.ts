/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { RequestError, type PromptRequest } from '@agentclientprotocol/sdk';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';
import { RETRY_STATUS_NOTIFICATION_METHOD } from './utils/retry-status.js';
import { SERVE_STATUS_EXT_METHODS } from './status.js';

function persistedPage(method: string, params: Record<string, unknown>) {
  if (method !== SERVE_STATUS_EXT_METHODS.sessionTranscript) {
    throw new Error(`unexpected extMethod ${method}`);
  }
  return {
    v: 1,
    sessionId: params['sessionId'],
    hasMore: false,
    events: [
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'persisted goal' },
          _meta: { 'qwen.session.recordId': 'record-goal-page' },
        },
      },
    ],
  };
}

describe('automatic Goal quota failures', () => {
  it.each(['resume', 'prompt'])(
    'replays a Goal quota failure only until the next %s',
    async (next) => {
      let failFirstPrompt = next === 'prompt';
      const handle = makeChannel({
        promptImpl: () => {
          if (failFirstPrompt) {
            failFirstPrompt = false;
            throw new RequestError(-32603, 'previous failure');
          }
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: persistedPage,
      });
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      try {
        const { sessionId, clientId } = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
        });
        const refresh = async () => {
          const { compactedReplay = [] } = await bridge.loadSession({
            sessionId,
            clientId,
            workspaceCwd: WS_A,
            historyReplay: 'response',
            historyPageSize: 100,
          });
          // Require a persisted page, not the live replay fallback.
          expect(compactedReplay[0]).toMatchObject({
            type: 'session_update',
            data: { content: { text: 'persisted goal' } },
          });
          return compactedReplay.filter((event) => event.type === 'turn_error');
        };
        if (next === 'prompt') {
          // An older prompt may have armed an ordinary retry.
          await expect(
            bridge.sendPrompt(sessionId, {
              sessionId,
              prompt: [{ type: 'text', text: 'previous question' }],
            }),
          ).rejects.toThrow('previous failure');
        }
        const goal = { sessionId, source: 'goal', turnId: 'auto-1' };
        const subscriptionQuota = {
          type: 'subscription_quota',
          memberType: 'plus',
          requestId: 'quota-1',
        };
        await handle.agentConnection.extNotification(
          '_qwencode/start_turn',
          goal,
        );
        await handle.agentConnection.extNotification('_qwencode/end_turn', {
          ...goal,
          reason: 'cancelled',
          promptId: 'p-1',
          subscriptionQuota,
        });
        const code = 'goal_subscription_quota';
        await vi.waitFor(() =>
          expect(bridge.getSessionSummary(sessionId)).toMatchObject({
            hasTurnError: true,
            turnError: { code, message: expect.any(String) },
          }),
        );
        for (let read = 0; read < 2; read++) {
          expect(await refresh()).toMatchObject([
            { promptId: 'p-1', data: { code, subscriptionQuota } },
          ]);
        }

        if (next === 'resume') {
          const resumed = { ...goal, turnId: 'auto-2' };
          await handle.agentConnection.extNotification(
            '_qwencode/start_turn',
            resumed,
          );
          await vi.waitFor(() =>
            expect(bridge.getSessionSummary(sessionId)).toMatchObject({
              hasActivePrompt: true,
              hasTurnError: false,
            }),
          );
          await handle.agentConnection.extNotification('_qwencode/end_turn', {
            ...resumed,
            reason: 'end_turn',
            promptId: 'p-2',
          });
        } else {
          await bridge.sendPrompt(sessionId, {
            sessionId,
            prompt: [{ type: 'text', text: 'new question' }],
            retry: true,
          } as PromptRequest);
          expect(
            handle.agent.promptCalls.at(-1)?._meta?.['qwen.daemon.retry'],
          ).toBeUndefined();
        }
        await vi.waitFor(() =>
          expect(bridge.getSessionSummary(sessionId)).toMatchObject({
            hasActivePrompt: false,
            hasTurnError: false,
          }),
        );
        expect(await refresh()).toEqual([]);
      } finally {
        await bridge.shutdown();
      }
    },
  );

  it('does not append an earlier prompt failure after a successful Goal turn', async () => {
    const handle = makeChannel({
      promptImpl: () => {
        throw new RequestError(-32603, 'first prompt failed');
      },
      extMethodImpl: persistedPage,
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const { sessionId, clientId } = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      await expect(
        bridge.sendPrompt(sessionId, {
          sessionId,
          prompt: [{ type: 'text', text: 'first' }],
        }),
      ).rejects.toThrow('first prompt failed');
      const refresh = () =>
        bridge.loadSession({
          sessionId,
          clientId,
          workspaceCwd: WS_A,
          historyReplay: 'response',
          historyPageSize: 100,
        });
      expect(
        (await refresh()).compactedReplay?.map((event) => event.type),
      ).toEqual(['session_update', 'turn_error']);
      const goal = { sessionId, source: 'goal', turnId: 'new-goal' };
      await handle.agentConnection.extNotification(
        '_qwencode/start_turn',
        goal,
      );
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(sessionId).hasActivePrompt).toBe(true),
      );
      await handle.agentConnection.extNotification('_qwencode/end_turn', {
        ...goal,
        reason: 'end_turn',
        promptId: 'new-1',
      });
      await vi.waitFor(() =>
        expect(bridge.getSessionSummary(sessionId).hasActivePrompt).toBe(false),
      );
      expect(
        (await refresh()).compactedReplay?.map((event) => event.type),
      ).toEqual(['session_update']);
    } finally {
      await bridge.shutdown();
    }
  });

  it.each(['running', 'failed'])(
    'keeps a %s Goal intact when a preempted Goal reports quota late',
    async (state) => {
      const handle = makeChannel();
      const bridge = makeBridge({ channelFactory: async () => handle.channel });
      const abort = new AbortController();
      try {
        const { sessionId } = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
        });
        const start = (turnId: string) =>
          handle.agentConnection.extNotification('_qwencode/start_turn', {
            sessionId,
            source: 'goal',
            turnId,
          });
        const end = (turnId: string) =>
          handle.agentConnection.extNotification('_qwencode/end_turn', {
            sessionId,
            source: 'goal',
            turnId,
            promptId: turnId,
            reason: 'cancelled',
            subscriptionQuota: {
              type: 'subscription_quota',
              requestId: turnId,
            },
          });
        const reported = (async () => {
          for await (const event of bridge.subscribeEvents(sessionId, {
            signal: abort.signal,
          })) {
            if (event.type === 'turn_error' && event.promptId === 'old')
              return event;
          }
          throw new Error('Missing preempted Goal terminal');
        })();
        await start('old');
        await bridge.sendPrompt(sessionId, {
          sessionId,
          prompt: [{ type: 'text', text: 'ordinary' }],
        });
        await start('current');
        if (state === 'failed') await end('current');
        else
          await handle.agentConnection.extNotification(
            RETRY_STATUS_NOTIFICATION_METHOD,
            {
              v: 1,
              sessionId,
              active: true,
              attempt: 1,
              maxRetries: 3,
              delayMs: 1000,
              retryAt: Date.now() + 1000,
            },
          );
        await end('old');
        expect(await reported).toMatchObject({
          data: { subscriptionQuota: { requestId: 'old' } },
        });
        if (state === 'running')
          expect(bridge.getSessionSummary(sessionId)).toMatchObject({
            hasActivePrompt: true,
            hasTurnError: false,
            retryStatus: { attempt: 1 },
          });
        else
          expect(
            bridge.getSessionSummary(sessionId).turnError?.message,
          ).toContain('request_id: current');
      } finally {
        abort.abort();
        await bridge.shutdown();
      }
    },
  );
});
