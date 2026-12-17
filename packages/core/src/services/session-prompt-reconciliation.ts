/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import {
  detectTurnInterruption,
  effectiveHistoryEnd,
  TURN_INTERRUPTION_HISTORY_TAIL_COUNT,
} from '../core/turn-interruption.js';
import type {
  ChatRecord,
  SlashCommandRecordPayload,
} from './chatRecordingService.js';
import { isApiHistoryCompressionCandidate } from './session-api-history.js';
import { isBareTextPart } from '../utils/typed-prompt.js';

export const SESSION_PROMPT_RECONCILIATION_META_KEY =
  'qwen.session.promptReconciliation';

export interface SessionPromptReconciliationTarget {
  v: 1;
  promptId: string;
  at: number;
  tailUuid?: string;
  latestOtherTerminalAt: number;
  wedgedOtherTerminal: boolean;
}

export interface SessionPromptReconciliationResult
  extends SessionPromptReconciliationTarget {
  outcome: 'completed' | 'interrupted' | 'unknown';
}

export function isSessionPromptReconciliationTarget(
  value: unknown,
): value is SessionPromptReconciliationTarget {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record['v'] === 1 &&
    typeof record['promptId'] === 'string' &&
    record['promptId'].length > 0 &&
    typeof record['at'] === 'number' &&
    Number.isFinite(record['at']) &&
    (record['tailUuid'] === undefined ||
      (typeof record['tailUuid'] === 'string' &&
        record['tailUuid'].length > 0)) &&
    typeof record['latestOtherTerminalAt'] === 'number' &&
    Number.isFinite(record['latestOtherTerminalAt']) &&
    typeof record['wedgedOtherTerminal'] === 'boolean'
  );
}

export function isSessionPromptReconciliationResult(
  value: unknown,
): value is SessionPromptReconciliationResult {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    isSessionPromptReconciliationTarget(value) &&
    (record['outcome'] === 'completed' ||
      record['outcome'] === 'interrupted' ||
      record['outcome'] === 'unknown')
  );
}

export function matchesSessionPromptReconciliationTarget(
  candidate: SessionPromptReconciliationTarget | undefined,
  target: SessionPromptReconciliationTarget | undefined,
): boolean {
  return (
    candidate !== undefined &&
    target !== undefined &&
    candidate.v === target.v &&
    candidate.promptId === target.promptId &&
    candidate.at === target.at &&
    candidate.tailUuid === target.tailUuid &&
    candidate.latestOtherTerminalAt === target.latestOtherTerminalAt &&
    candidate.wedgedOtherTerminal === target.wedgedOtherTerminal
  );
}

/**
 * Intentionally mirrored from `isCompletedLocalSlashCommandInput` in
 * `session-api-history.ts` rather than shared: the accumulator passes
 * `lastMaterialRecord` (which does not skip `provenance: 'system'` and clears
 * after a pop), while this loop passes `lastVisibleNonSystem` (which skips
 * them and never clears). Wiring the wrong cursor across modules causes
 * notification-interleaved turns to pop in one module and not the other.
 *
 * The input-part SHAPE is shared, though: `isBareTextPart` is the
 * accumulator's own test, which also accepts the typed-prompt mark. A copied
 * key count would drift the first time core relaxes it.
 */
function isLocalSlashCommandResult(
  record: ChatRecord,
  previous: ChatRecord | undefined,
): boolean {
  if (record.subtype !== 'slash_command') return false;
  const payload = record.systemPayload as SlashCommandRecordPayload | undefined;
  const items = payload?.outputHistoryItems;
  const parts = previous?.message?.parts;
  const first = parts?.[0];
  return (
    payload?.phase === 'result' &&
    payload.sentToModel !== true &&
    Array.isArray(items) &&
    items.length > 0 &&
    items.every((item) => item?.['type'] === 'assistant') &&
    previous?.type === 'user' &&
    previous.subtype === undefined &&
    previous.message?.role === 'user' &&
    parts?.length === 1 &&
    first !== undefined &&
    isBareTextPart(first) &&
    first.text === payload.rawCommand
  );
}

function tailHoldsAnyFunctionCall(history: Content[]): boolean {
  const last = history.at(-1);
  if (last?.role !== 'model') return false;
  return (last.parts ?? []).some((part) => part.functionCall !== undefined);
}

function isAttributableVisibleRecord(record: ChatRecord): boolean {
  return (
    record.type !== 'system' &&
    Boolean(record.message) &&
    record.subtype !== 'realtime_message' &&
    record.provenance !== 'system' &&
    record.subtype !== 'agent_mention' &&
    record.subtype !== 'agent_message'
  );
}

