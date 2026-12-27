/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { createRootAgentToolOwnerResolver } from '../agents/agent-transcript.js';
import type { Storage } from '../config/storage.js';
import {
  TELEMETRY_DELETION_FIELDS,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  filterActiveTelemetrySidecarRecords,
  mergeTelemetryRecordsIntoMessages,
  readSessionTelemetrySidecarHookRecords,
  readSessionTelemetrySidecarRecords,
  selectPageTelemetrySidecarRecords,
  sessionTelemetrySidecarPath,
  statSessionTelemetrySidecar,
} from './session-telemetry-sidecar.js';
import type { PersistedTranscriptIndex as TranscriptIndex } from './session-transcript-index-cache.js';
import { tryFilterSidecarHooksWithProjection } from './session-transcript-projection-telemetry-filter.js';
import {
  buildHookTurnAggregate,
  getCachedProjectionHookTurn,
  setCachedProjectionHookTurn,
  type CachedHookTurnAggregate,
  type CompactTurnHookProjection,
} from './session-transcript-turn-projection.js';

export async function readActiveTelemetry(
  storage: Storage,
  sessionId: string,
  source: TranscriptIndex | CompactTurnHookProjection,
  promptId?: string,
) {
  const { filePath } = source;
  const index = 'runtimeUuids' in source ? source : undefined;
  const deletedTelemetry: TelemetryDeletionIds = {};
  for (const field of TELEMETRY_DELETION_FIELDS) {
    const ids = index?.deletedTelemetry?.[field];
    if (ids) deletedTelemetry[field] = [...ids];
  }
  const sidecarPath = sessionTelemetrySidecarPath(
    path.dirname(filePath),
    sessionId,
  );
  const records =
    promptId === undefined
      ? await readSessionTelemetrySidecarRecords(sidecarPath)
      : await readSessionTelemetrySidecarHookRecords(
          sidecarPath,
          sessionId,
          promptId,
        );
  return {
    deletedTelemetry,
    sidecar: filterActiveTelemetrySidecarRecords(records, {
      sessionId,
      activeUuids: index && new Set(index.runtimeUuids),
      deletedTelemetry,
      resolveRootAgentToolOwner: createRootAgentToolOwnerResolver(
        storage.getProjectDir(),
        sessionId,
      ),
    }),
  };
}

