/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseHookLifecycle } from '../telemetry/hook-lifecycle-contract.js';
import type { ChatRecord } from './chatRecordingService.js';
import { getRecordRewindId } from './session-api-history.js';
import { readFileHistorySnapshotPayload } from './session-file-history-state.js';

export interface SessionTurnState {
  initialTurn: number;
  turnParentUuids: Array<string | null>;
  turnPromptIds: Array<string | undefined>;
  turnDaemonPromptIds: Array<string | undefined>;
  backgroundNotificationTaskIds: string[];
}

export interface SessionTurnRecordHint {
  promptTurn?: number;
  countsAsUserPrompt: boolean;
  turnParentUuid?: string | null;
  turnPromptId?: string;
  turnDaemonPromptId?: string;
  backgroundNotificationTaskId?: string;
  hookTurn?: { promptId: string; parentUuid: string | null };
}

export class SessionTurnStateAccumulator {
  private maxPromptTurn = 0;
  private userMessageCount = 0;
  private readonly turnParentUuids: Array<string | null> = [];
  private readonly turnPromptIds: Array<string | undefined> = [];
  private readonly turnDaemonPromptIds: Array<string | undefined> = [];
  private readonly backgroundNotificationTaskIds = new Set<string>();
  private readonly hookTurnParents = new Map<string, string | null>();
  private readonly recordedPromptIds = new Set<string>();

  constructor(private readonly sessionId: string) {}

  add(record: ChatRecord): void {
    this.addHint(getSessionTurnRecordHint(record, this.sessionId));
  }

  addHint(hint: SessionTurnRecordHint): void {
    if (
      hint.hookTurn &&
      !this.recordedPromptIds.has(hint.hookTurn.promptId) &&
      !this.hookTurnParents.has(hint.hookTurn.promptId)
    ) {
      this.hookTurnParents.set(
        hint.hookTurn.promptId,
        hint.hookTurn.parentUuid,
      );
    }
    if (hint.countsAsUserPrompt) {
      this.userMessageCount += 1;
    }
    if (hint.promptTurn !== undefined) {
      this.maxPromptTurn = Math.max(this.maxPromptTurn, hint.promptTurn);
    }
    if (hint.turnParentUuid !== undefined) {
      const promptId = hint.turnPromptId;
      this.turnParentUuids.push(
        promptId && this.hookTurnParents.has(promptId)
          ? this.hookTurnParents.get(promptId)!
          : hint.turnParentUuid,
      );
      if (promptId) {
        this.recordedPromptIds.add(promptId);
        this.hookTurnParents.delete(promptId);
      }
      this.turnPromptIds.push(hint.turnPromptId);
      this.turnDaemonPromptIds.push(hint.turnDaemonPromptId);
    }
    if (hint.backgroundNotificationTaskId !== undefined) {
      this.backgroundNotificationTaskIds.add(hint.backgroundNotificationTaskId);
    }
  }

  finish(): SessionTurnState {
    return {
      initialTurn:
        this.maxPromptTurn > 0 ? this.maxPromptTurn : this.userMessageCount,
      turnParentUuids: [...this.turnParentUuids],
      turnPromptIds: [...this.turnPromptIds],
      turnDaemonPromptIds: [...this.turnDaemonPromptIds],
      backgroundNotificationTaskIds: [...this.backgroundNotificationTaskIds],
    };
  }
}

