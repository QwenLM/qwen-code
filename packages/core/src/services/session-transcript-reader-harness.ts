/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Storage } from '../config/storage.js';
import type { ChatRecord, TitleSource } from './chatRecordingService.js';
import type { SessionExecutionEngineState } from './session-execution-engine.js';
import type {
  PersistedPhysicalRecordHint as PhysicalRecordHint,
  PersistedRecordSegment as RecordSegment,
  PersistedTranscriptFileIdentity as SessionTranscriptFileIdentity,
  PersistedTranscriptIndex as TranscriptIndex,
  PersistedUuidIndexEntry as UuidIndexEntry,
} from './session-transcript-index-cache.js';
import {
  EmptySessionTranscriptError,
  getSessionTranscriptMaxLineBytes,
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
} from './session-transcript-reader.js';
import {
  getHarnessDirForState,
  inspectHarnessTranscriptSnapshotAsync,
  isLegacyChatsDirPath,
  readHarnessTranscriptFullAsync,
  resolveTranscriptPathForStateSync,
  sniffTranscriptFileFormatAsync,
} from './harness-transcript-io.js';

const harnessProjectionTitles = new WeakMap<
  TranscriptIndex,
  { title?: string; source?: TitleSource }
>();

export function resolveReaderSessionFilePath(
  storage: Storage,
  sessionId: string,
  archiveState: 'active' | 'archived',
): string {
  const chatsDir =
    archiveState === 'archived'
      ? path.join(storage.getProjectDir(), 'chats', 'archive')
      : path.join(storage.getProjectDir(), 'chats');
  return resolveTranscriptPathForStateSync(
    chatsDir,
    getHarnessDirForState(
      storage.getRuntimeBaseDir(),
      storage.getProjectRoot(),
      archiveState,
    ),
    sessionId,
  ).filePath;
}

export function readPersistedTitleSync(
  index: TranscriptIndex,
  sessionId: string,
  readLegacy: (filePath: string) => { title?: string; source?: TitleSource },
  isFileMissingError: (error: unknown) => boolean,
): { title?: string; source?: TitleSource } {
  const harnessTitle = harnessProjectionTitles.get(index);
  if (harnessTitle !== undefined) return harnessTitle;
  try {
    return readLegacy(index.filePath);
  } catch (error) {
    if (isFileMissingError(error)) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    throw error;
  }
}

export async function isHarnessFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (isLegacyChatsDirPath(filePath)) return false;
  return (await sniffTranscriptFileFormatAsync(filePath, signal)) === 'harness';
}

export function estimateProjectedRecordsCacheBytes(
  index: TranscriptIndex,
  containerBaseBytes: number,
  mapEntryBytes: number,
  estimateStringBytes: (value: string | undefined) => number,
): number {
  if (!index.projectedRecords) return 0;
  let total = containerBaseBytes;
  for (const uuid of index.projectedRecords.keys()) {
    const entry = index.byUuid.get(uuid);
    const serializedUtf8Bytes = entry?.segments[0]?.length ?? 0;
    total +=
      mapEntryBytes + estimateStringBytes(uuid) + serializedUtf8Bytes * 2;
  }
  return total;
}

