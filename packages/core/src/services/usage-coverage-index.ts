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
const MAX_SYNC_INCREMENTAL_BYTES = 1024 * 1024;
const MAX_SYNC_SOURCE_READ_BYTES = 256 * 1024;
const MAX_SCAN_CATCHUP_ROUNDS = 2;
const HEAD_ANCHOR_BYTES = 128;
const LAST_LINE_HEAD_BYTES = 128;
const TAIL_ANCHOR_BYTES = 128;
// Linux coarse kernel timestamps can leave mtime/ctime unchanged across an
// immediate same-size rewrite; verify anchors while the file mtime is fresh.
const RACY_MTIME_GUARD_MS = 2_000;

interface CoverageSource {
  /** Absolute byte offset where the source physical line starts. */
  offset: number;
  /** Raw byte length of the source physical line (may include trailing '\n'). */
  length: number;
  /**
   * Cache epoch at which the bytes at this location were parsed. Older epochs
   * become suspect after an incremental resume because the prefix could have
   * been rewritten in place before the append.
   */
  epoch: number;
}

interface CoverageWindow {
  startTime: number;
  timestamp: number;
  source?: CoverageSource;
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
  legacySource?: CoverageSource;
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
  source?: CoverageSource;
}

interface ExpectedCoverageSource {
  sessionId: string;
  project: string | undefined;
  hasAuthoritativeLegacy: boolean;
  startTime: number;
  timestamp: number;
}

interface CoverageMatch {
  source?: CoverageSource;
  expected: ExpectedCoverageSource;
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
  lastLineHeadOffset: number;
  lastLineHeadBytes: Buffer;
  epoch: number;
  capturedWhileRacy: boolean;
  prefixUnverified?: boolean;
  committed: Map<string, SessionCoverage>;
  trailing: CoverageRecord[];
  snapshotStamp: string;
}

export type UsageCoverageStatus = 'covered' | 'uncovered' | 'unverified';

interface CoverageView {
  dev: bigint;
  ino: bigint;
  epoch: number;
  signature: string;
  verifySources?: boolean;
  prefixUnverified?: boolean;
  base: ReadonlyMap<string, SessionCoverage>;
  delta?: ReadonlyMap<string, SessionCoverage>;
  trailing: readonly CoverageRecord[];
}

type MatchVerification = 'valid' | 'invalid' | 'unverified';

interface ParsedRangeResult {
  completeEndBytes: number;
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
  lastLineHeadOffset: number;
  lastLineHeadBytes: Buffer;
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
  source?: CoverageSource,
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
  windows.splice(firstGe, removeEnd - firstGe, {
    startTime,
    timestamp,
    source,
  });
}

