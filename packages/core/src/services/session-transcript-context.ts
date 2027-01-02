/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stat } from 'node:fs/promises';
import {
  emptyGoalSnapshot,
  type GoalSnapshotV2,
} from '../goals/goal-protocol.js';
import { parseGoalStateRecordPayloadV2 } from '../goals/goal-reducer.js';
import {
  isValidSessionApprovalModePayload,
  isValidSessionModelPayload,
} from './chat-record-validators.js';
import type { ChatRecord } from './chatRecordingService.js';
import type { PersistedTranscriptIndex } from './session-transcript-index-cache.js';

export interface PersistedSessionContext {
  modelId?: string;
  approvalMode?: string;
}

export interface PersistedTranscriptReadDeps {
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
}

async function readOwnedPhysicalIndex(
  deps: PersistedTranscriptReadDeps,
): Promise<PersistedTranscriptIndex | undefined> {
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
  return ownsSession ? physical : undefined;
}

export async function verifyPersistedSessionOwnership(
  deps: PersistedTranscriptReadDeps,
): Promise<boolean> {
  const physical = await readOwnedPhysicalIndex(deps);
  if (!physical) return false;
  await deps.assertUnchanged(physical);
  return true;
}

export async function readPersistedSessionContext(
  deps: PersistedTranscriptReadDeps,
): Promise<PersistedSessionContext | undefined> {
  const physical = await readOwnedPhysicalIndex(deps);
  if (!physical) return undefined;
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

export async function readOwnedPersistedSession<T>(lookup: {
  findSessionIdIgnoringCase: () => Promise<string | undefined>;
  isCaseConflict: (error: unknown) => boolean;
  getLocation: (
    storedId: string,
  ) => Promise<'active' | 'archived' | 'conflict' | undefined>;
  read: (storedId: string, location: 'active' | 'archived') => Promise<T>;
}): Promise<{ storedId: string; value: T } | 'conflict' | undefined> {
  let storedId: string | undefined;
  try {
    storedId = await lookup.findSessionIdIgnoringCase();
  } catch (error) {
    if (lookup.isCaseConflict(error)) return 'conflict';
    throw error;
  }
  if (!storedId) return undefined;
  const location = await lookup.getLocation(storedId);
  if (!location || location === 'conflict') return location;
  return { storedId, value: await lookup.read(storedId, location) };
}

export async function readPersistedSessionGoal(
  deps: PersistedTranscriptReadDeps,
): Promise<GoalSnapshotV2 | undefined> {
  const physical = await readOwnedPhysicalIndex(deps);
  if (!physical) return undefined;
  const index = await deps.readLogicalIndex(physical);
  const candidates: string[] = [];
  for (
    let position = index.runtimeUuids.length - 1;
    position >= 0;
    position--
  ) {
    const uuid = index.runtimeUuids[position]!;
    const entry = index.byUuid.get(uuid);
    if (entry?.type === 'system' && entry.subtype === 'goal_state') {
      candidates.push(uuid);
    }
  }
  let snapshot: GoalSnapshotV2 | undefined;
  if (candidates.length > 0) {
    await deps.readRecords(
      index,
      candidates,
      ({ type, subtype, systemPayload }) => {
        if (type !== 'system' || subtype !== 'goal_state') return true;
        const payload = parseGoalStateRecordPayloadV2(systemPayload);
        if (!payload) return true;
        snapshot = { ...payload.snapshot, activity: 'idle' };
        return false;
      },
    );
  }
  await deps.assertUnchanged(physical);
  return snapshot ?? emptyGoalSnapshot();
}
