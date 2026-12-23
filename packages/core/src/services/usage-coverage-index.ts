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
const HEAD_ANCHOR_BYTES = 128;
const TAIL_ANCHOR_BYTES = 256;
const CHUNK_BYTES = 256 * 1024;
const ASYNC_YIELD_SLICE_MS = 8;
const MAX_CATCHUP_ROUNDS = 3;
const NONBLOCK_READ_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

let maxCachedCoverageKeys = DEFAULT_MAX_CACHED_COVERAGE_KEYS;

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
  project: string;
  legacy: boolean;
  startTime: number;
  timestamp: number;
}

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
  committedBySession: Map<string, Map<string, CoverageEntry>>;
  keyCount: number;
  trailingRecords: ProjectedCoverageRecord[];
  snapshotStamp: string;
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
  stats.exactHits = 0;
  stats.incrementalReads = 0;
  stats.fullRebuilds = 0;
  stats.streamingFallbackScans = 0;
  stats.coalescedWaits = 0;
}

export function setUsageCoverageIndexLimitsForTesting(overrides?: {
  maxKeys?: number;
}): void {
  maxCachedCoverageKeys =
    overrides?.maxKeys ?? DEFAULT_MAX_CACHED_COVERAGE_KEYS;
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
  if (
    typeof record.sessionId !== 'string' ||
    typeof record.project !== 'string'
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

function foldProjectedRecord(
  bySession: Map<string, Map<string, CoverageEntry>>,
  projected: ProjectedCoverageRecord,
): number {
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
  if (entry.legacy) return addedKey;
  if (projected.legacy) {
    entry.legacy = true;
    entry.windows.length = 0;
    return addedKey;
  }
  const { startTime, timestamp } = projected;
  for (const w of entry.windows) {
    if (w.startTime <= startTime && w.timestamp >= timestamp) {
      return addedKey;
    }
  }
  let write = 0;
  for (let i = 0; i < entry.windows.length; i++) {
    const w = entry.windows[i]!;
    if (!(startTime <= w.startTime && timestamp >= w.timestamp)) {
      entry.windows[write++] = w;
    }
  }
  entry.windows.length = write;
  entry.windows.push({ startTime, timestamp });
  return addedKey;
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

function scanRangeSync(options: {
  fd: number;
  key: string;
  startByte: number;
  endByteInclusive: number;
  initialHeadAnchor?: Buffer;
  initialTailAnchor?: Buffer;
  onCommitted: (projected: ProjectedCoverageRecord) => boolean;
}): RangeScanOutcome {
  const { fd, key, startByte, endByteInclusive, onCommitted } = options;
  let headAnchor: Buffer =
    options.initialHeadAnchor && options.initialHeadAnchor.length > 0
      ? Buffer.from(options.initialHeadAnchor)
      : Buffer.alloc(0);
  let rollingAnchor: Buffer =
    options.initialTailAnchor && options.initialTailAnchor.length > 0
      ? Buffer.from(options.initialTailAnchor)
      : Buffer.alloc(0);

  if (endByteInclusive < startByte) {
    return {
      completeEndBytes: startByte,
      headAnchorBytes: headAnchor,
      tailAnchorOffset: Math.max(0, startByte - rollingAnchor.length),
      tailAnchorBytes: rollingAnchor,
      trailingRecords: [],
      oversized: false,
    };
  }

  const chunkBuf = Buffer.allocUnsafe(
    Math.min(CHUNK_BYTES, endByteInclusive - startByte + 1),
  );
  let offset = startByte;
  let carry: Buffer = Buffer.alloc(0);
  let completeEndBytes = startByte;
  let oversized = false;

  while (offset <= endByteInclusive) {
    const want = Math.min(chunkBuf.length, endByteInclusive - offset + 1);
    const bytesRead = fs.readSync(fd, chunkBuf, 0, want, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
    const chunk = chunkBuf.subarray(0, bytesRead);
    let lineStart = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0x0a) continue;
      const segWithNl = chunk.subarray(lineStart, i + 1);
      const segNoNl = chunk.subarray(lineStart, i);
      const fullLineBuf =
        carry.length > 0 ? Buffer.concat([carry, segNoNl]) : segNoNl;
      if (carry.length > 0) {
        headAnchor = appendHeadAnchor(headAnchor, carry);
        rollingAnchor = appendRollingAnchor(rollingAnchor, carry);
        completeEndBytes += carry.length;
        carry = Buffer.alloc(0);
      }
      headAnchor = appendHeadAnchor(headAnchor, segWithNl);
      rollingAnchor = appendRollingAnchor(rollingAnchor, segWithNl);
      completeEndBytes += segWithNl.length;
      parseLineToProjected(fullLineBuf.toString('utf8'), key, (projected) => {
        if (!oversized && !onCommitted(projected)) {
          oversized = true;
        }
      });
      if (oversized) {
        return {
          completeEndBytes,
          headAnchorBytes: headAnchor,
          tailAnchorOffset: Math.max(
            0,
            completeEndBytes - rollingAnchor.length,
          ),
          tailAnchorBytes: rollingAnchor,
          trailingRecords: [],
          oversized: true,
        };
      }
      lineStart = i + 1;
    }
    if (lineStart < chunk.length) {
      // Copy out of the reused chunkBuf so the next readSync cannot overwrite `carry`.
      const rest = Buffer.from(chunk.subarray(lineStart));
      carry = carry.length > 0 ? Buffer.concat([carry, rest]) : rest;
    }
  }

  const trailingRecords: ProjectedCoverageRecord[] = [];
  if (carry.length > 0) {
    parseLineToProjected(carry.toString('utf8'), key, (projected) => {
      trailingRecords.push(projected);
    });
  }

  return {
    completeEndBytes,
    headAnchorBytes: headAnchor,
    tailAnchorOffset: Math.max(0, completeEndBytes - rollingAnchor.length),
    tailAnchorBytes: rollingAnchor,
    trailingRecords,
    oversized: false,
  };
}

async function scanRangeAsync(options: {
  handle: fs.promises.FileHandle;
  key: string;
  startByte: number;
  endByteInclusive: number;
  initialHeadAnchor?: Buffer;
  initialTailAnchor?: Buffer;
  onCommitted: (projected: ProjectedCoverageRecord) => boolean;
}): Promise<RangeScanOutcome> {
  const { handle, key, startByte, endByteInclusive, onCommitted } = options;
  let headAnchor: Buffer =
    options.initialHeadAnchor && options.initialHeadAnchor.length > 0
      ? Buffer.from(options.initialHeadAnchor)
      : Buffer.alloc(0);
  let rollingAnchor: Buffer =
    options.initialTailAnchor && options.initialTailAnchor.length > 0
      ? Buffer.from(options.initialTailAnchor)
      : Buffer.alloc(0);

  if (endByteInclusive < startByte) {
    return {
      completeEndBytes: startByte,
      headAnchorBytes: headAnchor,
      tailAnchorOffset: Math.max(0, startByte - rollingAnchor.length),
      tailAnchorBytes: rollingAnchor,
      trailingRecords: [],
      oversized: false,
    };
  }

  const chunkBuf = Buffer.allocUnsafe(
    Math.min(CHUNK_BYTES, endByteInclusive - startByte + 1),
  );
  let offset = startByte;
  let carry: Buffer = Buffer.alloc(0);
  let completeEndBytes = startByte;
  let oversized = false;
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
      const segWithNl = chunk.subarray(lineStart, i + 1);
      const segNoNl = chunk.subarray(lineStart, i);
      const fullLineBuf =
        carry.length > 0 ? Buffer.concat([carry, segNoNl]) : segNoNl;
      if (carry.length > 0) {
        headAnchor = appendHeadAnchor(headAnchor, carry);
        rollingAnchor = appendRollingAnchor(rollingAnchor, carry);
        completeEndBytes += carry.length;
        carry = Buffer.alloc(0);
      }
      headAnchor = appendHeadAnchor(headAnchor, segWithNl);
      rollingAnchor = appendRollingAnchor(rollingAnchor, segWithNl);
      completeEndBytes += segWithNl.length;
      parseLineToProjected(fullLineBuf.toString('utf8'), key, (projected) => {
        if (!oversized && !onCommitted(projected)) {
          oversized = true;
        }
      });
      if (oversized) {
        return {
          completeEndBytes,
          headAnchorBytes: headAnchor,
          tailAnchorOffset: Math.max(
            0,
            completeEndBytes - rollingAnchor.length,
          ),
          tailAnchorBytes: rollingAnchor,
          trailingRecords: [],
          oversized: true,
        };
      }
      lineStart = i + 1;
      if (performance.now() - sliceStart >= ASYNC_YIELD_SLICE_MS) {
        // Copy any remaining chunk tail before yielding, though `chunkBuf` is
        // local to this call; yielding keeps HTTP/health responsive during the
        // one-time cold build on large usage_record.jsonl files.
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }
    if (lineStart < chunk.length) {
      const rest = Buffer.from(chunk.subarray(lineStart));
      carry = carry.length > 0 ? Buffer.concat([carry, rest]) : rest;
    }
  }

  const trailingRecords: ProjectedCoverageRecord[] = [];
  if (carry.length > 0) {
    parseLineToProjected(carry.toString('utf8'), key, (projected) => {
      trailingRecords.push(projected);
    });
  }

  return {
    completeEndBytes,
    headAnchorBytes: headAnchor,
    tailAnchorOffset: Math.max(0, completeEndBytes - rollingAnchor.length),
    tailAnchorBytes: rollingAnchor,
    trailingRecords,
    oversized: false,
  };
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
  const checkLine = (rawLine: string): boolean => {
    const trimmed = rawLine.trim();
    if (!trimmed) return false;
    return jsonl
      .parseLineTolerantWithIntegrity<UsageSummaryRecord>(trimmed, key)
      .records.some((row) => isTranscriptAlreadyCovered(row, target));
  };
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
      if (checkLine(fullLineBuf.toString('utf8'))) return true;
      lineStart = i + 1;
    }
    if (lineStart < chunk.length) {
      const rest = Buffer.from(chunk.subarray(lineStart));
      carry = carry.length > 0 ? Buffer.concat([carry, rest]) : rest;
    }
  }
  return carry.length > 0 && checkLine(carry.toString('utf8'));
}

