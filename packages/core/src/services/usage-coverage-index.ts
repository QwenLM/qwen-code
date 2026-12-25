/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

const debugLogger = createDebugLogger('USAGE_HISTORY');

const MAX_CACHED_COVERAGE_FILES = 16;
const DEFAULT_MAX_CACHED_COVERAGE_KEYS = 200_000;
const DEFAULT_MAX_CACHED_COVERAGE_WINDOWS = 200_000;
// Folding scans each key's windows per record; cap a single key so one
// long-lived session cannot drive quadratic CPU work before the global budget trips.
const MAX_WINDOWS_PER_KEY = 4096;
const HEAD_ANCHOR_BYTES = 128;
const TAIL_ANCHOR_BYTES = 256;
const CHUNK_BYTES = 256 * 1024;
const ASYNC_YIELD_SLICE_MS = 8;
const MAX_CATCHUP_ROUNDS = 3;

function getNonblockReadFlags(): number {
  return (fs.constants?.O_RDONLY ?? 0) | (fs.constants?.O_NONBLOCK ?? 0);
}

let maxCachedCoverageKeys = DEFAULT_MAX_CACHED_COVERAGE_KEYS;
let maxCachedCoverageWindows = DEFAULT_MAX_CACHED_COVERAGE_WINDOWS;

export interface UsageCoverageIndexStats {
  exactHits: number;
  incrementalReads: number;
  fullRebuilds: number;
  streamingFallbackScans: number;
  coalescedWaits: number;
}

const stats: UsageCoverageIndexStats = {
  exactHits: 0,
  incrementalReads: 0,
  fullRebuilds: 0,
  streamingFallbackScans: 0,
  coalescedWaits: 0,
};

interface CoverageWindow {
  startTime: number;
  timestamp: number;
}

interface CoverageEntry {
  legacy: boolean;
  windows: CoverageWindow[];
}

interface ProjectedCoverageRecord {
  sessionId: string;
  project: string | null | undefined;
  legacy: boolean;
  startTime: number;
  timestamp: number;
}

type CoverageBySession = Map<
  string,
  Map<string | null | undefined, CoverageEntry>
>;

interface CoverageIndexCacheEntry {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  /** Byte offset immediately after the last '\n' folded into `committedBySession`. */
  parsedBytes: number;
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
  committedBySession: CoverageBySession;
  keyCount: number;
  windowCount: number;
  trailingRecords: ProjectedCoverageRecord[];
}

type AsyncEnsureResult =
  | { kind: 'missing' }
  | { kind: 'cached'; entry: CoverageIndexCacheEntry }
  | { kind: 'oversized' };

const coverageCache = new Map<string, CoverageIndexCacheEntry>();
const inFlightCoverageLoads = new Map<string, Promise<AsyncEnsureResult>>();

export function resetUsageCoverageIndexCacheForTesting(): void {
  coverageCache.clear();
  inFlightCoverageLoads.clear();
  maxCachedCoverageKeys = DEFAULT_MAX_CACHED_COVERAGE_KEYS;
  maxCachedCoverageWindows = DEFAULT_MAX_CACHED_COVERAGE_WINDOWS;
  stats.exactHits = 0;
  stats.incrementalReads = 0;
  stats.fullRebuilds = 0;
  stats.streamingFallbackScans = 0;
  stats.coalescedWaits = 0;
}

export function setUsageCoverageIndexLimitsForTesting(overrides?: {
  maxKeys?: number;
  maxWindows?: number;
}): void {
  maxCachedCoverageKeys =
    overrides?.maxKeys ?? DEFAULT_MAX_CACHED_COVERAGE_KEYS;
  maxCachedCoverageWindows =
    overrides?.maxWindows ?? DEFAULT_MAX_CACHED_COVERAGE_WINDOWS;
}

export function getUsageCoverageIndexStatsForTesting(): Readonly<UsageCoverageIndexStats> {
  return { ...stats };
}

/**
 * A run can replace a transcript only when its window covers the entire
 * transcript. Ordinary cumulative records retain their legacy authority.
 */
export function isTranscriptAlreadyCovered(
  existing: UsageSummaryRecord,
  rebuilt: UsageSummaryRecord,
): boolean {
  if (
    existing.sessionId !== rebuilt.sessionId ||
    existing.project !== rebuilt.project
  )
    return false;
  if (existing.runScoped !== true && existing.transcriptRebuild !== true)
    return true;
  return (
    existing.startTime <= rebuilt.startTime &&
    existing.timestamp >= rebuilt.timestamp
  );
}

