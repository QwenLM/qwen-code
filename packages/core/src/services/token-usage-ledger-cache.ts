/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { openNoFollow, openNoFollowWrite } from '../utils/no-follow-open.js';
import type {
  TokenUsageCompletedMonthCache,
  TokenUsageDailyByModel,
  TokenUsageDayModelTotals,
  TokenUsageRecord,
} from './tokenUsageService.js';

const debugLogger = createDebugLogger('TOKEN_USAGE');

const DISK_CACHE_VERSION = 1;
const DISK_CACHE_DIR_PARTS = ['cache', 'token-usage-months'] as const;
const DISK_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const HEAD_ANCHOR_BYTES = 128;
const TAIL_ANCHOR_BYTES = 256;
const MIN_ACTIVE_MONTH_CACHE_ENTRIES = 16;
const MAX_RUST_LEDGER_APPEND_RETRIES = 2;
const DEFAULT_RUST_APPEND_RETRY_MIN_BYTES = 4 * 1024 * 1024;
const DEFAULT_ACTIVE_CHECKPOINT_MIN_BYTES = 256 * 1024;
const ACTIVE_CHECKPOINT_DELTA_BYTES = 1024 * 1024;
const PREFIX_CRC_CHUNK_BYTES = 1024 * 1024;
const CRC32_HEX_RE = /^[0-9a-f]{8}$/;
const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DISK_CACHE_FILE_PREFIX = 'token-usage-';
const ACTIVE_CHECKPOINT_SUFFIX = `.active.v${DISK_CACHE_VERSION}.json`;

export interface MonthTableDiskBody {
  incompleteEvidence: boolean;
  validCount: number;
  days: CompletedMonthDiskDay[];
  executionRecords?: TokenUsageRecord[];
  latestDay?: string;
  latestDayRecords?: TokenUsageRecord[];
}

export interface ActiveMonthPrefixCrcState {
  /** CRC32 hex digests of each full `PREFIX_CRC_CHUNK_BYTES` chunk in the prefix. */
  chunkCrcs: string[];
  /** Incremental CRC32 of bytes after the last full chunk up to `hashedBytes`. */
  tailCrc: number;
  /** Committed prefix length covered by `chunkCrcs` + `tailCrc`. */
  hashedBytes: number;
}

export interface ActiveMonthIncrementalState {
  filePath: string;
  stats: fs.Stats;
  timeZone: string;
  /** Byte offset right after the last complete '\n' folded into `monthTable`. */
  parsedBytes: number;
  /** Last `parsedBytes` written to the on-disk active-month checkpoint. */
  persistedBytes?: number;
  prefixCrc: ActiveMonthPrefixCrcState;
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
  monthTable: TokenUsageDailyByModel;
  /** True when any terminated line in `[0 .. parsedBytes)` had invalid records. */
  dropped: boolean;
}

export interface CompletedMonthDiskDayModel {
  model: string;
  totals: TokenUsageDayModelTotals;
  sessionIds: string[];
  unidentifiedSessionIds?: string[];
}

export interface CompletedMonthDiskDay {
  day: string;
  models: CompletedMonthDiskDayModel[];
}

export interface CompletedMonthDiskSummary {
  version: typeof DISK_CACHE_VERSION;
  month: string;
  filePath: string;
  timeZone: string;
  dev: string;
  ino: string;
  size: number;
  mtimeMs: number;
  bytesRead: number;
  dropped: boolean;
  incompleteEvidence: boolean;
  validCount: number;
  days: CompletedMonthDiskDay[];
  executionRecords?: TokenUsageRecord[];
  latestDay?: string;
  latestDayRecords?: TokenUsageRecord[];
}

export interface ActiveMonthDiskCheckpoint {
  version: typeof DISK_CACHE_VERSION;
  month: string;
  filePath: string;
  timeZone: string;
  dev: string;
  ino: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  parsedBytes: number;
  headAnchorHex: string;
  tailAnchorOffset: number;
  tailAnchorHex: string;
  prefixChunkCrcs: string[];
  prefixTailCrc: string;
  dropped: boolean;
  incompleteEvidence: boolean;
  validCount: number;
  days: CompletedMonthDiskDay[];
  executionRecords?: TokenUsageRecord[];
  latestDay?: string;
  latestDayRecords?: TokenUsageRecord[];
}

export interface IncrementalRangeReadResult {
  committedRecords: TokenUsageRecord[];
  trailingRecords: TokenUsageRecord[];
  committedDropped: boolean;
  trailingDropped: boolean;
  completeEndBytes: number;
  bytesReadTotal: number;
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
}

const activeMonthCaches = new WeakMap<
  TokenUsageCompletedMonthCache,
  Map<string, ActiveMonthIncrementalState>
>();

export function getActiveMonthCache(
  cache: TokenUsageCompletedMonthCache,
): Map<string, ActiveMonthIncrementalState> {
  let map = activeMonthCaches.get(cache);
  if (!map) {
    map = new Map();
    activeMonthCaches.set(cache, map);
  }
  return map;
}

export function clearActiveMonthCache(
  cache: TokenUsageCompletedMonthCache,
): void {
  activeMonthCaches.get(cache)?.clear();
}

