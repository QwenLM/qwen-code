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
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '../utils/no-follow-open.js';
import { resetUsageCoverageIndexCacheForTesting } from './usage-coverage-index.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

const debugLogger = createDebugLogger('USAGE_HISTORY');

const MAX_CACHED_HISTORY_FILES = 16;
const HEAD_ANCHOR_BYTES = 128;
const TAIL_ANCHOR_BYTES = 256;
const LOCK_RETRY_TIMEOUT_MS = 250;
const LOCK_RETRY_STEP_MS = 5;
const STALE_LOCK_AGE_MS = 5_000;
const LOCK_REFRESH_INTERVAL_MS = 1_000;

interface IncrementalUsageHistoryEntry {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  /** Byte offset immediately after the last complete '\n' folded into `committedRecords`. */
  parsedBytes: number;
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
  committedContentBytes: number;
  committedRecords: readonly UsageSummaryRecord[];
  snapshotStamp: string;
  snapshotRecords: UsageSummaryRecord[];
}

const historyCache = new Map<string, IncrementalUsageHistoryEntry>();

export function resetPersistedUsageHistoryIncrementalCacheForTesting(): void {
  historyCache.clear();
  resetUsageCoverageIndexCacheForTesting();
}

function fileStamp(st: fs.BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
  }
  return value;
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

interface ParsedRangeOutcome {
  committedRecords: UsageSummaryRecord[];
  trailingRecords: UsageSummaryRecord[];
  committedContentBytes: number;
  trailingContentBytes: number;
  completeEndBytes: number;
  headAnchorBytes: Buffer;
  tailAnchorOffset: number;
  tailAnchorBytes: Buffer;
}

async function readExactHandleRange(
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

async function verifyHandleAnchors(
  handle: fs.promises.FileHandle,
  expectedHeadAnchorBytes: Buffer,
  expectedTailAnchorOffset: number,
  expectedTailAnchorBytes: Buffer,
): Promise<boolean> {
  if (expectedHeadAnchorBytes.length > 0) {
    const head = await readExactHandleRange(
      handle,
      0,
      expectedHeadAnchorBytes.length,
    );
    if (!head || !head.equals(expectedHeadAnchorBytes)) return false;
  }
  if (expectedTailAnchorBytes.length > 0) {
    const tail = await readExactHandleRange(
      handle,
      expectedTailAnchorOffset,
      expectedTailAnchorBytes.length,
    );
    if (!tail || !tail.equals(expectedTailAnchorBytes)) return false;
  }
  return true;
}

async function readUsageHistoryByteRange(options: {
  handle: fs.promises.FileHandle;
  key: string;
  startByte: number;
  endByteInclusive: number;
  initialHeadAnchorBytes?: Buffer;
  initialAnchorBytes?: Buffer;
  filter: (record: UsageSummaryRecord) => boolean;
}): Promise<ParsedRangeOutcome> {
  const {
    handle,
    key,
    startByte,
    endByteInclusive,
    initialHeadAnchorBytes,
    initialAnchorBytes,
    filter,
  } = options;

  let headAnchor: Buffer =
    initialHeadAnchorBytes && initialHeadAnchorBytes.length > 0
      ? Buffer.from(initialHeadAnchorBytes)
      : Buffer.alloc(0);
  let rollingAnchor: Buffer =
    initialAnchorBytes && initialAnchorBytes.length > 0
      ? Buffer.from(initialAnchorBytes)
      : Buffer.alloc(0);

  if (endByteInclusive < startByte) {
    return {
      committedRecords: [],
      trailingRecords: [],
      committedContentBytes: 0,
      trailingContentBytes: 0,
      completeEndBytes: startByte,
      headAnchorBytes: headAnchor,
      tailAnchorOffset: Math.max(0, startByte - rollingAnchor.length),
      tailAnchorBytes: rollingAnchor,
    };
  }

  // Let the stream finish naturally to EOF with autoClose:false so `handle`
  // stays open for the post-read stat check; calling stream.destroy() would
  // close the underlying FileHandle even when autoClose is false.
  const stream = handle.createReadStream({
    autoClose: false,
    start: startByte,
    end: endByteInclusive,
  });

  const committedRecords: UsageSummaryRecord[] = [];
  const trailingRecords: UsageSummaryRecord[] = [];
  let committedContentBytes = 0;
  let trailingContentBytes = 0;
  let carry: Buffer = Buffer.alloc(0);
  let completeEndBytes = startByte;

  const parseLine = (rawLine: string, target: UsageSummaryRecord[]): number => {
    const trimmed = rawLine.trim();
    if (!trimmed) return 0;
    const bytes = Buffer.byteLength(trimmed);
    for (const row of jsonl.parseLineTolerantWithIntegrity<UsageSummaryRecord>(
      trimmed,
      key,
    ).records) {
      if (filter(row)) target.push(deepFreeze(row));
    }
    return bytes;
  };

  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : Buffer.from(rawChunk as string, 'utf8');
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
      committedContentBytes += parseLine(
        fullLineBuf.toString('utf8'),
        committedRecords,
      );
      lineStart = i + 1;
    }
    if (lineStart < chunk.length) {
      const rest = chunk.subarray(lineStart);
      carry =
        carry.length > 0 ? Buffer.concat([carry, rest]) : Buffer.from(rest);
    }
  }

  if (carry.length > 0) {
    trailingContentBytes = parseLine(carry.toString('utf8'), trailingRecords);
  }

  return {
    committedRecords,
    trailingRecords,
    committedContentBytes,
    trailingContentBytes,
    completeEndBytes,
    headAnchorBytes: headAnchor,
    tailAnchorOffset: Math.max(0, completeEndBytes - rollingAnchor.length),
    tailAnchorBytes: rollingAnchor,
  };
}

