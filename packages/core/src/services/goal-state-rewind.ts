/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { selectGoalRecoveryFromRecords } from '../goals/goal-persistence.js';
import { parseGoalStateRecordPayloadV2 } from '../goals/goal-reducer.js';
import type { GoalStateRecordPayloadV2 } from '../goals/goal-protocol.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  SessionTurnStateAccumulator,
  type SessionTurnRecordHint,
} from './session-turn-state.js';

type GoalStateReappendBase = Omit<
  ChatRecord,
  'message' | 'tokens' | 'model' | 'toolCallsMetadata'
>;

export interface GoalStateAnchor {
  recordUuid: string;
  turnCount: number;
  cursorTurnCount?: number;
}

export interface GoalStateBranchState {
  payload: GoalStateRecordPayloadV2 | undefined;
  recordUuid: string | undefined;
  turnCount: number | undefined;
  cursorTurnCount: number | undefined;
  priorCursorRecordId: string | undefined;
  priorCursorTurnCount: number | undefined;
  chainComplete: boolean;
}

export function goalStateRecordingFields(
  selection: {
    recovery: { kind: string; payload?: GoalStateRecordPayloadV2 };
    sourceUuid?: string;
  },
  countTurns: (sourceUuid: string) => number | undefined,
): {
  goalState?: GoalStateRecordPayloadV2;
  goalStateAnchor?: {
    recordUuid: string;
    turnCount: number;
    cursorTurnCount?: number;
  };
} {
  if (selection.recovery.kind !== 'v2' || !selection.sourceUuid) return {};
  const payload = selection.recovery.payload;
  const turnCount = countTurns(selection.sourceUuid);
  if (!payload || turnCount === undefined) return { goalState: payload };
  const cursorId = payload.snapshot.goal?.evidenceCursor.recordId;
  const cursorTurnCount =
    typeof cursorId === 'string' ? countTurns(cursorId) : undefined;
  return {
    goalState: payload,
    goalStateAnchor: {
      recordUuid: selection.sourceUuid,
      turnCount,
      ...(cursorTurnCount !== undefined ? { cursorTurnCount } : {}),
    },
  };
}

function cursorTurnCountOf(
  records: readonly ChatRecord[],
  sessionId: string,
  payload: GoalStateRecordPayloadV2,
): number | undefined {
  const cursorId = payload.snapshot.goal?.evidenceCursor.recordId;
  return typeof cursorId === 'string'
    ? goalStateTurnCountFromRecords(records, sessionId, cursorId)
    : undefined;
}

function cursorIsAbsent(
  state: GoalStateBranchState,
  cursorId: string,
  recordUuid: string,
  records: readonly ChatRecord[],
  retainedTurnCount: number,
): boolean {
  if (cursorId === recordUuid) return false;
  if (state.chainComplete) {
    return !records.some((record) => record.uuid === cursorId);
  }
  if (
    state.payload?.snapshot.goal?.evidenceCursor.recordId === cursorId &&
    state.cursorTurnCount !== undefined
  ) {
    return state.cursorTurnCount > retainedTurnCount;
  }
  if (
    state.priorCursorRecordId === cursorId &&
    state.priorCursorTurnCount !== undefined
  ) {
    return state.priorCursorTurnCount > retainedTurnCount;
  }
  return !state.chainComplete;
}

function cursorTurnCountAtWrite(
  cursorId: string | undefined,
  recordUuid: string,
  tipUuid: string | null,
  records: readonly ChatRecord[],
  sessionTurnCount: number,
  previous: GoalStateBranchState,
): number | undefined {
  if (typeof cursorId !== 'string') return undefined;
  if (cursorId === recordUuid || cursorId === tipUuid) return sessionTurnCount;
  const index = records.findIndex((record) => record.uuid === cursorId);
  if (index >= 0) {
    const turns = new SessionTurnStateAccumulator(records[index]!.sessionId);
    let atCursor = 0;
    let atEnd = 0;
    for (let i = 0; i < records.length; i++) {
      turns.add(records[i]!);
      atEnd = turns.finish().turnParentUuids.length;
      if (i === index) atCursor = atEnd;
    }
    return sessionTurnCount - (atEnd - atCursor);
  }
  if (previous.payload?.snapshot.goal?.evidenceCursor.recordId === cursorId) {
    return previous.cursorTurnCount;
  }
  if (previous.priorCursorRecordId === cursorId) {
    return previous.priorCursorTurnCount;
  }
  return undefined;
}

export function persistedGoalStatePayload(
  payload: GoalStateRecordPayloadV2,
  recordUuid: string,
  state: GoalStateBranchState,
  records: readonly ChatRecord[],
  retainedTurnCount: number,
): GoalStateRecordPayloadV2 {
  const snapshot = { ...payload.snapshot, activity: 'idle' as const };
  const goal = snapshot.goal;
  const cursorId = goal?.evidenceCursor.recordId;
  if (
    goal &&
    typeof cursorId === 'string' &&
    cursorIsAbsent(state, cursorId, recordUuid, records, retainedTurnCount)
  ) {
    snapshot.goal = { ...goal, evidenceCursor: { recordId: recordUuid } };
  }
  return { ...payload, snapshot };
}

export class GoalStateBranch {
  state: GoalStateBranchState = emptyGoalStateBranch();

  reset(chainComplete = true): void {
    this.state = emptyGoalStateBranch(chainComplete);
  }

