/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import type { ChatRecord } from '../../services/chatRecordingService.js';
import { parseLineTolerantWithIntegrity } from '../../utils/jsonl-utils.js';
import {
  aggregateTranscriptRecordFragments,
  isTranscriptConversationRecord,
  validateTranscriptRecord,
  type TranscriptRecordInput,
  type TranscriptRecordType,
} from '../../utils/transcript-records.js';
import {
  ActiveEntryStore,
  CompactTurnTable,
  packRecordMeta,
  PARENT_MISSING,
  PARENT_ROOT,
  Pass1RecordStore,
  unpackHasCompressedHistory,
  unpackHasCustomTitle,
  unpackPublicExtraBytes,
  unpackSubtypeCode,
  unpackTurnResultStateCode,
  unpackType,
  UnresolvedParentBuffer,
  UuidIndexTable,
  type Pass1RecordView,
} from './managed-session-jsonl-import-index.js';
import {
  buildNormalizedCustomTitleRecord,
  buildNormalizedTurnResultRecord,
  buildSyntheticBoundedCompactionRecord,
  buildSyntheticDanglingToolResultRecord,
  CARRIED_IMPORT_SYSTEM_SUBTYPES,
  DEFAULT_MAX_TURN_DISPLAY_BYTES,
  deterministicPromptId,
  deterministicTurnId,
  estimateRecordPublicExtraBytes,
  HotOpenToolCallTracker,
  MAX_HOT_TOOL_RESULT_BYTES,
  MAX_IMPORTED_TITLE_BYTES,
  MAX_TURN_INPUT_JSON_BYTES,
  mergeClosedDanglingToolCalls,
  normalizeHotMessageRecord,
  normalizeSourceCompactionRecord,
  normalizeTimestamp,
  PublicTurnProjector,
  truncateUtf8ByBytes,
  type ImportedPublicMessage,
  type ImportedPublicTurn,
  type ImportedWebShellToolDetails,
} from './managed-session-jsonl-import-projection.js';

export {
  boundPreview,
  DEFAULT_MAX_TURN_DISPLAY_BYTES,
  deterministicPromptId,
  deterministicTurnId,
  MAX_ATTACHMENT_MIME_TYPE_BYTES,
  MAX_HOT_OPEN_TOOL_CALLS_BYTES,
  MAX_HOT_OPEN_TOOL_CALLS_PER_TURN,
  MAX_HOT_TOOL_RESULT_BYTES,
  MAX_IMPORTED_ATTACHMENTS_PER_MESSAGE,
  MAX_IMPORTED_MESSAGE_BYTES,
  MAX_IMPORTED_TITLE_BYTES,
  MAX_TOOL_IDENTIFIER_BYTES,
  MAX_TOOL_INPUT_BYTES,
  MAX_TOOL_PREVIEW_BYTES,
  MAX_TOOL_PREVIEW_LINES,
  MAX_TURN_INPUT_JSON_BYTES,
  type ImportedPublicMessage,
  type ImportedPublicPart,
  type ImportedPublicTurn,
  type ImportedWebShellShellResult,
  type ImportedWebShellToolDetails,
} from './managed-session-jsonl-import-projection.js';

export const DEFAULT_STREAM_CHUNK_BYTES = 256 * 1024;
export const DEFAULT_MAX_IMPORT_LINE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_IMPORT_RECORDS = 500_000;
export const DEFAULT_IN_MEMORY_INDEX_LIMIT = 100_000;
export const DEFAULT_HOT_JOURNAL_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_HOT_JOURNAL_BYTES_CAP = 32 * 1024 * 1024;
export const DEFAULT_HOT_JOURNAL_MAX_TURNS = 200;
export const DEFAULT_PUBLIC_BATCH_TURNS = 50;
export const DEFAULT_PUBLIC_BATCH_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_DIAGNOSTIC_SUBTYPE_BYTES = 128;

const MAX_SUBTURN_READ_WINDOW_BYTES = 2 * 1024 * 1024;
const ESTIMATED_TURN_RESULT_BYTES = 512;
const ESTIMATED_SYNTHETIC_COMPACTION_BYTES = 1024;
const ESTIMATED_TITLE_OVERHEAD_BYTES = 256;
const MAX_TRACKED_DIAGNOSTIC_SUBTYPES = 255;
const PUBLIC_BATCH_ENVELOPE_BYTES = 256;

const KNOWN_IMPORT_SUBTYPES: readonly string[] = [
  'session_clear',
  'chat_compression',
  'custom_title',
  'turn_result',
  'mid_turn_user_message',
  'code_mode_tool_result',
  'tool_loop_end',
  ...CARRIED_IMPORT_SYSTEM_SUBTYPES,
];

const TURN_STATUS_TO_PUBLIC = ['COMPLETED', 'CANCELLED', 'FAILED'] as const;
const TURN_STATUS_TO_RESULT = ['completed', 'cancelled', 'error'] as const;

export type JsonlImportErrorCode =
  | 'source_digest_mismatch'
  | 'import_record_limit_exceeded'
  | 'empty_import_transcript'
  | 'invalid_import_options';

export class ManagedSessionJsonlImportError extends Error {
  constructor(
    readonly code: JsonlImportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ManagedSessionJsonlImportError';
  }
}

export type HotBoundaryKind =
  | 'full_history'
  | 'source_chat_compression'
  | 'bounded_tail_window';

export interface SessionImportDiagnostic {
  readonly code: string;
  readonly count: number;
  readonly subtype?: string;
}

export interface SessionImportReport {
  readonly sourceSessionId: string | undefined;
  readonly activeRecords: number;
  readonly droppedBranchRecords: number;
  readonly skippedMalformedLines: number;
  readonly skippedOversizedLines: number;
  readonly skippedUnsupportedRecords: number;
  readonly hotTurns: number;
  readonly coldTurns: number;
  readonly hotBoundaryKind: HotBoundaryKind;
  readonly truncatedDisplayItems: number;
  readonly closedDanglingToolCalls: number;
  readonly diagnostics: readonly SessionImportDiagnostic[];
}

export interface SessionImportPriorCounts {
  readonly truncatedDisplayItems?: number;
  readonly truncatedDisplayTurns?: number;
  readonly closedDanglingToolCalls?: number;
  readonly closedDanglingToolCallsByTurn?: Readonly<Record<number, number>>;
}

export interface ImportedPublicBatch {
  readonly batchIndex: number;
  readonly totalBatches: number;
  readonly turns: readonly ImportedPublicTurn[];
  readonly messages: readonly ImportedPublicMessage[];
  readonly toolDetails: Readonly<Record<string, ImportedWebShellToolDetails>>;
  readonly truncatedDisplayItems: number;
  readonly truncatedDisplayTurns: number;
  readonly closedDanglingToolCalls: number;
}

export interface ImportedHotJournalRecord {
  readonly recordIndex: number;
  readonly record: ChatRecord;
}

export interface JsonlByteSource {
  openStream(range?: {
    readonly start: number;
    readonly end: number;
  }): AsyncIterable<Uint8Array> | Promise<AsyncIterable<Uint8Array>>;
  readRange?(start: number, length: number): Promise<Buffer>;
}

export interface PlanManagedSessionJsonlImportOptions {
  readonly targetSessionId: string;
  readonly cwd: string;
  readonly version?: string;
  readonly overrideTitle?: string;
  readonly expectedSha256?: string;
  readonly maxLineBytes?: number;
  readonly maxRecords?: number;
  readonly inMemoryIndexLimit?: number;
  readonly hotJournalMaxBytes?: number;
  readonly hotJournalMaxTurns?: number;
  readonly maxHotToolResultBytes?: number;
  readonly publicBatchTurns?: number;
  readonly publicBatchMaxBytes?: number;
  readonly maxTurnDisplayBytes?: number;
  readonly fallbackTimestampMs?: number;
  readonly signal?: AbortSignal;
  readonly onIndexProgress?: (progress: {
    readonly processedBytes: number;
    readonly scannedRecords: number;
  }) => void;
}

