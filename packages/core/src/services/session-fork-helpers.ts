/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  isGeneratedUiStateRecord,
  isLifecycleUiTelemetryEvent,
  selectActiveGeneratedUiStateRecordUuids,
} from '../utils/transcript-records.js';
import type {
  ChatRecord,
  FileHistorySnapshotRecordPayload,
  MicrocompactionRecordPayload,
} from './chatRecordingService.js';
import {
  deserializeSnapshots,
  serializeSnapshot,
  type FileHistorySnapshot,
} from './fileHistoryService.js';
import { readFileHistorySnapshotPayload } from './session-file-history-state.js';
import {
  isSessionArtifactRecord,
  remapSessionArtifactPayloadForFork,
  selectActiveSideArtifactRecordUuids,
} from './session-artifact-persistence.js';

export function remapForkPromptId(
  promptId: string,
  sourceSessionId: string,
  newSessionId: string,
): string {
  const sourcePrefix = `${sourceSessionId}########`;
  if (!promptId.startsWith(sourcePrefix)) {
    return promptId;
  }
  return `${newSessionId}########${promptId.slice(sourcePrefix.length)}`;
}

export function remapSnapshotPromptId(
  snapshot: FileHistorySnapshot,
  sourceSessionId: string,
  newSessionId: string,
): FileHistorySnapshot {
  return {
    ...snapshot,
    promptId: remapForkPromptId(
      snapshot.promptId,
      sourceSessionId,
      newSessionId,
    ),
  };
}

function remapFileHistorySnapshotPayload(
  payload: ChatRecord['systemPayload'],
  sourceSessionId: string,
  newSessionId: string,
): ChatRecord['systemPayload'] {
  const filePayload = payload as FileHistorySnapshotRecordPayload | undefined;
  if (!Array.isArray(filePayload?.snapshots)) return payload;

  try {
    const snapshots = deserializeSnapshots(filePayload.snapshots).map(
      (snapshot) =>
        serializeSnapshot(
          remapSnapshotPromptId(snapshot, sourceSessionId, newSessionId),
        ),
    );
    return { snapshots };
  } catch {
    return payload;
  }
}

export function remapSystemPayloadForFork(
  record: ChatRecord,
  sourceSessionId: string,
  newSessionId: string,
  remappedArtifactIds: Map<string, string>,
): ChatRecord['systemPayload'] {
  if (record.type !== 'system') return record.systemPayload;
  const remapPromptId = (promptId: string) =>
    remapForkPromptId(promptId, sourceSessionId, newSessionId);
  if (record.subtype === 'chat_compression') {
    const payload = record.systemPayload as
      | { promptIds?: Array<string | null> }
      | undefined;
    if (!Array.isArray(payload?.promptIds)) return record.systemPayload;
    return {
      ...(payload ?? {}),
      promptIds: payload.promptIds.map((promptId) =>
        typeof promptId === 'string' ? remapPromptId(promptId) : promptId,
      ),
    } as ChatRecord['systemPayload'];
  }
  if (record.subtype === 'microcompaction') {
    const payload = record.systemPayload as
      | MicrocompactionRecordPayload
      | undefined;
    if (!Array.isArray(payload?.edits)) return record.systemPayload;
    return {
      edits: payload.edits.map((edit) =>
        typeof edit?.promptId === 'string'
          ? { ...edit, promptId: remapPromptId(edit.promptId) }
          : edit,
      ),
    };
  }
  if (record.subtype === 'file_history_snapshot') {
    return remapFileHistorySnapshotPayload(
      record.systemPayload,
      sourceSessionId,
      newSessionId,
    );
  }
  if (record.subtype === 'ui_telemetry') {
    let payload = record.systemPayload as
      | { uiEvent?: Record<string, unknown>; rootAgentPromptId?: string }
      | undefined;
    if (typeof payload?.rootAgentPromptId === 'string') {
      payload = {
        ...payload,
        rootAgentPromptId: remapPromptId(payload.rootAgentPromptId),
      };
    }
    if (isLifecycleUiTelemetryEvent(payload?.uiEvent)) {
      const event = payload!.uiEvent!;
      return {
        ...payload,
        uiEvent: {
          ...event,
          sessionId: newSessionId,
          ...(event['event.name'] === 'request_lifecycle' ||
          event['event.name'] === 'hook_lifecycle'
            ? {
                promptId:
                  typeof event['promptId'] === 'string' &&
                  event['promptId'].startsWith(`${sourceSessionId}#`)
                    ? `${newSessionId}${event['promptId'].slice(sourceSessionId.length)}`
                    : event['promptId'],
              }
            : {}),
        },
      } as unknown as ChatRecord['systemPayload'];
    }
    const promptId = payload?.uiEvent?.['prompt_id'];
    const sourcePrefix = `${sourceSessionId}#`;
    const remapEventPrompt =
      typeof promptId === 'string' && promptId.startsWith(sourcePrefix);
    const adjustment = payload?.uiEvent?.['tool_api_overlap_adjustment'] as
      | { promptId?: unknown }
      | undefined;
    if (remapEventPrompt || typeof adjustment?.promptId === 'string') {
      return {
        ...(payload ?? {}),
        uiEvent: {
          ...payload?.uiEvent,
          ...(remapEventPrompt
            ? {
                prompt_id: `${newSessionId}${promptId.slice(sourceSessionId.length)}`,
              }
            : {}),
          ...(typeof adjustment?.promptId === 'string'
            ? {
                tool_api_overlap_adjustment: {
                  ...adjustment,
                  promptId: remapPromptId(adjustment.promptId),
                },
              }
            : {}),
        },
      } as unknown as ChatRecord['systemPayload'];
    }
    return payload as ChatRecord['systemPayload'];
  }
  if (
    record.subtype === 'session_artifact_event' ||
    record.subtype === 'session_artifact_snapshot'
  ) {
    return remapSessionArtifactPayloadForFork(
      record.systemPayload,
      sourceSessionId,
      newSessionId,
      remappedArtifactIds,
    ) as ChatRecord['systemPayload'];
  }
  return record.systemPayload;
}