export function pruneActiveMonthCache(
  cache: TokenUsageCompletedMonthCache,
  maxEntries: number,
): void {
  const map = activeMonthCaches.get(cache);
  if (!map) return;
  if (maxEntries <= 0) {
    map.clear();
    return;
  }
  const limit = Math.max(MIN_ACTIVE_MONTH_CACHE_ENTRIES, maxEntries);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function getCurrentLocalTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function isTokenUsageDiskCacheDisabled(): boolean {
  return /^(1|true)$/i.test(
    process.env['QWEN_DISABLE_USAGE_SUMMARY_CACHE']?.trim() ?? '',
  );
}

export function canReuseActiveMonthUnchanged(
  state: ActiveMonthIncrementalState,
  stats: fs.Stats,
  timeZone: string,
): boolean {
  return (
    state.timeZone === timeZone &&
    stats.ino !== 0 &&
    state.stats.dev === stats.dev &&
    state.stats.ino === stats.ino &&
    state.stats.size === stats.size &&
    state.stats.mtimeMs === stats.mtimeMs &&
    state.stats.ctimeMs === stats.ctimeMs &&
    state.parsedBytes === stats.size
  );
}

export function canResumeActiveMonthIncrementally(
  state: ActiveMonthIncrementalState,
  stats: fs.Stats,
  timeZone: string,
): boolean {
  if (
    state.timeZone !== timeZone ||
    stats.ino === 0 ||
    state.stats.dev !== stats.dev ||
    state.stats.ino !== stats.ino ||
    stats.size < state.parsedBytes ||
    stats.mtimeMs < state.stats.mtimeMs
  ) {
    return false;
  }
  if (
    stats.size === state.stats.size &&
    (stats.mtimeMs !== state.stats.mtimeMs ||
      stats.ctimeMs !== state.stats.ctimeMs)
  ) {
    return false;
  }
  return stats.size > state.parsedBytes;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Value(data: Buffer, value = 0): number {
  const nativeCrc32 = zlib.crc32 as
    | ((input: Buffer, seed?: number) => number)
    | undefined;
  if (typeof nativeCrc32 === 'function') {
    return nativeCrc32(data, value) >>> 0;
  }
  let crc = (value ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = (CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function crc32Hex(value: number): string {
  return value.toString(16).padStart(8, '0');
}

export function createEmptyActiveMonthPrefixCrc(): ActiveMonthPrefixCrcState {
  return { chunkCrcs: [], tailCrc: 0, hashedBytes: 0 };
}

export function cloneActiveMonthPrefixCrc(
  state: ActiveMonthPrefixCrcState,
): ActiveMonthPrefixCrcState {
  return {
    chunkCrcs: [...state.chunkCrcs],
    tailCrc: state.tailCrc,
    hashedBytes: state.hashedBytes,
  };
}

export function appendActiveMonthPrefixCrcBytes(
  state: ActiveMonthPrefixCrcState,
  bytes: Buffer,
): void {
  let offset = 0;
  let inChunk = state.hashedBytes % PREFIX_CRC_CHUNK_BYTES;
  let tailCrc = state.tailCrc;
  while (offset < bytes.length) {
    const take = Math.min(
      bytes.length - offset,
      PREFIX_CRC_CHUNK_BYTES - inChunk,
    );
    tailCrc = crc32Value(bytes.subarray(offset, offset + take), tailCrc);
    offset += take;
    inChunk += take;
    state.hashedBytes += take;
    if (inChunk === PREFIX_CRC_CHUNK_BYTES) {
      state.chunkCrcs.push(crc32Hex(tailCrc));
      tailCrc = 0;
      inChunk = 0;
    }
  }
  state.tailCrc = tailCrc;
}

export async function computeActiveMonthPrefixCrcFromFile(
  filePath: string,
  endOffset: number,
): Promise<ActiveMonthPrefixCrcState | undefined> {
  if (endOffset < 0) return undefined;
  if (endOffset === 0) return createEmptyActiveMonthPrefixCrc();
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const state = createEmptyActiveMonthPrefixCrc();
    const buf = Buffer.allocUnsafe(PREFIX_CRC_CHUNK_BYTES);
    let offset = 0;
    while (offset < endOffset) {
      const chunkLen = Math.min(PREFIX_CRC_CHUNK_BYTES, endOffset - offset);
      let got = 0;
      while (got < chunkLen) {
        const { bytesRead } = await handle.read(
          buf,
          got,
          chunkLen - got,
          offset + got,
        );
        if (!bytesRead) return undefined;
        got += bytesRead;
      }
      appendActiveMonthPrefixCrcBytes(state, buf.subarray(0, chunkLen));
      offset += chunkLen;
    }
    return state;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {
      // Best-effort close.
    });
  }
}

export async function computeStableActiveMonthPrefixCrcFromFile(
  filePath: string,
  expectedStats: fs.Stats,
): Promise<ActiveMonthPrefixCrcState | undefined> {
  const sameFileStats = (left: fs.Stats, right: fs.Stats): boolean =>
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
  const before = await fs.promises.stat(filePath).catch(() => undefined);
  if (!before || !sameFileStats(before, expectedStats)) return undefined;
  const state = await computeActiveMonthPrefixCrcFromFile(
    filePath,
    expectedStats.size,
  );
  if (!state) return undefined;
  const after = await fs.promises.stat(filePath).catch(() => undefined);
  return after && sameFileStats(before, after) ? state : undefined;
}

async function verifyActiveMonthPrefixCrcs(
  filePath: string,
  chunkCrcs: readonly string[],
  tailCrcHex: string,
  parsedBytes: number,
): Promise<boolean> {
  const expectedFullChunks = Math.floor(parsedBytes / PREFIX_CRC_CHUNK_BYTES);
  if (chunkCrcs.length !== expectedFullChunks) return false;
  const tailLength = parsedBytes - expectedFullChunks * PREFIX_CRC_CHUNK_BYTES;
  if (tailLength === 0 ? tailCrcHex !== '' : !CRC32_HEX_RE.test(tailCrcHex)) {
    return false;
  }
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(PREFIX_CRC_CHUNK_BYTES);
    let offset = 0;
    for (const expectedCrc of chunkCrcs) {
      let got = 0;
      while (got < PREFIX_CRC_CHUNK_BYTES) {
        const { bytesRead } = await handle.read(
          buf,
          got,
          PREFIX_CRC_CHUNK_BYTES - got,
          offset + got,
        );
        if (!bytesRead) return false;
        got += bytesRead;
      }
      if (crc32Hex(crc32Value(buf)) !== expectedCrc) return false;
      offset += PREFIX_CRC_CHUNK_BYTES;
    }
    if (tailLength > 0) {
      let got = 0;
      while (got < tailLength) {
        const { bytesRead } = await handle.read(
          buf,
          got,
          tailLength - got,
          offset + got,
        );
        if (!bytesRead) return false;
        got += bytesRead;
      }
      if (crc32Hex(crc32Value(buf.subarray(0, tailLength))) !== tailCrcHex) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {
      // Best-effort close.
    });
  }
}

export async function verifyActiveMonthPrefixCrcState(
  filePath: string,
  state: ActiveMonthPrefixCrcState,
  parsedBytes: number,
): Promise<boolean> {
  if (state.hashedBytes !== parsedBytes) return false;
  const expectedFullChunks = Math.floor(parsedBytes / PREFIX_CRC_CHUNK_BYTES);
  if (state.chunkCrcs.length !== expectedFullChunks) return false;
  const tailLength = parsedBytes - expectedFullChunks * PREFIX_CRC_CHUNK_BYTES;
  const tailHex = tailLength === 0 ? '' : crc32Hex(state.tailCrc);
  return verifyActiveMonthPrefixCrcs(
    filePath,
    state.chunkCrcs,
    tailHex,
    parsedBytes,
  );
}

async function readExactRange(
  handle: fs.promises.FileHandle,
  offset: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await handle.read(
      buf,
      got,
      length - got,
      offset + got,
    );
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got === length ? buf : Buffer.from(buf.subarray(0, got));
}

export async function readFileAnchors(
  filePath: string,
  endOffset: number,
): Promise<{
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
  endsWithNewline: boolean;
}> {
  if (endOffset <= 0) {
    return {
      headAnchorBytes: Buffer.alloc(0),
      tailAnchorOffset: 0,
      tailAnchorBytes: Buffer.alloc(0),
      endsWithNewline: true,
    };
  }
  const headLen = Math.min(endOffset, HEAD_ANCHOR_BYTES);
  const tailStart = Math.max(0, endOffset - TAIL_ANCHOR_BYTES);
  const tailLen = endOffset - tailStart;
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const head = await readExactRange(handle, 0, headLen);
    const tail =
      tailStart === 0 && tailLen === headLen
        ? Buffer.from(head)
        : await readExactRange(handle, tailStart, tailLen);
    return {
      headAnchorBytes: head,
      tailAnchorOffset: tailStart,
      tailAnchorBytes: tail,
      endsWithNewline:
        tail.length === tailLen && tail[tail.length - 1] === 0x0a,
    };
  } finally {
    await handle.close();
  }
}

export async function verifyFileAnchors(
  filePath: string,
  headAnchorBytes: Buffer,
  tailAnchorOffset: number,
  tailAnchorBytes: Buffer,
): Promise<boolean> {
  if (headAnchorBytes.length === 0 && tailAnchorBytes.length === 0) {
    return true;
  }
  const handle = await fs.promises.open(filePath, 'r');
  try {
    if (headAnchorBytes.length > 0) {
      const actualHead = await readExactRange(
        handle,
        0,
        headAnchorBytes.length,
      );
      if (
        actualHead.length !== headAnchorBytes.length ||
        !actualHead.equals(headAnchorBytes)
      ) {
        return false;
      }
    }
    if (tailAnchorBytes.length > 0) {
      const actualTail = await readExactRange(
        handle,
        tailAnchorOffset,
        tailAnchorBytes.length,
      );
      if (
        actualTail.length !== tailAnchorBytes.length ||
        !actualTail.equals(tailAnchorBytes)
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

function appendHeadAnchor(previous: Buffer, chunk: Buffer): Buffer {
  if (previous.length >= HEAD_ANCHOR_BYTES || chunk.length === 0) {
    return previous;
  }
  const remaining = HEAD_ANCHOR_BYTES - previous.length;
  const take = chunk.subarray(0, Math.min(chunk.length, remaining));
  return previous.length === 0
    ? Buffer.from(take)
    : Buffer.concat([previous, take]);
}

function appendRollingAnchor(previous: Buffer, chunk: Buffer): Buffer {
  if (chunk.length >= TAIL_ANCHOR_BYTES) {
    return Buffer.from(chunk.subarray(chunk.length - TAIL_ANCHOR_BYTES));
  }
  const combined =
    previous.length === 0 ? chunk : Buffer.concat([previous, chunk]);
  if (combined.length <= TAIL_ANCHOR_BYTES) {
    return Buffer.from(combined);
  }
  return Buffer.from(combined.subarray(combined.length - TAIL_ANCHOR_BYTES));
}

/**
 * Streams `[startByte .. endByteInclusive]` via `fs.createReadStream`.
 * Lines terminated by `0x0a` are committed; an unterminated trailing fragment
 * is returned separately without advancing `completeEndBytes`.
 */
export async function readTokenUsageByteRange(options: {
  filePath: string;
  startByte: number;
  endByteInclusive: number;
  initialHeadAnchorBytes?: Buffer;
  initialTailAnchorBytes?: Buffer;
  isValidRecord: (value: unknown) => value is TokenUsageRecord;
  onCommittedBytes?: (bytes: Buffer) => void;
}): Promise<IncrementalRangeReadResult> {
  const {
    filePath,
    startByte,
    endByteInclusive,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
    isValidRecord,
    onCommittedBytes,
  } = options;

  let headAnchor: Buffer =
    initialHeadAnchorBytes && initialHeadAnchorBytes.length > 0
      ? Buffer.from(initialHeadAnchorBytes)
      : Buffer.alloc(0);
  let rollingAnchor: Buffer =
    initialTailAnchorBytes && initialTailAnchorBytes.length > 0
      ? Buffer.from(initialTailAnchorBytes)
      : Buffer.alloc(0);

  if (endByteInclusive < startByte) {
    return {
      committedRecords: [],
      trailingRecords: [],
      committedDropped: false,
      trailingDropped: false,
      completeEndBytes: startByte,
      bytesReadTotal: 0,
      headAnchorBytes: headAnchor,
      tailAnchorOffset: Math.max(0, startByte - rollingAnchor.length),
      tailAnchorBytes: rollingAnchor,
    };
  }

  const fileStream = fs.createReadStream(filePath, {
    start: startByte,
    end: endByteInclusive,
  });

  const committedRecords: TokenUsageRecord[] = [];
  const trailingRecords: TokenUsageRecord[] = [];
  let committedDropped = false;
  let trailingDropped = false;
  let carry: Buffer = Buffer.alloc(0);
  let completeEndBytes = startByte;
  let payloadBytesConsumed = 0;

  const parseLine = (rawLine: string, target: TokenUsageRecord[]): boolean => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return false;
    const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
      trimmed,
      filePath,
    );
    let hadInvalid = !parsed.complete;
    for (const record of parsed.records) {
      if (!isValidRecord(record)) {
        hadInvalid = true;
        continue;
      }
      target.push(record);
    }
    return hadInvalid;
  };

  try {
    for await (const rawChunk of fileStream) {
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk as string, 'utf8');
      payloadBytesConsumed += chunk.length;
      let lineStart = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== 0x0a) continue;
        const segmentWithNl = chunk.subarray(lineStart, i + 1);
        const segmentNoNl = chunk.subarray(lineStart, i);
        const fullLineBuf =
          carry.length > 0 ? Buffer.concat([carry, segmentNoNl]) : segmentNoNl;
        if (carry.length > 0) {
          onCommittedBytes?.(carry);
          headAnchor = appendHeadAnchor(headAnchor, carry);
          rollingAnchor = appendRollingAnchor(rollingAnchor, carry);
          completeEndBytes += carry.length;
          carry = Buffer.alloc(0);
        }
        onCommittedBytes?.(segmentWithNl);
        headAnchor = appendHeadAnchor(headAnchor, segmentWithNl);
        rollingAnchor = appendRollingAnchor(rollingAnchor, segmentWithNl);
        completeEndBytes += segmentWithNl.length;
        if (parseLine(fullLineBuf.toString('utf8'), committedRecords)) {
          committedDropped = true;
        }
        lineStart = i + 1;
      }
      if (lineStart < chunk.length) {
        const rest = chunk.subarray(lineStart);
        carry =
          carry.length > 0 ? Buffer.concat([carry, rest]) : Buffer.from(rest);
      }
    }
  } finally {
    fileStream.destroy();
  }

  if (carry.length > 0) {
    if (parseLine(carry.toString('utf8'), trailingRecords)) {
      trailingDropped = true;
    }
  }

  if (committedDropped || trailingDropped) {
    debugLogger.warn(`Dropped invalid record(s) from ${filePath}`);
  }

  return {
    committedRecords,
    trailingRecords,
    committedDropped,
    trailingDropped,
    completeEndBytes,
    bytesReadTotal: payloadBytesConsumed,
    headAnchorBytes: headAnchor,
    tailAnchorOffset: Math.max(0, completeEndBytes - rollingAnchor.length),
    tailAnchorBytes: rollingAnchor,
  };
}

