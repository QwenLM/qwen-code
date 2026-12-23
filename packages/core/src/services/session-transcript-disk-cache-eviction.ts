/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';

export const PERSISTED_INDEX_CACHE_MAX_FILES_ENV_VAR =
  'QWEN_PERSISTED_TRANSCRIPT_INDEX_CACHE_MAX_FILES';
export const PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_ENV_VAR =
  'QWEN_PERSISTED_TRANSCRIPT_INDEX_CACHE_MAX_TOTAL_BYTES';

export const PERSISTED_INDEX_CACHE_MAX_FILES_MIN = 1;
export const PERSISTED_INDEX_CACHE_MAX_FILES_MAX = 4096;
export const PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_MIN = 1 * 1024 * 1024;
export const PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_MAX = 4 * 1024 * 1024 * 1024;

// Below 64 KiB, entries receive zero cost credit so small/equal-sized entries
// follow pure mtime LRU. Each 2x jump in rebuild-cost bytes adds 12 hours of
// retention credit, capping at 7 days at 1 GiB (SESSION_TRANSCRIPT_MAX_INDEX_BYTES)
// so truly stale large entries still age out and never lock quota permanently.
export const PERSISTED_CACHE_COST_CREDIT_FLOOR_BYTES = 64 * 1024;
export const PERSISTED_CACHE_COST_CREDIT_PER_DOUBLING_MS = 12 * 60 * 60 * 1000;
export const PERSISTED_CACHE_MAX_COST_CREDIT_MS = 7 * 24 * 60 * 60 * 1000;
export const PERSISTED_CACHE_HIT_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

const POSITIVE_INT_RE = /^\d+$/;
const VERSIONED_CACHE_FILENAME_RE = /\.v(\d+)(\.proj)?\.json$/;
const MAX_SNAPSHOT_SIZE_MEMO_ENTRIES = 8192;

interface SnapshotSizeMemoEntry {
  readonly identity: string;
  readonly snapshotSize: number;
}

const snapshotSizeMemo = new Map<string, SnapshotSizeMemoEntry>();
let snapshotSizePeekCountForTest = 0;

export function resetPersistedCacheSnapshotSizeMemoForTest(): void {
  snapshotSizeMemo.clear();
  snapshotSizePeekCountForTest = 0;
}

export function getPersistedCacheSnapshotSizePeekCountForTest(): number {
  return snapshotSizePeekCountForTest;
}

export interface ParsedVersionedCacheFilename {
  readonly version: number;
  readonly sessionKey: string;
  readonly isProj: boolean;
  // `v04` numerically equals `v4` but is never produced or read by the cache,
  // so it must not share a session group with the canonical entry.
  readonly canonical: boolean;
}

export function parseVersionedPersistedCacheFilename(
  filename: string,
): ParsedVersionedCacheFilename | undefined {
  const match = VERSIONED_CACHE_FILENAME_RE.exec(filename);
  if (!match) return undefined;
  const version = Number(match[1]);
  if (!Number.isSafeInteger(version) || version < 0) return undefined;
  const sessionKey =
    match.index > 0 ? filename.slice(0, match.index) : filename;
  return {
    version,
    sessionKey,
    isProj: match[2] === '.proj',
    canonical: String(version) === match[1],
  };
}

export interface PersistedDiskCacheLimits {
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;
}

export interface PersistedDiskCacheLimitOverrides {
  readonly maxFiles?: number;
  readonly maxTotalBytes?: number;
  readonly maxFileBytes?: number;
}

function parseBoundedPositiveIntEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export function resolvePersistedDiskCacheLimits(params: {
  readonly defaults: PersistedDiskCacheLimits;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly overrides?: PersistedDiskCacheLimitOverrides;
}): PersistedDiskCacheLimits {
  const { defaults, env, overrides } = params;
  const maxFiles =
    overrides?.maxFiles ??
    parseBoundedPositiveIntEnv(
      env?.[PERSISTED_INDEX_CACHE_MAX_FILES_ENV_VAR],
      defaults.maxFiles,
      PERSISTED_INDEX_CACHE_MAX_FILES_MIN,
      PERSISTED_INDEX_CACHE_MAX_FILES_MAX,
    );
  const maxTotalBytes =
    overrides?.maxTotalBytes ??
    parseBoundedPositiveIntEnv(
      env?.[PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_ENV_VAR],
      defaults.maxTotalBytes,
      PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_MIN,
      PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES_MAX,
    );
  const maxFileBytes = overrides?.maxFileBytes ?? defaults.maxFileBytes;
  return { maxFiles, maxTotalBytes, maxFileBytes };
}