export async function readProjectedHookTurn(
  storage: Storage,
  sessionId: string,
  projection: CompactTurnHookProjection,
  promptId: string,
  estimateHookTurnBytes: (turn: CachedHookTurnAggregate) => number,
  forEachRecord: (onRecord: (record: ChatRecord) => void) => Promise<void>,
  loadFullIndex?: () => Promise<TranscriptIndex | undefined>,
): Promise<CachedHookTurnAggregate | undefined> {
  const sidecarPath = sessionTelemetrySidecarPath(
    path.dirname(projection.filePath),
    sessionId,
  );
  const sidecarStat = await statSessionTelemetrySidecar(sidecarPath);
  const cached = getCachedProjectionHookTurn<CachedHookTurnAggregate>(
    projection,
    promptId,
    sidecarStat.signature,
  );
  if (cached) return cached;

  const rawSidecar = sidecarStat.exists
    ? await readSessionTelemetrySidecarHookRecords(
        sidecarPath,
        sessionId,
        promptId,
      )
    : [];
  let sidecar: ChatRecord[] = [];
  if (rawSidecar.length > 0) {
    const resolveRootAgentToolOwner = createRootAgentToolOwnerResolver(
      storage.getProjectDir(),
      sessionId,
    );
    const filteredWithProjection = tryFilterSidecarHooksWithProjection({
      rawSidecar,
      sessionId,
      telemetryFilter: projection.telemetryFilter,
      leafUuid: projection.leafUuid,
      knownActiveTurnUuids: () => {
        const known = new Set<string>();
        known.add(projection.leafUuid);
        if (projection.anchorBaseLeafUuid) {
          known.add(projection.anchorBaseLeafUuid);
        }
        for (const turn of projection.navigationTurns) {
          known.add(turn.turnId);
          if (turn.finalAssistantRecordId) {
            known.add(turn.finalAssistantRecordId);
          }
        }
        return known;
      },
      uuidBloom: projection.appendState?.uuidBloom,
      resolveRootAgentToolOwner,
    });
    if (filteredWithProjection !== undefined) {
      sidecar = filteredWithProjection;
    } else {
      const fullIndex = loadFullIndex ? await loadFullIndex() : undefined;
      const deletedTelemetry: TelemetryDeletionIds = {};
      for (const field of TELEMETRY_DELETION_FIELDS) {
        const ids = fullIndex?.deletedTelemetry?.[field];
        if (ids) deletedTelemetry[field] = [...ids];
      }
      sidecar = filterActiveTelemetrySidecarRecords(rawSidecar, {
        sessionId,
        activeUuids: fullIndex && new Set(fullIndex.runtimeUuids),
        deletedTelemetry,
        resolveRootAgentToolOwner,
      });
    }
  }
  const turn = await buildHookTurnAggregate({
    sessionId,
    promptId,
    initialPartial: !projection.sourceReadComplete || projection.hasGaps,
    hasTurnPromptId: () => projection.turnPromptIds.has(promptId),
    forEachRecord,
    extraRecords: sidecar,
  });
  if (turn) {
    const afterStat = sidecarStat.exists
      ? await statSessionTelemetrySidecar(sidecarPath)
      : sidecarStat;
    if (afterStat.signature === sidecarStat.signature) {
      setCachedProjectionHookTurn(
        projection,
        promptId,
        turn,
        estimateHookTurnBytes(turn),
        sidecarStat.signature,
      );
    }
  }
  return turn;
}

export async function mergeReplayTelemetry(
  storage: Storage,
  sessionId: string,
  index: TranscriptIndex,
  replayRecords: ChatRecord[],
) {
  const anchorRecordId = replayRecords[0]?.uuid;
  const telemetry = await readActiveTelemetry(storage, sessionId, index);
  if (replayRecords.length && telemetry.sidecar.length) {
    const replayUuids = new Set(replayRecords.map((record) => record.uuid));
    const replaySidecar = telemetry.sidecar.filter((record) =>
      record.parentUuid === null
        ? replayUuids.has(index.firstRecordUuid)
        : replayUuids.has(record.parentUuid),
    );
    if (replaySidecar.length) {
      replayRecords.splice(
        0,
        replayRecords.length,
        ...mergeTelemetryRecordsIntoMessages(replayRecords, replaySidecar),
      );
    }
  }
  return { ...telemetry, anchorRecordId };
}

export async function mergePageTelemetry(
  storage: Storage,
  sessionId: string,
  index: TranscriptIndex,
  records: ChatRecord[],
): Promise<ChatRecord[]> {
  if (!records.length) return records;
  const { sidecar } = await readActiveTelemetry(storage, sessionId, index);
  const pageTelemetry = selectPageTelemetrySidecarRecords(
    sidecar,
    records,
    sessionId,
  );
  return pageTelemetry.length
    ? mergeTelemetryRecordsIntoMessages(records, pageTelemetry)
    : records;
}

export async function resolveTelemetryBeforeRecordPosition(
  storage: Storage,
  sessionId: string,
  index: TranscriptIndex,
  beforeRecordId: string,
): Promise<number> {
  const { sidecar } = await readActiveTelemetry(storage, sessionId, index);
  const record = sidecar.find((item) => item.uuid === beforeRecordId);
  if (!record) return -1;
  if (record.parentUuid === null) {
    return index.replayUuids.findIndex(
      (uuid) => index.byUuid.get(uuid)?.parentUuid === null,
    );
  }
  return index.replayUuids.indexOf(record.parentUuid);
}