function getCompletedMonthDiskCachePath(
  runtimeBaseDir: string,
  month: string,
): string {
  return path.resolve(
    runtimeBaseDir,
    ...DISK_CACHE_DIR_PARTS,
    `${DISK_CACHE_FILE_PREFIX}${month}.v${DISK_CACHE_VERSION}.json`,
  );
}

function activeMonthDiskCheckpointPath(dir: string, month: string): string {
  return path.join(
    dir,
    `${DISK_CACHE_FILE_PREFIX}${month}${ACTIVE_CHECKPOINT_SUFFIX}`,
  );
}

function resolveSafeDiskCacheDir(
  runtimeBaseDir: string,
  create: boolean,
): string {
  let dir = fs.realpathSync(runtimeBaseDir);
  for (const part of DISK_CACHE_DIR_PARTS) {
    dir = path.join(dir, part);
    if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    const st = fs.lstatSync(dir);
    if (
      !st.isDirectory() ||
      fs.realpathSync(dir) !== dir ||
      (process.getuid &&
        (st.uid !== process.getuid() || (st.mode & 0o022) !== 0))
    ) {
      throw new Error('Unsafe token-usage disk cache directory');
    }
  }
  return dir;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isNonNegNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((item) => typeof item === 'string');
const isSafeModelName = (v: unknown): v is string =>
  typeof v === 'string' &&
  !Object.hasOwn(Object.prototype, v) &&
  v !== 'prototype';

function isValidDayModelTotals(v: unknown): v is TokenUsageDayModelTotals {
  return (
    isObj(v) &&
    isNonNegInt(v['requests']) &&
    isNonNegNum(v['inputTokens']) &&
    isNonNegNum(v['outputTokens']) &&
    isNonNegNum(v['cachedTokens']) &&
    isNonNegNum(v['thoughtsTokens']) &&
    isNonNegNum(v['totalTokens']) &&
    isNonNegNum(v['apiDurationMs'])
  );
}

function isValidMonthDay(v: unknown, month: string): v is string {
  if (
    typeof v !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
    v.slice(0, 7) !== month
  ) {
    return false;
  }
  const year = Number(v.slice(0, 4));
  const monthNum = Number(v.slice(5, 7));
  const day = Number(v.slice(8, 10));
  if (monthNum < 1 || monthNum > 12 || day < 1) {
    return false;
  }
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    isLeap ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return day <= daysInMonth[monthNum - 1]!;
}

function isValidDiskSummaryBody(
  value: Record<string, unknown>,
  expected: {
    month: string;
    maxEvidenceRecords: number;
    isValidRecord: (v: unknown) => v is TokenUsageRecord;
  },
): boolean {
  if (
    typeof value['dropped'] !== 'boolean' ||
    typeof value['incompleteEvidence'] !== 'boolean' ||
    !isNonNegInt(value['validCount']) ||
    !Array.isArray(value['days'])
  ) {
    return false;
  }

  if (
    !value['incompleteEvidence'] &&
    value['validCount'] > expected.maxEvidenceRecords
  ) {
    return false;
  }
  if (value['incompleteEvidence'] && value['executionRecords'] !== undefined) {
    return false;
  }

  const seenDays = new Set<string>();
  for (const dayEntry of value['days']) {
    if (
      !isObj(dayEntry) ||
      !isValidMonthDay(dayEntry['day'], expected.month) ||
      seenDays.has(dayEntry['day']) ||
      !Array.isArray(dayEntry['models'])
    ) {
      return false;
    }
    seenDays.add(dayEntry['day']);
    const seenModels = new Set<string>();
    for (const modelEntry of dayEntry['models']) {
      if (
        !isObj(modelEntry) ||
        !isSafeModelName(modelEntry['model']) ||
        seenModels.has(modelEntry['model']) ||
        !isValidDayModelTotals(modelEntry['totals']) ||
        !isStringArray(modelEntry['sessionIds']) ||
        (modelEntry['unidentifiedSessionIds'] !== undefined &&
          !isStringArray(modelEntry['unidentifiedSessionIds']))
      ) {
        return false;
      }
      seenModels.add(modelEntry['model']);
    }
  }

  if (value['executionRecords'] !== undefined) {
    if (
      !Array.isArray(value['executionRecords']) ||
      value['executionRecords'].length > expected.maxEvidenceRecords ||
      !value['executionRecords'].every(
        (rec) =>
          expected.isValidRecord(rec) &&
          typeof rec.executionId === 'string' &&
          rec.executionId.length > 0 &&
          isValidMonthDay(rec.localDate, expected.month),
      )
    ) {
      return false;
    }
  }
  if (
    value['latestDay'] !== undefined &&
    !isValidMonthDay(value['latestDay'], expected.month)
  ) {
    return false;
  }
  if (value['latestDayRecords'] !== undefined) {
    if (
      value['latestDay'] === undefined ||
      !Array.isArray(value['latestDayRecords']) ||
      value['latestDayRecords'].length > expected.maxEvidenceRecords ||
      !value['latestDayRecords'].every(
        (rec) =>
          expected.isValidRecord(rec) && rec.localDate === value['latestDay'],
      )
    ) {
      return false;
    }
  }
  return true;
}

function isValidDiskSummary(
  value: unknown,
  expected: {
    month: string;
    filePath: string;
    timeZone: string;
    stats: fs.Stats;
    maxEvidenceRecords: number;
    isValidRecord: (v: unknown) => v is TokenUsageRecord;
  },
): value is CompletedMonthDiskSummary {
  if (!isObj(value)) return false;
  if (
    value['version'] !== DISK_CACHE_VERSION ||
    value['month'] !== expected.month ||
    value['filePath'] !== expected.filePath ||
    value['timeZone'] !== expected.timeZone ||
    value['dev'] !== String(expected.stats.dev) ||
    value['ino'] !== String(expected.stats.ino) ||
    value['size'] !== expected.stats.size ||
    value['mtimeMs'] !== expected.stats.mtimeMs ||
    !isNonNegInt(value['bytesRead']) ||
    value['bytesRead'] > expected.stats.size
  ) {
    return false;
  }
  return isValidDiskSummaryBody(value, expected);
}

const HEX_EVEN_RE = /^(?:[0-9a-f]{2})*$/;

function isValidActiveCheckpoint(
  value: unknown,
  expected: {
    month: string;
    filePath: string;
    timeZone: string;
    stats: fs.Stats;
    maxEvidenceRecords: number;
    isValidRecord: (v: unknown) => v is TokenUsageRecord;
  },
): value is ActiveMonthDiskCheckpoint {
  if (!isObj(value)) return false;
  if (
    value['version'] !== DISK_CACHE_VERSION ||
    value['month'] !== expected.month ||
    value['filePath'] !== expected.filePath ||
    value['timeZone'] !== expected.timeZone ||
    value['dev'] !== String(expected.stats.dev) ||
    value['ino'] !== String(expected.stats.ino) ||
    !isNonNegInt(value['size']) ||
    !isNonNegNum(value['mtimeMs']) ||
    !isNonNegNum(value['ctimeMs']) ||
    !isNonNegInt(value['parsedBytes']) ||
    value['parsedBytes'] > value['size'] ||
    value['parsedBytes'] > expected.stats.size ||
    expected.stats.mtimeMs < value['mtimeMs'] ||
    (expected.stats.size === value['size'] &&
      (expected.stats.mtimeMs !== value['mtimeMs'] ||
        expected.stats.ctimeMs !== value['ctimeMs'])) ||
    typeof value['headAnchorHex'] !== 'string' ||
    !HEX_EVEN_RE.test(value['headAnchorHex']) ||
    typeof value['tailAnchorHex'] !== 'string' ||
    !HEX_EVEN_RE.test(value['tailAnchorHex']) ||
    !isNonNegInt(value['tailAnchorOffset'])
  ) {
    return false;
  }
  const parsedBytes = value['parsedBytes'];
  const expectedHeadLen = Math.min(parsedBytes, HEAD_ANCHOR_BYTES);
  const expectedTailLen = Math.min(parsedBytes, TAIL_ANCHOR_BYTES);
  if (
    value['headAnchorHex'].length !== expectedHeadLen * 2 ||
    value['tailAnchorHex'].length !== expectedTailLen * 2 ||
    value['tailAnchorOffset'] !== parsedBytes - expectedTailLen
  ) {
    return false;
  }
  const expectedFullChunks = Math.floor(parsedBytes / PREFIX_CRC_CHUNK_BYTES);
  const tailLength = parsedBytes - expectedFullChunks * PREFIX_CRC_CHUNK_BYTES;
  const chunkCrcs = value['prefixChunkCrcs'];
  if (
    !Array.isArray(chunkCrcs) ||
    chunkCrcs.length !== expectedFullChunks ||
    !chunkCrcs.every(
      (crc) => typeof crc === 'string' && CRC32_HEX_RE.test(crc),
    ) ||
    typeof value['prefixTailCrc'] !== 'string' ||
    (tailLength === 0
      ? value['prefixTailCrc'] !== ''
      : !CRC32_HEX_RE.test(value['prefixTailCrc']))
  ) {
    return false;
  }
  return isValidDiskSummaryBody(value, expected);
}

async function discardUnmovedCacheFile(
  target: string,
  stat: fs.BigIntStats,
): Promise<void> {
  try {
    const current = await fs.promises.lstat(target, { bigint: true });
    if (
      current.dev === stat.dev &&
      current.ino === stat.ino &&
      current.isFile() &&
      current.size === stat.size &&
      current.mtimeNs === stat.mtimeNs
    ) {
      await fs.promises.unlink(target);
    }
  } catch {
    // Best-effort cleanup of corrupt cache files.
  }
}

export async function readCompletedMonthDiskSummary(options: {
  runtimeBaseDir: string;
  month: string;
  filePath: string;
  stats: fs.Stats;
  timeZone: string;
  maxEvidenceRecords: number;
  isValidRecord: (value: unknown) => value is TokenUsageRecord;
}): Promise<CompletedMonthDiskSummary | undefined> {
  if (isTokenUsageDiskCacheDisabled() || options.stats.ino === 0) {
    return undefined;
  }
  let handle: fs.promises.FileHandle | undefined;
  let target: string | undefined;
  let cacheStat: fs.BigIntStats | undefined;
  try {
    const dir = resolveSafeDiskCacheDir(options.runtimeBaseDir, false);
    target = path.join(
      dir,
      `token-usage-${options.month}.v${DISK_CACHE_VERSION}.json`,
    );
    handle = await openNoFollow(target, { nonBlocking: true });
    cacheStat = await handle.stat({ bigint: true });
    if (
      !cacheStat.isFile() ||
      cacheStat.nlink !== 1n ||
      (process.getuid &&
        (cacheStat.uid !== BigInt(process.getuid()) ||
          (cacheStat.mode & 0o077n) !== 0n))
    ) {
      return undefined;
    }
    const size = Number(cacheStat.size);
    if (size === 0 || size > DISK_CACHE_MAX_BYTES) {
      await discardUnmovedCacheFile(target, cacheStat);
      return undefined;
    }
    const raw = await handle.readFile({ encoding: 'utf8' });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await discardUnmovedCacheFile(target, cacheStat);
      return undefined;
    }
    if (
      !isValidDiskSummary(parsed, {
        month: options.month,
        filePath: options.filePath,
        timeZone: options.timeZone,
        stats: options.stats,
        maxEvidenceRecords: options.maxEvidenceRecords,
        isValidRecord: options.isValidRecord,
      })
    ) {
      return undefined;
    }
    return parsed;
  } catch (error) {
    // A missing cache file (ENOENT) is the normal cold-start path; any other
    // failure (e.g. an unsafe cache directory) is persistent and worth a trace
    // so a never-hitting disk summary is diagnosable. Still fall back to a full
    // scan by returning undefined.
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      debugLogger.debug(
        `Failed to read completed-month token-usage cache for ${options.month}: ${error}`,
      );
    }
    return undefined;
  } finally {
    await handle?.close().catch(() => {
      // Best-effort close.
    });
  }
}