export function classifySessionPromptReconciliation(input: {
  target: SessionPromptReconciliationTarget;
  messages: readonly ChatRecord[];
  apiHistory: readonly Content[];
  completedToolCallIds?: readonly string[];
}): 'completed' | 'interrupted' | 'unknown' {
  const { target, messages, apiHistory, completedToolCallIds } = input;
  if (target.wedgedOtherTerminal) return 'unknown';
  const admissionMarker = target.tailUuid;
  let markerIndex = -1;
  if (admissionMarker !== undefined) {
    markerIndex = messages.findIndex(
      (record) => record.uuid === admissionMarker,
    );
    const wroteAfterMarker = messages
      .slice(Math.max(0, markerIndex + 1))
      .some(isAttributableVisibleRecord);
    if (markerIndex < 0 || !wroteAfterMarker) return 'unknown';
  }

  let lastVisibleWriteMs = NaN;
  let lastVisibleNonSystem: ChatRecord | undefined;
  let compressedAfterAdmission = false;
  let localCommandLastUserUuid: string | undefined;
  const isAfterAdmission = (index: number, writeMs: number): boolean =>
    admissionMarker !== undefined
      ? index > markerIndex
      : Number.isFinite(writeMs) && writeMs >= target.at;
  for (let index = 0; index < messages.length; index++) {
    const record = messages[index]!;
    const writeMs = Date.parse(record.timestamp);
    if (record.type === 'system') {
      if (isApiHistoryCompressionCandidate(record)) {
        if (isAfterAdmission(index, writeMs)) compressedAfterAdmission = true;
      } else if (
        isAfterAdmission(index, writeMs) &&
        isLocalSlashCommandResult(record, lastVisibleNonSystem)
      ) {
        localCommandLastUserUuid = lastVisibleNonSystem?.uuid;
      }
      continue;
    }
    if (!isAttributableVisibleRecord(record)) continue;
    if (Number.isFinite(writeMs)) lastVisibleWriteMs = writeMs;
    lastVisibleNonSystem = record;
  }
  if (
    compressedAfterAdmission ||
    !Number.isFinite(lastVisibleWriteMs) ||
    lastVisibleWriteMs <= target.at ||
    lastVisibleWriteMs <= target.latestOtherTerminalAt
  ) {
    return 'unknown';
  }

  const classifiableEnd = effectiveHistoryEnd(apiHistory);
  const historyTail = apiHistory.slice(
    Math.max(0, classifiableEnd - TURN_INTERRUPTION_HISTORY_TAIL_COUNT),
    classifiableEnd,
  );
  const verdict = detectTurnInterruption(historyTail, completedToolCallIds);
  const interrupted =
    verdict.kind !== 'none' || tailHoldsAnyFunctionCall(historyTail);
  const lastVisibleNonSystemType = lastVisibleNonSystem?.type;
  if (
    !interrupted &&
    lastVisibleNonSystemType !== 'assistant' &&
    lastVisibleNonSystemType !== 'tool_result' &&
    localCommandLastUserUuid !== lastVisibleNonSystem?.uuid
  ) {
    return 'unknown';
  }
  return interrupted ? 'interrupted' : 'completed';
}

export function buildSessionPromptReconciliationResult(input: {
  target: SessionPromptReconciliationTarget | undefined;
  messages?: readonly ChatRecord[];
  runtimeUuids?: readonly string[];
  recordsByUuid?: ReadonlyMap<string, ChatRecord> | undefined;
  apiHistory: readonly Content[];
  completedToolCallIds?: readonly string[];
}): SessionPromptReconciliationResult | undefined {
  if (!input.target) return undefined;
  let messages: readonly ChatRecord[];
  if (input.messages !== undefined) {
    messages = input.messages;
  } else {
    if (!input.runtimeUuids || !input.recordsByUuid) return undefined;
    const collected: ChatRecord[] = [];
    for (const uuid of input.runtimeUuids) {
      const record = input.recordsByUuid.get(uuid);
      if (!record) return undefined;
      collected.push(record);
    }
    messages = collected;
  }
  return {
    ...input.target,
    outcome: classifySessionPromptReconciliation({
      target: input.target,
      messages,
      apiHistory: input.apiHistory,
      completedToolCallIds: input.completedToolCallIds,
    }),
  };
}

export function withSessionPromptReconciliation<
  T extends { runtime: { apiHistory: readonly Content[] } },
>(
  projection: T,
  target: SessionPromptReconciliationTarget | undefined,
  messagesOrRecords:
    | readonly ChatRecord[]
    | ReadonlyMap<string, ChatRecord>
    | undefined,
  completedToolCallIds?: readonly string[],
  runtimeUuids?: readonly string[],
): T & { promptReconciliation?: SessionPromptReconciliationResult } {
  const apiHistory = projection.runtime.apiHistory;
  const promptReconciliation = buildSessionPromptReconciliationResult(
    Array.isArray(messagesOrRecords)
      ? {
          target,
          messages: messagesOrRecords,
          apiHistory,
          completedToolCallIds,
        }
      : {
          target,
          runtimeUuids,
          recordsByUuid: messagesOrRecords as
            | ReadonlyMap<string, ChatRecord>
            | undefined,
          apiHistory,
          completedToolCallIds,
        },
  );
  return promptReconciliation
    ? { ...projection, promptReconciliation }
    : projection;
}