  restoreProjected(state: {
    goalState?: GoalStateRecordPayloadV2;
    goalStateAnchor?: {
      recordUuid: string;
      turnCount: number;
      cursorTurnCount?: number;
    };
  }): void {
    this.reset(false);
    this.state.payload = parseGoalStateRecordPayloadV2(state.goalState);
    this.state.recordUuid = state.goalStateAnchor?.recordUuid;
    this.state.turnCount = state.goalStateAnchor?.turnCount;
    this.state.cursorTurnCount = state.goalStateAnchor?.cursorTurnCount;
  }

  adoptChain(records: readonly ChatRecord[]): void {
    this.seed(records);
    this.state.chainComplete = true;
  }

  seed(records: readonly ChatRecord[] | undefined): void {
    this.state = seedGoalStateBranch(
      this.state,
      records,
      records?.[0]?.sessionId ?? '',
    );
  }

  startWrite(
    payload: GoalStateRecordPayloadV2,
    recordUuid: string,
    records: readonly ChatRecord[],
    turnCount: number,
    tipUuid: string | null,
  ): { payload: GoalStateRecordPayloadV2; previous: GoalStateBranchState } {
    const persisted = persistedGoalStatePayload(
      payload,
      recordUuid,
      this.state,
      records,
      turnCount,
    );
    const previous = this.state;
    const cursorId = persisted.snapshot.goal?.evidenceCursor.recordId;
    this.state = {
      ...goalBranchAfterWrite(previous, persisted, recordUuid, turnCount),
      cursorTurnCount: cursorTurnCountAtWrite(
        typeof cursorId === 'string' ? cursorId : undefined,
        recordUuid,
        tipUuid,
        records,
        turnCount,
        previous,
      ),
      priorCursorRecordId: previous.priorCursorRecordId,
      priorCursorTurnCount: previous.priorCursorTurnCount,
    };
    return { payload: persisted, previous };
  }

  restore(previous: GoalStateBranchState): void {
    this.state = previous;
  }

  releaseMirror(): void {
    this.state = { ...this.state, chainComplete: false };
  }

  takeReappend(
    records: readonly ChatRecord[],
    turnCount: number,
    base: GoalStateReappendBase,
    targetTurnIndex?: number,
  ): ChatRecord | undefined {
    return takeGoalStateReappend(
      this.state,
      records,
      turnCount,
      base,
      targetTurnIndex,
    );
  }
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
    cursorTurnCount: undefined,
    priorCursorRecordId: undefined,
    priorCursorTurnCount: undefined,
    chainComplete,
  };
}

export function seedGoalStateBranch(
  state: GoalStateBranchState,
  records: readonly ChatRecord[] | undefined,
  sessionId: string,
): GoalStateBranchState {
  if (!records) return state;
  const selection = selectGoalRecoveryFromRecords(records);
  if (selection.recovery.kind !== 'v2' || !selection.sourceUuid) return state;
  const turnCount = goalStateTurnCountFromRecords(
    records,
    sessionId,
    selection.sourceUuid,
  );
  return {
    ...state,
    payload: selection.recovery.payload,
    recordUuid: selection.sourceUuid,
    turnCount,
    cursorTurnCount: cursorTurnCountOf(
      records,
      sessionId,
      selection.recovery.payload,
    ),
  };
}

export function activeTranscriptChain(
  records: readonly ChatRecord[],
  leafUuid: string,
): ChatRecord[] {
  const byUuid = new Map(records.map((record) => [record.uuid, record]));
  const chain: ChatRecord[] = [];
  const seen = new Set<string>();
  let uuid: string | null = leafUuid;
  while (uuid && !seen.has(uuid)) {
    seen.add(uuid);
    const record = byUuid.get(uuid);
    if (!record) break;
    chain.push(record);
    uuid = record.parentUuid;
  }
  return chain.reverse();
}

export function goalStateTurnCountFromRecords(
  records: readonly ChatRecord[],
  sessionId: string,
  sourceUuid: string,
): number | undefined {
  const turns = new SessionTurnStateAccumulator(sessionId);
  for (const record of records) {
    turns.add(record);
    if (record.uuid === sourceUuid) {
      return turns.finish().turnParentUuids.length;
    }
  }
  return undefined;
}

export function goalStateTurnCountFromHints(
  uuids: readonly string[],
  hintOf: (uuid: string) => SessionTurnRecordHint | undefined,
  sessionId: string,
  sourceUuid: string,
): number | undefined {
  const turns = new SessionTurnStateAccumulator(sessionId);
  for (const uuid of uuids) {
    const hint = hintOf(uuid);
    if (hint) turns.addHint(hint);
    if (uuid === sourceUuid) return turns.finish().turnParentUuids.length;
  }
  return undefined;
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
  if (onChain) return undefined;
  if (!state.chainComplete) {
    if (
      targetTurnIndex === undefined ||
      state.turnCount === undefined ||
      state.turnCount <= targetTurnIndex
    ) {
      return undefined;
    }
  }
  const goal = state.payload.snapshot.goal;
  const cursorId = goal?.evidenceCursor.recordId;
  const retainedTurnCount = targetTurnIndex ?? turnCount;
  const cursorSurvives =
    typeof cursorId === 'string' &&
    !cursorIsAbsent(state, cursorId, base.uuid, records, retainedTurnCount);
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
      cursorTurnCount: cursorSurvives ? state.cursorTurnCount : turnCount,
      priorCursorRecordId:
        !cursorSurvives && typeof cursorId === 'string'
          ? cursorId
          : state.priorCursorRecordId,
      priorCursorTurnCount:
        !cursorSurvives && typeof cursorId === 'string'
          ? state.cursorTurnCount
          : state.priorCursorTurnCount,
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