function cloneSource(
  source: CoverageSource | undefined,
): CoverageSource | undefined {
  return source ? { ...source } : undefined;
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
  if (state.hasAuthoritativeLegacy) {
    if (record.hasAuthoritativeLegacy && record.source) {
      state.legacySource = record.source;
    }
    return;
  }
  if (record.hasAuthoritativeLegacy) {
    state.hasAuthoritativeLegacy = true;
    state.legacySource = record.source;
    state.windows.length = 0;
    return;
  }
  addWindow(state.windows, record.startTime, record.timestamp, record.source);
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
        legacySource: cloneSource(incoming.legacySource),
        windows: incoming.hasAuthoritativeLegacy
          ? []
          : incoming.windows.map((w) => ({
              startTime: w.startTime,
              timestamp: w.timestamp,
              source: cloneSource(w.source),
            })),
      };
      target.set(key, dest);
      continue;
    }
    if (dest.hasAuthoritativeLegacy) {
      if (incoming.hasAuthoritativeLegacy && incoming.legacySource) {
        dest.legacySource = cloneSource(incoming.legacySource);
      }
      continue;
    }
    if (incoming.hasAuthoritativeLegacy) {
      dest.hasAuthoritativeLegacy = true;
      dest.legacySource = cloneSource(incoming.legacySource);
      dest.windows.length = 0;
      continue;
    }
    for (const w of incoming.windows) {
      addWindow(dest.windows, w.startTime, w.timestamp, cloneSource(w.source));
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

function findLegacyMatch(
  view: CoverageView,
  sessionId: string,
  project: string,
): CoverageMatch | undefined {
  const expected: ExpectedCoverageSource = {
    sessionId,
    project,
    hasAuthoritativeLegacy: true,
    startTime: 0,
    timestamp: 0,
  };
  for (const record of view.trailing) {
    if (recordMatchesLegacy(record, sessionId, project)) {
      return { source: record.source, expected };
    }
  }
  const key = coverageKey(sessionId, project);
  const deltaState = view.delta?.get(key);
  if (deltaState?.hasAuthoritativeLegacy) {
    return { source: deltaState.legacySource, expected };
  }
  const baseState = view.base.get(key);
  if (baseState?.hasAuthoritativeLegacy) {
    return { source: baseState.legacySource, expected };
  }
  return undefined;
}

function findWindowMatchInState(
  state: SessionCoverage | undefined,
  target: CoverageTarget,
): CoverageMatch | undefined {
  if (!state) return undefined;
  if (state.hasAuthoritativeLegacy) {
    return {
      source: state.legacySource,
      expected: {
        sessionId: target.sessionId,
        project: target.project,
        hasAuthoritativeLegacy: true,
        startTime: 0,
        timestamp: 0,
      },
    };
  }
  const prevIdx = findLastStartAtOrBefore(state.windows, target.startTime);
  if (prevIdx < 0) return undefined;
  const window = state.windows[prevIdx]!;
  if (window.timestamp < target.timestamp) return undefined;
  return {
    source: window.source,
    expected: {
      sessionId: target.sessionId,
      project: target.project,
      hasAuthoritativeLegacy: false,
      startTime: window.startTime,
      timestamp: window.timestamp,
    },
  };
}

function findTargetMatch(
  view: CoverageView,
  target: CoverageTarget,
): CoverageMatch | undefined {
  for (const record of view.trailing) {
    if (recordCoversTarget(record, target)) {
      return {
        source: record.source,
        expected: {
          sessionId: record.sessionId,
          project: record.project,
          hasAuthoritativeLegacy: record.hasAuthoritativeLegacy,
          startTime: record.startTime,
          timestamp: record.timestamp,
        },
      };
    }
  }
  const key = coverageKey(target.sessionId, target.project);
  const deltaMatch = findWindowMatchInState(view.delta?.get(key), target);
  if (deltaMatch) return deltaMatch;
  return findWindowMatchInState(view.base.get(key), target);
}

function coverageRecordMatchesExpected(
  record: CoverageRecord,
  expected: ExpectedCoverageSource,
): boolean {
  if (
    record.sessionId !== expected.sessionId ||
    record.project !== expected.project ||
    record.hasAuthoritativeLegacy !== expected.hasAuthoritativeLegacy
  ) {
    return false;
  }
  if (record.hasAuthoritativeLegacy) return true;
  return (
    record.startTime === expected.startTime &&
    record.timestamp === expected.timestamp
  );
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
  private lastLineHeadOffset = 0;
  private lastLineHeadBytes: Buffer = Buffer.alloc(0);
  private currentLineHeadOffset: number | undefined;
  private currentLineHead: Buffer = Buffer.alloc(0);

  constructor(
    private readonly fileKey: string,
    private readonly committedTarget: Map<string, SessionCoverage>,
    startByte: number,
    private readonly trustedEpoch: number,
    initialHeadAnchorBytes?: Buffer,
    initialTailAnchorBytes?: Buffer,
    initialLastLineHeadOffset?: number,
    initialLastLineHeadBytes?: Buffer,
  ) {
    this.headAnchor =
      initialHeadAnchorBytes && initialHeadAnchorBytes.length > 0
        ? Buffer.from(initialHeadAnchorBytes)
        : Buffer.alloc(0);
    this.rollingAnchor =
      initialTailAnchorBytes && initialTailAnchorBytes.length > 0
        ? Buffer.from(initialTailAnchorBytes)
        : Buffer.alloc(0);
    this.lastLineHeadOffset = initialLastLineHeadOffset ?? 0;
    this.lastLineHeadBytes =
      initialLastLineHeadBytes && initialLastLineHeadBytes.length > 0
        ? Buffer.from(initialLastLineHeadBytes)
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
        this.beginOrContinueLineHead(this.completeEndBytes);
        this.appendLineHead(rest);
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
      const lineOffset = this.completeEndBytes;
      this.beginOrContinueLineHead(lineOffset);
      this.appendLineHead(segmentWithNl);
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
        const lineByteLength = this.carryByteLength + segmentWithNl.length;
        this.completeEndBytes += lineByteLength;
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
        this.foldLine(rawLine, lineOffset, lineByteLength);
        this.commitCurrentLineHead(lineOffset);
      } else {
        this.headAnchor = appendHeadAnchor(this.headAnchor, segmentWithNl);
        this.rollingAnchor = appendRollingAnchor(
          this.rollingAnchor,
          segmentWithNl,
        );
        this.pendingHeadAnchor = this.headAnchor;
        this.pendingRollingAnchor = this.rollingAnchor;
        this.completeEndBytes += segmentWithNl.length;
        this.foldLine(
          chunk.toString('utf8', lineStart, nl),
          lineOffset,
          segmentWithNl.length,
        );
        this.commitCurrentLineHead(lineOffset);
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
        const trailingOffset = this.completeEndBytes;
        const trailingLength = this.carryByteLength;
        for (const row of jsonl.parseLineTolerant<unknown>(
          trimmed,
          this.fileKey,
        )) {
          const parsed = toCoverageRecord(row);
          if (parsed) {
            parsed.source = {
              offset: trailingOffset,
              length: trailingLength,
              epoch: this.trustedEpoch,
            };
            trailing.push(parsed);
          }
        }
      }
    }
    const hasTrailingBytes = this.carryByteLength > 0;
    const lastLineHeadOffset =
      hasTrailingBytes && this.currentLineHeadOffset !== undefined
        ? this.currentLineHeadOffset
        : this.lastLineHeadOffset;
    const lastLineHeadBytes =
      hasTrailingBytes && this.currentLineHeadOffset !== undefined
        ? this.currentLineHead
        : this.lastLineHeadBytes;
    const endBytes = this.completeEndBytes + this.carryByteLength;
    const endAnchorBytes = hasTrailingBytes
      ? this.pendingRollingAnchor
      : this.rollingAnchor;
    const headAnchorBytes = hasTrailingBytes
      ? this.pendingHeadAnchor
      : this.headAnchor;
    return {
      completeEndBytes: this.completeEndBytes,
      headAnchorBytes,
      tailAnchorOffset: Math.max(0, endBytes - endAnchorBytes.length),
      tailAnchorBytes: endAnchorBytes,
      lastLineHeadOffset,
      lastLineHeadBytes,
      trailing,
    };
  }

  private beginOrContinueLineHead(offset: number): void {
    if (this.currentLineHeadOffset === undefined) {
      this.currentLineHeadOffset = offset;
      this.currentLineHead = Buffer.alloc(0);
    }
  }

  private appendLineHead(bytes: Buffer): void {
    if (this.currentLineHead.length >= LAST_LINE_HEAD_BYTES) return;
    const remaining = LAST_LINE_HEAD_BYTES - this.currentLineHead.length;
    const take = bytes.subarray(0, Math.min(bytes.length, remaining));
    this.currentLineHead =
      this.currentLineHead.length === 0
        ? Buffer.from(take)
        : Buffer.concat([this.currentLineHead, take]);
  }

  private commitCurrentLineHead(offset: number): void {
    this.lastLineHeadOffset = offset;
    this.lastLineHeadBytes = this.currentLineHead;
    this.currentLineHeadOffset = undefined;
    this.currentLineHead = Buffer.alloc(0);
  }

  private foldLine(
    rawLine: string,
    lineOffset: number,
    lineByteLength: number,
  ): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;
    for (const row of jsonl.parseLineTolerant<unknown>(trimmed, this.fileKey)) {
      const parsed = toCoverageRecord(row);
      if (parsed) {
        parsed.source = {
          offset: lineOffset,
          length: lineByteLength,
          epoch: this.trustedEpoch,
        };
        foldCoverageRecord(this.committedTarget, parsed);
      }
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
  expectedLastLineHeadOffset: number,
  expectedLastLineHeadBytes: Buffer,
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
  if (expectedLastLineHeadBytes.length > 0) {
    const lastLineHead = await readExactHandleRangeAsync(
      handle,
      expectedLastLineHeadOffset,
      expectedLastLineHeadBytes.length,
    );
    if (!lastLineHead || !lastLineHead.equals(expectedLastLineHeadBytes)) {
      return false;
    }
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
  expectedLastLineHeadOffset: number,
  expectedLastLineHeadBytes: Buffer,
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
  if (expectedLastLineHeadBytes.length > 0) {
    const lastLineHead = readExactFdRangeSync(
      fd,
      expectedLastLineHeadOffset,
      expectedLastLineHeadBytes.length,
    );
    if (!lastLineHead || !lastLineHead.equals(expectedLastLineHeadBytes)) {
      return false;
    }
  }
  return true;
}

async function parseHandleByteRangeAsync(options: {
  handle: fs.promises.FileHandle;
  fileKey: string;
  committedTarget: Map<string, SessionCoverage>;
  startByte: number;
  targetSize: number;
  trustedEpoch: number;
  initialHeadAnchorBytes?: Buffer;
  initialTailAnchorBytes?: Buffer;
  initialLastLineHeadOffset?: number;
  initialLastLineHeadBytes?: Buffer;
}): Promise<{ outcome: ParsedRangeResult; truncated: boolean }> {
  const {
    handle,
    fileKey,
    committedTarget,
    startByte,
    targetSize,
    trustedEpoch,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
    initialLastLineHeadOffset,
    initialLastLineHeadBytes,
  } = options;
  const parser = new CoverageChunkParser(
    fileKey,
    committedTarget,
    startByte,
    trustedEpoch,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
    initialLastLineHeadOffset,
    initialLastLineHeadBytes,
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
  trustedEpoch: number;
  initialHeadAnchorBytes?: Buffer;
  initialTailAnchorBytes?: Buffer;
  initialLastLineHeadOffset?: number;
  initialLastLineHeadBytes?: Buffer;
}): { outcome: ParsedRangeResult; truncated: boolean } {
  const {
    fd,
    fileKey,
    committedTarget,
    startByte,
    targetSize,
    trustedEpoch,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
    initialLastLineHeadOffset,
    initialLastLineHeadBytes,
  } = options;
  const parser = new CoverageChunkParser(
    fileKey,
    committedTarget,
    startByte,
    trustedEpoch,
    initialHeadAnchorBytes,
    initialTailAnchorBytes,
    initialLastLineHeadOffset,
    initialLastLineHeadBytes,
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
  epoch: number,
  prefixUnverified: boolean,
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
  expectedEntry.lastLineHeadOffset = outcome.lastLineHeadOffset;
  expectedEntry.lastLineHeadBytes = outcome.lastLineHeadBytes;
  expectedEntry.epoch = epoch;
  expectedEntry.capturedWhileRacy =
    expectedEntry.capturedWhileRacy || isWithinRacyMtimeWindow(before);
  expectedEntry.prefixUnverified = prefixUnverified;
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
  epoch: number,
  prefixUnverified = false,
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
    lastLineHeadOffset: outcome.lastLineHeadOffset,
    lastLineHeadBytes: outcome.lastLineHeadBytes,
    epoch,
    capturedWhileRacy: isWithinRacyMtimeWindow(before),
    prefixUnverified,
    committed,
    trailing: outcome.trailing,
    snapshotStamp: signature,
  });
}

