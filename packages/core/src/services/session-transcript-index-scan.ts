/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import { isValidSessionAutomaticMemoryPayload } from '../memory/automatic-memory-policy.js';
import { SessionTranscriptTooLargeError } from './session-transcript-limits.js';
import type {
  PersistedRecordSegment as RecordSegment,
  PersistedUuidIndexEntry as UuidIndexEntry,
} from './session-transcript-index-cache.js';
export type { RecordSegment, UuidIndexEntry };
import {
  navigationKindForRecord,
  isAssistantPreviewCandidate,
} from './session-transcript-turn-projection.js';
import {
  aggregateTranscriptRecordFragments,
  isLifecycleUiTelemetryEvent,
  isTranscriptConversationRecord,
  projectUserTranscriptForDisplay,
  type TranscriptRecordInput,
} from '../utils/transcript-records.js';
import {
  readDeletedTelemetryIds,
  TELEMETRY_DELETION_FIELDS,
  type TelemetryDeletionIds,
} from '../utils/message-group-deletion.js';
import {
  estimateStringBytes,
  INDEX_CONTAINER_BASE_BYTES,
  INDEX_MAP_ENTRY_BYTES,
} from './session-prompt-time-scanner.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isGoalRecoveryCandidate } from '../goals/goal-persistence.js';
import { MANAGED_SESSION_HEADER_SUBTYPE } from '../managed-runtime/managed-session-records.js';
import {
  appendSparseBranchPointRecord,
  type BranchPointRecord,
} from './branch-points.js';
import {
  isTurnResultRecordPayload,
  isValidSessionApprovalModePayload,
  isValidSessionModelPayload,
  isValidSessionWorkflowModePayload,
  type ChatRecord,
  type UiTelemetryRecordPayload,
} from './chatRecordingService.js';
import { userPromptTimestamp } from './last-user-prompt-time.js';
import {
  getBackgroundNotificationReplayTaskId,
  isApiHistoryCompressionCandidate,
} from './session-api-history.js';
import type { SessionExecutionEngineAccumulator } from './session-execution-engine.js';
import { openRegularTranscriptFile } from './session-transcript-prefix-hash.js';
import { isResumeTokenCountsCandidate } from './session-resume-token-counts.js';
import { getSessionTurnRecordHint } from './session-turn-state.js';

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

export const SESSION_TRANSCRIPT_MAX_LINE_BYTES = 32 * 1024 * 1024;
export const READ_CHUNK_SIZE = 64 * 1024;
const COOPERATIVE_READ_BYTE_BUDGET = 2 * 1024 * 1024;
const COOPERATIVE_READ_TIME_BUDGET_MS = 8;

export class SessionTranscriptSnapshotUnavailableError extends Error {
  constructor(sessionId: string) {
    super(`Transcript snapshot is unavailable for session ${sessionId}`);
    this.name = 'SessionTranscriptSnapshotUnavailableError';
  }
}

export class SessionTranscriptPageTooLargeError extends Error {
  constructor(
    readonly sessionId: string,
    readonly pageBytes: number,
    readonly maxBytes: number,
  ) {
    super(
      `Transcript page for session ${sessionId} exceeds the page budget (${pageBytes} bytes, max ${maxBytes} bytes)`,
    );
    this.name = 'SessionTranscriptPageTooLargeError';
  }
}

export type TranscriptReadStreamBytesEvent = {
  filePath: string;
  startOffset: number;
  bytesRead: number;
};

export function recordTranscriptReadBytes(
  event: TranscriptReadStreamBytesEvent,
): void {
  readStreamBytesHookForTest?.(event);
}

export type SessionTranscriptNavigationTurnKind =
  | 'prompt'
  | 'realtime'
  | 'scheduled';

/**
 * What an over-cap index keeps from the prefix it does not index. A session's
 * settings are recorded when they change, so the latest one is often older
 * than the window. These are the latest of each kind in file order, not on the
 * active chain, because the prefix has no chain to walk.
 */
export interface TranscriptWindow {
  /** Served by uuid in place of a file read. */
  retainedRecords: ReadonlyMap<string, ChatRecord>;
  retainedBytes: number;
  parentSessionUuid?: string;
  sessionSourceUuid?: string;
  sessionModelUuid?: string;
  sessionApprovalModeUuid?: string;
  sessionWorkflowModeUuid?: string;
  sessionAutomaticMemoryUuid?: string;
  sourcesUuid?: string;
  attributionUuid?: string;
  lastAssistantModel?: string;
}

