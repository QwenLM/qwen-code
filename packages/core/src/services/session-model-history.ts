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

export function prepareSessionModelWrite(
  payload: SessionModelRecordPayload,
  current: SessionModelRecordPayload | undefined,
  before: SessionModelRecordPayload | undefined,
  history: readonly ModelHistoryEntry[],
  base: ChatRecord,
  turnCount: number,
):
  | {
      normalized: SessionModelRecordPayload;
      record: ChatRecord;
      nextHistory: ModelHistoryEntry[];
    }
  | undefined {
  const normalized = normalizeSessionModelPayload(payload);
  const previousSessionModel = resolvePreviousSessionModel(
    normalized,
    current,
    before,
  );
  if (
    current !== undefined &&
    sessionModelPayloadsEqual(current, normalized) &&
    !previousSessionModel
  ) {
    return undefined;
  }
  const record: ChatRecord = {
    ...base,
    type: 'system',
    subtype: 'session_model',
    ...(previousSessionModel ? { previousSessionModel } : {}),
    modelHistoryTurnCount: turnCount,
    systemPayload: normalized,
  };
  const nextHistory = history.slice();
  appendModelHistory(nextHistory, record);
  return { normalized, record, nextHistory };
}

export function rebuildModelHistoryFromRecords(
  records: readonly ChatRecord[],
): ModelHistoryEntry[] {
  const history: ModelHistoryEntry[] = [];
  for (const record of records) {
    if (record.subtype === 'session_model') {
      appendModelHistory(history, record);
    }
  }
  return history;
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
  const branchKnown = targetParentIndex >= 0;
  const keptRecordUuids = new Set<string>();
  for (let i = 0; i <= targetTurnIndex && i < turnParentUuids.length; i++) {
    const parentUuid = turnParentUuids[i];
    if (typeof parentUuid === 'string' && parentUuid) {
      keptRecordUuids.add(parentUuid);
    }
  }
  if (branchKnown) {
    for (let i = 0; i <= targetParentIndex; i++) {
      keptRecordUuids.add(activeBranchRecords[i].uuid);
    }
  }
  const droppedRecordUuids = new Set(
    (branchKnown
      ? activeBranchRecords.slice(targetParentIndex + 1)
      : activeBranchRecords
    ).map((entry) => entry.uuid),
  );
  return history.filter((entry) => {
    if (entry.recordUuid) {
      if (keptRecordUuids.has(entry.recordUuid)) {
        return true;
      }
      if (droppedRecordUuids.has(entry.recordUuid)) {
        return false;
      }
    }
    if (entry.turnCount !== undefined) {
      return entry.turnCount <= targetTurnIndex;
    }
    return branchKnown;
  });
}