export async function tryBuildHarnessIndex<TBudgets>(
  params: {
    filePath: string;
    fileIdentity: SessionTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    signal?: AbortSignal;
  },
  sessionId: string,
  maxIndexBytes: number,
  newIndexEntry: (
    record: ChatRecord,
    sessionId: string,
    segments: RecordSegment[],
  ) => UuidIndexEntry,
  managedNavigationTurns: (
    records: readonly ChatRecord[],
  ) => TranscriptIndex['navigationTurns'],
  computeBudgets: () => TBudgets,
  assertWithinBudget: (
    sessionId: string,
    snapshotSize: number,
    index: TranscriptIndex,
    budgets: TBudgets,
  ) => void,
  hasSnapshotSignature: (
    filePath: string,
    fileIdentity: SessionTranscriptFileIdentity,
    snapshotSize: number,
    lastUpdated: string,
    allowAppend: boolean,
  ) => Promise<boolean>,
): Promise<TranscriptIndex | undefined> {
  const { filePath, fileIdentity, snapshotSize, lastUpdated, signal } = params;
  if (isLegacyChatsDirPath(filePath)) return undefined;
  const budgets = computeBudgets();
  const harness = await readHarnessTranscriptFullAsync(filePath, {
    fallbackSessionId: sessionId,
    snapshotSize,
    maxBytes: maxIndexBytes,
    maxLineBytes: getSessionTranscriptMaxLineBytes(),
    signal,
    onTooLarge: (size, limit) =>
      new SessionTranscriptTooLargeError(sessionId, size, limit),
    onLineTooLarge: (lineBytes, limit) =>
      new SessionTranscriptPageTooLargeError(sessionId, lineBytes, limit),
  });
  if (!harness) return undefined;
  signal?.throwIfAborted();

  if (
    harness.metadata.sessionId &&
    harness.metadata.sessionId.toLowerCase() !== sessionId.toLowerCase()
  ) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  if (harness.records.length === 0) {
    throw new EmptySessionTranscriptError(sessionId);
  }

  const byUuid = new Map<string, UuidIndexEntry>();
  const physicalRecords: PhysicalRecordHint[] = [];
  const projectedRecords = new Map<string, ChatRecord>();
  for (const [position, record] of harness.records.entries()) {
    const entry = newIndexEntry(record, sessionId, [
      {
        offset: 0,
        length: Buffer.byteLength(JSON.stringify(record), 'utf8'),
        sequence: position,
        fragmentIndex: 0,
      },
    ]);
    byUuid.set(record.uuid, entry);
    projectedRecords.set(record.uuid, record);
    physicalRecords.push({
      uuid: record.uuid,
      parentUuid: record.parentUuid,
      type: record.type,
      ...(record.subtype !== undefined ? { subtype: record.subtype } : {}),
    });
  }

  const navigationTurns = managedNavigationTurns(harness.records);
  for (const [ordinal, turn] of navigationTurns.entries()) {
    const entry = byUuid.get(turn.turnId);
    if (entry) entry.navigationOrdinal = ordinal;
  }

  const replayUuids = harness.records.map((record) => record.uuid);
  const firstRecordUuid = replayUuids[0]!;
  const leafUuid = replayUuids[replayUuids.length - 1]!;
  const startTime =
    harness.metadata.startTime ?? harness.records[0]?.timestamp ?? lastUpdated;

  const snapshotMeta = {
    filePath,
    ...fileIdentity,
    size: snapshotSize,
    lastUpdated,
  };
  const executionEngine: SessionExecutionEngineState = harness.complete
    ? {
        status: 'verified',
        sessionId,
        snapshot: snapshotMeta,
        engine: 'legacy',
        recorded: false,
      }
    : {
        status: 'unavailable',
        sessionId,
        snapshot: snapshotMeta,
        reason: 'incomplete transcript',
      };

  const index: TranscriptIndex = {
    executionEngine,
    filePath,
    fileIdentity,
    snapshotSize,
    leafUuid,
    firstRecordUuid,
    physicalRecords,
    sourceReadComplete: harness.complete,
    runtimeUuids: replayUuids,
    replayUuids,
    navigationTurns,
    goalStatePositions: [],
    gaps: [],
    restoreStartTime: startTime,
    startTime,
    lastUpdated,
    byUuid,
    branchPointsByAssistantUuid: new Map(),
    projectedRecords,
  };

  assertWithinBudget(sessionId, snapshotSize, index, budgets);

  if (
    !(await hasSnapshotSignature(
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      true,
    ))
  ) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }

  harnessProjectionTitles.set(
    index,
    harness.metadata.title
      ? {
          title: harness.metadata.title,
          ...(harness.metadata.titleSource
            ? { source: harness.metadata.titleSource }
            : {}),
        }
      : {},
  );

  return index;
}

export async function tryReadHarnessSnapshot(
  filePath: string,
  sessionId: string,
  stats: fs.Stats,
  fileIdentity: SessionTranscriptFileIdentity,
  lastUpdated: string,
  collectRecords: boolean,
  hasSnapshotSignature: (
    filePath: string,
    fileIdentity: SessionTranscriptFileIdentity,
    snapshotSize: number,
    lastUpdated: string,
  ) => Promise<boolean>,
): Promise<
  | {
      records: ChatRecord[];
      firstRecord: ChatRecord | undefined;
      stats: fs.Stats;
      sourceReadComplete: boolean;
      executionEngine: SessionExecutionEngineState;
    }
  | undefined