async function streamingMatchAsync(
  handle: fs.promises.FileHandle,
  key: string,
  target: UsageSummaryRecord,
  size: number,
): Promise<boolean> {
  stats.streamingFallbackScans++;
  if (size <= 0) return false;
  const chunkBuf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size));
  let offset = 0;
  let carry: Buffer = Buffer.alloc(0);
  let sliceStart = performance.now();
  const checkLine = (rawLine: string): boolean => {
    const trimmed = rawLine.trim();
    if (!trimmed) return false;
    return jsonl
      .parseLineTolerantWithIntegrity<UsageSummaryRecord>(trimmed, key)
      .records.some((row) => isTranscriptAlreadyCovered(row, target));
  };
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
      if (checkLine(fullLineBuf.toString('utf8'))) return true;
      lineStart = i + 1;
      if (performance.now() - sliceStart >= ASYNC_YIELD_SLICE_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }
    if (lineStart < chunk.length) {
      const rest = Buffer.from(chunk.subarray(lineStart));
      carry = carry.length > 0 ? Buffer.concat([carry, rest]) : rest;
    }
  }
  return carry.length > 0 && checkLine(carry.toString('utf8'));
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
  if (!cached || cached.keyCount > maxCachedCoverageKeys) return 'rebuild';
  const targetSize = Number(before.size);
  if (
    before.ino === 0n ||
    before.dev !== cached.dev ||
    before.ino !== cached.ino ||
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

function refreshCoverageSync(
  fd: number,
  key: string,
): { kind: 'cached'; entry: CoverageIndexCacheEntry } | { kind: 'oversized' } {
  for (let round = 0; round < MAX_CATCHUP_ROUNDS; round++) {
    const before = fs.fstatSync(fd, { bigint: true });
    const targetSize = Number(before.size);
    const cached = coverageCache.get(key);
    let mode = classifyCacheAgainstStat(cached, before);

    if (mode === 'exact' && cached) {
      if (
        verifyAnchorsSync(
          fd,
          cached.headAnchorBytes,
          cached.tailAnchorOffset,
          cached.tailAnchorBytes,
        )
      ) {
        const after = fs.fstatSync(fd, { bigint: true });
        if (fileStamp(after) === fileStamp(before)) {
          cached.snapshotStamp = fileStamp(before);
          touchCacheEntry(key, cached);
          stats.exactHits++;
          return { kind: 'cached', entry: cached };
        }
        continue;
      }
      mode = 'rebuild';
    }

    if (mode === 'incremental' && cached) {
      if (
        verifyAnchorsSync(
          fd,
          cached.headAnchorBytes,
          cached.tailAnchorOffset,
          cached.tailAnchorBytes,
        )
      ) {
        const deltaCommitted: ProjectedCoverageRecord[] = [];
        const outcome = scanRangeSync({
          fd,
          key,
          startByte: cached.parsedBytes,
          endByteInclusive: targetSize - 1,
          initialHeadAnchor: cached.headAnchorBytes,
          initialTailAnchor: cached.tailAnchorBytes,
          onCommitted: (projected) => {
            if (deltaCommitted.length > maxCachedCoverageKeys) {
              return false;
            }
            deltaCommitted.push(projected);
            return true;
          },
        });
        if (outcome.oversized) {
          coverageCache.delete(key);
          return { kind: 'oversized' };
        }
        const after = fs.fstatSync(fd, { bigint: true });
        const stable = fileStamp(after) === fileStamp(before);
        const grewSameFile =
          !stable &&
          after.ino !== 0n &&
          after.dev === before.dev &&
          after.ino === before.ino &&
          after.size > before.size &&
          verifyAnchorsSync(
            fd,
            outcome.headAnchorBytes,
            outcome.tailAnchorOffset,
            outcome.tailAnchorBytes,
          );
        if (stable || grewSameFile) {
          for (const rec of deltaCommitted) {
            cached.keyCount += foldProjectedRecord(
              cached.committedBySession,
              rec,
            );
            if (cached.keyCount > maxCachedCoverageKeys) {
              coverageCache.delete(key);
              return { kind: 'oversized' };
            }
          }
          cached.size = before.size;
          cached.mtimeNs = before.mtimeNs;
          cached.ctimeNs = before.ctimeNs;
          cached.parsedBytes = outcome.completeEndBytes;
          cached.headAnchorBytes = outcome.headAnchorBytes;
          cached.tailAnchorOffset = outcome.tailAnchorOffset;
          cached.tailAnchorBytes = outcome.tailAnchorBytes;
          cached.trailingRecords = outcome.trailingRecords;
          cached.snapshotStamp = stable ? fileStamp(before) : '';
          touchCacheEntry(key, cached);
          stats.incrementalReads++;
          if (stable) return { kind: 'cached', entry: cached };
          continue;
        }
        continue;
      }
      mode = 'rebuild';
    }

    // Full rebuild from byte 0.
    coverageCache.delete(key);
    const committedBySession = new Map<string, Map<string, CoverageEntry>>();
    let keyCount = 0;
    const outcome = scanRangeSync({
      fd,
      key,
      startByte: 0,
      endByteInclusive: targetSize - 1,
      onCommitted: (projected) => {
        keyCount += foldProjectedRecord(committedBySession, projected);
        return keyCount <= maxCachedCoverageKeys;
      },
    });
    if (outcome.oversized) {
      coverageCache.delete(key);
      return { kind: 'oversized' };
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const stable = fileStamp(after) === fileStamp(before);
    const grewSameFile =
      !stable &&
      after.ino !== 0n &&
      after.dev === before.dev &&
      after.ino === before.ino &&
      after.size > before.size &&
      verifyAnchorsSync(
        fd,
        outcome.headAnchorBytes,
        outcome.tailAnchorOffset,
        outcome.tailAnchorBytes,
      );
    stats.fullRebuilds++;
    const entry: CoverageIndexCacheEntry = {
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
      trailingRecords: outcome.trailingRecords,
      snapshotStamp: stable ? fileStamp(before) : '',
    };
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
    let mode = classifyCacheAgainstStat(cached, before);

    if (mode === 'exact' && cached) {
      if (
        await verifyAnchorsAsync(
          handle,
          cached.headAnchorBytes,
          cached.tailAnchorOffset,
          cached.tailAnchorBytes,
        )
      ) {
        const after = await handle.stat({ bigint: true });
        if (fileStamp(after) === fileStamp(before)) {
          // Re-check cache wasn't evicted or superseded while awaiting stat.
          const current = coverageCache.get(key);
          if (current === cached && cached.keyCount <= maxCachedCoverageKeys) {
            cached.snapshotStamp = fileStamp(before);
            touchCacheEntry(key, cached);
          }
          stats.exactHits++;
          return { kind: 'cached', entry: cached };
        }
        continue;
      }
      mode = 'rebuild';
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
        const deltaCommitted: ProjectedCoverageRecord[] = [];
        const outcome = await scanRangeAsync({
          handle,
          key,
          startByte: startParsedBytes,
          endByteInclusive: targetSize - 1,
          initialHeadAnchor: cached.headAnchorBytes,
          initialTailAnchor: cached.tailAnchorBytes,
          onCommitted: (projected) => {
            if (deltaCommitted.length > maxCachedCoverageKeys) {
              return false;
            }
            deltaCommitted.push(projected);
            return true;
          },
        });
        if (outcome.oversized) {
          coverageCache.delete(key);
          return { kind: 'oversized' };
        }
        const after = await handle.stat({ bigint: true });
        const stable = fileStamp(after) === fileStamp(before);
        const grewSameFile =
          !stable &&
          after.ino !== 0n &&
          after.dev === before.dev &&
          after.ino === before.ino &&
          after.size > before.size &&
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
          for (const rec of deltaCommitted) {
            cached.keyCount += foldProjectedRecord(
              cached.committedBySession,
              rec,
            );
            if (cached.keyCount > maxCachedCoverageKeys) {
              coverageCache.delete(key);
              return { kind: 'oversized' };
            }
          }
          cached.size = before.size;
          cached.mtimeNs = before.mtimeNs;
          cached.ctimeNs = before.ctimeNs;
          cached.parsedBytes = outcome.completeEndBytes;
          cached.headAnchorBytes = outcome.headAnchorBytes;
          cached.tailAnchorOffset = outcome.tailAnchorOffset;
          cached.tailAnchorBytes = outcome.tailAnchorBytes;
          cached.trailingRecords = outcome.trailingRecords;
          cached.snapshotStamp = stable ? fileStamp(before) : '';
          touchCacheEntry(key, cached);
          stats.incrementalReads++;
          if (stable) return { kind: 'cached', entry: cached };
          continue;
        }
        continue;
      }
      mode = 'rebuild';
    }

    // Full rebuild from byte 0 (streaming + cooperative yields).
    const committedBySession = new Map<string, Map<string, CoverageEntry>>();
    let keyCount = 0;
    const outcome = await scanRangeAsync({
      handle,
      key,
      startByte: 0,
      endByteInclusive: targetSize - 1,
      onCommitted: (projected) => {
        keyCount += foldProjectedRecord(committedBySession, projected);
        return keyCount <= maxCachedCoverageKeys;
      },
    });
    if (outcome.oversized) {
      coverageCache.delete(key);
      return { kind: 'oversized' };
    }
    const after = await handle.stat({ bigint: true });
    const stable = fileStamp(after) === fileStamp(before);
    const grewSameFile =
      !stable &&
      after.ino !== 0n &&
      after.dev === before.dev &&
      after.ino === before.ino &&
      after.size > before.size &&
      (await verifyAnchorsAsync(
        handle,
        outcome.headAnchorBytes,
        outcome.tailAnchorOffset,
        outcome.tailAnchorBytes,
      ));
    stats.fullRebuilds++;
    const entry: CoverageIndexCacheEntry = {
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
      trailingRecords: outcome.trailingRecords,
      snapshotStamp: stable ? fileStamp(before) : '',
    };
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
      handle = await fs.promises.open(key, NONBLOCK_READ_FLAGS);
      return await refreshCoverageAsync(handle, key);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
        coverageCache.delete(key);
        return { kind: 'missing' };
      }
      coverageCache.delete(key);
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
): Promise<boolean> {
  const key = path.resolve(usagePath);
  const ensured = await ensureCoverageLoadedAsync(key);
  if (ensured.kind === 'missing') return false;
  if (ensured.kind === 'cached') {
    return isCoveredByIndex(ensured.entry, target);
  }
  // Oversized index fallback: stream the file directly without caching.
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(key, NONBLOCK_READ_FLAGS);
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) return false;
    return await streamingMatchAsync(handle, key, target, Number(st.size));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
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
    fd = fs.openSync(key, NONBLOCK_READ_FLAGS);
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
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
      coverageCache.delete(key);
      return false;
    }
    coverageCache.delete(key);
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
