/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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

export interface ActiveMonthIncrementalState {
  filePath: string;
  stats: fs.Stats;
  timeZone: string;
  /** Byte offset right after the last complete '\n' folded into `monthTable`. */
  parsedBytes: number;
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
}): Promise<IncrementalRangeReadResult> {
  const {
    filePath,
    startByte,
    endByteInclusive,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
    isValidRecord,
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
          headAnchor = appendHeadAnchor(headAnchor, carry);
          rollingAnchor = appendRollingAnchor(rollingAnchor, carry);
          completeEndBytes += carry.length;
          carry = Buffer.alloc(0);
        }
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
    `token-usage-${month}.v${DISK_CACHE_VERSION}.json`,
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
    value['bytesRead'] > expected.stats.size ||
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

export function _getTokenUsageDiskCachePathForTest(
  runtimeBaseDir: string,
  month: string,
): string {
  return getCompletedMonthDiskCachePath(runtimeBaseDir, month);
}
