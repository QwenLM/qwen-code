/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { open, type FileHandle } from 'node:fs/promises';
import { MANAGED_SESSION_HEADER_SUBTYPE } from '../managed-runtime/managed-session-records.js';
import {
  mergeHookExecution,
  parseHookLifecycle,
  summarizeHookExecutions,
  type HookExecutionEntry,
  type HookTurnPage,
} from '../telemetry/hook-lifecycle-contract.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { parseLineTolerantWithIntegrity } from '../utils/jsonl-utils.js';
import {
  TELEMETRY_DELETION_FIELDS,
  readDeletedTelemetryIds,
} from '../utils/message-group-deletion.js';
import {
  isTranscriptConversationRecord,
  isUserPromptSubmitContextPartText,
  projectUserTranscriptForDisplay,
  stripGeneratedAttachmentTokens,
  validateTranscriptRecord,
} from '../utils/transcript-records.js';
import {
  isTurnResultRecordPayload,
  type ChatRecord,
  type UiTelemetryRecordPayload,
} from './chatRecordingService.js';
import {
  getRustTranscriptIndexMinBytes,
  hasPruneTranscriptHelper,
  isRustTranscriptIndexDisabled,
  RustTranscriptLineTooLargeError,
} from './session-scanner.js';
import {
  addPromptUuidToBloom,
  isMetadataReanchorRecord,
  promptUuidBloomMayContain,
  type PromptUuidBloomState,
  type SessionPromptTimeUuidBloom,
} from './session-prompt-time-sidecar.js';
import {
  NAV_KINDS,
  PERSISTED_INDEX_CACHE_VERSION,
  SHA256_HEX_RE,
  computeEnvelopeIntegritySha256,
  decodeChunkDigestFields,
  encodeChunkDigestFields,
  encodeNavKindCode,
  getPersistedTranscriptIndexCacheMinBytes,
  isIsoTimestamp,
  isNonEmptyString,
  isNonNegativeInt,
  isPersistedTranscriptIndexCacheDisabled,
  makeTranscriptSnapshotCacheKey as makeProjectionCacheKey,
  parseHeaderLine,
  persistedTranscriptTurnProjectionCachePath,
  publishPersistedCacheFile,
  readAuthenticatedPersistedCacheBody,
  waitForTurnProjectionWarm,
  type PersistedIncrementalIndexState,
  type PersistedIndexHeaderV2,
  type PersistedIndexHeapBudget,
  type PersistedRecordSegment,
  type PersistedTranscriptFileIdentity,
  type PersistedTranscriptIndex,
  type PersistedTranscriptNavigationTurnHint,
  type PersistedTranscriptNavigationTurnKind,
} from './session-transcript-index-cache.js';
import {
  TranscriptDeltaHasher,
  estimatePrefixHashMetadataBytes,
  isValidPrefixChunkDigest,
  toPrefixChunkDigest,
  tryRunRustTranscriptIndexPass,
  verifyIncrementalBasePrefix,
  type FinalizedPrefixHashState,
  type PrefixChunkDigest,
  type PrefixChunkState,
  type Sha256Midstate,
  type VerifiedIncrementalPrefix,
} from './session-transcript-prefix-hash.js';
import {
  getSessionTurnRecordHint,
  type SessionTurnRecordHint,
} from './session-turn-state.js';
import { runOrSchedulePersistedTranscriptWrite } from './session-transcript-persist-scheduler.js';
import {
  buildCompactTelemetryFilterFromIndex,
  createDeltaTelemetryFilterTracker,
  estimateCompactTelemetryFilterBytes,
  parseCompactTelemetryFilter,
  serializeCompactTelemetryFilter,
  type CompactProjectionTelemetryFilter,
} from './session-transcript-projection-telemetry-filter.js';
import { buildTurnChapters } from './session-turn-chapters.js';
import type { PersistedSessionBookmark } from './session-bookmarks-sidecar.js';
import {
  clearTurnProjectionFlightState,
  createSharedAbortableTask,
  deleteInFlightTurnProjectionIfOwned,
  getInFlightTurnProjection,
  hasTurnProjectionFallbackMemo,
  invalidateTurnProjectionFallbackForSnapshot,
  recordTurnProjectionFallbackMemo,
  setInFlightTurnProjection,
  type TurnProjectionFlightTask,
} from './session-transcript-turn-projection-flight.js';

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

const TURN_PROJECTION_CACHE_MAX_ENTRIES = 64;
const TURN_PROJECTION_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const TURN_PROJECTION_CACHE_TTL_MS = 5 * 60 * 1000;
const TURN_PROJECTION_MAX_HOOK_CACHE_BYTES = 2 * 1024 * 1024;
const TURN_PROJECTION_STRING_BYTES = 2;

const PROJECTION_UUID_BLOOM_MIN_BYTES = 1024;
const PROJECTION_UUID_BLOOM_MAX_BYTES = 2 * 1024 * 1024;
export const PROJECTION_UUID_BLOOM_MAX_ITEMS = 1_000_000;
const PROJECTION_UUID_BLOOM_HASHES = 14;

function isValidProjectionBloomByteLength(length: number): boolean {
  return (
    length >= PROJECTION_UUID_BLOOM_MIN_BYTES &&
    length <= PROJECTION_UUID_BLOOM_MAX_BYTES &&
    (length & (length - 1)) === 0
  );
}

function selectProjectionBloomByteLength(
  expectedItems: number,
): number | undefined {
  if (
    !Number.isSafeInteger(expectedItems) ||
    expectedItems < 0 ||
    expectedItems > PROJECTION_UUID_BLOOM_MAX_ITEMS
  ) {
    return undefined;
  }
  // Size at ~20 bits/item (2.5 bytes/item) with headroom for growth
  // (`max(2x, +4096)`), capped at 2 MiB (16.78M bits). With k=14, per-record
  // FP stays <0.01% while >=20 bits/item (up to ~600k–870k distinct UUIDs) and
  // ~0.035% worst-case at the 1,000,000-UUID ceiling (16.78 bits/item; any FP
  // safely fails closed to a full rebuild).
  const targetItems = Math.min(
    PROJECTION_UUID_BLOOM_MAX_ITEMS,
    Math.max(expectedItems * 2, expectedItems + 4096),
  );
  const targetBytes = Math.ceil(targetItems * 2.5);
  let bytes = PROJECTION_UUID_BLOOM_MIN_BYTES;
  while (bytes < targetBytes && bytes < PROJECTION_UUID_BLOOM_MAX_BYTES) {
    bytes <<= 1;
  }
  return bytes;
}

export function buildProjectionUuidBloom(
  uuids: Iterable<string>,
  expectedItems: number,
): PromptUuidBloomState | undefined {
  const byteLength = selectProjectionBloomByteLength(expectedItems);
  if (byteLength === undefined) return undefined;
  const state: PromptUuidBloomState = {
    buffer: Buffer.alloc(byteLength),
    hashes: PROJECTION_UUID_BLOOM_HASHES,
    count: 0,
  };
  for (const uuid of uuids) {
    addPromptUuidToBloom(state, uuid);
  }
  if (
    state.count > PROJECTION_UUID_BLOOM_MAX_ITEMS ||
    state.count * 12 > state.buffer.length * 8
  ) {
    return undefined;
  }
  return state;
}

export function encodeProjectionUuidBloom(
  state: PromptUuidBloomState,
): SessionPromptTimeUuidBloom | undefined {
  if (
    !isValidProjectionBloomByteLength(state.buffer.length) ||
    state.count > PROJECTION_UUID_BLOOM_MAX_ITEMS ||
    state.count * 12 > state.buffer.length * 8
  ) {
    return undefined;
  }
  return {
    bits: state.buffer.toString('base64'),
    hashes: state.hashes,
    count: state.count,
  };
}

export function decodeProjectionUuidBloom(
  raw: unknown,
): PromptUuidBloomState | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const bits = obj['bits'];
  const hashes = obj['hashes'];
  const count = obj['count'];
  if (
    typeof bits !== 'string' ||
    bits.length === 0 ||
    hashes !== PROJECTION_UUID_BLOOM_HASHES ||
    !isNonNegativeInt(count) ||
    count > PROJECTION_UUID_BLOOM_MAX_ITEMS
  ) {
    return undefined;
  }
  const buffer = Buffer.from(bits, 'base64');
  if (!isValidProjectionBloomByteLength(buffer.length)) return undefined;
  if (buffer.toString('base64') !== bits) return undefined;
  if (count * 12 > buffer.length * 8) return undefined;
  return { buffer, hashes, count };
}

const HEX_BYTE_STRINGS: readonly string[] = Array.from(
  { length: 256 },
  (_, i) => i.toString(16).padStart(2, '0'),
);

function readVarintSafeInt(
  buf: Buffer,
  cursor: { pos: number },
): number | undefined {
  let value = 0;
  let multiplier = 1;
  for (let i = 0; i < 8; i += 1) {
    if (cursor.pos >= buf.length) return undefined;
    const byte = buf[cursor.pos++]!;
    value += (byte & 0x7f) * multiplier;
    if (!Number.isSafeInteger(value)) return undefined;
    if ((byte & 0x80) === 0) return value;
    multiplier *= 128;
  }
  return undefined;
}

function decodeCanonicalBase64(b64: string): Buffer | undefined {
  if (b64.length === 0) return Buffer.alloc(0);
  if (b64.length % 4 !== 0) return undefined;
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('base64') !== b64) return undefined;
  return buf;
}

function formatUuid16(buf: Buffer, o: number): string {
  return (
    HEX_BYTE_STRINGS[buf[o]!]! +
    HEX_BYTE_STRINGS[buf[o + 1]!]! +
    HEX_BYTE_STRINGS[buf[o + 2]!]! +
    HEX_BYTE_STRINGS[buf[o + 3]!]! +
    '-' +
    HEX_BYTE_STRINGS[buf[o + 4]!]! +
    HEX_BYTE_STRINGS[buf[o + 5]!]! +
    '-' +
    HEX_BYTE_STRINGS[buf[o + 6]!]! +
    HEX_BYTE_STRINGS[buf[o + 7]!]! +
    '-' +
    HEX_BYTE_STRINGS[buf[o + 8]!]! +
    HEX_BYTE_STRINGS[buf[o + 9]!]! +
    '-' +
    HEX_BYTE_STRINGS[buf[o + 10]!]! +
    HEX_BYTE_STRINGS[buf[o + 11]!]! +
    HEX_BYTE_STRINGS[buf[o + 12]!]! +
    HEX_BYTE_STRINGS[buf[o + 13]!]! +
    HEX_BYTE_STRINGS[buf[o + 14]!]! +
    HEX_BYTE_STRINGS[buf[o + 15]!]!
  );
}

function decodePackedHookGroup(
  packedB64: string,
  minOffset: number,
  snapshotSize: number,
  minSeq: number,
  maxSeq: number,
): CompactProjectionHookRecord[] | undefined {
  const buf = decodeCanonicalBase64(packedB64);
  if (!buf || buf.length === 0) return undefined;
  const cursor = { pos: 0 };
  const out: CompactProjectionHookRecord[] = [];
  let prevOffset = 0;
  let prevSeq = 0;
  let first = true;
  while (cursor.pos < buf.length) {
    const tag = buf[cursor.pos++]!;
    let uuid: string;
    if (tag === 0) {
      if (cursor.pos + 16 > buf.length) return undefined;
      uuid = formatUuid16(buf, cursor.pos);
      cursor.pos += 16;
    } else if (tag === 1) {
      const byteLen = readVarintSafeInt(buf, cursor);
      if (
        byteLen === undefined ||
        byteLen === 0 ||
        cursor.pos + byteLen > buf.length
      ) {
        return undefined;
      }
      uuid = buf.subarray(cursor.pos, cursor.pos + byteLen).toString('utf8');
      cursor.pos += byteLen;
    } else {
      return undefined;
    }
    const deltaOff = readVarintSafeInt(buf, cursor);
    const length = readVarintSafeInt(buf, cursor);
    const deltaSeq = readVarintSafeInt(buf, cursor);
    if (
      deltaOff === undefined ||
      length === undefined ||
      length === 0 ||
      deltaSeq === undefined
    ) {
      return undefined;
    }
    const offset = first ? deltaOff : prevOffset + deltaOff;
    const sequence = first ? deltaSeq : prevSeq + deltaSeq;
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(sequence) ||
      offset < minOffset ||
      offset + length > snapshotSize ||
      sequence < minSeq ||
      sequence >= maxSeq ||
      (!first && sequence <= prevSeq)
    ) {
      return undefined;
    }
    out.push({
      uuid,
      segments: [{ offset, length, sequence, fragmentIndex: 0 }],
    });
    prevOffset = offset;
    prevSeq = sequence;
    first = false;
  }
  return out;
}

function applyBloomDeltaBits(
  baseBloom: PromptUuidBloomState,
  deltaBitsB64: string,
  hashes: number,
  expectedCount: number,
): PromptUuidBloomState | undefined {
  if (
    hashes !== baseBloom.hashes ||
    !isNonNegativeInt(expectedCount) ||
    expectedCount > PROJECTION_UUID_BLOOM_MAX_ITEMS ||
    expectedCount * 12 > baseBloom.buffer.length * 8
  ) {
    return undefined;
  }
  const buf = decodeCanonicalBase64(deltaBitsB64);
  if (!buf) return undefined;
  const nextBuffer = Buffer.from(baseBloom.buffer);
  const totalBits = nextBuffer.length << 3;
  const cursor = { pos: 0 };
  let prevBit = 0;
  let first = true;
  while (cursor.pos < buf.length) {
    const delta = readVarintSafeInt(buf, cursor);
    if (delta === undefined || (!first && delta === 0)) return undefined;
    const bit = first ? delta : prevBit + delta;
    if (!Number.isSafeInteger(bit) || bit >= totalBits) return undefined;
    nextBuffer[bit >>> 3]! |= 1 << (bit & 7);
    prevBit = bit;
    first = false;
  }
  return { buffer: nextBuffer, hashes, count: expectedCount };
}

interface CompactProjectionHookRecord {
  readonly uuid: string;
  readonly segments: readonly PersistedRecordSegment[];
}