function fileStamp(st: fs.BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function projectCoverageRecord(
  record: UsageSummaryRecord,
): ProjectedCoverageRecord | undefined {
  const project = record.project as unknown;
  if (
    typeof record.sessionId !== 'string' ||
    (project !== undefined && project !== null && typeof project !== 'string')
  ) {
    return undefined;
  }
  const legacy = record.runScoped !== true && record.transcriptRebuild !== true;
  if (legacy) {
    return {
      sessionId: record.sessionId,
      project: record.project,
      legacy: true,
      startTime: 0,
      timestamp: 0,
    };
  }
  if (
    typeof record.startTime !== 'number' ||
    typeof record.timestamp !== 'number' ||
    Number.isNaN(record.startTime) ||
    Number.isNaN(record.timestamp)
  ) {
    return undefined;
  }
  return {
    sessionId: record.sessionId,
    project: record.project,
    legacy: false,
    startTime: record.startTime,
    timestamp: record.timestamp,
  };
}

interface FoldResult {
  addedKey: number;
  windowDelta: number;
}

function foldProjectedRecord(
  bySession: CoverageBySession,
  projected: ProjectedCoverageRecord,
): FoldResult {
  let byProject = bySession.get(projected.sessionId);
  if (!byProject) {
    byProject = new Map();
    bySession.set(projected.sessionId, byProject);
  }
  let entry = byProject.get(projected.project);
  let addedKey = 0;
  if (!entry) {
    entry = { legacy: false, windows: [] };
    byProject.set(projected.project, entry);
    addedKey = 1;
  }
  if (entry.legacy) return { addedKey, windowDelta: 0 };
  if (projected.legacy) {
    const windowDelta = -entry.windows.length;
    entry.legacy = true;
    entry.windows.length = 0;
    return { addedKey, windowDelta };
  }
  const { startTime, timestamp } = projected;
  for (const w of entry.windows) {
    if (w.startTime <= startTime && w.timestamp >= timestamp) {
      return { addedKey, windowDelta: 0 };
    }
  }
  let write = 0;
  for (let i = 0; i < entry.windows.length; i++) {
    const w = entry.windows[i]!;
    if (!(startTime <= w.startTime && timestamp >= w.timestamp)) {
      entry.windows[write++] = w;
    }
  }
  const removed = entry.windows.length - write;
  entry.windows.length = write;
  entry.windows.push({ startTime, timestamp });
  if (entry.windows.length > MAX_WINDOWS_PER_KEY) {
    return { addedKey, windowDelta: maxCachedCoverageWindows + 1 };
  }
  return { addedKey, windowDelta: 1 - removed };
}

function isAuthoritativeLegacyCoveredByIndex(
  entry: Pick<
    CoverageIndexCacheEntry,
    'committedBySession' | 'trailingRecords'
  >,
  sessionId: string,
  project: string | null | undefined,
): boolean {
  if (entry.committedBySession.get(sessionId)?.get(project)?.legacy) {
    return true;
  }
  return entry.trailingRecords.some(
    (rec) =>
      rec.legacy && rec.sessionId === sessionId && rec.project === project,
  );
}

function isCoveredByIndex(
  entry: Pick<
    CoverageIndexCacheEntry,
    'committedBySession' | 'trailingRecords'
  >,
  target: UsageSummaryRecord,
): boolean {
  const cov = entry.committedBySession
    .get(target.sessionId)
    ?.get(target.project);
  if (cov) {
    if (cov.legacy) return true;
    for (const w of cov.windows) {
      if (w.startTime <= target.startTime && w.timestamp >= target.timestamp) {
        return true;
      }
    }
  }
  for (const rec of entry.trailingRecords) {
    if (rec.sessionId !== target.sessionId || rec.project !== target.project) {
      continue;
    }
    if (rec.legacy) return true;
    if (
      rec.startTime <= target.startTime &&
      rec.timestamp >= target.timestamp
    ) {
      return true;
    }
  }
  return false;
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

function readExactSync(
  fd: number,
  offset: number,
  length: number,
): Buffer | undefined {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const bytesRead = fs.readSync(fd, buf, got, length - got, offset + got);
    if (!bytesRead) return undefined;
    got += bytesRead;
  }
  return buf;
}

function verifyAnchorsSync(
  fd: number,
  headAnchorBytes: Buffer,
  tailAnchorOffset: number,
  tailAnchorBytes: Buffer,
): boolean {
  if (headAnchorBytes.length > 0) {
    const head = readExactSync(fd, 0, headAnchorBytes.length);
    if (!head || !head.equals(headAnchorBytes)) return false;
  }
  if (tailAnchorBytes.length > 0) {
    const tail = readExactSync(fd, tailAnchorOffset, tailAnchorBytes.length);
    if (!tail || !tail.equals(tailAnchorBytes)) return false;
  }
  return true;
}

async function readExactAsync(
  handle: fs.promises.FileHandle,
  offset: number,
  length: number,
): Promise<Buffer | undefined> {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await handle.read(
      buf,
      got,
      length - got,
      offset + got,
    );
    if (!bytesRead) return undefined;
    got += bytesRead;
  }
  return buf;
}

async function verifyAnchorsAsync(
  handle: fs.promises.FileHandle,
  headAnchorBytes: Buffer,
  tailAnchorOffset: number,
  tailAnchorBytes: Buffer,
): Promise<boolean> {
  if (headAnchorBytes.length > 0) {
    const head = await readExactAsync(handle, 0, headAnchorBytes.length);
    if (!head || !head.equals(headAnchorBytes)) return false;
  }
  if (tailAnchorBytes.length > 0) {
    const tail = await readExactAsync(
      handle,
      tailAnchorOffset,
      tailAnchorBytes.length,
    );
    if (!tail || !tail.equals(tailAnchorBytes)) return false;
  }
  return true;
}

function parseLineToProjected(
  rawLine: string,
  key: string,
  sink: (projected: ProjectedCoverageRecord) => void,
): void {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  for (const row of jsonl.parseLineTolerantWithIntegrity<UsageSummaryRecord>(
    trimmed,
    key,
  ).records) {
    const projected = projectCoverageRecord(row);
    if (projected) sink(projected);
  }
}

interface RangeScanOutcome {
  completeEndBytes: number;
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
  trailingRecords: ProjectedCoverageRecord[];
  oversized: boolean;
}

interface RangeScanState {
  headAnchor: Buffer;
  rollingAnchor: Buffer;
  carry: Buffer;
  completeEndBytes: number;
  oversized: boolean;
}

