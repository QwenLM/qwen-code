/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseGoalStateRecordPayloadV2 } from '../goals/goal-reducer.js';
import type { GoalStateRecordPayloadV2 } from '../goals/goal-protocol.js';
import type { ChatRecord } from './chatRecordingService.js';
import { SessionTurnStateAccumulator } from './session-turn-state.js';

type GoalStateReappendBase = Omit<
  ChatRecord,
  'message' | 'tokens' | 'model' | 'toolCallsMetadata'
>;

export interface GoalStateBranchState {
  payload: GoalStateRecordPayloadV2 | undefined;
  recordUuid: string | undefined;
  turnCount: number | undefined;
  chainComplete: boolean;
}

export function goalBranchAfterWrite(
  state: GoalStateBranchState,
  payload: GoalStateRecordPayloadV2,
  recordUuid: string,
  turnCount: number,
): GoalStateBranchState {
  return { ...state, payload, recordUuid, turnCount };
}

export function emptyGoalStateBranch(
  chainComplete = true,
): GoalStateBranchState {
  return {
    payload: undefined,
    recordUuid: undefined,
    turnCount: undefined,
    chainComplete,
  };
}

export function seedGoalStateBranch(
  state: GoalStateBranchState,
  records: readonly ChatRecord[] | undefined,
  sessionId: string,
): GoalStateBranchState {
  if (!records) return state;
  const turns = new SessionTurnStateAccumulator(sessionId);
  let next = state;
  for (const record of records) {
    turns.add(record);
    const payload =
      record.subtype === 'goal_state'
        ? parseGoalStateRecordPayloadV2(record.systemPayload)
        : undefined;
    if (!payload) continue;
    next = {
      ...next,
      payload,
      recordUuid: record.uuid,
      turnCount: turns.finish().turnParentUuids.length,
    };
  }
  return next;
}

export function planGoalStateReappend(
  state: GoalStateBranchState,
  records: readonly ChatRecord[],
  turnCount: number,
  base: GoalStateReappendBase,
  targetTurnIndex?: number,
): { state: GoalStateBranchState; record: ChatRecord } | undefined {
  if (!state.payload) return undefined;
  const onChain =
    state.recordUuid !== undefined &&
    records.some((record) => record.uuid === state.recordUuid);
  const survivedByTurn =
    !state.chainComplete &&
    targetTurnIndex !== undefined &&
    state.turnCount !== undefined &&
    state.turnCount <= targetTurnIndex;
  if (onChain || survivedByTurn) return undefined;
  const goal = state.payload.snapshot.goal;
  const cursorId = goal?.evidenceCursor.recordId;
  const cursorSurvives =
    typeof cursorId === 'string' &&
    records.some((record) => record.uuid === cursorId);
  const payload =
    !goal || cursorSurvives
      ? state.payload
      : {
          ...state.payload,
          snapshot: {
            ...state.payload.snapshot,
            goal: {
              ...goal,
              evidenceCursor: { recordId: base.uuid },
            },
          },
        };
  return {
    state: {
      ...state,
      payload,
      recordUuid: base.uuid,
      turnCount,
    },
    record: {
      ...base,
      type: 'system',
      subtype: 'goal_state',
      provenance: 'goal_control',
      systemPayload: payload,
    } as ChatRecord,
  };
}

export function takeGoalStateReappend(
  state: GoalStateBranchState,
  records: readonly ChatRecord[],
  turnCount: number,
  base: GoalStateReappendBase,
  targetTurnIndex?: number,
): ChatRecord | undefined {
  const planned = planGoalStateReappend(
    state,
    records,
    turnCount,
    base,
    targetTurnIndex,
  );
  if (!planned) return undefined;
  Object.assign(state, planned.state);
  return planned.record;
}