interface CompactProjectionTurn extends PersistedTranscriptNavigationTurnHint {
  readonly historyPromptId?: string;
  readonly turnSegments: readonly PersistedRecordSegment[];
  readonly finalAssistantSegments?: readonly PersistedRecordSegment[];
}

interface CompactProjectionAppendState {
  readonly endsWithNewline: boolean;
  readonly prefixSha256: string;
  readonly linearMidstate?: Sha256Midstate;
  readonly chunkState?: PrefixChunkState;
  readonly chunkDigest?: PrefixChunkDigest;
  readonly uuidBloom?: PromptUuidBloomState;
}

export interface CompactTurnHookProjection {
  readonly filePath: string;
  readonly fileIdentity: PersistedTranscriptFileIdentity;
  readonly snapshotSize: number;
  readonly lastUpdated: string;
  readonly startTime: string;
  readonly rawStartTime?: string;
  readonly leafUuid: string;
  readonly anchorBaseLeafUuid?: string;
  readonly anchorDepth?: number;
  readonly sourceReadComplete: boolean;
  readonly hasGaps: boolean;
  readonly hasManagedHeader: boolean;
  readonly replayLength: number;
  readonly physicalRecordCount: number;
  readonly navigationTurns: readonly CompactProjectionTurn[];
  readonly currentPromptTurnIndex?: number;
  readonly currentRealtimeTurnIndex?: number;
  readonly turnPromptIds: ReadonlySet<string>;
  readonly hookRecordsByPromptId: ReadonlyMap<
    string,
    readonly CompactProjectionHookRecord[]
  >;
  readonly appendState?: CompactProjectionAppendState;
  readonly telemetryFilter?: CompactProjectionTelemetryFilter;
}

/**
 * Single source of truth for "this cached snapshot can serve as an append base".
 * The retention sweep and findExtendableTurnProjectionBase must agree, so
 * tightening the requirements here moves both together instead of silently
 * desyncing retention from what the finder will actually accept.
 */
function isExtendableAppendBase(candidate: CompactTurnHookProjection): boolean {
  const st = candidate.appendState;
  return (
    !candidate.hasManagedHeader &&
    !!st &&
    st.endsWithNewline &&
    !!st.uuidBloom &&
    (st.prefixSha256.length > 0 ||
      st.chunkState !== undefined ||
      st.chunkDigest !== undefined)
  );
}

export type TurnProjectionModeEvent = {
  filePath: string;
  mode: 'memory_hit' | 'disk_hit' | 'incremental' | 'compact_cold' | 'fallback';
  startOffset?: number;
  snapshotSize: number;
};

let turnProjectionModeHookForTest:
  | ((event: TurnProjectionModeEvent) => void)
  | undefined;

export function setTurnProjectionModeHookForTest(
  hook: ((event: TurnProjectionModeEvent) => void) | undefined,
): void {
  turnProjectionModeHookForTest = hook;
}

function emitTurnProjectionModeForTest(event: TurnProjectionModeEvent): void {
  turnProjectionModeHookForTest?.(event);
}

interface CachedProjectionHookTurnEntry {
  signature: string;
  value: unknown;
  byteSize: number;
}

interface TurnProjectionCacheEntry {
  projection: CompactTurnHookProjection;
  expiresAt: number;
  byteSize: number;
  hookTurns?: Map<string, CachedProjectionHookTurnEntry>;
  hookTurnsBytes: number;
}

const turnProjectionCache = new Map<string, TurnProjectionCacheEntry>();
let turnProjectionCacheTotalBytes = 0;

function estimateStringBytes(value: string | undefined): number {
  return value ? value.length * TURN_PROJECTION_STRING_BYTES : 0;
}

function estimateCompactProjectionBytes(
  projection: CompactTurnHookProjection,
): number {
  let bytes =
    512 +
    estimateStringBytes(projection.filePath) +
    estimateStringBytes(projection.lastUpdated) +
    estimateStringBytes(projection.startTime) +
    estimateStringBytes(projection.rawStartTime) +
    estimateStringBytes(projection.leafUuid) +
    estimateStringBytes(projection.anchorBaseLeafUuid);

  for (const turn of projection.navigationTurns) {
    bytes +=
      256 +
      estimateStringBytes(turn.turnId) +
      estimateStringBytes(turn.timestamp) +
      estimateStringBytes(turn.promptId) +
      estimateStringBytes(turn.historyPromptId) +
      estimateStringBytes(turn.finalAssistantRecordId) +
      (turn.turnSegments.length + (turn.finalAssistantSegments?.length ?? 0)) *
        96;
  }

  for (const promptId of projection.turnPromptIds) {
    bytes += 64 + estimateStringBytes(promptId);
  }

  for (const [promptId, records] of projection.hookRecordsByPromptId) {
    bytes += 128 + estimateStringBytes(promptId);
    for (const rec of records) {
      bytes += 96 + estimateStringBytes(rec.uuid) + rec.segments.length * 96;
    }
  }

  if (projection.appendState) {
    bytes +=
      256 +
      estimateStringBytes(projection.appendState.prefixSha256) +
      estimatePrefixHashMetadataBytes(projection.appendState) +
      (projection.appendState.uuidBloom
        ? 128 + projection.appendState.uuidBloom.buffer.byteLength
        : 0);
  }

  bytes += estimateCompactTelemetryFilterBytes(projection.telemetryFilter);

  return bytes;
}

function deleteTurnProjectionCacheEntry(key: string): void {
  const existing = turnProjectionCache.get(key);
  if (!existing) return;
  turnProjectionCache.delete(key);
  turnProjectionCacheTotalBytes = Math.max(
    0,
    turnProjectionCacheTotalBytes - existing.byteSize - existing.hookTurnsBytes,
  );
}

function evictTurnProjectionCache(now: number): void {
  for (const [key, entry] of turnProjectionCache) {
    if (entry.expiresAt <= now) {
      deleteTurnProjectionCacheEntry(key);
    }
  }
  while (
    turnProjectionCache.size > TURN_PROJECTION_CACHE_MAX_ENTRIES ||
    turnProjectionCacheTotalBytes > TURN_PROJECTION_CACHE_MAX_BYTES
  ) {
    const oldest = turnProjectionCache.keys().next().value;
    if (oldest === undefined) break;
    deleteTurnProjectionCacheEntry(oldest);
  }
}

export function clearTurnProjectionCache(): void {
  turnProjectionCache.clear();
  turnProjectionCacheTotalBytes = 0;
  clearTurnProjectionFlightState();
}

export function getTurnProjectionCacheStatsForTest(): {
  entries: number;
  byteSize: number;
} {
  return {
    entries: turnProjectionCache.size,
    byteSize: turnProjectionCacheTotalBytes,
  };
}

export function getCachedTurnProjection(params: {
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
}): CompactTurnHookProjection | undefined {
  const key = makeProjectionCacheKey(
    params.filePath,
    params.fileIdentity,
    params.snapshotSize,
    params.lastUpdated,
  );
  const entry = turnProjectionCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    deleteTurnProjectionCacheEntry(key);
    return undefined;
  }
  // Refresh LRU recency.
  turnProjectionCache.delete(key);
  turnProjectionCache.set(key, entry);
  return entry.projection;
}

export function putCachedTurnProjection(
  projection: CompactTurnHookProjection,
): void {
  if (projection.hasManagedHeader) return;
  const byteSize = estimateCompactProjectionBytes(projection);
  if (byteSize > TURN_PROJECTION_CACHE_MAX_BYTES) return;
  const now = Date.now();
  const key = makeProjectionCacheKey(
    projection.filePath,
    projection.fileIdentity,
    projection.snapshotSize,
    projection.lastUpdated,
  );
  deleteTurnProjectionCacheEntry(key);
  // Bound retention per live file identity instead of clearing it. The sweep
  // runs for every admission — including mid-write snapshots with no
  // appendState, which otherwise accumulate one entry per polled size until the
  // global LRU evicts other sessions. Retention is chosen by capability, not
  // size alone: keep the newest shorter snapshot (a backward frozen cursor) and
  // the newest shorter snapshot findExtendableTurnProjectionBase would accept.
  if (projection.fileIdentity.ino !== 0) {
    const sameIdentity = (candidate: CompactTurnHookProjection): boolean =>
      candidate.filePath === projection.filePath &&
      candidate.fileIdentity.dev === projection.fileIdentity.dev &&
      candidate.fileIdentity.ino === projection.fileIdentity.ino &&
      candidate.snapshotSize < projection.snapshotSize;
    let newestKey: string | undefined;
    let newestSize = -1;
    let extendableKey: string | undefined;
    let extendableSize = -1;
    for (const [existingKey, existing] of turnProjectionCache) {
      const candidate = existing.projection;
      if (!sameIdentity(candidate)) continue;
      if (candidate.snapshotSize > newestSize) {
        newestSize = candidate.snapshotSize;
        newestKey = existingKey;
      }
      if (
        isExtendableAppendBase(candidate) &&
        candidate.snapshotSize > extendableSize
      ) {
        extendableSize = candidate.snapshotSize;
        extendableKey = existingKey;
      }
    }
    for (const [existingKey, existing] of turnProjectionCache) {
      if (existingKey === newestKey || existingKey === extendableKey) continue;
      if (sameIdentity(existing.projection)) {
        deleteTurnProjectionCacheEntry(existingKey);
      }
    }
  }
  const entry: TurnProjectionCacheEntry = {
    projection,
    expiresAt: now + TURN_PROJECTION_CACHE_TTL_MS,
    byteSize,
    hookTurnsBytes: 0,
  };
  turnProjectionCache.set(key, entry);
  turnProjectionCacheTotalBytes += byteSize;
  invalidateTurnProjectionFallbackForSnapshot(key);
  evictTurnProjectionCache(now);
}

export function getCachedProjectionHookTurn<T>(
  projection: CompactTurnHookProjection,
  promptId: string,
  signature = 'none',
): T | undefined {
  const key = makeProjectionCacheKey(
    projection.filePath,
    projection.fileIdentity,
    projection.snapshotSize,
    projection.lastUpdated,
  );
  const entry = turnProjectionCache.get(key);
  if (!entry || entry.projection !== projection) return undefined;
  const cached = entry.hookTurns?.get(promptId);
  if (!cached || cached.signature !== signature) return undefined;
  return cached.value as T;
}

export function setCachedProjectionHookTurn(
  projection: CompactTurnHookProjection,
  promptId: string,
  value: unknown,
  byteSize: number,
  signature = 'none',
): void {
  if (byteSize <= 0 || byteSize > TURN_PROJECTION_MAX_HOOK_CACHE_BYTES) return;
  const key = makeProjectionCacheKey(
    projection.filePath,
    projection.fileIdentity,
    projection.snapshotSize,
    projection.lastUpdated,
  );
  const entry = turnProjectionCache.get(key);
  if (!entry || entry.projection !== projection) return;
  const existing = entry.hookTurns?.get(promptId);
  if (existing && existing.signature === signature) return;
  const prevBytes = existing?.byteSize ?? 0;
  const deltaBytes = byteSize - prevBytes;
  if (
    entry.hookTurnsBytes + deltaBytes > TURN_PROJECTION_MAX_HOOK_CACHE_BYTES ||
    turnProjectionCacheTotalBytes + deltaBytes > TURN_PROJECTION_CACHE_MAX_BYTES
  ) {
    if (existing) {
      entry.hookTurns?.delete(promptId);
      entry.hookTurnsBytes = Math.max(0, entry.hookTurnsBytes - prevBytes);
      turnProjectionCacheTotalBytes = Math.max(
        0,
        turnProjectionCacheTotalBytes - prevBytes,
      );
    }
    return;
  }
  entry.hookTurns ??= new Map();
  entry.hookTurns.set(promptId, { signature, value, byteSize });
  entry.hookTurnsBytes = Math.max(0, entry.hookTurnsBytes + deltaBytes);
  turnProjectionCacheTotalBytes = Math.max(
    0,
    turnProjectionCacheTotalBytes + deltaBytes,
  );
}

function findExtendableTurnProjectionBase(params: {
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
}): CompactTurnHookProjection | undefined {
  if (params.fileIdentity.ino === 0) return undefined;
  const now = Date.now();
  let best: CompactTurnHookProjection | undefined;
  for (const [key, entry] of turnProjectionCache) {
    if (entry.expiresAt <= now) {
      deleteTurnProjectionCacheEntry(key);
      continue;
    }
    const candidate = entry.projection;
    if (
      candidate.filePath !== params.filePath ||
      candidate.fileIdentity.dev !== params.fileIdentity.dev ||
      candidate.fileIdentity.ino !== params.fileIdentity.ino ||
      candidate.snapshotSize >= params.snapshotSize
    ) {
      continue;
    }
    if (!isExtendableAppendBase(candidate)) {
      continue;
    }
    if (!best || candidate.snapshotSize > best.snapshotSize) {
      best = candidate;
    }
  }
  return best;
}