/**
 * Side records hang beside the active tail without moving it: session
 * artifacts and Generated UI view state. A fork keeps their attachment.
 */
export function isForkSideRecord(record: ChatRecord): boolean {
  return isSessionArtifactRecord(record) || isGeneratedUiStateRecord(record);
}

/**
 * Artifacts can be registered before the first prompt; these valid
 * sessions have no conversation turns at all — every record is system
 * metadata (creation-time records such as session_source/session_model,
 * titles, artifact events, UI state). The gate states that property
 * instead of enumerating subtypes, so every creation-time record the
 * product writes before the first prompt keeps it true, today and later.
 * Shared by the library mutation guard and the load-time sidecar seed so
 * both accept the same transcript shape. Deliberately NOT
 * `!records.some(isTranscriptConversationRecord)`: that predicate counts
 * creation-time system metadata (e.g. session_source) as conversation
 * records and would re-break the daemon creation shape.
 */
export function isSideRecordsOnlyTranscript(records: ChatRecord[]): boolean {
  return records.every((record) => record.type === 'system');
}

/**
 * The records fed to the artifact rebuild: a side-records-only journal
 * feeds the whole transcript, any other journal only its active-branch
 * side records. Shared by the load-time seed (both restore funnels) and
 * the library mutation guard so the composition cannot drift.
 */
export function artifactRebuildRecords(
  records: ChatRecord[],
  messages: ChatRecord[],
): ChatRecord[] {
  return isSideRecordsOnlyTranscript(records)
    ? records
    : includeActiveSideArtifactRecords(records, messages);
}

export function includeActiveSideArtifactRecords(
  records: ChatRecord[],
  activeRecords: ChatRecord[],
): ChatRecord[] {
  const activeByUuid = new Map(
    activeRecords.map((record) => [record.uuid, record]),
  );
  const activeUuids = activeRecords.map((record) => record.uuid);
  const artifactUuids = new Set([
    ...selectActiveSideArtifactRecordUuids(records, activeUuids),
    ...selectActiveGeneratedUiStateRecordUuids(records, activeUuids),
  ]);
  const selected: ChatRecord[] = [];
  for (const record of records) {
    const activeRecord = activeByUuid.get(record.uuid);
    if (activeRecord) {
      selected.push(activeRecord);
      activeByUuid.delete(record.uuid);
      continue;
    }
    if (artifactUuids.has(record.uuid)) selected.push(record);
  }
  return selected;
}

export function collectFileHistorySnapshotPromptIds(
  records: ChatRecord[],
): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    const payload = readFileHistorySnapshotPayload(record);
    if (!payload) continue;
    try {
      for (const snapshot of deserializeSnapshots(payload.snapshots)) {
        ids.add(snapshot.promptId);
      }
    } catch {
      // Malformed snapshot records are ignored the same way loadSession does.
    }
  }
  return ids;
}

export function collectReferencedFileHistoryBackupNames(
  records: readonly ChatRecord[],
): Set<string> {
  const names = new Set<string>();
  for (const record of records) {
    const payload = readFileHistorySnapshotPayload(
      record as Pick<ChatRecord, 'type' | 'subtype' | 'systemPayload'>,
    );
    if (!payload) continue;
    for (const snapshot of payload.snapshots) {
      if (
        !snapshot ||
        typeof snapshot !== 'object' ||
        !snapshot.trackedFileBackups ||
        typeof snapshot.trackedFileBackups !== 'object'
      ) {
        continue;
      }
      for (const backup of [
        ...Object.values(snapshot.trackedFileBackups),
        ...Object.values(snapshot.diffAfterBackups ?? {}),
      ]) {
        if (
          backup &&
          backup.failed !== true &&
          typeof backup.backupFileName === 'string' &&
          backup.backupFileName.length > 0 &&
          backup.backupFileName !== '.' &&
          backup.backupFileName !== '..' &&
          path.basename(backup.backupFileName) === backup.backupFileName
        ) {
          names.add(backup.backupFileName);
        }
      }
    }
  }
  return names;
}