let maxLineBytesForTest: number | undefined;
let cooperativeReadByteBudgetForTest: number | undefined;
let cooperativeReadTimeBudgetMsForTest: number | undefined;
let cooperativeYieldHookForTest: (() => void | Promise<void>) | undefined;
let readStreamBytesHookForTest:
  | ((event: TranscriptReadStreamBytesEvent) => void)
  | undefined;

export class CooperativeReadScheduler {
  private processedBytes = 0;
  private startedAt = performance.now();

  async afterUnit(sourceBytes: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.processedBytes += sourceBytes;
    const byteBudget =
      cooperativeReadByteBudgetForTest ?? COOPERATIVE_READ_BYTE_BUDGET;
    const timeBudgetMs =
      cooperativeReadTimeBudgetMsForTest ?? COOPERATIVE_READ_TIME_BUDGET_MS;
    if (
      this.processedBytes < byteBudget &&
      performance.now() - this.startedAt < timeBudgetMs
    ) {
      return;
    }

    const yieldResult = cooperativeYieldHookForTest?.();
    if (yieldResult) await yieldResult;
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    this.processedBytes = 0;
    this.startedAt = performance.now();
  }
}

export function getSessionTranscriptMaxLineBytes(): number {
  return maxLineBytesForTest ?? SESSION_TRANSCRIPT_MAX_LINE_BYTES;
}

export async function forEachLineInSnapshot(
  filePath: string,
  snapshotSize: number,
  sessionId: string,
  onLine: (
    line: Buffer,
    offset: number,
    length: number,
  ) => boolean | void | Promise<boolean | void>,
  options: {
    startOffset?: number;
    maxLineBytes?: number;
    signal?: AbortSignal;
    onRawChunk?: (chunk: Buffer) => void;
  } = {},
): Promise<void> {
  const startOffset = options.startOffset ?? 0;
  const signal = options.signal;
  signal?.throwIfAborted();
  const handle = await openRegularTranscriptFile(filePath, signal);
  if (!handle) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  if (snapshotSize <= startOffset) {
    await handle.close().catch(() => {});
    return;
  }
  const defaultMaxLineBytes = getSessionTranscriptMaxLineBytes();
  const maxLineBytes = Math.min(
    defaultMaxLineBytes,
    options.maxLineBytes ?? defaultMaxLineBytes,
  );
  const scheduler = new CooperativeReadScheduler();
  let pending: Buffer[] = [];
  let pendingLength = 0;
  let pendingOffset = startOffset;
  let streamOffset = startOffset;
  let bytesReadTotal = 0;
  let stoppedEarly = false;

  const makePendingLine = (): Buffer =>
    pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingLength);

  try {
    while (streamOffset < snapshotSize) {
      signal?.throwIfAborted();
      const toRead = Math.min(READ_CHUNK_SIZE, snapshotSize - streamOffset);
      const readBuf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(readBuf, 0, toRead, streamOffset);
      signal?.throwIfAborted();
      if (bytesRead === 0) break;
      bytesReadTotal += bytesRead;
      const buffer = readBuf.subarray(0, bytesRead);
      options.onRawChunk?.(buffer);
      let lineStart = 0;
      while (lineStart < buffer.length) {
        const lineEnd = buffer.indexOf(0x0a, lineStart);
        if (lineEnd === -1) break;
        const lineOffset =
          pendingLength > 0 ? pendingOffset : streamOffset + lineStart;
        const currentLine = buffer.subarray(lineStart, lineEnd);
        const totalLineLength = pendingLength + currentLine.length;
        if (totalLineLength > maxLineBytes) {
          throw new SessionTranscriptPageTooLargeError(
            sessionId,
            totalLineLength,
            maxLineBytes,
          );
        }
        const rawLine =
          pendingLength > 0
            ? Buffer.concat([...pending, currentLine], totalLineLength)
            : currentLine;
        const line =
          rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
            ? rawLine.subarray(0, rawLine.length - 1)
            : rawLine;
        const keepGoing = await onLine(line, lineOffset, line.length);
        if (keepGoing === false) {
          stoppedEarly = true;
          break;
        }
        await scheduler.afterUnit(line.length, signal);
        pending = [];
        pendingLength = 0;
        lineStart = lineEnd + 1;
      }
      if (stoppedEarly) break;

      if (lineStart < buffer.length) {
        if (pendingLength === 0) {
          pendingOffset = streamOffset + lineStart;
        }
        const tail = buffer.subarray(lineStart);
        const nextPendingLength = pendingLength + tail.length;
        if (nextPendingLength > maxLineBytes) {
          throw new SessionTranscriptPageTooLargeError(
            sessionId,
            nextPendingLength,
            maxLineBytes,
          );
        }
        pending.push(tail);
        pendingLength = nextPendingLength;
      }
      streamOffset += buffer.length;
    }

    signal?.throwIfAborted();
    if (!stoppedEarly && pendingLength > 0) {
      const rawLine = makePendingLine();
      const line =
        rawLine[rawLine.length - 1] === 0x0d
          ? rawLine.subarray(0, rawLine.length - 1)
          : rawLine;
      const keepGoing = await onLine(line, pendingOffset, line.length);
      if (keepGoing !== false) {
        await scheduler.afterUnit(line.length, signal);
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    throw error;
  } finally {
    recordTranscriptReadBytes({
      filePath,
      startOffset,
      bytesRead: bytesReadTotal,
    });
    await handle.close().catch(() => {});
  }
}

/**
 * The offset of the first line that starts within the last `maxBytes` of the
 * snapshot, or `snapshotSize` when no line starts there.
 */
export async function findWindowStart(
  filePath: string,
  snapshotSize: number,
  maxBytes: number,
  sessionId: string,
  signal?: AbortSignal,
): Promise<number> {
  const handle = await openRegularTranscriptFile(filePath, signal);
  if (!handle) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  try {
    const buffer = Buffer.allocUnsafe(READ_CHUNK_SIZE);
    // A line starts at the cutoff when the byte before it ends the previous one.
    let position = snapshotSize - maxBytes - 1;
    while (position < snapshotSize) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, snapshotSize - position),
        position,
      );
      if (bytesRead === 0) break;
      const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
      if (newline !== -1) return position + newline + 1;
      position += bytesRead;
    }
    return snapshotSize;
  } finally {
    await handle.close().catch(() => {});
  }
}