export function buildCompactTurnHookProjectionFromIndex(
  index: PersistedTranscriptIndex,
  incrementalState?: PersistedIncrementalIndexState,
): CompactTurnHookProjection {
  const hasManagedHeader = index.physicalRecords.some(
    (record) => record.subtype === MANAGED_SESSION_HEADER_SUBTYPE,
  );

  // Re-derive the tail prompt/realtime turn indices so linear tail appends can
  // continue the exact same navigationTurns state machine.
  let currentPromptTurnIndex: number | undefined;
  let currentRealtimeTurnIndex: number | undefined;
  const turnPromptIds = new Set<string>();
  const hookRecordsByPromptId = new Map<
    string,
    CompactProjectionHookRecord[]
  >();
  const turnIndexByUuid = new Map<string, number>();
  for (let i = 0; i < index.navigationTurns.length; i++) {
    turnIndexByUuid.set(index.navigationTurns[i]!.turnId, i);
  }

  for (const uuid of index.replayUuids) {
    const entry = index.byUuid.get(uuid);
    if (!entry) continue;
    if (entry.turnHint.turnPromptId) {
      turnPromptIds.add(entry.turnHint.turnPromptId);
    }
    if (entry.turnHint.hookTurn) {
      const pid = entry.turnHint.hookTurn.promptId;
      let list = hookRecordsByPromptId.get(pid);
      if (!list) {
        list = [];
        hookRecordsByPromptId.set(pid, list);
      }
      list.push({ uuid, segments: entry.segments });
    }
    if (entry.navigationKind) {
      const idx = turnIndexByUuid.get(uuid);
      if (idx !== undefined) {
        if (entry.navigationKind === 'realtime') {
          currentRealtimeTurnIndex = idx;
        } else {
          currentPromptTurnIndex = idx;
          currentRealtimeTurnIndex = undefined;
        }
      }
      continue;
    }
    if (entry.turnResultPromptId && currentPromptTurnIndex !== undefined) {
      currentPromptTurnIndex = undefined;
    }
  }

  const navigationTurns: CompactProjectionTurn[] = index.navigationTurns.map(
    (turn) => {
      const turnEntry = index.byUuid.get(turn.turnId);
      const assistantEntry = turn.finalAssistantRecordId
        ? index.byUuid.get(turn.finalAssistantRecordId)
        : undefined;
      const historyPromptId = turnEntry?.turnHint.turnPromptId;
      return {
        ...turn,
        ...(historyPromptId ? { historyPromptId } : {}),
        turnSegments: turnEntry ? turnEntry.segments : [],
        ...(assistantEntry
          ? { finalAssistantSegments: assistantEntry.segments }
          : {}),
      };
    },
  );

  let appendState: CompactProjectionAppendState | undefined;
  if (!hasManagedHeader && incrementalState?.endsWithNewline) {
    const validSha = SHA256_HEX_RE.test(incrementalState.prefixSha256)
      ? incrementalState.prefixSha256
      : '';
    const chunkSource =
      incrementalState.chunkState ?? incrementalState.chunkDigest;
    const validChunk =
      chunkSource && isValidPrefixChunkDigest(chunkSource, index.snapshotSize)
        ? toPrefixChunkDigest(chunkSource)
        : undefined;
    if (validSha.length > 0 || validChunk !== undefined) {
      const uuidBloom = buildProjectionUuidBloom(
        index.byUuid.keys(),
        index.byUuid.size,
      );
      appendState = {
        endsWithNewline: true,
        prefixSha256: validSha,
        ...(incrementalState.linearMidstate
          ? { linearMidstate: incrementalState.linearMidstate }
          : {}),
        ...(incrementalState.chunkState
          ? { chunkState: incrementalState.chunkState }
          : {}),
        ...(validChunk ? { chunkDigest: validChunk } : {}),
        ...(uuidBloom ? { uuidBloom } : {}),
      };
    }
  }

  let anchorBaseLeafUuid: string | undefined;
  let anchorDepth = 0;
  const anchorUuids: string[] = [];
  if (!hasManagedHeader && index.replayUuids.length > 0) {
    let cursor = index.leafUuid;
    const seen = new Set<string>();
    while (!seen.has(cursor)) {
      seen.add(cursor);
      const node = index.byUuid.get(cursor);
      if (
        !node ||
        !isMetadataReanchorRecord(node) ||
        node.parentUuid === null
      ) {
        break;
      }
      const parentNode = index.byUuid.get(node.parentUuid);
      if (!parentNode || !isTranscriptConversationRecord(parentNode)) {
        break;
      }
      anchorUuids.unshift(cursor);
      cursor = node.parentUuid;
      anchorDepth += 1;
    }
    if (
      anchorDepth > 0 &&
      cursor !== index.leafUuid &&
      anchorDepth < index.replayUuids.length
    ) {
      anchorBaseLeafUuid = cursor;
    } else {
      anchorDepth = 0;
      anchorUuids.length = 0;
    }
  }

  const telemetryFilter = buildCompactTelemetryFilterFromIndex({
    runtimeUuids: index.runtimeUuids,
    physicalRecordCount: index.physicalRecords.length,
    byUuidSize: index.byUuid.size,
    hasGaps: index.gaps.length > 0,
    anchorUuids,
    deletedTelemetry: index.deletedTelemetry,
  });

  return {
    filePath: index.filePath,
    fileIdentity: index.fileIdentity,
    snapshotSize: index.snapshotSize,
    lastUpdated: index.lastUpdated,
    startTime: index.startTime,
    ...(incrementalState?.rawStartTime !== undefined
      ? { rawStartTime: incrementalState.rawStartTime }
      : {}),
    leafUuid: index.leafUuid,
    ...(anchorBaseLeafUuid !== undefined
      ? { anchorBaseLeafUuid, anchorDepth }
      : {}),
    sourceReadComplete: index.sourceReadComplete,
    hasGaps: index.gaps.length > 0,
    hasManagedHeader,
    replayLength: index.replayUuids.length,
    physicalRecordCount: index.physicalRecords.length,
    navigationTurns,
    ...(currentPromptTurnIndex !== undefined ? { currentPromptTurnIndex } : {}),
    ...(currentRealtimeTurnIndex !== undefined
      ? { currentRealtimeTurnIndex }
      : {}),
    turnPromptIds,
    hookRecordsByPromptId,
    ...(appendState ? { appendState } : {}),
    telemetryFilter,
  };
}

function encodeFlatSegments(
  segments: readonly PersistedRecordSegment[],
): number[] {
  const flat: number[] = [];
  for (const seg of segments) {
    flat.push(seg.offset, seg.length, seg.sequence, seg.fragmentIndex);
  }
  return flat;
}

function decodeFlatSegments(
  raw: unknown,
  snapshotSize: number,
): PersistedRecordSegment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length % 4 !== 0) {
    return undefined;
  }
  const out: PersistedRecordSegment[] = [];
  for (let i = 0; i < raw.length; i += 4) {
    const offset = raw[i];
    const length = raw[i + 1];
    const sequence = raw[i + 2];
    const fragmentIndex = raw[i + 3];
    if (
      !isNonNegativeInt(offset) ||
      !isNonNegativeInt(length) ||
      length === 0 ||
      offset + length > snapshotSize ||
      !isNonNegativeInt(sequence) ||
      !isNonNegativeInt(fragmentIndex)
    ) {
      return undefined;
    }
    out.push({ offset, length, sequence, fragmentIndex });
  }
  return out;
}

export function serializePersistedTurnHookProjection(
  projection: CompactTurnHookProjection,
): string {
  const nav = projection.navigationTurns.map((t) => [
    t.turnId,
    t.replayPosition,
    encodeNavKindCode(t.kind),
    t.promptId ?? null,
    t.finalAssistantRecordId ?? null,
    t.historyPromptId ?? null,
    encodeFlatSegments(t.turnSegments),
    t.finalAssistantSegments
      ? encodeFlatSegments(t.finalAssistantSegments)
      : null,
    ...(t.timestamp === undefined ? [] : [t.timestamp]),
  ]);

  const hk: unknown[] = [];
  for (const [promptId, records] of projection.hookRecordsByPromptId) {
    hk.push([
      promptId,
      records.map((r) => [r.uuid, encodeFlatSegments(r.segments)]),
    ]);
  }

  let inc: Record<string, unknown> | undefined;
  if (projection.appendState && !projection.hasManagedHeader) {
    const validSha = SHA256_HEX_RE.test(projection.appendState.prefixSha256)
      ? projection.appendState.prefixSha256
      : undefined;
    const chunkSource =
      projection.appendState.chunkState ?? projection.appendState.chunkDigest;
    const chunkFields = encodeChunkDigestFields(
      chunkSource ? toPrefixChunkDigest(chunkSource) : undefined,
      projection.snapshotSize,
    );
    const bloom: SessionPromptTimeUuidBloom | undefined = projection.appendState
      .uuidBloom
      ? encodeProjectionUuidBloom(projection.appendState.uuidBloom)
      : undefined;
    if (validSha !== undefined || chunkFields !== undefined) {
      inc = {
        ...(validSha !== undefined ? { sha: validSha } : {}),
        ...(chunkFields ?? {}),
        nl: projection.appendState.endsWithNewline ? 1 : 0,
        ...(bloom ? { bloom } : {}),
      };
    }
  }

  const est = estimateCompactProjectionBytes(projection);
  const bodyJson = JSON.stringify({
    v: PERSISTED_INDEX_CACHE_VERSION,
    kind: 'turn_proj',
    fp: projection.filePath,
    id: [projection.fileIdentity.dev, projection.fileIdentity.ino],
    sz: projection.snapshotSize,
    lu: projection.lastUpdated,
    est,
    st: projection.startTime,
    ...(projection.rawStartTime !== undefined
      ? { rst: projection.rawStartTime }
      : {}),
    leaf: projection.leafUuid,
    ...(projection.anchorBaseLeafUuid !== undefined
      ? {
          abl: projection.anchorBaseLeafUuid,
          ad: projection.anchorDepth ?? 1,
        }
      : {}),
    src: projection.sourceReadComplete ? 1 : 0,
    gaps: projection.hasGaps ? 1 : 0,
    mng: projection.hasManagedHeader ? 1 : 0,
    rl: projection.replayLength,
    pl: projection.physicalRecordCount,
    ...(projection.currentPromptTurnIndex !== undefined
      ? { cpt: projection.currentPromptTurnIndex }
      : {}),
    ...(projection.currentRealtimeTurnIndex !== undefined
      ? { crt: projection.currentRealtimeTurnIndex }
      : {}),
    nav,
    tp: [...projection.turnPromptIds],
    hk,
    ...(inc ? { inc } : {}),
    ...(projection.telemetryFilter
      ? { tf: serializeCompactTelemetryFilter(projection.telemetryFilter) }
      : {}),
  });
  const bodySha256 = computeEnvelopeIntegritySha256(
    {
      filePath: projection.filePath,
      fileIdentity: projection.fileIdentity,
      snapshotSize: projection.snapshotSize,
      lastUpdated: projection.lastUpdated,
      estimatedIndexBytes: est,
    },
    bodyJson,
  );
  const headerJson = JSON.stringify({
    v: PERSISTED_INDEX_CACHE_VERSION,
    fp: projection.filePath,
    id: [projection.fileIdentity.dev, projection.fileIdentity.ino],
    sz: projection.snapshotSize,
    lu: projection.lastUpdated,
    est,
    sha256: bodySha256,
  });
  return `${headerJson}\n${bodyJson}\n`;
}