export async function writeCompletedMonthDiskSummary(options: {
  runtimeBaseDir: string;
  summary: CompletedMonthDiskSummary;
  sourceStats: fs.Stats;
}): Promise<boolean> {
  if (isTokenUsageDiskCacheDisabled() || options.sourceStats.ino === 0) {
    return false;
  }
  let tmpPath: string | undefined;
  try {
    // Refuse to persist if the source ledger mutated while being scanned.
    const current = await fs.promises.stat(options.summary.filePath);
    if (
      current.dev !== options.sourceStats.dev ||
      current.ino !== options.sourceStats.ino ||
      current.size !== options.sourceStats.size ||
      current.mtimeMs !== options.sourceStats.mtimeMs
    ) {
      return false;
    }
    const payload = Buffer.from(JSON.stringify(options.summary), 'utf8');
    if (payload.length > DISK_CACHE_MAX_BYTES) {
      return false;
    }
    const dir = resolveSafeDiskCacheDir(options.runtimeBaseDir, true);
    const target = path.join(
      dir,
      `token-usage-${options.summary.month}.v${DISK_CACHE_VERSION}.json`,
    );
    const prior = fs.lstatSync(target, { throwIfNoEntry: false });
    if (prior && !prior.isFile()) return false;
    const candidate = path.join(
      dir,
      `token-usage-${options.summary.month}.v${DISK_CACHE_VERSION}.tmp.${randomUUID()}`,
    );
    const handle = await openNoFollowWrite(candidate, {
      access: 'write',
      createExclusive: true,
      mode: 0o600,
      nonBlocking: true,
    });
    tmpPath = candidate;
    try {
      let offset = 0;
      while (offset < payload.length) {
        const { bytesWritten } = await handle.write(
          payload,
          offset,
          payload.length - offset,
        );
        if (!bytesWritten) {
          throw new Error('Token-usage month cache write made no progress');
        }
        offset += bytesWritten;
      }
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmpPath, target);
    tmpPath = undefined;
    return true;
  } catch (error) {
    debugLogger.debug(
      `Failed to write completed-month token-usage cache for ${options.summary.month}: ${error}`,
    );
    if (tmpPath) {
      await fs.promises.unlink(tmpPath).catch(() => {
        // Best-effort cleanup.
      });
    }
    return false;
  }
}

