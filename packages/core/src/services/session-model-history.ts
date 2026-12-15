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
    Boolean(candidate.authType.trim())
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

export type ModelHistoryEntry = SessionModelRecordPayload & { at?: string };

export function appendModelHistory(
  history: ModelHistoryEntry[],
  record: ChatRecord,
) {
  const add = (payload: unknown, at?: string) => {
    if (!isValidSessionModelPayload(payload)) return;
    const model = normalizeSessionModelPayload(payload);
    const last = history[history.length - 1];
    if (last && sessionModelPayloadsEqual(last, model)) return;
    history.push({ ...model, at });
    if (history.length > 20) history.shift();
  };
  add(record.previousSessionModel);
  add(record.systemPayload, record.timestamp);
}