> {
  if (isLegacyChatsDirPath(filePath)) return undefined;
  const maxLineBytes = getSessionTranscriptMaxLineBytes();
  const snapshotMeta = {
    filePath,
    ...fileIdentity,
    size: stats.size,
    lastUpdated,
  };

  if (!collectRecords) {
    const inspected = await inspectHarnessTranscriptSnapshotAsync(filePath, {
      snapshotSize: stats.size,
      maxLineBytes,
      onLineTooLarge: (lineBytes, limit) =>
        new SessionTranscriptPageTooLargeError(sessionId, lineBytes, limit),
    });
    if (!inspected) return undefined;
    if (
      !(await hasSnapshotSignature(
        filePath,
        fileIdentity,
        stats.size,
        lastUpdated,
      ))
    ) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    const sessionMismatch =
      inspected.sessionId !== undefined &&
      inspected.sessionId.toLowerCase() !== sessionId.toLowerCase();
    const unavailableReason = sessionMismatch
      ? 'invalid transcript record'
      : !inspected.complete
        ? 'incomplete transcript'
        : !inspected.hasConversationEntry && inspected.sessionId === undefined
          ? 'empty transcript'
          : undefined;
    return {
      records: [],
      firstRecord: undefined,
      stats,
      sourceReadComplete: inspected.complete,
      executionEngine: unavailableReason
        ? {
            status: 'unavailable',
            sessionId,
            snapshot: snapshotMeta,
            reason: unavailableReason,
          }
        : {
            status: 'verified',
            sessionId,
            snapshot: snapshotMeta,
            engine: 'legacy',
            recorded: false,
          },
    };
  }

  const harness = await readHarnessTranscriptFullAsync(filePath, {
    fallbackSessionId: sessionId,
    snapshotSize: stats.size,
    maxBytes: SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
    maxLineBytes,
    onTooLarge: (size, limit) =>
      new SessionTranscriptTooLargeError(sessionId, size, limit),
    onLineTooLarge: (lineBytes, limit) =>
      new SessionTranscriptPageTooLargeError(sessionId, lineBytes, limit),
  });
  if (!harness) return undefined;
  if (
    !(await hasSnapshotSignature(
      filePath,
      fileIdentity,
      stats.size,
      lastUpdated,
    ))
  ) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  const sessionMismatch =
    harness.metadata.sessionId !== undefined &&
    harness.metadata.sessionId.toLowerCase() !== sessionId.toLowerCase();
  const unavailableReason = sessionMismatch
    ? 'invalid transcript record'
    : !harness.complete
      ? 'incomplete transcript'
      : harness.records.length === 0 && harness.metadata.sessionId === undefined
        ? 'empty transcript'
        : undefined;
  return {
    records: harness.records,
    firstRecord: harness.records[0],
    stats,
    sourceReadComplete: harness.complete,
    executionEngine: unavailableReason
      ? {
          status: 'unavailable',
          sessionId,
          snapshot: snapshotMeta,
          reason: unavailableReason,
        }
      : {
          status: 'verified',
          sessionId,
          snapshot: snapshotMeta,
          engine: 'legacy',
          recorded: false,
        },
  };
}

export async function readTranscriptSnapshotWithHarness(
  filePath: string,
  sessionId: string,
  collectRecords: boolean,
  deps: {
    isFileMissingError: (error: unknown) => boolean;
    fileIdentityFromStats: (stats: fs.Stats) => SessionTranscriptFileIdentity;
    hasSnapshotSignature: (
      filePath: string,
      fileIdentity: SessionTranscriptFileIdentity,
      snapshotSize: number,
      lastUpdated: string,
    ) => Promise<boolean>;
    forEachLineInSnapshot: (
      filePath: string,
      size: number,
      sessionId: string,
      onLine: (line: Buffer) => void,
    ) => Promise<void>;
    createEngineAccumulator: (sessionId: string) => {
      sourceComplete: boolean;
      parseLine: (text: string, filePath: string) => Array<{ value: unknown }>;
      finish: (snapshot: {
        filePath: string;
        size: number;
        lastUpdated: string;
        dev: number;
        ino: number;
      }) => SessionExecutionEngineState;
    };
  },
): Promise<
  | {
      records: ChatRecord[];
      firstRecord?: ChatRecord;
      executionEngine: SessionExecutionEngineState;
      stats: fs.Stats;
      sourceReadComplete: boolean;
    }
  | undefined