function canResumeUsageHistoryIncrementally(
  cached: IncrementalUsageHistoryEntry,
  before: fs.BigIntStats,
  maxBytes: number,
): boolean {
  const size = Number(before.size);
  if (
    before.ino === 0n ||
    before.dev !== cached.dev ||
    before.ino !== cached.ino ||
    size < cached.parsedBytes ||
    before.mtimeNs < cached.mtimeNs ||
    size > maxBytes
  ) {
    return false;
  }
  if (
    before.size === cached.size &&
    (before.mtimeNs !== cached.mtimeNs || before.ctimeNs !== cached.ctimeNs)
  ) {
    return false;
  }
  return size > cached.parsedBytes;
}

/**
 * Incrementally loads append-only `usage_record.jsonl` by `(dev, ino, parsedBytes)`
 * with a trailing-byte anchor check so appended records parse only the new tail
 * while truncation, inode replacement, or in-place rewrites fall back to a full read.
 */
export async function loadPersistedUsageHistoryIncremental(
  file: string,
  filter: (record: UsageSummaryRecord) => boolean,
  options: { maxEntries: number; maxBytes: number },
): Promise<UsageSummaryRecord[]> {
  const key = path.resolve(file);
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await openNoFollow(key, { nonBlocking: true });
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) {
      debugLogger.debug(
        `loadPersistedUsageHistoryCached: '${key}' is not a regular file; treating the history as empty`,
      );
      return [];
    }
    const signature = fileStamp(before);
    const cached = historyCache.get(key);
    if (cached && cached.snapshotStamp === signature) {
      historyCache.delete(key);
      historyCache.set(key, cached);
      return cached.snapshotRecords;
    }

    const targetSize = Number(before.size);
    let committedRecords: UsageSummaryRecord[] | undefined;
    let trailingRecords: UsageSummaryRecord[] = [];
    let committedContentBytes = 0;
    let trailingContentBytes = 0;
    let parsedBytes = 0;
    let headAnchorBytes: Buffer = Buffer.alloc(0);
    let tailAnchorOffset = 0;
    let tailAnchorBytes: Buffer = Buffer.alloc(0);

    if (
      cached &&
      canResumeUsageHistoryIncrementally(cached, before, options.maxBytes) &&
      (await verifyHandleAnchors(
        handle,
        cached.headAnchorBytes,
        cached.tailAnchorOffset,
        cached.tailAnchorBytes,
      ))
    ) {
      const delta = await readUsageHistoryByteRange({
        handle,
        key,
        startByte: cached.parsedBytes,
        endByteInclusive: targetSize - 1,
        initialHeadAnchorBytes: cached.headAnchorBytes,
        initialAnchorBytes: cached.tailAnchorBytes,
        filter,
      });
      committedRecords =
        delta.committedRecords.length > 0
          ? [...cached.committedRecords, ...delta.committedRecords]
          : [...cached.committedRecords];
      trailingRecords = delta.trailingRecords;
      committedContentBytes =
        cached.committedContentBytes + delta.committedContentBytes;
      trailingContentBytes = delta.trailingContentBytes;
      parsedBytes = delta.completeEndBytes;
      headAnchorBytes = delta.headAnchorBytes;
      tailAnchorOffset = delta.tailAnchorOffset;
      tailAnchorBytes = delta.tailAnchorBytes;
    }

    if (committedRecords === undefined) {
      historyCache.delete(key);
      if (targetSize === 0) {
        committedRecords = [];
      } else {
        const full = await readUsageHistoryByteRange({
          handle,
          key,
          startByte: 0,
          endByteInclusive: targetSize - 1,
          filter,
        });
        committedRecords = full.committedRecords;
        trailingRecords = full.trailingRecords;
        committedContentBytes = full.committedContentBytes;
        trailingContentBytes = full.trailingContentBytes;
        parsedBytes = full.completeEndBytes;
        headAnchorBytes = full.headAnchorBytes;
        tailAnchorOffset = full.tailAnchorOffset;
        tailAnchorBytes = full.tailAnchorBytes;
      }
    }

    Object.freeze(committedRecords);
    const snapshotRecords =
      trailingRecords.length > 0
        ? Object.freeze([...committedRecords, ...trailingRecords])
        : committedRecords;
    const totalContentBytes = committedContentBytes + trailingContentBytes;

    // The ledger is append-only and never compacted, so bound what stays
    // resident; an oversized ledger keeps the read-and-release behaviour.
    if (
      before.ino !== 0n &&
      snapshotRecords.length <= options.maxEntries &&
      totalContentBytes <= options.maxBytes &&
      signature === fileStamp(await handle.stat({ bigint: true }))
    ) {
      const concurrent = historyCache.get(key);
      const concurrentIsNewerSameFile =
        concurrent !== undefined &&
        concurrent.dev === before.dev &&
        concurrent.ino === before.ino &&
        concurrent.size > before.size;
      if (!concurrentIsNewerSameFile) {
        historyCache.delete(key);
        if (historyCache.size >= MAX_CACHED_HISTORY_FILES) {
          historyCache.delete(historyCache.keys().next().value!);
        }
        historyCache.set(key, {
          dev: before.dev,
          ino: before.ino,
          size: before.size,
          mtimeNs: before.mtimeNs,
          ctimeNs: before.ctimeNs,
          parsedBytes,
          headAnchorBytes,
          tailAnchorOffset,
          tailAnchorBytes,
          committedContentBytes,
          committedRecords,
          snapshotStamp: signature,
          snapshotRecords: snapshotRecords as UsageSummaryRecord[],
        });
      }
    } else {
      historyCache.delete(key);
    }
    return snapshotRecords as UsageSummaryRecord[];
  } catch (error) {
    historyCache.delete(key);
    // The authoritative ledger's writer follows symlinks on purpose, so a
    // stricter read policy would leave it write-only: every load would see an
    // empty history and re-append rebuilt records to a file it cannot read.
    if (
      (error as NodeJS.ErrnoException)?.code === 'ELOOP' ||
      isUnverifiableIdentityError(error)
    ) {
      debugLogger.debug(
        `loadPersistedUsageHistoryCached: '${key}' refused a no-follow open (${error}); reading it the way the writer opens it`,
      );
      try {
        return (await jsonl.read<UsageSummaryRecord>(key)).filter(filter);
      } catch (fallbackError) {
        debugLogger.debug(
          `loadPersistedUsageHistoryCached: failed to read usage file '${key}' (${
            (fallbackError as NodeJS.ErrnoException)?.code ?? 'unknown'
          }): ${fallbackError}`,
        );
        return [];
      }
    }
    debugLogger.debug(
      `loadPersistedUsageHistoryCached: failed to read usage file '${key}' (${
        (error as NodeJS.ErrnoException)?.code ?? 'unknown'
      }): ${error}`,
    );
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

const sleepArray = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepArray, 0, 0, ms);
}

