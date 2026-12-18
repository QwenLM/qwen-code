/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core';
import { SESSION_RECENCY_SUFFIX } from '@qwen-code/qwen-code-core/services/session-recency.js';
import type { BridgeSessionSummary } from '../acp-session-bridge.js';
import {
  captureCatalogDirStateAsync,
  diffCatalogFingerprints,
  fingerprintsMatch,
  hasDirClockMovedSinceStart,
  isDirectorySameInodeAsync,
  isExistingDirectoryAsync,
  isSessionCatalogRelevantFilename,
  verifyCatalogDirFreshAsync,
  type CatalogDirFileStamp,
  type CatalogDirFingerprint,
  type CatalogDirIdentity,
  type CatalogDirState,
  type DirectoryFreshness,
  type LightweightDirStat,
} from './persisted-session-list-cache-fs.js';
import {
  probeSoftRevalidationDrift,
  type SoftRevalidationProbeResult,
} from './persisted-session-list-soft-refresh.js';
import {
  abortUnwatchedHotProbe,
  capturePreRefreshFileStamps,
  createUnwatchedFingerprintState,
  recordPinnedHotFile,
  renewUnwatchedValueInPlace,
  runUnwatchedHotProbeSingleFlight,
  runUnwatchedLookupFlow,
  runUnwatchedPeekFlow,
  syncUnwatchedIncrementalStamps,
  type UnwatchedFingerprintState,
  type UnwatchedHotProbeLoad,
} from './persisted-session-list-unwatched-revalidation.js';

export { isSessionCatalogRelevantFilename };

export interface PersistedSessionListWatcher {
  close(): void;
}

export type WatchSessionListDirectory = (
  dir: string,
  onEvent: (filename: string | null) => void,
  onError: () => void,
) => PersistedSessionListWatcher;

export interface PersistedSessionListCacheOptions {
  /**
   * Extended TTL used while a directory watcher or stat-based directory
   * fingerprint is actively monitoring the slot's chats directory. Falls back
   * to `ttlMs` whenever monitoring is disabled, unavailable, or reports an
   * error.
   */
  watchedTtlMs?: number;
  /**
   * Optional idle eviction ceiling (> `watchedTtlMs`) for healthy watched
   * incremental snapshots. When set, reaching `watchedTtlMs` performs in-place
   * soft revalidation (preserving unchanged summaries and secondary caches)
   * instead of destroying the snapshot, while evicting and closing the watcher
   * after `watchedIdleEvictMs` without reads.
   */
  watchedIdleEvictMs?: number;
  /** Returns true when a watch event filename should invalidate the cached catalog. */
  shouldInvalidateFilename?: (filename: string | null) => boolean;
  /**
   * Optional seam for deterministic testing; defaults to non-persistent
   * `fs.watch` on non-macOS platforms and `undefined` (fingerprint-only) on
   * macOS to avoid FSEvents `FSWatcher.close()` main-thread stalls.
   */
  watchDirectory?: WatchSessionListDirectory;
  /**
   * Enables stat-based directory revalidation alongside `fs.watch` (and as the
   * sole revalidation mechanism on macOS) to protect against silent or stalled
   * OS directory watchers. Defaults to `true` when no explicit `watchDirectory`
   * override is supplied (including the macOS built-in fingerprint-only default),
   * and `false` otherwise.
   */
  enableDirectoryFingerprint?: boolean;
  /**
   * Called when `fs.watch` observes a row-sidecar or transcript update for a
   * single session so row-level sidecar caches can evict just that session
   * without rescanning the workspace catalog.
   */
  onSidecarDirty?: (
    snapshot: PersistedSessionListSnapshot,
    sessionId: string,
  ) => void;
  /**
   * Called whenever a watcher event or reconcile makes a cached cold-scan
   * sidecar presence mask potentially stale (including worktree sidecars,
   * mid-scan events flushed on snapshot install, and whole-snapshot reconciles
   * where `sessionId` is `null`).
   */
  onSidecarMaskDirty?: (
    snapshot: PersistedSessionListSnapshot,
    sessionId: string | null,
  ) => void;
  /**
   * Called when watcher events or invalidations dirty prompt-time state so
   * cross-request prompt-time flights can mark matching reads stale.
   */
  onPromptTimeDirty?: (
    scope: PersistedSessionListScope,
    sessionId: string | null,
    reason: 'all' | 'transcript' | 'sidecar',
  ) => void;
}

const COARSE_FS_CLOCK_TICK_MS = 50;
const MAX_INCREMENTAL_DIRTY_FILES = 64;
const MAX_INFLIGHT_DIRTY_SIDECAR_IDS = 256;

const ROW_SIDECAR_SUFFIXES = [
  '.pr.json',
  '.artifacts.json',
  '.goal.json',
  '.ledger.jsonl',
] as const;
const WORKTREE_SIDECAR_SUFFIXES = [
  '.worktree.json',
  '.worktree-snapshot.tar.gz',
  '.worktree-snapshot.json',
] as const;
const PROMPT_TIME_SIDECAR_SUFFIX = '.prompt-time.json';

function classifyCatalogSidecarFilename(filename: string | null):
  | {
      sessionId: string;
      kind: 'prompt_time' | 'recency' | 'row_sidecar' | 'worktree_sidecar';
      /** Every id the Rust producer may have keyed this file's mask bit under. */
      maskSessionIds?: readonly string[];
    }
  | undefined {
  if (!filename) return undefined;
  if (filename.endsWith(PROMPT_TIME_SIDECAR_SUFFIX)) {
    const sessionId = filename.slice(0, -PROMPT_TIME_SIDECAR_SUFFIX.length);
    return sessionId ? { sessionId, kind: 'prompt_time' } : undefined;
  }
  if (filename.endsWith(SESSION_RECENCY_SUFFIX)) {
    const sessionId = filename.slice(0, -SESSION_RECENCY_SUFFIX.length);
    return sessionId ? { sessionId, kind: 'recency' } : undefined;
  }
  for (const suffix of WORKTREE_SIDECAR_SUFFIXES) {
    if (filename.endsWith(suffix)) {
      // Snapshot archives carry `<sessionId>.<ts>.<pid>.worktree-snapshot.*`,
      // and legacy ones `<sessionId>.<tag>.worktree-snapshot.*`. The Rust
      // producer keys the bit under the full prefix, the ts/pid-stripped stem
      // and the first-dot stem, so invalidate every one of those ids.
      const prefix = filename.slice(0, -suffix.length);
      if (!prefix) return undefined;
      if (suffix === '.worktree.json') {
        return { sessionId: prefix, kind: 'worktree_sidecar' };
      }
      const dot = prefix.indexOf('.');
      const stripped = prefix.replace(/\.\d+\.\d+$/, '');
      return {
        sessionId: stripped,
        kind: 'worktree_sidecar',
        maskSessionIds: [
          ...new Set([
            prefix,
            stripped,
            dot === -1 ? prefix : prefix.slice(0, dot),
          ]),
        ],
      };
    }
  }
  for (const suffix of ROW_SIDECAR_SUFFIXES) {
    if (filename.endsWith(suffix)) {
      const sessionId = filename.slice(0, -suffix.length);
      return sessionId ? { sessionId, kind: 'row_sidecar' } : undefined;
    }
  }
  return undefined;
}

function findPromptTimeEntryCaseInsensitive(
  map: Map<string, PersistedSessionPromptTimeEntry> | undefined,
  sessionId: string,
): { key: string; entry: PersistedSessionPromptTimeEntry } | undefined {
  if (!map) return undefined;
  const exact = map.get(sessionId);
  if (exact !== undefined) return { key: sessionId, entry: exact };
  const lower = sessionId.toLowerCase();
  for (const [k, v] of map) {
    if (k.toLowerCase() === lower) return { key: k, entry: v };
  }
  return undefined;
}

function findRecencyEntryCaseInsensitive(
  map: Map<string, PersistedSessionRecencyEntry> | undefined,
  sessionId: string,
): { key: string; entry: PersistedSessionRecencyEntry } | undefined {
  if (!map) return undefined;
  const exact = map.get(sessionId);
  if (exact !== undefined) return { key: sessionId, entry: exact };
  const lower = sessionId.toLowerCase();
  for (const [key, entry] of map) {
    if (key.toLowerCase() === lower) return { key, entry };
  }
  return undefined;
}

function deleteRecencyEntry(
  snapshot: PersistedSessionListSnapshot,
  sessionId: string,
): void {
  const lower = sessionId.toLowerCase();
  const inFlight = snapshot.recencyInFlight?.get(lower);
  if (inFlight !== undefined) {
    inFlight.epoch += 1;
  }
  const map = snapshot.recencyBySessionId;
  if (!map) return;
  // Evict the exact key and every case twin unconditionally: an early return
  // on the exact hit would leave twins serving a pre-event value until TTL.
  // Map iteration tolerates deleting the current key, so no key-set copy.
  for (const key of map.keys()) {
    if (key.toLowerCase() === lower) {
      map.delete(key);
    }
  }
}

function evictMidScanDirtyRecency(
  snapshot: PersistedSessionListSnapshot,
  load: { dirtyRecencySessionIds?: Set<string>; recencyAllDirty?: boolean },
): void {
  if (load.recencyAllDirty) {
    snapshot.recencyBySessionId?.clear();
    load.recencyAllDirty = false;
    load.dirtyRecencySessionIds?.clear();
    return;
  }
  if (load.dirtyRecencySessionIds !== undefined) {
    for (const dirtyId of load.dirtyRecencySessionIds) {
      deleteRecencyEntry(snapshot, dirtyId);
    }
    load.dirtyRecencySessionIds.clear();
  }
}

function extractCatalogFilenameSessionId(filename: string): string | undefined {
  if (filename.endsWith('.ledger.jsonl')) return undefined;
  if (filename.endsWith('.jsonl')) {
    const id = filename.slice(0, -'.jsonl'.length);
    return id || undefined;
  }
  if (filename.endsWith('.title.json')) {
    const id = filename.slice(0, -'.title.json'.length);
    return id || undefined;
  }
  return undefined;
}

function isCatalogTranscriptFilename(filename: string): boolean {
  return filename.endsWith('.jsonl') && !filename.endsWith('.ledger.jsonl');
}

type InFlightDirectoryFreshness = DirectoryFreshness | 'needs_rescan';

function defaultWatchDirectory(
  dir: string,
  onEvent: (filename: string | null) => void,
  onError: () => void,
): PersistedSessionListWatcher {
  const watcher = fs.watch(dir, { persistent: false }, (_eventType, name) => {
    onEvent(typeof name === 'string' ? name : null);
  });
  watcher.on('error', () => {
    onError();
  });
  return watcher;
}

export interface PersistedSessionListScope {
  runtimeBaseDir: string;
  workspaceCwd: string;
  archiveState: SessionArchiveState;
}

export interface PersistedSessionListReconcileOptions {
  /**
   * Session IDs whose transcript and row-sidecar state may have been updated
   * in place before the directory watcher delivered an event.
   */
  sessionIds?: readonly string[];
}

export interface PersistedSessionStorageMeta {
  mtimeMs: number;
  fileName: string;
}

export interface PersistedSessionPromptTimeEntry {
  value: string | undefined;
  persisted: boolean;
  /**
   * Suppresses deleting this entry from `fs.watch` echoes of the
   * `.prompt-time.json` sidecar that `getLastUserPromptAt` just persisted;
   * transcript `.jsonl` events always invalidate unconditionally.
   */
  ignoreSidecarEchoUntil?: number;
}

export interface PersistedSessionRecencyEntry {
  value: string;
  persisted: boolean;
  /** See PersistedSessionPromptTimeEntry.ignoreSidecarEchoUntil. */
  ignoreSidecarEchoUntil?: number;
}

export interface PersistedSessionRecencyInFlight {
  count: number;
  epoch: number;
}

export interface PersistedSessionListSnapshot {
  sessions: ReadonlyArray<Readonly<BridgeSessionSummary>>;
  truncated: boolean;
  scanPages: number;
  scanDurationMs: number;
  catalogReadFallbacks?: number;
  /** Optional storage sort/cursor keys for default non-organized pagination. */
  storageMetaById?: ReadonlyMap<string, PersistedSessionStorageMeta>;
  /** Optional session lookup map for targeted sidecar invalidation. */
  summaryById?: ReadonlyMap<string, Readonly<BridgeSessionSummary>>;
  /** Optional lazily populated prompt-time cache invalidated per session. */
  promptTimesBySessionId?: Map<string, PersistedSessionPromptTimeEntry>;
  /** Optional lazily populated recency cache invalidated per session. */
  recencyBySessionId?: Map<string, PersistedSessionRecencyEntry>;
  /** Tracks active recency reads by lowercase sessionId to reject stale writes. */
  recencyInFlight?: Map<string, PersistedSessionRecencyInFlight>;
  /**
   * Optional transcript filenames skipped during a cold scan because a
   * transient I/O error prevented reading a required sidecar; merged into the
   * slot's dirty queue so the next lookup retries them via `refreshFiles`.
   */
  retryFilenames?: ReadonlySet<string>;
}

export type PersistedSessionListRefreshResult =
  | PersistedSessionListSnapshot
  | {
      snapshot: PersistedSessionListSnapshot;
      retryFilenames?: ReadonlySet<string>;
    }
  | undefined;

export type PersistedSessionListRefreshFiles = (
  filenames: ReadonlySet<string>,
  current: PersistedSessionListSnapshot,
  signal: AbortSignal,
) => Promise<PersistedSessionListRefreshResult>;

export interface PersistedSessionListLookupOptions {
  signal?: AbortSignal;
  watchDir?: string;
  /**
   * Incrementally refreshes a bounded set of changed catalog filenames
   * (`<id>.jsonl` / `<id>.title.json`) into the cached snapshot instead of
   * evicting the whole workspace catalog or blocking mid-scan caching.
   * Returning `undefined` falls back to a full scan.
   */
  refreshFiles?: PersistedSessionListRefreshFiles;
  /**
   * When true and a healthy native `fs.watch` handle is active on non-darwin
   * hosts, verify freshness with a single directory stat + dirty file queue
   * instead of pre/post-scan and 2s full-directory `lstat` sweeps.
   */
  trustHealthyWatcher?: boolean;
}

export interface PersistedSessionListFreshVersion {
  contentVersion: number;
  sidecarVersion: number;
  hasHealthyWatcher: boolean;
  recordedAt: number;
  fingerprintBacked?: boolean;
  fingerprintVerified?: boolean;
}

export type PersistedSessionListCacheStatus =
  | 'scan'
  | 'cache_hit'
  | 'single_flight';

export interface PersistedSessionListLookup {
  status: PersistedSessionListCacheStatus;
  promise: Promise<PersistedSessionListSnapshot>;
  cacheAgeMs?: number;
}

interface CachedSnapshot {
  snapshot: PersistedSessionListSnapshot;
  completedAt: number;
  lastVerifiedAt: number;
  lastRevalidatedAt: number;
  lastAccessedAt: number;
  ttlMs: number;
  watchDir?: string;
  dirIdentity?: CatalogDirIdentity;
  dirFingerprint?: CatalogDirFingerprint;
  dirMissingAtScan?: boolean;
  supportsIncrementalRefresh?: boolean;
  lightweightWatcherMode?: boolean;
  lightweightDirStat?: LightweightDirStat;
  softWatchedMode?: boolean;
  softRevalidateStamps?: Map<string, CatalogDirFileStamp>;
  unwatchedState?: UnwatchedFingerprintState;
  expiryTimer: ReturnType<typeof setTimeout>;
}

