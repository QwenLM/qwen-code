/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createDebugLogger } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  isUnverifiableIdentityError,
  openNoFollow,
  openSyncNoFollow,
  readRangeAsync,
} from '../utils/no-follow-open.js';
import type { ChatRecord } from './chatRecordingService.js';
import { resolveTranscriptStorageProject } from './usage-worktree-paths.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

const debugLogger = createDebugLogger('USAGE_HISTORY');

const realDateNow = Date.now;

const MAX_CACHED_COVERAGE_FILES = 16;
const CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_HEADER_PREFETCH_BYTES = 64 * 1024;
const MAX_POST_APPEND_INCREMENTAL_BYTES = 1024 * 1024;
const HEAD_ANCHOR_BYTES = 128;
const TAIL_ANCHOR_BYTES = 256;
// Linux coarse kernel timestamps can leave mtime/ctime unchanged across an
// immediate same-size rewrite; verify anchors while the file mtime is fresh.
const RACY_MTIME_GUARD_MS = 2_000;

interface CoverageWindow {
  startTime: number;
  timestamp: number;
}

export type TranscriptHeaderPrefetchResult =
  | { kind: 'header'; sessionId: string; project: string }
  | { kind: 'skip' }
  | { kind: 'fallback' };

export interface CoverageTarget {
  sessionId: string;
  project: string;
  startTime: number;
  timestamp: number;
}

interface SessionCoverage {
  hasAuthoritativeLegacy: boolean;
  /**
   * Minimal non-dominated coverage windows sorted by strictly ascending
   * `startTime` and strictly ascending `timestamp`.
   */
  windows: CoverageWindow[];
}

interface CoverageRecord {
  sessionId: string;
  project: string | undefined;
  hasAuthoritativeLegacy: boolean;
  startTime: number;
  timestamp: number;
}

interface CoverageCacheEntry {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  /** Byte offset immediately after the last complete '\n' folded into `committed`. */
  parsedBytes: number;
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
  committed: Map<string, SessionCoverage>;
  trailing: CoverageRecord[];
  snapshotStamp: string;
}

interface CoverageView {
  base: ReadonlyMap<string, SessionCoverage>;
  delta?: ReadonlyMap<string, SessionCoverage>;
  trailing: readonly CoverageRecord[];
}

interface ParsedRangeResult {
  completeEndBytes: number;
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
  trailing: CoverageRecord[];
}

const coverageCache = new Map<string, CoverageCacheEntry>();
const inFlightRefreshes = new Map<string, Promise<CoverageView | null>>();
let cacheGeneration = 0;

export function resetUsageCoverageIndexForTesting(): void {
  cacheGeneration++;
  coverageCache.clear();
  inFlightRefreshes.clear();
}

function coverageKey(sessionId: string, project: string | undefined): string {
  return project === undefined
    ? `${sessionId}\0\0`
    : `${sessionId}\0s${project}`;
}

