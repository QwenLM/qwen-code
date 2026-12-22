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
  unpackFragmentIndex,
  unpackHasCompressedHistory,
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
  buildPublicTurnProjection,
  buildSyntheticBoundedCompactionRecord,
  buildSyntheticDanglingToolResultRecord,
  CARRIED_IMPORT_SYSTEM_SUBTYPES,
  collectOpenFunctionCalls,
  deterministicPromptId,
  deterministicTurnId,
  MAX_HOT_TOOL_RESULT_BYTES,
  normalizeHotMessageRecord,
  normalizeSourceCompactionRecord,
  normalizeTimestamp,
  type ImportedPublicMessage,
  type ImportedPublicTurn,
  type ImportedWebShellToolDetails,
} from './managed-session-jsonl-import-projection.js';

export {
  boundPreview,
  deterministicPromptId,
  deterministicTurnId,
  MAX_HOT_TOOL_RESULT_BYTES,
  MAX_IMPORTED_MESSAGE_BYTES,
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
  readonly closedDanglingToolCalls?: number;
}

export interface ImportedPublicBatch {
  readonly batchIndex: number;
  readonly totalBatches: number;
  readonly turns: readonly ImportedPublicTurn[];
  readonly messages: readonly ImportedPublicMessage[];
  readonly toolDetails: Readonly<Record<string, ImportedWebShellToolDetails>>;
  readonly truncatedDisplayItems: number;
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
  const fallbackTimestampMs = options.fallbackTimestampMs ?? Date.now();
  const version = options.version ?? 'imported';

