/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import type { Part } from '@google/genai';
import {
  aggregateTranscriptRecordFragments,
  isLifecycleUiTelemetryEvent,
  isTranscriptConversationRecord,
  isUserPromptSubmitContextPartText,
  projectUserTranscriptForDisplay,
  stripGeneratedAttachmentTokens,
  type TranscriptRecordInput,
} from '../utils/transcript-records.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isGoalRecoveryCandidate } from '../goals/goal-persistence.js';
import { MANAGED_SESSION_HEADER_SUBTYPE } from '../managed-runtime/managed-session-records.js';
import {
  parseBranchCheckpointPayload,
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
import { isApiHistoryCompressionCandidate } from './session-api-history.js';
import type { SessionExecutionEngineAccumulator } from './session-execution-engine.js';
import { openRegularTranscriptFile } from './session-transcript-prefix-hash.js';
import { isResumeTokenCountsCandidate } from './session-resume-token-counts.js';
import {
  getSessionTurnRecordHint,
  type SessionTurnRecordHint,
} from './session-turn-state.js';

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

export const SESSION_TRANSCRIPT_MAX_INDEX_BYTES = 1024 * 1024 * 1024;
export const SESSION_TRANSCRIPT_MAX_LINE_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_SIZE = 64 * 1024;
const COOPERATIVE_READ_BYTE_BUDGET = 2 * 1024 * 1024;
const COOPERATIVE_READ_TIME_BUDGET_MS = 8;

export class SessionTranscriptSnapshotUnavailableError extends Error {
  constructor(sessionId: string) {
    super(`Transcript snapshot is unavailable for session ${sessionId}`);
    this.name = 'SessionTranscriptSnapshotUnavailableError';
  }
}

export type SessionTranscriptLimitDimension =
  | 'snapshot'
  | 'line'
  | 'index'
  | 'replay'
  | 'artifact_library';

export class SessionTranscriptTooLargeError extends Error {
  readonly dimension: SessionTranscriptLimitDimension;
  readonly measuredBytes?: number;
  readonly retryable?: boolean;

  constructor(
    readonly sessionId: string,
    readonly snapshotSize: number,
    readonly maxBytes: number,
    details?: {
      dimension?: SessionTranscriptLimitDimension;
      measuredBytes?: number;
      retryable?: boolean;
    },
  ) {
    const dimension = details?.dimension ?? 'snapshot';
    const measuredBytes = details?.measuredBytes;
    const message =
      dimension === 'snapshot'
        ? `Transcript snapshot for session ${sessionId} is too large to index (${snapshotSize} bytes, max ${maxBytes} bytes)`
        : `Transcript ${dimension} for session ${sessionId} exceeds limit (${measuredBytes ?? snapshotSize} bytes, max ${maxBytes} bytes; file size ${snapshotSize} bytes)`;
    super(message);
    this.name = 'SessionTranscriptTooLargeError';
    this.dimension = dimension;
    if (measuredBytes !== undefined) {
      this.measuredBytes = measuredBytes;
    }
    if (details?.retryable !== undefined) {
      this.retryable = details.retryable;
    }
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

export interface RecordSegment {
  offset: number;
  length: number;
  sequence: number;
  fragmentIndex: number;
}

export interface UuidIndexEntry {
  parentUuid: string | null;
  lastUserPromptAt?: string;
  sessionIdMatchesFile: boolean;
  type: ChatRecord['type'];
  subtype?: TranscriptRecordInput['subtype'];
  inherited: boolean;
  sideTaskSource: boolean;
  apiHistoryCompressionCandidate: boolean;
  resumeTokenCountsCandidate: boolean;
  attributionSnapshotCandidate: boolean;
  uiTelemetryCandidate: boolean;
  goalRecoveryCandidate: boolean;
  turnHint: SessionTurnRecordHint;
  navigationKind?: SessionTranscriptNavigationTurnKind;
  navigationOrdinal?: number;
  navigationTextSuppressed: boolean;
  assistantPreviewCandidate: boolean;
  turnResultPromptId?: string;
  daemonPromptId?: string;
  segments: RecordSegment[];
}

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
  sourcesUuid?: string;
  attributionUuid?: string;
  lastAssistantModel?: string;
}

let maxIndexBytesForTest: number | undefined;
let maxLineBytesForTest: number | undefined;
let cooperativeReadByteBudgetForTest: number | undefined;
let cooperativeReadTimeBudgetMsForTest: number | undefined;
let cooperativeYieldHookForTest: (() => void) | undefined;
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

    cooperativeYieldHookForTest?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    this.processedBytes = 0;
    this.startedAt = performance.now();
  }
}