function fileStamp(st: fs.BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function isWithinRacyMtimeWindow(st: fs.BigIntStats): boolean {
  const mtimeMs = Number(st.mtimeNs / 1_000_000n);
  return Math.abs(realDateNow() - mtimeMs) < RACY_MTIME_GUARD_MS;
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
  if (chunk.length === 0) {
    return previous;
  }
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
 * Returns the index of the last window with `startTime <= targetStart`, or -1.
 */
function findLastStartAtOrBefore(
  windows: readonly CoverageWindow[],
  targetStart: number,
): number {
  let lo = 0;
  let hi = windows.length - 1;
  let result = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (windows[mid]!.startTime <= targetStart) {
      result = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}

function addWindow(
  windows: CoverageWindow[],
  startTime: number,
  timestamp: number,
): void {
  if (!Number.isFinite(startTime) || !Number.isFinite(timestamp)) return;
  const prevIdx = findLastStartAtOrBefore(windows, startTime);
  if (prevIdx >= 0 && windows[prevIdx]!.timestamp >= timestamp) {
    return;
  }
  const firstGe =
    prevIdx >= 0 && windows[prevIdx]!.startTime === startTime
      ? prevIdx
      : prevIdx + 1;
  let removeEnd = firstGe;
  while (
    removeEnd < windows.length &&
    windows[removeEnd]!.timestamp <= timestamp
  ) {
    removeEnd++;
  }
  windows.splice(firstGe, removeEnd - firstGe, { startTime, timestamp });
}

function isWindowCovered(
  windows: readonly CoverageWindow[],
  startTime: number,
  timestamp: number,
): boolean {
  if (
    windows.length === 0 ||
    !Number.isFinite(startTime) ||
    !Number.isFinite(timestamp)
  ) {
    return false;
  }
  const prevIdx = findLastStartAtOrBefore(windows, startTime);
  return prevIdx >= 0 && windows[prevIdx]!.timestamp >= timestamp;
}

function foldCoverageRecord(
  map: Map<string, SessionCoverage>,
  record: CoverageRecord,
): void {
  const key = coverageKey(record.sessionId, record.project);
  let state = map.get(key);
  if (!state) {
    state = { hasAuthoritativeLegacy: false, windows: [] };
    map.set(key, state);
  }
  if (state.hasAuthoritativeLegacy) return;
  if (record.hasAuthoritativeLegacy) {
    state.hasAuthoritativeLegacy = true;
    state.windows.length = 0;
    return;
  }
  addWindow(state.windows, record.startTime, record.timestamp);
}

function mergeCoverageMapInto(
  target: Map<string, SessionCoverage>,
  source: ReadonlyMap<string, SessionCoverage>,
): void {
  for (const [key, incoming] of source) {
    let dest = target.get(key);
    if (!dest) {
      dest = {
        hasAuthoritativeLegacy: incoming.hasAuthoritativeLegacy,
        windows: incoming.hasAuthoritativeLegacy
          ? []
          : incoming.windows.map((w) => ({ ...w })),
      };
      target.set(key, dest);
      continue;
    }
    if (dest.hasAuthoritativeLegacy) continue;
    if (incoming.hasAuthoritativeLegacy) {
      dest.hasAuthoritativeLegacy = true;
      dest.windows.length = 0;
      continue;
    }
    for (const w of incoming.windows) {
      addWindow(dest.windows, w.startTime, w.timestamp);
    }
  }
}

function toCoverageRecord(raw: unknown): CoverageRecord | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const rec = raw as Partial<UsageSummaryRecord>;
  if (typeof rec.sessionId !== 'string' || rec.sessionId.length === 0) {
    return undefined;
  }
  if (rec.project !== undefined && typeof rec.project !== 'string') {
    return undefined;
  }
  const hasAuthoritativeLegacy =
    rec.runScoped !== true && rec.transcriptRebuild !== true;
  if (hasAuthoritativeLegacy) {
    return {
      sessionId: rec.sessionId,
      project: rec.project,
      hasAuthoritativeLegacy: true,
      startTime: 0,
      timestamp: 0,
    };
  }
  if (
    typeof rec.startTime !== 'number' ||
    typeof rec.timestamp !== 'number' ||
    !Number.isFinite(rec.startTime) ||
    !Number.isFinite(rec.timestamp)
  ) {
    return undefined;
  }
  return {
    sessionId: rec.sessionId,
    project: rec.project,
    hasAuthoritativeLegacy: false,
    startTime: rec.startTime,
    timestamp: rec.timestamp,
  };
}

function recordMatchesLegacy(
  record: CoverageRecord,
  sessionId: string,
  project: string,
): boolean {
  return (
    record.hasAuthoritativeLegacy &&
    record.sessionId === sessionId &&
    record.project === project
  );
}

function recordCoversTarget(
  record: CoverageRecord,
  target: CoverageTarget,
): boolean {
  if (
    record.sessionId !== target.sessionId ||
    record.project !== target.project
  ) {
    return false;
  }
  if (record.hasAuthoritativeLegacy) return true;
  return (
    record.startTime <= target.startTime && record.timestamp >= target.timestamp
  );
}

function viewHasAuthoritativeLegacy(
  view: CoverageView,
  sessionId: string,
  project: string,
): boolean {
  const key = coverageKey(sessionId, project);
  if (view.base.get(key)?.hasAuthoritativeLegacy) return true;
  if (view.delta?.get(key)?.hasAuthoritativeLegacy) return true;
  for (const record of view.trailing) {
    if (recordMatchesLegacy(record, sessionId, project)) return true;
  }
  return false;
}

function viewCoversTarget(view: CoverageView, target: CoverageTarget): boolean {
  const key = coverageKey(target.sessionId, target.project);
  const baseState = view.base.get(key);
  if (
    baseState &&
    (baseState.hasAuthoritativeLegacy ||
      isWindowCovered(baseState.windows, target.startTime, target.timestamp))
  ) {
    return true;
  }
  const deltaState = view.delta?.get(key);
  if (
    deltaState &&
    (deltaState.hasAuthoritativeLegacy ||
      isWindowCovered(deltaState.windows, target.startTime, target.timestamp))
  ) {
    return true;
  }
  for (const record of view.trailing) {
    if (recordCoversTarget(record, target)) return true;
  }
  return false;
}

/**
 * Incremental byte-chunked JSONL parser that extracts only coverage scalars
 * and releases each parsed line immediately so large UUID arrays never stay
 * resident in the V8 heap.
 */
class CoverageChunkParser {
  private headAnchor: Buffer;
  private rollingAnchor: Buffer;
  private pendingHeadAnchor: Buffer;
  private pendingRollingAnchor: Buffer;
  private completeEndBytes: number;
  private carryByteLength = 0;
  private lineDecoder: StringDecoder | undefined;
  private readonly lineFragments: string[] = [];

  constructor(
    private readonly fileKey: string,
    private readonly committedTarget: Map<string, SessionCoverage>,
    startByte: number,
    initialHeadAnchorBytes?: Buffer,
    initialTailAnchorBytes?: Buffer,
  ) {
    this.headAnchor =
      initialHeadAnchorBytes && initialHeadAnchorBytes.length > 0
        ? Buffer.from(initialHeadAnchorBytes)
        : Buffer.alloc(0);
    this.rollingAnchor =
      initialTailAnchorBytes && initialTailAnchorBytes.length > 0
        ? Buffer.from(initialTailAnchorBytes)
        : Buffer.alloc(0);
    this.pendingHeadAnchor = this.headAnchor;
    this.pendingRollingAnchor = this.rollingAnchor;
    this.completeEndBytes = startByte;
  }

  feed(chunk: Buffer): void {
    let lineStart = 0;
    while (lineStart < chunk.length) {
      const nl = chunk.indexOf(0x0a, lineStart);
      if (nl === -1) {
        const rest = chunk.subarray(lineStart);
        this.pendingHeadAnchor = appendHeadAnchor(this.pendingHeadAnchor, rest);
        this.pendingRollingAnchor = appendRollingAnchor(
          this.pendingRollingAnchor,
          rest,
        );
        this.carryByteLength += rest.length;
        this.lineDecoder ??= new StringDecoder('utf8');
        const decoded = this.lineDecoder.write(rest);
        if (decoded.length > 0) this.lineFragments.push(decoded);
        return;
      }

      const segmentWithNl = chunk.subarray(lineStart, nl + 1);
      if (this.carryByteLength > 0) {
        this.pendingHeadAnchor = appendHeadAnchor(
          this.pendingHeadAnchor,
          segmentWithNl,
        );
        this.pendingRollingAnchor = appendRollingAnchor(
          this.pendingRollingAnchor,
          segmentWithNl,
        );
        this.headAnchor = this.pendingHeadAnchor;
        this.rollingAnchor = this.pendingRollingAnchor;
        this.completeEndBytes += this.carryByteLength + segmentWithNl.length;
        this.carryByteLength = 0;

        const decoder = this.lineDecoder!;
        this.lineDecoder = undefined;
        if (nl > lineStart) {
          const decoded = decoder.write(chunk.subarray(lineStart, nl));
          if (decoded.length > 0) this.lineFragments.push(decoded);
        }
        const tail = decoder.end();
        if (tail.length > 0) this.lineFragments.push(tail);
        const rawLine = this.lineFragments.join('');
        this.lineFragments.length = 0;
        this.foldLine(rawLine);
      } else {
        this.headAnchor = appendHeadAnchor(this.headAnchor, segmentWithNl);
        this.rollingAnchor = appendRollingAnchor(
          this.rollingAnchor,
          segmentWithNl,
        );
        this.pendingHeadAnchor = this.headAnchor;
        this.pendingRollingAnchor = this.rollingAnchor;
        this.completeEndBytes += segmentWithNl.length;
        this.foldLine(chunk.toString('utf8', lineStart, nl));
      }
      lineStart = nl + 1;
    }
  }

  finish(): ParsedRangeResult {
    const trailing: CoverageRecord[] = [];
    if (this.carryByteLength > 0) {
      const decoder = this.lineDecoder;
      this.lineDecoder = undefined;
      if (decoder) {
        const tail = decoder.end();
        if (tail.length > 0) this.lineFragments.push(tail);
      }
      const rawLine = this.lineFragments.join('');
      this.lineFragments.length = 0;
      const trimmed = rawLine.trim();
      if (trimmed.length > 0) {
        for (const row of jsonl.parseLineTolerant<unknown>(
          trimmed,
          this.fileKey,
        )) {
          const parsed = toCoverageRecord(row);
          if (parsed) trailing.push(parsed);
        }
      }
    }
    return {
      completeEndBytes: this.completeEndBytes,
      headAnchorBytes: this.headAnchor,
      tailAnchorOffset: Math.max(
        0,
        this.completeEndBytes - this.rollingAnchor.length,
      ),
      tailAnchorBytes: this.rollingAnchor,
      trailing,
    };
  }

  private foldLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;
    for (const row of jsonl.parseLineTolerant<unknown>(trimmed, this.fileKey)) {
      const parsed = toCoverageRecord(row);
      if (parsed) foldCoverageRecord(this.committedTarget, parsed);
    }
  }
}

async function readExactHandleRangeAsync(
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
    if (bytesRead === 0) return undefined;
    got += bytesRead;
  }
  return buf;
}