function acquireUsageRecordLockSync(
  filePath: string,
): { lockPath: string; dev: bigint; ino: bigint } | undefined {
  let target = path.resolve(filePath);
  try {
    target = fs.realpathSync(target);
  } catch {
    try {
      target = path.join(
        fs.realpathSync(path.dirname(target)),
        path.basename(target),
      );
    } catch {
      // Parent dir may not exist yet; lock alongside the resolved path.
    }
  }
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const lockPath = `${target}.lock`;
  const deadline = Date.now() + LOCK_RETRY_TIMEOUT_MS;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        return { lockPath, dev: st.dev, ino: st.ino };
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        return undefined;
      }
      try {
        const existing = fs.lstatSync(lockPath, { bigint: true });
        const ageMs = Date.now() - Number(existing.mtimeNs / 1_000_000n);
        if (ageMs > STALE_LOCK_AGE_MS && existing.isFile()) {
          // Only reclaim locks whose identity is unchanged since lstat.
          const again = fs.lstatSync(lockPath, { bigint: true });
          if (
            again.dev === existing.dev &&
            again.ino === existing.ino &&
            again.mtimeNs === existing.mtimeNs
          ) {
            reclaimStaleLockSync(lockPath, again);
            continue;
          }
        }
      } catch {
        // Lock disappeared or cannot be inspected; retry until deadline.
      }
      if (Date.now() >= deadline) {
        return undefined;
      }
      sleepSync(LOCK_RETRY_STEP_MS);
    }
  }
}