export async function readActiveMonthDiskCheckpoint(options: {
  runtimeBaseDir: string;
  month: string;
  filePath: string;
  stats: fs.Stats;
  timeZone: string;
  maxEvidenceRecords: number;
  isValidRecord: (value: unknown) => value is TokenUsageRecord;
}): Promise<
  | {
      checkpoint: ActiveMonthDiskCheckpoint;
      headAnchorBytes: Buffer;
      tailAnchorBytes: Buffer;
    }
  | undefined
> {
  if (isTokenUsageDiskCacheDisabled() || options.stats.ino === 0) {
    return undefined;
  }
  let handle: fs.promises.FileHandle | undefined;
  let target: string | undefined;
  let cacheStat: fs.BigIntStats | undefined;
  try {
    const dir = resolveSafeDiskCacheDir(options.runtimeBaseDir, false);
    target = activeMonthDiskCheckpointPath(dir, options.month);
    handle = await openNoFollow(target, { nonBlocking: true });
    cacheStat = await handle.stat({ bigint: true });
    if (
      !cacheStat.isFile() ||
      cacheStat.nlink !== 1n ||
      (process.getuid &&
        (cacheStat.uid !== BigInt(process.getuid()) ||
          (cacheStat.mode & 0o077n) !== 0n))
    ) {
      return undefined;
    }
    const size = Number(cacheStat.size);
    if (size === 0 || size > DISK_CACHE_MAX_BYTES) {
      await discardUnmovedCacheFile(target, cacheStat);
      return undefined;
    }
    const raw = await handle.readFile({ encoding: 'utf8' });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await discardUnmovedCacheFile(target, cacheStat);
      return undefined;
    }
    if (
      !isValidActiveCheckpoint(parsed, {
        month: options.month,
        filePath: options.filePath,
        timeZone: options.timeZone,
        stats: options.stats,
        maxEvidenceRecords: options.maxEvidenceRecords,
        isValidRecord: options.isValidRecord,
      })
    ) {
      return undefined;
    }
    const headAnchorBytes = Buffer.from(parsed.headAnchorHex, 'hex');
    const tailAnchorBytes = Buffer.from(parsed.tailAnchorHex, 'hex');
    const anchorsValid = await verifyFileAnchors(
      options.filePath,
      headAnchorBytes,
      parsed.tailAnchorOffset,
      tailAnchorBytes,
    );
    if (!anchorsValid) {
      return undefined;
    }
    const exactUnchanged =
      options.stats.size === parsed.size &&
      options.stats.mtimeMs === parsed.mtimeMs &&
      options.stats.ctimeMs === parsed.ctimeMs;
    if (
      !exactUnchanged &&
      !(await verifyActiveMonthPrefixCrcs(
        options.filePath,
        parsed.prefixChunkCrcs,
        parsed.prefixTailCrc,
        parsed.parsedBytes,
      ))
    ) {
      return undefined;
    }
    return {
      checkpoint: parsed,
      headAnchorBytes,
      tailAnchorBytes,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      debugLogger.debug(
        `Failed to read active-month token-usage checkpoint for ${options.month}: ${error}`,
      );
    }
    return undefined;
  } finally {
    await handle?.close().catch(() => {
      // Best-effort close.
    });
  }
}