async function verifyHandleAnchorsAsync(
  handle: fs.promises.FileHandle,
  expectedHeadAnchorBytes: Buffer,
  expectedTailAnchorOffset: number,
  expectedTailAnchorBytes: Buffer,
): Promise<boolean> {
  if (expectedHeadAnchorBytes.length > 0) {
    const head = await readExactHandleRangeAsync(
      handle,
      0,
      expectedHeadAnchorBytes.length,
    );
    if (!head || !head.equals(expectedHeadAnchorBytes)) return false;
  }
  if (expectedTailAnchorBytes.length > 0) {
    const tail = await readExactHandleRangeAsync(
      handle,
      expectedTailAnchorOffset,
      expectedTailAnchorBytes.length,
    );
    if (!tail || !tail.equals(expectedTailAnchorBytes)) return false;
  }
  return true;
}

function readExactFdRangeSync(
  fd: number,
  offset: number,
  length: number,
): Buffer | undefined {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const bytesRead = fs.readSync(fd, buf, got, length - got, offset + got);
    if (bytesRead === 0) return undefined;
    got += bytesRead;
  }
  return buf;
}

function verifyFdAnchorsSync(
  fd: number,
  expectedHeadAnchorBytes: Buffer,
  expectedTailAnchorOffset: number,
  expectedTailAnchorBytes: Buffer,
): boolean {
  if (expectedHeadAnchorBytes.length > 0) {
    const head = readExactFdRangeSync(fd, 0, expectedHeadAnchorBytes.length);
    if (!head || !head.equals(expectedHeadAnchorBytes)) return false;
  }
  if (expectedTailAnchorBytes.length > 0) {
    const tail = readExactFdRangeSync(
      fd,
      expectedTailAnchorOffset,
      expectedTailAnchorBytes.length,
    );
    if (!tail || !tail.equals(expectedTailAnchorBytes)) return false;
  }
  return true;
}