  const pass1Store = new Pass1RecordStore(inMemoryIndexLimit);
  try {
    const hasher = createHash('sha256');
    const diagnostics = new Map<string, SessionImportDiagnostic>();
    const uuidTable = new UuidIndexTable();
    const unresolvedParents = new UnresolvedParentBuffer();
    const subtypeToCode = new Map<string, number>();
    const codeToSubtype: Array<string | undefined> = [undefined];
    const customTitlesByEntryIdx = new Map<
      number,
      {
        readonly customTitle: string;
        readonly titleSource: 'auto' | 'manual' | undefined;
      }
    >();

    const internSubtype = (subtype: string | undefined): number => {
      if (subtype === undefined) return 0;
      const existing = subtypeToCode.get(subtype);
      if (existing !== undefined) return existing;
      if (codeToSubtype.length >= 255) {
        return 255;
      }
      const next = codeToSubtype.length;
      subtypeToCode.set(subtype, next);
      codeToSubtype.push(subtype);
      return next;
    };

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
          addDiagnosticCount(
            diagnostics,
            'unsupported_subtype_skipped',
            1,
            rec.subtype ?? rec.type,
          );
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

        const { customTitle, titleSource } = extractCustomTitle(rec);
        if (customTitle !== undefined) {
          customTitlesByEntryIdx.set(entryIdx, { customTitle, titleSource });
        }

        const packedMeta = packRecordMeta(
          fragIdx,
          rec.type,
          internSubtype(rec.subtype),
          extractTurnResultStateCode(rec),
          hasValidCompressedHistory(rec),
        );
        await pass1Store.push(
          lineOffset,
          effectiveLen,
          approxPerFragment,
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
    let resolvedTitle: string | undefined;
    let resolvedTitleSource: 'auto' | 'manual' | undefined;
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
    }> => {
      const fragStart = activeEntries.fragCount;
      let fragCount = 0;
      let approxBytes = 0;
      let cur = firstIdx;
      while (cur >= 0) {
        await pass1Store.readInto(cur, recView);
        activeEntries.pushFragment(
          recView.lineOffset,
          recView.lineLength,
          unpackFragmentIndex(recView.packedMeta),
        );
        fragCount += 1;
        approxBytes += recView.approxBytes;
        cur = recView.nextFragIdx;
      }
      const activeEntryIdx = activeEntries.commitEntry(
        fragStart,
        fragCount,
        approxBytes,
      );
      return { activeEntryIdx, fragCount, approxBytes };
    };

    const countPass1EntryFragments = async (
      firstIdx: number,
    ): Promise<{
      readonly fragCount: number;
      readonly approxBytes: number;
    }> => {
      let fragCount = 0;
      let approxBytes = 0;
      let cur = firstIdx;
      while (cur >= 0) {
        await pass1Store.readInto(cur, recView);
        fragCount += 1;
        approxBytes += recView.approxBytes;
        cur = recView.nextFragIdx;
      }
      return { fragCount, approxBytes };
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
        addDiagnosticCount(
          diagnostics,
          'unsupported_subtype_skipped',
          1,
          subtype ?? type,
        );
        continue;
      }
      if (cls === 'custom_title') {
        const { fragCount } = await countPass1EntryFragments(firstIdx);
        activeFragmentCount += fragCount;
        const titleMeta = customTitlesByEntryIdx.get(firstIdx);
        if (titleMeta) {
          resolvedTitle = titleMeta.customTitle;
          resolvedTitleSource = titleMeta.titleSource;
        }
        continue;
      }
      if (cls === 'chat_compression') {
        const { fragCount, approxBytes } =
          await countPass1EntryFragments(firstIdx);
        activeFragmentCount += fragCount;
        if (hasCompressedHistory) {
          lastCompressionPass1Idx = firstIdx;
          lastCompressionTurnIdx = currentTurnIdx;
          lastCompressionEntryOffset =
            currentTurnIdx >= 0 ? turns.entryCounts[currentTurnIdx]! : 0;
          lastCompressionApproxBytes = approxBytes;
        } else {
          skippedUnsupportedRecords += 1;
          addDiagnosticCount(
            diagnostics,
            'unsupported_subtype_skipped',
            1,
            'chat_compression',
          );
        }
        continue;
      }

      if (type === 'user' && subtype === undefined) {
        const { activeEntryIdx, fragCount, approxBytes } =
          await appendPass1EntryToActiveStore(firstIdx);
        activeFragmentCount += fragCount;
        currentTurnIdx = turns.push(activeEntryIdx, approxBytes);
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
        const { fragCount } = await countPass1EntryFragments(firstIdx);
        activeFragmentCount += fragCount;
        turns.statusCodes[currentTurnIdx] =
          turnResultStateCode === 2 ? 1 : turnResultStateCode === 3 ? 2 : 0;
        turnLastResultPass1Idxs[currentTurnIdx] = firstIdx;
        continue;
      }

      const { fragCount, approxBytes } =
        await appendPass1EntryToActiveStore(firstIdx);
      activeFragmentCount += fragCount;
      turns.entryCounts[currentTurnIdx] =
        turns.entryCounts[currentTurnIdx]! + 1;
      turns.hotBytes[currentTurnIdx] =
        turns.hotBytes[currentTurnIdx]! + approxBytes;
      turns.cappedHotBytes[currentTurnIdx] =
        turns.cappedHotBytes[currentTurnIdx]! +
        (type === 'tool_result'
          ? Math.min(approxBytes, maxHotToolResultBytes)
          : approxBytes);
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

    // Decide cold/hot split (Cases 1, 2, 3 from design section 5.4).
    let totalHotBytes = 0;
    for (let t = 0; t < turns.count; t += 1) {
      totalHotBytes += turns.hotBytes[t]!;
    }
    let hotBoundaryKind: HotBoundaryKind;
    let hotStartTurnIndex: number;
    let hotAnchorEntryIdx = -1;
    let firstHotTurnEntryOffset = 0;

    if (
      lastCompressionPass1Idx < 0 &&
      totalHotBytes <= hotJournalMaxBytes &&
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
      let tailBytes = lastCompressionApproxBytes;
      for (let t = candidateStartTurn; t < turns.count; t += 1) {
        if (t === candidateStartTurn && candidateEntryOffset > 0) {
          const base = turns.entryStarts[t]!;
          const end = base + turns.entryCounts[t]!;
          for (let e = base + candidateEntryOffset; e < end; e += 1) {
            tailBytes += activeEntries.entryApproxBytes[e]!;
          }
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
          hotJournalMaxBytes,
          hotJournalMaxTurns,
        );
      }
    } else {
      hotBoundaryKind = 'bounded_tail_window';
      hotStartTurnIndex = selectBoundedTailStartTurn(
        turns,
        hotJournalMaxBytes,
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

    // Pass 1 is complete; release the temporary spill store, shrink typed arrays
    // to exact active size, and drop all Pass 1 auxiliary structures.
    const spilledIndexToDisk = pass1Store.isSpilled;
    await pass1Store.close();
    activeEntries.trimToFit();
    turns.trimForPass2();
    customTitlesByEntryIdx.clear();
    turnLastResultPass1Idxs.length = 0;
    chainFirstIdxs = new Int32Array(0);

    const trimmedOverrideTitle = options.overrideTitle?.trim();
    const effectiveTitle =
      trimmedOverrideTitle && trimmedOverrideTitle.length > 0
        ? trimmedOverrideTitle
        : resolvedTitle;
    const effectiveTitleSource =
      trimmedOverrideTitle && trimmedOverrideTitle.length > 0
        ? 'manual'
        : resolvedTitleSource;
    const totalTurns = turns.count;
    const publicBatchCount = Math.ceil(totalTurns / publicBatchTurns);

    // Track Pass 2 metrics per turnIndex so in-process retries do not double-count.
    const truncatedByTurn = new Map<number, number>();
    const publicDanglingByTurn = new Map<number, number>();
    const hotDanglingByTurn = new Map<number, number>();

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
          const turnStart = batchIndex * publicBatchTurns;
          const turnEnd = Math.min(totalTurns, turnStart + publicBatchTurns);
          const projectedTurns: ImportedPublicTurn[] = [];
          const projectedMessages: ImportedPublicMessage[] = [];
          const projectedToolDetails: Record<
            string,
            ImportedWebShellToolDetails
          > = {};
          let batchTruncatedDisplayItems = 0;
          let batchClosedDanglingToolCalls = 0;

          // Read and project turns in bounded raw-byte windows (<= 4 MiB) so a
          // single batch of multi-MB turns never buffers all raw ChatRecords at once.
          const MAX_READ_WINDOW_BYTES = 4 * 1024 * 1024;
          let windowStart = turnStart;
          while (windowStart < turnEnd) {
            let windowEnd = windowStart;
            let windowBytes = 0;
            const neededEntries: number[] = [];
            while (windowEnd < turnEnd) {
              const base = turns.entryStarts[windowEnd]!;
              const count = turns.entryCounts[windowEnd]!;
              let turnBytes = 0;
              for (let e = 0; e < count; e += 1) {
                const entryIdx = base + e;
                const fStart = activeEntries.entryFragStarts[entryIdx]!;
                const fCount = activeEntries.entryFragCounts[entryIdx]!;
                for (let f = 0; f < fCount; f += 1) {
                  turnBytes += activeEntries.fragLineLengths[fStart + f]!;
                }
              }
              if (
                windowEnd > windowStart &&
                windowBytes + turnBytes > MAX_READ_WINDOW_BYTES
              ) {
                break;
              }
              for (let e = 0; e < count; e += 1) {
                neededEntries.push(base + e);
              }
              windowBytes += turnBytes;
              windowEnd += 1;
            }

            const loaded = await loadEntries(
              neededEntries,
              streamOptions?.signal,
            );
            for (let t = windowStart; t < windowEnd; t += 1) {
              const base = turns.entryStarts[t]!;
              const count = turns.entryCounts[t]!;
              const records: ChatRecord[] = [];
              for (let e = 0; e < count; e += 1) {
                const rec = loaded.get(base + e);
                if (rec) {
                  records.push(rec);
                  loaded.delete(base + e);
                }
              }
              const projected = buildPublicTurnProjection({
                turnIndex: t,
                turnId: deterministicTurnId(t),
                promptId: deterministicPromptId(options.targetSessionId, t),
                records,
                turnStatus: TURN_STATUS_TO_PUBLIC[turns.statusCodes[t]!]!,
                fallbackTimestampMs,
              });
              if (projected.truncatedDisplayItems > 0) {
                truncatedByTurn.set(t, projected.truncatedDisplayItems);
              } else {
                truncatedByTurn.delete(t);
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
            }
            windowStart = windowEnd;
          }

          yield {
            batchIndex,
            totalBatches: publicBatchCount,
            turns: projectedTurns,
            messages: projectedMessages,
            toolDetails: projectedToolDetails,
            truncatedDisplayItems: batchTruncatedDisplayItems,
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

        // 2. Stream hot turns in bounded batches so Pass 2 never buffers all hot turns at once.
        for (
          let turnStart = hotStartTurnIndex;
          turnStart < totalTurns;
          turnStart += publicBatchTurns
        ) {
          streamOptions?.signal?.throwIfAborted();
          const turnEnd = Math.min(totalTurns, turnStart + publicBatchTurns);
          const needed: number[] = [];
          for (let t = turnStart; t < turnEnd; t += 1) {
            const base = turns.entryStarts[t]!;
            const count = turns.entryCounts[t]!;
            const offset =
              t === hotStartTurnIndex ? firstHotTurnEntryOffset : 0;
            for (let e = offset; e < count; e += 1) {
              needed.push(base + e);
            }
            const resIdx = turns.resultEntryIdxs[t]!;
            if (resIdx >= 0) {
              needed.push(resIdx);
            }
          }
          const loaded = await loadEntries(needed, streamOptions?.signal);

          for (let t = turnStart; t < turnEnd; t += 1) {
            const turnId = deterministicTurnId(t);
            const promptId = deterministicPromptId(options.targetSessionId, t);
            const base = turns.entryStarts[t]!;
            const count = turns.entryCounts[t]!;
            const offset =
              t === hotStartTurnIndex ? firstHotTurnEntryOffset : 0;
            const turnRecords: ChatRecord[] = [];
            for (let e = offset; e < count; e += 1) {
              const raw = loaded.get(base + e);
              if (!raw) continue;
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
              turnRecords.push(normalized);
              const item = emit(normalized);
              if (item) yield item;
            }

            // Close any dangling functionCall in this hot turn so LLM API
            // history invariants hold on subsequent turns.
            const danglingCalls = collectOpenFunctionCalls(turnRecords);
            if (danglingCalls.length > 0) {
              hotDanglingByTurn.set(t, danglingCalls.length);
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
            }

            // Emit normalized `turn_result` (`turn.settled`) so Hosted Harness
            // `settledPrompts` admits every hot turn into model history.
            const resIdx = turns.resultEntryIdxs[t]!;
            const sourceResult = resIdx >= 0 ? loaded.get(resIdx) : undefined;
            const normalizedResult = buildNormalizedTurnResultRecord({
              targetSessionId: options.targetSessionId,
              turnId,
              promptId,
              parentUuid: prevHotUuid,
              sourceRecord: sourceResult,
              state: TURN_STATUS_TO_RESULT[turns.statusCodes[t]!]!,
              cwd: options.cwd,
              version,
              timestampMs: lastTsMs,
            });
            const settledItem = emit(normalizedResult);
            if (settledItem) yield settledItem;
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
        let closedDanglingToolCalls = Math.max(
          0,
          priorCounts?.closedDanglingToolCalls ?? 0,
        );
        if (priorCounts !== undefined) {
          for (const count of publicDanglingByTurn.values()) {
            closedDanglingToolCalls += count;
          }
        } else {
          const allTurnKeys = new Set<number>([
            ...publicDanglingByTurn.keys(),
            ...hotDanglingByTurn.keys(),
          ]);
          for (const turnIdx of allTurnKeys) {
            closedDanglingToolCalls += Math.max(
              publicDanglingByTurn.get(turnIdx) ?? 0,
              hotDanglingByTurn.get(turnIdx) ?? 0,
            );
          }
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
          diagnostics: [...diagnostics.values()],
        };
      },

      async close(): Promise<void> {
        await pass1Store.close();
        activeEntries.fragLineOffsets = new Float64Array(0);
        activeEntries.fragLineLengths = new Uint32Array(0);
        activeEntries.fragIndices = new Uint16Array(0);
        activeEntries.entryFragStarts = new Uint32Array(0);
        activeEntries.entryFragCounts = new Uint16Array(0);
        turns.entryStarts = new Uint32Array(0);
        turns.entryCounts = new Uint32Array(0);
        turns.statusCodes = new Uint8Array(0);
        turns.resultEntryIdxs = new Int32Array(0);
        truncatedByTurn.clear();
        publicDanglingByTurn.clear();
        hotDanglingByTurn.clear();
      },
    };
  } catch (error) {
    await pass1Store.close();
    throw error;
  }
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
  return result;
}