export function getSessionTurnRecordHint(
  record: ChatRecord,
  sessionId: string,
): SessionTurnRecordHint {
  const promptTurn = getLatestSessionPromptTurn(
    getRecordPromptIds(record),
    sessionId,
  );
  const turnParentUuid =
    record.type === 'user' &&
    record.subtype !== 'goal_runtime' &&
    record.subtype !== 'notification' &&
    record.subtype !== 'cron' &&
    record.subtype !== 'mid_turn_user_message' &&
    record.subtype !== 'realtime_message' &&
    record.subtype !== 'agent_mention' &&
    record.subtype !== 'agent_message'
      ? (record.parentUuid ?? null)
      : undefined;
  const backgroundTask =
    record.subtype === 'notification'
      ? (
          record.systemPayload as
            | { backgroundTask?: { taskId?: unknown } }
            | undefined
        )?.backgroundTask
      : undefined;
  const hook =
    record.type === 'system' && record.subtype === 'ui_telemetry'
      ? parseHookLifecycle(
          (record.systemPayload as { uiEvent?: unknown } | undefined)?.uiEvent,
        )
      : undefined;
  return {
    ...(hook && hook.sessionId === sessionId
      ? {
          hookTurn: {
            promptId: hook.promptId,
            parentUuid: record.parentUuid ?? null,
          },
        }
      : {}),
    ...(promptTurn !== undefined ? { promptTurn } : {}),
    countsAsUserPrompt:
      record.sessionId === sessionId && isUserPromptRecord(record),
    ...(turnParentUuid !== undefined
      ? {
          turnParentUuid,
          turnPromptId: getRecordRewindId(record),
          turnDaemonPromptId: record.daemonPromptId,
        }
      : {}),
    ...(typeof backgroundTask?.taskId === 'string'
      ? { backgroundNotificationTaskId: backgroundTask.taskId }
      : {}),
  };
}

export function collectSessionTurnState(
  records: readonly ChatRecord[],
  sessionId: string,
): SessionTurnState {
  const accumulator = new SessionTurnStateAccumulator(sessionId);
  for (const record of records) accumulator.add(record);
  return accumulator.finish();
}

export function computeInitialTurnFromHistory(
  records: readonly ChatRecord[],
  sessionId: string,
): number {
  return collectSessionTurnState(records, sessionId).initialTurn;
}

function getRecordPromptIds(record: ChatRecord): string[] {
  const promptIds: string[] = [];
  const recordPromptId = (record as { promptId?: unknown }).promptId;
  if (typeof recordPromptId === 'string') promptIds.push(recordPromptId);
  const telemetryPromptId = readTelemetryPromptId(record.systemPayload);
  if (telemetryPromptId) promptIds.push(telemetryPromptId);
  const snapshotPayload = readFileHistorySnapshotPayload(record);
  if (snapshotPayload) {
    for (const snapshot of snapshotPayload.snapshots) {
      if (typeof snapshot?.promptId === 'string') {
        promptIds.push(snapshot.promptId);
      }
    }
  }
  return promptIds;
}

function readTelemetryPromptId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || !('uiEvent' in payload)) {
    return undefined;
  }
  const uiEvent = (payload as { uiEvent?: unknown }).uiEvent;
  const hook = parseHookLifecycle(uiEvent);
  if (hook) return hook.promptId;
  if (!uiEvent || typeof uiEvent !== 'object' || !('prompt_id' in uiEvent)) {
    return undefined;
  }
  const promptId = (uiEvent as { prompt_id?: unknown }).prompt_id;
  return typeof promptId === 'string' ? promptId : undefined;
}

export function getLatestSessionPromptTurn(
  promptIds: Iterable<string>,
  sessionId: string,
): number | undefined {
  let latest: number | undefined;
  for (const promptId of promptIds) {
    const turn = parseSessionPromptTurn(promptId, sessionId);
    if (turn !== undefined) latest = Math.max(latest ?? 0, turn);
  }
  return latest;
}

function parseSessionPromptTurn(
  promptId: string,
  sessionId: string,
): number | undefined {
  const promptIdPrefix = `${sessionId}########`;
  if (!promptId.startsWith(promptIdPrefix)) return undefined;
  const suffix = promptId.slice(promptIdPrefix.length);
  if (!/^\d+$/.test(suffix)) return undefined;
  const turn = Number(suffix);
  return Number.isSafeInteger(turn + 1) ? turn : undefined;
}

function isUserPromptRecord(record: ChatRecord): boolean {
  if (
    record.type !== 'user' ||
    record.subtype === 'realtime_message' ||
    // Session multi-agent records never start a main-model turn.
    record.subtype === 'agent_mention' ||
    record.subtype === 'agent_message'
  ) {
    return false;
  }
  return (
    record.message?.parts?.some(
      (part) => typeof part.text === 'string' && part.text.trim().length > 0,
    ) ?? false
  );
}
