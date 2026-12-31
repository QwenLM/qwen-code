/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core';
import { SESSION_RECENCY_SUFFIX } from '@qwen-code/qwen-code-core/services/session-recency.js';
import { runWithConcurrency } from '../concurrency.js';
import {
  catalogDirFileStampsEqual,
  type CatalogDirFileStamp,
  type CatalogDirFingerprint,
  type DirectoryFreshness,
} from './persisted-session-list-cache-fs.js';

export interface UnwatchedRevalidationOutcome {
  freshness: DirectoryFreshness;
  fullVerified: boolean;
  dirClockChanged?: boolean;
}

export type UnwatchedLookupAction<TSnapshot> =
  | { kind: 'cache_hit'; snapshot: TSnapshot; cacheAgeMs: number }
  | { kind: 'retry_loop' }
  | { kind: 'evict_and_rescan' };

export const UNWATCHED_HOT_TIER_MAX_FILES = 64;
export const UNWATCHED_HOT_TIER_WITH_COMPANIONS_CAP = 96;
export const UNWATCHED_PINNED_HOT_MAX_FILES = 64;
export const UNWATCHED_HOT_LSTAT_CONCURRENCY = 16;
export const UNWATCHED_SIDECAR_LSTAT_CONCURRENCY = 16;
export const MAX_UNWATCHED_TRACKED_SIDECARS = 256;

const UNWATCHED_ROW_SIDECAR_SUFFIXES = [
  '.artifacts.json',
  '.pr.json',
  '.goal.json',
  '.worktree.json',
  '.prompt-time.json',
  SESSION_RECENCY_SUFFIX,
] as const;
const UNWATCHED_ACTIVE_LEDGER_SUFFIX = '.ledger.jsonl';

export interface UnwatchedFingerprintState {
  hotFiles: string[];
  pinnedHotFiles: Set<string>;
  pendingDirReconcile: boolean;
  reconcileEpoch: number;
}

export type UnwatchedHotProbeResult =
  | { kind: 'fresh'; verifiedAt: number }
  | { kind: 'changed'; changedFiles: string[] }
  | { kind: 'dir_changed' }
  | { kind: 'dir_replaced' }
  | { kind: 'stat_failed' };

export interface UnwatchedHotProbeLoad {
  generation: number;
  value: object;
  invalidated: boolean;
  controller: AbortController;
  promise: Promise<UnwatchedHotProbeResult>;
  waiterCount: number;
  settled: boolean;
}

export interface UnwatchedHotProbeHolder {
  hotProbe?: UnwatchedHotProbeLoad;
}

export interface UnwatchedFileLstatStamp {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly nlink: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface UnwatchedTrackedSidecar {
  readonly filePath: string;
  readonly stamp: UnwatchedFileLstatStamp;
}

function isSafeSinglePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('..') &&
    !segment.includes('\0')
  );
}

function companionCatalogFilename(name: string): string | undefined {
  if (name.endsWith('.jsonl') && !name.endsWith('.ledger.jsonl')) {
    const stem = name.slice(0, -'.jsonl'.length);
    return stem ? `${stem}.title.json` : undefined;
  }
  if (name.endsWith('.title.json')) {
    const stem = name.slice(0, -'.title.json'.length);
    return stem ? `${stem}.jsonl` : undefined;
  }
  return undefined;
}

export function selectHotTierFiles(
  fp: CatalogDirFingerprint,
  maxFiles = UNWATCHED_HOT_TIER_MAX_FILES,
): string[] {
  if (fp.relevantFiles.size <= maxFiles) {
    return [...fp.relevantFiles.keys()];
  }
  const ranked: Array<{ name: string; activityMs: number }> = [];
  for (const [name, stamp] of fp.relevantFiles) {
    ranked.push({ name, activityMs: Math.max(stamp.mtimeMs, stamp.ctimeMs) });
  }
  ranked.sort((a, b) => b.activityMs - a.activityMs);
  const selected = new Set<string>();
  const cap = Math.max(maxFiles, UNWATCHED_HOT_TIER_WITH_COMPANIONS_CAP);
  for (let i = 0; i < ranked.length && selected.size < maxFiles; i += 1) {
    selected.add(ranked[i]!.name);
  }
  for (const name of [...selected]) {
    if (selected.size >= cap) break;
    const companion = companionCatalogFilename(name);
    if (companion !== undefined && fp.relevantFiles.has(companion)) {
      selected.add(companion);
    }
  }
  return [...selected];
}