export function getSessionTranscriptMaxIndexBytes(): number {
  return maxIndexBytesForTest ?? SESSION_TRANSCRIPT_MAX_INDEX_BYTES;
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

export function navigationDisplayText(
  text: string,
  systemPayload: unknown,
): string {
  const stripped = stripGeneratedAttachmentTokens(text, systemPayload);
  return isUserPromptSubmitContextPartText(stripped) ? '' : stripped;
}

export function navigationKindForRecord(
  record: ChatRecord,
): SessionTranscriptNavigationTurnKind | undefined {
  if (record.type !== 'user') return undefined;
  if (
    record.subtype === 'goal_runtime' ||
    record.subtype === 'notification' ||
    record.subtype === 'mid_turn_user_message' ||
    record.subtype === 'agent_mention' ||
    record.subtype === 'agent_message'
  ) {
    return undefined;
  }
  if (record.subtype === 'cron') {
    const payload = isObjectRecord(record.systemPayload)
      ? record.systemPayload
      : undefined;
    const displayText =
      typeof payload?.['displayText'] === 'string'
        ? navigationDisplayText(payload['displayText'], record.systemPayload)
        : '';
    return displayText.trim().length > 0 ? 'scheduled' : undefined;
  }

  const projection = projectUserTranscriptForDisplay(record);
  const displayText =
    projection.displayText === undefined
      ? undefined
      : navigationDisplayText(projection.displayText, record.systemPayload);
  const hasVisibleText =
    displayText !== undefined
      ? displayText.trim().length > 0
      : projection.parts.some(
          (part) =>
            isObjectRecord(part) &&
            typeof part['text'] === 'string' &&
            part['text'].trim().length > 0 &&
            !isUserPromptSubmitContextPartText(part['text']),
        );
  const hasVisibleAttachment =
    projection.parts.some((part) => {
      if (!isObjectRecord(part) || !isObjectRecord(part['inlineData'])) {
        return false;
      }
      const inlineData = part['inlineData'];
      return (
        typeof inlineData['data'] === 'string' &&
        typeof inlineData['mimeType'] === 'string' &&
        inlineData['mimeType'].startsWith('image/')
      );
    }) ||
    (isObjectRecord(record.systemPayload) &&
      Array.isArray(record.systemPayload['attachmentReferences']) &&
      record.systemPayload['attachmentReferences'].some(
        (reference) =>
          isObjectRecord(reference) &&
          (reference['type'] === 'image' || reference['type'] === 'resource') &&
          typeof reference['attachmentId'] === 'string' &&
          typeof reference['mimeType'] === 'string' &&
          typeof reference['size'] === 'number',
      ));
  if (!hasVisibleText && !hasVisibleAttachment) return undefined;
  return record.subtype === 'realtime_message' ? 'realtime' : 'prompt';
}

export function isAssistantPreviewCandidate(record: ChatRecord): boolean {
  return (
    record.type === 'assistant' &&
    (record.message?.parts ?? []).some(
      (part) =>
        isObjectRecord(part) &&
        part['thought'] !== true &&
        typeof part['text'] === 'string' &&
        part['text'].trim().length > 0,
    )
  );
}

function projectBranchPointParts(record: ChatRecord): Part[] {
  return ((record.message?.parts ?? []) as unknown[]).flatMap((rawPart) => {
    const projected: Part[] = [];
    if (rawPart === null || typeof rawPart !== 'object') return projected;
    const part = rawPart as Part;
    if (part.functionCall) {
      projected.push({
        functionCall: {
          ...(part.functionCall.id !== undefined
            ? { id: part.functionCall.id }
            : {}),
          ...(part.functionCall.name !== undefined
            ? { name: part.functionCall.name }
            : {}),
        },
      });
    }
    if (part.functionResponse) {
      projected.push({
        functionResponse: {
          ...(part.functionResponse.id !== undefined
            ? { id: part.functionResponse.id }
            : {}),
          ...(part.functionResponse.name !== undefined
            ? { name: part.functionResponse.name }
            : {}),
        },
      });
    }
    if (
      record.type === 'assistant' &&
      part.thought !== true &&
      typeof part.text === 'string' &&
      part.text.trim().length > 0
    ) {
      projected.push({ text: 'visible' });
    }
    return projected;
  });
}

function projectBranchPointRecord(record: ChatRecord): BranchPointRecord {
  const parts = projectBranchPointParts(record);
  const checkpointPayload =
    record.subtype === 'branch_checkpoint'
      ? parseBranchCheckpointPayload(record.systemPayload)
      : undefined;
  return {
    uuid: record.uuid,
    parentUuid: record.parentUuid,
    type: record.type,
    ...(record.subtype !== undefined ? { subtype: record.subtype } : {}),
    ...(parts.length > 0 ? { message: { parts } } : {}),
    ...(checkpointPayload !== undefined
      ? { systemPayload: checkpointPayload }
      : {}),
  };
}

export function appendBranchPointRecord(
  records: Map<string, BranchPointRecord>,
  record: ChatRecord,
): void {
  const projected = projectBranchPointRecord(record);
  const existing = records.get(record.uuid);
  if (!existing) {
    records.set(record.uuid, projected);
    return;
  }
  const parts = [
    ...(existing.message?.parts ?? []),
    ...(projected.message?.parts ?? []),
  ];
  // Duplicate uuids merge strictly first-wins for identity fields, matching
  // the byUuid index and fragment aggregation, so the reader never advertises
  // a branch marker that the first-wins fork path cannot honor.
  records.set(record.uuid, {
    ...existing,
    ...(parts.length > 0 ? { message: { parts } } : {}),
  });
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
    resumeTokenCountsCandidate: isResumeTokenCountsCandidate(record),
    attributionSnapshotCandidate: isAttributionSnapshotCandidate(record),
    uiTelemetryCandidate: isRestoreUiTelemetryCandidate(record),
    goalRecoveryCandidate: isGoalRecoveryCandidate(record),
    turnHint: getSessionTurnRecordHint(record, sessionId),
    ...(navigationKind ? { navigationKind } : {}),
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
            appendBranchPointRecord(branchPointRecords, record);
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
      sourcesUuid: slots.get('sources'),
      attributionUuid: slots.get('attribution'),
      lastAssistantModel,
    },
    firstRecord: firstUuid ? retainedRecords.get(firstUuid) : undefined,
    firstConversationTimestamp,
    sourceReadComplete,
    containsMissingParent: containsMissingParent ?? false,
    managed,
    splitRecords,
  };
}

export function setSessionTranscriptReadStreamBytesHookForTest(
  hook: ((event: TranscriptReadStreamBytesEvent) => void) | undefined,
): void {
  readStreamBytesHookForTest = hook;
}

export function setSessionTranscriptMaxIndexBytesForTest(
  maxBytes: number | undefined,
): void {
  maxIndexBytesForTest = maxBytes;
}

export function setSessionTranscriptMaxLineBytesForTest(
  maxBytes: number | undefined,
): void {
  maxLineBytesForTest = maxBytes;
}

export function setSessionTranscriptCooperativeReadBudgetForTest(
  byteBudget: number,
  timeBudgetMs: number,
  onYield?: () => void,
): void {
  cooperativeReadByteBudgetForTest = byteBudget;
  cooperativeReadTimeBudgetMsForTest = timeBudgetMs;
  cooperativeYieldHookForTest = onYield;
}

export function resetSessionTranscriptScanForTest(): void {
  maxIndexBytesForTest = undefined;
  maxLineBytesForTest = undefined;
  cooperativeReadByteBudgetForTest = undefined;
  cooperativeReadTimeBudgetMsForTest = undefined;
  cooperativeYieldHookForTest = undefined;
  readStreamBytesHookForTest = undefined;
}