interface SlotWatcher {
  dir: string;
  dirDev?: number;
  dirIno?: number;
  handle: PersistedSessionListWatcher;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export interface SessionListLoad<T> {
  controller: AbortController;
  promise: Promise<T>;
  waiterCount: number;
  settled: boolean;
}

interface InFlightFreshnessOutcome {
  freshness: InFlightDirectoryFreshness;
  fullVerified: boolean;
}

interface InFlightFreshnessCheck
  extends SessionListLoad<InFlightFreshnessOutcome> {
  requestedWatchDir: string | undefined;
  forceFullStat: boolean;
}

interface InFlightLoad extends SessionListLoad<PersistedSessionListSnapshot> {
  generation: number;
  watchDir?: string;
  dirStartKind?: CatalogDirState['kind'];
  dirIdentity?: CatalogDirIdentity;
  dirFingerprint?: CatalogDirFingerprint;
  startDirMtimeMs?: number;
  startDirCtimeMs?: number;
  lastVerifiedAt: number;
  freshnessCheck?: InFlightFreshnessCheck;
  supportsIncrementalRefresh?: boolean;
  lightweightWatcherMode?: boolean;
  dirtyFiles?: Set<string>;
  dirtySidecarIds?: Set<string>;
  invalidateAllSidecarMasks?: boolean;
  dirtyRecencySessionIds?: Set<string>;
  recencyAllDirty?: boolean;
}

interface QueuedFollowUp extends SessionListLoad<PersistedSessionListSnapshot> {
  watchDir: string | undefined;
  loader: (signal: AbortSignal) => Promise<PersistedSessionListSnapshot>;
  supportsIncrementalRefresh: boolean;
  trustHealthyWatcher: boolean;
  started: boolean;
  run: (existingLoad?: InFlightLoad) => void;
  cancel: (reason: unknown) => void;
}

interface RevalidationOutcome {
  freshness: DirectoryFreshness;
  fullVerified: boolean;
  dirClockChanged?: boolean;
}

interface InFlightRevalidation extends SessionListLoad<RevalidationOutcome> {
  generation: number;
  value: CachedSnapshot;
  forceFullStat: boolean;
  invalidated: boolean;
}

export function waitForSessionListLoad<T>(
  load: SessionListLoad<T>,
  signal?: AbortSignal,
  onAbandoned?: () => void,
): Promise<T> {
  load.waiterCount += 1;
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      load.waiterCount -= 1;
      if (load.waiterCount === 0 && !load.settled) {
        load.controller.abort(
          new DOMException('No active session list waiters', 'AbortError'),
        );
        onAbandoned?.();
      }
      finish();
    };
    const onAbort = () => {
      if (load.settled) return;
      settle(() => reject(signal?.reason));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    void load.promise.then(
      (result) => settle(() => resolve(result)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

interface InFlightIncrementalRefresh
  extends SessionListLoad<PersistedSessionListSnapshot | undefined> {
  generation: number;
  value: CachedSnapshot;
  invalidated: boolean;
  dirtyRecencySessionIds?: Set<string>;
}

interface InFlightSoftRevalidation
  extends SessionListLoad<SoftRevalidationProbeResult> {
  generation: number;
  value: CachedSnapshot;
  invalidated: boolean;
  applied: boolean;
}

interface CacheSlot {
  scope?: PersistedSessionListScope;
  generation: number;
  contentVersion: number;
  sidecarVersion: number;
  value?: CachedSnapshot;
  dirtyFiles?: Set<string>;
  inFlightRefresh?: InFlightIncrementalRefresh;
  inFlight?: InFlightLoad;
  queuedFollowUp?: QueuedFollowUp;
  revalidation?: InFlightRevalidation;
  softRevalidation?: InFlightSoftRevalidation;
  hotProbe?: UnwatchedHotProbeLoad;
  watcher?: SlotWatcher;
}

export class PersistedSessionListCache {
  private readonly slots = new Map<string, CacheSlot>();
  private readonly watchedTtlMs: number;
  private readonly watchedIdleEvictMs: number | undefined;
  private readonly shouldInvalidateFilename: (
    filename: string | null,
  ) => boolean;
  private readonly watchDirectory: WatchSessionListDirectory | undefined;
  private readonly enableDirectoryFingerprint: boolean;
  private readonly onSidecarDirty:
    | ((snapshot: PersistedSessionListSnapshot, sessionId: string) => void)
    | undefined;
  private readonly onSidecarMaskDirty:
    | ((
        snapshot: PersistedSessionListSnapshot,
        sessionId: string | null,
      ) => void)
    | undefined;
  private readonly onPromptTimeDirty:
    | ((
        scope: PersistedSessionListScope,
        sessionId: string | null,
        reason: 'all' | 'transcript' | 'sidecar',
      ) => void)
    | undefined;
  private readonly snapshotVersions = new WeakMap<
    PersistedSessionListSnapshot,
    number
  >();
  private retainedSummaries = 0;
  private versionCounter = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxRetainedSummaries: number,
    options: PersistedSessionListCacheOptions = {},
  ) {
    this.watchedTtlMs = Math.max(ttlMs, options.watchedTtlMs ?? ttlMs);
    this.watchedIdleEvictMs =
      options.watchedIdleEvictMs !== undefined &&
      options.watchedIdleEvictMs > this.watchedTtlMs
        ? options.watchedIdleEvictMs
        : undefined;
    this.shouldInvalidateFilename =
      options.shouldInvalidateFilename ?? isSessionCatalogRelevantFilename;
    this.onSidecarDirty = options.onSidecarDirty;
    this.onSidecarMaskDirty = options.onSidecarMaskDirty;
    this.onPromptTimeDirty = options.onPromptTimeDirty;
    // On macOS, libuv multiplexes all directory fs.watch handles onto one
    // shared FSEvents CFRunLoop thread and synchronously blocks the JS main
    // thread on uv_sem_wait() inside FSWatcher.close(). Rely on stat-based
    // directory fingerprinting instead so slow or degraded fseventsd cannot
    // stall the daemon event loop.
    const defaultWatch =
      process.platform === 'darwin' ? undefined : defaultWatchDirectory;
    this.watchDirectory = options.watchDirectory ?? defaultWatch;
    this.enableDirectoryFingerprint =
      options.enableDirectoryFingerprint ??
      options.watchDirectory === undefined;
  }

  private nextVersion(): number {
    this.versionCounter += 1;
    return this.versionCounter;
  }

  getSnapshotContentVersion(
    snapshot: PersistedSessionListSnapshot,
  ): number | undefined {
    return this.snapshotVersions.get(snapshot);
  }

  private isSoftWatched(slot: CacheSlot, value: CachedSnapshot): boolean {
    if (
      !value.softWatchedMode ||
      this.watchedIdleEvictMs === undefined ||
      !value.supportsIncrementalRefresh ||
      value.watchDir === undefined
    ) {
      return false;
    }
    if (value.lightweightWatcherMode) {
      return (
        slot.watcher !== undefined &&
        slot.watcher.dir === value.watchDir &&
        value.lightweightDirStat !== undefined
      );
    }
    return value.dirFingerprint !== undefined;
  }

  private isValueHardExpired(
    slot: CacheSlot,
    value: CachedSnapshot,
    now: number,
  ): boolean {
    if (this.isSoftWatched(slot, value)) {
      return (
        now < value.lastAccessedAt ||
        now - value.lastAccessedAt >= this.watchedIdleEvictMs!
      );
    }
    return now < value.completedAt || now - value.completedAt >= value.ttlMs;
  }

  private isSoftRevalidationDue(
    slot: CacheSlot,
    value: CachedSnapshot,
    now: number,
  ): boolean {
    if (!this.isSoftWatched(slot, value)) return false;
    return (
      now < value.lastRevalidatedAt ||
      now - value.lastRevalidatedAt >= value.ttlMs
    );
  }

  private isUnwatchedSoftFingerprint(
    slot: CacheSlot,
    value: CachedSnapshot,
  ): boolean {
    return (
      slot.watcher === undefined &&
      !value.lightweightWatcherMode &&
      value.unwatchedState !== undefined &&
      this.isSoftWatched(slot, value)
    );
  }

  getCurrentVersions(
    scope: PersistedSessionListScope,
  ): PersistedSessionListFreshVersion | undefined {
    const slot = this.slots.get(this.key(scope));
    if (
      !slot?.value ||
      slot.inFlight !== undefined ||
      slot.inFlightRefresh !== undefined ||
      (slot.dirtyFiles !== undefined && slot.dirtyFiles.size > 0) ||
      slot.value.lightweightDirStat?.pendingDirReconcile === true ||
      slot.value.unwatchedState?.pendingDirReconcile === true
    ) {
      return undefined;
    }
    const now = Date.now();
    if (this.isValueHardExpired(slot, slot.value, now)) {
      return undefined;
    }
    if (this.isSoftRevalidationDue(slot, slot.value, now)) {
      if (
        this.isUnwatchedSoftFingerprint(slot, slot.value) ||
        !this.isSoftWatched(slot, slot.value)
      ) {
        return undefined;
      }
      this.triggerBackgroundSoftRevalidation(
        this.key(scope),
        slot,
        slot.value,
        slot.generation,
      );
    }
    const unwatchedSoft = this.isUnwatchedSoftFingerprint(slot, slot.value);
    return {
      contentVersion: slot.contentVersion,
      sidecarVersion: slot.sidecarVersion,
      hasHealthyWatcher:
        slot.watcher !== undefined &&
        slot.value.lightweightWatcherMode === true,
      recordedAt: slot.value.lastRevalidatedAt,
      ...(unwatchedSoft ? { fingerprintBacked: true } : {}),
    };
  }

  async peekFreshVersion(
    scope: PersistedSessionListScope,
    watchDir: string | undefined,
    signal?: AbortSignal,
    focusSessionIds?: readonly string[],
  ): Promise<PersistedSessionListFreshVersion | undefined> {
    signal?.throwIfAborted();
    if (!watchDir) return undefined;
    const key = this.key(scope);
    const slot = this.slots.get(key);
    if (
      !slot?.value ||
      slot.inFlight !== undefined ||
      slot.inFlightRefresh !== undefined ||
      (slot.dirtyFiles !== undefined && slot.dirtyFiles.size > 0)
    ) {
      return undefined;
    }
    const value = slot.value;
    const generation = slot.generation;
    const now = Date.now();
    const isUnwatchedSoft = this.isUnwatchedSoftFingerprint(slot, value);
    const softRevalidationDue = this.isSoftRevalidationDue(slot, value, now);
    const softRevalidationServable =
      value.lightweightWatcherMode &&
      value.lightweightDirStat !== undefined &&
      slot.watcher !== undefined &&
      value.watchDir === watchDir;
    if (
      this.isValueHardExpired(slot, value, now) ||
      (!isUnwatchedSoft && softRevalidationDue && !softRevalidationServable) ||
      value.watchDir !== watchDir ||
      value.dirMissingAtScan
    ) {
      return undefined;
    }
    if (this.isSoftWatched(slot, value)) {
      value.lastAccessedAt = now;
    }
    if (softRevalidationDue && softRevalidationServable) {
      this.triggerBackgroundSoftRevalidation(key, slot, value, generation);
    }
    if (
      value.lightweightWatcherMode &&
      value.lightweightDirStat !== undefined &&
      slot.watcher !== undefined &&
      slot.watcher.dir === watchDir
    ) {
      const tracked = value.lightweightDirStat;
      if (
        tracked.pendingDirReconcile ||
        now - tracked.lastDirMutationAt < COARSE_FS_CLOCK_TICK_MS
      ) {
        return undefined;
      }
      let dirStat: fs.Stats;
      try {
        dirStat = await fsPromises.stat(watchDir);
      } catch {
        signal?.throwIfAborted();
        return undefined;
      }
      signal?.throwIfAborted();
      if (
        this.slots.get(key) !== slot ||
        slot.value !== value ||
        slot.generation !== generation ||
        slot.watcher === undefined ||
        slot.inFlight !== undefined ||
        slot.inFlightRefresh !== undefined ||
        (slot.dirtyFiles !== undefined && slot.dirtyFiles.size > 0)
      ) {
        return undefined;
      }
      if (
        !dirStat.isDirectory() ||
        dirStat.dev !== tracked.dirDev ||
        dirStat.ino !== tracked.dirIno ||
        dirStat.mtimeMs !== tracked.dirMtimeMs ||
        dirStat.ctimeMs !== tracked.dirCtimeMs
      ) {
        return undefined;
      }
      return {
        contentVersion: slot.contentVersion,
        sidecarVersion: slot.sidecarVersion,
        hasHealthyWatcher: true,
        recordedAt: value.lastRevalidatedAt,
      };
    }
    if (isUnwatchedSoft) {
      const isCurrent = () =>
        this.slots.get(key) === slot &&
        slot.value === value &&
        slot.generation === generation &&
        slot.inFlight === undefined &&
        slot.inFlightRefresh === undefined &&
        this.isUnwatchedSoftFingerprint(slot, value);
      const fresh = await runUnwatchedPeekFlow({
        slot,
        value,
        shortTtlMs: this.ttlMs,
        idleEvictMs: this.watchedIdleEvictMs!,
        now,
        focusSessionIds,
        signal,
        isStillCurrent: isCurrent,
        runFullRevalidate: (at, s) =>
          this.revalidateCachedDirectory(key, slot, value, at, true, s),
        runBaselineHotProbe: (s) =>
          this.runUnwatchedBaselineHotProbe(key, slot, value, s),
        markDirtyFiles: (names) =>
          this.markUnwatchedDirtyFiles(key, slot, value, generation, names),
      });
      if (!fresh || !isCurrent()) return undefined;
      return {
        contentVersion: slot.contentVersion,
        sidecarVersion: slot.sidecarVersion,
        hasHealthyWatcher: false,
        fingerprintBacked: true,
        fingerprintVerified: true,
        recordedAt: value.lastRevalidatedAt,
      };
    }
    const fp = value.dirFingerprint;
    if (
      !fp ||
      !fp.clockTickSettled ||
      now < value.lastVerifiedAt ||
      now - value.lastVerifiedAt >= this.ttlMs
    ) {
      return undefined;
    }
    let dirStat: fs.Stats;
    try {
      dirStat = await fsPromises.stat(watchDir);
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
    signal?.throwIfAborted();
    if (
      this.slots.get(key) !== slot ||
      slot.value !== value ||
      slot.generation !== generation ||
      slot.inFlight !== undefined ||
      slot.inFlightRefresh !== undefined ||
      (slot.dirtyFiles !== undefined && slot.dirtyFiles.size > 0)
    ) {
      return undefined;
    }
    if (
      !dirStat.isDirectory() ||
      dirStat.dev !== fp.dirDev ||
      dirStat.ino !== fp.dirIno ||
      dirStat.mtimeMs !== fp.dirMtimeMs ||
      dirStat.ctimeMs !== fp.dirCtimeMs
    ) {
      return undefined;
    }
    return {
      contentVersion: slot.contentVersion,
      sidecarVersion: slot.sidecarVersion,
      hasHealthyWatcher: false,
      recordedAt: value.lastRevalidatedAt,
    };
  }

  async lookup(
    scope: PersistedSessionListScope,
    loader: (signal: AbortSignal) => Promise<PersistedSessionListSnapshot>,
    options: PersistedSessionListLookupOptions = {},
  ): Promise<PersistedSessionListLookup> {
    options.signal?.throwIfAborted();
    const key = this.key(scope);
    const supportsIncrementalRefresh = options.refreshFiles !== undefined;
    const trustHealthyWatcher = options.trustHealthyWatcher === true;

    while (true) {
      options.signal?.throwIfAborted();
      let slot = this.slots.get(key);
      if (!slot) {
        slot = {
          scope,
          generation: 0,
          contentVersion: this.nextVersion(),
          sidecarVersion: this.nextVersion(),
        };
        this.slots.set(key, slot);
      } else if (slot.scope === undefined) {
        slot.scope = scope;
      }

      const now = Date.now();
      if (slot.value) {
        const value = slot.value;
        const generation = slot.generation;
        const cacheAgeMs = Math.max(0, now - value.lastRevalidatedAt);
        if (this.isValueHardExpired(slot, value, now)) {
          this.removeValue(slot);
          if (
            slot.inFlight === undefined &&
            !this.canKeepWatcherForDir(slot, options.watchDir)
          ) {
            this.closeWatcher(slot);
          }
        } else if (
          this.isUnwatchedSoftFingerprint(slot, value) &&
          (options.watchDir === undefined ||
            options.watchDir === value.watchDir)
        ) {
          const isCurrent = () =>
            this.slots.get(key) === slot &&
            slot.value === value &&
            slot.generation === generation;
          const action = await runUnwatchedLookupFlow({
            value,
            shortTtlMs: this.ttlMs,
            idleEvictMs: this.watchedIdleEvictMs!,
            now,
            hasRefreshFiles: options.refreshFiles !== undefined,
            shouldInvalidateFilename: this.shouldInvalidateFilename,
            signal: options.signal,
            isStillCurrent: isCurrent,
            hasActiveRefreshOrDirty: () =>
              this.hasActiveIncrementalRefresh(slot, value, generation) ||
              (slot.dirtyFiles !== undefined && slot.dirtyFiles.size > 0),
            runFullRevalidate: (at, s) =>
              this.revalidateCachedDirectory(key, slot, value, at, true, s),
            runBaselineHotProbe: (s) =>
              this.runUnwatchedBaselineHotProbe(key, slot, value, s),
            runIncrementalRefresh: (syncStamps) =>
              this.runIncrementalRefresh(
                key,
                slot,
                value,
                generation,
                options.refreshFiles!,
                options.signal,
                syncStamps,
              ),
            tryFingerprintIncrementalRefresh: () =>
              this.tryFingerprintIncrementalRefresh(
                key,
                slot,
                value,
                generation,
                options.refreshFiles!,
                options.signal,
              ),
          });
          options.signal?.throwIfAborted();
          if (action.kind === 'cache_hit') {
            return {
              status: 'cache_hit',
              promise: Promise.resolve().then(() => {
                options.signal?.throwIfAborted();
                return action.snapshot;
              }),
              cacheAgeMs: action.cacheAgeMs,
            };
          }
          if (action.kind === 'retry_loop' || !isCurrent()) {
            continue;
          }
          this.removeValue(slot);
        } else if (
          this.isUnwatchedSoftFingerprint(slot, value) &&
          options.watchDir !== value.watchDir
        ) {
          this.removeValue(slot);
        } else if (
          value.lightweightWatcherMode &&
          value.lightweightDirStat !== undefined &&
          value.watchDir !== undefined
        ) {
          if (this.isSoftWatched(slot, value)) {
            value.lastAccessedAt = now;
          }
          const hit = this.isSoftRevalidationDue(slot, value, now)
            ? await this.revalidateSoftWatchedLightweightValue(
                key,
                slot,
                value,
                generation,
                options,
              )
            : await this.revalidateLightweightCachedValue(
                key,
                slot,
                value,
                generation,
                options,
              );
          if (hit !== undefined) {
            return hit;
          }
          if (this.slots.get(key) !== slot || slot.value !== value) {
            continue;
          }
          // Fell through without resolving (dir replaced / overflow / fallback).
          this.removeValue(slot);
          if (
            slot.inFlight === undefined &&
            !this.canKeepWatcherForDir(slot, options.watchDir)
          ) {
            this.closeWatcher(slot);
          }
        } else if (value.dirMissingAtScan && value.watchDir !== undefined) {
          const existsNow = await isExistingDirectoryAsync(
            value.watchDir,
            options.signal,
          );
          options.signal?.throwIfAborted();
          if (this.slots.get(key) !== slot) {
            continue;
          }
          if (existsNow) {
            if (slot.value !== value) {
              continue;
            }
            this.removeValue(slot);
          } else if (slot.value === value && slot.generation === generation) {
            const postAgeMs = Math.max(0, Date.now() - value.completedAt);
            if (postAgeMs < value.ttlMs) {
              const snapshot = value.snapshot;
              return {
                status: 'cache_hit',
                promise: Promise.resolve().then(() => {
                  options.signal?.throwIfAborted();
                  return snapshot;
                }),
                cacheAgeMs: postAgeMs,
              };
            }
            this.removeValue(slot);
          } else {
            continue;
          }
        } else if (
          !value.watchDir ||
          (!value.dirFingerprint && !value.dirIdentity)
        ) {
          if (
            (this.hasActiveIncrementalRefresh(slot, value, generation) ||
              (slot.dirtyFiles !== undefined && slot.dirtyFiles.size > 0)) &&
            options.refreshFiles !== undefined
          ) {
            const refreshed = await this.runIncrementalRefresh(
              key,
              slot,
              value,
              generation,
              options.refreshFiles,
              options.signal,
            );
            options.signal?.throwIfAborted();
            if (refreshed !== undefined) {
              return {
                status: 'cache_hit',
                promise: Promise.resolve().then(() => {
                  options.signal?.throwIfAborted();
                  return refreshed;
                }),
                cacheAgeMs: Math.max(0, Date.now() - value.completedAt),
              };
            }
            if (this.slots.get(key) !== slot || slot.value !== value) {
              continue;
            }
            this.removeValue(slot);
          } else {
            const snapshot = value.snapshot;
            return {
              status: 'cache_hit',
              promise: Promise.resolve().then(() => {
                options.signal?.throwIfAborted();
                return snapshot;
              }),
              cacheAgeMs,
            };
          }
        } else {
          if (this.isSoftWatched(slot, value)) {
            value.lastAccessedAt = now;
          }
          const softRevalidateDue = this.isSoftRevalidationDue(
            slot,
            value,
            now,
          );
          const forceFullStat =
            value.dirFingerprint !== undefined &&
            (softRevalidateDue ||
              now < value.lastVerifiedAt ||
              now - value.lastVerifiedAt >= this.ttlMs);
          const outcome = await this.revalidateCachedDirectory(
            key,
            slot,
            value,
            now,
            forceFullStat,
            options.signal,
          );
          options.signal?.throwIfAborted();
          if (this.slots.get(key) !== slot) {
            continue;
          }
          if (
            outcome.freshness === 'fresh' &&
            slot.value === value &&
            slot.generation === generation
          ) {
            if (forceFullStat && !outcome.fullVerified) {
              continue;
            }
            if (softRevalidateDue && this.isSoftWatched(slot, value)) {
              value.lastRevalidatedAt = Date.now();
            }
            if (
              (this.hasActiveIncrementalRefresh(slot, value, generation) ||
                (slot.dirtyFiles !== undefined && slot.dirtyFiles.size > 0)) &&
              options.refreshFiles !== undefined
            ) {
              const refreshed = await this.runIncrementalRefresh(
                key,
                slot,
                value,
                generation,
                options.refreshFiles,
                options.signal,
              );
              options.signal?.throwIfAborted();
              if (refreshed !== undefined) {
                return {
                  status: 'cache_hit',
                  promise: Promise.resolve().then(() => {
                    options.signal?.throwIfAborted();
                    return refreshed;
                  }),
                  cacheAgeMs: Math.max(0, Date.now() - value.lastRevalidatedAt),
                };
              }
              if (this.slots.get(key) !== slot || slot.value !== value) {
                continue;
              }
              this.removeValue(slot);
            } else {
              const postNow = Date.now();
              if (!this.isValueHardExpired(slot, value, postNow)) {
                const snapshot = value.snapshot;
                return {
                  status: 'cache_hit',
                  promise: Promise.resolve().then(() => {
                    options.signal?.throwIfAborted();
                    return snapshot;
                  }),
                  cacheAgeMs: Math.max(0, postNow - value.lastRevalidatedAt),
                };
              }
              this.removeValue(slot);
              if (
                slot.inFlight === undefined &&
                !this.canKeepWatcherForDir(slot, options.watchDir)
              ) {
                this.closeWatcher(slot);
              }
            }
          } else if (
            outcome.freshness === 'content_changed' &&
            slot.value === value &&
            slot.generation === generation &&
            value.dirFingerprint !== undefined &&
            value.watchDir !== undefined &&
            options.refreshFiles !== undefined
          ) {
            const patched = await this.tryFingerprintIncrementalRefresh(
              key,
              slot,
              value,
              generation,
              options.refreshFiles,
              options.signal,
            );
            options.signal?.throwIfAborted();
            if (patched !== undefined) {
              if (softRevalidateDue && this.isSoftWatched(slot, value)) {
                const refreshedNow = Date.now();
                value.lastRevalidatedAt = refreshedNow;
                value.lastAccessedAt = refreshedNow;
              }
              return {
                status: 'cache_hit',
                promise: Promise.resolve().then(() => {
                  options.signal?.throwIfAborted();
                  return patched;
                }),
                cacheAgeMs: Math.max(0, Date.now() - value.lastRevalidatedAt),
              };
            }
            if (this.slots.get(key) !== slot || slot.value !== value) {
              continue;
            }
            this.removeValue(slot);
            if (
              slot.inFlight === undefined &&
              !this.canKeepWatcherForDir(slot, options.watchDir)
            ) {
              this.closeWatcher(slot);
            }
          } else if (slot.value === value) {
            this.removeValue(slot);
            if (
              slot.inFlight === undefined &&
              !(
                outcome.freshness !== 'dir_replaced' &&
                this.canKeepWatcherForDir(slot, options.watchDir)
              )
            ) {
              this.closeWatcher(slot);
            }
          } else {
            // Slot changed while revalidating (invalidated, or another waiter
            // already transitioned it to a scan / new cached value).
            continue;
          }
        }
      }

      if (
        slot.inFlight !== undefined &&
        slot.inFlight.generation === slot.generation &&
        !slot.inFlight.controller.signal.aborted
      ) {
        const inFlight = slot.inFlight;
        const inFlightGeneration = slot.generation;
        const needsInFlightCheck =
          !inFlight.lightweightWatcherMode &&
          this.enableDirectoryFingerprint &&
          (inFlight.dirStartKind !== undefined ||
            (options.watchDir !== undefined &&
              inFlight.watchDir !== undefined &&
              options.watchDir !== inFlight.watchDir));
        const inFlightForceFullStat =
          inFlight.dirFingerprint !== undefined &&
          (now < inFlight.lastVerifiedAt ||
            now - inFlight.lastVerifiedAt >= this.ttlMs);
        const inFlightOutcome: InFlightFreshnessOutcome = needsInFlightCheck
          ? await this.checkInFlightDirectoryFreshnessSingleFlight(
              inFlight,
              options.watchDir,
              now,
              inFlightForceFullStat,
              options.signal,
            )
          : { freshness: 'fresh', fullVerified: true };
        options.signal?.throwIfAborted();
        if (
          this.slots.get(key) !== slot ||
          slot.inFlight !== inFlight ||
          slot.generation !== inFlightGeneration ||
          inFlight.controller.signal.aborted
        ) {
          continue;
        }
        const inFlightFreshness = inFlightOutcome.freshness;
        if (
          inFlightFreshness === 'fresh' &&
          inFlightForceFullStat &&
          !inFlightOutcome.fullVerified
        ) {
          continue;
        }
        if (inFlightFreshness === 'fresh') {
          return {
            status: 'single_flight',
            promise: this.attachWaiter(key, slot, inFlight, options.signal),
          };
        }
        if (inFlightFreshness === 'needs_rescan') {
          return {
            status: 'single_flight',
            promise: this.enqueueFollowUp(
              key,
              slot,
              loader,
              options.watchDir,
              supportsIncrementalRefresh,
              trustHealthyWatcher,
              options.signal,
            ),
          };
        }
        slot.generation += 1;
        if (
          !(
            inFlightFreshness !== 'dir_replaced' &&
            this.canKeepWatcherForDir(slot, options.watchDir)
          )
        ) {
          this.closeWatcher(slot);
        }
      }

      const load = this.startScan(
        key,
        slot,
        loader,
        options.watchDir,
        Date.now(),
        supportsIncrementalRefresh,
        trustHealthyWatcher,
      );
      const callerPromise = this.attachWaiter(key, slot, load, options.signal);
      const pendingFollowUp = slot.queuedFollowUp;
      if (pendingFollowUp) {
        pendingFollowUp.run(load);
      }

      return {
        status: 'scan',
        promise: callerPromise,
      };
    }
  }

  private startScan(
    key: string,
    slot: CacheSlot,
    loader: (signal: AbortSignal) => Promise<PersistedSessionListSnapshot>,
    watchDir: string | undefined,
    now: number,
    supportsIncrementalRefresh = false,
    trustHealthyWatcher = false,
  ): InFlightLoad {
    const generation = slot.generation;
    const controller = new AbortController();
    const load: InFlightLoad = {
      generation,
      controller,
      promise: undefined as unknown as Promise<PersistedSessionListSnapshot>,
      waiterCount: 0,
      settled: false,
      lastVerifiedAt: now,
      ...(supportsIncrementalRefresh
        ? {
            supportsIncrementalRefresh: true,
            dirtyFiles: new Set<string>(),
          }
        : {}),
    };
    this.clearWatcherIdleTimer(slot.watcher);
    let preState: CatalogDirState | undefined;
    let dirMissingBeforeScan = false;
    let lightweightPreDir:
      | {
          dirDev: number;
          dirIno: number;
          dirMtimeMs: number;
          dirCtimeMs: number;
          initialRelevantNames?: Set<string>;
        }
      | undefined;
    const managed = Promise.resolve()
      .then(async () => {
        controller.signal.throwIfAborted();
        if (this.slots.get(key) === slot && slot.generation === generation) {
          if (watchDir && this.watchedTtlMs > this.ttlMs) {
            if (this.watchDirectory !== undefined) {
              await this.ensureWatcherAsync(
                key,
                slot,
                watchDir,
                generation,
                controller.signal,
              );
              controller.signal.throwIfAborted();
            }
            if (
              trustHealthyWatcher &&
              this.watchDirectory !== undefined &&
              this.slots.get(key) === slot &&
              slot.generation === generation &&
              slot.watcher !== undefined &&
              slot.watcher.dir === watchDir
            ) {
              try {
                const st = await fsPromises.stat(watchDir);
                controller.signal.throwIfAborted();
                if (st.isDirectory()) {
                  let initialRelevantNames: Set<string> | undefined;
                  try {
                    const dirEntries = await fsPromises.readdir(watchDir);
                    controller.signal.throwIfAborted();
                    initialRelevantNames = new Set<string>();
                    for (const entryName of dirEntries) {
                      if (this.shouldInvalidateFilename(entryName)) {
                        initialRelevantNames.add(entryName);
                      }
                    }
                  } catch {
                    controller.signal.throwIfAborted();
                  }
                  lightweightPreDir = {
                    dirDev: st.dev,
                    dirIno: st.ino,
                    dirMtimeMs: st.mtimeMs,
                    dirCtimeMs: st.ctimeMs,
                    ...(initialRelevantNames !== undefined
                      ? { initialRelevantNames }
                      : {}),
                  };
                  load.lightweightWatcherMode = true;
                  load.watchDir = watchDir;
                  load.dirIdentity = { dirDev: st.dev, dirIno: st.ino };
                  load.lastVerifiedAt = Date.now();
                }
              } catch {
                controller.signal.throwIfAborted();
              }
            } else if (
              this.enableDirectoryFingerprint &&
              this.slots.get(key) === slot &&
              slot.generation === generation &&
              (this.watchDirectory === undefined || slot.watcher !== undefined)
            ) {
              preState = await captureCatalogDirStateAsync(
                watchDir,
                this.shouldInvalidateFilename,
                COARSE_FS_CLOCK_TICK_MS,
                controller.signal,
              );
              load.watchDir = watchDir;
              load.dirStartKind = preState.kind;
              load.lastVerifiedAt = Date.now();
              if (preState.kind === 'fingerprinted') {
                load.dirFingerprint = preState.fingerprint;
                load.dirIdentity = {
                  dirDev: preState.fingerprint.dirDev,
                  dirIno: preState.fingerprint.dirIno,
                };
                load.startDirMtimeMs = preState.fingerprint.dirMtimeMs;
                load.startDirCtimeMs = preState.fingerprint.dirCtimeMs;
              } else if (preState.kind !== 'missing') {
                load.dirIdentity = preState.identity;
              }
            } else if (
              this.slots.get(key) === slot &&
              slot.generation === generation &&
              slot.watcher === undefined
            ) {
              dirMissingBeforeScan = !(await isExistingDirectoryAsync(
                watchDir,
                controller.signal,
              ));
              controller.signal.throwIfAborted();
            }
          } else if (slot.watcher !== undefined) {
            this.closeWatcher(slot);
          }
        }
        controller.signal.throwIfAborted();
        return loader(controller.signal);
      })
      .then(
        async (snapshot) => {
          const current = this.slots.get(key);
          if (current === slot && current.inFlight === load) {
            const shouldEvaluateLightweightPost =
              current.queuedFollowUp === undefined &&
              current.generation === generation &&
              !controller.signal.aborted &&
              watchDir !== undefined &&
              lightweightPreDir !== undefined;
            const shouldEvaluateMissingPost =
              !shouldEvaluateLightweightPost &&
              dirMissingBeforeScan &&
              current.queuedFollowUp === undefined &&
              current.generation === generation &&
              !controller.signal.aborted &&
              watchDir !== undefined;
            const shouldEvaluatePostState =
              !shouldEvaluateLightweightPost &&
              !shouldEvaluateMissingPost &&
              current.queuedFollowUp === undefined &&
              current.generation === generation &&
              !controller.signal.aborted &&
              watchDir !== undefined &&
              this.enableDirectoryFingerprint &&
              preState !== undefined;
            let postLightweightStat: fs.Stats | undefined;
            if (shouldEvaluateLightweightPost && watchDir !== undefined) {
              try {
                postLightweightStat = await fsPromises.stat(watchDir);
              } catch {
                controller.signal.throwIfAborted();
              }
            }
            let postState: CatalogDirState | undefined;
            let postMissingExists = false;
            let postIdentitySameInode: boolean | undefined;
            if (shouldEvaluateMissingPost && watchDir !== undefined) {
              postMissingExists = await isExistingDirectoryAsync(
                watchDir,
                controller.signal,
              );
            } else if (shouldEvaluatePostState && preState !== undefined) {
              if (preState.kind === 'missing') {
                postMissingExists = await isExistingDirectoryAsync(
                  watchDir,
                  controller.signal,
                );
              } else if (
                preState.kind === 'stat_failed' ||
                preState.kind === 'oversized'
              ) {
                postIdentitySameInode = await isDirectorySameInodeAsync(
                  watchDir,
                  preState.identity.dirDev,
                  preState.identity.dirIno,
                  controller.signal,
                );
              } else {
                postState = await captureCatalogDirStateAsync(
                  watchDir,
                  this.shouldInvalidateFilename,
                  COARSE_FS_CLOCK_TICK_MS,
                  controller.signal,
                );
              }
            }
            load.settled = true;
            const settledSlot = this.slots.get(key);
            if (settledSlot === slot && settledSlot.inFlight === load) {
              settledSlot.inFlight = undefined;
              const queuedFollowUp = settledSlot.queuedFollowUp;
              if (
                queuedFollowUp === undefined &&
                settledSlot.generation === generation &&
                !controller.signal.aborted &&
                snapshot.sessions.length <= this.maxRetainedSummaries
              ) {
                let dirFingerprint: CatalogDirFingerprint | undefined;
                let dirIdentity: CatalogDirIdentity | undefined;
                let lightweightDirStat: LightweightDirStat | undefined;
                let mutatedDuringScan = false;
                let dirReplacedDuringScan = false;
                const carryDirtyFiles = new Set<string>();
                if (load.dirtyFiles !== undefined) {
                  for (const name of load.dirtyFiles) {
                    carryDirtyFiles.add(name);
                  }
                }
                if (snapshot.retryFilenames !== undefined) {
                  for (const name of snapshot.retryFilenames) {
                    carryDirtyFiles.add(name);
                  }
                }

                if (
                  shouldEvaluateLightweightPost &&
                  lightweightPreDir !== undefined
                ) {
                  if (
                    postLightweightStat === undefined ||
                    !postLightweightStat.isDirectory() ||
                    postLightweightStat.dev !== lightweightPreDir.dirDev ||
                    postLightweightStat.ino !== lightweightPreDir.dirIno
                  ) {
                    mutatedDuringScan = true;
                    dirReplacedDuringScan = true;
                  } else if (
                    carryDirtyFiles.size > MAX_INCREMENTAL_DIRTY_FILES
                  ) {
                    mutatedDuringScan = true;
                  } else {
                    const knownRelevantNames = new Set<string>(
                      lightweightPreDir.initialRelevantNames,
                    );
                    if (snapshot.storageMetaById !== undefined) {
                      for (const meta of snapshot.storageMetaById.values()) {
                        knownRelevantNames.add(meta.fileName);
                      }
                    } else if (knownRelevantNames.size === 0) {
                      for (const session of snapshot.sessions) {
                        knownRelevantNames.add(`${session.sessionId}.jsonl`);
                      }
                    }
                    const dirClockChangedDuringScan =
                      postLightweightStat.mtimeMs !==
                        lightweightPreDir.dirMtimeMs ||
                      postLightweightStat.ctimeMs !==
                        lightweightPreDir.dirCtimeMs;
                    const installedAt = Date.now();
                    lightweightDirStat = {
                      dirDev: postLightweightStat.dev,
                      dirIno: postLightweightStat.ino,
                      dirMtimeMs: postLightweightStat.mtimeMs,
                      dirCtimeMs: postLightweightStat.ctimeMs,
                      lastDirMutationAt: installedAt,
                      pendingDirReconcile: dirClockChangedDuringScan,
                      reconcileEpoch: 0,
                      knownRelevantNames,
                    };
                    dirIdentity = {
                      dirDev: postLightweightStat.dev,
                      dirIno: postLightweightStat.ino,
                    };
                  }
                } else if (shouldEvaluateMissingPost) {
                  if (postMissingExists) {
                    mutatedDuringScan = true;
                    dirReplacedDuringScan = true;
                  }
                } else if (shouldEvaluatePostState && preState !== undefined) {
                  if (preState.kind === 'missing') {
                    if (postMissingExists) {
                      mutatedDuringScan = true;
                      dirReplacedDuringScan = true;
                    }
                  } else if (preState.kind === 'stat_failed') {
                    mutatedDuringScan = true;
                    dirReplacedDuringScan = postIdentitySameInode !== true;
                  } else if (preState.kind === 'oversized') {
                    if (postIdentitySameInode !== true) {
                      mutatedDuringScan = true;
                      dirReplacedDuringScan = true;
                    } else {
                      dirIdentity = preState.identity;
                    }
                  } else if (postState !== undefined) {
                    if (postState.kind !== 'fingerprinted') {
                      mutatedDuringScan = true;
                      dirReplacedDuringScan =
                        postState.kind === 'missing' ||
                        postState.identity.dirDev !==
                          preState.fingerprint.dirDev ||
                        postState.identity.dirIno !==
                          preState.fingerprint.dirIno;
                    } else if (
                      !fingerprintsMatch(
                        preState.fingerprint,
                        postState.fingerprint,
                      )
                    ) {
                      dirReplacedDuringScan =
                        preState.fingerprint.dirDev !==
                          postState.fingerprint.dirDev ||
                        preState.fingerprint.dirIno !==
                          postState.fingerprint.dirIno;
                      const incrementalDiffs =
                        !dirReplacedDuringScan && supportsIncrementalRefresh
                          ? diffCatalogFingerprints(
                              preState.fingerprint,
                              postState.fingerprint,
                              MAX_INCREMENTAL_DIRTY_FILES,
                            )
                          : undefined;
                      // Fail closed on mid-scan ABA ghosts (e.g. on darwin
                      // without a watcher): if the scan observed a transcript
                      // that no longer exists in postState.relevantFiles, skip
                      // caching so the deleted row cannot be served for 30s.
                      let hasMidScanGhost = false;
                      if (
                        incrementalDiffs !== undefined &&
                        incrementalDiffs.size > 0
                      ) {
                        const postRelevant =
                          postState.fingerprint.relevantFiles;
                        if (snapshot.storageMetaById !== undefined) {
                          for (const meta of snapshot.storageMetaById.values()) {
                            if (!postRelevant.has(meta.fileName)) {
                              hasMidScanGhost = true;
                              break;
                            }
                          }
                        } else {
                          for (const session of snapshot.sessions) {
                            if (
                              !postRelevant.has(`${session.sessionId}.jsonl`)
                            ) {
                              hasMidScanGhost = true;
                              break;
                            }
                          }
                        }
                      }
                      if (
                        !hasMidScanGhost &&
                        incrementalDiffs !== undefined &&
                        incrementalDiffs.size > 0 &&
                        incrementalDiffs.size + carryDirtyFiles.size <=
                          MAX_INCREMENTAL_DIRTY_FILES
                      ) {
                        for (const name of incrementalDiffs) {
                          carryDirtyFiles.add(name);
                        }
                        dirFingerprint = postState.fingerprint;
                        dirIdentity = {
                          dirDev: postState.fingerprint.dirDev,
                          dirIno: postState.fingerprint.dirIno,
                        };
                      } else {
                        mutatedDuringScan = true;
                      }
                    } else if (
                      this.watchDirectory === undefined &&
                      hasDirClockMovedSinceStart(
                        postState.fingerprint.dirMtimeMs,
                        postState.fingerprint.dirCtimeMs,
                        load.startDirMtimeMs,
                        load.startDirCtimeMs,
                      )
                    ) {
                      // Without a native directory watcher, a directory timestamp
                      // change during the scan can indicate an ABA create+delete
                      // that the loader observed; skip caching rather than pinning
                      // a deleted session for watchedTtlMs.
                      mutatedDuringScan = true;
                    } else {
                      dirFingerprint = postState.fingerprint;
                      dirIdentity = {
                        dirDev: postState.fingerprint.dirDev,
                        dirIno: postState.fingerprint.dirIno,
                      };
                    }
                  }
                }
                if (
                  carryDirtyFiles.size > MAX_INCREMENTAL_DIRTY_FILES ||
                  (!supportsIncrementalRefresh && carryDirtyFiles.size > 0)
                ) {
                  mutatedDuringScan = true;
                }
                if (mutatedDuringScan) {
                  await this.parkOrCloseWatcherAfterInodeCheckAsync(
                    key,
                    settledSlot,
                    !dirReplacedDuringScan && settledSlot.watcher !== undefined,
                  );
                } else {
                  const watcherMatchesDir =
                    watchDir !== undefined &&
                    settledSlot.watcher?.dir === watchDir &&
                    (!this.enableDirectoryFingerprint ||
                      (lightweightDirStat !== undefined &&
                        settledSlot.watcher.dirDev ===
                          lightweightDirStat.dirDev &&
                        settledSlot.watcher.dirIno ===
                          lightweightDirStat.dirIno) ||
                      (dirFingerprint !== undefined &&
                        settledSlot.watcher.dirDev === dirFingerprint.dirDev &&
                        settledSlot.watcher.dirIno === dirFingerprint.dirIno));
                  if (
                    settledSlot.watcher !== undefined &&
                    this.enableDirectoryFingerprint &&
                    (dirFingerprint !== undefined ||
                      lightweightDirStat !== undefined) &&
                    !watcherMatchesDir
                  ) {
                    this.closeWatcher(settledSlot);
                  }
                  const fingerprintMatchesDir =
                    this.watchDirectory === undefined &&
                    watchDir !== undefined &&
                    this.watchedTtlMs > this.ttlMs &&
                    this.enableDirectoryFingerprint &&
                    dirFingerprint !== undefined;
                  const effectiveTtlMs =
                    watcherMatchesDir || fingerprintMatchesDir
                      ? this.watchedTtlMs
                      : this.ttlMs;
                  const dirMissingAtScan =
                    shouldEvaluateMissingPost ||
                    (shouldEvaluatePostState && preState?.kind === 'missing');
                  if (load.invalidateAllSidecarMasks) {
                    this.onSidecarMaskDirty?.(snapshot, null);
                  } else if (load.dirtySidecarIds !== undefined) {
                    for (const dirtyId of load.dirtySidecarIds) {
                      this.onSidecarMaskDirty?.(snapshot, dirtyId);
                    }
                  }
                  evictMidScanDirtyRecency(snapshot, load);
                  this.installValue(
                    key,
                    settledSlot,
                    snapshot,
                    effectiveTtlMs,
                    dirFingerprint !== undefined ||
                      dirIdentity !== undefined ||
                      lightweightDirStat !== undefined ||
                      dirMissingAtScan
                      ? watchDir
                      : undefined,
                    dirFingerprint,
                    dirIdentity,
                    supportsIncrementalRefresh,
                    lightweightDirStat,
                    carryDirtyFiles,
                    dirMissingAtScan,
                  );
                }
              } else if (queuedFollowUp !== undefined) {
                queuedFollowUp.run();
              } else if (settledSlot.value === undefined) {
                await this.parkOrCloseWatcherAfterInodeCheckAsync(
                  key,
                  settledSlot,
                  !controller.signal.aborted &&
                    snapshot.sessions.length <= this.maxRetainedSummaries &&
                    settledSlot.generation !== generation &&
                    settledSlot.watcher !== undefined,
                );
              }
            }
          } else {
            load.settled = true;
          }
          evictMidScanDirtyRecency(snapshot, load);
          return snapshot;
        },
        async (error: unknown) => {
          load.settled = true;
          const current = this.slots.get(key);
          if (current === slot && current.inFlight === load) {
            current.inFlight = undefined;
            const queuedFollowUp = current.queuedFollowUp;
            if (queuedFollowUp !== undefined) {
              queuedFollowUp.run();
            } else {
              await this.parkOrCloseWatcherAfterInodeCheckAsync(
                key,
                current,
                current.watcher !== undefined,
              );
            }
          }
          throw error;
        },
      );
    load.promise = managed;
    slot.inFlight = load;
    return load;
  }

  private enqueueFollowUp(
    key: string,
    slot: CacheSlot,
    loader: (signal: AbortSignal) => Promise<PersistedSessionListSnapshot>,
    watchDir: string | undefined,
    supportsIncrementalRefresh: boolean,
    trustHealthyWatcher: boolean,
    signal?: AbortSignal,
  ): Promise<PersistedSessionListSnapshot> {
    let followUp = slot.queuedFollowUp;
    if (!followUp) {
      const controller = new AbortController();
      let resolveFollowUp!: (value: PersistedSessionListSnapshot) => void;
      let rejectFollowUp!: (reason: unknown) => void;
      const promise = new Promise<PersistedSessionListSnapshot>(
        (resolve, reject) => {
          resolveFollowUp = resolve;
          rejectFollowUp = reject;
        },
      );
      void promise.catch(() => {});

      let targetLoad: InFlightLoad | undefined;
      let followUpSettled = false;
      const entry: QueuedFollowUp = {
        controller,
        promise,
        waiterCount: 0,
        get settled(): boolean {
          return followUpSettled || targetLoad?.settled === true;
        },
        set settled(value: boolean) {
          followUpSettled = value;
        },
        watchDir,
        loader,
        supportsIncrementalRefresh,
        trustHealthyWatcher,
        started: false,
        run: (existingLoad?: InFlightLoad) => {
          if (entry.started) return;
          entry.started = true;
          if (slot.queuedFollowUp === entry) {
            slot.queuedFollowUp = undefined;
          }
          if (entry.controller.signal.aborted) {
            followUpSettled = true;
            rejectFollowUp(entry.controller.signal.reason);
            return;
          }
          targetLoad =
            existingLoad ??
            this.startScan(
              key,
              slot,
              entry.loader,
              entry.watchDir,
              Date.now(),
              entry.supportsIncrementalRefresh,
              entry.trustHealthyWatcher,
            );
          void this.attachWaiter(
            key,
            slot,
            targetLoad,
            entry.controller.signal,
          ).then(
            (snapshot) => {
              followUpSettled = true;
              resolveFollowUp(snapshot);
            },
            (error: unknown) => {
              followUpSettled = true;
              rejectFollowUp(error);
            },
          );
        },
        cancel: (reason: unknown) => {
          if (entry.started) return;
          entry.started = true;
          followUpSettled = true;
          if (slot.queuedFollowUp === entry) {
            slot.queuedFollowUp = undefined;
          }
          entry.controller.abort(reason);
          rejectFollowUp(reason);
        },
      };
      slot.queuedFollowUp = entry;
      followUp = entry;
    } else {
      followUp.loader = loader;
      followUp.supportsIncrementalRefresh =
        followUp.supportsIncrementalRefresh || supportsIncrementalRefresh;
      followUp.trustHealthyWatcher =
        followUp.trustHealthyWatcher || trustHealthyWatcher;
      if (watchDir !== undefined) {
        followUp.watchDir = watchDir;
      }
    }

    return waitForSessionListLoad(followUp, signal, () => {
      if (slot.queuedFollowUp === followUp) {
        followUp.started = true;
        followUp.settled = true;
        slot.queuedFollowUp = undefined;
        if (slot.value === undefined && slot.inFlight === undefined) {
          const watcher = slot.watcher;
          this.parkOrCloseWatcher(key, slot, watcher !== undefined);
          if (watcher !== undefined && this.enableDirectoryFingerprint) {
            this.recheckWatcherInodeAsync(key, slot, watcher);
          }
        }
      }
    });
  }

  invalidate(scope: PersistedSessionListScope): void {
    this.onPromptTimeDirty?.(scope, null, 'all');
    const key = this.key(scope);
    const slot = this.slots.get(key);
    if (!slot) return;
    if (slot.inFlight !== undefined) {
      slot.inFlight.recencyAllDirty = true;
    }
    this.invalidateSlot(key, slot, slot.watcher !== undefined);
  }

  /**
   * Reconciles a cached scope against recent daemon-observed activity without
   * wiping a healthy watched incremental snapshot. Falls back to full slot
   * invalidation whenever the slot is cold, expired, unwatched, non-incremental,
   * or has an in-flight scan/refresh/revalidation that could otherwise surface
   * or install a pre-mutation snapshot.
   */
  reconcile(
    scope: PersistedSessionListScope,
    options?: PersistedSessionListReconcileOptions,
  ): void {
    const dirtySessionIds = options?.sessionIds;
    if (dirtySessionIds !== undefined && dirtySessionIds.length > 0) {
      for (const id of dirtySessionIds) {
        if (id) this.onPromptTimeDirty?.(scope, id, 'all');
      }
    } else {
      this.onPromptTimeDirty?.(scope, null, 'all');
    }
    const key = this.key(scope);
    const slot = this.slots.get(key);
    if (!slot) return;
    const value = slot.value;
    const isWatchedIncremental =
      value !== undefined &&
      slot.watcher !== undefined &&
      value.lightweightWatcherMode === true &&
      value.lightweightDirStat !== undefined;
    const isUnwatchedIncremental =
      value !== undefined && this.isUnwatchedSoftFingerprint(slot, value);
    if (
      !value ||
      this.isValueHardExpired(slot, value, Date.now()) ||
      slot.inFlight !== undefined ||
      slot.inFlightRefresh !== undefined ||
      slot.revalidation !== undefined ||
      slot.softRevalidation !== undefined ||
      !value.supportsIncrementalRefresh ||
      (!isWatchedIncremental && !isUnwatchedIncremental)
    ) {
      if (slot.inFlight !== undefined) {
        const sessionIds = options?.sessionIds;
        if (sessionIds !== undefined && sessionIds.length > 0) {
          slot.inFlight.dirtyRecencySessionIds ??= new Set<string>();
          for (const sessionId of sessionIds) {
            if (sessionId) slot.inFlight.dirtyRecencySessionIds.add(sessionId);
          }
        } else {
          slot.inFlight.recencyAllDirty = true;
        }
      }
      this.invalidateSlot(key, slot, slot.watcher !== undefined);
      return;
    }
    abortUnwatchedHotProbe(slot);
    slot.sidecarVersion = this.nextVersion();
    if (isWatchedIncremental) {
      value.lightweightDirStat!.pendingDirReconcile = true;
      value.lightweightDirStat!.reconcileEpoch += 1;
    } else {
      value.unwatchedState!.pendingDirReconcile = true;
      value.unwatchedState!.reconcileEpoch += 1;
    }
    const sessionIds = options?.sessionIds;
    if (sessionIds !== undefined && sessionIds.length > 0) {
      slot.dirtyFiles ??= new Set<string>();
      const addDirty = (fileName: string): void => {
        slot.dirtyFiles!.add(fileName);
        if (isUnwatchedIncremental) {
          recordPinnedHotFile(value.unwatchedState!, fileName);
        }
      };
      for (const sessionId of sessionIds) {
        if (
          !sessionId ||
          sessionId.includes('/') ||
          sessionId.includes('\\') ||
          sessionId.includes('..') ||
          sessionId.includes('\0')
        ) {
          continue;
        }
        const storageMetaById = value.snapshot.storageMetaById;
        const existingMeta = storageMetaById?.get(sessionId);
        if (existingMeta !== undefined) {
          addDirty(existingMeta.fileName);
        } else if (storageMetaById !== undefined) {
          const lower = sessionId.toLowerCase();
          let matched = false;
          for (const [metaId, meta] of storageMetaById) {
            if (metaId.toLowerCase() === lower) {
              addDirty(meta.fileName);
              matched = true;
            }
          }
          if (!matched) {
            addDirty(`${sessionId}.jsonl`);
          }
        } else {
          addDirty(`${sessionId}.jsonl`);
        }
        this.onSidecarDirty?.(value.snapshot, sessionId);
        this.onSidecarMaskDirty?.(value.snapshot, sessionId);
        const foundPromptTime = findPromptTimeEntryCaseInsensitive(
          value.snapshot.promptTimesBySessionId,
          sessionId,
        );
        if (foundPromptTime !== undefined) {
          value.snapshot.promptTimesBySessionId?.delete(foundPromptTime.key);
        }
        deleteRecencyEntry(value.snapshot, sessionId);
      }
      if (slot.dirtyFiles.size > MAX_INCREMENTAL_DIRTY_FILES) {
        this.invalidateSlot(key, slot, slot.watcher !== undefined);
      }
    } else {
      this.onSidecarMaskDirty?.(value.snapshot, null);
    }
  }

  clear(): void {
    const clearError = new DOMException(
      'Session list cache cleared',
      'AbortError',
    );
    for (const slot of this.slots.values()) {
      this.abortRevalidationAsInvalidated(slot);
      if (slot.inFlightRefresh) {
        slot.inFlightRefresh.invalidated = true;
        slot.inFlightRefresh.controller.abort(clearError);
        slot.inFlightRefresh = undefined;
      }
      if (slot.value) clearTimeout(slot.value.expiryTimer);
      slot.queuedFollowUp?.cancel(clearError);
      this.closeWatcher(slot);
    }
    this.slots.clear();
    this.retainedSummaries = 0;
  }

  private revalidateCachedDirectory(
    key: string,
    slot: CacheSlot,
    value: CachedSnapshot,
    now: number,
    forceFullStat: boolean,
    signal?: AbortSignal,
  ): Promise<RevalidationOutcome> {
    const generation = slot.generation;
    let revalidation = slot.revalidation;
    if (
      !revalidation ||
      revalidation.generation !== generation ||
      revalidation.value !== value ||
      revalidation.controller.signal.aborted ||
      (forceFullStat && !revalidation.forceFullStat)
    ) {
      if (
        revalidation &&
        !revalidation.settled &&
        !revalidation.controller.signal.aborted &&
        revalidation.generation === generation &&
        revalidation.value === value
      ) {
        const existing = revalidation;
        return waitForSessionListLoad(existing, signal, () => {
          if (slot.revalidation === existing) {
            slot.revalidation = undefined;
          }
        });
      }
      const controller = new AbortController();
      const started: InFlightRevalidation = {
        generation,
        value,
        forceFullStat,
        invalidated: false,
        controller,
        waiterCount: 0,
        settled: false,
        promise: undefined as unknown as Promise<RevalidationOutcome>,
      };
      started.promise = Promise.resolve()
        .then(async (): Promise<RevalidationOutcome> => {
          controller.signal.throwIfAborted();
          const prevDirMtimeMs = value.dirFingerprint?.dirMtimeMs;
          const prevDirCtimeMs = value.dirFingerprint?.dirCtimeMs;
          const isCurrent = () =>
            !started.invalidated &&
            this.slots.get(key) === slot &&
            slot.value === value &&
            slot.generation === generation;
          const freshness = await this.checkTrackedDirectoryFreshnessAsync(
            value,
            now,
            forceFullStat,
            controller.signal,
            isCurrent,
          );
          const dirClockChanged =
            value.dirFingerprint !== undefined &&
            (value.dirFingerprint.dirMtimeMs !== prevDirMtimeMs ||
              value.dirFingerprint.dirCtimeMs !== prevDirCtimeMs);
          if (freshness === 'fresh' && isCurrent()) {
            if (dirClockChanged) {
              slot.sidecarVersion = this.nextVersion();
              if (slot.scope) {
                this.onPromptTimeDirty?.(slot.scope, null, 'sidecar');
              }
            }
            if (forceFullStat && value.unwatchedState !== undefined) {
              renewUnwatchedValueInPlace(value, now);
            }
          }
          return { freshness, fullVerified: forceFullStat, dirClockChanged };
        })
        .catch((error: unknown): RevalidationOutcome => {
          if (started.invalidated) {
            return { freshness: 'content_changed', fullVerified: false };
          }
          throw error;
        })
        .finally(() => {
          started.settled = true;
          if (slot.revalidation === started) {
            slot.revalidation = undefined;
          }
        });
      slot.revalidation = started;
      revalidation = started;
    }
    const active = revalidation;
    return waitForSessionListLoad(active, signal, () => {
      if (slot.revalidation === active) {
        slot.revalidation = undefined;
      }
    });
  }

  private markUnwatchedDirtyFiles(
    key: string,
    slot: CacheSlot,
    value: CachedSnapshot,
    generation: number,
    names: readonly string[],
  ): void {
    if (
      this.slots.get(key) !== slot ||
      slot.value !== value ||
      slot.generation !== generation
    ) {
      return;
    }
    slot.dirtyFiles ??= new Set<string>();
    for (const name of names) {
      slot.dirtyFiles.add(name);
      if (slot.scope && isCatalogTranscriptFilename(name)) {
        const changedId = extractCatalogFilenameSessionId(name);
        if (changedId) {
          this.onPromptTimeDirty?.(slot.scope, changedId, 'transcript');
        }
      }
    }
    if (slot.dirtyFiles.size > MAX_INCREMENTAL_DIRTY_FILES) {
      this.removeValue(slot);
    }
  }

  private runUnwatchedBaselineHotProbe(
    key: string,
    slot: CacheSlot,
    value: CachedSnapshot,
    signal?: AbortSignal,
  ) {
    const generation = slot.generation;
    return runUnwatchedHotProbeSingleFlight({
      holder: slot,
      generation,
      value,
      signal,
      isStillCurrent: () =>
        this.slots.get(key) === slot &&
        slot.value === value &&
        slot.generation === generation,
      onChanged: (names) =>
        this.markUnwatchedDirtyFiles(key, slot, value, generation, names),
      waitForLoad: waitForSessionListLoad,
    });
  }

  private abortRevalidationAsInvalidated(slot: CacheSlot): void {
    abortUnwatchedHotProbe(slot);
    const revalidation = slot.revalidation;
    if (revalidation) {
      revalidation.invalidated = true;
      slot.revalidation = undefined;
      if (!revalidation.settled && !revalidation.controller.signal.aborted) {
        revalidation.controller.abort(
          new DOMException('Catalog cache invalidated', 'AbortError'),
        );
      }
    }
    const soft = slot.softRevalidation;
    if (soft) {
      soft.invalidated = true;
      slot.softRevalidation = undefined;
      if (!soft.settled && !soft.controller.signal.aborted) {
        soft.controller.abort(
          new DOMException('Catalog cache invalidated', 'AbortError'),
        );
      }
    }
  }

  private async isSlotWatcherSameDirAsync(
    watcher: SlotWatcher,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.enableDirectoryFingerprint) return true;
    return (
      watcher.dirDev !== undefined &&
      watcher.dirIno !== undefined &&
      isDirectorySameInodeAsync(
        watcher.dir,
        watcher.dirDev,
        watcher.dirIno,
        signal,
      )
    );
  }

  private canKeepWatcherForDir(
    slot: CacheSlot,
    watchDir: string | undefined,
  ): boolean {
    return (
      watchDir !== undefined &&
      slot.watcher?.dir === watchDir &&
      this.watchedTtlMs > this.ttlMs
    );
  }

  private async canReuseSlotWatcherAsync(
    slot: CacheSlot,
    watchDir: string | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const watcher = slot.watcher;
    if (!watcher || !this.canKeepWatcherForDir(slot, watchDir)) {
      return false;
    }
    return this.isSlotWatcherSameDirAsync(watcher, signal);
  }

  private clearWatcherIdleTimer(watcher: SlotWatcher | undefined): void {
    if (!watcher?.idleTimer) return;
    clearTimeout(watcher.idleTimer);
    watcher.idleTimer = undefined;
  }

  private armWatcherIdleTimer(key: string, slot: CacheSlot): void {
    const watcher = slot.watcher;
    if (
      !watcher ||
      watcher.idleTimer !== undefined ||
      slot.value !== undefined ||
      slot.inFlight !== undefined ||
      slot.queuedFollowUp !== undefined
    ) {
      return;
    }
    const idleTimer = setTimeout(() => {
      const current = this.slots.get(key);
      if (
        current !== slot ||
        current.watcher !== watcher ||
        current.value !== undefined ||
        current.inFlight !== undefined ||
        current.queuedFollowUp !== undefined
      ) {
        return;
      }
      this.closeWatcher(current);
      this.slots.delete(key);
    }, this.watchedTtlMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
    watcher.idleTimer = idleTimer;
  }

  private async parkOrCloseWatcherAfterInodeCheckAsync(
    key: string,
    slot: CacheSlot,
    canKeep: boolean,
  ): Promise<void> {
    if (
      slot.value !== undefined ||
      slot.inFlight !== undefined ||
      slot.queuedFollowUp !== undefined
    ) {
      return;
    }
    const watcher = slot.watcher;
    if (!canKeep || watcher === undefined) {
      this.parkOrCloseWatcher(key, slot, false);
      return;
    }
    const sameDir = await this.isSlotWatcherSameDirAsync(watcher);
    const current = this.slots.get(key);
    if (
      current !== slot ||
      current.watcher !== watcher ||
      current.value !== undefined ||
      current.inFlight !== undefined ||
      current.queuedFollowUp !== undefined
    ) {
      return;
    }
    this.parkOrCloseWatcher(key, current, sameDir);
  }

  private parkOrCloseWatcher(
    key: string,
    slot: CacheSlot,
    keepWatcher: boolean,
  ): void {
    if (
      slot.value !== undefined ||
      slot.inFlight !== undefined ||
      slot.queuedFollowUp !== undefined
    ) {
      return;
    }
    if (keepWatcher && slot.watcher !== undefined) {
      this.armWatcherIdleTimer(key, slot);
      return;
    }
    this.closeWatcher(slot);
    this.slots.delete(key);
  }

  private recheckWatcherInodeAsync(
    key: string,
    slot: CacheSlot,
    watcher: SlotWatcher,
  ): void {
    void this.isSlotWatcherSameDirAsync(watcher).then((same) => {
      if (same) return;
      const current = this.slots.get(key);
      if (current !== slot || current.watcher !== watcher) return;
      this.closeWatcher(current);
      if (
        current.value === undefined &&
        current.inFlight === undefined &&
        current.queuedFollowUp === undefined
      ) {
        this.slots.delete(key);
      }
    });
  }

  private invalidateSlot(
    key: string,
    slot: CacheSlot,
    keepWatcher: boolean,
  ): void {
    if (slot.scope) {
      this.onPromptTimeDirty?.(slot.scope, null, 'all');
    }
    slot.generation += 1;
    slot.contentVersion = this.nextVersion();
    slot.sidecarVersion = this.nextVersion();
    slot.dirtyFiles?.clear();
    this.removeValue(slot);
    if (!keepWatcher) {
      this.closeWatcher(slot);
    }
    if (slot.inFlight === undefined) {
      this.parkOrCloseWatcher(key, slot, keepWatcher);
    }
  }

  private async revalidateLightweightCachedValue(
    key: string,
    slot: CacheSlot,
    value: CachedSnapshot,
    generation: number,
    options: PersistedSessionListLookupOptions,
  ): Promise<PersistedSessionListLookup | undefined> {
    const watchDir = value.watchDir!;
    const tracked = value.lightweightDirStat!;
    if (
      slot.watcher === undefined ||
      slot.watcher.dir !== watchDir ||
      (options.watchDir !== undefined && options.watchDir !== watchDir)
    ) {
      return undefined;
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reconcileEpochBefore = tracked.reconcileEpoch;
      let dirStat: fs.Stats;
      try {
        dirStat = await fsPromises.stat(watchDir);
      } catch {
        options.signal?.throwIfAborted();
        this.closeWatcher(slot);
        return undefined;
      }
      options.signal?.throwIfAborted();
      if (
        this.slots.get(key) !== slot ||
        slot.value !== value ||
        slot.generation !== generation
      ) {
        return undefined;
      }
      if (
        !dirStat.isDirectory() ||
        dirStat.dev !== tracked.dirDev ||
        dirStat.ino !== tracked.dirIno
      ) {
        this.closeWatcher(slot);
        return undefined;
      }

      const now = Date.now();
      const dirClockChanged =
        dirStat.mtimeMs !== tracked.dirMtimeMs ||
        dirStat.ctimeMs !== tracked.dirCtimeMs;
      const withinCoarseWindow =
        now - tracked.lastDirMutationAt < COARSE_FS_CLOCK_TICK_MS;
      if (
        dirClockChanged ||
        tracked.pendingDirReconcile ||
        withinCoarseWindow
      ) {
        let names: string[];
        try {
          names = await fsPromises.readdir(watchDir);
        } catch {
          options.signal?.throwIfAborted();
          return undefined;
        }
        options.signal?.throwIfAborted();
        if (
          this.slots.get(key) !== slot ||
          slot.value !== value ||
          slot.generation !== generation
        ) {
          return undefined;
        }
        const currentRelevant = new Set<string>();
        for (const name of names) {
          if (this.shouldInvalidateFilename(name)) {
            currentRelevant.add(name);
            if (!tracked.knownRelevantNames.has(name)) {
              slot.dirtyFiles ??= new Set<string>();
              slot.dirtyFiles.add(name);
            }
          }
        }
        for (const prev of tracked.knownRelevantNames) {
          if (!currentRelevant.has(prev)) {
            slot.dirtyFiles ??= new Set<string>();
            slot.dirtyFiles.add(prev);
          }
        }
        if (tracked.reconcileEpoch !== reconcileEpochBefore) {
          // A concurrent reconcile() landed while stat/readdir was in flight;
          // preserve pendingDirReconcile and retry once on the newer state.
          continue;
        }
        tracked.dirMtimeMs = dirStat.mtimeMs;
        tracked.dirCtimeMs = dirStat.ctimeMs;
        tracked.pendingDirReconcile = false;
        if (dirClockChanged) {
          tracked.lastDirMutationAt = now;
        }
      } else if (tracked.reconcileEpoch !== reconcileEpochBefore) {
        continue;
      }
      break;
    }
    if (tracked.pendingDirReconcile) {
      return undefined;
    }

    if (
      slot.dirtyFiles !== undefined &&
      slot.dirtyFiles.size > MAX_INCREMENTAL_DIRTY_FILES
    ) {
      return undefined;
    }
    if (
      this.hasActiveIncrementalRefresh(slot, value, generation) ||
      (slot.dirtyFiles !== undefined && slot.dirtyFiles.size > 0)
    ) {
      if (!options.refreshFiles) {
        return undefined;
      }
      const refreshed = await this.runIncrementalRefresh(
        key,
        slot,
        value,
        generation,
        options.refreshFiles,
        options.signal,
      );
      options.signal?.throwIfAborted();
      if (refreshed === undefined) {
        return undefined;
      }
      return {
        status: 'cache_hit',
        promise: Promise.resolve().then(() => {
          options.signal?.throwIfAborted();
          return refreshed;
        }),
        cacheAgeMs: Math.max(0, Date.now() - value.lastRevalidatedAt),
      };
    }

    const postNow = Date.now();
    if (
      this.isValueHardExpired(slot, value, postNow) ||
      this.isSoftRevalidationDue(slot, value, postNow)
    ) {
      return undefined;
    }
    const snapshot = value.snapshot;
    return {
      status: 'cache_hit',
      promise: Promise.resolve().then(() => {
        options.signal?.throwIfAborted();
        return snapshot;
      }),
      cacheAgeMs: Math.max(0, postNow - value.lastRevalidatedAt),
    };
  }

  private startSoftRevalidationProbe(
    slot: CacheSlot,
    value: CachedSnapshot,
    generation: number,
  ): InFlightSoftRevalidation {
    const tracked = value.lightweightDirStat!;
    const watchDir = value.watchDir!;
    const existing = slot.softRevalidation;
    if (
      existing &&
      !existing.settled &&
      !existing.controller.signal.aborted &&
      existing.generation === generation &&
      existing.value === value
    ) {
      return existing;
    }
    const controller = new AbortController();
    const started: InFlightSoftRevalidation = {
      generation,
      value,
      invalidated: false,
      applied: false,
      controller,
      waiterCount: 0,
      settled: false,
      promise: undefined as unknown as Promise<SoftRevalidationProbeResult>,
    };
    started.promise = Promise.resolve()
      .then(async (): Promise<SoftRevalidationProbeResult> => {
        controller.signal.throwIfAborted();
        return probeSoftRevalidationDrift({
          watchDir,
          tracked,
          shouldInvalidateFilename: this.shouldInvalidateFilename,
          coarseClockTickMs: COARSE_FS_CLOCK_TICK_MS,
          maxIncrementalDirtyFiles: MAX_INCREMENTAL_DIRTY_FILES,
          snapshotCompletedAt: value.completedAt,
          storageMetaById: value.snapshot.storageMetaById,
          prevSoftStamps: value.softRevalidateStamps,
          signal: controller.signal,
        });
      })
      .catch((error: unknown): SoftRevalidationProbeResult => {
        if (started.invalidated) {
          return { kind: 'full_rescan' };
        }
        throw error;
      })
      .finally(() => {
        started.settled = true;
        if (slot.softRevalidation === started) {
          slot.softRevalidation = undefined;
        }
      });
    slot.softRevalidation = started;
    return started;
  }

  private applySoftRevalidationProbe(
    key: string,
    slot: CacheSlot,
    value: CachedSnapshot,
    generation: number,
    active: InFlightSoftRevalidation,
    probe: Exclude<
      SoftRevalidationProbeResult,
      { kind: 'dir_replaced' } | { kind: 'full_rescan' }
    >,
  ): 'clean' | 'dirty' | 'gone' {
    if (
      this.slots.get(key) !== slot ||
      slot.value !== value ||
      slot.generation !== generation ||
      !this.isSoftWatched(slot, value)
    ) {
      return 'gone';
    }
    if (!active.applied) {
      if (probe.kind === 'incremental') {
        const existingDirty = slot.dirtyFiles;
        let combinedSize = existingDirty?.size ?? 0;
        for (const dirtyName of probe.dirtyFiles) {
          if (!existingDirty?.has(dirtyName)) {
            combinedSize += 1;
            if (combinedSize > MAX_INCREMENTAL_DIRTY_FILES) {
              return 'gone';
            }
          }
        }
        slot.dirtyFiles ??= new Set<string>();
        for (const dirtyName of probe.dirtyFiles) {
          slot.dirtyFiles.add(dirtyName);
        }
      }
      active.applied = true;
      const tracked = value.lightweightDirStat!;
      tracked.dirMtimeMs = probe.dirMtimeMs;
      tracked.dirCtimeMs = probe.dirCtimeMs;
      tracked.knownRelevantNames = probe.knownRelevantNames;
      tracked.pendingDirReconcile = false;
      value.softRevalidateStamps = probe.stamps;
      value.lastRevalidatedAt = Date.now();
    }
    return slot.dirtyFiles !== undefined && slot.dirtyFiles.size > 0
      ? 'dirty'
      : 'clean';
  }

  private triggerBackgroundSoftRevalidation(
    key: string,
    slot: CacheSlot,
    value: CachedSnapshot,
    generation: number,
  ): void {
    if (
      !value.lightweightWatcherMode ||
      value.lightweightDirStat === undefined ||
      value.watchDir === undefined ||
      !this.isSoftWatched(slot, value)
    ) {
      return;
    }
    const existing = slot.softRevalidation;
    if (
      existing &&
      !existing.settled &&
      !existing.controller.signal.aborted &&
      existing.generation === generation &&
      existing.value === value
    ) {
      return;
    }
    const active = this.startSoftRevalidationProbe(slot, value, generation);
    // Pin a background waiter so an aborting foreground caller that joins this
    // in-flight probe cannot cancel it and evict a healthy cache slot.
    active.waiterCount += 1;
    void active.promise
      .then(
        (probe) => {
          if (
            this.slots.get(key) !== slot ||
            slot.value !== value ||
            slot.generation !== generation
          ) {
            return;
          }
          if (probe.kind === 'dir_replaced') {
            this.closeWatcher(slot);
            this.removeValue(slot);
            return;
          }
          if (probe.kind === 'full_rescan') {
            this.removeValue(slot);
            return;
          }
          if (
            this.applySoftRevalidationProbe(
              key,
              slot,
              value,
              generation,
              active,
              probe,
            ) === 'gone'
          ) {
            this.removeValue(slot);
          }
        },
        () => {
          if (
            this.slots.get(key) === slot &&
            slot.value === value &&
            slot.generation === generation
          ) {
            this.removeValue(slot);
          }
        },
      )
      .finally(() => {
        active.waiterCount = Math.max(0, active.waiterCount - 1);
      });
  }

  private async revalidateSoftWatchedLightweightValue(
    key: string,
    slot: CacheSlot,
    value: CachedSnapshot,
    generation: number,
    options: PersistedSessionListLookupOptions,
  ): Promise<PersistedSessionListLookup | undefined> {
    const tracked = value.lightweightDirStat;
    const watchDir = value.watchDir;
    if (
      !tracked ||
      !watchDir ||
      !this.isSoftWatched(slot, value) ||
      options.watchDir !== watchDir
    ) {
      return undefined;
    }
    const active = this.startSoftRevalidationProbe(slot, value, generation);
    const probe = await waitForSessionListLoad(active, options.signal, () => {
      if (slot.softRevalidation === active) {
        slot.softRevalidation = undefined;
      }
    });
    options.signal?.throwIfAborted();
    if (
      this.slots.get(key) !== slot ||
      slot.value !== value ||
      slot.generation !== generation ||
      !this.isSoftWatched(slot, value)
    ) {
      return undefined;
    }
    if (probe.kind === 'dir_replaced') {
      this.closeWatcher(slot);
      return undefined;
    }
    if (probe.kind === 'full_rescan') {
      return undefined;
    }
    if (
      !active.applied &&
      probe.kind === 'incremental' &&
      options.refreshFiles === undefined
    ) {
      return undefined;
    }
    const outcome = this.applySoftRevalidationProbe(
      key,
      slot,
      value,
      generation,
      active,
      probe,
    );
    if (outcome === 'gone') {
      return undefined;
    }
    if (
      outcome === 'dirty' ||
      this.hasActiveIncrementalRefresh(slot, value, generation)
    ) {
      if (options.refreshFiles === undefined) {
        return undefined;
      }
      const refreshed = await this.runIncrementalRefresh(
        key,
        slot,
        value,
        generation,
        options.refreshFiles,
        options.signal,
      );
      options.signal?.throwIfAborted();
      if (refreshed === undefined) {
        return undefined;
      }
      return {
        status: 'cache_hit',
        promise: Promise.resolve().then(() => {
          options.signal?.throwIfAborted();
          return refreshed;
        }),
        cacheAgeMs: Math.max(0, Date.now() - value.lastRevalidatedAt),
      };
    }
    const snapshot = value.snapshot;
    return {
      status: 'cache_hit',
      promise: Promise.resolve().then(() => {
        options.signal?.throwIfAborted();
        return snapshot;
      }),
      cacheAgeMs: Math.max(0, Date.now() - value.lastRevalidatedAt),
    };
  }

  private hasActiveIncrementalRefresh(
    slot: CacheSlot,
    value: CachedSnapshot,
    generation: number,
  ): boolean {
    const existing = slot.inFlightRefresh;
    return (
      existing !== undefined &&
      !existing.settled &&
      !existing.controller.signal.aborted &&
      existing.generation === generation &&
      existing.value === value
    );
  }

  private async runIncrementalRefresh(
    key: string,
    slot: CacheSlot,
    value: CachedSnapshot,
    generation: number,
    refreshFiles: PersistedSessionListRefreshFiles,
    signal?: AbortSignal,
    syncUnwatchedStamps = false,
  ): Promise<PersistedSessionListSnapshot | undefined> {
    let existing = slot.inFlightRefresh;
    if (
      existing &&
      !existing.settled &&
      !existing.controller.signal.aborted &&
      existing.generation === generation &&
      existing.value === value
    ) {
      const joined = await waitForSessionListLoad(existing, signal, () => {
        if (slot.inFlightRefresh === existing) {
          slot.inFlightRefresh = undefined;
        }
      });
      return joined;
    }

    const batch = new Set<string>(slot.dirtyFiles);
    slot.dirtyFiles?.clear();
    if (batch.size === 0) {
      return value.snapshot;
    }
    if (batch.size > MAX_INCREMENTAL_DIRTY_FILES) {
      return undefined;
    }

    let committed = false;
    const controller = new AbortController();
    const started: InFlightIncrementalRefresh = {
      generation,
      value,
      controller,
      waiterCount: 0,
      settled: false,
      invalidated: false,
      promise: undefined as unknown as Promise<
        PersistedSessionListSnapshot | undefined
      >,
    };
    started.promise = Promise.resolve()
      .then(async (): Promise<PersistedSessionListSnapshot | undefined> => {
        controller.signal.throwIfAborted();
        const shouldSyncStamps =
          syncUnwatchedStamps &&
          value.unwatchedState !== undefined &&
          value.dirFingerprint !== undefined &&
          value.watchDir !== undefined;
        const preStamps = shouldSyncStamps
          ? await capturePreRefreshFileStamps(
              value.watchDir!,
              batch,
              controller.signal,
            )
          : undefined;
        controller.signal.throwIfAborted();
        const rawResult = await refreshFiles(
          batch,
          value.snapshot,
          controller.signal,
        );
        controller.signal.throwIfAborted();
        const updated =
          rawResult === undefined
            ? undefined
            : 'snapshot' in rawResult
              ? rawResult.snapshot
              : rawResult;
        const retryFilenames =
          rawResult !== undefined && 'snapshot' in rawResult
            ? rawResult.retryFilenames
            : undefined;
        if (
          updated !== undefined &&
          started.dirtyRecencySessionIds !== undefined
        ) {
          for (const dirtyId of started.dirtyRecencySessionIds) {
            deleteRecencyEntry(updated, dirtyId);
          }
        }
        if (
          updated === undefined ||
          this.slots.get(key) !== slot ||
          slot.value !== value ||
          slot.generation !== generation
        ) {
          return undefined;
        }
        if (updated !== value.snapshot) {
          if (updated.sessions.length > this.maxRetainedSummaries) {
            return undefined;
          }
          const delta =
            updated.sessions.length - value.snapshot.sessions.length;
          if (delta > 0) {
            this.evictFor(delta);
            if (
              this.slots.get(key) !== slot ||
              slot.value !== value ||
              slot.generation !== generation
            ) {
              return undefined;
            }
          }
          value.snapshot = updated;
          this.retainedSummaries += delta;
          const nextVer = this.nextVersion();
          slot.contentVersion = nextVer;
          slot.sidecarVersion = nextVer;
          this.snapshotVersions.set(updated, nextVer);
        }
        committed = true;
        if (value.softRevalidateStamps !== undefined) {
          for (const name of batch) {
            value.softRevalidateStamps.delete(name);
          }
        }
        if (retryFilenames !== undefined && retryFilenames.size > 0) {
          slot.dirtyFiles ??= new Set<string>();
          for (const retryName of retryFilenames) {
            slot.dirtyFiles.add(retryName);
          }
        }
        const tracked = value.lightweightDirStat;
        if (tracked && value.watchDir) {
          for (const name of batch) {
            if (retryFilenames?.has(name)) continue;
            if (!this.shouldInvalidateFilename(name)) continue;
            const id = extractCatalogFilenameSessionId(name);
            if (
              isCatalogTranscriptFilename(name) &&
              id &&
              updated.storageMetaById?.has(id)
            ) {
              tracked.knownRelevantNames.add(name);
            } else {
              try {
                await fsPromises.lstat(path.join(value.watchDir, name));
                tracked.knownRelevantNames.add(name);
              } catch {
                tracked.knownRelevantNames.delete(name);
              }
            }
          }
        }
        if (shouldSyncStamps) {
          await syncUnwatchedIncrementalStamps({
            watchDir: value.watchDir!,
            fp: value.dirFingerprint!,
            state: value.unwatchedState!,
            preStamps,
            coarseClockTickMs: COARSE_FS_CLOCK_TICK_MS,
            retryFilenames,
            signal: controller.signal,
            isStillCurrent: () =>
              this.slots.get(key) === slot &&
              slot.value === value &&
              slot.generation === generation,
            requeueDirty: (names) => {
              slot.dirtyFiles ??= new Set<string>();
              for (const name of names) slot.dirtyFiles.add(name);
            },
          });
        }
        return updated;
      })
      .catch((error: unknown) => {
        // Internal cache invalidation/eviction/clear must fall back to a fresh
        // scan (undefined) rather than rejecting healthy callers with 500.
        if (started.invalidated) {
          return undefined;
        }
        throw error;
      })
      .finally(() => {
        started.settled = true;
        if (slot.inFlightRefresh === started) {
          slot.inFlightRefresh = undefined;
        }
        if (
          !committed &&
          this.slots.get(key) === slot &&
          slot.value === value &&
          slot.generation === generation
        ) {
          slot.dirtyFiles ??= new Set<string>();
          for (const name of batch) {
            slot.dirtyFiles.add(name);
          }
        }
      });
    slot.inFlightRefresh = started;
    existing = started;
    return waitForSessionListLoad(existing, signal, () => {
      if (slot.inFlightRefresh === existing) {
        slot.inFlightRefresh = undefined;
      }
    });
  }

  private async tryFingerprintIncrementalRefresh(
    key: string,
    slot: CacheSlot,
    value: CachedSnapshot,
    generation: number,
    refreshFiles: PersistedSessionListRefreshFiles,
    signal?: AbortSignal,
  ): Promise<PersistedSessionListSnapshot | undefined> {
    const watchDir = value.watchDir;
    if (!watchDir || !value.dirFingerprint) return undefined;
    if (this.hasActiveIncrementalRefresh(slot, value, generation)) {
      const prior = await this.runIncrementalRefresh(
        key,
        slot,
        value,
        generation,
        refreshFiles,
        signal,
      );
      signal?.throwIfAborted();
      if (
        prior === undefined ||
        this.slots.get(key) !== slot ||
        slot.value !== value ||
        slot.generation !== generation ||
        !value.dirFingerprint
      ) {
        return undefined;
      }
    }
    const prevFp = value.dirFingerprint;
    const reconcileEpochBefore = value.unwatchedState?.reconcileEpoch;
    const prevSnapshot = value.snapshot;
    const captureStartedAt = Date.now();
    const nextState = await captureCatalogDirStateAsync(
      watchDir,
      this.shouldInvalidateFilename,
      COARSE_FS_CLOCK_TICK_MS,
      signal,
    );
    signal?.throwIfAborted();
    if (
      nextState.kind !== 'fingerprinted' ||
      this.slots.get(key) !== slot ||
      slot.value !== value ||
      slot.generation !== generation
    ) {
      return undefined;
    }
    const diffs = diffCatalogFingerprints(
      prevFp,
      nextState.fingerprint,
      MAX_INCREMENTAL_DIRTY_FILES,
    );
    if (!diffs) return undefined;
    slot.dirtyFiles ??= new Set<string>();
    for (const name of diffs) {
      slot.dirtyFiles.add(name);
      if (slot.scope && isCatalogTranscriptFilename(name)) {
        const changedId = extractCatalogFilenameSessionId(name);
        if (changedId) {
          this.onPromptTimeDirty?.(slot.scope, changedId, 'transcript');
        }
      }
    }
    if (slot.dirtyFiles.size > MAX_INCREMENTAL_DIRTY_FILES) {
      return undefined;
    }
    const refreshed =
      slot.dirtyFiles.size > 0
        ? await this.runIncrementalRefresh(
            key,
            slot,
            value,
            generation,
            refreshFiles,
            signal,
          )
        : value.snapshot;
    if (
      refreshed !== undefined &&
      this.slots.get(key) === slot &&
      slot.value === value &&
      slot.generation === generation
    ) {
      const dirClockChanged =
        prevFp.dirMtimeMs !== nextState.fingerprint.dirMtimeMs ||
        prevFp.dirCtimeMs !== nextState.fingerprint.dirCtimeMs;
      value.dirFingerprint = nextState.fingerprint;
      value.lastVerifiedAt = captureStartedAt;
      if (dirClockChanged) {
        if (refreshed === prevSnapshot) {
          slot.sidecarVersion = this.nextVersion();
        }
        if (slot.scope) {
          this.onPromptTimeDirty?.(slot.scope, null, 'sidecar');
        }
      }
      if (value.unwatchedState !== undefined) {
        renewUnwatchedValueInPlace(value, captureStartedAt);
        if (value.unwatchedState.reconcileEpoch === reconcileEpochBefore) {
          value.unwatchedState.pendingDirReconcile = false;
        }
      }
    }
    return refreshed;
  }

  private async ensureWatcherAsync(
    key: string,
    slot: CacheSlot,
    dir: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<void> {
    const watchDirectory = this.watchDirectory;
    if (!watchDirectory) return;
    if (await this.canReuseSlotWatcherAsync(slot, dir, signal)) {
      signal.throwIfAborted();
      if (this.slots.get(key) === slot && slot.generation === generation) {
        this.clearWatcherIdleTimer(slot.watcher);
      }
      return;
    }
    signal.throwIfAborted();
    if (this.slots.get(key) !== slot || slot.generation !== generation) return;
    this.closeWatcher(slot);
    let dirDev: number | undefined;
    let dirIno: number | undefined;
    if (this.enableDirectoryFingerprint) {
      try {
        const st = await fsPromises.stat(dir);
        signal.throwIfAborted();
        if (!st.isDirectory()) return;
        dirDev = st.dev;
        dirIno = st.ino;
      } catch {
        signal.throwIfAborted();
        return;
      }
      if (this.slots.get(key) !== slot || slot.generation !== generation) {
        return;
      }
    }
    const dirBasename = path.basename(dir);
    let watcherEntry: SlotWatcher | undefined;
    let revokedBeforeAttach = false;
    try {
      const handle = watchDirectory(
        dir,
        (filename) => {
          const sidecar = classifyCatalogSidecarFilename(filename);
          if (sidecar !== undefined) {
            if (
              watcherEntry !== undefined &&
              this.slots.get(key) === slot &&
              slot.watcher === watcherEntry
            ) {
              if (sidecar.kind === 'prompt_time') {
                const found = findPromptTimeEntryCaseInsensitive(
                  slot.value?.snapshot.promptTimesBySessionId,
                  sidecar.sessionId,
                );
                const isSelfWriteEcho =
                  found?.entry.ignoreSidecarEchoUntil !== undefined &&
                  Date.now() < found.entry.ignoreSidecarEchoUntil;
                if (!isSelfWriteEcho) {
                  slot.sidecarVersion = this.nextVersion();
                  if (slot.scope) {
                    this.onPromptTimeDirty?.(
                      slot.scope,
                      sidecar.sessionId,
                      'sidecar',
                    );
                  }
                  if (found) {
                    slot.value?.snapshot.promptTimesBySessionId?.delete(
                      found.key,
                    );
                  }
                }
              } else if (sidecar.kind === 'recency') {
                // Safe to skip bumping sidecarVersion on self-echo: the window
                // arms when fallback initialization returns a readable sidecar
                // — this daemon's own write, or a concurrently-created external
                // value that already equals the cached value. Swallowing that
                // echo is harmless; a second distinct write inside the window
                // follows the prompt-time precedent (bounded by TTL/next event).
                const found = findRecencyEntryCaseInsensitive(
                  slot.value?.snapshot.recencyBySessionId,
                  sidecar.sessionId,
                );
                const isSelfWriteEcho =
                  found?.entry.ignoreSidecarEchoUntil !== undefined &&
                  Date.now() < found.entry.ignoreSidecarEchoUntil;
                if (!isSelfWriteEcho) {
                  slot.sidecarVersion = this.nextVersion();
                  if (slot.value) {
                    deleteRecencyEntry(slot.value.snapshot, sidecar.sessionId);
                  }
                  if (slot.inFlight !== undefined) {
                    slot.inFlight.dirtyRecencySessionIds ??= new Set<string>();
                    slot.inFlight.dirtyRecencySessionIds.add(sidecar.sessionId);
                  }
                  if (slot.inFlightRefresh !== undefined) {
                    slot.inFlightRefresh.dirtyRecencySessionIds ??=
                      new Set<string>();
                    slot.inFlightRefresh.dirtyRecencySessionIds.add(
                      sidecar.sessionId,
                    );
                  }
                }
              } else {
                slot.sidecarVersion = this.nextVersion();
                if (slot.value) {
                  // Keep the previous projection for torn worktree revalidation.
                  if (sidecar.kind !== 'worktree_sidecar') {
                    this.onSidecarDirty?.(
                      slot.value.snapshot,
                      sidecar.sessionId,
                    );
                  }
                  for (const id of sidecar.maskSessionIds ?? [
                    sidecar.sessionId,
                  ]) {
                    this.onSidecarMaskDirty?.(slot.value.snapshot, id);
                  }
                }
                if (slot.inFlight) {
                  for (const id of sidecar.maskSessionIds ?? [
                    sidecar.sessionId,
                  ]) {
                    this.recordInFlightDirtySidecar(slot.inFlight, id);
                  }
                }
              }
            }
            return;
          }
          if (
            filename !== dirBasename &&
            !this.shouldInvalidateFilename(filename)
          ) {
            return;
          }
          if (watcherEntry === undefined) {
            revokedBeforeAttach = true;
            this.invalidateSlot(key, slot, false);
            return;
          }
          if (this.slots.get(key) !== slot || slot.watcher !== watcherEntry) {
            return;
          }
          const mayBeDirEvent =
            filename === null || filename === '' || filename === dirBasename;
          if (!mayBeDirEvent && filename !== null) {
            const changedId = extractCatalogFilenameSessionId(filename);
            if (changedId) {
              if (slot.scope && isCatalogTranscriptFilename(filename)) {
                this.onPromptTimeDirty?.(slot.scope, changedId, 'transcript');
              }
              if (slot.value) {
                const found = findPromptTimeEntryCaseInsensitive(
                  slot.value.snapshot.promptTimesBySessionId,
                  changedId,
                );
                if (found) {
                  slot.value.snapshot.promptTimesBySessionId?.delete(found.key);
                }
                deleteRecencyEntry(slot.value.snapshot, changedId);
                this.onSidecarDirty?.(slot.value.snapshot, changedId);
                this.onSidecarMaskDirty?.(slot.value.snapshot, changedId);
              }
              if (slot.inFlight !== undefined) {
                this.recordInFlightDirtySidecar(slot.inFlight, changedId);
                slot.inFlight.dirtyRecencySessionIds ??= new Set<string>();
                slot.inFlight.dirtyRecencySessionIds.add(changedId);
              }
              if (slot.inFlightRefresh !== undefined) {
                slot.inFlightRefresh.dirtyRecencySessionIds ??=
                  new Set<string>();
                slot.inFlightRefresh.dirtyRecencySessionIds.add(changedId);
              }
            }
            if (slot.inFlight?.supportsIncrementalRefresh) {
              slot.inFlight.dirtyFiles ??= new Set<string>();
              slot.inFlight.dirtyFiles.add(filename);
              if (
                slot.inFlight.dirtyFiles.size <= MAX_INCREMENTAL_DIRTY_FILES
              ) {
                if (slot.value?.supportsIncrementalRefresh) {
                  slot.dirtyFiles ??= new Set<string>();
                  slot.dirtyFiles.add(filename);
                }
                return;
              }
            } else if (
              slot.inFlight === undefined &&
              slot.value?.supportsIncrementalRefresh
            ) {
              slot.dirtyFiles ??= new Set<string>();
              slot.dirtyFiles.add(filename);
              if (slot.dirtyFiles.size <= MAX_INCREMENTAL_DIRTY_FILES) {
                return;
              }
            }
          }
          slot.sidecarVersion = this.nextVersion();
          if (!this.enableDirectoryFingerprint) {
            this.invalidateSlot(key, slot, !mayBeDirEvent);
            return;
          }
          this.invalidateSlot(key, slot, true);
          if (mayBeDirEvent) {
            this.recheckWatcherInodeAsync(key, slot, watcherEntry);
          }
        },
        () => {
          if (watcherEntry === undefined) {
            revokedBeforeAttach = true;
            this.downgradeWatchedSlotToShortTtl(key, slot);
            return;
          }
          if (this.slots.get(key) !== slot || slot.watcher !== watcherEntry) {
            return;
          }
          this.downgradeWatchedSlotToShortTtl(key, slot);
        },
      );
      if (revokedBeforeAttach || this.slots.get(key) !== slot) {
        try {
          handle.close();
        } catch {
          // Best-effort cleanup if revoked synchronously during registration.
        }
        return;
      }
      watcherEntry = { dir, dirDev, dirIno, handle };
      slot.watcher = watcherEntry;
    } catch {
      // Fail closed to the short `ttlMs` when the directory does not exist yet
      // or the host rejects new watches (e.g. ENOENT, EMFILE, ENOSPC).
    }
  }

  private recordInFlightDirtySidecar(
    load: InFlightLoad,
    sessionId: string,
  ): void {
    if (load.invalidateAllSidecarMasks) return;
    load.dirtySidecarIds ??= new Set<string>();
    load.dirtySidecarIds.add(sessionId);
    if (load.dirtySidecarIds.size > MAX_INFLIGHT_DIRTY_SIDECAR_IDS) {
      load.invalidateAllSidecarMasks = true;
      load.dirtySidecarIds.clear();
    }
  }

  private downgradeWatchedSlotToShortTtl(key: string, slot: CacheSlot): void {
    this.closeWatcher(slot);
    const value = slot.value;
    if (!value) {
      if (slot.inFlight === undefined && slot.queuedFollowUp === undefined) {
        this.slots.delete(key);
      }
      return;
    }
    if (value.ttlMs <= this.ttlMs) return;
    value.softWatchedMode = false;
    value.softRevalidateStamps = undefined;
    value.completedAt = value.lastRevalidatedAt;
    const elapsed = Math.max(0, Date.now() - value.lastRevalidatedAt);
    if (elapsed >= this.ttlMs) {
      this.removeValue(slot);
      if (slot.inFlight === undefined && slot.queuedFollowUp === undefined) {
        this.slots.delete(key);
      }
      return;
    }
    clearTimeout(value.expiryTimer);
    value.ttlMs = this.ttlMs;
    const remainingMs = Math.max(0, this.ttlMs - elapsed);
    value.expiryTimer = this.scheduleExpiry(key, slot, remainingMs);
  }

  private closeWatcher(slot: CacheSlot): void {
    const watcher = slot.watcher;
    if (!watcher) return;
    this.clearWatcherIdleTimer(watcher);
    slot.watcher = undefined;
    if (slot.value) {
      slot.value.lightweightWatcherMode = false;
      slot.value.softWatchedMode = false;
      slot.value.softRevalidateStamps = undefined;
    }
    try {
      watcher.handle.close();
    } catch {
      // Best-effort cleanup on an already-closed watcher.
    }
  }

  private scheduleExpiry(
    key: string,
    slot: CacheSlot,
    delayMs: number,
  ): ReturnType<typeof setTimeout> {
    const expiryTimer = setTimeout(() => {
      const current = this.slots.get(key);
      const value = current?.value;
      if (
        current !== slot ||
        value === undefined ||
        value.expiryTimer !== expiryTimer
      ) {
        return;
      }
      if (this.isSoftWatched(current, value)) {
        const idleMs = Date.now() - value.lastAccessedAt;
        if (idleMs >= 0 && idleMs < this.watchedIdleEvictMs!) {
          value.expiryTimer = this.scheduleExpiry(
            key,
            current,
            Math.max(1, this.watchedIdleEvictMs! - idleMs),
          );
          return;
        }
      }
      this.removeValue(current);
      if (
        current.inFlight === undefined &&
        current.queuedFollowUp === undefined
      ) {
        this.closeWatcher(current);
        this.slots.delete(key);
      }
    }, delayMs);
    if (typeof expiryTimer.unref === 'function') expiryTimer.unref();
    return expiryTimer;
  }

  private checkInFlightDirectoryFreshnessSingleFlight(
    load: InFlightLoad,
    requestedWatchDir: string | undefined,
    now: number,
    forceFullStat: boolean,
    signal?: AbortSignal,
  ): Promise<InFlightFreshnessOutcome> {
    let check = load.freshnessCheck;
    if (
      !check ||
      check.settled ||
      check.controller.signal.aborted ||
      check.requestedWatchDir !== requestedWatchDir ||
      (forceFullStat && !check.forceFullStat)
    ) {
      if (
        check &&
        !check.settled &&
        !check.controller.signal.aborted &&
        check.requestedWatchDir === requestedWatchDir
      ) {
        const existing = check;
        return waitForSessionListLoad(existing, signal, () => {
          if (load.freshnessCheck === existing) {
            load.freshnessCheck = undefined;
          }
        });
      }
      const controller = new AbortController();
      const started: InFlightFreshnessCheck = {
        requestedWatchDir,
        forceFullStat,
        controller,
        waiterCount: 0,
        settled: false,
        promise: undefined as unknown as Promise<InFlightFreshnessOutcome>,
      };
      started.promise = Promise.resolve()
        .then(async (): Promise<InFlightFreshnessOutcome> => {
          controller.signal.throwIfAborted();
          const freshness = await this.isInFlightDirectoryStillFreshAsync(
            load,
            requestedWatchDir,
            now,
            forceFullStat,
            controller.signal,
          );
          return { freshness, fullVerified: forceFullStat };
        })
        .finally(() => {
          started.settled = true;
          if (load.freshnessCheck === started) {
            load.freshnessCheck = undefined;
          }
        });
      load.freshnessCheck = started;
      check = started;
    }
    const active = check;
    return waitForSessionListLoad(active, signal, () => {
      if (load.freshnessCheck === active) {
        load.freshnessCheck = undefined;
      }
    });
  }

  private async isInFlightDirectoryStillFreshAsync(
    load: InFlightLoad,
    requestedWatchDir: string | undefined,
    now: number,
    forceFullStat: boolean,
    signal?: AbortSignal,
  ): Promise<InFlightDirectoryFreshness> {
    if (!this.enableDirectoryFingerprint) return 'fresh';
    if (
      requestedWatchDir !== undefined &&
      load.watchDir !== undefined &&
      requestedWatchDir !== load.watchDir
    ) {
      return 'dir_replaced';
    }
    if (load.dirStartKind === undefined) return 'fresh';
    if (load.dirStartKind === 'missing') {
      return load.watchDir !== undefined &&
        (await isExistingDirectoryAsync(load.watchDir, signal))
        ? 'dir_replaced'
        : 'fresh';
    }
    if (load.dirStartKind === 'stat_failed') {
      if (load.watchDir === undefined) return 'content_changed';
      const probe = await captureCatalogDirStateAsync(
        load.watchDir,
        this.shouldInvalidateFilename,
        COARSE_FS_CLOCK_TICK_MS,
        signal,
      );
      const probeIdentity =
        probe.kind === 'missing'
          ? undefined
          : probe.kind === 'fingerprinted'
            ? probe.fingerprint
            : probe.identity;
      if (
        probeIdentity === undefined ||
        (load.dirIdentity !== undefined &&
          (probeIdentity.dirDev !== load.dirIdentity.dirDev ||
            probeIdentity.dirIno !== load.dirIdentity.dirIno))
      ) {
        return 'dir_replaced';
      }
      if (probe.kind === 'stat_failed') {
        return 'needs_rescan';
      }
      return 'content_changed';
    }
    const freshness = await this.checkTrackedDirectoryFreshnessAsync(
      load,
      now,
      forceFullStat,
      signal,
    );
    if (freshness !== 'fresh') return freshness;
    if (
      this.watchDirectory === undefined &&
      load.dirFingerprint !== undefined &&
      hasDirClockMovedSinceStart(
        load.dirFingerprint.dirMtimeMs,
        load.dirFingerprint.dirCtimeMs,
        load.startDirMtimeMs,
        load.startDirCtimeMs,
      )
    ) {
      return 'needs_rescan';
    }
    return 'fresh';
  }

  private async checkTrackedDirectoryFreshnessAsync(
    target: {
      watchDir?: string;
      dirIdentity?: CatalogDirIdentity;
      dirFingerprint?: CatalogDirFingerprint;
      lastVerifiedAt: number;
    },
    now: number,
    forceFullStat: boolean,
    signal?: AbortSignal,
    canUpdateLastVerified?: () => boolean,
  ): Promise<DirectoryFreshness> {
    if (!target.watchDir) return 'fresh';
    if (!target.dirFingerprint) {
      if (
        target.dirIdentity &&
        !(await isDirectorySameInodeAsync(
          target.watchDir,
          target.dirIdentity.dirDev,
          target.dirIdentity.dirIno,
          signal,
        ))
      ) {
        return 'dir_replaced';
      }
      return 'fresh';
    }
    const freshness = await verifyCatalogDirFreshAsync(
      target.watchDir,
      target.dirFingerprint,
      this.shouldInvalidateFilename,
      forceFullStat,
      COARSE_FS_CLOCK_TICK_MS,
      signal,
    );
    if (
      freshness === 'fresh' &&
      forceFullStat &&
      (canUpdateLastVerified === undefined || canUpdateLastVerified())
    ) {
      target.lastVerifiedAt = now;
    }
    return freshness;
  }

  private installValue(
    key: string,
    slot: CacheSlot,
    snapshot: PersistedSessionListSnapshot,
    effectiveTtlMs: number,
    watchDir?: string,
    dirFingerprint?: CatalogDirFingerprint,
    dirIdentity?: CatalogDirIdentity,
    supportsIncrementalRefresh = false,
    lightweightDirStat?: LightweightDirStat,
    carryDirtyFiles?: ReadonlySet<string>,
    dirMissingAtScan = false,
  ): void {
    this.clearWatcherIdleTimer(slot.watcher);
    const completedAt = Date.now();
    this.evictFor(snapshot.sessions.length);
    const softWatchedMode =
      this.watchedIdleEvictMs !== undefined &&
      this.watchedIdleEvictMs > this.watchedTtlMs &&
      effectiveTtlMs === this.watchedTtlMs &&
      supportsIncrementalRefresh &&
      watchDir !== undefined &&
      (lightweightDirStat !== undefined || dirFingerprint !== undefined);
    const remainingTtlMs = softWatchedMode
      ? this.watchedIdleEvictMs!
      : Math.max(0, effectiveTtlMs - (Date.now() - completedAt));
    const expiryTimer = this.scheduleExpiry(key, slot, remainingTtlMs);
    const unwatchedState =
      softWatchedMode &&
      slot.watcher === undefined &&
      lightweightDirStat === undefined &&
      dirFingerprint !== undefined
        ? createUnwatchedFingerprintState(dirFingerprint)
        : undefined;
    const value: CachedSnapshot = {
      snapshot,
      completedAt,
      lastVerifiedAt: completedAt,
      lastRevalidatedAt: completedAt,
      lastAccessedAt: completedAt,
      ttlMs: effectiveTtlMs,
      ...(watchDir !== undefined ? { watchDir } : {}),
      ...(dirIdentity !== undefined ? { dirIdentity } : {}),
      ...(dirFingerprint !== undefined ? { dirFingerprint } : {}),
      ...(dirMissingAtScan ? { dirMissingAtScan: true } : {}),
      ...(supportsIncrementalRefresh
        ? { supportsIncrementalRefresh: true }
        : {}),
      ...(lightweightDirStat !== undefined
        ? { lightweightWatcherMode: true, lightweightDirStat }
        : {}),
      ...(softWatchedMode ? { softWatchedMode: true } : {}),
      ...(unwatchedState !== undefined ? { unwatchedState } : {}),
      expiryTimer,
    };
    slot.value = value;
    const nextVer = this.nextVersion();
    slot.contentVersion = nextVer;
    slot.sidecarVersion = nextVer;
    this.snapshotVersions.set(snapshot, nextVer);
    if (carryDirtyFiles !== undefined && carryDirtyFiles.size > 0) {
      slot.dirtyFiles = new Set<string>(carryDirtyFiles);
    } else {
      slot.dirtyFiles?.clear();
    }
    this.retainedSummaries += snapshot.sessions.length;
  }

  private evictFor(incomingSummaries: number): void {
    while (
      this.retainedSummaries + incomingSummaries >
      this.maxRetainedSummaries
    ) {
      let oldest:
        | { key: string; slot: CacheSlot; lastAccessedAt: number }
        | undefined;
      for (const [key, slot] of this.slots) {
        if (
          slot.value &&
          (oldest === undefined ||
            slot.value.lastAccessedAt < oldest.lastAccessedAt)
        ) {
          oldest = {
            key,
            slot,
            lastAccessedAt: slot.value.lastAccessedAt,
          };
        }
      }
      if (!oldest) return;
      this.removeValue(oldest.slot);
      if (
        oldest.slot.inFlight === undefined &&
        oldest.slot.queuedFollowUp === undefined
      ) {
        this.closeWatcher(oldest.slot);
        this.slots.delete(oldest.key);
      }
    }
  }

  private removeValue(slot: CacheSlot): void {
    this.abortRevalidationAsInvalidated(slot);
    if (slot.inFlightRefresh) {
      const refresh = slot.inFlightRefresh;
      slot.inFlightRefresh = undefined;
      refresh.invalidated = true;
      if (!refresh.settled && !refresh.controller.signal.aborted) {
        refresh.controller.abort(
          new DOMException('Catalog cache invalidated', 'AbortError'),
        );
      }
    }
    slot.dirtyFiles?.clear();
    const value = slot.value;
    if (!value) return;
    clearTimeout(value.expiryTimer);
    this.retainedSummaries -= value.snapshot.sessions.length;
    slot.value = undefined;
  }

  private attachWaiter(
    key: string,
    slot: CacheSlot,
    load: InFlightLoad,
    signal?: AbortSignal,
  ): Promise<PersistedSessionListSnapshot> {
    return waitForSessionListLoad(load, signal, () => {
      const current = this.slots.get(key);
      if (current === slot && current.inFlight === load) {
        current.inFlight = undefined;
        const queuedFollowUp = current.queuedFollowUp;
        if (queuedFollowUp !== undefined) {
          queuedFollowUp.run();
          return;
        }
        const watcher = current.watcher;
        this.parkOrCloseWatcher(key, current, watcher !== undefined);
        if (watcher !== undefined && this.enableDirectoryFingerprint) {
          this.recheckWatcherInodeAsync(key, current, watcher);
        }
      }
    });
  }

  private key(scope: PersistedSessionListScope): string {
    return JSON.stringify([
      path.resolve(scope.runtimeBaseDir),
      scope.workspaceCwd,
      scope.archiveState,
    ]);
  }
}
