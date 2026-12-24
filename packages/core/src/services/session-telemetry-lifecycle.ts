/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRootAgentToolOwnerResolver } from '../agents/agent-transcript.js';
import type { Storage } from '../config/storage.js';
import {
  readDeletedTelemetryIds,
  TELEMETRY_DELETION_FIELDS,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  remapForkPromptId,
  remapSystemPayloadForFork,
} from './session-fork-record-remap.js';
import {
  filterActiveTelemetrySidecarRecords,
  mergeTelemetryRecordsIntoMessages,
  readSessionTelemetrySidecarRecords,
  sessionTelemetrySidecarPath,
  writeSessionTelemetrySidecarRecords,
} from './session-telemetry-sidecar.js';

interface TelemetrySource {
  storage: Storage;
  chatsDir: string;
  sessionId: string;
  records: readonly ChatRecord[];
  activeMessages: ChatRecord[];
}

async function readActiveTelemetry({
  storage,
  chatsDir,
  sessionId,
  records,
  activeMessages,
}: TelemetrySource) {
  const deletedTelemetry: TelemetryDeletionIds = {};
  for (const field of TELEMETRY_DELETION_FIELDS) {
    const deletedIds = new Set<string>();
    for (const record of records) {
      if (record.sessionId !== sessionId) continue;
      for (const id of readDeletedTelemetryIds(record, field) ?? []) {
        deletedIds.add(id);
      }
    }
    if (deletedIds.size > 0) deletedTelemetry[field] = [...deletedIds];
  }
  const sidecar = await readSessionTelemetrySidecarRecords(
    sessionTelemetrySidecarPath(chatsDir, sessionId),
  );
  const activeTelemetry = filterActiveTelemetrySidecarRecords(sidecar, {
    sessionId,
    activeUuids: new Set(activeMessages.map((message) => message.uuid)),
    deletedTelemetry,
    resolveRootAgentToolOwner: createRootAgentToolOwnerResolver(
      storage.getProjectDir(),
      sessionId,
    ),
  });
  return { activeTelemetry, deletedTelemetry };
}

export async function restoreSessionTelemetry(source: TelemetrySource) {
  const { activeTelemetry, deletedTelemetry } =
    await readActiveTelemetry(source);
  return {
    deletedTelemetry,
    messages:
      activeTelemetry.length > 0
        ? mergeTelemetryRecordsIntoMessages(
            source.activeMessages,
            activeTelemetry,
          )
        : source.activeMessages,
  };
}

export async function copyForkTelemetrySidecar(
  source: TelemetrySource & {
    newSessionId: string;
    projectRoot: string;
    forked: readonly ChatRecord[];
    nearestRetainedPredecessor: ReadonlyMap<string, string | null>;
    warn: (message: string) => void;
  },
): Promise<void> {
  const {
    sessionId: sourceSessionId,
    chatsDir,
    newSessionId,
    projectRoot,
    forked,
    nearestRetainedPredecessor,
    warn,
  } = source;
  try {
    const { activeTelemetry } = await readActiveTelemetry(source);
    const forkedUuids = new Set(forked.map((record) => record.uuid));
    const forkedTelemetry = activeTelemetry.map((record) => {
      const next: ChatRecord = {
        ...record,
        sessionId: newSessionId,
        cwd: projectRoot,
        systemPayload: remapSystemPayloadForFork(
          record,
          sourceSessionId,
          newSessionId,
          new Map(),
        ),
        ...(typeof record.promptId === 'string'
          ? {
              promptId: remapForkPromptId(
                record.promptId,
                sourceSessionId,
                newSessionId,
              ),
            }
          : {}),
        parentUuid:
          record.parentUuid === null
            ? null
            : forkedUuids.has(record.parentUuid)
              ? record.parentUuid
              : (nearestRetainedPredecessor.get(record.parentUuid) ?? null),
        forkedFrom: {
          sessionId: sourceSessionId,
          messageUuid: record.uuid,
        },
      };
      for (const field of TELEMETRY_DELETION_FIELDS) delete next[field];
      return next;
    });
    await writeSessionTelemetrySidecarRecords(
      sessionTelemetrySidecarPath(chatsDir, newSessionId),
      forkedTelemetry,
    );
  } catch (error) {
    warn(
      `branch committed session=${newSessionId} but its telemetry sidecar could not be copied from ${sourceSessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