export async function writeActiveMonthDiskCheckpoint(options: {
  runtimeBaseDir: string;
  checkpoint: ActiveMonthDiskCheckpoint;
  sourceStats: fs.Stats;
}): Promise<boolean> {
  if (
    isTokenUsageDiskCacheDisabled() ||
    options.sourceStats.ino === 0 ||
    options.checkpoint.parsedBytes <= 0
  ) {
    return false;
  }
  let tmpPath: string | undefined;
  try {
    // Active ledgers are append-only: concurrent appends past `parsedBytes`
    // keep the committed `[0 .. parsedBytes)` prefix valid as long as file
    // identity and prefix length still match.
    const current = await fs.promises.stat(options.checkpoint.filePath);
    if (
      current.dev !== options.sourceStats.dev ||
      current.ino !== options.sourceStats.ino ||
      current.size < options.checkpoint.parsedBytes ||
      current.mtimeMs < options.sourceStats.mtimeMs ||
      (current.size === options.sourceStats.size &&
        (current.mtimeMs !== options.sourceStats.mtimeMs ||
          current.ctimeMs !== options.sourceStats.ctimeMs))
    ) {
      return false;
    }
    const payload = Buffer.from(JSON.stringify(options.checkpoint), 'utf8');
    if (payload.length > DISK_CACHE_MAX_BYTES) {
      return false;
    }
    const dir = resolveSafeDiskCacheDir(options.runtimeBaseDir, true);
    const target = activeMonthDiskCheckpointPath(dir, options.checkpoint.month);
    const prior = fs.lstatSync(target, { throwIfNoEntry: false });
    if (prior && !prior.isFile()) return false;
    const candidate = path.join(
      dir,
      `token-usage-${options.checkpoint.month}.active.v${DISK_CACHE_VERSION}.tmp.${randomUUID()}`,
    );
    const handle = await openNoFollowWrite(candidate, {
      access: 'write',
      createExclusive: true,
      mode: 0o600,
      nonBlocking: true,
    });
    tmpPath = candidate;
    try {
      let offset = 0;
      while (offset < payload.length) {
        const { bytesWritten } = await handle.write(
          payload,
          offset,
          payload.length - offset,
        );
        if (!bytesWritten) {
          throw new Error(
            'Active token-usage month checkpoint write made no progress',
          );
        }
        offset += bytesWritten;
      }
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmpPath, target);
    tmpPath = undefined;
    return true;
  } catch (error) {
    debugLogger.debug(
      `Failed to write active-month token-usage checkpoint for ${options.checkpoint.month}: ${error}`,
    );
    if (tmpPath) {
      await fs.promises.unlink(tmpPath).catch(() => {
        // Best-effort cleanup.
      });
    }
    return false;
  }
}

