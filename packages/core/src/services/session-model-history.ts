import type {
  ChatRecord,
  SessionModelRecordPayload,
} from './chatRecordingService.js';
import { stripRuntimeSnapshotPrefix } from '../utils/runtimeModelPrefix.js';

export function isValidSessionModelPayload(
  payload: unknown,
): payload is SessionModelRecordPayload {
  const candidate = payload as SessionModelRecordPayload | null | undefined;
  return (
    typeof candidate?.modelId === 'string' &&
    Boolean(candidate.modelId.trim()) &&
    typeof candidate.authType === 'string' &&
    Boolean(candidate.authType.trim()) &&
    (candidate.baseUrl === undefined ||
      typeof candidate.baseUrl === 'string') &&
    (candidate.isRuntime === undefined ||
      typeof candidate.isRuntime === 'boolean')
  );
}

export function normalizeSessionModelPayload(
  payload: SessionModelRecordPayload,
): SessionModelRecordPayload {
  const normalized: SessionModelRecordPayload = {
    modelId: stripRuntimeSnapshotPrefix(payload.modelId.trim()),
    authType: payload.authType.trim(),
  };
  if (payload.baseUrl !== undefined) {
    normalized.baseUrl = payload.baseUrl;
  }
  if (payload.isRuntime) {
    normalized.isRuntime = true;
  }
  return normalized;
}

export function sessionModelPayloadsEqual(
  a: SessionModelRecordPayload,
  b: SessionModelRecordPayload,
): boolean {
  return (
    a.modelId === b.modelId &&
    a.authType === b.authType &&
    (a.baseUrl ?? '') === (b.baseUrl ?? '') &&
    Boolean(a.isRuntime) === Boolean(b.isRuntime)
  );
}

export function resolvePreviousSessionModel(
  payload: SessionModelRecordPayload,
  current: SessionModelRecordPayload | undefined,
  before: SessionModelRecordPayload | undefined,
): SessionModelRecordPayload | undefined {
  if (!before || !isValidSessionModelPayload(before)) return undefined;
  const normalizedBefore = normalizeSessionModelPayload(before);
  if (sessionModelPayloadsEqual(normalizedBefore, payload)) return undefined;
  if (current && sessionModelPayloadsEqual(current, normalizedBefore)) {
    return undefined;
  }
  return normalizedBefore;
}

export type ModelHistoryEntry = SessionModelRecordPayload & {
  at?: string;
  recordUuid?: string;
  turnCount?: number;
};

export function filterModelHistoryForDroppedRecords(
  history: readonly ModelHistoryEntry[],
  droppedRecordUuids: ReadonlySet<string>,
): ModelHistoryEntry[] {
  return history.filter(
    (entry) => !entry.recordUuid || !droppedRecordUuids.has(entry.recordUuid),
  );
}

export function prepareReattachedModelRecord(
  record: ChatRecord,
  base: ChatRecord,
  turnCount: number,
): ChatRecord {
  const reattached: ChatRecord = {
    ...record,
    ...base,
    type: 'system',
    subtype: record.subtype,
    ...(record.subtype === 'session_model'
      ? { modelHistoryTurnCount: turnCount }
      : {}),
  };
  if (record.subtype === 'session_model') {
    delete reattached.previousSessionModel;
  }
  return reattached;
}

export function appendModelHistory(
  history: ModelHistoryEntry[],
  record: ChatRecord,
) {
  const recordUuid =
    typeof record.uuid === 'string' && record.uuid ? record.uuid : undefined;
  const turnCount =
    typeof record.modelHistoryTurnCount === 'number' &&
    Number.isInteger(record.modelHistoryTurnCount) &&
    record.modelHistoryTurnCount >= 0
      ? record.modelHistoryTurnCount
      : undefined;
  const add = (payload: unknown, at?: string) => {
    if (!isValidSessionModelPayload(payload)) return;
    const model = normalizeSessionModelPayload(payload);
    const last = history[history.length - 1];
    if (last && sessionModelPayloadsEqual(last, model)) return;
    history.push({
      ...model,
      at,
      ...(recordUuid ? { recordUuid } : {}),
      ...(turnCount !== undefined ? { turnCount } : {}),
    });
    if (history.length > 20) history.shift();
  };
  add(record.previousSessionModel);
  add(record.systemPayload, record.timestamp);
}

export function filterModelHistoryForRewind(
  history: readonly ModelHistoryEntry[],
  targetTurnIndex: number,
  turnParentUuids: ReadonlyArray<string | null | undefined>,
  activeBranchRecords: readonly ChatRecord[],
): ModelHistoryEntry[] {
  const targetParentUuid = turnParentUuids[targetTurnIndex] ?? null;
  if (targetParentUuid === null) return [];
  const targetParentIndex = activeBranchRecords.findIndex(
    (entry) => entry.uuid === targetParentUuid,
  );
  const droppedRecordUuids = new Set(
    (targetParentIndex < 0
      ? activeBranchRecords
      : activeBranchRecords.slice(targetParentIndex + 1)
    ).map((entry) => entry.uuid),
  );
  const branchKnown = targetParentIndex >= 0;
  return history.filter((entry) => {
    if (entry.recordUuid && droppedRecordUuids.has(entry.recordUuid)) {
      return false;
    }
    if (entry.turnCount !== undefined) {
      return entry.turnCount <= targetTurnIndex;
    }
    return branchKnown;
  });
}