export function extractPersistedCacheSessionKey(
  filename: string,
  expectedVersion: number,
): { readonly sessionKey: string; readonly isProj: boolean } | undefined {
  const parsed = parseVersionedPersistedCacheFilename(filename);
  if (!parsed || !parsed.canonical || parsed.version !== expectedVersion) {
    return undefined;
  }
  return { sessionKey: parsed.sessionKey, isProj: parsed.isProj };
}

export function parsePersistedCacheHeaderSnapshotSize(
  headerLine: string,
  expectedVersion: number,
): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerLine);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['v'] !== expectedVersion) return undefined;
  const sz = obj['sz'];
  if (typeof sz !== 'number' || !Number.isSafeInteger(sz) || sz <= 0) {
    return undefined;
  }
  return sz;
}

export async function peekPersistedCacheSnapshotSize(params: {
  readonly fullPath: string;
  readonly fileSize: number;
  readonly expectedVersion: number;
  readonly openFlags: number;
  readonly maxHeaderBytes: number;
}): Promise<number | undefined> {
  const { fullPath, fileSize, expectedVersion, openFlags, maxHeaderBytes } =
    params;
  if (fileSize <= 0) return undefined;
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(fullPath, openFlags);
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0) return undefined;
    const peekLen = Math.min(st.size, maxHeaderBytes);
    const buf = Buffer.allocUnsafe(peekLen);
    let filled = 0;
    let nl = -1;
    while (filled < peekLen) {
      const { bytesRead } = await fh.read(
        buf,
        filled,
        peekLen - filled,
        filled,
      );
      if (bytesRead <= 0) break;
      const found = buf.subarray(filled, filled + bytesRead).indexOf(0x0a);
      if (found >= 0) {
        nl = filled + found;
        break;
      }
      filled += bytesRead;
    }
    if (nl <= 0) return undefined;
    return parsePersistedCacheHeaderSnapshotSize(
      buf.subarray(0, nl).toString('utf8'),
      expectedVersion,
    );
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export async function resolvePersistedCacheSnapshotSize(params: {
  readonly fullPath: string;
  readonly fileSize: number;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly expectedVersion: number;
  readonly openFlags: number;
  readonly maxHeaderBytes: number;
}): Promise<number | undefined> {
  const identity = `${params.dev}:${params.ino}:${params.fileSize}:${params.mtimeMs}`;
  const cached = snapshotSizeMemo.get(params.fullPath);
  if (cached && cached.identity === identity) {
    snapshotSizeMemo.delete(params.fullPath);
    snapshotSizeMemo.set(params.fullPath, cached);
    return cached.snapshotSize;
  }
  snapshotSizePeekCountForTest += 1;
  const snapshotSize = await peekPersistedCacheSnapshotSize({
    fullPath: params.fullPath,
    fileSize: params.fileSize,
    expectedVersion: params.expectedVersion,
    openFlags: params.openFlags,
    maxHeaderBytes: params.maxHeaderBytes,
  });
  if (snapshotSize !== undefined) {
    if (snapshotSizeMemo.has(params.fullPath)) {
      snapshotSizeMemo.delete(params.fullPath);
    } else if (snapshotSizeMemo.size >= MAX_SNAPSHOT_SIZE_MEMO_ENTRIES) {
      const oldestKey = snapshotSizeMemo.keys().next().value;
      if (oldestKey !== undefined) snapshotSizeMemo.delete(oldestKey);
    }
    snapshotSizeMemo.set(params.fullPath, { identity, snapshotSize });
  } else if (cached) {
    snapshotSizeMemo.delete(params.fullPath);
  }
  return snapshotSize;
}

export function prunePersistedCacheSnapshotSizeMemo(
  dirPrefix: string,
  livePaths: ReadonlySet<string>,
): void {
  const hasTrailingSep = dirPrefix.endsWith('/') || dirPrefix.endsWith('\\');
  const slashPrefix = hasTrailingSep ? dirPrefix : `${dirPrefix}/`;
  const backslashPrefix = hasTrailingSep ? dirPrefix : `${dirPrefix}\\`;
  for (const key of snapshotSizeMemo.keys()) {
    if (
      (key.startsWith(slashPrefix) || key.startsWith(backslashPrefix)) &&
      !livePaths.has(key)
    ) {
      snapshotSizeMemo.delete(key);
    }
  }
}

