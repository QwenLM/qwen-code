/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  mockChat,
  mockConfig,
  mockGoalRuntime,
  boundGoalHost,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { goalPauseReasonForFailure } from '@qwen-code/qwen-code-core';
import type * as core from '@qwen-code/qwen-code-core';

describe('Session', () => {
  setupSessionTests();

  describe('pre-model Goal settlement', () => {
    it('pauses the Goal when a pre-model turn fails instead of requeueing it forever', async () => {
      const permit: core.GoalTurnPermit = {
        goalId: 'goal-1',
        revision: 1,
        turnId: 'turn-pre-model-failure',
      };
      const turnKey = 'goal-runtime:turn-pre-model-failure';
      const secondPermit: core.GoalTurnPermit = {
        goalId: 'goal-1',
        revision: 1,
        turnId: 'turn-pre-model-failure-retry',
      };
      const secondTurnKey = 'goal-runtime:turn-pre-model-failure-retry';
      let snapshot: core.GoalSnapshotV2 = {
        v: 2,
        activity: 'running',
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
      mockGoalRuntime.getSnapshot.mockImplementation(() => snapshot);
      mockGoalRuntime.dispatch.mockImplementation(
        async (request: core.GoalControlRequest) => {
          if (request.action === 'pause' && snapshot.goal) {
            snapshot = {
              ...snapshot,
              goal: { ...snapshot.goal, status: 'paused' },
            };
          }
          return { snapshot };
        },
      );
      mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
        key === turnKey
          ? permit
          : key === secondTurnKey
            ? secondPermit
            : undefined,
      );
      const host = boundGoalHost!;
      const startSpy = vi.spyOn(host, 'startGoalTurn');
      mockGoalRuntime.releaseTurn.mockImplementation(
        async (_key: string, options?: { requeue?: boolean }) => {
          // Mirror the runtime's queueContinuation: a requeue while the Goal
          // is still active mints and starts a fresh continuation turn.
          if (
            options?.requeue !== false &&
            snapshot.goal?.status === 'active'
          ) {
            await host.startGoalTurn({
              permit: secondPermit,
              continuationContext: 'check weather',
            });
          }
          return true;
        },
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());
      vi.mocked(mockConfig.assertCanStartTurn).mockRejectedValueOnce(
        new Error('recording barrier failed'),
      );

      await host.startGoalTurn({
        permit,
        continuationContext: 'check weather',
      });

      await vi.waitFor(() => {
        expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
          action: 'pause',
          expectedGoalId: permit.goalId,
          expectedRevision: permit.revision,
          reason: goalPauseReasonForFailure('recording barrier failed'),
        });
      });
      expect(snapshot.goal?.status).toBe('paused');
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    });
  });
});