export function createUnwatchedFingerprintState(
  fp: CatalogDirFingerprint,
): UnwatchedFingerprintState {
  return {
    hotFiles: selectHotTierFiles(fp),
    pinnedHotFiles: new Set<string>(),
    pendingDirReconcile: false,
    reconcileEpoch: 0,
  };
}

export function recordPinnedHotFile(
  state: UnwatchedFingerprintState,
  fileName: string,
): void {
  if (!isSafeSinglePathSegment(fileName)) return;
  state.pinnedHotFiles.delete(fileName);
  state.pinnedHotFiles.add(fileName);
  while (state.pinnedHotFiles.size > UNWATCHED_PINNED_HOT_MAX_FILES) {
    const oldest = state.pinnedHotFiles.values().next().value;
    if (oldest === undefined) break;
    state.pinnedHotFiles.delete(oldest);
  }
}

export function collectBaselineHotFiles(
  fp: CatalogDirFingerprint,
  state: UnwatchedFingerprintState,
): Set<string> {
  const names = new Set<string>();
  for (const name of state.hotFiles) {
    if (fp.relevantFiles.has(name)) {
      names.add(name);
    }
  }
  for (const name of state.pinnedHotFiles) {
    if (fp.relevantFiles.has(name)) {
      names.add(name);
      const companion = companionCatalogFilename(name);
      if (companion !== undefined && fp.relevantFiles.has(companion)) {
        names.add(companion);
      }
    }
  }
  return names;
}

export function resolveFocusCatalogFiles(
  fp: CatalogDirFingerprint,
  storageMetaById: ReadonlyMap<string, { fileName: string }> | undefined,
  focusSessionIds: readonly string[] | undefined,
  exclude?: ReadonlySet<string>,
): string[] {
  if (focusSessionIds === undefined || focusSessionIds.length === 0) {
    return [];
  }
  const extra = new Set<string>();
  const addIfRelevant = (name: string): void => {
    if (fp.relevantFiles.has(name) && !exclude?.has(name)) {
      extra.add(name);
    }
  };
  let lowerMetaIndex: Map<string, string[]> | undefined;
  for (const sessionId of focusSessionIds) {
    if (!isSafeSinglePathSegment(sessionId)) continue;
    const directMeta = storageMetaById?.get(sessionId);
    if (directMeta !== undefined) {
      addIfRelevant(directMeta.fileName);
      const companion = companionCatalogFilename(directMeta.fileName);
      if (companion !== undefined) addIfRelevant(companion);
    } else if (storageMetaById !== undefined) {
      const canonical = `${sessionId}.jsonl`;
      if (fp.relevantFiles.has(canonical)) {
        addIfRelevant(canonical);
      } else {
        if (lowerMetaIndex === undefined) {
          lowerMetaIndex = new Map<string, string[]>();
          for (const [metaId, meta] of storageMetaById) {
            const key = metaId.toLowerCase();
            const list = lowerMetaIndex.get(key);
            if (list) list.push(meta.fileName);
            else lowerMetaIndex.set(key, [meta.fileName]);
          }
        }
        const matched = lowerMetaIndex.get(sessionId.toLowerCase());
        if (matched) {
          for (const fileName of matched) {
            addIfRelevant(fileName);
            const companion = companionCatalogFilename(fileName);
            if (companion !== undefined) addIfRelevant(companion);
          }
        }
      }
    }
    addIfRelevant(`${sessionId}.jsonl`);
    addIfRelevant(`${sessionId}.title.json`);
  }
  return [...extra];
}

export async function statCatalogDirForUnwatched(
  watchDir: string,
  fp: CatalogDirFingerprint,
  signal?: AbortSignal,
): Promise<'unchanged' | 'clock_changed' | 'dir_replaced'> {
  signal?.throwIfAborted();
  let st;
  try {
    st = await fsPromises.stat(watchDir);
  } catch {
    signal?.throwIfAborted();
    return 'dir_replaced';
  }
  signal?.throwIfAborted();
  if (!st.isDirectory() || st.dev !== fp.dirDev || st.ino !== fp.dirIno) {
    return 'dir_replaced';
  }
  if (st.mtimeMs !== fp.dirMtimeMs || st.ctimeMs !== fp.dirCtimeMs) {
    return 'clock_changed';
  }
  return 'unchanged';
}