function createRangeScanState(
  startByte: number,
  initialHeadAnchor?: Buffer,
  initialTailAnchor?: Buffer,
): RangeScanState {
  return {
    headAnchor:
      initialHeadAnchor && initialHeadAnchor.length > 0
        ? Buffer.from(initialHeadAnchor)
        : Buffer.alloc(0),
    rollingAnchor:
      initialTailAnchor && initialTailAnchor.length > 0
        ? Buffer.from(initialTailAnchor)
        : Buffer.alloc(0),
    carry: Buffer.alloc(0),
    completeEndBytes: startByte,
    oversized: false,
  };
}

function buildRangeScanOutcome(
  state: RangeScanState,
  trailingRecords: ProjectedCoverageRecord[],
  oversized: boolean,
): RangeScanOutcome {
  return {
    completeEndBytes: state.completeEndBytes,
    headAnchorBytes: state.headAnchor,
    tailAnchorOffset: Math.max(
      0,
      state.completeEndBytes - state.rollingAnchor.length,
    ),
    tailAnchorBytes: state.rollingAnchor,
    trailingRecords,
    oversized,
  };
}

function consumeRangeLine(
  state: RangeScanState,
  chunk: Buffer,
  lineStart: number,
  nlIndex: number,
  key: string,
  onCommitted: (projected: ProjectedCoverageRecord) => boolean,
): boolean {
  const segWithNl = chunk.subarray(lineStart, nlIndex + 1);
  const segNoNl = chunk.subarray(lineStart, nlIndex);
  const fullLineBuf =
    state.carry.length > 0 ? Buffer.concat([state.carry, segNoNl]) : segNoNl;
  if (state.carry.length > 0) {
    state.headAnchor = appendHeadAnchor(state.headAnchor, state.carry);
    state.rollingAnchor = appendRollingAnchor(state.rollingAnchor, state.carry);
    state.completeEndBytes += state.carry.length;
    state.carry = Buffer.alloc(0);
  }
  state.headAnchor = appendHeadAnchor(state.headAnchor, segWithNl);
  state.rollingAnchor = appendRollingAnchor(state.rollingAnchor, segWithNl);
  state.completeEndBytes += segWithNl.length;
  parseLineToProjected(fullLineBuf.toString('utf8'), key, (projected) => {
    if (!state.oversized && !onCommitted(projected)) {
      state.oversized = true;
    }
  });
  return state.oversized;
}

function appendCarrySlice(
  carry: Buffer,
  chunk: Buffer,
  lineStart: number,
): Buffer {
  if (lineStart >= chunk.length) return carry;
  // Copy out of the reused chunk buffer so the next read cannot overwrite carry.
  const rest = Buffer.from(chunk.subarray(lineStart));
  return carry.length > 0 ? Buffer.concat([carry, rest]) : rest;
}

function finalizeRangeScan(
  state: RangeScanState,
  key: string,
  onTrailing?: (projected: ProjectedCoverageRecord) => boolean,
): RangeScanOutcome {
  const trailingRecords: ProjectedCoverageRecord[] = [];
  if (state.carry.length > 0) {
    parseLineToProjected(state.carry.toString('utf8'), key, (projected) => {
      if (state.oversized) return;
      if (onTrailing && !onTrailing(projected)) {
        state.oversized = true;
        return;
      }
      trailingRecords.push(projected);
      if (trailingRecords.length > maxCachedCoverageKeys) {
        state.oversized = true;
      }
    });
    if (state.oversized) {
      return buildRangeScanOutcome(state, [], true);
    }
  }
  return buildRangeScanOutcome(state, trailingRecords, false);
}

function scanRangeSync(options: {
  fd: number;
  key: string;
  startByte: number;
  endByteInclusive: number;
  initialHeadAnchor?: Buffer;
  initialTailAnchor?: Buffer;
  onCommitted: (projected: ProjectedCoverageRecord) => boolean;
  onTrailing?: (projected: ProjectedCoverageRecord) => boolean;
}): RangeScanOutcome {
  const { fd, key, startByte, endByteInclusive, onCommitted, onTrailing } =
    options;
  const state = createRangeScanState(
    startByte,
    options.initialHeadAnchor,
    options.initialTailAnchor,
  );
  if (endByteInclusive < startByte) {
    return buildRangeScanOutcome(state, [], false);
  }

  const chunkBuf = Buffer.allocUnsafe(
    Math.min(CHUNK_BYTES, endByteInclusive - startByte + 1),
  );
  let offset = startByte;

  while (offset <= endByteInclusive) {
    const want = Math.min(chunkBuf.length, endByteInclusive - offset + 1);
    const bytesRead = fs.readSync(fd, chunkBuf, 0, want, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
    const chunk = chunkBuf.subarray(0, bytesRead);
    let lineStart = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0x0a) continue;
      if (consumeRangeLine(state, chunk, lineStart, i, key, onCommitted)) {
        return buildRangeScanOutcome(state, [], true);
      }
      lineStart = i + 1;
    }
    state.carry = appendCarrySlice(state.carry, chunk, lineStart);
  }

  return finalizeRangeScan(state, key, onTrailing);
}