function getRustLedgerAppendRetryMinBytes(): number {
  const raw = process.env['QWEN_TOKEN_LEDGER_APPEND_RETRY_MIN_BYTES'];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_RUST_APPEND_RETRY_MIN_BYTES;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_RUST_APPEND_RETRY_MIN_BYTES;
}

function getActiveMonthDiskCheckpointMinBytes(): number {
  const raw = process.env['QWEN_TOKEN_LEDGER_ACTIVE_CHECKPOINT_MIN_BYTES'];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_ACTIVE_CHECKPOINT_MIN_BYTES;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_ACTIVE_CHECKPOINT_MIN_BYTES;
}

export function commitActiveMonthState(
  activeCache: Map<string, ActiveMonthIncrementalState>,
  filePath: string,
  timeZone: string,
  candidate: ActiveMonthIncrementalState,
): void {
  const concurrent = activeCache.get(filePath);
  const concurrentIsNewerSameFile =
    concurrent !== undefined &&
    concurrent.timeZone === timeZone &&
    concurrent.stats.dev === candidate.stats.dev &&
    concurrent.stats.ino === candidate.stats.ino &&
    concurrent.parsedBytes > candidate.parsedBytes;
  if (!concurrentIsNewerSameFile) {
    activeCache.delete(filePath);
    activeCache.set(filePath, candidate);
  }
}

export function hydrateActiveMonthCheckpointState(
  loaded: {
    checkpoint: ActiveMonthDiskCheckpoint;
    headAnchorBytes: Buffer;
    tailAnchorBytes: Buffer;
  },
  currentStats: fs.Stats,
  monthTable: TokenUsageDailyByModel,
): ActiveMonthIncrementalState {
  const { checkpoint, headAnchorBytes, tailAnchorBytes } = loaded;
  const checkpointStats = {
    ...currentStats,
    size: checkpoint.size,
    mtimeMs: checkpoint.mtimeMs,
    ctimeMs: checkpoint.ctimeMs,
  } as fs.Stats;
  return {
    filePath: checkpoint.filePath,
    stats: checkpointStats,
    timeZone: checkpoint.timeZone,
    parsedBytes: checkpoint.parsedBytes,
    persistedBytes: checkpoint.parsedBytes,
    prefixCrc: {
      chunkCrcs: [...checkpoint.prefixChunkCrcs],
      tailCrc: checkpoint.prefixTailCrc
        ? parseInt(checkpoint.prefixTailCrc, 16) >>> 0
        : 0,
      hashedBytes: checkpoint.parsedBytes,
    },
    headAnchorBytes,
    tailAnchorOffset: checkpoint.tailAnchorOffset,
    tailAnchorBytes,
    monthTable,
    dropped: checkpoint.dropped,
  };
}