export async function probeHotTierFilesAsync(
  watchDir: string,
  fp: CatalogDirFingerprint,
  fileNames: readonly string[],
  signal?: AbortSignal,
): Promise<UnwatchedHotProbeResult> {
  signal?.throwIfAborted();
  const probeStartedAt = Date.now();
  const changedFiles: string[] = [];
  let sawMissing = false;
  let sawStatError = false;

  if (fileNames.length > 0) {
    await runWithConcurrency(
      fileNames,
      UNWATCHED_HOT_LSTAT_CONCURRENCY,
      async (name) => {
        signal?.throwIfAborted();
        if (sawStatError) return;
        const prev = fp.relevantFiles.get(name);
        if (!prev) {
          sawMissing = true;
          return;
        }
        try {
          const st = await fsPromises.lstat(path.join(watchDir, name));
          signal?.throwIfAborted();
          if (
            !st.isFile() ||
            st.ino !== prev.ino ||
            st.size !== prev.size ||
            st.mtimeMs !== prev.mtimeMs ||
            st.ctimeMs !== prev.ctimeMs
          ) {
            changedFiles.push(name);
          }
        } catch (error) {
          signal?.throwIfAborted();
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            sawMissing = true;
          } else {
            sawStatError = true;
          }
        }
      },
    );
  }
  signal?.throwIfAborted();
  if (sawStatError) {
    return { kind: 'stat_failed' };
  }
  if (sawMissing) {
    return { kind: 'dir_changed' };
  }
  const dirAfter = await statCatalogDirForUnwatched(watchDir, fp, signal);
  if (dirAfter === 'dir_replaced') {
    return { kind: 'dir_replaced' };
  }
  if (dirAfter === 'clock_changed') {
    return { kind: 'dir_changed' };
  }
  if (changedFiles.length > 0) {
    return { kind: 'changed', changedFiles };
  }
  return { kind: 'fresh', verifiedAt: probeStartedAt };
}

export async function checkUnwatchedDirEntriesDiff(
  watchDir: string,
  fp: CatalogDirFingerprint,
  shouldInvalidateFilename: (filename: string | null) => boolean,
  signal?: AbortSignal,
): Promise<'unchanged' | 'entries_changed' | 'dir_replaced'> {
  signal?.throwIfAborted();
  let entries: string[];
  try {
    entries = await fsPromises.readdir(watchDir);
  } catch {
    signal?.throwIfAborted();
    return 'dir_replaced';
  }
  signal?.throwIfAborted();
  let relevantCount = 0;
  for (const name of entries) {
    if (!shouldInvalidateFilename(name)) continue;
    if (!fp.relevantFiles.has(name)) {
      return 'entries_changed';
    }
    relevantCount += 1;
  }
  return relevantCount === fp.relevantFiles.size
    ? 'unchanged'
    : 'entries_changed';
}

export async function capturePreRefreshFileStamps(
  watchDir: string,
  filenames: Iterable<string>,
  signal?: AbortSignal,
): Promise<Map<string, CatalogDirFileStamp | 'missing'> | undefined> {
  const list = [...filenames];
  const result = new Map<string, CatalogDirFileStamp | 'missing'>();
  let sawError = false;
  await runWithConcurrency(
    list,
    UNWATCHED_HOT_LSTAT_CONCURRENCY,
    async (name) => {
      signal?.throwIfAborted();
      if (sawError) return;
      try {
        const st = await fsPromises.lstat(path.join(watchDir, name));
        signal?.throwIfAborted();
        if (!st.isFile()) {
          sawError = true;
          return;
        }
        result.set(name, {
          ino: st.ino,
          size: st.size,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
        });
      } catch (error) {
        signal?.throwIfAborted();
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          result.set(name, 'missing');
        } else {
          sawError = true;
        }
      }
    },
  );
  signal?.throwIfAborted();
  return sawError ? undefined : result;
}