async function scanRangeAsync(options: {
  handle: fs.promises.FileHandle;
  key: string;
  startByte: number;
  endByteInclusive: number;
  initialHeadAnchor?: Buffer;
  initialTailAnchor?: Buffer;
  onCommitted: (projected: ProjectedCoverageRecord) => boolean;
  onTrailing?: (projected: ProjectedCoverageRecord) => boolean;
}): Promise<RangeScanOutcome> {
  const { handle, key, startByte, endByteInclusive, onCommitted, onTrailing } =
    options;
  const state = createRangeScanState(
    startByte,
    options.initialHeadAnchor,
    options.initialTailAnchor,
  );
  if (endByteInclusive < startByte) {
    return buildRangeScanOutcome(state, [], false);
  }

  const chunkBuf = Buffer.allocUnsafe(
    Math.min(CHUNK_BYTES, endByteInclusive - startByte + 1),
  );
  let offset = startByte;
  let sliceStart = performance.now();

  while (offset <= endByteInclusive) {
    const want = Math.min(chunkBuf.length, endByteInclusive - offset + 1);
    const { bytesRead } = await handle.read(chunkBuf, 0, want, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
    const chunk = chunkBuf.subarray(0, bytesRead);
    let lineStart = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0x0a) continue;
      if (consumeRangeLine(state, chunk, lineStart, i, key, onCommitted)) {
        return buildRangeScanOutcome(state, [], true);
      }
      lineStart = i + 1;
      if (performance.now() - sliceStart >= ASYNC_YIELD_SLICE_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }
    state.carry = appendCarrySlice(state.carry, chunk, lineStart);
  }

  return finalizeRangeScan(state, key, onTrailing);
}

function lineMatchesPredicate(
  rawLine: string,
  key: string,
  predicate: (row: UsageSummaryRecord) => boolean,
): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return false;
  return jsonl
    .parseLineTolerantWithIntegrity<UsageSummaryRecord>(trimmed, key)
    .records.some(predicate);
}

function lineCoversTarget(
  rawLine: string,
  key: string,
  target: UsageSummaryRecord,
): boolean {
  return lineMatchesPredicate(rawLine, key, (row) =>
    isTranscriptAlreadyCovered(row, target),
  );
}

function streamingMatchSync(
  fd: number,
  key: string,
  target: UsageSummaryRecord,
  size: number,
): boolean {
  stats.streamingFallbackScans++;
  if (size <= 0) return false;
  const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size));
  let offset = 0;
  let carry: Buffer = Buffer.alloc(0);
  while (offset < size) {
    const want = Math.min(chunkBuf.length, size - offset);
    const bytesRead = fs.readSync(fd, chunkBuf, 0, want, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
    const chunk = chunkBuf.subarray(0, bytesRead);
    let lineStart = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0x0a) continue;
      const segNoNl = chunk.subarray(lineStart, i);
      const fullLineBuf =
        carry.length > 0 ? Buffer.concat([carry, segNoNl]) : segNoNl;
      carry = Buffer.alloc(0);
      if (lineCoversTarget(fullLineBuf.toString('utf8'), key, target)) {
        return true;
      }
      lineStart = i + 1;
    }
    carry = appendCarrySlice(carry, chunk, lineStart);
  }
  return (
    carry.length > 0 && lineCoversTarget(carry.toString('utf8'), key, target)
  );
}

async function streamingPredicateMatchAsync(
  handle: fs.promises.FileHandle,
  key: string,
  predicate: (row: UsageSummaryRecord) => boolean,
  size: number,
): Promise<boolean> {
  stats.streamingFallbackScans++;
  if (size <= 0) return false;
  const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size));
  let offset = 0;
  let carry: Buffer = Buffer.alloc(0);
  let sliceStart = performance.now();
  while (offset < size) {
    const want = Math.min(chunkBuf.length, size - offset);
    const { bytesRead } = await handle.read(chunkBuf, 0, want, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
    const chunk = chunkBuf.subarray(0, bytesRead);
    let lineStart = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0x0a) continue;
      const segNoNl = chunk.subarray(lineStart, i);
      const fullLineBuf =
        carry.length > 0 ? Buffer.concat([carry, segNoNl]) : segNoNl;
      carry = Buffer.alloc(0);
      if (lineMatchesPredicate(fullLineBuf.toString('utf8'), key, predicate)) {
        return true;
      }
      lineStart = i + 1;
      if (performance.now() - sliceStart >= ASYNC_YIELD_SLICE_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }
    carry = appendCarrySlice(carry, chunk, lineStart);
  }
  return (
    carry.length > 0 &&
    lineMatchesPredicate(carry.toString('utf8'), key, predicate)
  );
}

async function streamingMatchAsync(
  handle: fs.promises.FileHandle,
  key: string,
  target: UsageSummaryRecord,
  size: number,
): Promise<boolean> {
  return streamingPredicateMatchAsync(
    handle,
    key,
    (row) => isTranscriptAlreadyCovered(row, target),
    size,
  );
}

function touchCacheEntry(key: string, entry: CoverageIndexCacheEntry): void {
  const existing = coverageCache.get(key);
  if (
    existing &&
    existing !== entry &&
    existing.dev === entry.dev &&
    existing.ino === entry.ino &&
    existing.size > entry.size
  ) {
    return;
  }
  coverageCache.delete(key);
  if (coverageCache.size >= MAX_CACHED_COVERAGE_FILES) {
    const oldest = coverageCache.keys().next().value;
    if (oldest !== undefined) coverageCache.delete(oldest);
  }
  coverageCache.set(key, entry);
}

function classifyCacheAgainstStat(
  cached: CoverageIndexCacheEntry | undefined,
  before: fs.BigIntStats,
): 'exact' | 'incremental' | 'rebuild' {
  if (
    !cached ||
    cached.keyCount > maxCachedCoverageKeys ||
    cached.windowCount > maxCachedCoverageWindows
  ) {
    return 'rebuild';
  }
  const targetSize = Number(before.size);
  if (
    before.ino === 0n ||
    before.dev !== cached.dev ||
    before.ino !== cached.ino ||
    before.size < cached.size ||
    targetSize < cached.parsedBytes ||
    before.mtimeNs < cached.mtimeNs
  ) {
    return 'rebuild';
  }
  if (
    before.size === cached.size &&
    (before.mtimeNs !== cached.mtimeNs || before.ctimeNs !== cached.ctimeNs)
  ) {
    return 'rebuild';
  }
  if (targetSize > cached.parsedBytes) {
    return 'incremental';
  }
  return 'exact';
}