export function isObjectRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAttributionSnapshotCandidate(record: ChatRecord): boolean {
  return (
    record.subtype === 'attribution_snapshot' &&
    isObjectRecord(record.systemPayload) &&
    'snapshot' in record.systemPayload
  );
}

function isRestoreUiTelemetryCandidate(record: ChatRecord): boolean {
  if (record.type !== 'system' || record.subtype !== 'ui_telemetry') {
    return false;
  }
  const uiEvent = (record.systemPayload as UiTelemetryRecordPayload | undefined)
    ?.uiEvent;
  return isObjectRecord(uiEvent) && !isLifecycleUiTelemetryEvent(uiEvent);
}

/**
 * The index entry for one record's first fragment.
 *
 * Shared so a projection-backed index answers navigation, goal and turn
 * questions exactly the way the physical scanner does; two copies of this field
 * list would drift and give a Managed session a different history than a legacy
 * one.
 */
export function newIndexEntry(
  record: ChatRecord,
  sessionId: string,
  segments: RecordSegment[],
): UuidIndexEntry {
  const navigationKind = navigationKindForRecord(record);
  return {
    parentUuid: record.parentUuid,
    lastUserPromptAt: userPromptTimestamp(record),
    sessionIdMatchesFile: record.sessionId === sessionId,
    type: record.type,
    ...(record.subtype !== undefined ? { subtype: record.subtype } : {}),
    inherited: record.forkedFrom !== undefined,
    sideTaskSource:
      record.type === 'system' &&
      record.subtype === 'session_source' &&
      isObjectRecord(record.systemPayload) &&
      record.systemPayload['sourceType'] === 'side_task',
    apiHistoryCompressionCandidate: isApiHistoryCompressionCandidate(record),
    backgroundNotificationReplayTaskId:
      getBackgroundNotificationReplayTaskId(record),
    resumeTokenCountsCandidate: isResumeTokenCountsCandidate(record),
    attributionSnapshotCandidate: isAttributionSnapshotCandidate(record),
    uiTelemetryCandidate: isRestoreUiTelemetryCandidate(record),
    goalRecoveryCandidate: isGoalRecoveryCandidate(record),
    turnHint: getSessionTurnRecordHint(record, sessionId),
    ...(navigationKind
      ? { navigationKind, navigationTimestamp: record.timestamp ?? '' }
      : {}),
    ...(typeof record.daemonPromptId === 'string'
      ? { daemonPromptId: record.daemonPromptId }
      : {}),
    navigationTextSuppressed:
      record.subtype === 'cron' ||
      projectUserTranscriptForDisplay(record).displayText !== undefined,
    assistantPreviewCandidate: isAssistantPreviewCandidate(record),
    ...(record.subtype === 'turn_result' &&
    isTurnResultRecordPayload(record.systemPayload)
      ? { turnResultPromptId: record.systemPayload.promptId }
      : {}),
    segments,
  };
}