export async function applyPostRefreshFileStamps(
  watchDir: string,
  fp: CatalogDirFingerprint,
  state: UnwatchedFingerprintState,
  preStamps: ReadonlyMap<string, CatalogDirFileStamp | 'missing'>,
  coarseClockTickMs: number,
  skipFilenames?: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<{ dirIntact: boolean; retryChanged: string[] }> {
  signal?.throwIfAborted();
  const dirStatus = await statCatalogDirForUnwatched(watchDir, fp, signal);
  if (dirStatus !== 'unchanged') {
    return { dirIntact: false, retryChanged: [] };
  }
  const names: string[] = [];
  for (const name of preStamps.keys()) {
    if (!skipFilenames?.has(name)) {
      names.push(name);
    }
  }
  const postStamps = new Map<string, CatalogDirFileStamp | 'missing'>();
  let sawError = false;
  await runWithConcurrency(
    names,
    UNWATCHED_HOT_LSTAT_CONCURRENCY,
    async (name) => {
      signal?.throwIfAborted();
      if (sawError) return;
      try {
        const st = await fsPromises.lstat(path.join(watchDir, name));
        signal?.throwIfAborted();
        if (!st.isFile()) {
          sawError = true;
          return;
        }
        postStamps.set(name, {
          ino: st.ino,
          size: st.size,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
        });
      } catch (error) {
        signal?.throwIfAborted();
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          postStamps.set(name, 'missing');
        } else {
          sawError = true;
        }
      }
    },
  );
  signal?.throwIfAborted();
  if (sawError) {
    return { dirIntact: false, retryChanged: [] };
  }
  const retryChanged: string[] = [];
  const updatedEntries = new Map<string, CatalogDirFileStamp>();
  const now = Date.now();
  let dirIntact = true;
  for (const name of names) {
    const pre = preStamps.get(name);
    const post = postStamps.get(name);
    if (pre === undefined || post === undefined) {
      dirIntact = false;
      continue;
    }
    if (pre === 'missing' && post === 'missing') {
      if (fp.relevantFiles.has(name)) {
        dirIntact = false;
      }
      continue;
    }
    if (pre === 'missing' || post === 'missing') {
      // File appearance/disappearance must reconcile via full dir diff.
      dirIntact = false;
      continue;
    }
    if (!catalogDirFileStampsEqual(pre, post)) {
      retryChanged.push(name);
      continue;
    }
    if (!fp.relevantFiles.has(name)) {
      dirIntact = false;
      continue;
    }
    updatedEntries.set(name, post);
    if (
      Math.abs(now - post.mtimeMs) < coarseClockTickMs ||
      Math.abs(now - post.ctimeMs) < coarseClockTickMs
    ) {
      fp.clockTickSettled = false;
    }
  }
  if (updatedEntries.size > 0) {
    const nextRelevant = new Map(fp.relevantFiles);
    for (const [name, stamp] of updatedEntries) {
      nextRelevant.set(name, stamp);
    }
    fp.relevantFiles = nextRelevant;
  }
  if (dirIntact) {
    state.hotFiles = selectHotTierFiles(fp);
  }
  return { dirIntact, retryChanged };
}

function isBigintStampSettled(
  stamp: UnwatchedFileLstatStamp,
  referenceNowMs: number,
  coarseClockTickMs: number,
): boolean {
  const cutoffMs = referenceNowMs - coarseClockTickMs;
  if (!Number.isFinite(cutoffMs)) return false;
  const cutoffNs = BigInt(Math.floor(cutoffMs)) * 1_000_000n;
  return stamp.mtimeNs <= cutoffNs && stamp.ctimeNs <= cutoffNs;
}

function bigintStampsEqual(
  a: UnwatchedFileLstatStamp,
  b: UnwatchedFileLstatStamp,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export async function captureUnwatchedPageSidecars(
  chatsDir: string,
  archiveState: SessionArchiveState,
  pageSessionIds: readonly string[],
  coarseClockTickMs: number,
  signal?: AbortSignal,
  referenceNowMs?: number,
): Promise<readonly UnwatchedTrackedSidecar[] | undefined> {
  signal?.throwIfAborted();
  const candidates: string[] = [];
  const seenSessionIds = new Set<string>();
  for (const sessionId of pageSessionIds) {
    if (!isSafeSinglePathSegment(sessionId)) {
      return undefined;
    }
    if (seenSessionIds.has(sessionId)) continue;
    seenSessionIds.add(sessionId);
    for (const suffix of UNWATCHED_ROW_SIDECAR_SUFFIXES) {
      candidates.push(path.join(chatsDir, `${sessionId}${suffix}`));
    }
    if (archiveState === 'active') {
      candidates.push(
        path.join(chatsDir, `${sessionId}${UNWATCHED_ACTIVE_LEDGER_SUFFIX}`),
      );
    }
  }
  if (candidates.length === 0) {
    return [];
  }
  const tracked: UnwatchedTrackedSidecar[] = [];
  let failedClosed = false;
  const nowMs = Date.now();
  // Anchor settlement to the earlier of request start and capture time so an
  // in-place write landing between list read and ETag recording cannot bind a
  // new stamp to a stale response body.
  const effectiveRefMs =
    referenceNowMs !== undefined ? Math.min(referenceNowMs, nowMs) : nowMs;

  await runWithConcurrency(
    candidates,
    UNWATCHED_SIDECAR_LSTAT_CONCURRENCY,
    async (filePath) => {
      signal?.throwIfAborted();
      if (failedClosed) return;
      try {
        const st = await fsPromises.lstat(filePath, { bigint: true });
        signal?.throwIfAborted();
        if (!st.isFile()) {
          failedClosed = true;
          return;
        }
        const stamp: UnwatchedFileLstatStamp = {
          dev: st.dev,
          ino: st.ino,
          nlink: st.nlink,
          size: st.size,
          mtimeNs: st.mtimeNs,
          ctimeNs: st.ctimeNs,
        };
        if (!isBigintStampSettled(stamp, effectiveRefMs, coarseClockTickMs)) {
          failedClosed = true;
          return;
        }
        if (tracked.length >= MAX_UNWATCHED_TRACKED_SIDECARS) {
          failedClosed = true;
          return;
        }
        tracked.push({ filePath, stamp });
      } catch (error) {
        signal?.throwIfAborted();
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          failedClosed = true;
        }
      }
    },
  );
  signal?.throwIfAborted();
  return failedClosed ? undefined : tracked;
}