> {
  let stats: fs.Stats;
  try {
    stats = await fsp.stat(filePath);
  } catch (error) {
    if (deps.isFileMissingError(error)) return undefined;
    throw error;
  }
  if (!stats.isFile()) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  const fileIdentity = deps.fileIdentityFromStats(stats);
  const lastUpdated = new Date(stats.mtimeMs).toISOString();
  const harnessSnapshot = await tryReadHarnessSnapshot(
    filePath,
    sessionId,
    stats,
    fileIdentity,
    lastUpdated,
    collectRecords,
    deps.hasSnapshotSignature,
  );
  if (harnessSnapshot) return harnessSnapshot;
  const owner = deps.createEngineAccumulator(sessionId);
  const records: ChatRecord[] = [];
  let firstRecord: ChatRecord | undefined;
  await deps.forEachLineInSnapshot(filePath, stats.size, sessionId, (line) => {
    for (const { value } of owner.parseLine(
      line.toString('utf8').trim(),
      filePath,
    )) {
      firstRecord ??= value as ChatRecord;
      if (collectRecords) records.push(value as ChatRecord);
    }
  });
  if (
    !(await deps.hasSnapshotSignature(
      filePath,
      fileIdentity,
      stats.size,
      lastUpdated,
    ))
  ) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  return {
    records,
    firstRecord,
    stats,
    sourceReadComplete: owner.sourceComplete,
    executionEngine: owner.finish({
      filePath,
      ...fileIdentity,
      size: stats.size,
      lastUpdated,
    }),
  };
}

export async function tryResolveHarnessPromptTimeCold(
  params: {
    sessionId: string;
    filePath: string;
    fileIdentity: SessionTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    signal: AbortSignal;
  },
  maxPromptTimeBytes: number,
  hasSnapshotSignature: (
    filePath: string,
    fileIdentity: SessionTranscriptFileIdentity,
    snapshotSize: number,
    lastUpdated: string,
    allowAppend: boolean,
  ) => Promise<boolean>,
): Promise<
  | {
      snapshot: {
        lastUserPromptAt: string | undefined;
        firstRecordOwner: { sessionId: string; cwd: string };
      };
      shouldPersistSidecar: false;
    }
  | undefined
> {
  const {
    sessionId,
    filePath,
    fileIdentity,
    snapshotSize,
    lastUpdated,
    signal,
  } = params;
  if (isLegacyChatsDirPath(filePath)) return undefined;
  const harness = await readHarnessTranscriptFullAsync(filePath, {
    fallbackSessionId: sessionId,
    snapshotSize,
    maxBytes: maxPromptTimeBytes,
    maxLineBytes: getSessionTranscriptMaxLineBytes(),
    signal,
    onTooLarge: (size, limit) =>
      new SessionTranscriptTooLargeError(sessionId, size, limit),
    onLineTooLarge: (lineBytes, limit) =>
      new SessionTranscriptPageTooLargeError(sessionId, lineBytes, limit),
  });
  if (!harness) return undefined;
  signal.throwIfAborted();
  if (
    !(await hasSnapshotSignature(
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      true,
    ))
  ) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  if (
    harness.metadata.sessionId &&
    harness.metadata.sessionId.toLowerCase() !== sessionId.toLowerCase()
  ) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  if (!harness.metadata.cwd) {
    throw new EmptySessionTranscriptError(sessionId);
  }
  return {
    snapshot: {
      lastUserPromptAt: harness.metadata.lastUserPromptAt,
      firstRecordOwner: {
        sessionId: harness.metadata.sessionId ?? sessionId,
        cwd: harness.metadata.cwd,
      },
    },
    shouldPersistSidecar: false,
  };
}