export async function touchPersistedCacheOnHit(params: {
  readonly fh: Pick<fsp.FileHandle, 'utimes'>;
  readonly cachePath: string;
  readonly mtimeMs: number;
  readonly nowMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly lutimesFn?: typeof fsp.lutimes;
}): Promise<'skipped' | 'fd' | 'win32_lutimes' | 'failed'> {
  const nowMs = params.nowMs ?? Date.now();
  if (nowMs - params.mtimeMs < PERSISTED_CACHE_HIT_TOUCH_INTERVAL_MS) {
    return 'skipped';
  }
  const touchSec = nowMs / 1000;
  try {
    if (typeof params.fh.utimes === 'function') {
      await params.fh.utimes(touchSec, touchSec);
      return 'fd';
    }
  } catch {
    // Fall through to win32 no-follow fallback when O_RDONLY handles reject utimes.
  }
  if ((params.platform ?? process.platform) === 'win32') {
    try {
      await (params.lutimesFn ?? fsp.lutimes)(
        params.cachePath,
        touchSec,
        touchSec,
      );
      return 'win32_lutimes';
    } catch {
      return 'failed';
    }
  }
  return 'failed';
}

export function computePersistedCacheCostCreditMs(costBytes: number): number {
  if (
    !Number.isFinite(costBytes) ||
    costBytes <= PERSISTED_CACHE_COST_CREDIT_FLOOR_BYTES
  ) {
    return 0;
  }
  const doublings = Math.log2(
    costBytes / PERSISTED_CACHE_COST_CREDIT_FLOOR_BYTES,
  );
  return Math.min(
    PERSISTED_CACHE_MAX_COST_CREDIT_MS,
    Math.max(0, doublings * PERSISTED_CACHE_COST_CREDIT_PER_DOUBLING_MS),
  );
}

export interface PersistedDiskCacheEntry {
  readonly name: string;
  readonly sessionKey: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly isProj: boolean;
  readonly snapshotSize?: number;
}

export interface PersistedDiskCacheSessionGroup {
  readonly sessionKey: string;
  readonly index?: PersistedDiskCacheEntry;
  readonly proj?: PersistedDiskCacheEntry;
  readonly files: readonly PersistedDiskCacheEntry[];
  readonly totalBytes: number;
  readonly mtimeMs: number;
  readonly costBytes: number;
  readonly retentionScore: number;
  readonly protected: boolean;
}

export interface PersistedDiskCacheUsageState {
  readonly indexCount: number;
  readonly projCount: number;
  readonly totalBytes: number;
}

export interface PersistedDiskCacheEvictionCaps {
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
}