function viewFromEntry(
  entry: CoverageCacheEntry,
  verifySources = false,
): CoverageView {
  return {
    dev: entry.dev,
    ino: entry.ino,
    epoch: entry.epoch,
    signature: entry.snapshotStamp,
    verifySources,
    prefixUnverified: entry.prefixUnverified === true,
    base: entry.committed,
    trailing: entry.trailing,
  };
}

function viewFromState(
  stat: fs.BigIntStats,
  epoch: number,
  base: ReadonlyMap<string, SessionCoverage>,
  trailing: readonly CoverageRecord[],
  delta?: ReadonlyMap<string, SessionCoverage>,
  prefixUnverified = false,
): CoverageView {
  return {
    dev: stat.dev,
    ino: stat.ino,
    epoch,
    signature: fileStamp(stat),
    prefixUnverified,
    base,
    delta,
    trailing,
  };
}

async function verifyPathIdentityAsync(
  key: string,
  dev: bigint,
  ino: bigint,
): Promise<boolean> {
  try {
    const st = await fs.promises.stat(key, { bigint: true });
    return st.isFile() && st.dev === dev && st.ino === ino;
  } catch {
    return false;
  }
}

async function verifyPathSignatureAsync(
  key: string,
  signature: string,
): Promise<boolean> {
  try {
    const st = await fs.promises.stat(key, { bigint: true });
    return st.isFile() && fileStamp(st) === signature;
  } catch {
    return false;
  }
}