function parsePersistedTurnHookProjectionBody(
  bodyJson: string,
  header: PersistedIndexHeaderV2,
): CompactTurnHookProjection | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  const { fileIdentity, snapshotSize, lastUpdated } = header;
  const rawId = obj['id'];
  if (
    obj['v'] !== PERSISTED_INDEX_CACHE_VERSION ||
    obj['kind'] !== 'turn_proj' ||
    obj['fp'] !== header.filePath ||
    !Array.isArray(rawId) ||
    rawId.length !== 2 ||
    rawId[0] !== fileIdentity.dev ||
    rawId[1] !== fileIdentity.ino ||
    obj['sz'] !== snapshotSize ||
    obj['lu'] !== lastUpdated ||
    obj['est'] !== header.estimatedIndexBytes
  ) {
    return undefined;
  }

  const startTime = obj['st'];
  const rawStartTime = obj['rst'];
  const leafUuid = obj['leaf'];
  const abl = obj['abl'];
  const ad = obj['ad'];
  const src = obj['src'];
  const gaps = obj['gaps'];
  const mng = obj['mng'];
  const replayLength = obj['rl'];
  const physicalRecordCount = obj['pl'];
  const cpt = obj['cpt'];
  const crt = obj['crt'];
  if (
    !isIsoTimestamp(startTime) ||
    (rawStartTime !== undefined && typeof rawStartTime !== 'string') ||
    !isNonEmptyString(leafUuid) ||
    (src !== 0 && src !== 1) ||
    (gaps !== 0 && gaps !== 1) ||
    (mng !== 0 && mng !== 1) ||
    !isNonNegativeInt(replayLength) ||
    !isNonNegativeInt(physicalRecordCount) ||
    physicalRecordCount === 0 ||
    ((abl !== undefined || ad !== undefined) &&
      (!isNonEmptyString(abl) ||
        abl === leafUuid ||
        !isNonNegativeInt(ad) ||
        ad < 1 ||
        ad >= replayLength))
  ) {
    return undefined;
  }

  const rawNav = obj['nav'];
  if (!Array.isArray(rawNav)) return undefined;
  const navigationTurns: CompactProjectionTurn[] = [];
  for (const row of rawNav) {
    if (!Array.isArray(row) || (row.length !== 8 && row.length !== 9))
      return undefined;
    const [
      turnId,
      replayPosition,
      kindCode,
      promptId,
      finalAssistantRecordId,
      historyPromptId,
      rawTurnSegs,
      rawAsstSegs,
      timestamp,
    ] = row;
    if (
      !isNonEmptyString(turnId) ||
      !isNonNegativeInt(replayPosition) ||
      replayPosition >= replayLength ||
      typeof kindCode !== 'number' ||
      !Number.isInteger(kindCode) ||
      kindCode < 0 ||
      kindCode >= NAV_KINDS.length ||
      (promptId !== null && typeof promptId !== 'string') ||
      (finalAssistantRecordId !== null &&
        !isNonEmptyString(finalAssistantRecordId)) ||
      (historyPromptId !== null && typeof historyPromptId !== 'string') ||
      (timestamp !== undefined && typeof timestamp !== 'string')
    ) {
      return undefined;
    }
    const turnSegments = decodeFlatSegments(rawTurnSegs, snapshotSize);
    if (!turnSegments) return undefined;
    let finalAssistantSegments: PersistedRecordSegment[] | undefined;
    if (finalAssistantRecordId !== null) {
      finalAssistantSegments = decodeFlatSegments(rawAsstSegs, snapshotSize);
      if (!finalAssistantSegments) return undefined;
    } else if (rawAsstSegs !== null) {
      return undefined;
    }
    navigationTurns.push({
      turnId,
      replayPosition,
      kind: NAV_KINDS[kindCode]!,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(promptId !== null ? { promptId } : {}),
      ...(finalAssistantRecordId !== null ? { finalAssistantRecordId } : {}),
      ...(historyPromptId !== null ? { historyPromptId } : {}),
      turnSegments,
      ...(finalAssistantSegments ? { finalAssistantSegments } : {}),
    });
  }

  if (
    (cpt !== undefined &&
      (!isNonNegativeInt(cpt) || cpt >= navigationTurns.length)) ||
    (crt !== undefined &&
      (!isNonNegativeInt(crt) || crt >= navigationTurns.length))
  ) {
    return undefined;
  }

  const rawTp = obj['tp'];
  if (!Array.isArray(rawTp) || !rawTp.every(isNonEmptyString)) {
    return undefined;
  }
  const turnPromptIds = new Set<string>(rawTp);

  const rawHk = obj['hk'];
  if (!Array.isArray(rawHk)) return undefined;
  const hookRecordsByPromptId = new Map<
    string,
    CompactProjectionHookRecord[]
  >();
  for (const group of rawHk) {
    if (!Array.isArray(group) || group.length !== 2) return undefined;
    const [pid, rawRecs] = group;
    if (
      !isNonEmptyString(pid) ||
      hookRecordsByPromptId.has(pid) ||
      !Array.isArray(rawRecs)
    ) {
      return undefined;
    }
    const recs: CompactProjectionHookRecord[] = [];
    for (const r of rawRecs) {
      if (!Array.isArray(r) || r.length !== 2 || !isNonEmptyString(r[0])) {
        return undefined;
      }
      const segs = decodeFlatSegments(r[1], snapshotSize);
      if (!segs) return undefined;
      recs.push({ uuid: r[0], segments: segs });
    }
    hookRecordsByPromptId.set(pid, recs);
  }

  let appendState: CompactProjectionAppendState | undefined;
  if (obj['inc'] !== undefined) {
    const rawInc = obj['inc'];
    if (
      typeof rawInc !== 'object' ||
      rawInc === null ||
      Array.isArray(rawInc)
    ) {
      return undefined;
    }
    const incRec = rawInc as Record<string, unknown>;
    const sha = incRec['sha'];
    const nl = incRec['nl'];
    if (
      sha !== undefined &&
      (typeof sha !== 'string' || !SHA256_HEX_RE.test(sha))
    ) {
      return undefined;
    }
    const chunkDigest = decodeChunkDigestFields(incRec, snapshotSize);
    if (chunkDigest === null) return undefined;
    if (sha === undefined && chunkDigest === undefined) return undefined;
    if (nl !== 0 && nl !== 1) return undefined;
    let uuidBloom: PromptUuidBloomState | undefined;
    if (incRec['bloom'] !== undefined) {
      uuidBloom = decodeProjectionUuidBloom(incRec['bloom']);
      if (!uuidBloom) return undefined;
    }
    appendState = {
      endsWithNewline: nl === 1,
      prefixSha256: sha ?? '',
      ...(chunkDigest ? { chunkDigest } : {}),
      ...(uuidBloom ? { uuidBloom } : {}),
    };
  }

  let telemetryFilter: CompactProjectionTelemetryFilter | undefined;
  if (obj['tf'] !== undefined) {
    telemetryFilter = parseCompactTelemetryFilter(obj['tf']);
    if (
      !telemetryFilter ||
      (abl !== undefined &&
        telemetryFilter.activeUuids !== undefined &&
        telemetryFilter.anchorUuids?.length !== ad)
    ) {
      return undefined;
    }
  }

  return {
    filePath: header.filePath,
    fileIdentity,
    snapshotSize,
    lastUpdated,
    startTime,
    ...(rawStartTime !== undefined ? { rawStartTime } : {}),
    leafUuid,
    ...(abl !== undefined
      ? { anchorBaseLeafUuid: abl as string, anchorDepth: ad as number }
      : {}),
    sourceReadComplete: src === 1,
    hasGaps: gaps === 1,
    hasManagedHeader: mng === 1,
    replayLength,
    physicalRecordCount,
    navigationTurns,
    ...(cpt !== undefined ? { currentPromptTurnIndex: cpt } : {}),
    ...(crt !== undefined ? { currentRealtimeTurnIndex: crt } : {}),
    turnPromptIds,
    hookRecordsByPromptId,
    ...(appendState ? { appendState } : {}),
    ...(telemetryFilter ? { telemetryFilter } : {}),
  };
}

export function parsePersistedTurnHookProjection(
  raw: string,
  expectedFilePath: string,
): CompactTurnHookProjection | undefined {
  const nl = raw.indexOf('\n');
  if (nl <= 0) return undefined;
  const header = parseHeaderLine(raw.slice(0, nl), expectedFilePath);
  if (!header) return undefined;
  let bodyLine = raw.slice(nl + 1);
  if (bodyLine.endsWith('\n')) bodyLine = bodyLine.slice(0, -1);
  if (bodyLine.length === 0) return undefined;
  if (computeEnvelopeIntegritySha256(header, bodyLine) !== header.bodySha256) {
    return undefined;
  }
  return parsePersistedTurnHookProjectionBody(bodyLine, header);
}

type PersistedTurnProjectionLookupResult =
  | { kind: 'exact'; projection: CompactTurnHookProjection }
  | { kind: 'prefix'; base: CompactTurnHookProjection }
  | {
      kind: 'budget_exceeded';
      measuredBytes: number;
      limitBytes: number;
      retryable: boolean;
    }
  | { kind: 'miss' };

async function lookupPersistedTurnHookProjection(params: {
  runtimeBaseDir: string;
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  minPrefixSize?: number;
  heapBudget?: PersistedIndexHeapBudget;
  signal?: AbortSignal;
}): Promise<PersistedTurnProjectionLookupResult> {
  const cachePath = persistedTranscriptTurnProjectionCachePath(
    params.runtimeBaseDir,
    params.filePath,
  );
  const res = await readAuthenticatedPersistedCacheBody({
    ...params,
    cachePath,
  });
  if (res.kind !== 'body') return res;

  let projection: CompactTurnHookProjection | undefined;
  try {
    projection = parsePersistedTurnHookProjectionBody(res.bodyText, res.header);
  } catch {
    return { kind: 'miss' };
  }
  if (!projection || projection.hasManagedHeader) return { kind: 'miss' };

  if (res.isExact) {
    return { kind: 'exact', projection };
  }
  const st = projection.appendState;
  if (
    st?.endsWithNewline === true &&
    st.uuidBloom !== undefined &&
    (st.prefixSha256.length > 0 || st.chunkDigest !== undefined)
  ) {
    return { kind: 'prefix', base: projection };
  }
  return { kind: 'miss' };
}

export function persistTurnHookProjection(params: {
  runtimeBaseDir: string;
  projection: CompactTurnHookProjection;
}): Promise<void> {
  return runOrSchedulePersistedTranscriptWrite({
    runtimeBaseDir: params.runtimeBaseDir,
    filePath: params.projection.filePath,
    kind: 'projection',
    snapshotSize: params.projection.snapshotSize,
    lastUpdated: params.projection.lastUpdated,
    fileIdentity: params.projection.fileIdentity,
    run: () => writePersistedTurnHookProjection(params),
  });
}

export async function writePersistedTurnHookProjection(params: {
  runtimeBaseDir: string;
  projection: CompactTurnHookProjection;
}): Promise<boolean> {
  if (isPersistedTranscriptIndexCacheDisabled()) return false;
  if (params.projection.hasManagedHeader) return false;
  if (
    params.projection.snapshotSize < getPersistedTranscriptIndexCacheMinBytes()
  ) {
    return false;
  }
  let serialized: string;
  try {
    serialized = serializePersistedTurnHookProjection(params.projection);
  } catch {
    return false;
  }
  return publishPersistedCacheFile({
    runtimeBaseDir: params.runtimeBaseDir,
    targetPath: persistedTranscriptTurnProjectionCachePath(
      params.runtimeBaseDir,
      params.projection.filePath,
    ),
    filePath: params.projection.filePath,
    fileIdentity: params.projection.fileIdentity,
    snapshotSize: params.projection.snapshotSize,
    lastUpdated: params.projection.lastUpdated,
    serialized,
    logTag: 'persisted turn projection cache',
  });
}