function isMissingOrDirectoryError(key: string, error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
    return true;
  }
  // Windows rejects opening a directory with EPERM/EACCES instead of yielding
  // a handle that fails the isFile() check as POSIX does.
  if (code === 'EPERM' || code === 'EACCES') {
    try {
      return fs.statSync(key).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

function isSameFileGrowth(
  before: fs.BigIntStats,
  after: fs.BigIntStats,
): boolean {
  return (
    after.ino !== 0n &&
    after.dev === before.dev &&
    after.ino === before.ino &&
    after.size > before.size
  );
}

function createTrailingBudget(options: {
  getBaseEntry: (
    sessionId: string,
    project: string | null | undefined,
  ) => CoverageEntry | undefined;
  getBaseKeyCount: () => number;
  getBaseWindowCount: () => number;
}): (projected: ProjectedCoverageRecord) => boolean {
  const trailingBySession: CoverageBySession = new Map();
  let addedKeys = 0;
  let windowDelta = 0;
  return (projected) => {
    let projects = trailingBySession.get(projected.sessionId);
    if (!projects || !projects.has(projected.project)) {
      const baseEntry = options.getBaseEntry(
        projected.sessionId,
        projected.project,
      );
      if (baseEntry) {
        if (!projects) {
          projects = new Map();
          trailingBySession.set(projected.sessionId, projects);
        }
        projects.set(projected.project, {
          legacy: baseEntry.legacy,
          windows: baseEntry.windows.slice(),
        });
      }
    }
    const folded = foldProjectedRecord(trailingBySession, projected);
    if (folded.addedKey === 1) addedKeys++;
    // Trailing records are stored separately from the committed index, so a
    // trailing legacy/dominating record cannot release the committed windows
    // that stay resident until the line is completed and rescanned.
    windowDelta = Math.max(0, windowDelta + folded.windowDelta);
    return (
      options.getBaseKeyCount() + addedKeys <= maxCachedCoverageKeys &&
      options.getBaseWindowCount() + windowDelta <= maxCachedCoverageWindows
    );
  };
}

function createWorkingCoverageCollector(cached: CoverageIndexCacheEntry) {
  const workingBySession: CoverageBySession = new Map();
  const counts = { addedKeys: 0, windowDelta: 0 };
  const ensureWorkingEntry = (
    sessionId: string,
    project: string | null | undefined,
  ): void => {
    let projects = workingBySession.get(sessionId);
    if (projects?.has(project)) return;
    const cachedEntry = cached.committedBySession.get(sessionId)?.get(project);
    if (!cachedEntry) return;
    if (!projects) {
      projects = new Map();
      workingBySession.set(sessionId, projects);
    }
    projects.set(project, {
      legacy: cachedEntry.legacy,
      windows: cachedEntry.windows.slice(),
    });
  };
  return {
    workingBySession,
    counts,
    onCommitted: (projected: ProjectedCoverageRecord): boolean => {
      ensureWorkingEntry(projected.sessionId, projected.project);
      const folded = foldProjectedRecord(workingBySession, projected);
      counts.addedKeys += folded.addedKey;
      counts.windowDelta += folded.windowDelta;
      return (
        cached.keyCount + counts.addedKeys <= maxCachedCoverageKeys &&
        cached.windowCount + counts.windowDelta <= maxCachedCoverageWindows
      );
    },
    onTrailing: createTrailingBudget({
      getBaseEntry: (sessionId, project) =>
        workingBySession.get(sessionId)?.get(project) ??
        cached.committedBySession.get(sessionId)?.get(project),
      getBaseKeyCount: () => cached.keyCount + counts.addedKeys,
      getBaseWindowCount: () => cached.windowCount + counts.windowDelta,
    }),
  };
}

function applyIncrementalOutcome(
  key: string,
  cached: CoverageIndexCacheEntry,
  before: fs.BigIntStats,
  outcome: RangeScanOutcome,
  workingBySession: CoverageBySession,
  counts: { addedKeys: number; windowDelta: number },
): boolean {
  const nextKeyCount = cached.keyCount + counts.addedKeys;
  const nextWindowCount = cached.windowCount + counts.windowDelta;
  if (
    nextKeyCount > maxCachedCoverageKeys ||
    nextWindowCount > maxCachedCoverageWindows
  ) {
    coverageCache.delete(key);
    return false;
  }
  for (const [sessionId, projects] of workingBySession) {
    let targetProjects = cached.committedBySession.get(sessionId);
    if (!targetProjects) {
      targetProjects = new Map();
      cached.committedBySession.set(sessionId, targetProjects);
    }
    for (const [project, entry] of projects) {
      targetProjects.set(project, entry);
    }
  }
  cached.keyCount = nextKeyCount;
  cached.windowCount = nextWindowCount;
  cached.size = before.size;
  cached.mtimeNs = before.mtimeNs;
  cached.ctimeNs = before.ctimeNs;
  cached.parsedBytes = outcome.completeEndBytes;
  cached.headAnchorBytes = outcome.headAnchorBytes;
  cached.tailAnchorOffset = outcome.tailAnchorOffset;
  cached.tailAnchorBytes = outcome.tailAnchorBytes;
  cached.trailingRecords = outcome.trailingRecords;
  touchCacheEntry(key, cached);
  stats.incrementalReads++;
  return true;
}

function buildCacheEntry(
  before: fs.BigIntStats,
  outcome: RangeScanOutcome,
  committedBySession: CoverageBySession,
  keyCount: number,
  windowCount: number,
): CoverageIndexCacheEntry {
  return {
    dev: before.dev,
    ino: before.ino,
    size: before.size,
    mtimeNs: before.mtimeNs,
    ctimeNs: before.ctimeNs,
    parsedBytes: outcome.completeEndBytes,
    headAnchorBytes: outcome.headAnchorBytes,
    tailAnchorOffset: outcome.tailAnchorOffset,
    tailAnchorBytes: outcome.tailAnchorBytes,
    committedBySession,
    keyCount,
    windowCount,
    trailingRecords: outcome.trailingRecords,
  };
}

function refreshCoverageSync(
  fd: number,
  key: string,
): { kind: 'cached'; entry: CoverageIndexCacheEntry } | { kind: 'oversized' } {
  for (let round = 0; round < MAX_CATCHUP_ROUNDS; round++) {
    const before = fs.fstatSync(fd, { bigint: true });
    const targetSize = Number(before.size);
    const cached = coverageCache.get(key);
    const mode = classifyCacheAgainstStat(cached, before);

    if (
      mode === 'exact' &&
      cached &&
      verifyAnchorsSync(
        fd,
        cached.headAnchorBytes,
        cached.tailAnchorOffset,
        cached.tailAnchorBytes,
      )
    ) {
      const after = fs.fstatSync(fd, { bigint: true });
      if (fileStamp(after) === fileStamp(before)) {
        touchCacheEntry(key, cached);
        stats.exactHits++;
        return { kind: 'cached', entry: cached };
      }
      continue;
    }

    if (
      mode === 'incremental' &&
      cached &&
      verifyAnchorsSync(
        fd,
        cached.headAnchorBytes,
        cached.tailAnchorOffset,
        cached.tailAnchorBytes,
      )
    ) {
      const { workingBySession, counts, onCommitted, onTrailing } =
        createWorkingCoverageCollector(cached);
      const outcome = scanRangeSync({
        fd,
        key,
        startByte: cached.parsedBytes,
        endByteInclusive: targetSize - 1,
        initialHeadAnchor: cached.headAnchorBytes,
        initialTailAnchor: cached.tailAnchorBytes,
        onCommitted,
        onTrailing,
      });
      if (outcome.oversized) {
        coverageCache.delete(key);
        return { kind: 'oversized' };
      }
      const after = fs.fstatSync(fd, { bigint: true });
      const stable = fileStamp(after) === fileStamp(before);
      const grewSameFile =
        !stable &&
        isSameFileGrowth(before, after) &&
        verifyAnchorsSync(
          fd,
          outcome.headAnchorBytes,
          outcome.tailAnchorOffset,
          outcome.tailAnchorBytes,
        );
      if (stable || grewSameFile) {
        if (
          !applyIncrementalOutcome(
            key,
            cached,
            before,
            outcome,
            workingBySession,
            counts,
          )
        ) {
          return { kind: 'oversized' };
        }
        if (stable) return { kind: 'cached', entry: cached };
      }
      continue;
    }

    // Full rebuild from byte 0.
    coverageCache.delete(key);
    const committedBySession: CoverageBySession = new Map();
    let keyCount = 0;
    let windowCount = 0;
    const onTrailing = createTrailingBudget({
      getBaseEntry: (sessionId, project) =>
        committedBySession.get(sessionId)?.get(project),
      getBaseKeyCount: () => keyCount,
      getBaseWindowCount: () => windowCount,
    });
    const outcome = scanRangeSync({
      fd,
      key,
      startByte: 0,
      endByteInclusive: targetSize - 1,
      onCommitted: (projected) => {
        const folded = foldProjectedRecord(committedBySession, projected);
        keyCount += folded.addedKey;
        windowCount += folded.windowDelta;
        return (
          keyCount <= maxCachedCoverageKeys &&
          windowCount <= maxCachedCoverageWindows
        );
      },
      onTrailing,
    });
    if (outcome.oversized) {
      coverageCache.delete(key);
      return { kind: 'oversized' };
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const stable = fileStamp(after) === fileStamp(before);
    const grewSameFile =
      !stable &&
      isSameFileGrowth(before, after) &&
      verifyAnchorsSync(
        fd,
        outcome.headAnchorBytes,
        outcome.tailAnchorOffset,
        outcome.tailAnchorBytes,
      );
    stats.fullRebuilds++;
    const entry = buildCacheEntry(
      before,
      outcome,
      committedBySession,
      keyCount,
      windowCount,
    );
    if (before.ino !== 0n && (stable || grewSameFile)) {
      touchCacheEntry(key, entry);
      if (stable) return { kind: 'cached', entry };
      continue;
    }
    if (stable) {
      return { kind: 'cached', entry };
    }
  }
  // File did not stabilize within MAX_CATCHUP_ROUNDS; fall back to a single
  // uncached streaming pass rather than answering from a potentially stale entry.
  return { kind: 'oversized' };
}

async function refreshCoverageAsync(
  handle: fs.promises.FileHandle,
  key: string,
): Promise<AsyncEnsureResult> {
  for (let round = 0; round < MAX_CATCHUP_ROUNDS; round++) {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      coverageCache.delete(key);
      return { kind: 'missing' };
    }
    const targetSize = Number(before.size);
    const cached = coverageCache.get(key);
    const mode = classifyCacheAgainstStat(cached, before);

    if (
      mode === 'exact' &&
      cached &&
      (await verifyAnchorsAsync(
        handle,
        cached.headAnchorBytes,
        cached.tailAnchorOffset,
        cached.tailAnchorBytes,
      ))
    ) {
      const after = await handle.stat({ bigint: true });
      if (fileStamp(after) === fileStamp(before)) {
        // Re-check cache wasn't evicted or superseded while awaiting stat.
        const current = coverageCache.get(key);
        if (
          current === cached &&
          cached.keyCount <= maxCachedCoverageKeys &&
          cached.windowCount <= maxCachedCoverageWindows
        ) {
          touchCacheEntry(key, cached);
        }
        stats.exactHits++;
        return { kind: 'cached', entry: cached };
      }
      continue;
    }

    if (mode === 'incremental' && cached) {
      const startParsedBytes = cached.parsedBytes;
      if (
        await verifyAnchorsAsync(
          handle,
          cached.headAnchorBytes,
          cached.tailAnchorOffset,
          cached.tailAnchorBytes,
        )
      ) {
        const { workingBySession, counts, onCommitted, onTrailing } =
          createWorkingCoverageCollector(cached);
        const outcome = await scanRangeAsync({
          handle,
          key,
          startByte: startParsedBytes,
          endByteInclusive: targetSize - 1,
          initialHeadAnchor: cached.headAnchorBytes,
          initialTailAnchor: cached.tailAnchorBytes,
          onCommitted,
          onTrailing,
        });
        if (outcome.oversized) {
          if (coverageCache.get(key) === cached) {
            coverageCache.delete(key);
          }
          return { kind: 'oversized' };
        }
        const after = await handle.stat({ bigint: true });
        const stable = fileStamp(after) === fileStamp(before);
        const grewSameFile =
          !stable &&
          isSameFileGrowth(before, after) &&
          (await verifyAnchorsAsync(
            handle,
            outcome.headAnchorBytes,
            outcome.tailAnchorOffset,
            outcome.tailAnchorBytes,
          ));
        if (stable || grewSameFile) {
          // Only mutate `cached` synchronously if it is still the live entry at
          // the exact starting offset; otherwise a concurrent sync commit
          // already advanced or replaced it, so retry against the fresh entry.
          if (
            coverageCache.get(key) !== cached ||
            cached.parsedBytes !== startParsedBytes
          ) {
            continue;
          }
          if (
            !applyIncrementalOutcome(
              key,
              cached,
              before,
              outcome,
              workingBySession,
              counts,
            )
          ) {
            return { kind: 'oversized' };
          }
          if (stable) return { kind: 'cached', entry: cached };
        }
        continue;
      }
    }

    // Drop the invalidated entry before rebuilding so a same-inode truncation
    // cannot be blocked by `touchCacheEntry`'s monotonic size guard.
    if (cached && coverageCache.get(key) === cached) {
      coverageCache.delete(key);
    }

    // Full rebuild from byte 0 (streaming + cooperative yields).
    const committedBySession: CoverageBySession = new Map();
    let keyCount = 0;
    let windowCount = 0;
    const onTrailing = createTrailingBudget({
      getBaseEntry: (sessionId, project) =>
        committedBySession.get(sessionId)?.get(project),
      getBaseKeyCount: () => keyCount,
      getBaseWindowCount: () => windowCount,
    });
    const outcome = await scanRangeAsync({
      handle,
      key,
      startByte: 0,
      endByteInclusive: targetSize - 1,
      onCommitted: (projected) => {
        const folded = foldProjectedRecord(committedBySession, projected);
        keyCount += folded.addedKey;
        windowCount += folded.windowDelta;
        return (
          keyCount <= maxCachedCoverageKeys &&
          windowCount <= maxCachedCoverageWindows
        );
      },
      onTrailing,
    });
    if (outcome.oversized) {
      coverageCache.delete(key);
      return { kind: 'oversized' };
    }
    const after = await handle.stat({ bigint: true });
    const stable = fileStamp(after) === fileStamp(before);
    const grewSameFile =
      !stable &&
      isSameFileGrowth(before, after) &&
      (await verifyAnchorsAsync(
        handle,
        outcome.headAnchorBytes,
        outcome.tailAnchorOffset,
        outcome.tailAnchorBytes,
      ));
    stats.fullRebuilds++;
    const entry = buildCacheEntry(
      before,
      outcome,
      committedBySession,
      keyCount,
      windowCount,
    );
    if (before.ino !== 0n && (stable || grewSameFile)) {
      touchCacheEntry(key, entry);
      if (stable) return { kind: 'cached', entry };
      continue;
    }
    if (stable) {
      return { kind: 'cached', entry };
    }
  }
  return { kind: 'oversized' };
}

async function ensureCoverageLoadedAsync(
  key: string,
): Promise<AsyncEnsureResult> {
  const existing = inFlightCoverageLoads.get(key);
  if (existing) {
    stats.coalescedWaits++;
    // Wait for the in-flight cold/incremental load so concurrent callers never
    // trigger redundant full scans, then verify/catch up against the current
    // file state for linearizability (a single ~7us exact/tail check).
    const existingResult = await existing.catch(() => undefined);
    if (existingResult?.kind === 'oversized') {
      return existingResult;
    }
    const followUp = inFlightCoverageLoads.get(key);
    if (followUp) {
      stats.coalescedWaits++;
      return followUp;
    }
  }
  const flight = (async (): Promise<AsyncEnsureResult> => {
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(key, getNonblockReadFlags());
      return await refreshCoverageAsync(handle, key);
    } catch (error) {
      coverageCache.delete(key);
      if (isMissingOrDirectoryError(key, error)) {
        return { kind: 'missing' };
      }
      throw error;
    } finally {
      await handle?.close().catch(() => {});
    }
  })();
  inFlightCoverageLoads.set(key, flight);
  try {
    return await flight;
  } finally {
    if (inFlightCoverageLoads.get(key) === flight) {
      inFlightCoverageLoads.delete(key);
    }
  }
}

export interface LegacyCoveragePrefetchResult {
  covered: boolean;
  /** Snapshot stat stamp verified during prefetch so prepare can re-verify the same snapshot without double-counting exactHits. */
  verifiedStamp?: string;
}

/**
 * Checks whether `(sessionId, project)` already has an authoritative legacy
 * summary in `usagePath`, allowing pre-deletion salvage to skip parsing the
 * transcript file completely.
 */
export async function hasAuthoritativeLegacyCoverageInUsageHistoryAsync(
  usagePath: string,
  sessionId: string,
  project: string | null | undefined,
): Promise<LegacyCoveragePrefetchResult> {
  if (!sessionId) return { covered: false };
  const key = path.resolve(usagePath);
  const ensured = await ensureCoverageLoadedAsync(key);
  if (ensured.kind === 'missing') return { covered: false };
  if (ensured.kind === 'cached') {
    const entry = ensured.entry;
    return {
      covered: isAuthoritativeLegacyCoveredByIndex(entry, sessionId, project),
      verifiedStamp: `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`,
    };
  }
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(key, getNonblockReadFlags());
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) return { covered: false };
    return {
      covered: await streamingPredicateMatchAsync(
        handle,
        key,
        (row) =>
          row.sessionId === sessionId &&
          row.project === project &&
          row.runScoped !== true &&
          row.transcriptRebuild !== true,
        Number(st.size),
      ),
    };
  } catch (error) {
    if (isMissingOrDirectoryError(key, error)) {
      coverageCache.delete(key);
      return { covered: false };
    }
    debugLogger.debug(
      `hasAuthoritativeLegacyCoverageInUsageHistoryAsync fallback failed: ${error}`,
    );
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Checks whether `target` is already covered by a persisted record in
 * `usagePath` without reading or retaining the full JSONL payload in memory.
 *
 * Uses a lightweight per-file incremental coverage index with head/tail anchor
 * checks, cooperative event-loop yields on cold builds, and single-flight
 * coalescing across concurrent callers (e.g. `removeSessions`).
 */
export async function isTranscriptCoveredInUsageHistoryAsync(
  usagePath: string,
  target: UsageSummaryRecord,
  options?: { verifiedStamp?: string },
): Promise<boolean> {
  const key = path.resolve(usagePath);
  if (options?.verifiedStamp !== undefined) {
    const cached = coverageCache.get(key);
    if (
      cached &&
      cached.keyCount <= maxCachedCoverageKeys &&
      cached.windowCount <= maxCachedCoverageWindows &&
      `${cached.dev}:${cached.ino}:${cached.size}:${cached.mtimeNs}:${cached.ctimeNs}` ===
        options.verifiedStamp
    ) {
      let handle: fs.promises.FileHandle | undefined;
      try {
        handle = await fs.promises.open(key, getNonblockReadFlags());
        const before = await handle.stat({ bigint: true });
        if (
          before.isFile() &&
          fileStamp(before) === options.verifiedStamp &&
          (await verifyAnchorsAsync(
            handle,
            cached.headAnchorBytes,
            cached.tailAnchorOffset,
            cached.tailAnchorBytes,
          ))
        ) {
          const after = await handle.stat({ bigint: true });
          if (fileStamp(after) === options.verifiedStamp) {
            return isCoveredByIndex(cached, target);
          }
        }
      } catch {
        // Fall through to full check below.
      } finally {
        await handle?.close().catch(() => {});
      }
    }
  }
  const ensured = await ensureCoverageLoadedAsync(key);
  if (ensured.kind === 'missing') return false;
  if (ensured.kind === 'cached') {
    return isCoveredByIndex(ensured.entry, target);
  }
  // Oversized index fallback: stream the file directly without caching.
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(key, getNonblockReadFlags());
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) return false;
    return await streamingMatchAsync(handle, key, target, Number(st.size));
  } catch (error) {
    if (isMissingOrDirectoryError(key, error)) {
      coverageCache.delete(key);
      return false;
    }
    debugLogger.debug(
      `isTranscriptCoveredInUsageHistoryAsync fallback failed: ${error}`,
    );
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Synchronous counterpart for `commitUsageBeforeTranscriptDeletion`: reuses
 * the incremental coverage index warmed by `prepareUsageBeforeTranscriptDeletion`
 * and reads only newly appended tail bytes (if any) instead of synchronously
 * reading and JSON-parsing the entire `usage_record.jsonl`.
 */
export function isTranscriptCoveredInUsageHistorySync(
  usagePath: string,
  target: UsageSummaryRecord,
): boolean {
  const key = path.resolve(usagePath);
  let fd: number | undefined;
  try {
    fd = fs.openSync(key, getNonblockReadFlags());
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      coverageCache.delete(key);
      return false;
    }
    const ensured = refreshCoverageSync(fd, key);
    if (ensured.kind === 'cached') {
      return isCoveredByIndex(ensured.entry, target);
    }
    const latest = fs.fstatSync(fd, { bigint: true });
    return streamingMatchSync(fd, key, target, Number(latest.size));
  } catch (error) {
    coverageCache.delete(key);
    if (isMissingOrDirectoryError(key, error)) {
      return false;
    }
    throw error;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}