async function verifyViewSnapshotAsync(
  key: string,
  view: CoverageView,
): Promise<boolean> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openUsageFileForReadAsync(key);
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || fileStamp(st) !== view.signature) return false;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
  try {
    const st = await fs.promises.stat(key, { bigint: true });
    return st.isFile() && st.dev === view.dev && st.ino === view.ino;
  } catch {
    return false;
  }
}

function verifyViewSnapshotSync(key: string, view: CoverageView): boolean {
  let fd: number | undefined;
  try {
    fd = openUsageFileForReadSync(key);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || fileStamp(st) !== view.signature) return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
  try {
    const st = fs.statSync(key, { bigint: true });
    return st.isFile() && st.dev === view.dev && st.ino === view.ino;
  } catch {
    return false;
  }
}

async function openUsageFileForReadAsync(
  key: string,
): Promise<fs.promises.FileHandle> {
  try {
    return await openNoFollow(key, { nonBlocking: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || isUnverifiableIdentityError(error)) {
      // The authoritative ledger writer follows symlinks; degrade to a
      // non-blocking follow open. Cache entries remain safe because their
      // signature carries the target's dev/ino plus size/mtime/ctime.
      const flags =
        (fs.constants?.O_RDONLY ?? 0) | (fs.constants?.O_NONBLOCK ?? 0);
      return fs.promises.open(key, flags);
    }
    throw error;
  }
}

function openUsageFileForReadSync(key: string): number {
  try {
    return openSyncNoFollow(key, { nonBlocking: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || isUnverifiableIdentityError(error)) {
      const flags =
        (fs.constants?.O_RDONLY ?? 0) | (fs.constants?.O_NONBLOCK ?? 0);
      return fs.openSync(key, flags);
    }
    throw error;
  }
}

interface SettledRange {
  outcome: ParsedRangeResult;
  stat: fs.BigIntStats;
  signature: string;
  epoch: number;
  caughtUp: boolean;
}

async function settleAppendedGrowthAsync(options: {
  handle: fs.promises.FileHandle;
  fileKey: string;
  committedTarget: Map<string, SessionCoverage>;
  parsedStat: fs.BigIntStats;
  parsedSignature: string;
  parsedEpoch: number;
  outcome: ParsedRangeResult;
  identity: { dev: bigint; ino: bigint };
}): Promise<SettledRange | null> {
  let { outcome, parsedStat, parsedSignature, parsedEpoch } = options;
  let caughtUp = false;
  for (let round = 0; round <= MAX_SCAN_CATCHUP_ROUNDS; round++) {
    const after = await options.handle.stat({ bigint: true });
    if (
      !after.isFile() ||
      after.dev !== options.identity.dev ||
      after.ino !== options.identity.ino
    ) {
      return null;
    }
    if (
      !(await verifyPathIdentityAsync(
        options.fileKey,
        options.identity.dev,
        options.identity.ino,
      ))
    ) {
      return null;
    }
    const afterSig = fileStamp(after);
    if (afterSig === parsedSignature) {
      return {
        outcome,
        stat: after,
        signature: afterSig,
        epoch: parsedEpoch,
        caughtUp,
      };
    }
    if (after.size <= parsedStat.size) {
      return null;
    }
    if (round === MAX_SCAN_CATCHUP_ROUNDS) {
      return null;
    }
    if (outcome.headAnchorBytes.length > 0) {
      const head = await readExactHandleRangeAsync(
        options.handle,
        0,
        outcome.headAnchorBytes.length,
      );
      if (!head || !head.equals(outcome.headAnchorBytes)) return null;
    }
    parsedEpoch += 1;
    const next = await parseHandleByteRangeAsync({
      handle: options.handle,
      fileKey: options.fileKey,
      committedTarget: options.committedTarget,
      startByte: outcome.completeEndBytes,
      targetSize: Number(after.size),
      trustedEpoch: parsedEpoch,
      initialHeadAnchorBytes: outcome.headAnchorBytes,
      initialTailAnchorBytes: outcome.tailAnchorBytes,
      initialLastLineHeadOffset: outcome.lastLineHeadOffset,
      initialLastLineHeadBytes: outcome.lastLineHeadBytes,
    });
    if (next.truncated) return null;
    caughtUp = true;
    outcome = next.outcome;
    parsedStat = after;
    parsedSignature = afterSig;
  }
  return null;
}

async function loadCoverageViewAsyncUncoalesced(
  key: string,
): Promise<CoverageView | null> {
  const generation = cacheGeneration;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openUsageFileForReadAsync(key);
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      coverageCache.delete(key);
      return null;
    }

    const signature = fileStamp(before);
    const cached = coverageCache.get(key);
    if (cached && cached.snapshotStamp === signature) {
      const needsRacyGuard =
        isWithinRacyMtimeWindow(before) || cached.capturedWhileRacy;
      const anchorsStillValid =
        !needsRacyGuard ||
        ((cached.parsedBytes > 0 || before.size === 0n) &&
          (await verifyHandleAnchorsAsync(
            handle,
            cached.headAnchorBytes,
            cached.tailAnchorOffset,
            cached.tailAnchorBytes,
            cached.lastLineHeadOffset,
            cached.lastLineHeadBytes,
          )));
      if (anchorsStillValid) {
        touchCacheEntry(key, cached);
        return viewFromEntry(cached, needsRacyGuard);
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
        cached.lastLineHeadOffset,
        cached.lastLineHeadBytes,
      ))
    ) {
      const deltaCommitted = new Map<string, SessionCoverage>();
      const parsed = await parseHandleByteRangeAsync({
        handle,
        fileKey: key,
        committedTarget: deltaCommitted,
        startByte: cached.parsedBytes,
        targetSize,
        trustedEpoch: cached.epoch + 1,
        initialHeadAnchorBytes: cached.headAnchorBytes,
        initialTailAnchorBytes: cached.tailAnchorBytes,
        initialLastLineHeadOffset: cached.lastLineHeadOffset,
        initialLastLineHeadBytes: cached.lastLineHeadBytes,
      });
      if (parsed.truncated) {
        if (generation === cacheGeneration) coverageCache.delete(key);
        return null;
      }
      const settled = await settleAppendedGrowthAsync({
        handle,
        fileKey: key,
        committedTarget: deltaCommitted,
        parsedStat: before,
        parsedSignature: signature,
        parsedEpoch: cached.epoch + 1,
        outcome: parsed.outcome,
        identity: { dev: before.dev, ino: before.ino },
      });
      if (!settled) {
        if (generation === cacheGeneration) coverageCache.delete(key);
        return null;
      }
      if (generation === cacheGeneration) {
        applyIncrementalUpdateToCache(
          key,
          cached,
          deltaCommitted,
          settled.stat,
          settled.signature,
          settled.outcome,
          settled.epoch,
          true,
        );
        if (coverageCache.get(key) === cached) {
          return viewFromEntry(cached);
        }
      }
      return viewFromState(
        settled.stat,
        settled.epoch,
        cached.committed,
        settled.outcome.trailing,
        deltaCommitted,
        true,
      );
    }

    if (cached && coverageCache.get(key) === cached) {
      coverageCache.delete(key);
    }
    const committed = new Map<string, SessionCoverage>();
    const parsed = await parseHandleByteRangeAsync({
      handle,
      fileKey: key,
      committedTarget: committed,
      startByte: 0,
      targetSize,
      trustedEpoch: 1,
    });
    if (parsed.truncated) {
      if (generation === cacheGeneration) coverageCache.delete(key);
      return null;
    }
    const settled = await settleAppendedGrowthAsync({
      handle,
      fileKey: key,
      committedTarget: committed,
      parsedStat: before,
      parsedSignature: signature,
      parsedEpoch: 1,
      outcome: parsed.outcome,
      identity: { dev: before.dev, ino: before.ino },
    });
    if (!settled) {
      if (generation === cacheGeneration) coverageCache.delete(key);
      return null;
    }
    if (generation === cacheGeneration && before.ino !== 0n) {
      storeFullCacheEntry(
        key,
        committed,
        settled.stat,
        settled.signature,
        settled.outcome,
        settled.epoch,
        settled.caughtUp,
      );
    } else if (generation === cacheGeneration) {
      coverageCache.delete(key);
    }
    return viewFromState(
      settled.stat,
      settled.epoch,
      committed,
      settled.outcome.trailing,
      undefined,
      settled.caughtUp,
    );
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

function loadCoverageViewAsyncShared(
  key: string,
): Promise<CoverageView | null> {
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;
  const promise = (async (): Promise<CoverageView | null> => {
    const view = await loadCoverageViewAsyncUncoalesced(key);
    if (!view) return null;
    if (await verifyViewSnapshotAsync(key, view)) return view;
    const cached = coverageCache.get(key);
    if (cached && cached.snapshotStamp === view.signature) {
      coverageCache.delete(key);
    }
    const fresh = await loadCoverageViewAsyncUncoalesced(key);
    if (!fresh) return null;
    return (await verifyViewSnapshotAsync(key, fresh)) ? fresh : null;
  })().finally(() => {
    if (inFlightRefreshes.get(key) === promise) {
      inFlightRefreshes.delete(key);
    }
  });
  inFlightRefreshes.set(key, promise);
  return promise;
}

async function loadCoverageViewAsync(
  usagePath: string,
  allowRetry = true,
): Promise<CoverageView | null> {
  const key = path.resolve(usagePath);
  const view = await loadCoverageViewAsyncShared(key);
  if (!view) return null;
  if (await verifyPathSignatureAsync(key, view.signature)) return view;
  invalidateCacheIfSignatureMatches(key, view);
  if (allowRetry) return loadCoverageViewAsync(usagePath, false);
  return null;
}

interface SyncCoverageLoadResult {
  view: CoverageView | null;
  unverified: boolean;
}

function loadCoverageViewSyncUnchecked(key: string): SyncCoverageLoadResult {
  let fd: number | undefined;
  try {
    fd = openUsageFileForReadSync(key);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) {
      coverageCache.delete(key);
      return { view: null, unverified: false };
    }

    const signature = fileStamp(before);
    const cached = coverageCache.get(key);
    if (cached && cached.snapshotStamp === signature) {
      const needsRacyGuard =
        isWithinRacyMtimeWindow(before) || cached.capturedWhileRacy;
      const anchorsStillValid =
        !needsRacyGuard ||
        ((cached.parsedBytes > 0 || before.size === 0n) &&
          verifyFdAnchorsSync(
            fd,
            cached.headAnchorBytes,
            cached.tailAnchorOffset,
            cached.tailAnchorBytes,
            cached.lastLineHeadOffset,
            cached.lastLineHeadBytes,
          ));
      if (anchorsStillValid) {
        touchCacheEntry(key, cached);
        return {
          view: viewFromEntry(cached, needsRacyGuard),
          unverified: false,
        };
      }
    }

    const targetSize = Number(before.size);
    if (cached && canResumeIncrementally(cached, before)) {
      if (targetSize - cached.parsedBytes > MAX_SYNC_INCREMENTAL_BYTES) {
        return { view: null, unverified: true };
      }
      if (
        verifyFdAnchorsSync(
          fd,
          cached.headAnchorBytes,
          cached.tailAnchorOffset,
          cached.tailAnchorBytes,
          cached.lastLineHeadOffset,
          cached.lastLineHeadBytes,
        )
      ) {
        const deltaCommitted = new Map<string, SessionCoverage>();
        const parsed = parseFdByteRangeSync({
          fd,
          fileKey: key,
          committedTarget: deltaCommitted,
          startByte: cached.parsedBytes,
          targetSize,
          trustedEpoch: cached.epoch + 1,
          initialHeadAnchorBytes: cached.headAnchorBytes,
          initialTailAnchorBytes: cached.tailAnchorBytes,
          initialLastLineHeadOffset: cached.lastLineHeadOffset,
          initialLastLineHeadBytes: cached.lastLineHeadBytes,
        });
        if (
          parsed.truncated ||
          signature !== fileStamp(fs.fstatSync(fd, { bigint: true }))
        ) {
          coverageCache.delete(key);
          return { view: null, unverified: true };
        }
        applyIncrementalUpdateToCache(
          key,
          cached,
          deltaCommitted,
          before,
          signature,
          parsed.outcome,
          cached.epoch + 1,
          true,
        );
        if (coverageCache.get(key) === cached) {
          return { view: viewFromEntry(cached), unverified: false };
        }
        return {
          view: viewFromState(
            before,
            cached.epoch + 1,
            cached.committed,
            parsed.outcome.trailing,
            deltaCommitted,
            true,
          ),
          unverified: false,
        };
      }
    }

    if (cached && coverageCache.get(key) === cached) {
      coverageCache.delete(key);
    }
    if (targetSize > MAX_SYNC_INCREMENTAL_BYTES) {
      return { view: null, unverified: true };
    }
    const committed = new Map<string, SessionCoverage>();
    const parsed = parseFdByteRangeSync({
      fd,
      fileKey: key,
      committedTarget: committed,
      startByte: 0,
      targetSize,
      trustedEpoch: 1,
    });
    if (
      parsed.truncated ||
      signature !== fileStamp(fs.fstatSync(fd, { bigint: true }))
    ) {
      coverageCache.delete(key);
      return { view: null, unverified: true };
    }
    if (before.ino !== 0n) {
      storeFullCacheEntry(key, committed, before, signature, parsed.outcome, 1);
    } else {
      coverageCache.delete(key);
    }
    return {
      view: viewFromState(before, 1, committed, parsed.outcome.trailing),
      unverified: false,
    };
  } catch (error) {
    coverageCache.delete(key);
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      debugLogger.debug(
        `usage-coverage-index: failed to read '${key}' sync: ${error}`,
      );
    }
    return { view: null, unverified: code !== 'ENOENT' };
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

function loadCoverageViewSyncWithStatus(
  usagePath: string,
): SyncCoverageLoadResult {
  const key = path.resolve(usagePath);
  const loaded = loadCoverageViewSyncUnchecked(key);
  if (!loaded.view) return loaded;
  if (!verifyViewSnapshotSync(key, loaded.view)) {
    const cached = coverageCache.get(key);
    if (cached && cached.snapshotStamp === loaded.view.signature) {
      coverageCache.delete(key);
    }
    return { view: null, unverified: true };
  }
  return loaded;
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

function parseCoverageBytesForKey(
  bytes: Buffer,
  key: string,
): CoverageRecord[] {
  const trimmed = bytes.toString('utf8').trim();
  if (!trimmed) return [];
  const records: CoverageRecord[] = [];
  for (const row of jsonl.parseLineTolerant<unknown>(trimmed, key)) {
    const parsed = toCoverageRecord(row);
    if (parsed) records.push(parsed);
  }
  return records;
}

async function verifyMatchAsync(
  key: string,
  view: CoverageView,
  match: CoverageMatch,
): Promise<MatchVerification> {
  if (!match.source) return 'unverified';
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openUsageFileForReadAsync(key);
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || st.dev !== view.dev || st.ino !== view.ino) {
      return 'unverified';
    }
    if (
      match.source.offset < 0 ||
      match.source.length <= 0 ||
      BigInt(match.source.offset + match.source.length) > st.size
    ) {
      return 'invalid';
    }
    const bytes = await readExactHandleRangeAsync(
      handle,
      match.source.offset,
      match.source.length,
    );
    if (!bytes) return 'unverified';
    for (const record of parseCoverageBytesForKey(bytes, key)) {
      if (coverageRecordMatchesExpected(record, match.expected)) {
        match.source.epoch = view.epoch;
        return 'valid';
      }
    }
    return 'invalid';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? 'invalid'
      : 'unverified';
  } finally {
    await handle?.close().catch(() => {});
  }
}