export async function verifyUnwatchedPageSidecars(
  checks: readonly UnwatchedTrackedSidecar[],
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (checks.length === 0) return true;
  let allMatch = true;
  await runWithConcurrency(
    checks,
    UNWATCHED_SIDECAR_LSTAT_CONCURRENCY,
    async (check) => {
      signal?.throwIfAborted();
      if (!allMatch) return;
      try {
        const st = await fsPromises.lstat(check.filePath, { bigint: true });
        signal?.throwIfAborted();
        if (
          !st.isFile() ||
          !bigintStampsEqual(check.stamp, {
            dev: st.dev,
            ino: st.ino,
            nlink: st.nlink,
            size: st.size,
            mtimeNs: st.mtimeNs,
            ctimeNs: st.ctimeNs,
          })
        ) {
          allMatch = false;
        }
      } catch {
        signal?.throwIfAborted();
        allMatch = false;
      }
    },
  );
  signal?.throwIfAborted();
  return allMatch;
}

export function abortUnwatchedHotProbe(holder: UnwatchedHotProbeHolder): void {
  const hotProbe = holder.hotProbe;
  if (!hotProbe) return;
  hotProbe.invalidated = true;
  holder.hotProbe = undefined;
  if (!hotProbe.settled && !hotProbe.controller.signal.aborted) {
    hotProbe.controller.abort(
      new DOMException('Catalog cache invalidated', 'AbortError'),
    );
  }
}

export function runUnwatchedHotProbeSingleFlight(params: {
  holder: UnwatchedHotProbeHolder;
  generation: number;
  value: {
    watchDir?: string;
    dirFingerprint?: CatalogDirFingerprint;
    unwatchedState?: UnwatchedFingerprintState;
    lastVerifiedAt: number;
  };
  signal?: AbortSignal;
  isStillCurrent: () => boolean;
  onChanged: (changedFiles: readonly string[]) => void;
  waitForLoad: (
    load: UnwatchedHotProbeLoad,
    signal: AbortSignal | undefined,
    onAbandoned: () => void,
  ) => Promise<UnwatchedHotProbeResult>;
}): Promise<UnwatchedHotProbeResult> {
  const {
    holder,
    generation,
    value,
    signal,
    isStillCurrent,
    onChanged,
    waitForLoad,
  } = params;
  let probe = holder.hotProbe;
  if (
    !probe ||
    probe.settled ||
    probe.controller.signal.aborted ||
    probe.generation !== generation ||
    probe.value !== value
  ) {
    const controller = new AbortController();
    const started: UnwatchedHotProbeLoad = {
      generation,
      value,
      invalidated: false,
      controller,
      waiterCount: 0,
      settled: false,
      promise: undefined as unknown as Promise<UnwatchedHotProbeResult>,
    };
    started.promise = Promise.resolve()
      .then(async (): Promise<UnwatchedHotProbeResult> => {
        controller.signal.throwIfAborted();
        const fp = value.dirFingerprint;
        const state = value.unwatchedState;
        const watchDir = value.watchDir;
        if (!fp || !state || !watchDir) return { kind: 'dir_changed' };
        const files = [...collectBaselineHotFiles(fp, state)];
        const res = await probeHotTierFilesAsync(
          watchDir,
          fp,
          files,
          controller.signal,
        );
        if (!started.invalidated && isStillCurrent()) {
          if (res.kind === 'fresh') {
            value.lastVerifiedAt = res.verifiedAt;
          } else if (res.kind === 'changed') {
            onChanged(res.changedFiles);
          }
        }
        return res;
      })
      .catch((error: unknown): UnwatchedHotProbeResult => {
        if (started.invalidated) return { kind: 'dir_changed' };
        throw error;
      })
      .finally(() => {
        started.settled = true;
        if (holder.hotProbe === started) {
          holder.hotProbe = undefined;
        }
      });
    holder.hotProbe = started;
    probe = started;
  }
  const active = probe;
  return waitForLoad(active, signal, () => {
    if (holder.hotProbe === active) {
      holder.hotProbe = undefined;
    }
  });
}