export async function maybePersistActiveMonthDiskCheckpoint(options: {
  runtimeBaseDir: string;
  month: string;
  state: ActiveMonthIncrementalState;
  effectiveStats: fs.Stats;
  bytesRead: number;
  serializeBody: (monthTable: TokenUsageDailyByModel) => MonthTableDiskBody;
}): Promise<void> {
  const {
    runtimeBaseDir,
    month,
    state,
    effectiveStats,
    bytesRead,
    serializeBody,
  } = options;
  const checkpointBytes = state.parsedBytes;
  if (
    isTokenUsageDiskCacheDisabled() ||
    effectiveStats.ino === 0 ||
    bytesRead !== effectiveStats.size ||
    checkpointBytes <= 0 ||
    checkpointBytes < getActiveMonthDiskCheckpointMinBytes() ||
    (state.persistedBytes !== undefined &&
      checkpointBytes - state.persistedBytes < ACTIVE_CHECKPOINT_DELTA_BYTES)
  ) {
    return;
  }
  if (
    state.prefixCrc.hashedBytes !== checkpointBytes ||
    state.prefixCrc.chunkCrcs.length !==
      Math.floor(checkpointBytes / PREFIX_CRC_CHUNK_BYTES)
  ) {
    return;
  }
  const tailLength = checkpointBytes % PREFIX_CRC_CHUNK_BYTES;
  const checkpoint: ActiveMonthDiskCheckpoint = {
    version: DISK_CACHE_VERSION,
    month,
    filePath: state.filePath,
    timeZone: state.timeZone,
    dev: String(state.stats.dev),
    ino: String(state.stats.ino),
    size: state.stats.size,
    mtimeMs: state.stats.mtimeMs,
    ctimeMs: state.stats.ctimeMs,
    parsedBytes: state.parsedBytes,
    headAnchorHex: state.headAnchorBytes.toString('hex'),
    tailAnchorOffset: state.tailAnchorOffset,
    tailAnchorHex: state.tailAnchorBytes.toString('hex'),
    prefixChunkCrcs: [...state.prefixCrc.chunkCrcs],
    prefixTailCrc: tailLength === 0 ? '' : crc32Hex(state.prefixCrc.tailCrc),
    dropped: state.dropped,
    ...serializeBody(state.monthTable),
  };
  const wrote = await writeActiveMonthDiskCheckpoint({
    runtimeBaseDir,
    checkpoint,
    sourceStats: effectiveStats,
  });
  if (
    wrote &&
    (state.persistedBytes === undefined ||
      checkpointBytes > state.persistedBytes)
  ) {
    state.persistedBytes = checkpointBytes;
  }
}

export async function aggregateMonthWithRustRetry<
  TResult,
  TExtra = undefined,
>(options: {
  filePath: string;
  stats: fs.Stats;
  requireTrailingNewline: boolean;
  aggregate: (sizeBytes: number) => Promise<TResult | null>;
  validate?: (stats: fs.Stats) => Promise<TExtra | undefined>;
}): Promise<{
  result: TResult | null;
  effectiveStats: fs.Stats;
  anchors?: Awaited<ReturnType<typeof readFileAnchors>>;
  extra?: TExtra;
}> {
  let effectiveStats = options.stats;
  const maxAttempts =
    effectiveStats.size >= getRustLedgerAppendRetryMinBytes()
      ? 1 + MAX_RUST_LEDGER_APPEND_RETRIES
      : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let anchors: Awaited<ReturnType<typeof readFileAnchors>> | undefined;
    if (options.requireTrailingNewline) {
      anchors = await readFileAnchors(options.filePath, effectiveStats.size);
      if (!anchors.endsWithNewline) {
        return { result: null, effectiveStats };
      }
    }
    const result = await options.aggregate(effectiveStats.size);
    if (result === null) {
      return { result: null, effectiveStats };
    }
    const postStats = await fs.promises.stat(options.filePath);
    if (
      postStats.size === effectiveStats.size &&
      postStats.dev === effectiveStats.dev &&
      postStats.ino === effectiveStats.ino &&
      postStats.mtimeMs === effectiveStats.mtimeMs
    ) {
      if (!options.validate) {
        return { result, effectiveStats, anchors };
      }
      const extra = await options.validate(effectiveStats);
      if (extra !== undefined) {
        return { result, effectiveStats, anchors, extra };
      }
      const afterValidationStats = await fs.promises.stat(options.filePath);
      if (
        afterValidationStats.dev === effectiveStats.dev &&
        afterValidationStats.ino === effectiveStats.ino &&
        afterValidationStats.size > effectiveStats.size
      ) {
        effectiveStats = afterValidationStats;
        continue;
      }
      return { result: null, effectiveStats: afterValidationStats };
    }
    if (
      postStats.dev === effectiveStats.dev &&
      postStats.ino === effectiveStats.ino &&
      postStats.size > effectiveStats.size
    ) {
      effectiveStats = postStats;
      continue;
    }
    return { result: null, effectiveStats: postStats };
  }
  return { result: null, effectiveStats };
}

export async function pruneStaleActiveMonthDiskCheckpoints(
  runtimeBaseDir: string,
  currentMonth: string,
): Promise<void> {
  if (isTokenUsageDiskCacheDisabled()) {
    return;
  }
  let dir: string;
  try {
    dir = resolveSafeDiskCacheDir(runtimeBaseDir, false);
  } catch {
    return;
  }
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (
      !entry.startsWith(DISK_CACHE_FILE_PREFIX) ||
      !entry.endsWith(ACTIVE_CHECKPOINT_SUFFIX)
    ) {
      continue;
    }
    const month = entry.slice(
      DISK_CACHE_FILE_PREFIX.length,
      -ACTIVE_CHECKPOINT_SUFFIX.length,
    );
    if (!MONTH_KEY_RE.test(month) || month >= currentMonth) continue;
    await fs.promises.unlink(path.join(dir, entry)).catch(() => {
      // Best-effort rollover cleanup.
    });
  }
}

export function _getTokenUsageDiskCachePathForTest(
  runtimeBaseDir: string,
  month: string,
): string {
  return getCompletedMonthDiskCachePath(runtimeBaseDir, month);
}

export function _getActiveMonthDiskCheckpointPathForTest(
  runtimeBaseDir: string,
  month: string,
): string {
  return activeMonthDiskCheckpointPath(
    resolveSafeDiskCacheDir(runtimeBaseDir, false),
    month,
  );
}
