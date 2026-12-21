/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stat } from 'node:fs/promises';
import {
  isValidSessionApprovalModePayload,
  isValidSessionModelPayload,
  type ChatRecord,
} from './chatRecordingService.js';
import type { PersistedTranscriptIndex } from './session-transcript-index-cache.js';

export interface PersistedSessionContext {
  modelId?: string;
  approvalMode?: string;
}

export async function readPersistedSessionContext(deps: {
  filePath: string;
  readIndex: (
    snapshot: Pick<
      PersistedTranscriptIndex,
      'filePath' | 'fileIdentity' | 'snapshotSize' | 'lastUpdated'
    >,
  ) => Promise<PersistedTranscriptIndex>;
  isMissing: (error: unknown) => boolean;
  validateFirstRecord: (record: ChatRecord) => boolean | Promise<boolean>;
  readLogicalIndex: (
    index: PersistedTranscriptIndex,
  ) => Promise<PersistedTranscriptIndex>;
  readRecords: (
    index: PersistedTranscriptIndex,
    uuids: string[],
    visit: (record: ChatRecord) => boolean | void | Promise<boolean | void>,
  ) => Promise<void>;
  assertUnchanged: (index: PersistedTranscriptIndex) => Promise<void>;
}): Promise<PersistedSessionContext | undefined> {
  let physical: PersistedTranscriptIndex;
  try {
    const { dev, ino, size, mtimeMs } = await stat(deps.filePath);
    physical = await deps.readIndex({
      filePath: deps.filePath,
      fileIdentity: { dev, ino },
      snapshotSize: size,
      lastUpdated: new Date(mtimeMs).toISOString(),
    });
  } catch (error) {
    if (deps.isMissing(error)) return undefined;
    throw error;
  }
  let ownsSession = false;
  await deps.readRecords(
    physical,
    [physical.firstRecordUuid],
    async (record) => {
      ownsSession = await deps.validateFirstRecord(record);
    },
  );
  if (!ownsSession) return undefined;
  const index = await deps.readLogicalIndex(physical);
  const candidates: string[] = [];
  for (
    let position = index.runtimeUuids.length - 1;
    position >= 0;
    position--
  ) {
    const uuid = index.runtimeUuids[position]!;
    const entry = index.byUuid.get(uuid);
    if (
      entry?.type === 'system' &&
      (entry.subtype === 'session_model' ||
        entry.subtype === 'session_approval_mode')
    ) {
      candidates.push(uuid);
    }
  }
  const result: PersistedSessionContext = {};
  await deps.readRecords(index, candidates, ({ subtype, systemPayload }) => {
    if (
      subtype === 'session_model' &&
      result.modelId === undefined &&
      isValidSessionModelPayload(systemPayload)
    ) {
      result.modelId = systemPayload.modelId;
    }
    if (
      subtype === 'session_approval_mode' &&
      result.approvalMode === undefined &&
      isValidSessionApprovalModePayload(systemPayload)
    ) {
      result.approvalMode = systemPayload.mode;
    }
    return result.modelId === undefined || result.approvalMode === undefined;
  });
  await deps.assertUnchanged(physical);
  return result;
}