async function parseHandleByteRangeAsync(options: {
  handle: fs.promises.FileHandle;
  fileKey: string;
  committedTarget: Map<string, SessionCoverage>;
  startByte: number;
  targetSize: number;
  initialHeadAnchorBytes?: Buffer;
  initialTailAnchorBytes?: Buffer;
}): Promise<{ outcome: ParsedRangeResult; truncated: boolean }> {
  const {
    handle,
    fileKey,
    committedTarget,
    startByte,
    targetSize,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
  } = options;
  const parser = new CoverageChunkParser(
    fileKey,
    committedTarget,
    startByte,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
  );
  if (targetSize <= startByte) {
    return { outcome: parser.finish(), truncated: false };
  }
  const buffer = Buffer.allocUnsafe(
    Math.min(CHUNK_BYTES, targetSize - startByte),
  );
  let offset = startByte;
  while (offset < targetSize) {
    const toRead = Math.min(buffer.length, targetSize - offset);
    const { bytesRead } = await handle.read(buffer, 0, toRead, offset);
    if (bytesRead === 0) break;
    parser.feed(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return { outcome: parser.finish(), truncated: offset < targetSize };
}

function parseFdByteRangeSync(options: {
  fd: number;
  fileKey: string;
  committedTarget: Map<string, SessionCoverage>;
  startByte: number;
  targetSize: number;
  initialHeadAnchorBytes?: Buffer;
  initialTailAnchorBytes?: Buffer;
}): { outcome: ParsedRangeResult; truncated: boolean } {
  const {
    fd,
    fileKey,
    committedTarget,
    startByte,
    targetSize,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
  } = options;
  const parser = new CoverageChunkParser(
    fileKey,
    committedTarget,
    startByte,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
  );
  if (targetSize <= startByte) {
    return { outcome: parser.finish(), truncated: false };
  }
  const buffer = Buffer.allocUnsafe(
    Math.min(CHUNK_BYTES, targetSize - startByte),
  );
  let offset = startByte;
  while (offset < targetSize) {
    const toRead = Math.min(buffer.length, targetSize - offset);
    const bytesRead = fs.readSync(fd, buffer, 0, toRead, offset);
    if (bytesRead === 0) break;
    parser.feed(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return { outcome: parser.finish(), truncated: offset < targetSize };
}

function canResumeIncrementally(
  cached: CoverageCacheEntry,
  before: fs.BigIntStats,
): boolean {
  const size = Number(before.size);
  return (
    before.ino !== 0n &&
    before.dev === cached.dev &&
    before.ino === cached.ino &&
    before.size > cached.size &&
    size > cached.parsedBytes &&
    before.mtimeNs >= cached.mtimeNs
  );
}

function touchCacheEntry(key: string, entry: CoverageCacheEntry): void {
  coverageCache.delete(key);
  if (coverageCache.size >= MAX_CACHED_COVERAGE_FILES) {
    coverageCache.delete(coverageCache.keys().next().value!);
  }
  coverageCache.set(key, entry);
}

function applyIncrementalUpdateToCache(
  key: string,
  expectedEntry: CoverageCacheEntry,
  deltaCommitted: ReadonlyMap<string, SessionCoverage>,
  before: fs.BigIntStats,
  signature: string,
  outcome: ParsedRangeResult,
): void {
  if (
    coverageCache.get(key) !== expectedEntry ||
    expectedEntry.size >= before.size
  ) {
    return;
  }
  mergeCoverageMapInto(expectedEntry.committed, deltaCommitted);
  expectedEntry.size = before.size;
  expectedEntry.mtimeNs = before.mtimeNs;
  expectedEntry.ctimeNs = before.ctimeNs;
  expectedEntry.parsedBytes = outcome.completeEndBytes;
  expectedEntry.headAnchorBytes = outcome.headAnchorBytes;
  expectedEntry.tailAnchorOffset = outcome.tailAnchorOffset;
  expectedEntry.tailAnchorBytes = outcome.tailAnchorBytes;
  expectedEntry.trailing = outcome.trailing;
  expectedEntry.snapshotStamp = signature;
  touchCacheEntry(key, expectedEntry);
}

function storeFullCacheEntry(
  key: string,
  committed: Map<string, SessionCoverage>,
  before: fs.BigIntStats,
  signature: string,
  outcome: ParsedRangeResult,
): void {
  const concurrent = coverageCache.get(key);
  if (
    concurrent !== undefined &&
    concurrent.dev === before.dev &&
    concurrent.ino === before.ino &&
    concurrent.size > before.size &&
    concurrent.mtimeNs >= before.mtimeNs
  ) {
    return;
  }
  touchCacheEntry(key, {
    dev: before.dev,
    ino: before.ino,
    size: before.size,
    mtimeNs: before.mtimeNs,
    ctimeNs: before.ctimeNs,
    parsedBytes: outcome.completeEndBytes,
    headAnchorBytes: outcome.headAnchorBytes,
    tailAnchorOffset: outcome.tailAnchorOffset,
    tailAnchorBytes: outcome.tailAnchorBytes,
    committed,
    trailing: outcome.trailing,
    snapshotStamp: signature,
  });
}

async function openUsageFileForReadAsync(
  key: string,
): Promise<{ handle: fs.promises.FileHandle; allowCache: boolean }> {
  try {
    const handle = await openNoFollow(key, { nonBlocking: true });
    return { handle, allowCache: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || isUnverifiableIdentityError(error)) {
      // The authoritative ledger writer follows symlinks; degrade to a
      // non-blocking follow open (still checking isFile()) without caching.
      const flags =
        (fs.constants?.O_RDONLY ?? 0) | (fs.constants?.O_NONBLOCK ?? 0);
      const handle = await fs.promises.open(key, flags);
      return { handle, allowCache: false };
    }
    throw error;
  }
}

function openUsageFileForReadSync(key: string): {
  fd: number;
  allowCache: boolean;
} {
  try {
    const fd = openSyncNoFollow(key, { nonBlocking: true });
    return { fd, allowCache: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || isUnverifiableIdentityError(error)) {
      const flags =
        (fs.constants?.O_RDONLY ?? 0) | (fs.constants?.O_NONBLOCK ?? 0);
      const fd = fs.openSync(key, flags);
      return { fd, allowCache: false };
    }
    throw error;
  }
}

async function loadCoverageViewAsyncUncoalesced(
  key: string,
): Promise<CoverageView | null> {
  const generation = cacheGeneration;
  let handle: fs.promises.FileHandle | undefined;
  try {
    const opened = await openUsageFileForReadAsync(key);
    handle = opened.handle;
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      coverageCache.delete(key);
      return null;
    }

    const signature = fileStamp(before);
    const cached = opened.allowCache ? coverageCache.get(key) : undefined;
    if (cached && cached.snapshotStamp === signature) {
      const racy = isWithinRacyMtimeWindow(before);
      const anchorsStillValid =
        !racy ||
        ((cached.parsedBytes > 0 || before.size === 0n) &&
          (await verifyHandleAnchorsAsync(
            handle,
            cached.headAnchorBytes,
            cached.tailAnchorOffset,
            cached.tailAnchorBytes,
          )));
      if (anchorsStillValid) {
        touchCacheEntry(key, cached);
        return { base: cached.committed, trailing: cached.trailing };
      }
    }

    const targetSize = Number(before.size);
    if (
      cached &&
      canResumeIncrementally(cached, before) &&
      (await verifyHandleAnchorsAsync(
        handle,
        cached.headAnchorBytes,
        cached.tailAnchorOffset,
        cached.tailAnchorBytes,
      ))
    ) {
      const deltaCommitted = new Map<string, SessionCoverage>();
      const { outcome, truncated } = await parseHandleByteRangeAsync({
        handle,
        fileKey: key,
        committedTarget: deltaCommitted,
        startByte: cached.parsedBytes,
        targetSize,
        initialHeadAnchorBytes: cached.headAnchorBytes,
        initialTailAnchorBytes: cached.tailAnchorBytes,
      });
      if (
        !truncated &&
        generation === cacheGeneration &&
        signature === fileStamp(await handle.stat({ bigint: true }))
      ) {
        applyIncrementalUpdateToCache(
          key,
          cached,
          deltaCommitted,
          before,
          signature,
          outcome,
        );
        if (coverageCache.get(key) === cached) {
          return { base: cached.committed, trailing: cached.trailing };
        }
      }
      return {
        base: cached.committed,
        delta: deltaCommitted,
        trailing: outcome.trailing,
      };
    }

    if (cached && coverageCache.get(key) === cached) {
      coverageCache.delete(key);
    }
    const committed = new Map<string, SessionCoverage>();
    const { outcome, truncated } = await parseHandleByteRangeAsync({
      handle,
      fileKey: key,
      committedTarget: committed,
      startByte: 0,
      targetSize,
    });
    if (
      opened.allowCache &&
      before.ino !== 0n &&
      !truncated &&
      generation === cacheGeneration &&
      signature === fileStamp(await handle.stat({ bigint: true }))
    ) {
      storeFullCacheEntry(key, committed, before, signature, outcome);
    } else if (generation === cacheGeneration) {
      coverageCache.delete(key);
    }
    return { base: committed, trailing: outcome.trailing };
  } catch (error) {
    if (generation === cacheGeneration) {
      coverageCache.delete(key);
    }
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      debugLogger.debug(
        `usage-coverage-index: failed to read '${key}': ${error}`,
      );
    }
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function loadCoverageViewAsync(
  usagePath: string,
): Promise<CoverageView | null> {
  const key = path.resolve(usagePath);
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;
  const promise = loadCoverageViewAsyncUncoalesced(key).finally(() => {
    if (inFlightRefreshes.get(key) === promise) {
      inFlightRefreshes.delete(key);
    }
  });
  inFlightRefreshes.set(key, promise);
  return promise;
}

function loadCoverageViewSync(usagePath: string): CoverageView | null {
  const key = path.resolve(usagePath);
  let fd: number | undefined;
  try {
    const opened = openUsageFileForReadSync(key);
    fd = opened.fd;
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) {
      coverageCache.delete(key);
      return null;
    }

    const signature = fileStamp(before);
    const cached = opened.allowCache ? coverageCache.get(key) : undefined;
    if (cached && cached.snapshotStamp === signature) {
      const racy = isWithinRacyMtimeWindow(before);
      const anchorsStillValid =
        !racy ||
        ((cached.parsedBytes > 0 || before.size === 0n) &&
          verifyFdAnchorsSync(
            fd,
            cached.headAnchorBytes,
            cached.tailAnchorOffset,
            cached.tailAnchorBytes,
          ));
      if (anchorsStillValid) {
        touchCacheEntry(key, cached);
        return { base: cached.committed, trailing: cached.trailing };
      }
    }

    const targetSize = Number(before.size);
    if (
      cached &&
      canResumeIncrementally(cached, before) &&
      verifyFdAnchorsSync(
        fd,
        cached.headAnchorBytes,
        cached.tailAnchorOffset,
        cached.tailAnchorBytes,
      )
    ) {
      const deltaCommitted = new Map<string, SessionCoverage>();
      const { outcome, truncated } = parseFdByteRangeSync({
        fd,
        fileKey: key,
        committedTarget: deltaCommitted,
        startByte: cached.parsedBytes,
        targetSize,
        initialHeadAnchorBytes: cached.headAnchorBytes,
        initialTailAnchorBytes: cached.tailAnchorBytes,
      });
      if (
        !truncated &&
        signature === fileStamp(fs.fstatSync(fd, { bigint: true }))
      ) {
        applyIncrementalUpdateToCache(
          key,
          cached,
          deltaCommitted,
          before,
          signature,
          outcome,
        );
        return { base: cached.committed, trailing: cached.trailing };
      }
      return {
        base: cached.committed,
        delta: deltaCommitted,
        trailing: outcome.trailing,
      };
    }

    if (cached && coverageCache.get(key) === cached) {
      coverageCache.delete(key);
    }
    const committed = new Map<string, SessionCoverage>();
    const { outcome, truncated } = parseFdByteRangeSync({
      fd,
      fileKey: key,
      committedTarget: committed,
      startByte: 0,
      targetSize,
    });
    if (
      opened.allowCache &&
      before.ino !== 0n &&
      !truncated &&
      signature === fileStamp(fs.fstatSync(fd, { bigint: true }))
    ) {
      storeFullCacheEntry(key, committed, before, signature, outcome);
    } else {
      coverageCache.delete(key);
    }
    return { base: committed, trailing: outcome.trailing };
  } catch (error) {
    coverageCache.delete(key);
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      debugLogger.debug(
        `usage-coverage-index: failed to read '${key}' sync: ${error}`,
      );
    }
    return null;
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

export async function readTranscriptHeaderIdentityForSalvage(
  transcriptPath: string,
  retainRows: (line: string, filePath: string) => string[],
): Promise<TranscriptHeaderPrefetchResult> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await openNoFollow(transcriptPath, { nonBlocking: true }).catch(
      async (error: unknown) => {
        if (!isUnverifiableIdentityError(error)) throw error;
        return fs.promises.open(
          transcriptPath,
          fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
        );
      },
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
      debugLogger.debug(
        `prepareUsageBeforeTranscriptDeletion: cannot open ${transcriptPath}: ${error}`,
      );
      return { kind: 'skip' };
    }
    return { kind: 'fallback' };
  }

  try {
    const st = await handle.stat();
    if (!st.isFile()) return { kind: 'skip' };
    // A zero-byte transcript may still carry records in its telemetry sidecar.
    if (st.size === 0) return { kind: 'fallback' };

    // Probe one byte past st.size (capped at the prefetch window) so
    // `bytesRead < toRead` proves true kernel EOF even if the file grows
    // between stat() and read().
    const toRead = Math.min(st.size + 1, TRANSCRIPT_HEADER_PREFETCH_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = await readRangeAsync(handle, buf, toRead, 0);
    const view = buf.subarray(0, bytesRead);
    const reachedEof = bytesRead < toRead;

    let lineStart = 0;
    while (lineStart < view.length) {
      const nl = view.indexOf(0x0a, lineStart);
      if (nl === -1 && !reachedEof) return { kind: 'fallback' };
      const lineEnd = nl === -1 ? view.length : nl;
      const rawLine = view.toString('utf8', lineStart, lineEnd);
      for (const line of retainRows(rawLine, transcriptPath)) {
        if (line.trim().length === 0) continue;
        const recs = jsonl.parseLineTolerant<ChatRecord>(line, transcriptPath);
        if (recs.length > 0) {
          const candidateHeader = recs[0]!;
          if (
            typeof candidateHeader.sessionId === 'string' &&
            candidateHeader.sessionId.length > 0 &&
            typeof candidateHeader.cwd === 'string'
          ) {
            return {
              kind: 'header',
              sessionId: candidateHeader.sessionId,
              project: resolveTranscriptStorageProject(
                candidateHeader.cwd,
                transcriptPath,
              ),
            };
          }
          return { kind: 'fallback' };
        }
      }
      if (nl === -1) break;
      lineStart = nl + 1;
    }
    return { kind: 'fallback' };
  } catch {
    return { kind: 'fallback' };
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function hasAuthoritativeLegacyCoverage(
  usagePath: string,
  sessionId: string,
  project: string,
): Promise<boolean> {
  if (!sessionId) return false;
  const view = await loadCoverageViewAsync(usagePath);
  return view ? viewHasAuthoritativeLegacy(view, sessionId, project) : false;
}

export async function isUsageCoveredAsync(
  usagePath: string,
  target: CoverageTarget,
): Promise<boolean> {
  if (!target.sessionId) return false;
  const view = await loadCoverageViewAsync(usagePath);
  return view ? viewCoversTarget(view, target) : false;
}

export function isUsageCoveredSync(
  usagePath: string,
  target: CoverageTarget,
): boolean {
  if (!target.sessionId) return false;
  const view = loadCoverageViewSync(usagePath);
  return view ? viewCoversTarget(view, target) : false;
}

/**
 * Advances the cached coverage entry after a synchronous append so subsequent
 * checks hit the cache without re-reading the ledger. Only performs an
 * incremental tail read (or a single-chunk seed for tiny newly-created ledgers);
 * never triggers a full-file sync scan or throws.
 */
export function recordUsageCommittedInCoverageCache(usagePath: string): void {
  const key = path.resolve(usagePath);
  let fd: number | undefined;
  try {
    const cached = coverageCache.get(key);
    const opened = openUsageFileForReadSync(key);
    fd = opened.fd;
    if (!opened.allowCache) {
      coverageCache.delete(key);
      return;
    }
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.ino === 0n) {
      coverageCache.delete(key);
      return;
    }
    const signature = fileStamp(before);
    const targetSize = Number(before.size);

    if (cached) {
      if (cached.snapshotStamp === signature) return;
      if (!canResumeIncrementally(cached, before)) {
        coverageCache.delete(key);
        return;
      }
      if (targetSize - cached.parsedBytes > MAX_POST_APPEND_INCREMENTAL_BYTES) {
        return;
      }
      if (
        !verifyFdAnchorsSync(
          fd,
          cached.headAnchorBytes,
          cached.tailAnchorOffset,
          cached.tailAnchorBytes,
        )
      ) {
        coverageCache.delete(key);
        return;
      }
      const deltaCommitted = new Map<string, SessionCoverage>();
      const { outcome, truncated } = parseFdByteRangeSync({
        fd,
        fileKey: key,
        committedTarget: deltaCommitted,
        startByte: cached.parsedBytes,
        targetSize,
        initialHeadAnchorBytes: cached.headAnchorBytes,
        initialTailAnchorBytes: cached.tailAnchorBytes,
      });
      if (
        !truncated &&
        signature === fileStamp(fs.fstatSync(fd, { bigint: true }))
      ) {
        applyIncrementalUpdateToCache(
          key,
          cached,
          deltaCommitted,
          before,
          signature,
          outcome,
        );
      }
      return;
    }

    if (targetSize <= CHUNK_BYTES) {
      const committed = new Map<string, SessionCoverage>();
      const { outcome, truncated } = parseFdByteRangeSync({
        fd,
        fileKey: key,
        committedTarget: committed,
        startByte: 0,
        targetSize,
      });
      if (
        !truncated &&
        signature === fileStamp(fs.fstatSync(fd, { bigint: true }))
      ) {
        storeFullCacheEntry(key, committed, before, signature, outcome);
      }
    }
  } catch {
    coverageCache.delete(key);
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