/**
 * Reclaims a stale lock by renaming it to a private path before unlinking, so
 * a fresh lock a racing reclaimer acquires between the identity check and the
 * rename is never deleted in the two-party race: if the rename moved a
 * different inode than the one verified stale, it is hard-linked back under a
 * bounded retry that re-checks the lock path. A failed rename (ENOENT) means
 * another reclaimer already removed the stale lock. Residual window: a third
 * appender keeping the lock path occupied, or a filesystem without hard-link
 * support, can exhaust the restore retry; the quarantined fresh lock is then
 * left in place as an inert orphan (a 0-byte file with no automatic
 * reclamation, produced only by this rare exhaustion path) with a debug
 * trace, rather than deleting the live holder's only lock copy.
 */
function reclaimStaleLockSync(lockPath: string, stale: fs.BigIntStats): void {
  const quarantined = `${lockPath}.reclaim.${randomUUID()}`;
  try {
    fs.renameSync(lockPath, quarantined);
  } catch {
    // Another reclaimer removed the stale lock first; retry until deadline.
    return;
  }
  const moved = fs.lstatSync(quarantined, { bigint: true });
  if (
    moved.dev === stale.dev &&
    moved.ino === stale.ino &&
    moved.mtimeNs === stale.mtimeNs
  ) {
    fs.unlinkSync(quarantined);
    return;
  }
  // The rename moved a fresh lock acquired after our identity check. Restore
  // it without clobbering any newer lock, and never unlink the quarantine
  // while it is the live holder's only lock copy.
  const deadline = Date.now() + LOCK_RETRY_TIMEOUT_MS;
  while (true) {
    let current: fs.BigIntStats | undefined;
    try {
      current = fs.lstatSync(lockPath, { bigint: true });
    } catch {
      // lockPath is absent or uninspectable; attempt the restore below.
    }
    if (current && current.dev === moved.dev && current.ino === moved.ino) {
      // The moved inode is already back at lockPath; drop our redundant copy.
      fs.unlinkSync(quarantined);
      return;
    }
    if (!current) {
      try {
        fs.linkSync(quarantined, lockPath);
        fs.unlinkSync(quarantined);
        return;
      } catch {
        // A newer lock appeared between the check and the link; re-check.
      }
    }
    if (Date.now() >= deadline) {
      debugLogger.debug(
        `reclaimStaleLockSync: could not restore '${quarantined}' to '${lockPath}' within ${LOCK_RETRY_TIMEOUT_MS}ms; leaving the quarantined fresh lock in place`,
      );
      return;
    }
    sleepSync(LOCK_RETRY_STEP_MS);
  }
}

