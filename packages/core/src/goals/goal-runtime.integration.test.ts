/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { GoalEvidenceRecord } from './goal-evidence.js';
import type { GoalVerifier } from './goal-verifier.js';
import type {
  GoalStateRecordPayloadV2,
  GoalTurnPermit,
  TranscriptCursor,
} from './goal-protocol.js';
import {
  createGoalRuntime,
  type GoalJournal,
  type GoalTurnHost,
} from './goal-runtime.js';

const FORMER_GOAL_CONTINUATION_LIMIT = 50;

function journal(): GoalJournal {
  let cursor: TranscriptCursor = { recordId: null };
  return {
    getTranscriptCursor: () => ({ ...cursor }),
    async recordGoalState(
      recordUuid: string,
      _payload: GoalStateRecordPayloadV2,
    ): Promise<void> {
      cursor = { recordId: recordUuid };
    },
  };
}

describe('Goal runtime host integration', () => {
  it('keeps sequential automatic admissions independent beyond the former fixed limit', async () => {
    const turns = FORMER_GOAL_CONTINUATION_LIMIT + 25;
    const started: GoalTurnPermit[] = [];
    const host: GoalTurnHost = {
      startGoalTurn: vi.fn(async ({ permit }) => {
        started.push(structuredClone(permit));
      }),
      preemptGoalTurn: vi.fn(),
    };
    const runtime = createGoalRuntime({ journal: journal() });
    runtime.bindHost(host);
    await runtime.dispatch({ action: 'create', objective: 'ship' });

    for (let turn = 0; turn < turns; turn += 1) {
      const permit = started[turn];
      expect(permit).toBeDefined();
      await runtime.finishTurn(permit!);
    }

    expect(started).toHaveLength(turns + 1);
    expect(new Set(started.map(({ turnId }) => turnId)).size).toBe(turns + 1);
    expect(runtime.getSnapshot()).toMatchObject({
      activity: 'running',
      goal: { status: 'active', turnCount: turns },
    });
  });

  it('gives queued user input priority over automatic continuation', async () => {
    const started: GoalTurnPermit[] = [];
    const runtime = createGoalRuntime({ journal: journal() });
    runtime.bindHost({
      async startGoalTurn({ permit }) {
        started.push(structuredClone(permit));
      },
      preemptGoalTurn: vi.fn(),
    });
    await runtime.dispatch({ action: 'create', objective: 'ship' });
    const automaticPermit = started[0]!;

    expect(runtime.beginTurn('real-user-key')).toBeUndefined();
    await runtime.finishTurn(automaticPermit);

    const userPermit = runtime.permitForTurn('real-user-key');
    expect(userPermit).toBeDefined();
    expect(started).toHaveLength(1);
    await runtime.finishTurn(userPermit!);
    expect(started).toHaveLength(2);
  });
});