interface CompactRecordClassification {
  readonly navigationKind?: PersistedTranscriptNavigationTurnKind;
  readonly daemonPromptId?: string;
  readonly assistantPreviewCandidate: boolean;
  readonly turnResultPromptId?: string;
  readonly turnHint: SessionTurnRecordHint;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function navigationDisplayText(text: string, systemPayload: unknown): string {
  const stripped = stripGeneratedAttachmentTokens(text, systemPayload);
  return isUserPromptSubmitContextPartText(stripped) ? '' : stripped;
}

export function navigationKindForRecord(
  record: ChatRecord,
): PersistedTranscriptNavigationTurnKind | undefined {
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

function compactPreviewText(text: string, maxCodePoints: number): string {
  const compacted = text.replace(/\s+/gu, ' ').trim();
  // Walk at most maxCodePoints + 1 code points: materialising the whole prompt
  // (megabytes on a large turn) just to slice a short label is the cost this
  // projection exists to avoid.
  let index = 0;
  let count = 0;
  let cut = 0;
  while (index < compacted.length) {
    if (count === maxCodePoints - 1) cut = index;
    index += compacted.codePointAt(index)! > 0xffff ? 2 : 1;
    count += 1;
    if (count > maxCodePoints) break;
  }
  if (count <= maxCodePoints) return compacted;
  return `${compacted.slice(0, cut)}…`;
}

export function projectNavigationLabel(
  record: ChatRecord,
  kind: PersistedTranscriptNavigationTurnKind,
): string {
  const payload = isObjectRecord(record.systemPayload)
    ? record.systemPayload
    : undefined;
  let text = '';
  if (kind === 'scheduled') {
    if (typeof payload?.['displayText'] === 'string') {
      text = navigationDisplayText(
        payload['displayText'],
        record.systemPayload,
      );
    }
  } else {
    const projection = projectUserTranscriptForDisplay(record);
    const projectedText =
      projection.displayText === undefined
        ? projection.parts
            .flatMap((part) =>
              isObjectRecord(part) &&
              typeof part['text'] === 'string' &&
              !isUserPromptSubmitContextPartText(part['text'])
                ? [part['text']]
                : [],
            )
            .join(' ')
        : projection.displayText;
    text = navigationDisplayText(projectedText, record.systemPayload);
  }
  const label = compactPreviewText(text, 160);
  if (label.length > 0) return label;
  return kind === 'scheduled'
    ? 'Scheduled prompt'
    : kind === 'realtime'
      ? 'Realtime message'
      : 'Prompt';
}

export function projectNavigationDetail(
  record: ChatRecord,
): string | undefined {
  const detail = compactPreviewText(
    stripGeneratedAttachmentTokens(
      (record.message?.parts ?? [])
        .flatMap((part) =>
          isObjectRecord(part) &&
          part['thought'] !== true &&
          typeof part['text'] === 'string'
            ? [part['text']]
            : [],
        )
        .join(' '),
      record.systemPayload,
    ),
    240,
  );
  return detail.length > 0 ? detail : undefined;
}

// Old index tuples lack a navigation timestamp. Resolve each reused turn once.
const recoveredNavigationTimestamps = new WeakMap<
  PersistedTranscriptNavigationTurnHint,
  string
>();

export function createTurnIndexPreview(
  navigationTurns: readonly PersistedTranscriptNavigationTurnHint[],
  start: number,
  limit: number,
  chapterTimeZone?: string,
  signal?: AbortSignal,
  persistedBookmarks?: readonly PersistedSessionBookmark[],
) {
  const selectedTurns = navigationTurns.slice(start, start + limit);
  const labelKinds = new Map(
    selectedTurns.map((turn) => [turn.turnId, turn.kind]),
  );
  const selectedAssistantUuids = new Set<string>();
  const recordIds = new Set<string>();
  for (const turn of selectedTurns) {
    recordIds.add(turn.turnId);
    if (turn.finalAssistantRecordId) {
      recordIds.add(turn.finalAssistantRecordId);
      selectedAssistantUuids.add(turn.finalAssistantRecordId);
    }
  }
  const matchedBookmarks: Array<{
    ordinal: number;
    turn: PersistedTranscriptNavigationTurnHint;
    createdAt: string;
  }> = [];
  if (persistedBookmarks && persistedBookmarks.length > 0) {
    const createdAtByTurnId = new Map(
      persistedBookmarks.map((bookmark) => [
        bookmark.turnId,
        bookmark.createdAt,
      ]),
    );
    for (let ordinal = 0; ordinal < navigationTurns.length; ordinal += 1) {
      const turn = navigationTurns[ordinal]!;
      const createdAt = createdAtByTurnId.get(turn.turnId);
      if (createdAt === undefined) continue;
      matchedBookmarks.push({ ordinal, turn, createdAt });
      labelKinds.set(turn.turnId, turn.kind);
      recordIds.add(turn.turnId);
    }
  }
  const missingChapterTimes = new Map<
    string,
    PersistedTranscriptNavigationTurnHint
  >();
  if (chapterTimeZone) {
    for (const turn of navigationTurns) {
      if (
        turn.timestamp === undefined &&
        !recoveredNavigationTimestamps.has(turn)
      ) {
        missingChapterTimes.set(turn.turnId, turn);
        recordIds.add(turn.turnId);
      }
    }
  }
  const labels = new Map<string, { label: string; timestamp?: string }>();
  const details = new Map<string, string>();

  return {
    selectedTurns,
    recordIds,
    labels,
    details,
    collect(record: ChatRecord): void {
      signal?.throwIfAborted();
      const chapterTurn = missingChapterTimes.get(record.uuid);
      if (chapterTurn)
        recoveredNavigationTimestamps.set(chapterTurn, record.timestamp ?? '');
      const kind = labelKinds.get(record.uuid);
      if (kind) {
        labels.set(record.uuid, {
          label: projectNavigationLabel(record, kind),
          ...(record.timestamp ? { timestamp: record.timestamp } : {}),
        });
      }
      if (selectedAssistantUuids.has(record.uuid)) {
        const detail = projectNavigationDetail(record);
        if (detail) details.set(record.uuid, detail);
      }
    },
    projectionSegments(projection: CompactTurnHookProjection) {
      const seen = new Set<string>();
      const items: Array<{
        uuid: string;
        segments: readonly PersistedRecordSegment[];
      }> = [];
      const turnsToRead =
        missingChapterTimes.size || matchedBookmarks.length
          ? projection.navigationTurns
          : projection.navigationTurns.slice(start, start + limit);
      for (const turn of turnsToRead) {
        if (
          (labelKinds.has(turn.turnId) ||
            missingChapterTimes.has(turn.turnId)) &&
          !seen.has(turn.turnId) &&
          turn.turnSegments.length > 0
        ) {
          seen.add(turn.turnId);
          items.push({ uuid: turn.turnId, segments: turn.turnSegments });
        }
        if (
          turn.finalAssistantRecordId &&
          selectedAssistantUuids.has(turn.finalAssistantRecordId) &&
          turn.finalAssistantSegments &&
          !seen.has(turn.finalAssistantRecordId)
        ) {
          seen.add(turn.finalAssistantRecordId);
          items.push({
            uuid: turn.finalAssistantRecordId,
            segments: turn.finalAssistantSegments,
          });
        }
      }
      return items;
    },
    chapters() {
      if (!chapterTimeZone) return {};
      return {
        chapters: buildTurnChapters(
          navigationTurns.map((turn) => ({
            turnId: turn.turnId,
            timestamp:
              turn.timestamp ?? recoveredNavigationTimestamps.get(turn),
          })),
          chapterTimeZone,
        ),
      };
    },
    bookmarks() {
      if (!persistedBookmarks) return {};
      return {
        bookmarks: matchedBookmarks.map(({ ordinal, turn, createdAt }) => {
          const label = labels.get(turn.turnId);
          const timestamp =
            label?.timestamp ??
            turn.timestamp ??
            recoveredNavigationTimestamps.get(turn);
          return {
            turnId: turn.turnId,
            ordinal,
            label: label
              ? label.label
              : turn.kind === 'scheduled'
                ? 'Scheduled prompt'
                : turn.kind === 'realtime'
                  ? 'Realtime message'
                  : 'Prompt',
            ...(timestamp ? { timestamp } : {}),
            createdAt,
          };
        }),
      };
    },
  };
}

export function managedNavigationTurns(
  records: readonly ChatRecord[],
): PersistedTranscriptNavigationTurnHint[] {
  const turns: PersistedTranscriptNavigationTurnHint[] = [];
  let currentPromptTurn: PersistedTranscriptNavigationTurnHint | undefined;
  let currentRealtimeTurn: PersistedTranscriptNavigationTurnHint | undefined;
  for (const [position, record] of records.entries()) {
    const navigationKind = navigationKindForRecord(record);
    if (navigationKind) {
      const turn: PersistedTranscriptNavigationTurnHint = {
        turnId: record.uuid,
        replayPosition: position,
        kind: navigationKind,
        timestamp: record.timestamp ?? '',
        ...(typeof record.daemonPromptId === 'string' && record.daemonPromptId
          ? { promptId: record.daemonPromptId }
          : {}),
      };
      turns.push(turn);
      if (navigationKind === 'realtime') {
        currentRealtimeTurn = turn;
      } else {
        currentPromptTurn = turn;
        currentRealtimeTurn = undefined;
      }
      continue;
    }
    if (isAssistantPreviewCandidate(record)) {
      const targetTurn =
        record.subtype === 'realtime_message'
          ? currentRealtimeTurn
          : currentPromptTurn;
      if (targetTurn) targetTurn.finalAssistantRecordId = record.uuid;
    }
    if (
      record.subtype === 'turn_result' &&
      isTurnResultRecordPayload(record.systemPayload) &&
      currentPromptTurn
    ) {
      currentPromptTurn.promptId ??= record.systemPayload.promptId;
      currentPromptTurn = undefined;
    }
  }
  return turns;
}

function classifyCompactTurnRecord(
  record: ChatRecord,
  sessionId: string,
): CompactRecordClassification {
  return {
    navigationKind: navigationKindForRecord(record),
    ...(typeof record.daemonPromptId === 'string'
      ? { daemonPromptId: record.daemonPromptId }
      : {}),
    assistantPreviewCandidate: isAssistantPreviewCandidate(record),
    ...(record.subtype === 'turn_result' &&
    isTurnResultRecordPayload(record.systemPayload)
      ? { turnResultPromptId: record.systemPayload.promptId }
      : {}),
    turnHint: getSessionTurnRecordHint(record, sessionId),
  };
}

/**
 * Pure append-only incremental extension for CompactTurnHookProjection.
 *
 * Verifies `[0 .. base.snapshotSize)` cryptographically via
 * `verifyIncrementalBasePrefix` (parallel Mode A `--expected-chunk-root` when
 * available), then scans only `[base.snapshotSize .. snapshotSize)`.
 *
 * Fails closed (returns `undefined` so the caller falls back to full
 * `getCachedIndex`) on any prefix mismatch, non-linear parentUuid (fork/rewind),
 * duplicate UUID or Bloom filter hit, malformed line, managed header, foreign
 * sessionId, side_task_source, deleted_telemetry event, or oversized/racy write.
 */
async function tryExtendCompactTurnHookProjection(params: {
  sessionId: string;
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  base?: CompactTurnHookProjection;
  maxLineBytes: number;
  forEachLineInRange: (
    filePath: string,
    startOffset: number,
    snapshotSize: number,
    maxLineBytes: number,
    onLine: (text: string, offset: number, length: number) => boolean | void,
    onRawChunk: (chunk: Buffer) => void,
    signal?: AbortSignal,
  ) => Promise<{ bytesRead: number; lastByte: number }>;
  verifySnapshotStable: () => Promise<boolean>;
  afterUnit: (bytes: number, signal?: AbortSignal) => Promise<void>;
  computeHeapBudgets?: () => PersistedIndexHeapBudget;
  createTooLargeError?: (
    measuredBytes: number,
    limitBytes: number,
    retryable: boolean,
  ) => Error;
  signal?: AbortSignal;
}): Promise<CompactTurnHookProjection | undefined> {
  const {
    sessionId,
    filePath,
    fileIdentity,
    snapshotSize,
    lastUpdated,
    base,
    maxLineBytes,
    forEachLineInRange,
    verifySnapshotStable,
    afterUnit,
    computeHeapBudgets,
    createTooLargeError,
    signal,
  } = params;
  signal?.throwIfAborted();
  const isCold = base === undefined;
  const baseSnapshotSize = base?.snapshotSize ?? 0;
  const baseState = base?.appendState;
  if (
    (base &&
      (base.hasManagedHeader ||
        base.replayLength === 0 ||
        !baseState ||
        !baseState.endsWithNewline ||
        !baseState.uuidBloom ||
        base.snapshotSize <= 0 ||
        base.snapshotSize >= snapshotSize)) ||
    (isCold &&
      (snapshotSize < getRustTranscriptIndexMinBytes() ||
        isRustTranscriptIndexDisabled() ||
        !hasPruneTranscriptHelper()))
  ) {
    return undefined;
  }

  const deltaBytes = snapshotSize - baseSnapshotSize;
  const rustMinBytes = getRustTranscriptIndexMinBytes();
  let verifiedBase: VerifiedIncrementalPrefix | undefined;
  if (base && baseState) {
    verifiedBase = await verifyIncrementalBasePrefix({
      filePath,
      baseSize: base.snapshotSize,
      expectedSha256: baseState.prefixSha256,
      linearMidstate: baseState.linearMidstate,
      chunkState: baseState.chunkState,
      chunkDigest: baseState.chunkDigest,
      preferMidstate: deltaBytes >= rustMinBytes,
      signal,
      afterChunk: afterUnit,
    });
    if (!verifiedBase) {
      debugLogger.debug(
        `compact turn projection prefix verify failed file=${filePath} baseSize=${base.snapshotSize}`,
      );
      return undefined;
    }
  }

  const initialAnchorDepth =
    base?.anchorBaseLeafUuid !== undefined &&
    base.anchorDepth !== undefined &&
    base.anchorDepth >= 1 &&
    base.anchorDepth < base.replayLength
      ? base.anchorDepth
      : 0;
  const initialBaseLeaf = base
    ? initialAnchorDepth > 0
      ? base.anchorBaseLeafUuid!
      : base.leafUuid
    : '';
  const initialAnchorLeaf = initialAnchorDepth > 0 ? base?.leafUuid : undefined;

  const baseBloom = baseState?.uuidBloom;
  if (!isCold && !baseBloom) return undefined;

  const heapBudgets = computeHeapBudgets?.();
  const buildHeapUsedStart = heapBudgets ? process.memoryUsage().heapUsed : 0;

  // Create fresh mutable clones from base so a failed/aborted pass (or Rust
  // mid-stream fallback) never mutates the cached base or leaks partial state.
  const createDeltaAcc = () => ({
    bloom: baseBloom
      ? ({
          buffer: Buffer.from(baseBloom.buffer),
          hashes: baseBloom.hashes,
          count: baseBloom.count,
        } satisfies PromptUuidBloomState)
      : undefined,
    navigationTurns: [...(base?.navigationTurns ?? [])],
    mutatedTurnIndices: new Set<number>(),
    turnPromptIds: new Set<string>(base?.turnPromptIds ?? []),
    hookRecordsByPromptId: new Map<
      string,
      readonly CompactProjectionHookRecord[]
    >(base?.hookRecordsByPromptId ?? []),
    clonedHookGroups: new Set<string>(),
    deltaSeenUuids: new Set<string>(),
    telemetryTracker: createDeltaTelemetryFilterTracker(
      base?.telemetryFilter,
      isCold,
    ),
    deltaRecords: 0,
    baseLeaf: initialBaseLeaf,
    anchorLeaf: initialAnchorLeaf,
    anchorDepth: initialAnchorDepth,
    baseReplayLength: (base?.replayLength ?? 0) - initialAnchorDepth,
    rawStartTime: base?.rawStartTime,
    replayLength: base?.replayLength ?? 0,
    physicalRecordCount: base?.physicalRecordCount ?? 0,
    currentPromptTurnIndex: base?.currentPromptTurnIndex,
    currentRealtimeTurnIndex: base?.currentRealtimeTurnIndex,
    failedClosed: false,
  });

  let acc = createDeltaAcc();
  let tooLargeError: Error | undefined;

  const ensureMutableTurn = (
    idx: number,
  ): {
    -readonly [K in keyof CompactProjectionTurn]: CompactProjectionTurn[K];
  } => {
    if (!acc.mutatedTurnIndices.has(idx)) {
      acc.navigationTurns[idx] = { ...acc.navigationTurns[idx]! };
      acc.mutatedTurnIndices.add(idx);
    }
    return acc.navigationTurns[idx]! as {
      -readonly [K in keyof CompactProjectionTurn]: CompactProjectionTurn[K];
    };
  };

  const processRecordValue = (
    value: unknown,
    offset: number,
    length: number,
  ): boolean => {
    if (acc.failedClosed) return false;
    const validated = validateTranscriptRecord(value).record;
    if (!validated) {
      acc.failedClosed = true;
      return false;
    }
    const record = validated as unknown as ChatRecord;
    if (
      record.sessionId !== sessionId ||
      record.subtype === MANAGED_SESSION_HEADER_SUBTYPE ||
      record.forkedFrom !== undefined
    ) {
      acc.failedClosed = true;
      return false;
    }
    if (
      record.type === 'system' &&
      record.subtype === 'session_source' &&
      isObjectRecord(record.systemPayload) &&
      record.systemPayload['sourceType'] === 'side_task'
    ) {
      acc.failedClosed = true;
      return false;
    }
    if (record.type === 'system') {
      for (const field of TELEMETRY_DELETION_FIELDS) {
        const deletedIds = readDeletedTelemetryIds(validated, field);
        if (deletedIds && deletedIds.length > 0) {
          acc.failedClosed = true;
          return false;
        }
      }
    }
    if (
      acc.deltaSeenUuids.has(record.uuid) ||
      (acc.bloom !== undefined &&
        promptUuidBloomMayContain(acc.bloom, record.uuid))
    ) {
      acc.failedClosed = true;
      return false;
    }

    const segment: PersistedRecordSegment = {
      offset,
      length,
      sequence: acc.physicalRecordCount,
      fragmentIndex: 0,
    };
    acc.physicalRecordCount += 1;
    acc.deltaSeenUuids.add(record.uuid);
    if (acc.bloom) {
      addPromptUuidToBloom(acc.bloom, record.uuid);
    }
    if (
      heapBudgets &&
      createTooLargeError &&
      (++acc.deltaRecords & 1023) === 1
    ) {
      const heapGrowth = process.memoryUsage().heapUsed - buildHeapUsedStart;
      if (heapGrowth > heapBudgets.maxHeapGrowthBytes) {
        tooLargeError = createTooLargeError(
          heapGrowth,
          heapBudgets.maxHeapGrowthBytes,
          true,
        );
        return false;
      }
    }

    if (!isTranscriptConversationRecord(validated)) {
      acc.telemetryTracker.onNonConversation();
      return true;
    }

    if (isMetadataReanchorRecord(record)) {
      if (
        record.parentUuid === acc.baseLeaf ||
        (isCold &&
          acc.replayLength === 0 &&
          acc.baseLeaf.length === 0 &&
          record.parentUuid === null)
      ) {
        acc.telemetryTracker.onReanchor(record.uuid, true);
        acc.anchorLeaf = record.uuid;
        acc.anchorDepth = 1;
        acc.replayLength = acc.baseReplayLength + 1;
      } else if (
        acc.anchorLeaf !== undefined &&
        record.parentUuid === acc.anchorLeaf
      ) {
        acc.telemetryTracker.onReanchor(record.uuid, false);
        acc.anchorLeaf = record.uuid;
        acc.anchorDepth += 1;
        acc.replayLength = acc.baseReplayLength + acc.anchorDepth;
      } else {
        acc.failedClosed = true;
        return false;
      }
      if (record.timestamp) {
        acc.rawStartTime ??= record.timestamp;
      }
      return true;
    }

    // Pure linear tail append invariant: conversation record must chain onto
    // the active leaf (or the pre-anchor base leaf across sibling custom_title
    // / session_source metadata re-anchors written with updateActiveTail=false).
    let position: number;
    if (
      record.parentUuid === acc.baseLeaf ||
      (isCold &&
        acc.replayLength === 0 &&
        acc.baseLeaf.length === 0 &&
        record.parentUuid === null)
    ) {
      acc.telemetryTracker.onConversation(record.uuid, true);
      position = acc.baseReplayLength;
      acc.baseReplayLength += 1;
      acc.replayLength = acc.baseReplayLength;
      acc.baseLeaf = record.uuid;
      acc.anchorLeaf = undefined;
      acc.anchorDepth = 0;
    } else if (
      acc.anchorLeaf !== undefined &&
      record.parentUuid === acc.anchorLeaf
    ) {
      acc.telemetryTracker.onConversation(record.uuid, false);
      position = acc.baseReplayLength + acc.anchorDepth;
      acc.baseReplayLength = position + 1;
      acc.replayLength = acc.baseReplayLength;
      acc.baseLeaf = record.uuid;
      acc.anchorLeaf = undefined;
      acc.anchorDepth = 0;
    } else {
      acc.failedClosed = true;
      return false;
    }
    if (record.timestamp) {
      acc.rawStartTime ??= record.timestamp;
    }

    return applyTurnRecord(record, segment, position);
  };

  const applyTurnRecord = (
    record: ChatRecord,
    segment: PersistedRecordSegment,
    position: number,
  ): boolean => {
    const classified = classifyCompactTurnRecord(record, sessionId);

    if (classified.turnHint.turnPromptId) {
      acc.turnPromptIds.add(classified.turnHint.turnPromptId);
    }
    if (classified.turnHint.hookTurn) {
      const pid = classified.turnHint.hookTurn.promptId;
      let list: CompactProjectionHookRecord[];
      if (acc.clonedHookGroups.has(pid)) {
        list = acc.hookRecordsByPromptId.get(
          pid,
        ) as CompactProjectionHookRecord[];
      } else {
        list = [...(acc.hookRecordsByPromptId.get(pid) ?? [])];
        acc.hookRecordsByPromptId.set(pid, list);
        acc.clonedHookGroups.add(pid);
      }
      list.push({ uuid: record.uuid, segments: [segment] });
    }

    if (classified.navigationKind) {
      const turn: CompactProjectionTurn = {
        turnId: record.uuid,
        replayPosition: position,
        kind: classified.navigationKind,
        timestamp: record.timestamp ?? '',
        ...(classified.daemonPromptId
          ? { promptId: classified.daemonPromptId }
          : {}),
        ...(classified.turnHint.turnPromptId
          ? { historyPromptId: classified.turnHint.turnPromptId }
          : {}),
        turnSegments: [segment],
      };
      const turnIdx = acc.navigationTurns.length;
      acc.navigationTurns.push(turn);
      acc.mutatedTurnIndices.add(turnIdx);
      if (classified.navigationKind === 'realtime') {
        acc.currentRealtimeTurnIndex = turnIdx;
      } else {
        acc.currentPromptTurnIndex = turnIdx;
        acc.currentRealtimeTurnIndex = undefined;
      }
      return true;
    }

    if (classified.assistantPreviewCandidate) {
      const targetIdx =
        record.subtype === 'realtime_message'
          ? acc.currentRealtimeTurnIndex
          : acc.currentPromptTurnIndex;
      if (targetIdx !== undefined) {
        const targetTurn = ensureMutableTurn(targetIdx);
        targetTurn.finalAssistantRecordId = record.uuid;
        targetTurn.finalAssistantSegments = [segment];
      }
    }

    if (
      classified.turnResultPromptId &&
      acc.currentPromptTurnIndex !== undefined
    ) {
      const targetTurn = ensureMutableTurn(acc.currentPromptTurnIndex);
      targetTurn.promptId ??= classified.turnResultPromptId;
      acc.currentPromptTurnIndex = undefined;
    }
    return true;
  };

  const processTrimmedLine = (
    text: string,
    offset: number,
    length: number,
  ): boolean => {
    if (acc.failedClosed) return false;
    if (text.length === 0) return true;
    const parsed = parseLineTolerantWithIntegrity<unknown>(text, filePath);
    if (!parsed.complete || parsed.records.length !== 1) {
      acc.failedClosed = true;
      return false;
    }
    return processRecordValue(parsed.records[0], offset, length);
  };

  let finalizedHash: FinalizedPrefixHashState;
  let lastByte = -1;

  // Helper availability gates only the native attempt: the #19341 large-delta
  // fallback below must keep firing on hosts that ship no scanner binary
  // (x64-darwin / x64-win32 releases), where it is the only thing steering a
  // dominating delta away from the memory-holding JS extension path.
  const rustDeltaEligible =
    deltaBytes >= rustMinBytes &&
    !isRustTranscriptIndexDisabled() &&
    (isCold ||
      verifiedBase?.kind === 'midstate' ||
      verifiedBase?.kind === 'chunk_only');
  const rustAttemptEligible = rustDeltaEligible && hasPruneTranscriptHelper();

  let collapsedBloomResolved = false;
  let collapsedBloom: PromptUuidBloomState | undefined;

  let rustResult:
    | Awaited<ReturnType<typeof tryRunRustTranscriptIndexPass>>
    | undefined;
  if (rustAttemptEligible) {
    const encodedBaseBloom = baseBloom && encodeProjectionUuidBloom(baseBloom);
    if (!isCold && !encodedBaseBloom) return undefined;
    const passAbort = new AbortController();
    const onParentAbort = () => passAbort.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        passAbort.abort(signal.reason);
      } else {
        signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    const basePhysicalCount = base?.physicalRecordCount ?? 0;
    // Appending at the pre-anchor leaf can replace the entire metadata suffix.
    const replayFloor = acc.baseReplayLength;
    const initialStateJson =
      !isCold && encodedBaseBloom
        ? JSON.stringify({
            version: 1,
            baseLeaf: initialBaseLeaf,
            anchorLeaf: initialAnchorLeaf ?? null,
            anchorDepth: initialAnchorDepth,
            baseReplayLength: replayFloor,
            replayLength: base?.replayLength ?? 0,
            physicalRecordCount: basePhysicalCount,
            hasRawStartTime: base?.rawStartTime !== undefined,
            bloom: encodedBaseBloom,
          })
        : undefined;
    try {
      rustResult = await tryRunRustTranscriptIndexPass({
        filePath,
        scanStartOffset: baseSnapshotSize,
        snapshotSize,
        maxLineBytes,
        verifiedBase,
        chunkOnly: true,
        compactTurnProjection: true,
        collapseTurnProjection: true,
        expectedSessionId: sessionId,
        initialStateJson,
        verifySnapshotStable,
        signal: passAbort.signal,
        afterUnit,
        onLine: (text, offset, length) => {
          processTrimmedLine(text, offset, length);
        },
        checkProjectionBytes: (bytes) => {
          if (
            heapBudgets &&
            createTooLargeError &&
            bytes > heapBudgets.maxHeapGrowthBytes
          ) {
            tooLargeError = createTooLargeError(
              bytes,
              heapBudgets.maxHeapGrowthBytes,
              true,
            );
            throw tooLargeError;
          }
        },
        onCollapsedProjection: async (parsed) => {
          if (parsed['status'] === 'fallback') {
            acc.failedClosed = true;
            passAbort.abort();
            return;
          }

          if (heapBudgets && createTooLargeError) {
            const heapGrowth =
              process.memoryUsage().heapUsed - buildHeapUsedStart;
            if (heapGrowth > heapBudgets.maxHeapGrowthBytes) {
              tooLargeError = createTooLargeError(
                heapGrowth,
                heapBudgets.maxHeapGrowthBytes,
                true,
              );
              passAbort.abort();
              return;
            }
          }

          const startTimeCandidates = parsed['startTimeCandidates'];
          const nextBaseLeaf = parsed['baseLeaf'];
          const nextAnchorLeaf = parsed['anchorLeaf'];
          const nextAnchorDepth = parsed['anchorDepth'];
          const nextBaseReplayLength = parsed['baseReplayLength'];
          const nextReplayLength = parsed['replayLength'];
          const nextPhysicalCount = parsed['physicalRecordCount'];
          const deltaPhysicalCount = parsed['deltaPhysicalCount'];
          const events = parsed['events'];
          const hooks = parsed['hooks'];
          const rawBloom = parsed['bloom'];

          if (
            !Array.isArray(startTimeCandidates) ||
            !startTimeCandidates.every((s) => typeof s === 'string') ||
            typeof nextBaseLeaf !== 'string' ||
            (nextAnchorLeaf !== null &&
              (typeof nextAnchorLeaf !== 'string' ||
                nextAnchorLeaf.length === 0)) ||
            !isNonNegativeInt(nextAnchorDepth) ||
            !isNonNegativeInt(nextBaseReplayLength) ||
            !isNonNegativeInt(nextReplayLength) ||
            !isNonNegativeInt(nextPhysicalCount) ||
            !isNonNegativeInt(deltaPhysicalCount) ||
            nextPhysicalCount !== basePhysicalCount + deltaPhysicalCount ||
            nextBaseReplayLength < replayFloor ||
            nextReplayLength > nextPhysicalCount ||
            nextBaseReplayLength + nextAnchorDepth !== nextReplayLength ||
            (nextAnchorLeaf === null) !== (nextAnchorDepth === 0) ||
            (!nextBaseLeaf && !nextAnchorLeaf) ||
            deltaPhysicalCount > deltaBytes ||
            !Array.isArray(events) ||
            !Array.isArray(hooks)
          ) {
            throw new Error('invalid collapsed turn projection fields');
          }
          if (isCold && nextReplayLength === 0) {
            acc.failedClosed = true;
            passAbort.abort();
            return;
          }

          if (acc.rawStartTime === undefined) {
            for (const ts of startTimeCandidates) {
              if (Number.isFinite(new Date(ts).getTime())) {
                acc.rawStartTime = ts;
                break;
              }
            }
          }

          // Every event names a distinct physical record, so spans must not
          // overlap; a realtime assistant flushed at EOF can carry an earlier
          // offset, so this is checked by sorted adjacency, not arrival order.
          const spans: Array<[number, number]> = [];
          let lastUserPos = replayFloor - 1;
          const admitUuid = (uuid: string) => {
            if (
              acc.deltaSeenUuids.has(uuid) ||
              (baseBloom && promptUuidBloomMayContain(baseBloom, uuid))
            ) {
              throw new Error('duplicate collapsed record uuid');
            }
            acc.deltaSeenUuids.add(uuid);
          };

          for (const ev of events) {
            if (!Array.isArray(ev) || ev.length < 2) {
              throw new Error('invalid collapsed event');
            }
            const tag = ev[0];
            if (tag === 'u') {
              if (ev.length !== 6) {
                throw new Error('invalid collapsed user event');
              }
              const [, evOff, evLen, evSeq, evPos, rawUser] = ev;
              if (
                !isNonNegativeInt(evOff) ||
                evOff < baseSnapshotSize ||
                !isNonNegativeInt(evLen) ||
                evLen === 0 ||
                evOff + evLen > snapshotSize ||
                !isNonNegativeInt(evSeq) ||
                evSeq < basePhysicalCount ||
                evSeq >= nextPhysicalCount ||
                !isNonNegativeInt(evPos) ||
                evPos < replayFloor ||
                evPos >= nextReplayLength ||
                evPos >= nextBaseReplayLength ||
                evPos <= lastUserPos
              ) {
                throw new Error('invalid collapsed user event bounds');
              }
              lastUserPos = evPos;
              spans.push([evOff, evOff + evLen]);
              const validated = validateTranscriptRecord(rawUser).record;
              if (
                validated?.type !== 'user' ||
                validated.sessionId !== sessionId ||
                validated.subtype === MANAGED_SESSION_HEADER_SUBTYPE ||
                validated['forkedFrom'] !== undefined
              ) {
                throw new Error('invalid collapsed user record');
              }
              admitUuid(validated.uuid);
              const record = validated as unknown as ChatRecord;
              const segment: PersistedRecordSegment = {
                offset: evOff,
                length: evLen,
                sequence: evSeq,
                fragmentIndex: 0,
              };
              applyTurnRecord(record, segment, evPos);
            } else if (tag === 'a') {
              if (ev.length !== 6) {
                throw new Error('invalid collapsed assistant event');
              }
              const [, evOff, evLen, evSeq, asstUuid, isRealtime] = ev;
              if (
                !isNonNegativeInt(evOff) ||
                evOff < baseSnapshotSize ||
                !isNonNegativeInt(evLen) ||
                evLen === 0 ||
                evOff + evLen > snapshotSize ||
                !isNonNegativeInt(evSeq) ||
                evSeq < basePhysicalCount ||
                evSeq >= nextPhysicalCount ||
                !isNonEmptyString(asstUuid) ||
                (isRealtime !== 0 && isRealtime !== 1)
              ) {
                throw new Error('invalid collapsed assistant event bounds');
              }
              admitUuid(asstUuid);
              spans.push([evOff, evOff + evLen]);
              const targetIdx =
                isRealtime === 1
                  ? acc.currentRealtimeTurnIndex
                  : acc.currentPromptTurnIndex;
              if (targetIdx !== undefined) {
                const targetTurn = ensureMutableTurn(targetIdx);
                targetTurn.finalAssistantRecordId = asstUuid;
                targetTurn.finalAssistantSegments = [
                  {
                    offset: evOff,
                    length: evLen,
                    sequence: evSeq,
                    fragmentIndex: 0,
                  },
                ];
              }
            } else if (tag === 'tr') {
              if (ev.length !== 2 || !isNonEmptyString(ev[1])) {
                throw new Error('invalid collapsed turn_result event');
              }
              if (acc.currentPromptTurnIndex !== undefined) {
                const targetTurn = ensureMutableTurn(
                  acc.currentPromptTurnIndex,
                );
                targetTurn.promptId ??= ev[1];
                acc.currentPromptTurnIndex = undefined;
              }
            } else {
              throw new Error('unknown collapsed event tag');
            }
          }

          for (const group of hooks) {
            if (
              !Array.isArray(group) ||
              group.length !== 2 ||
              !isNonEmptyString(group[0]) ||
              typeof group[1] !== 'string'
            ) {
              throw new Error('invalid collapsed hook group');
            }
            const [pid, packedB64] = group;
            const decoded = decodePackedHookGroup(
              packedB64,
              baseSnapshotSize,
              snapshotSize,
              basePhysicalCount,
              nextPhysicalCount,
            );
            if (!decoded) {
              throw new Error('invalid collapsed packed hook records');
            }
            let list: CompactProjectionHookRecord[];
            if (acc.clonedHookGroups.has(pid)) {
              list = acc.hookRecordsByPromptId.get(
                pid,
              ) as CompactProjectionHookRecord[];
            } else {
              list = [...(acc.hookRecordsByPromptId.get(pid) ?? [])];
              acc.hookRecordsByPromptId.set(pid, list);
              acc.clonedHookGroups.add(pid);
            }
            for (const item of decoded) {
              admitUuid(item.uuid);
              for (const segment of item.segments) {
                spans.push([segment.offset, segment.offset + segment.length]);
              }
              list.push(item);
            }
          }

          spans.sort((a, b) => a[0] - b[0]);
          for (let i = 1; i < spans.length; i += 1) {
            if (spans[i]![0] < spans[i - 1]![1]) {
              throw new Error('overlapping collapsed record spans');
            }
          }

          if (rawBloom === null) {
            collapsedBloom = undefined;
            collapsedBloomResolved = true;
          } else if (isObjectRecord(rawBloom)) {
            const mode = rawBloom['mode'];
            const bits = rawBloom['bits'];
            const hashes = rawBloom['hashes'];
            const count = rawBloom['count'];
            if (mode === 'full') {
              if (
                typeof bits !== 'string' ||
                !isNonNegativeInt(count) ||
                count !== (baseBloom?.count ?? 0) + deltaPhysicalCount
              ) {
                throw new Error('invalid full bloom metadata');
              }
              const decodedBloom = decodeProjectionUuidBloom({
                bits,
                hashes,
                count,
              });
              if (!decodedBloom) {
                throw new Error('invalid full bloom payload');
              }
              collapsedBloom = decodedBloom;
              collapsedBloomResolved = true;
            } else if (mode === 'delta_bits') {
              if (
                isCold ||
                !baseBloom ||
                typeof bits !== 'string' ||
                typeof hashes !== 'number' ||
                !isNonNegativeInt(count) ||
                count !== baseBloom.count + deltaPhysicalCount
              ) {
                throw new Error('invalid delta_bits bloom metadata');
              }
              const updatedBloom = applyBloomDeltaBits(
                baseBloom,
                bits,
                hashes,
                count,
              );
              if (!updatedBloom) {
                throw new Error('invalid delta_bits bloom payload');
              }
              collapsedBloom = updatedBloom;
              collapsedBloomResolved = true;
            } else {
              throw new Error('unknown collapsed bloom mode');
            }
          } else {
            throw new Error('invalid collapsed bloom field');
          }

          acc.telemetryTracker.onCollapsed();
          acc.baseLeaf = nextBaseLeaf;
          acc.anchorLeaf = nextAnchorLeaf ?? undefined;
          acc.anchorDepth = nextAnchorDepth;
          acc.baseReplayLength = nextBaseReplayLength;
          acc.replayLength = nextReplayLength;
          acc.physicalRecordCount = nextPhysicalCount;
          acc.deltaRecords = deltaPhysicalCount;

          await afterUnit(deltaBytes, passAbort.signal);
        },
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (tooLargeError) throw tooLargeError;
      if (acc.failedClosed) return undefined;
      if (error instanceof RustTranscriptLineTooLargeError) {
        return undefined;
      }
      rustResult = undefined;
    } finally {
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  if (tooLargeError) throw tooLargeError;
  if (acc.failedClosed || (isCold && acc.replayLength === 0)) {
    return undefined;
  }

  if (rustResult) {
    lastByte = rustResult.endsWithNewline ? 0x0a : -1;
    finalizedHash = {
      prefixSha256: rustResult.prefixSha256,
      linearMidstate: rustResult.linearMidstate,
      chunkState: rustResult.chunkState,
    };
  } else {
    if (isCold) {
      return undefined;
    }
    // If Rust failed on a >=threshold delta with a small base ratio, fall back
    // to full buildIndex so #19341 large-delta fallback semantics stay uniform.
    if (rustDeltaEligible && baseSnapshotSize < deltaBytes * 16) {
      return undefined;
    }
    if (rustDeltaEligible) {
      acc = createDeltaAcc();
      collapsedBloomResolved = false;
      collapsedBloom = undefined;
      tooLargeError = undefined;
    }
    const deltaHasher = new TranscriptDeltaHasher(verifiedBase);
    const scanned = await forEachLineInRange(
      filePath,
      baseSnapshotSize,
      snapshotSize,
      maxLineBytes,
      processTrimmedLine,
      (chunk) => deltaHasher.update(chunk),
      signal,
    );
    if (tooLargeError) throw tooLargeError;
    if (acc.failedClosed || scanned.bytesRead !== deltaBytes) {
      return undefined;
    }
    lastByte = scanned.lastByte;
    finalizedHash = deltaHasher.finalize();
  }

  const snapshotStable = await verifySnapshotStable();
  const nextBloom = collapsedBloomResolved
    ? collapsedBloom
    : isCold
      ? buildProjectionUuidBloom(acc.deltaSeenUuids, acc.physicalRecordCount)
      : acc.bloom && encodeProjectionUuidBloom(acc.bloom)
        ? acc.bloom
        : undefined;
  const endsWithNewline = lastByte === 0x0a;
  const nextChunkDigest =
    finalizedHash.chunkState &&
    isValidPrefixChunkDigest(finalizedHash.chunkState, snapshotSize)
      ? toPrefixChunkDigest(finalizedHash.chunkState)
      : undefined;

  let nextAppendState: CompactProjectionAppendState | undefined;
  if (
    snapshotStable &&
    endsWithNewline &&
    (SHA256_HEX_RE.test(finalizedHash.prefixSha256) ||
      nextChunkDigest !== undefined)
  ) {
    nextAppendState = {
      endsWithNewline: true,
      prefixSha256: finalizedHash.prefixSha256,
      ...(finalizedHash.linearMidstate
        ? { linearMidstate: finalizedHash.linearMidstate }
        : {}),
      ...(finalizedHash.chunkState
        ? { chunkState: finalizedHash.chunkState }
        : {}),
      ...(nextChunkDigest ? { chunkDigest: nextChunkDigest } : {}),
      ...(nextBloom ? { uuidBloom: nextBloom } : {}),
    };
  }

  const resolvedStartTime = acc.rawStartTime ?? lastUpdated;
  const hasValidAnchor =
    acc.anchorLeaf !== undefined &&
    acc.baseLeaf.length > 0 &&
    acc.anchorDepth >= 1 &&
    acc.anchorDepth < acc.replayLength;
  const telemetryFilter = acc.telemetryTracker.finalize({
    hasValidAnchor,
    replayLength: acc.replayLength,
    physicalRecordCount: acc.physicalRecordCount,
  });
  const projection: CompactTurnHookProjection = {
    filePath,
    fileIdentity,
    snapshotSize,
    lastUpdated,
    startTime: resolvedStartTime,
    ...(acc.rawStartTime !== undefined
      ? { rawStartTime: acc.rawStartTime }
      : {}),
    leafUuid: acc.anchorLeaf ?? acc.baseLeaf,
    ...(hasValidAnchor
      ? {
          anchorBaseLeafUuid: acc.baseLeaf,
          anchorDepth: acc.anchorDepth,
        }
      : {}),
    sourceReadComplete: base?.sourceReadComplete ?? true,
    hasGaps: base?.hasGaps ?? false,
    hasManagedHeader: false,
    replayLength: acc.replayLength,
    physicalRecordCount: acc.physicalRecordCount,
    navigationTurns: acc.navigationTurns,
    ...(acc.currentPromptTurnIndex !== undefined
      ? { currentPromptTurnIndex: acc.currentPromptTurnIndex }
      : {}),
    ...(acc.currentRealtimeTurnIndex !== undefined
      ? { currentRealtimeTurnIndex: acc.currentRealtimeTurnIndex }
      : {}),
    turnPromptIds: acc.turnPromptIds,
    hookRecordsByPromptId: acc.hookRecordsByPromptId,
    ...(nextAppendState ? { appendState: nextAppendState } : {}),
    ...(telemetryFilter ? { telemetryFilter } : {}),
  };

  if (heapBudgets && createTooLargeError) {
    const estimatedBytes = estimateCompactProjectionBytes(projection);
    if (estimatedBytes > heapBudgets.maxIndexBuildBytes) {
      throw createTooLargeError(
        estimatedBytes,
        heapBudgets.maxIndexBuildBytes,
        heapBudgets.transientHeapPressure,
      );
    }
    const finalHeapGrowth = process.memoryUsage().heapUsed - buildHeapUsedStart;
    if (finalHeapGrowth > heapBudgets.maxHeapGrowthBytes) {
      throw createTooLargeError(
        finalHeapGrowth,
        heapBudgets.maxHeapGrowthBytes,
        true,
      );
    }
  }

  debugLogger.debug(
    `compact turn projection extended file=${filePath} baseSize=${baseSnapshotSize} snapshotSize=${snapshotSize} turns=${acc.navigationTurns.length} deltaBytes=${deltaBytes}`,
  );

  return projection;
}

// Cheap shape preflight for the cold compact attempt. The cold accumulator
// only admits a pure linear append (plus the supported metadata re-anchor
// chain), so a transcript that already breaks that invariant would otherwise
// pay a full native scan before failing closed and falling back to the dense
// build. Two bounded probes decline before spawning:
// 1. A bounded 256 KiB tail window replay: when the whole snapshot fits in the
//    window (start === 0), replay the cold leaf rules from index 0; when
//    start > 0, seed at the first non-reanchor conversation record (skipping
//    leading re-anchors whose pre-window base leaf is unknown) and replay the
//    rest of the window. This catches mid-window branches, final-record
//    branches, and unsupported tail re-anchor shapes without misreading
//    sibling re-anchors that share a pre-window base leaf.
// 2. A raw-byte scan of the whole snapshot for markers that always fail closed
//    anywhere in the file ("subtype":"rewind" and "forkedFrom":). Because
//    quotes inside JSON string values are backslash-escaped, neither literal
//    can match escaped text inside a message or tool output. The scan never
//    JSON.parses, exits on the first hit, and respects abort signals. Shapes
//    that also exercise Rust payload retention (side_task, deletedTelemetry*)
//    and marker-less deep divergences (duplicate UUIDs, corruption) continue
//    to fail closed mid-scan and abort the helper immediately.
const COLD_TAIL_PREFLIGHT_BYTES = 256 * 1024;
const COLD_FAIL_CLOSED_MARKERS = [
  Buffer.from('"subtype":"rewind"', 'utf8'),
  Buffer.from('"forkedFrom":', 'utf8'),
] as const;
const COLD_MARKER_MAX_OVERLAP =
  Math.max(...COLD_FAIL_CLOSED_MARKERS.map((m) => m.length)) - 1;
const COLD_MARKER_SCAN_CHUNK_BYTES = 4 * 1024 * 1024;

async function fillSnapshotWindow(
  handle: FileHandle,
  start: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  // A single read may legally return fewer bytes than requested (network /
  // FUSE-backed workspaces); a short read must shorten the window from the
  // front, never truncate its tail.
  while (filled < length) {
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      length - filled,
      start + filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

async function readSnapshotWindow(
  filePath: string,
  start: number,
  length: number,
): Promise<Buffer | undefined> {
  try {
    const handle = await open(filePath, 'r');
    try {
      return await fillSnapshotWindow(handle, start, length);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function coldTailSupportsCompact(
  filePath: string,
  snapshotSize: number,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (snapshotSize <= 0) return true;
  const start = Math.max(0, snapshotSize - COLD_TAIL_PREFLIGHT_BYTES);
  const window = await readSnapshotWindow(
    filePath,
    start,
    snapshotSize - start,
  );
  signal?.throwIfAborted();
  if (!window) return true;
  let text = window.toString('utf8');
  if (start > 0) {
    const firstNl = text.indexOf('\n');
    if (firstNl < 0) return true;
    text = text.slice(firstNl + 1);
  }
  const records: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (obj['type'] === 'system') {
          for (const field of TELEMETRY_DELETION_FIELDS) {
            const deletedIds = readDeletedTelemetryIds(
              obj as { type: string },
              field,
            );
            if (deletedIds && deletedIds.length > 0) {
              return false;
            }
          }
        }
        records.push(obj);
      }
    } catch {
      return true;
    }
  }
  let seenConv = false;
  let baseLeaf = '';
  let anchorLeaf: string | undefined;
  let replayStart = 0;
  if (start > 0) {
    let startIdx = -1;
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i] as unknown as ChatRecord;
      if (
        typeof rec.uuid === 'string' &&
        isTranscriptConversationRecord(rec) &&
        !isMetadataReanchorRecord(rec)
      ) {
        startIdx = i;
        break;
      }
    }
    if (startIdx < 0) return true;
    if (records[startIdx]!['parentUuid'] === null) {
      for (let i = 0; i < startIdx; i += 1) {
        const rec = records[i] as unknown as ChatRecord;
        if (
          typeof rec.uuid === 'string' &&
          isTranscriptConversationRecord(rec)
        ) {
          return false;
        }
      }
    }
    seenConv = true;
    baseLeaf = records[startIdx]!['uuid'] as string;
    replayStart = startIdx + 1;
  }
  for (let i = replayStart; i < records.length; i += 1) {
    const rec = records[i] as unknown as ChatRecord;
    if (typeof rec.uuid !== 'string' || !isTranscriptConversationRecord(rec)) {
      continue;
    }
    const parent = rec.parentUuid;
    if (!seenConv) {
      if (parent !== null) return false;
      if (isMetadataReanchorRecord(rec)) {
        anchorLeaf = rec.uuid;
      } else {
        baseLeaf = rec.uuid;
      }
      seenConv = true;
      continue;
    }
    if (isMetadataReanchorRecord(rec)) {
      if (baseLeaf.length > 0 && parent === baseLeaf) {
        anchorLeaf = rec.uuid;
      } else if (anchorLeaf !== undefined && parent === anchorLeaf) {
        anchorLeaf = rec.uuid;
      } else {
        return false;
      }
    } else if (baseLeaf.length > 0 && parent === baseLeaf) {
      baseLeaf = rec.uuid;
      anchorLeaf = undefined;
    } else if (anchorLeaf !== undefined && parent === anchorLeaf) {
      baseLeaf = rec.uuid;
      anchorLeaf = undefined;
    } else {
      return false;
    }
  }
  return true;
}

async function coldSnapshotHasFailClosedMarker(
  filePath: string,
  snapshotSize: number,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (snapshotSize <= 0) return false;
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch {
    return false;
  }
  try {
    const chunkCap = Math.min(COLD_MARKER_SCAN_CHUNK_BYTES, snapshotSize);
    const buffer = Buffer.allocUnsafe(chunkCap + COLD_MARKER_MAX_OVERLAP);
    let position = 0;
    let overlapLen = 0;
    while (position < snapshotSize) {
      signal?.throwIfAborted();
      const length = Math.min(chunkCap, snapshotSize - position);
      let filled = 0;
      while (filled < length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(
          buffer,
          overlapLen + filled,
          length - filled,
          position + filled,
        );
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      const total = overlapLen + filled;
      const searchBuf = buffer.subarray(0, total);
      for (const marker of COLD_FAIL_CLOSED_MARKERS) {
        if (searchBuf.includes(marker)) {
          debugLogger.debug(
            `compact cold preflight declined file=${filePath} reason=marker chunkOffset=${position}`,
          );
          return true;
        }
      }
      if (filled < length) break;
      position += filled;
      overlapLen = Math.min(total, COLD_MARKER_MAX_OVERLAP);
      if (overlapLen > 0) {
        buffer.copy(buffer, 0, total - overlapLen, total);
      }
    }
    return false;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  } finally {
    await handle.close();
  }
}

export async function resolveCompactTurnProjectionSnapshot(params: {
  sessionId: string;
  filePath: string;
  fileIdentity: PersistedTranscriptFileIdentity;
  snapshotSize: number;
  maxSnapshotBytes: number;
  lastUpdated: string;
  isFrozen: boolean;
  expectedLeafUuid?: string;
  runtimeBaseDir: string;
  allowPersistedIndexCache: boolean;
  maxLineBytes: number;
  signal?: AbortSignal;
  acquireBuildPermit: (signal?: AbortSignal) => Promise<() => void>;
  computeHeapBudgets: () => PersistedIndexHeapBudget;
  createTooLargeError: (
    measuredBytes: number,
    limitBytes: number,
    retryable: boolean,
  ) => Error;
  hasSnapshotSignature: (allowAppend: boolean) => Promise<boolean>;
  createSnapshotUnavailableError: () => Error;
  forEachLineInRange: (
    filePath: string,
    startOffset: number,
    snapshotSize: number,
    maxLineBytes: number,
    onLine: (text: string, offset: number, length: number) => boolean | void,
    onRawChunk: (chunk: Buffer) => void,
    signal?: AbortSignal,
  ) => Promise<{ bytesRead: number; lastByte: number }>;
  afterUnit: (bytes: number, signal?: AbortSignal) => Promise<void>;
  onProjectionBuildComplete: (
    startOffset: number,
    cold: boolean,
  ) => Promise<void>;
}): Promise<CompactTurnHookProjection | undefined> {
  const {
    sessionId,
    filePath,
    fileIdentity,
    snapshotSize,
    maxSnapshotBytes,
    lastUpdated,
    isFrozen,
    expectedLeafUuid,
    runtimeBaseDir,
    allowPersistedIndexCache,
    maxLineBytes,
    signal,
    acquireBuildPermit,
    computeHeapBudgets,
    createTooLargeError,
    hasSnapshotSignature,
    createSnapshotUnavailableError,
    forEachLineInRange,
    afterUnit,
    onProjectionBuildComplete,
  } = params;

  // Oversized snapshots must go through compaction or a read-only window,
  // even if a full projection is cached or could be extended.
  if (snapshotSize > maxSnapshotBytes) {
    emitTurnProjectionModeForTest({ filePath, mode: 'fallback', snapshotSize });
    return undefined;
  }

  const verifyFrozenMatch = (proj: CompactTurnHookProjection): void => {
    if (isFrozen && proj.leafUuid !== expectedLeafUuid) {
      throw createSnapshotUnavailableError();
    }
  };

  const memoryHit = getCachedTurnProjection({
    filePath,
    fileIdentity,
    snapshotSize,
    lastUpdated,
  });
  if (memoryHit && !memoryHit.hasManagedHeader) {
    if (!(await hasSnapshotSignature(true))) {
      throw createSnapshotUnavailableError();
    }
    verifyFrozenMatch(memoryHit);
    emitTurnProjectionModeForTest({
      filePath,
      mode: 'memory_hit',
      snapshotSize,
    });
    return memoryHit;
  }

  const warmBase = !isFrozen
    ? findExtendableTurnProjectionBase({ filePath, fileIdentity, snapshotSize })
    : undefined;
  const persistedMinBytes = getPersistedTranscriptIndexCacheMinBytes();
  const persistedDisabled = isPersistedTranscriptIndexCacheDisabled();
  const rustMinBytes = getRustTranscriptIndexMinBytes();
  const rustDisabled = isRustTranscriptIndexDisabled();
  const helperAvailable = hasPruneTranscriptHelper();
  const diskEligible =
    allowPersistedIndexCache &&
    snapshotSize >= persistedMinBytes &&
    !persistedDisabled;
  const coldMinSnapshotBytes = Math.max(rustMinBytes, persistedMinBytes);
  const coldNativeEligible =
    !rustDisabled && helperAvailable && snapshotSize >= coldMinSnapshotBytes;

  if (!warmBase && !diskEligible && !coldNativeEligible) {
    return undefined;
  }

  signal?.throwIfAborted();

  const snapshotKey = makeProjectionCacheKey(
    filePath,
    fileIdentity,
    snapshotSize,
    lastUpdated,
  );
  const flightKey = `${snapshotKey}\0${runtimeBaseDir}\0${allowPersistedIndexCache ? '1' : '0'}\0${isFrozen ? 'F' : 'L'}`;
  const fallbackMemoKey = `${flightKey}\0${warmBase ? warmBase.snapshotSize : -1}\0${persistedMinBytes}\0${rustMinBytes}\0${rustDisabled ? '1' : '0'}\0${persistedDisabled ? '1' : '0'}\0${helperAvailable ? '1' : '0'}`;

  if (hasTurnProjectionFallbackMemo(fallbackMemoKey)) {
    emitTurnProjectionModeForTest({
      filePath,
      mode: 'fallback',
      snapshotSize,
    });
    return undefined;
  }

  let task = getInFlightTurnProjection(flightKey);
  if (!task) {
    const owner: { task?: TurnProjectionFlightTask } = {};
    const clearIfOwned = () => {
      if (owner.task) {
        deleteInFlightTurnProjectionIfOwned(flightKey, owner.task);
      }
    };
    task = createSharedAbortableTask<CompactTurnHookProjection | undefined>(
      async (taskSignal) => {
        try {
          taskSignal.throwIfAborted();
          // Share the wait across callers without occupying a build permit.
          // Completion is only a hint: keep the usual cache and snapshot checks.
          if (diskEligible && !isFrozen && !warmBase) {
            await waitForTurnProjectionWarm(params, taskSignal);
          }
          const releasePermit = await acquireBuildPermit(taskSignal);
          try {
            taskSignal.throwIfAborted();
            const afterPermitHit = getCachedTurnProjection({
              filePath,
              fileIdentity,
              snapshotSize,
              lastUpdated,
            });
            if (afterPermitHit && !afterPermitHit.hasManagedHeader) {
              if (!(await hasSnapshotSignature(true))) {
                throw createSnapshotUnavailableError();
              }
              emitTurnProjectionModeForTest({
                filePath,
                mode: 'memory_hit',
                snapshotSize,
              });
              return afterPermitHit;
            }

            let base: CompactTurnHookProjection | undefined = !isFrozen
              ? findExtendableTurnProjectionBase({
                  filePath,
                  fileIdentity,
                  snapshotSize,
                })
              : undefined;

            if (diskEligible) {
              const lookup = await lookupPersistedTurnHookProjection({
                runtimeBaseDir,
                filePath,
                fileIdentity,
                snapshotSize,
                lastUpdated,
                ...(base ? { minPrefixSize: base.snapshotSize } : {}),
                heapBudget: computeHeapBudgets(),
                signal: taskSignal,
              });
              taskSignal.throwIfAborted();
              if (lookup.kind === 'budget_exceeded') {
                throw createTooLargeError(
                  lookup.measuredBytes,
                  lookup.limitBytes,
                  lookup.retryable,
                );
              }
              if (lookup.kind === 'exact') {
                if (!(await hasSnapshotSignature(true))) {
                  throw createSnapshotUnavailableError();
                }
                putCachedTurnProjection(lookup.projection);
                emitTurnProjectionModeForTest({
                  filePath,
                  mode: 'disk_hit',
                  snapshotSize,
                });
                return lookup.projection;
              }
              if (lookup.kind === 'prefix' && !isFrozen) {
                base = lookup.base;
              }
            }

            if (base && !isFrozen) {
              // Warm incremental extensions omit computeHeapBudgets/createTooLargeError
              // to preserve pre-PR availability under transient heap pressure; only
              // cold construction enforces the new heap/estimate ceilings below.
              const extended = await tryExtendCompactTurnHookProjection({
                sessionId,
                filePath,
                fileIdentity,
                snapshotSize,
                lastUpdated,
                base,
                maxLineBytes,
                forEachLineInRange,
                verifySnapshotStable: () => hasSnapshotSignature(false),
                afterUnit,
                signal: taskSignal,
              });
              if (extended) {
                await onProjectionBuildComplete(base.snapshotSize, false);
                if (!(await hasSnapshotSignature(true))) {
                  throw createSnapshotUnavailableError();
                }
                putCachedTurnProjection(extended);
                if (diskEligible) {
                  await persistTurnHookProjection({
                    runtimeBaseDir,
                    projection: extended,
                  });
                }
                emitTurnProjectionModeForTest({
                  filePath,
                  mode: 'incremental',
                  startOffset: base.snapshotSize,
                  snapshotSize,
                });
                return extended;
              }
            }

            if (
              !base &&
              coldNativeEligible &&
              (await coldTailSupportsCompact(
                filePath,
                snapshotSize,
                taskSignal,
              )) &&
              !(await coldSnapshotHasFailClosedMarker(
                filePath,
                snapshotSize,
                taskSignal,
              ))
            ) {
              const cold = await tryExtendCompactTurnHookProjection({
                sessionId,
                filePath,
                fileIdentity,
                snapshotSize,
                lastUpdated,
                maxLineBytes,
                forEachLineInRange,
                verifySnapshotStable: () => hasSnapshotSignature(false),
                afterUnit,
                computeHeapBudgets,
                createTooLargeError,
                signal: taskSignal,
              });
              if (cold) {
                await onProjectionBuildComplete(0, true);
                if (!(await hasSnapshotSignature(true))) {
                  throw createSnapshotUnavailableError();
                }
                putCachedTurnProjection(cold);
                if (diskEligible) {
                  await persistTurnHookProjection({
                    runtimeBaseDir,
                    projection: cold,
                  });
                }
                emitTurnProjectionModeForTest({
                  filePath,
                  mode: 'compact_cold',
                  startOffset: 0,
                  snapshotSize,
                });
                return cold;
              }
            }

            recordTurnProjectionFallbackMemo(snapshotKey, fallbackMemoKey);
            emitTurnProjectionModeForTest({
              filePath,
              mode: 'fallback',
              snapshotSize,
            });
            return undefined;
          } finally {
            releasePermit();
          }
        } finally {
          clearIfOwned();
        }
      },
      clearIfOwned,
    );
    owner.task = task;
    setInFlightTurnProjection(flightKey, task);
  }

  const resolved = await task.attach(signal);
  if (resolved) {
    verifyFrozenMatch(resolved);
  }
  return resolved;
}

export type CachedHookTurnAggregate = Pick<
  HookTurnPage,
  'executions' | 'summary' | 'coverage'
>;

export async function buildHookTurnAggregate(params: {
  sessionId: string;
  promptId: string;
  initialPartial: boolean;
  hasTurnPromptId: () => boolean;
  forEachRecord: (onRecord: (record: ChatRecord) => void) => Promise<void>;
  extraRecords?: readonly ChatRecord[];
}): Promise<CachedHookTurnAggregate | undefined> {
  const executionsById = new Map<string, HookExecutionEntry>();
  let partial = params.initialPartial;
  const collect = (record: ChatRecord): void => {
    const value = (record.systemPayload as UiTelemetryRecordPayload | undefined)
      ?.uiEvent;
    if (value?.['event.name'] !== 'hook_lifecycle') return;
    const event = parseHookLifecycle(value);
    if (
      !event ||
      event.sessionId !== params.sessionId ||
      event.promptId !== params.promptId
    ) {
      partial = true;
      return;
    }
    executionsById.set(
      event.executionId,
      mergeHookExecution(
        executionsById.get(event.executionId),
        event,
        'replay',
      ),
    );
  };
  await params.forEachRecord(collect);
  for (const record of params.extraRecords ?? []) collect(record);
  if (executionsById.size === 0 && !params.hasTurnPromptId()) {
    return undefined;
  }
  const entries = [...executionsById.values()].sort(
    (a, b) =>
      a.event.startedAt - b.event.startedAt ||
      a.event.executionId.localeCompare(b.event.executionId),
  );
  partial ||= entries.some(
    (entry) => entry.conflicted || entry.status === 'unknown',
  );
  return {
    executions: entries,
    summary: entries.length > 0 ? summarizeHookExecutions(entries) : null,
    coverage: partial
      ? 'partial'
      : entries.length > 0
        ? 'recorded'
        : 'unrecorded',
  };
}