export async function syncUnwatchedIncrementalStamps(params: {
  watchDir: string;
  fp: CatalogDirFingerprint;
  state: UnwatchedFingerprintState;
  preStamps: ReadonlyMap<string, CatalogDirFileStamp | 'missing'> | undefined;
  coarseClockTickMs: number;
  retryFilenames?: ReadonlySet<string>;
  signal?: AbortSignal;
  isStillCurrent: () => boolean;
  requeueDirty: (names: readonly string[]) => void;
}): Promise<void> {
  if (params.preStamps === undefined) {
    params.fp.clockTickSettled = false;
    return;
  }
  let synced: { dirIntact: boolean; retryChanged: string[] };
  try {
    synced = await applyPostRefreshFileStamps(
      params.watchDir,
      params.fp,
      params.state,
      params.preStamps,
      params.coarseClockTickMs,
      params.retryFilenames,
      params.signal,
    );
  } catch (error) {
    if (params.isStillCurrent()) {
      params.fp.clockTickSettled = false;
    }
    throw error;
  }
  if (!params.isStillCurrent()) return;
  if (!synced.dirIntact) {
    params.fp.clockTickSettled = false;
  }
  if (synced.retryChanged.length > 0) {
    params.requeueDirty(synced.retryChanged);
  }
}

export interface UnwatchedCachedValueView<TSnapshot> {
  snapshot: TSnapshot;
  lastVerifiedAt: number;
  lastRevalidatedAt: number;
  lastAccessedAt: number;
  ttlMs: number;
  watchDir?: string;
  dirFingerprint?: CatalogDirFingerprint;
  unwatchedState?: UnwatchedFingerprintState;
}

export function isUnwatchedHardExpired(
  value: Pick<UnwatchedCachedValueView<unknown>, 'lastAccessedAt'>,
  idleEvictMs: number,
  now: number,
): boolean {
  return (
    now < value.lastAccessedAt || now - value.lastAccessedAt >= idleEvictMs
  );
}

export function isUnwatchedFullVerifyDue(
  value: Pick<UnwatchedCachedValueView<unknown>, 'lastRevalidatedAt' | 'ttlMs'>,
  now: number,
): boolean {
  return (
    now < value.lastRevalidatedAt ||
    now - value.lastRevalidatedAt >= value.ttlMs
  );
}

export function renewUnwatchedValueInPlace(
  value: Pick<
    UnwatchedCachedValueView<unknown>,
    'dirFingerprint' | 'unwatchedState' | 'lastRevalidatedAt' | 'lastAccessedAt'
  >,
  verifiedAt: number,
): void {
  value.lastRevalidatedAt = verifiedAt;
  value.lastAccessedAt = Date.now();
  if (
    value.dirFingerprint !== undefined &&
    value.unwatchedState !== undefined
  ) {
    value.unwatchedState.hotFiles = selectHotTierFiles(value.dirFingerprint);
  }
}

export interface UnwatchedSlotView<TSnapshot> extends UnwatchedHotProbeHolder {
  generation: number;
  value?: UnwatchedCachedValueView<TSnapshot>;
  dirtyFiles?: Set<string>;
}

export interface RunUnwatchedPeekParams<
  TSnapshot extends {
    storageMetaById?: ReadonlyMap<string, { fileName: string }>;
  },
> {
  slot: UnwatchedSlotView<TSnapshot>;
  value: UnwatchedCachedValueView<TSnapshot>;
  shortTtlMs: number;
  idleEvictMs: number;
  now: number;
  focusSessionIds: readonly string[] | undefined;
  signal: AbortSignal | undefined;
  isStillCurrent: () => boolean;
  runFullRevalidate: (
    now: number,
    signal?: AbortSignal,
  ) => Promise<UnwatchedRevalidationOutcome>;
  runBaselineHotProbe: (
    signal?: AbortSignal,
  ) => Promise<UnwatchedHotProbeResult>;
  markDirtyFiles: (names: readonly string[]) => void;
}