describe('Goal completion interrupted by steering', () => {
  async function setup() {
    const records: GoalEvidenceRecord[] = [];
    const turns: Array<Parameters<GoalTurnHost['startGoalTurn']>[0]> = [];
    const hasPendingSteer = vi.fn(() => false);
    const verifier = vi.fn<GoalVerifier>().mockResolvedValue({
      decision: 'accept',
      reason: 'Verified',
      usage: { totalTokenCount: 37 },
    });
    const runtime = createGoalRuntime({
      journal: journal(),
      evidenceSource: {
        flush: async () => {},
        readActiveTranscriptChain: async () => records,
      },
      verifier,
    });
    runtime.bindHost({
      hasPendingSteer,
      isBackgroundShellRunning: (id) => id === 'bg_1',
      async startGoalTurn(input) {
        turns.push(input);
      },
      preemptGoalTurn: vi.fn(),
    });
    await runtime.dispatch({
      action: 'create',
      objective: 'Report the result',
    });
    records.push({
      uuid: runtime.getSnapshot().goal!.evidenceCursor.recordId!,
      type: 'system',
      subtype: 'goal_state',
    });
    const first = turns[0]!.permit;
    runtime.recordTerminalProposal(first, {
      status: 'complete',
      reason: 'Reported the result',
    });
    return { runtime, first, turns, hasPendingSteer, verifier, records };
  }

  it.each(['accept', 'reject'] as const)(
    'reviews the user answer after a stale %s without another worker turn',
    async (decision) => {
      const { runtime, first, turns, hasPendingSteer, verifier, records } =
        await setup();
      verifier.mockImplementationOnce(async () => {
        hasPendingSteer.mockReturnValue(true);
        return {
          decision,
          reason: 'Old verdict',
          usage: { totalTokenCount: 11 },
        };
      });
      await runtime.finishTurn(first);
      const user = turns[1]!.permit;
      hasPendingSteer.mockReturnValue(false);
      records.push(
        {
          uuid: 'follow-up',
          type: 'user',
          provenance: 'real_user',
          goalContext: user,
          message: { parts: [{ text: 'Report the failed case too' }] },
        },
        {
          uuid: 'answer',
          type: 'assistant',
          provenance: 'assistant_output',
          goalContext: user,
          message: { parts: [{ text: 'OK-29 and P0-02' }] },
        },
      );
      await runtime.finishTurn(user, { completedUserTurn: true });
      expect(verifier).toHaveBeenCalledTimes(2);
      expect(verifier.mock.lastCall![0]).toMatchObject({
        currentTurnId: user.turnId,
        recheckAfterSteer: true,
        evidence: [
          { proofKind: 'delivered_output' },
          { proofKind: 'user_input' },
        ],
      });
      expect(runtime.getSnapshot().goal).toMatchObject({
        status: 'complete',
        tokensUsed: 48,
        turnCount: 2,
      });
      expect(turns).toHaveLength(2);
    },
  );

  it('continues with missing evidence feedback and consumes the deferred check once', async () => {
    const { runtime, first, turns, hasPendingSteer, verifier } = await setup();
    hasPendingSteer.mockReturnValue(true);
    await runtime.finishTurn(first);
    hasPendingSteer.mockReturnValue(false);
    verifier.mockResolvedValueOnce({
      decision: 'reject',
      reason: 'Missing the second file',
    });
    await runtime.finishTurn(turns[1]!.permit, { completedUserTurn: true });
    expect(turns[2]?.verifierFeedback).toBe('Missing the second file');
    await runtime.finishTurn(turns[2]!.permit, { completedUserTurn: true });
    expect(verifier).toHaveBeenCalledOnce();
  });

  it('prefers an explicit shell wait over a deferred completion', async () => {
    const { runtime, first, turns, hasPendingSteer, verifier } = await setup();
    hasPendingSteer.mockReturnValue(true);
    await runtime.finishTurn(first);
    hasPendingSteer.mockReturnValue(false);
    const user = turns[1]!.permit;
    expect(runtime.requestShellWait?.(user, 'bg_1')).toBe(true);
    await runtime.finishTurn(user, { completedUserTurn: true });
    expect(turns[2]?.waitForShellId).toBe('bg_1');
    expect(verifier).not.toHaveBeenCalled();
  });

  it('prefers a new proposal over a deferred completion', async () => {
    const { runtime, first, turns, hasPendingSteer, verifier } = await setup();
    hasPendingSteer.mockReturnValue(true);
    await runtime.finishTurn(first);
    hasPendingSteer.mockReturnValue(false);
    const user = turns[1]!.permit;
    runtime.recordTerminalProposal(user, {
      status: 'blocked',
      blockerKind: 'authority',
      reason: 'Need approval',
    });
    await runtime.finishTurn(user, { completedUserTurn: true });
    expect(verifier).toHaveBeenCalledOnce();
    expect(runtime.getSnapshot().goal?.status).toBe('blocked');
  });
});