type RetainedPrefixSlot =
  | 'first'
  | 'parentSession'
  | 'sessionSource'
  | 'sessionModel'
  | 'sessionApprovalMode'
  | 'sessionWorkflowMode'
  | 'sessionAutomaticMemory'
  | 'sources'
  | 'attribution';

/** Validity mirrors restore: an invalid setting record never wins there. */
function retainedPrefixSlot(
  record: ChatRecord,
): RetainedPrefixSlot | undefined {
  if (isAttributionSnapshotCandidate(record)) return 'attribution';
  if (record.type !== 'system') return undefined;
  switch (record.subtype) {
    case 'parent_session':
      return 'parentSession';
    case 'session_source':
      return 'sessionSource';
    case 'session_sources_snapshot':
      return 'sources';
    case 'session_model':
      return isValidSessionModelPayload(record.systemPayload)
        ? 'sessionModel'
        : undefined;
    case 'session_approval_mode':
      return isValidSessionApprovalModePayload(record.systemPayload)
        ? 'sessionApprovalMode'
        : undefined;
    case 'session_automatic_memory':
      return isValidSessionAutomaticMemoryPayload(record.systemPayload)
        ? 'sessionAutomaticMemory'
        : undefined;
    case 'session_workflow_mode':
      return isValidSessionWorkflowModePayload(record.systemPayload)
        ? 'sessionWorkflowMode'
        : undefined;
    default:
      return undefined;
  }
}

export function appendIndexFragment(
  entry: UuidIndexEntry,
  record: ChatRecord,
  sessionId: string,
  segment: RecordSegment,
): void {
  const fragmentRecord = {
    ...record,
    type: entry.type,
    subtype: entry.subtype,
    systemPayload: entry.navigationTextSuppressed
      ? { displayText: '', hookContext: '' }
      : undefined,
  } as ChatRecord;
  entry.segments.push(segment);
  entry.sessionIdMatchesFile &&= record.sessionId === sessionId;
  entry.navigationKind ??= navigationKindForRecord(fragmentRecord);
  if (
    entry.navigationTimestamp !== undefined &&
    typeof record.timestamp === 'string' &&
    record.timestamp > entry.navigationTimestamp
  ) {
    entry.navigationTimestamp = record.timestamp;
  }
  entry.assistantPreviewCandidate ||=
    isAssistantPreviewCandidate(fragmentRecord);
  entry.uiTelemetryCandidate ||= isRestoreUiTelemetryCandidate({
    ...record,
    type: entry.type,
    subtype: entry.subtype,
  } as ChatRecord);
  if (entry.type === 'assistant' && record.usageMetadata) {
    entry.resumeTokenCountsCandidate = isResumeTokenCountsCandidate({
      ...record,
      type: entry.type,
      subtype: entry.subtype,
    } as unknown as ChatRecord);
  }
  entry.turnHint.countsAsUserPrompt ||= getSessionTurnRecordHint(
    record,
    sessionId,
  ).countsAsUserPrompt;
}

export type DeletedTelemetryIndex = Partial<
  Record<keyof TelemetryDeletionIds, Set<string>>
>;

export function indexTelemetryDeletions(
  index: DeletedTelemetryIndex,
  record: TranscriptRecordInput,
  reserve: (bytes: number) => void,
): void {
  for (const field of TELEMETRY_DELETION_FIELDS) {
    const deletedIds = readDeletedTelemetryIds(record, field);
    if (!deletedIds?.length) continue;
    if (!index[field]) {
      reserve(INDEX_CONTAINER_BASE_BYTES);
      index[field] = new Set();
    }
    const ids = index[field];
    for (const id of deletedIds) {
      if (ids.has(id)) continue;
      reserve(INDEX_MAP_ENTRY_BYTES + estimateStringBytes(id));
      ids.add(id);
    }
  }
}