export async function runUnwatchedPeekFlow<
  TSnapshot extends {
    storageMetaById?: ReadonlyMap<string, { fileName: string }>;
  },
>(params: RunUnwatchedPeekParams<TSnapshot>): Promise<boolean> {
  const {
    slot,
    value,
    shortTtlMs,
    idleEvictMs,
    now,
    focusSessionIds,
    signal,
    isStillCurrent,
    runFullRevalidate,
    runBaselineHotProbe,
    markDirtyFiles,
  } = params;
  const watchDir = value.watchDir!;
  const fp = value.dirFingerprint!;
  const state = value.unwatchedState!;
  const hasDirtyFiles = () => (slot.dirtyFiles?.size ?? 0) > 0;

  if (
    !fp.clockTickSettled ||
    state.pendingDirReconcile ||
    isUnwatchedHardExpired(value, idleEvictMs, now)
  ) {
    return false;
  }
  value.lastAccessedAt = now;

  const dirStatus = await statCatalogDirForUnwatched(watchDir, fp, signal);
  if (!isStillCurrent() || dirStatus !== 'unchanged') {
    return false;
  }

  if (isUnwatchedFullVerifyDue(value, now)) {
    const outcome = await runFullRevalidate(now, signal);
    if (!isStillCurrent()) return false;
    if (
      outcome.freshness !== 'fresh' ||
      !outcome.fullVerified ||
      outcome.dirClockChanged === true
    ) {
      return false;
    }
    return (
      fp.clockTickSettled &&
      !state.pendingDirReconcile &&
      !hasDirtyFiles() &&
      !isUnwatchedHardExpired(value, idleEvictMs, Date.now())
    );
  }

  const hotDue =
    now < value.lastVerifiedAt || now - value.lastVerifiedAt >= shortTtlMs;
  if (hotDue) {
    const baseProbe = await runBaselineHotProbe(signal);
    if (!isStillCurrent() || baseProbe.kind !== 'fresh') {
      return false;
    }
  }

  const baselineHot = collectBaselineHotFiles(fp, state);
  const extraFocus = resolveFocusCatalogFiles(
    fp,
    value.snapshot.storageMetaById,
    focusSessionIds,
    baselineHot,
  );
  if (extraFocus.length > 0) {
    const focusProbe = await probeHotTierFilesAsync(
      watchDir,
      fp,
      extraFocus,
      signal,
    );
    if (!isStillCurrent()) return false;
    if (focusProbe.kind === 'changed') {
      markDirtyFiles(focusProbe.changedFiles);
      return false;
    }
    if (focusProbe.kind !== 'fresh') {
      return false;
    }
  }

  return (
    isStillCurrent() &&
    fp.clockTickSettled &&
    !state.pendingDirReconcile &&
    !hasDirtyFiles() &&
    !isUnwatchedHardExpired(value, idleEvictMs, Date.now())
  );
}

export interface RunUnwatchedLookupParams<TSnapshot> {
  value: UnwatchedCachedValueView<TSnapshot>;
  shortTtlMs: number;
  idleEvictMs: number;
  now: number;
  hasRefreshFiles: boolean;
  shouldInvalidateFilename: (filename: string | null) => boolean;
  signal: AbortSignal | undefined;
  isStillCurrent: () => boolean;
  hasActiveRefreshOrDirty: () => boolean;
  runFullRevalidate: (
    now: number,
    signal?: AbortSignal,
  ) => Promise<UnwatchedRevalidationOutcome>;
  runBaselineHotProbe: (
    signal?: AbortSignal,
  ) => Promise<UnwatchedHotProbeResult>;
  runIncrementalRefresh: (
    syncUnwatchedStamps: boolean,
  ) => Promise<TSnapshot | undefined>;
  tryFingerprintIncrementalRefresh: () => Promise<TSnapshot | undefined>;
}

