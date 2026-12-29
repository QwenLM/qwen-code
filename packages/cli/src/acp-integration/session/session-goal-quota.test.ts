/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SendMessageOptions } from '@qwen-code/qwen-code-core/core/client.js';
import { describe, it, expect, vi } from 'vitest';
import {
  setupSessionTests,
  boundGoalHost,
  mockClient,
  mockChat,
  mockGoalRuntime,
  mockLlmClient,
} from './__tests__/session-test-fixture.js';

describe('automatic Goal quota terminal', () => {
  setupSessionTests();
  it.each(['quota', 'manual'])(
    'ends a shared Goal once when a %s pause aborts the stream',
    async (pause) => {
      const permit = {
        goalId: 'goal-1',
        revision: 1,
        turnId: 'shared-pause',
      };
      const quota = {
        type: 'subscription_quota' as const,
        memberType: 'plus',
        resetAt: 1800000000,
        requestId: 'quota-request',
      };

      mockGoalRuntime.getSnapshot.mockReturnValue({
        v: 2,
        activity: 'running',
        goal: {
          goalId: permit.goalId,
          revision: permit.revision,
          objective: 'check weather',
          status: 'active',
          evidenceCursor: { recordId: 'cursor-1' },
          turnCount: 0,
          activeTimeMs: 0,
          tokensUsed: 0,
          createdAt: 1234,
          updatedAt: 1234,
        },
      });
      mockGoalRuntime.permitForTurn.mockReturnValue(permit);
      let pushes = 0;
      Object.assign(mockChat, { getUserContentPushCount: () => pushes });
      const send = vi.fn(async function* (
        _parts: unknown,
        _signal: AbortSignal,
        _promptId: string,
        options: Partial<SendMessageOptions>,
      ) {
        pushes++;
        // The pause preempts ACP before the error can be yielded or thrown.
        if (pause === 'quota') {
          options.getInterruptedGoalPauseReason?.({
            failure: 'credits exhausted',
            subscriptionQuota: quota,
          });
        }
        mockGoalRuntime.permitForTurn.mockReturnValue(undefined);
        boundGoalHost!.preemptGoalTurn('Goal pause');
        yield* [];
      });
      Object.assign(mockLlmClient, {
        admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
        sendMessageStream: send,
      });
      await boundGoalHost!.startGoalTurn({
        permit,
        continuationContext: 'check weather',
      });
      const terminals = () =>
        vi
          .mocked(mockClient.extNotification)
          .mock.calls.filter(([method]) => method === '_qwencode/end_turn');
      await vi.waitFor(() => expect(terminals()).toHaveLength(1));
      expect(send).toHaveBeenCalledOnce();
      const [, signal, promptId] = send.mock.calls[0];
      expect(signal.aborted).toBe(true);
      const [, terminal] = terminals()[0];
      expect(terminal).toMatchObject({
        source: 'goal',
        turnId: permit.turnId,
        promptId,
        reason: 'cancelled',
      });
      if (pause === 'quota')
        expect(terminal).toHaveProperty('subscriptionQuota', quota);
      else expect(terminal).not.toHaveProperty('subscriptionQuota');
    },
  );
});