function sanitizeNonNegativeBytes(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

function sanitizeTimestampMs(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

export function orderPersistedCacheEvictionGroups(
  entries: readonly PersistedDiskCacheEntry[],
  keepFilename: string,
  expectedVersion: number,
): PersistedDiskCacheSessionGroup[] {
  const keepParsed = extractPersistedCacheSessionKey(
    keepFilename,
    expectedVersion,
  );
  const keepSessionKey = keepParsed?.sessionKey;

  const grouped = new Map<
    string,
    { index?: PersistedDiskCacheEntry; proj?: PersistedDiskCacheEntry }
  >();
  for (const entry of entries) {
    let slot = grouped.get(entry.sessionKey);
    if (!slot) {
      slot = {};
      grouped.set(entry.sessionKey, slot);
    }
    if (entry.isProj) {
      slot.proj = entry;
    } else {
      slot.index = entry;
    }
  }

  const groups: PersistedDiskCacheSessionGroup[] = [];
  for (const [sessionKey, slot] of grouped) {
    const files: PersistedDiskCacheEntry[] = [];
    if (slot.index) files.push(slot.index);
    if (slot.proj) files.push(slot.proj);
    if (files.length === 0) continue;

    let totalBytes = 0;
    let maxMtimeMs = -Infinity;
    let maxSnapshotBytes = 0;
    let isProtected =
      keepSessionKey !== undefined && sessionKey === keepSessionKey;
    for (const file of files) {
      totalBytes += sanitizeNonNegativeBytes(file.size);
      const mtime = sanitizeTimestampMs(file.mtimeMs);
      if (mtime > maxMtimeMs) maxMtimeMs = mtime;
      const snap = sanitizeNonNegativeBytes(file.snapshotSize);
      if (snap > maxSnapshotBytes) maxSnapshotBytes = snap;
      if (file.name === keepFilename) isProtected = true;
    }
    const mtimeMs = Number.isFinite(maxMtimeMs) ? maxMtimeMs : 0;
    const costBytes = Math.max(maxSnapshotBytes, totalBytes);
    const retentionScore =
      mtimeMs + computePersistedCacheCostCreditMs(costBytes);

    groups.push({
      sessionKey,
      ...(slot.index ? { index: slot.index } : {}),
      ...(slot.proj ? { proj: slot.proj } : {}),
      files,
      totalBytes,
      mtimeMs,
      costBytes,
      retentionScore,
      protected: isProtected,
    });
  }

  groups.sort((a, b) => {
    if (a.retentionScore !== b.retentionScore) {
      return a.retentionScore - b.retentionScore;
    }
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
    if (a.costBytes !== b.costBytes) return a.costBytes - b.costBytes;
    if (a.sessionKey < b.sessionKey) return -1;
    if (a.sessionKey > b.sessionKey) return 1;
    return 0;
  });

  return groups;
}

export function isEvictionGroupEligible(
  group: PersistedDiskCacheSessionGroup,
  state: PersistedDiskCacheUsageState,
  caps: PersistedDiskCacheEvictionCaps,
): boolean {
  if (group.protected) return false;
  if (state.totalBytes > caps.maxTotalBytes) return true;
  if (state.indexCount > caps.maxFiles && group.index !== undefined) {
    return true;
  }
  if (state.projCount > caps.maxFiles && group.proj !== undefined) {
    return true;
  }
  return false;
}

export type PersistedCacheUnlinkOutcome = 'deleted' | 'enoent' | 'failed';

export async function executePersistedCacheEvictions(
  entries: readonly PersistedDiskCacheEntry[],
  options: {
    readonly keepFilename: string;
    readonly expectedVersion: number;
    readonly maxFiles: number;
    readonly maxTotalBytes: number;
    readonly unlinkEntry: (
      entry: PersistedDiskCacheEntry,
    ) => Promise<PersistedCacheUnlinkOutcome>;
  },
): Promise<PersistedDiskCacheEntry[]> {
  let indexCount = 0;
  let projCount = 0;
  let totalBytes = 0;
  for (const entry of entries) {
    if (entry.isProj) projCount += 1;
    else indexCount += 1;
    totalBytes += sanitizeNonNegativeBytes(entry.size);
  }
  if (
    indexCount <= options.maxFiles &&
    projCount <= options.maxFiles &&
    totalBytes <= options.maxTotalBytes
  ) {
    return [];
  }

  const ordered = orderPersistedCacheEvictionGroups(
    entries,
    options.keepFilename,
    options.expectedVersion,
  );
  const evicted: PersistedDiskCacheEntry[] = [];
  for (const group of ordered) {
    if (
      indexCount <= options.maxFiles &&
      projCount <= options.maxFiles &&
      totalBytes <= options.maxTotalBytes
    ) {
      break;
    }
    if (
      !isEvictionGroupEligible(
        group,
        { indexCount, projCount, totalBytes },
        { maxFiles: options.maxFiles, maxTotalBytes: options.maxTotalBytes },
      )
    ) {
      continue;
    }
    for (const file of group.files) {
      const outcome = await options.unlinkEntry(file);
      if (outcome === 'failed') {
        // Leave the remaining sibling in this session group untouched so a
        // transient unlink failure on the first file never orphans its pair;
        // outer iteration falls through to the next eligible group to enforce caps.
        break;
      }
      evicted.push(file);
      if (file.isProj) projCount -= 1;
      else indexCount -= 1;
      totalBytes -= sanitizeNonNegativeBytes(file.size);
    }
  }
  return evicted;
}

export function selectPersistedCacheEvictionsForTest(
  entries: readonly PersistedDiskCacheEntry[],
  options: {
    readonly keepFilename: string;
    readonly expectedVersion: number;
    readonly maxFiles: number;
    readonly maxTotalBytes: number;
  },
): Promise<PersistedDiskCacheEntry[]> {
  return executePersistedCacheEvictions(entries, {
    ...options,
    unlinkEntry: async () => 'deleted',
  });
}