function verifyMatchSync(
  key: string,
  view: CoverageView,
  match: CoverageMatch,
): MatchVerification {
  if (!match.source) return 'unverified';
  if (match.source.length > MAX_SYNC_SOURCE_READ_BYTES) {
    return 'unverified';
  }
  let fd: number | undefined;
  try {
    fd = openUsageFileForReadSync(key);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== view.dev || st.ino !== view.ino) {
      return 'unverified';
    }
    if (
      match.source.offset < 0 ||
      match.source.length <= 0 ||
      BigInt(match.source.offset + match.source.length) > st.size
    ) {
      return 'invalid';
    }
    const bytes = readExactFdRangeSync(
      fd,
      match.source.offset,
      match.source.length,
    );
    if (!bytes) return 'unverified';
    for (const record of parseCoverageBytesForKey(bytes, key)) {
      if (coverageRecordMatchesExpected(record, match.expected)) {
        match.source.epoch = view.epoch;
        return 'valid';
      }
    }
    return 'invalid';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? 'invalid'
      : 'unverified';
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

function invalidateCacheIfIdentityMatches(
  key: string,
  view: CoverageView,
): void {
  const cached = coverageCache.get(key);
  if (cached && cached.dev === view.dev && cached.ino === view.ino) {
    coverageCache.delete(key);
  }
}

function invalidateCacheIfSignatureMatches(
  key: string,
  view: CoverageView,
): void {
  const cached = coverageCache.get(key);
  if (cached && cached.snapshotStamp === view.signature) {
    coverageCache.delete(key);
  }
}

async function queryCoverageAsync(
  usagePath: string,
  findMatch: (view: CoverageView) => CoverageMatch | undefined,
  allowRefresh = true,
): Promise<UsageCoverageStatus> {
  const key = path.resolve(usagePath);
  const view = await loadCoverageViewAsync(usagePath);
  if (!view) return 'uncovered';
  const match = findMatch(view);
  if (!match || !match.source) {
    if (view.prefixUnverified) {
      if (allowRefresh) {
        invalidateCacheIfSignatureMatches(key, view);
        return queryCoverageAsync(usagePath, findMatch, false);
      }
      return 'unverified';
    }
    return view.verifySources ? 'unverified' : 'uncovered';
  }
  if (!view.verifySources && match.source.epoch === view.epoch) {
    return 'covered';
  }
  const verification = await verifyMatchAsync(key, view, match);
  if (verification === 'valid') return 'covered';
  if (verification === 'invalid') {
    invalidateCacheIfIdentityMatches(key, view);
    return 'uncovered';
  }
  return 'unverified';
}

function queryCoverageSync(
  usagePath: string,
  findMatch: (view: CoverageView) => CoverageMatch | undefined,
): UsageCoverageStatus {
  const key = path.resolve(usagePath);
  const loaded = loadCoverageViewSyncWithStatus(usagePath);
  if (!loaded.view) return loaded.unverified ? 'unverified' : 'uncovered';
  const view = loaded.view;
  const match = findMatch(view);
  if (!match || !match.source) {
    return view.prefixUnverified || view.verifySources
      ? 'unverified'
      : 'uncovered';
  }
  if (!view.verifySources && match.source.epoch === view.epoch) {
    return 'covered';
  }
  const verification = verifyMatchSync(key, view, match);
  if (verification === 'valid') return 'covered';
  if (verification === 'invalid') {
    invalidateCacheIfIdentityMatches(key, view);
    return 'uncovered';
  }
  return 'unverified';
}

export async function checkAuthoritativeLegacyCoverage(
  usagePath: string,
  sessionId: string,
  project: string,
): Promise<UsageCoverageStatus> {
  if (!sessionId) return 'uncovered';
  return queryCoverageAsync(usagePath, (view) =>
    findLegacyMatch(view, sessionId, project),
  );
}

export async function hasAuthoritativeLegacyCoverage(
  usagePath: string,
  sessionId: string,
  project: string,
): Promise<boolean> {
  return (
    (await checkAuthoritativeLegacyCoverage(usagePath, sessionId, project)) ===
    'covered'
  );
}

export async function checkUsageCoverageAsync(
  usagePath: string,
  target: CoverageTarget,
): Promise<UsageCoverageStatus> {
  if (!target.sessionId) return 'uncovered';
  return queryCoverageAsync(usagePath, (view) => findTargetMatch(view, target));
}

export async function isUsageCoveredAsync(
  usagePath: string,
  target: CoverageTarget,
): Promise<boolean> {
  return (await checkUsageCoverageAsync(usagePath, target)) === 'covered';
}

export function checkUsageCoverageSync(
  usagePath: string,
  target: CoverageTarget,
): UsageCoverageStatus {
  if (!target.sessionId) return 'uncovered';
  return queryCoverageSync(usagePath, (view) => findTargetMatch(view, target));
}

export function isUsageCoveredSync(
  usagePath: string,
  target: CoverageTarget,
): boolean {
  return checkUsageCoverageSync(usagePath, target) === 'covered';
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
    fd = openUsageFileForReadSync(key);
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
      if (targetSize - cached.parsedBytes > MAX_SYNC_INCREMENTAL_BYTES) {
        return;
      }
      if (
        !verifyFdAnchorsSync(
          fd,
          cached.headAnchorBytes,
          cached.tailAnchorOffset,
          cached.tailAnchorBytes,
          cached.lastLineHeadOffset,
          cached.lastLineHeadBytes,
        )
      ) {
        coverageCache.delete(key);
        return;
      }
      const deltaCommitted = new Map<string, SessionCoverage>();
      const parsed = parseFdByteRangeSync({
        fd,
        fileKey: key,
        committedTarget: deltaCommitted,
        startByte: cached.parsedBytes,
        targetSize,
        trustedEpoch: cached.epoch + 1,
        initialHeadAnchorBytes: cached.headAnchorBytes,
        initialTailAnchorBytes: cached.tailAnchorBytes,
        initialLastLineHeadOffset: cached.lastLineHeadOffset,
        initialLastLineHeadBytes: cached.lastLineHeadBytes,
      });
      if (
        parsed.truncated ||
        signature !== fileStamp(fs.fstatSync(fd, { bigint: true }))
      ) {
        coverageCache.delete(key);
        return;
      }
      applyIncrementalUpdateToCache(
        key,
        cached,
        deltaCommitted,
        before,
        signature,
        parsed.outcome,
        cached.epoch + 1,
        cached.prefixUnverified === true,
      );
      return;
    }

    if (targetSize <= CHUNK_BYTES) {
      const committed = new Map<string, SessionCoverage>();
      const parsed = parseFdByteRangeSync({
        fd,
        fileKey: key,
        committedTarget: committed,
        startByte: 0,
        targetSize,
        trustedEpoch: 1,
      });
      if (
        !parsed.truncated &&
        signature === fileStamp(fs.fstatSync(fd, { bigint: true }))
      ) {
        storeFullCacheEntry(
          key,
          committed,
          before,
          signature,
          parsed.outcome,
          1,
        );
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

function estimateRetainedBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 8;
  if (Buffer.isBuffer(value)) return value.length + 16;
  if (typeof value === 'string') return value.length * 2 + 16;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return 8;
  }
  if (depth >= 8) return 0;
  if (Array.isArray(value)) {
    let total = 24;
    for (const item of value) total += estimateRetainedBytes(item, depth + 1);
    return total;
  }
  if (value instanceof Map) {
    let total = 32;
    for (const [key, item] of value) {
      total +=
        estimateRetainedBytes(key, depth + 1) +
        estimateRetainedBytes(item, depth + 1);
    }
    return total;
  }
  if (typeof value === 'object') {
    let total = 16;
    for (const [key, item] of Object.entries(value)) {
      total += key.length * 2 + estimateRetainedBytes(item, depth + 1);
    }
    return total;
  }
  return 0;
}

export function getUsageCoverageIndexStatsForTesting(): {
  cachedPaths: number;
  sessionKeys: number;
  windows: number;
  trailingRecords: number;
  estimatedRetainedBytes: number;
} {
  let sessionKeys = 0;
  let windows = 0;
  let trailingRecords = 0;
  let estimatedRetainedBytes = 0;
  for (const entry of coverageCache.values()) {
    estimatedRetainedBytes += estimateRetainedBytes(entry);
    sessionKeys += entry.committed.size;
    trailingRecords += entry.trailing.length;
    for (const state of entry.committed.values()) {
      windows += state.windows.length;
    }
  }
  return {
    cachedPaths: coverageCache.size,
    sessionKeys,
    windows,
    trailingRecords,
    estimatedRetainedBytes,
  };
}