/**
 * Refreshes the lock's mtime so a long batch held under one lock is not
 * mistaken for a stale lock by a concurrent reclaimer. Only touches the lock
 * while it still has the identity acquired by this appender.
 */
function refreshUsageRecordLockSync(lock: {
  lockPath: string;
  dev: bigint;
  ino: bigint;
}): void {
  try {
    const current = fs.lstatSync(lock.lockPath, { bigint: true });
    if (current.dev === lock.dev && current.ino === lock.ino) {
      const now = new Date();
      fs.utimesSync(lock.lockPath, now, now);
    }
  } catch {
    // Lock vanished or cannot be refreshed; release re-checks identity.
  }
}

function releaseUsageRecordLockSync(lock: {
  lockPath: string;
  dev: bigint;
  ino: bigint;
}): void {
  try {
    const current = fs.lstatSync(lock.lockPath, { bigint: true });
    if (current.dev === lock.dev && current.ino === lock.ino) {
      fs.unlinkSync(lock.lockPath);
    }
  } catch {
    // Lock already removed.
  }
}

/**
 * Serializes synchronous appends to `usage_record.jsonl` across concurrent
 * processes via a short-lived advisory lockfile so large JSONL lines and
 * multi-record batches cannot interleave or glue together. The lock's mtime is
 * refreshed periodically so a long batch is not reclaimed mid-append, and a
 * bounded-wait failure degrades to an unlocked append (availability over
 * serialization) with a debug trace.
 */
export function appendUsageRecordsLockedSync(
  filePath: string,
  records: readonly UsageSummaryRecord[],
): void {
  if (records.length === 0) return;
  const lock = acquireUsageRecordLockSync(filePath);
  if (!lock) {
    debugLogger.debug(
      `appendUsageRecordsLockedSync: could not acquire '${filePath}.lock' within ${LOCK_RETRY_TIMEOUT_MS}ms; appending without serialization`,
    );
  }
  let lastRefreshMs = Date.now();
  try {
    for (const record of records) {
      if (lock && Date.now() - lastRefreshMs >= LOCK_REFRESH_INTERVAL_MS) {
        refreshUsageRecordLockSync(lock);
        lastRefreshMs = Date.now();
      }
      jsonl.writeLineSync(filePath, record);
    }
  } finally {
    if (lock) {
      releaseUsageRecordLockSync(lock);
    }
  }
}

async function isDirectoryMissing(dir: string): Promise<boolean> {
  try {
    const st = await fs.promises.stat(dir);
    return !st.isDirectory();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * Prunes cached transcript paths that no longer exist on disk from a persisted
 * usage-summary snapshot while preserving entries inside directories that had
 * a real transient discovery error (e.g. `EACCES`). Missing `chats/` dirs
 * (`ENOENT` / `ENOTDIR`) never suppress pruning of other directories or their
 * own removed transcripts.
 */
export async function pruneZombieSummaryCacheEntries(
  entries: Map<string, unknown>,
  discoveredExistingPaths: ReadonlySet<string>,
  failedDiscoveryDirs: ReadonlySet<string>,
): Promise<boolean> {
  let pruned = false;
  let normalizedDiscovered: Set<string> | undefined;
  const dirMissingCache = new Map<string, boolean>();
  for (const existingPath of [...entries.keys()]) {
    if (discoveredExistingPaths.has(existingPath)) continue;
    if (!normalizedDiscovered) {
      normalizedDiscovered = new Set<string>();
      for (const p of discoveredExistingPaths) {
        normalizedDiscovered.add(path.resolve(p));
      }
    }
    if (normalizedDiscovered.has(path.resolve(existingPath))) continue;
    const parentDir = path.resolve(path.dirname(existingPath));
    if (failedDiscoveryDirs.has(parentDir)) {
      let missing = dirMissingCache.get(parentDir);
      if (missing === undefined) {
        missing = await isDirectoryMissing(parentDir);
        dirMissingCache.set(parentDir, missing);
      }
      if (!missing) continue;
    }
    entries.delete(existingPath);
    pruned = true;
  }
  return pruned;
}
