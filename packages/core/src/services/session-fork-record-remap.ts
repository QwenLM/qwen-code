/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isLifecycleUiTelemetryEvent } from '../utils/transcript-records.js';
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
import { remapSessionArtifactPayloadForFork } from './session-artifact-persistence.js';
import {
  slimUiTelemetryEventForPersistence,
  type PersistableUiTelemetryEvent,
} from './ui-telemetry-persistence-slim.js';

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
  const remap = (id: string) =>
    remapForkPromptId(id, sourceSessionId, newSessionId);
  const fork = { ...snapshot, promptId: remap(snapshot.promptId) };
  if (snapshot.rewinds) {
    fork.rewinds = Object.fromEntries(
      Object.entries(snapshot.rewinds).map(([file, rewind]) => [
        file,
        { ...rewind, targetPromptId: remap(rewind.targetPromptId) },
      ]),
    );
  }
  return fork;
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
        uiEvent: slimUiTelemetryEventForPersistence({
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
        } as unknown as PersistableUiTelemetryEvent),
      } as unknown as ChatRecord['systemPayload'];
    }
    if (payload?.uiEvent && typeof payload.uiEvent === 'object') {
      return {
        ...payload,
        uiEvent: slimUiTelemetryEventForPersistence(
          payload.uiEvent as unknown as PersistableUiTelemetryEvent,
        ),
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