export async function runUnwatchedLookupFlow<TSnapshot>(
  params: RunUnwatchedLookupParams<TSnapshot>,
): Promise<UnwatchedLookupAction<TSnapshot>> {
  const {
    value,
    shortTtlMs,
    idleEvictMs,
    now,
    hasRefreshFiles,
    shouldInvalidateFilename,
    signal,
    isStillCurrent,
    hasActiveRefreshOrDirty,
    runFullRevalidate,
    runBaselineHotProbe,
    runIncrementalRefresh,
    tryFingerprintIncrementalRefresh,
  } = params;
  const watchDir = value.watchDir!;
  const fp = value.dirFingerprint!;
  const state = value.unwatchedState!;

  value.lastAccessedAt = now;
  const dirStatus = await statCatalogDirForUnwatched(watchDir, fp, signal);
  if (!isStillCurrent()) return { kind: 'retry_loop' };
  if (dirStatus === 'dir_replaced') return { kind: 'evict_and_rescan' };

  const needsFullVerify =
    dirStatus === 'clock_changed' ||
    !fp.clockTickSettled ||
    isUnwatchedFullVerifyDue(value, now);

  const finishWithRefreshOrHit = async (
    syncStamps: boolean,
  ): Promise<UnwatchedLookupAction<TSnapshot>> => {
    if (hasActiveRefreshOrDirty()) {
      if (!hasRefreshFiles) return { kind: 'evict_and_rescan' };
      const refreshed = await runIncrementalRefresh(syncStamps);
      if (!isStillCurrent()) return { kind: 'retry_loop' };
      if (refreshed === undefined) return { kind: 'evict_and_rescan' };
      return {
        kind: 'cache_hit',
        snapshot: refreshed,
        cacheAgeMs: Math.max(0, Date.now() - value.lastRevalidatedAt),
      };
    }
    const postNow = Date.now();
    if (isUnwatchedHardExpired(value, idleEvictMs, postNow)) {
      return { kind: 'evict_and_rescan' };
    }
    return {
      kind: 'cache_hit',
      snapshot: value.snapshot,
      cacheAgeMs: Math.max(0, postNow - value.lastRevalidatedAt),
    };
  };

  const finishWithFingerprintDiff = async (): Promise<
    UnwatchedLookupAction<TSnapshot>
  > => {
    if (!hasRefreshFiles) return { kind: 'evict_and_rescan' };
    const patched = await tryFingerprintIncrementalRefresh();
    if (!isStillCurrent()) return { kind: 'retry_loop' };
    if (patched === undefined) return { kind: 'evict_and_rescan' };
    return {
      kind: 'cache_hit',
      snapshot: patched,
      cacheAgeMs: Math.max(0, Date.now() - value.lastRevalidatedAt),
    };
  };

  if (needsFullVerify) {
    const reconcileEpochBefore = state.reconcileEpoch;
    const outcome = await runFullRevalidate(now, signal);
    if (!isStillCurrent()) return { kind: 'retry_loop' };
    if (outcome.freshness === 'dir_replaced') {
      return { kind: 'evict_and_rescan' };
    }
    if (outcome.freshness === 'fresh') {
      if (!outcome.fullVerified) return { kind: 'retry_loop' };
      if (state.reconcileEpoch === reconcileEpochBefore) {
        state.pendingDirReconcile = false;
      }
      return finishWithRefreshOrHit(true);
    }
    return finishWithFingerprintDiff();
  }

  if (state.pendingDirReconcile) {
    let reconciled = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reconcileEpochBefore = state.reconcileEpoch;
      const entryCheck = await checkUnwatchedDirEntriesDiff(
        watchDir,
        fp,
        shouldInvalidateFilename,
        signal,
      );
      if (!isStillCurrent()) return { kind: 'retry_loop' };
      if (entryCheck === 'dir_replaced') return { kind: 'evict_and_rescan' };
      if (entryCheck === 'entries_changed') {
        return finishWithFingerprintDiff();
      }
      if (state.reconcileEpoch === reconcileEpochBefore) {
        state.pendingDirReconcile = false;
        reconciled = true;
        break;
      }
    }
    if (!reconciled) {
      return { kind: 'evict_and_rescan' };
    }
  }

  if (now < value.lastVerifiedAt || now - value.lastVerifiedAt >= shortTtlMs) {
    const hotProbe = await runBaselineHotProbe(signal);
    if (!isStillCurrent()) return { kind: 'retry_loop' };
    if (hotProbe.kind === 'dir_replaced') return { kind: 'evict_and_rescan' };
    if (hotProbe.kind === 'stat_failed') {
      const outcome = await runFullRevalidate(now, signal);
      if (!isStillCurrent()) return { kind: 'retry_loop' };
      if (outcome.freshness === 'fresh' && outcome.fullVerified) {
        return finishWithRefreshOrHit(true);
      }
      return { kind: 'evict_and_rescan' };
    }
    if (hotProbe.kind === 'dir_changed') {
      return finishWithFingerprintDiff();
    }
  }

  return finishWithRefreshOrHit(true);
}