export interface ManagedSessionJsonlImportPlan {
  readonly sourceSha256: string;
  readonly totalBytes: number;
  readonly sourceSessionId: string | undefined;
  readonly resolvedTitle: string | undefined;
  readonly resolvedTitleSource: 'auto' | 'manual' | undefined;
  readonly totalTurns: number;
  readonly hotStartTurnIndex: number;
  readonly hotBoundaryKind: HotBoundaryKind;
  readonly publicBatchCount: number;
  readonly spilledIndexToDisk: boolean;
  streamPublicBatches(options?: {
    readonly startBatchIndex?: number;
    readonly signal?: AbortSignal;
  }): AsyncGenerator<ImportedPublicBatch>;
  streamHotJournalRecords(options?: {
    readonly startRecordIndex?: number;
    readonly signal?: AbortSignal;
  }): AsyncGenerator<ImportedHotJournalRecord>;
  /**
   * Builds the import report. Pass `priorCounts` accumulated from earlier
   * persisted `ImportedPublicBatch` checkpoints when resuming a crashed worker
   * with `startBatchIndex > 0` so skipped batches are included in the totals.
   */
  buildReport(priorCounts?: SessionImportPriorCounts): SessionImportReport;
  close(): Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createBufferJsonlSource(
  data: Buffer | Uint8Array | string,
  chunkSize = DEFAULT_STREAM_CHUNK_BYTES,
): JsonlByteSource {
  const buf =
    typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const step = Math.max(1, chunkSize);
  return {
    async *openStream(range) {
      const start = range ? Math.max(0, range.start) : 0;
      const end = range
        ? Math.min(buf.byteLength, range.end + 1)
        : buf.byteLength;
      for (let pos = start; pos < end; pos += step) {
        yield buf.subarray(pos, Math.min(pos + step, end));
      }
    },
    async readRange(start, length) {
      return Buffer.from(buf.subarray(start, start + length));
    },
  };
}

export function createFileJsonlSource(
  filePath: string,
  chunkSize = DEFAULT_STREAM_CHUNK_BYTES,
): JsonlByteSource {
  const step = Math.max(1, chunkSize);
  return {
    async *openStream(range) {
      const handle = await fs.open(filePath, 'r');
      try {
        const stats = await handle.stat();
        const start = range ? Math.max(0, range.start) : 0;
        const end = range ? Math.min(stats.size, range.end + 1) : stats.size;
        let pos = start;
        const buf = Buffer.allocUnsafe(
          Math.min(step, Math.max(1, end - start)),
        );
        while (pos < end) {
          const toRead = Math.min(step, end - pos);
          const { bytesRead } = await handle.read(buf, 0, toRead, pos);
          if (bytesRead === 0) break;
          yield Buffer.from(buf.subarray(0, bytesRead));
          pos += bytesRead;
        }
      } finally {
        await handle.close();
      }
    },
    async readRange(start, length) {
      const handle = await fs.open(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buf, 0, length, start);
        return buf.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
}

function classifyRecordForImport(
  type: TranscriptRecordType,
  subtype: string | undefined,
):
  | 'conversation'
  | 'chat_compression'
  | 'custom_title'
  | 'turn_result'
  | 'carried_system'
  | 'unsupported' {
  if (type === 'user') {
    return subtype === undefined || subtype === 'mid_turn_user_message'
      ? 'conversation'
      : 'unsupported';
  }
  if (type === 'assistant') {
    return subtype === undefined ? 'conversation' : 'unsupported';
  }
  if (type === 'tool_result') {
    return subtype === undefined ||
      subtype === 'code_mode_tool_result' ||
      subtype === 'tool_loop_end'
      ? 'conversation'
      : 'unsupported';
  }
  if (subtype === 'chat_compression') return 'chat_compression';
  if (subtype === 'custom_title') return 'custom_title';
  if (subtype === 'turn_result') return 'turn_result';
  if (subtype !== undefined && CARRIED_IMPORT_SYSTEM_SUBTYPES.has(subtype)) {
    return 'carried_system';
  }
  return 'unsupported';
}

function addDiagnosticCount(
  map: Map<string, SessionImportDiagnostic>,
  code: string,
  count: number,
  subtype?: string,
): void {
  if (count <= 0) return;
  const key = subtype ? `${code}\u0000${subtype}` : code;
  const existing = map.get(key);
  if (existing) {
    map.set(key, { ...existing, count: existing.count + count });
  } else {
    map.set(key, { code, count, ...(subtype ? { subtype } : {}) });
  }
}

function extractTurnResultStateCode(record: TranscriptRecordInput): number {
  if (record.type !== 'system' || record.subtype !== 'turn_result') {
    return 0;
  }
  const payload = isPlainObject(record.systemPayload)
    ? record.systemPayload
    : undefined;
  const state = payload?.['state'];
  if (state === 'completed') return 1;
  if (state === 'cancelled') return 2;
  if (state === 'error') return 3;
  return 0;
}

function extractCustomTitle(record: TranscriptRecordInput): {
  readonly customTitle: string | undefined;
  readonly titleSource: 'auto' | 'manual' | undefined;
} {
  if (record.type !== 'system' || record.subtype !== 'custom_title') {
    return { customTitle: undefined, titleSource: undefined };
  }
  const payload = isPlainObject(record.systemPayload)
    ? record.systemPayload
    : undefined;
  const title = payload?.['customTitle'];
  if (typeof title !== 'string' || title.length === 0) {
    return { customTitle: undefined, titleSource: undefined };
  }
  const src = payload?.['titleSource'];
  return {
    customTitle: title,
    titleSource: src === 'auto' || src === 'manual' ? src : undefined,
  };
}

function sanitizeSubtypeForTracking(
  subtype: string | undefined,
): string | undefined {
  if (subtype === undefined) return undefined;
  if (
    subtype.length > MAX_DIAGNOSTIC_SUBTYPE_BYTES ||
    Buffer.byteLength(subtype, 'utf8') > MAX_DIAGNOSTIC_SUBTYPE_BYTES
  ) {
    return 'unknown';
  }
  return subtype;
}

function hasNonEmptyCustomTitle(record: TranscriptRecordInput): boolean {
  return extractCustomTitle(record).customTitle !== undefined;
}

function hasValidCompressedHistory(record: TranscriptRecordInput): boolean {
  if (record.type !== 'system' || record.subtype !== 'chat_compression') {
    return false;
  }
  const payload = isPlainObject(record.systemPayload)
    ? record.systemPayload
    : undefined;
  const history = payload?.['compressedHistory'];
  return Array.isArray(history) && history.length > 0;
}

export async function planManagedSessionJsonlImport(
  source: JsonlByteSource,
  options: PlanManagedSessionJsonlImportOptions,
): Promise<ManagedSessionJsonlImportPlan> {
  if (!options.targetSessionId || options.targetSessionId.trim().length === 0) {
    throw new ManagedSessionJsonlImportError(
      'invalid_import_options',
      'targetSessionId is required.',
    );
  }
  const maxLineBytes = Math.max(
    1,
    options.maxLineBytes ?? DEFAULT_MAX_IMPORT_LINE_BYTES,
  );
  const maxRecords = Math.max(
    1,
    options.maxRecords ?? DEFAULT_MAX_IMPORT_RECORDS,
  );
  const inMemoryIndexLimit = Math.max(
    1,
    options.inMemoryIndexLimit ?? DEFAULT_IN_MEMORY_INDEX_LIMIT,
  );
  const hotJournalMaxBytes = Math.min(
    MAX_HOT_JOURNAL_BYTES_CAP,
    Math.max(1, options.hotJournalMaxBytes ?? DEFAULT_HOT_JOURNAL_MAX_BYTES),
  );
  const hotJournalMaxTurns = Math.max(
    1,
    options.hotJournalMaxTurns ?? DEFAULT_HOT_JOURNAL_MAX_TURNS,
  );
  const maxHotToolResultBytes = Math.max(
    4096,
    options.maxHotToolResultBytes ?? MAX_HOT_TOOL_RESULT_BYTES,
  );
  const publicBatchTurns = Math.max(
    1,
    options.publicBatchTurns ?? DEFAULT_PUBLIC_BATCH_TURNS,
  );
  const publicBatchMaxBytes = Math.max(
    1,
    options.publicBatchMaxBytes ?? DEFAULT_PUBLIC_BATCH_MAX_BYTES,
  );
  const maxTurnDisplayBytes = Math.max(
    1024,
    options.maxTurnDisplayBytes ?? DEFAULT_MAX_TURN_DISPLAY_BYTES,
  );
  const fallbackTimestampMs = options.fallbackTimestampMs ?? Date.now();
  const version = options.version ?? 'imported';

  const pass1Store = new Pass1RecordStore(inMemoryIndexLimit);
  try {
    const hasher = createHash('sha256');
    const diagnostics = new Map<string, SessionImportDiagnostic>();
    const trackedDiagnosticSubtypes = new Set<string>();
    const uuidTable = new UuidIndexTable();
    const unresolvedParents = new UnresolvedParentBuffer();
    const subtypeToCode = new Map<string, number>();
    const codeToSubtype: Array<string | undefined> = [undefined];

    const recordUnsupportedSubtype = (
      rawSubtype: string | undefined,
      fallbackType: string,
    ): void => {
      const sanitized = sanitizeSubtypeForTracking(rawSubtype) ?? fallbackType;
      let keySubtype = sanitized;
      if (!trackedDiagnosticSubtypes.has(keySubtype)) {
        if (trackedDiagnosticSubtypes.size >= MAX_TRACKED_DIAGNOSTIC_SUBTYPES) {
          keySubtype = 'unknown';
        } else {
          trackedDiagnosticSubtypes.add(keySubtype);
        }
      }
      addDiagnosticCount(
        diagnostics,
        'unsupported_subtype_skipped',
        1,
        keySubtype,
      );
    };

    const internSubtype = (subtype: string | undefined): number => {
      const sanitized = sanitizeSubtypeForTracking(subtype);
      if (sanitized === undefined) return 0;
      const existing = subtypeToCode.get(sanitized);
      if (existing !== undefined) return existing;
      if (codeToSubtype.length >= 255) {
        return 255;
      }
      const next = codeToSubtype.length;
      subtypeToCode.set(sanitized, next);
      codeToSubtype.push(sanitized);
      return next;
    };
    for (const knownSubtype of KNOWN_IMPORT_SUBTYPES) {
      internSubtype(knownSubtype);
    }

    let totalBytes = 0;
    let totalRecordCount = 0;
    let totalConversationRecords = 0;
    let skippedMalformedLines = 0;
    let skippedOversizedLines = 0;
    let skippedUnsupportedRecords = 0;
    let sourceSessionId: string | undefined;
    let lastConversationFirstIdx = -1;

    let currentLineChunks: Buffer[] = [];
    let currentLineBytes = 0;
    let currentLineStartOffset = 0;
    let discardingOversized = false;

    const processLine = async (
      initialOffset: number,
      initialRawLine: Buffer,
    ): Promise<void> => {
      let lineOffset = initialOffset;
      let rawLine = initialRawLine;
      if (
        lineOffset === 0 &&
        rawLine.byteLength >= 3 &&
        rawLine[0] === 0xef &&
        rawLine[1] === 0xbb &&
        rawLine[2] === 0xbf
      ) {
        lineOffset += 3;
        rawLine = rawLine.subarray(3);
      }
      let effectiveLen = rawLine.byteLength;
      if (effectiveLen > 0 && rawLine[effectiveLen - 1] === 0x0d) {
        effectiveLen -= 1;
      }
      if (effectiveLen === 0) return;
      const sliced =
        effectiveLen === rawLine.byteLength
          ? rawLine
          : rawLine.subarray(0, effectiveLen);
      const lineStr = sliced.toString('utf8');
      if (lineStr.trim().length === 0) return;

      const parsed = parseLineTolerantWithIntegrity<unknown>(
        lineStr,
        'import.jsonl',
      );
      if (!parsed.complete) {
        skippedMalformedLines += 1;
      }
      if (parsed.records.length === 0) {
        return;
      }

      const approxPerFragment = Math.max(
        1,
        Math.ceil(effectiveLen / parsed.records.length),
      );
      for (let fragIdx = 0; fragIdx < parsed.records.length; fragIdx += 1) {
        totalRecordCount += 1;
        if (totalRecordCount > maxRecords) {
          throw new ManagedSessionJsonlImportError(
            'import_record_limit_exceeded',
            `Import exceeds the maximum limit of ${maxRecords} records.`,
          );
        }
        const validated = validateTranscriptRecord(
          parsed.records[fragIdx],
          totalRecordCount - 1,
          { restoreToolResultDisplay: false },
        );
        if (!validated.record) {
          skippedMalformedLines += 1;
          continue;
        }
        const rec = validated.record;
        if (!isTranscriptConversationRecord(rec)) {
          skippedUnsupportedRecords += 1;
          recordUnsupportedSubtype(rec.subtype, rec.type);
          continue;
        }

        totalConversationRecords += 1;
        if (sourceSessionId === undefined) {
          sourceSessionId = rec.sessionId;
        }

        const entryIdx = pass1Store.length;
        let parentFirstIdx = PARENT_ROOT;
        if (rec.parentUuid !== null) {
          const foundParent = uuidTable.lookupFirstIdx(rec.parentUuid);
          if (foundParent >= 0) {
            parentFirstIdx = foundParent;
          } else {
            parentFirstIdx = PARENT_MISSING;
            unresolvedParents.push(entryIdx, rec.parentUuid);
          }
        }

        const packedMeta = packRecordMeta(
          rec.type,
          internSubtype(rec.subtype),
          extractTurnResultStateCode(rec),
          hasValidCompressedHistory(rec),
          hasNonEmptyCustomTitle(rec),
          estimateRecordPublicExtraBytes(rec, approxPerFragment),
        );
        await pass1Store.push(
          lineOffset,
          effectiveLen,
          approxPerFragment,
          fragIdx,
          packedMeta,
          parentFirstIdx,
        );

        const { firstIdx, prevLastIdx } = uuidTable.upsert(rec.uuid, entryIdx);
        if (prevLastIdx >= 0) {
          await pass1Store.setNextFragIdx(prevLastIdx, entryIdx);
        }
        lastConversationFirstIdx = firstIdx;
      }
    };

    const stream = await source.openStream();
    for await (const rawChunk of stream) {
      options.signal?.throwIfAborted();
      if (rawChunk.byteLength === 0) continue;
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(
            rawChunk.buffer,
            rawChunk.byteOffset,
            rawChunk.byteLength,
          );
      hasher.update(chunk);

      let cursor = 0;
      while (cursor < chunk.byteLength) {
        const nlPos = chunk.indexOf(0x0a, cursor);
        const sliceEnd = nlPos === -1 ? chunk.byteLength : nlPos;
        const pieceLen = sliceEnd - cursor;

        if (!discardingOversized) {
          if (currentLineBytes + pieceLen > maxLineBytes) {
            discardingOversized = true;
            currentLineChunks = [];
            currentLineBytes = 0;
          } else if (nlPos !== -1 && currentLineBytes === 0) {
            // Fast path: full line lies inside the current chunk and is consumed
            // immediately before the next yield, so no Buffer copy is needed.
            if (pieceLen > 0) {
              await processLine(
                currentLineStartOffset,
                chunk.subarray(cursor, nlPos),
              );
            }
            currentLineStartOffset = totalBytes + nlPos + 1;
            cursor = nlPos + 1;
            continue;
          } else if (pieceLen > 0) {
            // Line spans multiple chunks: copy slice so callers that reuse a
            // scratch Uint8Array across yields cannot corrupt buffered lines.
            currentLineChunks.push(
              Buffer.from(chunk.subarray(cursor, sliceEnd)),
            );
            currentLineBytes += pieceLen;
          }
        }

        if (nlPos !== -1) {
          if (discardingOversized) {
            skippedOversizedLines += 1;
            addDiagnosticCount(diagnostics, 'oversized_line_skipped', 1);
            discardingOversized = false;
          } else if (currentLineBytes > 0) {
            const lineBuf =
              currentLineChunks.length === 1
                ? currentLineChunks[0]!
                : Buffer.concat(currentLineChunks, currentLineBytes);
            currentLineChunks = [];
            currentLineBytes = 0;
            await processLine(currentLineStartOffset, lineBuf);
          }
          currentLineStartOffset = totalBytes + nlPos + 1;
          cursor = nlPos + 1;
        } else {
          cursor = chunk.byteLength;
        }
      }

      totalBytes += chunk.byteLength;
      options.onIndexProgress?.({
        processedBytes: totalBytes,
        scannedRecords: totalRecordCount,
      });
    }

    // Flush trailing line without terminating newline.
    if (discardingOversized) {
      skippedOversizedLines += 1;
      addDiagnosticCount(diagnostics, 'oversized_line_skipped', 1);
    } else if (currentLineBytes > 0) {
      const lineBuf =
        currentLineChunks.length === 1
          ? currentLineChunks[0]!
          : Buffer.concat(currentLineChunks, currentLineBytes);
      currentLineChunks = [];
      currentLineBytes = 0;
      await processLine(currentLineStartOffset, lineBuf);
    }

    const sourceSha256 = hasher.digest('hex');
    if (
      options.expectedSha256 !== undefined &&
      options.expectedSha256.toLowerCase() !== sourceSha256
    ) {
      throw new ManagedSessionJsonlImportError(
        'source_digest_mismatch',
        `Source SHA-256 ${sourceSha256} does not match expected ${options.expectedSha256}.`,
      );
    }

    if (lastConversationFirstIdx < 0) {
      throw new ManagedSessionJsonlImportError(
        'empty_import_transcript',
        'Import transcript contains no conversation records.',
      );
    }

    // Resolve any forward/cyclic parent pointers now that all Pass 1 UUIDs exist,
    // then immediately drop the UUID hash table to reclaim its memory.
    for (let i = 0; i < unresolvedParents.length; i += 1) {
      const found = uuidTable.lookupFirstIdxByKey(
        unresolvedParents.keyWordAt(i, 0),
        unresolvedParents.keyWordAt(i, 1),
        unresolvedParents.keyWordAt(i, 2),
        unresolvedParents.keyWordAt(i, 3),
      );
      if (found >= 0) {
        await pass1Store.setParentFirstIdx(unresolvedParents.childAt(i), found);
      }
    }
    unresolvedParents.clear();
    uuidTable.clear();

    // Walk active main chain backwards from leaf using a compact 1-bit-per-record
    // visited bitset (62.5 KiB for 500k records) and Int32Array chain buffer.
    const totalStored = pass1Store.length;
    const visitedBits = new Uint8Array(Math.ceil(totalStored / 8));
    let chainCap = Math.min(Math.max(totalStored, 64), 1024);
    let chainFirstIdxs = new Int32Array(chainCap);
    let chainLen = 0;
    const recView: Pass1RecordView = {
      lineOffset: 0,
      lineLength: 0,
      approxBytes: 0,
      fragmentIndex: 0,
      packedMeta: 0,
      parentFirstIdx: PARENT_ROOT,
      nextFragIdx: -1,
    };

    let currentIdx = lastConversationFirstIdx;
    while (currentIdx >= 0) {
      const bytePos = currentIdx >>> 3;
      const bitMask = 1 << (currentIdx & 7);
      if ((visitedBits[bytePos]! & bitMask) !== 0) {
        addDiagnosticCount(diagnostics, 'parent_cycle_detected', 1);
        break;
      }
      visitedBits[bytePos] = visitedBits[bytePos]! | bitMask;
      if (chainLen >= chainFirstIdxs.length) {
        chainCap = Math.min(totalStored, chainFirstIdxs.length * 2);
        const nextChain = new Int32Array(chainCap);
        nextChain.set(chainFirstIdxs);
        chainFirstIdxs = nextChain;
      }
      chainFirstIdxs[chainLen] = currentIdx;
      chainLen += 1;

      await pass1Store.readInto(currentIdx, recView);
      if (recView.parentFirstIdx === PARENT_ROOT) break;
      if (recView.parentFirstIdx === PARENT_MISSING) {
        addDiagnosticCount(diagnostics, 'history_gap_detected', 1);
        break;
      }
      currentIdx = recView.parentFirstIdx;
    }

    // Reverse in-place to chronological order.
    for (let lo = 0, hi = chainLen - 1; lo < hi; lo += 1, hi -= 1) {
      const tmp = chainFirstIdxs[lo]!;
      chainFirstIdxs[lo] = chainFirstIdxs[hi]!;
      chainFirstIdxs[hi] = tmp;
    }

    // Locate last `session_clear` on the active chain.
    const sessionClearSubtypeCode = subtypeToCode.get('session_clear') ?? -1;
    let lastSessionClearPos = -1;
    if (sessionClearSubtypeCode > 0) {
      for (let i = 0; i < chainLen; i += 1) {
        await pass1Store.readInto(chainFirstIdxs[i]!, recView);
        if (
          unpackType(recView.packedMeta) === 'system' &&
          unpackSubtypeCode(recView.packedMeta) === sessionClearSubtypeCode
        ) {
          lastSessionClearPos = i;
        }
      }
    }

    const activeStart = lastSessionClearPos >= 0 ? lastSessionClearPos + 1 : 0;
    const activeRecordCount = chainLen - activeStart;

    const activeEntries = new ActiveEntryStore(activeRecordCount);
    const turns = new CompactTurnTable();
    const turnLastResultPass1Idxs: number[] = [];

    let activeFragmentCount = 0;
    let hasUserOrAssistant = false;
    let lastCustomTitlePass1Idx = -1;
    let lastCompressionPass1Idx = -1;
    let lastCompressionTurnIdx = -1;
    let lastCompressionEntryOffset = 0;
    let lastCompressionApproxBytes = 0;
    let currentTurnIdx = -1;

    const appendPass1EntryToActiveStore = async (
      firstIdx: number,
    ): Promise<{
      readonly activeEntryIdx: number;
      readonly fragCount: number;
      readonly approxBytes: number;
      readonly publicExtraBytes: number;
      readonly oversized: boolean;
    }> => {
      const savedFragCount = activeEntries.fragCount;
      let fragCount = 0;
      let approxBytes = 0;
      let physicalLineBytes = 0;
      let prevLineOffset = -1;
      let publicExtraBytes = 0;
      let oversized = false;
      let cur = firstIdx;
      while (cur >= 0) {
        await pass1Store.readInto(cur, recView);
        fragCount += 1;
        approxBytes += recView.approxBytes;
        if (recView.lineOffset !== prevLineOffset) {
          physicalLineBytes += recView.lineLength;
          prevLineOffset = recView.lineOffset;
        }
        if (
          fragCount > 1 &&
          (approxBytes > maxLineBytes || physicalLineBytes > maxLineBytes)
        ) {
          oversized = true;
        }
        if (!oversized) {
          activeEntries.pushFragment(
            recView.lineOffset,
            recView.lineLength,
            recView.fragmentIndex,
          );
          publicExtraBytes += unpackPublicExtraBytes(recView.packedMeta);
        }
        cur = recView.nextFragIdx;
      }
      if (oversized) {
        activeEntries.fragCount = savedFragCount;
        return {
          activeEntryIdx: -1,
          fragCount,
          approxBytes,
          publicExtraBytes: 0,
          oversized: true,
        };
      }
      const activeEntryIdx = activeEntries.commitEntry(
        savedFragCount,
        fragCount,
        approxBytes,
      );
      return {
        activeEntryIdx,
        fragCount,
        approxBytes,
        publicExtraBytes,
        oversized: false,
      };
    };

    const countPass1EntryFragments = async (
      firstIdx: number,
    ): Promise<{
      readonly fragCount: number;
      readonly approxBytes: number;
      readonly hasCustomTitle: boolean;
      readonly oversized: boolean;
    }> => {
      let fragCount = 0;
      let approxBytes = 0;
      let physicalLineBytes = 0;
      let prevLineOffset = -1;
      let hasCustomTitle = false;
      let cur = firstIdx;
      while (cur >= 0) {
        await pass1Store.readInto(cur, recView);
        fragCount += 1;
        approxBytes += recView.approxBytes;
        if (recView.lineOffset !== prevLineOffset) {
          physicalLineBytes += recView.lineLength;
          prevLineOffset = recView.lineOffset;
        }
        if (unpackHasCustomTitle(recView.packedMeta)) {
          hasCustomTitle = true;
        }
        cur = recView.nextFragIdx;
      }
      const oversized =
        fragCount > 1 &&
        (approxBytes > maxLineBytes || physicalLineBytes > maxLineBytes);
      return { fragCount, approxBytes, hasCustomTitle, oversized };
    };

    for (let i = activeStart; i < chainLen; i += 1) {
      const firstIdx = chainFirstIdxs[i]!;
      await pass1Store.readInto(firstIdx, recView);
      const type = unpackType(recView.packedMeta);
      const subtypeCode = unpackSubtypeCode(recView.packedMeta);
      const subtype =
        subtypeCode === 255 ? 'unknown' : codeToSubtype[subtypeCode];
      const hasCompressedHistory = unpackHasCompressedHistory(
        recView.packedMeta,
      );
      const turnResultStateCode = unpackTurnResultStateCode(recView.packedMeta);

      if (
        (type === 'user' &&
          (subtype === undefined || subtype === 'mid_turn_user_message')) ||
        (type === 'assistant' && subtype === undefined)
      ) {
        hasUserOrAssistant = true;
      }

      const cls = classifyRecordForImport(type, subtype);
      if (cls === 'unsupported') {
        const { fragCount } = await countPass1EntryFragments(firstIdx);
        activeFragmentCount += fragCount;
        skippedUnsupportedRecords += 1;
        recordUnsupportedSubtype(subtype, type);
        continue;
      }
      if (cls === 'custom_title') {
        const { fragCount, hasCustomTitle, oversized } =
          await countPass1EntryFragments(firstIdx);
        activeFragmentCount += fragCount;
        if (oversized) {
          skippedOversizedLines += 1;
          addDiagnosticCount(
            diagnostics,
            'oversized_logical_record_skipped',
            1,
          );
        } else if (hasCustomTitle) {
          lastCustomTitlePass1Idx = firstIdx;
        }
        continue;
      }
      if (cls === 'chat_compression') {
        const { fragCount, approxBytes, oversized } =
          await countPass1EntryFragments(firstIdx);
        activeFragmentCount += fragCount;
        if (oversized) {
          skippedOversizedLines += 1;
          addDiagnosticCount(
            diagnostics,
            'oversized_logical_record_skipped',
            1,
          );
        } else if (hasCompressedHistory) {
          lastCompressionPass1Idx = firstIdx;
          lastCompressionTurnIdx = currentTurnIdx;
          lastCompressionEntryOffset =
            currentTurnIdx >= 0 ? turns.entryCounts[currentTurnIdx]! : 0;
          lastCompressionApproxBytes = approxBytes;
        } else {
          skippedUnsupportedRecords += 1;
          recordUnsupportedSubtype('chat_compression', 'system');
        }
        continue;
      }

      if (type === 'user' && subtype === undefined) {
        const appended = await appendPass1EntryToActiveStore(firstIdx);
        activeFragmentCount += appended.fragCount;
        if (appended.oversized) {
          skippedOversizedLines += 1;
          addDiagnosticCount(
            diagnostics,
            'oversized_logical_record_skipped',
            1,
          );
          continue;
        }
        currentTurnIdx = turns.push(
          appended.activeEntryIdx,
          appended.approxBytes + ESTIMATED_TURN_RESULT_BYTES,
          appended.approxBytes + appended.publicExtraBytes,
        );
        turnLastResultPass1Idxs.push(-1);
        continue;
      }

      if (currentTurnIdx < 0) {
        const { fragCount } = await countPass1EntryFragments(firstIdx);
        activeFragmentCount += fragCount;
        addDiagnosticCount(diagnostics, 'leading_orphan_record_skipped', 1);
        continue;
      }

      if (cls === 'turn_result') {
        const { fragCount, oversized } =
          await countPass1EntryFragments(firstIdx);
        activeFragmentCount += fragCount;
        turns.statusCodes[currentTurnIdx] =
          turnResultStateCode === 2 ? 1 : turnResultStateCode === 3 ? 2 : 0;
        if (oversized) {
          skippedOversizedLines += 1;
          addDiagnosticCount(
            diagnostics,
            'oversized_logical_record_skipped',
            1,
          );
        } else {
          turnLastResultPass1Idxs[currentTurnIdx] = firstIdx;
        }
        continue;
      }

      const appended = await appendPass1EntryToActiveStore(firstIdx);
      activeFragmentCount += appended.fragCount;
      if (appended.oversized) {
        skippedOversizedLines += 1;
        addDiagnosticCount(diagnostics, 'oversized_logical_record_skipped', 1);
        continue;
      }
      turns.entryCounts[currentTurnIdx] =
        turns.entryCounts[currentTurnIdx]! + 1;
      turns.hotBytes[currentTurnIdx] =
        turns.hotBytes[currentTurnIdx]! + appended.approxBytes;
      turns.cappedHotBytes[currentTurnIdx] =
        turns.cappedHotBytes[currentTurnIdx]! +
        (type === 'tool_result'
          ? Math.min(appended.approxBytes, maxHotToolResultBytes)
          : appended.approxBytes);
      if (cls !== 'carried_system') {
        turns.publicEstBytes[currentTurnIdx] =
          turns.publicEstBytes[currentTurnIdx]! +
          appended.approxBytes +
          appended.publicExtraBytes;
      }
    }

    const droppedBranchRecords = Math.max(
      0,
      totalConversationRecords - activeFragmentCount,
    );

    if (!hasUserOrAssistant) {
      throw new ManagedSessionJsonlImportError(
        'empty_import_transcript',
        'Import transcript contains no user or assistant messages.',
      );
    }

    if (turns.count === 0) {
      throw new ManagedSessionJsonlImportError(
        'empty_import_transcript',
        'Import transcript contains no user turns.',
      );
    }

    // Resolve the single winning session title on demand so Pass 1 never holds
    // title strings in memory across branch or title floods.
    let effectiveTitle: string | undefined;
    let effectiveTitleSource: 'auto' | 'manual' | undefined;
    const trimmedOverrideTitle = options.overrideTitle?.trim();
    if (trimmedOverrideTitle && trimmedOverrideTitle.length > 0) {
      effectiveTitle = truncateUtf8ByBytes(
        trimmedOverrideTitle,
        MAX_IMPORTED_TITLE_BYTES,
      ).text;
      effectiveTitleSource = 'manual';
    } else if (lastCustomTitlePass1Idx >= 0) {
      const savedEntryCount = activeEntries.entryCount;
      const savedFragCount = activeEntries.fragCount;
      const { activeEntryIdx } = await appendPass1EntryToActiveStore(
        lastCustomTitlePass1Idx,
      );
      const loadedTitle = await loadActiveEntries(
        source,
        activeEntries,
        [activeEntryIdx],
        options.signal,
      );
      activeEntries.entryCount = savedEntryCount;
      activeEntries.fragCount = savedFragCount;
      const titleRecord = loadedTitle.get(activeEntryIdx);
      if (titleRecord) {
        const extracted = extractCustomTitle(titleRecord);
        if (extracted.customTitle !== undefined) {
          effectiveTitle = truncateUtf8ByBytes(
            extracted.customTitle,
            MAX_IMPORTED_TITLE_BYTES,
          ).text;
          effectiveTitleSource = extracted.titleSource;
        }
      }
    }

    const titleBudgetBytes =
      effectiveTitle && effectiveTitle.length > 0
        ? Buffer.byteLength(effectiveTitle, 'utf8') +
          ESTIMATED_TITLE_OVERHEAD_BYTES
        : 0;

    // Decide cold/hot split (Cases 1, 2, 3 from design section 5.4), accounting
    // for normalized `turn_result` settlement, compaction anchor, and title.
    let totalHotBytes = 0;
    for (let t = 0; t < turns.count; t += 1) {
      totalHotBytes += turns.hotBytes[t]!;
    }
    let hotBoundaryKind: HotBoundaryKind;
    let hotStartTurnIndex: number;
    let hotAnchorEntryIdx = -1;
    let firstHotTurnEntryOffset = 0;
    const boundedTailMaxBytes = Math.max(
      1,
      hotJournalMaxBytes -
        titleBudgetBytes -
        ESTIMATED_SYNTHETIC_COMPACTION_BYTES,
    );

    if (
      lastCompressionPass1Idx < 0 &&
      totalHotBytes + titleBudgetBytes <= hotJournalMaxBytes &&
      turns.count <= hotJournalMaxTurns
    ) {
      hotBoundaryKind = 'full_history';
      hotStartTurnIndex = 0;
    } else if (lastCompressionPass1Idx >= 0) {
      let candidateStartTurn: number;
      let candidateEntryOffset = 0;
      if (lastCompressionTurnIdx < 0) {
        candidateStartTurn = 0;
      } else {
        const anchorTurnEntryCount = turns.entryCounts[lastCompressionTurnIdx]!;
        if (lastCompressionEntryOffset < anchorTurnEntryCount) {
          candidateStartTurn = lastCompressionTurnIdx;
          candidateEntryOffset = lastCompressionEntryOffset;
        } else {
          candidateStartTurn = lastCompressionTurnIdx + 1;
        }
      }
      let tailBytes = lastCompressionApproxBytes + titleBudgetBytes;
      for (let t = candidateStartTurn; t < turns.count; t += 1) {
        if (t === candidateStartTurn && candidateEntryOffset > 0) {
          const base = turns.entryStarts[t]!;
          const end = base + turns.entryCounts[t]!;
          for (let e = base + candidateEntryOffset; e < end; e += 1) {
            tailBytes += activeEntries.entryApproxBytes[e]!;
          }
          tailBytes += ESTIMATED_TURN_RESULT_BYTES;
        } else {
          tailBytes += turns.hotBytes[t]!;
        }
      }
      const tailTurns = turns.count - candidateStartTurn;
      if (tailBytes <= hotJournalMaxBytes && tailTurns <= hotJournalMaxTurns) {
        hotBoundaryKind = 'source_chat_compression';
        hotStartTurnIndex = candidateStartTurn;
        hotAnchorEntryIdx = (
          await appendPass1EntryToActiveStore(lastCompressionPass1Idx)
        ).activeEntryIdx;
        firstHotTurnEntryOffset = candidateEntryOffset;
      } else {
        hotBoundaryKind = 'bounded_tail_window';
        hotStartTurnIndex = selectBoundedTailStartTurn(
          turns,
          boundedTailMaxBytes,
          hotJournalMaxTurns,
        );
      }
    } else {
      hotBoundaryKind = 'bounded_tail_window';
      hotStartTurnIndex = selectBoundedTailStartTurn(
        turns,
        boundedTailMaxBytes,
        hotJournalMaxTurns,
      );
    }

    // Append source `turn_result` entries strictly for hot turns that had one.
    for (let t = hotStartTurnIndex; t < turns.count; t += 1) {
      const resultPass1Idx = turnLastResultPass1Idxs[t]!;
      if (resultPass1Idx >= 0) {
        turns.resultEntryIdxs[t] = (
          await appendPass1EntryToActiveStore(resultPass1Idx)
        ).activeEntryIdx;
      }
    }

    const coldTurns = hotStartTurnIndex;
    const hotTurns = turns.count - hotStartTurnIndex;
    if (hotBoundaryKind === 'bounded_tail_window') {
      addDiagnosticCount(
        diagnostics,
        'hot_context_bounded_tail_window',
        Math.max(1, coldTurns),
      );
    }
    if (coldTurns > 0) {
      addDiagnosticCount(
        diagnostics,
        'cold_turns_excluded_from_private_journal',
        coldTurns,
      );
    }

    // Build deterministic byte-and-turn-bounded public batch boundaries before
    // releasing Pass 1 turn byte arrays so resume checkpoints remain stable.
    const maxSingleTurnPublicBytes =
      maxTurnDisplayBytes + MAX_TURN_INPUT_JSON_BYTES + 64 * 1024;
    const batchStartsList: number[] = [];
    let currentBatchTurns = 0;
    let currentBatchEstBytes = PUBLIC_BATCH_ENVELOPE_BYTES;
    for (let t = 0; t < turns.count; t += 1) {
      const estTurnBytes = Math.min(
        turns.publicEstBytes[t]!,
        maxSingleTurnPublicBytes,
      );
      if (
        currentBatchTurns === 0 ||
        currentBatchTurns >= publicBatchTurns ||
        currentBatchEstBytes + estTurnBytes > publicBatchMaxBytes
      ) {
        batchStartsList.push(t);
        currentBatchTurns = 1;
        currentBatchEstBytes = PUBLIC_BATCH_ENVELOPE_BYTES + estTurnBytes;
      } else {
        currentBatchTurns += 1;
        currentBatchEstBytes += estTurnBytes;
      }
    }
    let batchTurnStarts = Uint32Array.from(batchStartsList);

    // Pass 1 is complete; release the temporary spill store, shrink typed arrays
    // to exact active size, and drop all Pass 1 auxiliary structures.
    const spilledIndexToDisk = pass1Store.isSpilled;
    await pass1Store.close();
    activeEntries.trimToFit();
    turns.trimForPass2();
    turnLastResultPass1Idxs.length = 0;
    chainFirstIdxs = new Int32Array(0);

    const totalTurns = turns.count;
    const publicBatchCount = batchTurnStarts.length;

    // Track Pass 2 metrics per turnIndex so in-process retries do not double-count.
    const truncatedByTurn = new Map<number, number>();
    const turnDisplayTruncatedTurns = new Set<number>();
    const publicDanglingByTurn = new Map<number, number>();
    const hotDanglingByTurn = new Map<number, number>();
    const hotOverflowDanglingByTurn = new Map<number, number>();
    let firstStreamedPublicTurn = totalTurns;

    const loadEntries = (
      entryIndices: readonly number[],
      signal?: AbortSignal,
    ): Promise<Map<number, ChatRecord>> =>
      loadActiveEntries(source, activeEntries, entryIndices, signal);

    return {
      sourceSha256,
      totalBytes,
      sourceSessionId,
      resolvedTitle: effectiveTitle,
      resolvedTitleSource: effectiveTitleSource,
      totalTurns,
      hotStartTurnIndex,
      hotBoundaryKind,
      publicBatchCount,
      spilledIndexToDisk,

      async *streamPublicBatches(streamOptions) {
        const startBatchIndex = Math.max(
          0,
          streamOptions?.startBatchIndex ?? 0,
        );
        for (
          let batchIndex = startBatchIndex;
          batchIndex < publicBatchCount;
          batchIndex += 1
        ) {
          streamOptions?.signal?.throwIfAborted();
          const turnStart = batchTurnStarts[batchIndex]!;
          const turnEnd =
            batchIndex + 1 < publicBatchCount
              ? batchTurnStarts[batchIndex + 1]!
              : totalTurns;
          if (turnStart < firstStreamedPublicTurn) {
            firstStreamedPublicTurn = turnStart;
          }
          const projectedTurns: ImportedPublicTurn[] = [];
          const projectedMessages: ImportedPublicMessage[] = [];
          const projectedToolDetails: Record<
            string,
            ImportedWebShellToolDetails
          > = {};
          let batchTruncatedDisplayItems = 0;
          let batchTruncatedDisplayTurns = 0;
          let batchClosedDanglingToolCalls = 0;

          // Stream entries across [turnStart, turnEnd) in <= 2 MiB sub-windows
          // into an incremental per-turn projector so even a single oversized
          // turn never materializes all raw ChatRecords in memory at once.
          let curTurn = turnStart;
          let curEntryOffset = 0;
          let projector: PublicTurnProjector | undefined;

          const finalizeTurn = (t: number, proj: PublicTurnProjector): void => {
            const projected = proj.finish();
            if (projected.truncatedDisplayItems > 0) {
              truncatedByTurn.set(t, projected.truncatedDisplayItems);
            } else {
              truncatedByTurn.delete(t);
            }
            if (projected.turnDisplayTruncated) {
              turnDisplayTruncatedTurns.add(t);
              batchTruncatedDisplayTurns += 1;
            } else {
              turnDisplayTruncatedTurns.delete(t);
            }
            if (projected.closedDanglingToolCalls > 0) {
              publicDanglingByTurn.set(t, projected.closedDanglingToolCalls);
            } else {
              publicDanglingByTurn.delete(t);
            }
            batchTruncatedDisplayItems += projected.truncatedDisplayItems;
            batchClosedDanglingToolCalls += projected.closedDanglingToolCalls;
            projectedTurns.push(projected.turn);
            projectedMessages.push(...projected.messages);
            Object.assign(projectedToolDetails, projected.toolDetails);
          };

          while (curTurn < turnEnd) {
            streamOptions?.signal?.throwIfAborted();
            const windowEntries = collectSubTurnWindow(
              activeEntries,
              turns,
              curTurn,
              curEntryOffset,
              turnEnd,
              false,
            );

            const loaded = await loadEntries(
              windowEntries,
              streamOptions?.signal,
            );
            let consumed = 0;
            while (curTurn < turnEnd) {
              if (!projector) {
                projector = new PublicTurnProjector({
                  turnIndex: curTurn,
                  turnId: deterministicTurnId(curTurn),
                  promptId: deterministicPromptId(
                    options.targetSessionId,
                    curTurn,
                  ),
                  turnStatus:
                    TURN_STATUS_TO_PUBLIC[turns.statusCodes[curTurn]!]!,
                  fallbackTimestampMs,
                  maxTurnDisplayBytes,
                });
              }
              const base = turns.entryStarts[curTurn]!;
              const count = turns.entryCounts[curTurn]!;
              while (
                curEntryOffset < count &&
                consumed < windowEntries.length
              ) {
                const entryIdx = base + curEntryOffset;
                const rec = loaded.get(entryIdx);
                if (rec) {
                  loaded.delete(entryIdx);
                  projector.push(rec);
                }
                curEntryOffset += 1;
                consumed += 1;
              }
              if (curEntryOffset < count) {
                break;
              }
              finalizeTurn(curTurn, projector);
              projector = undefined;
              curTurn += 1;
              curEntryOffset = 0;
              if (consumed >= windowEntries.length) {
                break;
              }
            }
          }

          yield {
            batchIndex,
            totalBatches: publicBatchCount,
            turns: projectedTurns,
            messages: projectedMessages,
            toolDetails: projectedToolDetails,
            truncatedDisplayItems: batchTruncatedDisplayItems,
            truncatedDisplayTurns: batchTruncatedDisplayTurns,
            closedDanglingToolCalls: batchClosedDanglingToolCalls,
          };
        }
      },

      async *streamHotJournalRecords(streamOptions) {
        const startRecordIndex = Math.max(
          0,
          streamOptions?.startRecordIndex ?? 0,
        );
        let emittedIndex = 0;
        let prevHotUuid: string | null = null;
        let lastTsMs = fallbackTimestampMs;

        const emit = (
          record: ChatRecord,
        ): ImportedHotJournalRecord | undefined => {
          const currentIndex = emittedIndex;
          emittedIndex += 1;
          prevHotUuid = record.uuid;
          const parsedTs = Date.parse(record.timestamp);
          if (Number.isFinite(parsedTs)) lastTsMs = parsedTs;
          if (currentIndex < startRecordIndex) return undefined;
          return { recordIndex: currentIndex, record };
        };

        // 1. Optional compaction anchor at the start of the hot journal.
        if (
          hotBoundaryKind === 'source_chat_compression' &&
          hotAnchorEntryIdx >= 0
        ) {
          streamOptions?.signal?.throwIfAborted();
          const loadedAnchor = await loadEntries(
            [hotAnchorEntryIdx],
            streamOptions?.signal,
          );
          const anchorRecord = loadedAnchor.get(hotAnchorEntryIdx);
          if (anchorRecord) {
            const normalized = normalizeSourceCompactionRecord({
              record: anchorRecord,
              targetSessionId: options.targetSessionId,
              parentUuid: prevHotUuid,
              cwd: options.cwd,
              version,
              fallbackTimestampMs: lastTsMs,
            });
            const item = emit(normalized);
            if (item) yield item;
          }
        } else if (hotBoundaryKind === 'bounded_tail_window' && coldTurns > 0) {
          let anchorTsMs = fallbackTimestampMs;
          if (
            hotStartTurnIndex < totalTurns &&
            turns.entryCounts[hotStartTurnIndex]! > 0
          ) {
            const firstHotEntryIdx = turns.entryStarts[hotStartTurnIndex]!;
            const firstHotLoaded = await loadEntries(
              [firstHotEntryIdx],
              streamOptions?.signal,
            );
            anchorTsMs = normalizeTimestamp(
              firstHotLoaded.get(firstHotEntryIdx)?.timestamp,
              fallbackTimestampMs,
            ).ms;
          }
          const synthetic = buildSyntheticBoundedCompactionRecord({
            targetSessionId: options.targetSessionId,
            coldTurns,
            totalTurns,
            cwd: options.cwd,
            version,
            timestampMs: anchorTsMs,
          });
          const item = emit(synthetic);
          if (item) yield item;
        }

        // 2. Stream hot turns in <= 2 MiB sub-windows and track open tool calls
        // incrementally so even a single oversized hot turn never buffers all
        // raw or normalized records in memory.
        let curTurn = hotStartTurnIndex;
        let curEntryOffset = curTurn < totalTurns ? firstHotTurnEntryOffset : 0;
        const openCalls = new HotOpenToolCallTracker();

        while (curTurn < totalTurns) {
          streamOptions?.signal?.throwIfAborted();
          const windowEntries = collectSubTurnWindow(
            activeEntries,
            turns,
            curTurn,
            curEntryOffset,
            totalTurns,
            true,
          );

          const loaded = await loadEntries(
            windowEntries,
            streamOptions?.signal,
          );
          let windowCursor = 0;
          while (curTurn < totalTurns) {
            const turnId = deterministicTurnId(curTurn);
            const promptId = deterministicPromptId(
              options.targetSessionId,
              curTurn,
            );
            const base = turns.entryStarts[curTurn]!;
            const count = turns.entryCounts[curTurn]!;
            while (
              curEntryOffset < count &&
              windowCursor < windowEntries.length
            ) {
              const entryIdx = base + curEntryOffset;
              const raw = loaded.get(entryIdx);
              if (raw) {
                loaded.delete(entryIdx);
                const normalized = normalizeHotMessageRecord({
                  record: raw,
                  targetSessionId: options.targetSessionId,
                  parentUuid: prevHotUuid,
                  promptId,
                  cwd: options.cwd,
                  version,
                  fallbackTimestampMs: lastTsMs,
                  maxHotToolResultBytes:
                    hotBoundaryKind === 'bounded_tail_window'
                      ? maxHotToolResultBytes
                      : Number.MAX_SAFE_INTEGER,
                });
                openCalls.track(normalized);
                const item = emit(normalized);
                if (item) yield item;
              }
              curEntryOffset += 1;
              windowCursor += 1;
            }
            if (curEntryOffset < count) {
              break;
            }

            const resIdx = turns.resultEntryIdxs[curTurn]!;
            let sourceResult: ChatRecord | undefined;
            if (resIdx >= 0) {
              sourceResult = loaded.get(resIdx);
              loaded.delete(resIdx);
              windowCursor += 1;
            }

            // Close tracked dangling functionCalls in this hot turn so LLM API
            // history invariants hold on subsequent turns while keeping closure
            // size bounded.
            if (openCalls.overflowCalls > 0) {
              hotOverflowDanglingByTurn.set(curTurn, openCalls.overflowCalls);
            } else {
              hotOverflowDanglingByTurn.delete(curTurn);
            }
            if (openCalls.size > 0) {
              const danglingCalls = openCalls.values();
              hotDanglingByTurn.set(curTurn, danglingCalls.length);
              const syntheticClose = buildSyntheticDanglingToolResultRecord({
                targetSessionId: options.targetSessionId,
                turnId,
                promptId,
                parentUuid: prevHotUuid,
                calls: danglingCalls,
                cwd: options.cwd,
                version,
                timestampMs: lastTsMs,
              });
              const item = emit(syntheticClose);
              if (item) yield item;
            } else {
              hotDanglingByTurn.delete(curTurn);
            }

            // Emit normalized `turn_result` (`turn.settled`) so Hosted Harness
            // `settledPrompts` admits every hot turn into model history.
            const normalizedResult = buildNormalizedTurnResultRecord({
              targetSessionId: options.targetSessionId,
              turnId,
              promptId,
              parentUuid: prevHotUuid,
              sourceRecord: sourceResult,
              state: TURN_STATUS_TO_RESULT[turns.statusCodes[curTurn]!]!,
              cwd: options.cwd,
              version,
              timestampMs: lastTsMs,
            });
            const settledItem = emit(normalizedResult);
            if (settledItem) yield settledItem;

            openCalls.reset();
            curTurn += 1;
            curEntryOffset = 0;
            if (windowCursor >= windowEntries.length) {
              break;
            }
          }
        }

        // 3. Emit latest session title into `session_metadata` if available.
        if (effectiveTitle && effectiveTitle.length > 0) {
          const titleRecord = buildNormalizedCustomTitleRecord({
            targetSessionId: options.targetSessionId,
            parentUuid: prevHotUuid,
            title: effectiveTitle,
            titleSource: effectiveTitleSource,
            cwd: options.cwd,
            version,
            timestampMs: lastTsMs,
          });
          const item = emit(titleRecord);
          if (item) yield item;
        }
      },

      buildReport(priorCounts?: SessionImportPriorCounts): SessionImportReport {
        let truncatedDisplayItems = Math.max(
          0,
          priorCounts?.truncatedDisplayItems ?? 0,
        );
        for (const count of truncatedByTurn.values()) {
          truncatedDisplayItems += count;
        }
        const closedDanglingToolCalls = mergeClosedDanglingToolCalls({
          publicDanglingByTurn,
          hotDanglingByTurn,
          firstStreamedPublicTurn,
          priorClosedDanglingToolCalls: priorCounts?.closedDanglingToolCalls,
          priorClosedDanglingByTurn: priorCounts?.closedDanglingToolCallsByTurn,
          hasPriorCounts: priorCounts !== undefined,
        });
        const reportDiagnostics = [...diagnostics.values()];
        const totalTurnDisplayTruncated =
          Math.max(0, priorCounts?.truncatedDisplayTurns ?? 0) +
          turnDisplayTruncatedTurns.size;
        if (totalTurnDisplayTruncated > 0) {
          reportDiagnostics.push({
            code: 'turn_display_truncated',
            count: totalTurnDisplayTruncated,
          });
        }
        let totalHotOverflowDangling = 0;
        for (const count of hotOverflowDanglingByTurn.values()) {
          totalHotOverflowDangling += count;
        }
        if (totalHotOverflowDangling > 0) {
          reportDiagnostics.push({
            code: 'hot_dangling_tool_calls_truncated',
            count: totalHotOverflowDangling,
          });
        }
        return {
          sourceSessionId,
          activeRecords: activeRecordCount,
          droppedBranchRecords,
          skippedMalformedLines,
          skippedOversizedLines,
          skippedUnsupportedRecords,
          hotTurns,
          coldTurns,
          hotBoundaryKind,
          truncatedDisplayItems,
          closedDanglingToolCalls,
          diagnostics: reportDiagnostics,
        };
      },

      async close(): Promise<void> {
        await pass1Store.close();
        activeEntries.fragLineOffsets = new Float64Array(0);
        activeEntries.fragLineLengths = new Uint32Array(0);
        activeEntries.fragIndices = new Uint32Array(0);
        activeEntries.entryFragStarts = new Uint32Array(0);
        activeEntries.entryFragCounts = new Uint32Array(0);
        turns.entryStarts = new Uint32Array(0);
        turns.entryCounts = new Uint32Array(0);
        turns.statusCodes = new Uint8Array(0);
        turns.resultEntryIdxs = new Int32Array(0);
        batchTurnStarts = new Uint32Array(0);
        truncatedByTurn.clear();
        turnDisplayTruncatedTurns.clear();
        publicDanglingByTurn.clear();
        hotDanglingByTurn.clear();
        hotOverflowDanglingByTurn.clear();
      },
    };
  } catch (error) {
    await pass1Store.close();
    throw error;
  }
}

function getEntryRawLineBytes(
  activeEntries: ActiveEntryStore,
  entryIdx: number,
): number {
  const fStart = activeEntries.entryFragStarts[entryIdx]!;
  const fCount = activeEntries.entryFragCounts[entryIdx]!;
  let bytes = 0;
  for (let f = 0; f < fCount; f += 1) {
    bytes += activeEntries.fragLineLengths[fStart + f]!;
  }
  return bytes;
}

function collectSubTurnWindow(
  activeEntries: ActiveEntryStore,
  turns: CompactTurnTable,
  startTurn: number,
  startOffset: number,
  endTurn: number,
  includeTurnResult: boolean,
): number[] {
  const windowEntries: number[] = [];
  let windowBytes = 0;
  let lastSingleLineOffset = -1;
  let scanTurn = startTurn;
  let scanOffset = startOffset;
  while (scanTurn < endTurn) {
    const base = turns.entryStarts[scanTurn]!;
    const count = turns.entryCounts[scanTurn]!;
    while (scanOffset < count) {
      const entryIdx = base + scanOffset;
      const fStart = activeEntries.entryFragStarts[entryIdx]!;
      const fCount = activeEntries.entryFragCounts[entryIdx]!;
      const isSameLine =
        fCount === 1 &&
        activeEntries.fragLineOffsets[fStart] === lastSingleLineOffset;
      const entryBytes = isSameLine
        ? 0
        : getEntryRawLineBytes(activeEntries, entryIdx);
      if (
        windowEntries.length > 0 &&
        !isSameLine &&
        windowBytes + entryBytes > MAX_SUBTURN_READ_WINDOW_BYTES
      ) {
        break;
      }
      windowEntries.push(entryIdx);
      windowBytes += entryBytes;
      lastSingleLineOffset =
        fCount === 1 ? activeEntries.fragLineOffsets[fStart]! : -1;
      scanOffset += 1;
    }
    if (scanOffset < count) {
      break;
    }
    if (includeTurnResult) {
      const resIdx = turns.resultEntryIdxs[scanTurn]!;
      if (resIdx >= 0) {
        windowEntries.push(resIdx);
        windowBytes += getEntryRawLineBytes(activeEntries, resIdx);
        lastSingleLineOffset = -1;
      }
    }
    scanTurn += 1;
    scanOffset = 0;
  }
  return windowEntries;
}

function selectBoundedTailStartTurn(
  turns: CompactTurnTable,
  maxBytes: number,
  maxTurns: number,
): number {
  let bytes = 0;
  let count = 0;
  let start = turns.count - 1;
  for (let i = turns.count - 1; i >= 0; i -= 1) {
    const turnBytes = turns.cappedHotBytes[i]!;
    if (count > 0 && (count >= maxTurns || bytes + turnBytes > maxBytes)) {
      break;
    }
    bytes += turnBytes;
    count += 1;
    start = i;
  }
  return start;
}

async function loadActiveEntries(
  source: JsonlByteSource,
  store: ActiveEntryStore,
  entryIndices: readonly number[],
  signal?: AbortSignal,
): Promise<Map<number, ChatRecord>> {
  const result = new Map<number, ChatRecord>();
  if (entryIndices.length === 0) return result;

  // Collect all unique physical lines needed for this batch.
  const uniqueLines = new Map<
    string,
    { readonly offset: number; readonly length: number }
  >();
  for (const entryIdx of entryIndices) {
    const fragStart = store.entryFragStarts[entryIdx]!;
    const fragCount = store.entryFragCounts[entryIdx]!;
    for (let f = 0; f < fragCount; f += 1) {
      const offset = store.fragLineOffsets[fragStart + f]!;
      const length = store.fragLineLengths[fragStart + f]!;
      const key = `${offset}:${length}`;
      if (!uniqueLines.has(key)) {
        uniqueLines.set(key, { offset, length });
      }
    }
  }

  const parsedLines = new Map<string, readonly unknown[]>();
  const lineSpans = [...uniqueLines.entries()].sort(
    (a, b) => a[1].offset - b[1].offset,
  );
  const minOffset = lineSpans[0]![1].offset;
  const lastSpan = lineSpans[lineSpans.length - 1]![1];
  const maxEnd = lastSpan.offset + lastSpan.length - 1;
  let totalSpanBytes = 0;
  for (const [, span] of lineSpans) {
    totalSpanBytes += span.length;
  }
  const useRandomReadRange =
    source.readRange !== undefined &&
    (lineSpans.length === 1 ||
      maxEnd - minOffset + 1 > totalSpanBytes * 2 + DEFAULT_STREAM_CHUNK_BYTES);

  if (useRandomReadRange && source.readRange) {
    for (const [key, span] of lineSpans) {
      signal?.throwIfAborted();
      const buf = await source.readRange(span.offset, span.length);
      parsedLines.set(
        key,
        parseLineTolerantWithIntegrity<unknown>(
          buf.toString('utf8'),
          'import.jsonl',
        ).records,
      );
    }
  } else {
    // Sequential single-pass stream slice over the requested byte range
    // (coalesces contiguous lines into one stream read and supports OSS sources
    // without random readRange).
    const stream = await source.openStream({ start: minOffset, end: maxEnd });
    let spanIdx = 0;
    let streamPos = minOffset;
    let accum: Buffer[] = [];
    let accumBytes = 0;

    for await (const rawChunk of stream) {
      signal?.throwIfAborted();
      if (spanIdx >= lineSpans.length) break;
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(
            rawChunk.buffer,
            rawChunk.byteOffset,
            rawChunk.byteLength,
          );
      const chunkStart = streamPos;
      const chunkEnd = streamPos + chunk.byteLength;

      while (spanIdx < lineSpans.length) {
        const [key, span] = lineSpans[spanIdx]!;
        const spanEnd = span.offset + span.length;
        if (chunkEnd <= span.offset) break;
        if (
          accumBytes === 0 &&
          chunkStart <= span.offset &&
          chunkEnd >= spanEnd
        ) {
          const lineBuf = chunk.subarray(
            span.offset - chunkStart,
            spanEnd - chunkStart,
          );
          parsedLines.set(
            key,
            parseLineTolerantWithIntegrity<unknown>(
              lineBuf.toString('utf8'),
              'import.jsonl',
            ).records,
          );
          spanIdx += 1;
          continue;
        }
        const copyStart = Math.max(chunkStart, span.offset + accumBytes);
        const copyEnd = Math.min(chunkEnd, spanEnd);
        if (copyEnd > copyStart) {
          accum.push(
            Buffer.from(
              chunk.subarray(copyStart - chunkStart, copyEnd - chunkStart),
            ),
          );
          accumBytes += copyEnd - copyStart;
        }
        if (accumBytes >= span.length) {
          const lineBuf =
            accum.length === 1 ? accum[0]! : Buffer.concat(accum, span.length);
          parsedLines.set(
            key,
            parseLineTolerantWithIntegrity<unknown>(
              lineBuf.toString('utf8'),
              'import.jsonl',
            ).records,
          );
          accum = [];
          accumBytes = 0;
          spanIdx += 1;
        } else {
          break;
        }
      }
      streamPos = chunkEnd;
    }
  }

  for (const entryIdx of entryIndices) {
    const fragStart = store.entryFragStarts[entryIdx]!;
    const fragCount = store.entryFragCounts[entryIdx]!;
    const validatedFragments: TranscriptRecordInput[] = [];
    for (let f = 0; f < fragCount; f += 1) {
      const offset = store.fragLineOffsets[fragStart + f]!;
      const length = store.fragLineLengths[fragStart + f]!;
      const fragIdx = store.fragIndices[fragStart + f]!;
      const key = `${offset}:${length}`;
      const raw = parsedLines.get(key)?.[fragIdx];
      if (raw === undefined) continue;
      const { record } = validateTranscriptRecord(raw);
      if (record) validatedFragments.push(record);
    }
    if (validatedFragments.length === 0) continue;
    const aggregated =
      validatedFragments.length === 1
        ? validatedFragments[0]!
        : aggregateTranscriptRecordFragments(validatedFragments);
    result.set(entryIdx, aggregated as ChatRecord);
  }
  parsedLines.clear();
  return result;
}