interface PrefixSplitRecord {
  entry: UuidIndexEntry;
  bytes: number;
}

/**
 * Parses the lines before an over-cap index window without indexing them. They
 * still go through `executionEngine`, so ownership and completeness cover the
 * whole file, and they are checked for the parent the window's chain is
 * missing, which tells a window cut from lost history.
 */
export async function scanTranscriptPrefix(params: {
  filePath: string;
  snapshotSize: number;
  windowStart: number;
  maxIndexBytes: number;
  maxRetainedBytes: number;
  signal?: AbortSignal;
  sessionId: string;
  executionEngine: SessionExecutionEngineAccumulator;
  missingParentUuid: string | undefined;
  /** The window's records; a prefix line of one of them is its earlier part. */
  windowEntries: ReadonlyMap<string, UuidIndexEntry>;
  /** The window projection, rebuilt for records split across the cut. */
  branchPointRecords: Map<string, BranchPointRecord>;
}): Promise<{
  window: TranscriptWindow;
  firstRecord: ChatRecord | undefined;
  firstConversationTimestamp: string | undefined;
  sourceReadComplete: boolean;
  containsMissingParent: boolean;
  managed: boolean;
  deletedTelemetry: DeletedTelemetryIndex;
  /** Earlier fragments and their authoritative first-fragment identity. */
  splitRecords: Map<string, PrefixSplitRecord>;
}> {
  const {
    filePath,
    windowStart,
    sessionId,
    executionEngine,
    branchPointRecords,
  } = params;
  const splitRecords = new Map<string, PrefixSplitRecord>();
  const deletedTelemetry: DeletedTelemetryIndex = {};
  let prefixBytes = 0;
  const reserve = (bytes: number): void => {
    if (prefixBytes + bytes > params.maxRetainedBytes) {
      throw new SessionTranscriptTooLargeError(
        sessionId,
        params.snapshotSize,
        params.maxIndexBytes,
      );
    }
    prefixBytes += bytes;
  };
  let firstMetadata: ChatRecord | undefined;
  const slots = new Map<RetainedPrefixSlot, string>();
  const fragments = new Map<string, { records: ChatRecord[]; bytes: number }>();
  let firstConversationTimestamp: string | undefined;
  let lastAssistantModel: string | undefined;
  let sourceReadComplete = true;
  let containsMissingParent: boolean | undefined;
  let managed = false;
  const retain = (
    slot: RetainedPrefixSlot,
    record: ChatRecord,
    bytes: number,
  ): void => {
    const previous = slots.get(slot);
    slots.set(slot, record.uuid);
    if (
      previous !== undefined &&
      previous !== record.uuid &&
      ![...slots.values()].includes(previous)
    ) {
      prefixBytes -= fragments.get(previous)?.bytes ?? 0;
      fragments.delete(previous);
    }
    if (!fragments.has(record.uuid)) {
      reserve(bytes);
      fragments.set(record.uuid, { records: [record], bytes });
    }
  };

  await forEachLineInSnapshot(
    filePath,
    windowStart,
    sessionId,
    (line, offset, length) => {
      const text = line.toString('utf8').trim();
      if (text.length === 0) return;
      let fragmentIndex = 0;
      for (const { record: parsed } of executionEngine.parseLine(
        text,
        filePath,
      )) {
        if (!parsed) {
          sourceReadComplete = false;
          continue;
        }
        const segment = { offset, length, sequence: -1, fragmentIndex };
        fragmentIndex++;
        if (parsed.sessionId !== sessionId) {
          debugLogger.warn(
            `transcript session mismatch session=${sessionId} uuid=${parsed.uuid}`,
          );
          throw new SessionTranscriptSnapshotUnavailableError(sessionId);
        }
        if (parsed.type === 'system') {
          indexTelemetryDeletions(deletedTelemetry, parsed, reserve);
        }
        const record = parsed as unknown as ChatRecord;
        if (
          containsMissingParent === undefined &&
          record.uuid === params.missingParentUuid
        ) {
          containsMissingParent = isTranscriptConversationRecord(record);
        }
        if (record.subtype === MANAGED_SESSION_HEADER_SUBTYPE) managed = true;
        const windowEntry = params.windowEntries.get(record.uuid);
        if (windowEntry) {
          let split = splitRecords.get(record.uuid);
          const existing = split?.entry;
          const bytes =
            (split?.bytes ??
              windowEntry.segments.reduce(
                (total, segment) => total + segment.length,
                0,
              )) + length;
          if (bytes > params.maxIndexBytes) {
            throw new SessionTranscriptTooLargeError(
              sessionId,
              params.snapshotSize,
              params.maxIndexBytes,
            );
          }
          reserve(length);
          if (!split) {
            split = {
              entry: newIndexEntry(record, sessionId, [segment]),
              bytes,
            };
            splitRecords.set(record.uuid, split);
            // Start the branch projection at the first physical fragment.
            branchPointRecords.delete(record.uuid);
          } else {
            split.bytes = bytes;
            appendIndexFragment(split.entry, record, sessionId, segment);
          }
          if (isTranscriptConversationRecord(record)) {
            appendSparseBranchPointRecord(branchPointRecords, record, existing);
          }
        }
        const retained = fragments.get(record.uuid);
        if (retained) {
          reserve(line.length);
          retained.records.push(record);
          retained.bytes += line.length;
          continue;
        }
        if (isTranscriptConversationRecord(record) && record.timestamp) {
          firstConversationTimestamp ??= record.timestamp;
        }
        if (
          record.type === 'assistant' &&
          typeof record.model === 'string' &&
          record.model.trim()
        ) {
          lastAssistantModel = record.model;
        }
        const slot = retainedPrefixSlot(record);
        if (!slots.has('first')) {
          if (slot) {
            retain('first', record, line.length);
          } else {
            // Kept for the project check and the start time only.
            const {
              message: _message,
              toolCallResult: _toolCallResult,
              systemPayload: _systemPayload,
              ...metadata
            } = record;
            firstMetadata = metadata as ChatRecord;
            reserve(Buffer.byteLength(JSON.stringify(firstMetadata), 'utf8'));
            slots.set('first', record.uuid);
          }
        }
        if (slot) retain(slot, record, line.length);
      }
    },
    { maxLineBytes: params.maxIndexBytes, signal: params.signal },
  );

  const retainedRecords = new Map<string, ChatRecord>();
  let retainedBytes = 0;
  if (firstMetadata) {
    retainedRecords.set(firstMetadata.uuid, firstMetadata);
    retainedBytes += JSON.stringify(firstMetadata).length;
  }
  for (const [uuid, { records, bytes }] of fragments) {
    retainedRecords.set(uuid, aggregateTranscriptRecordFragments(records));
    retainedBytes += bytes;
  }
  const firstUuid = slots.get('first');
  return {
    window: {
      retainedRecords,
      retainedBytes,
      parentSessionUuid: slots.get('parentSession'),
      sessionSourceUuid: slots.get('sessionSource'),
      sessionModelUuid: slots.get('sessionModel'),
      sessionApprovalModeUuid: slots.get('sessionApprovalMode'),
      sessionWorkflowModeUuid: slots.get('sessionWorkflowMode'),
      sessionAutomaticMemoryUuid: slots.get('sessionAutomaticMemory'),
      sourcesUuid: slots.get('sources'),
      attributionUuid: slots.get('attribution'),
      lastAssistantModel,
    },
    firstRecord: firstUuid ? retainedRecords.get(firstUuid) : undefined,
    firstConversationTimestamp,
    sourceReadComplete,
    containsMissingParent: containsMissingParent ?? false,
    managed,
    deletedTelemetry,
    splitRecords,
  };
}

export function setSessionTranscriptReadStreamBytesHookForTest(
  hook: ((event: TranscriptReadStreamBytesEvent) => void) | undefined,
): void {
  readStreamBytesHookForTest = hook;
}

export function setSessionTranscriptMaxLineBytesForTest(
  maxBytes: number | undefined,
): void {
  maxLineBytesForTest = maxBytes;
}

export function setSessionTranscriptCooperativeReadBudgetForTest(
  byteBudget: number,
  timeBudgetMs: number,
  onYield?: () => void | Promise<void>,
): void {
  cooperativeReadByteBudgetForTest = byteBudget;
  cooperativeReadTimeBudgetMsForTest = timeBudgetMs;
  cooperativeYieldHookForTest = onYield;
}

export function resetSessionTranscriptScanForTest(): void {
  maxLineBytesForTest = undefined;
  cooperativeReadByteBudgetForTest = undefined;
  cooperativeReadTimeBudgetMsForTest = undefined;
  cooperativeYieldHookForTest = undefined;
  readStreamBytesHookForTest = undefined;
}
