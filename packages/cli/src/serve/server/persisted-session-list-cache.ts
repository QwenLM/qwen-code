/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core';
import type { BridgeSessionSummary } from '../acp-session-bridge.js';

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
   * Extended TTL used while a directory watcher is actively monitoring the
   * slot's chats directory. Falls back to `ttlMs` whenever watching is
   * disabled, unavailable, or reports an error.
   */
  watchedTtlMs?: number;
  /** Returns true when a watch event filename should invalidate the cached catalog. */
  shouldInvalidateFilename?: (filename: string | null) => boolean;
  /** Optional seam for deterministic testing; defaults to non-persistent `fs.watch`. */
  watchDirectory?: WatchSessionListDirectory;
  /**
   * Enables stat-based directory revalidation alongside `fs.watch` to protect
   * against silent OS directory watchers (e.g. macOS FSEvents or network FS).
   * Defaults to `true` when using the built-in `fs.watch`, and `false` when a
   * custom `watchDirectory` test harness is supplied.
   */
  enableDirectoryFingerprint?: boolean;
}

const MAX_FINGERPRINT_RELEVANT_FILES = 5_000;

interface CatalogDirFileStamp {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CatalogDirFingerprint {
  dirDev: number;
  dirIno: number;
  dirMtimeMs: number;
  dirCtimeMs: number;
  allNames: ReadonlySet<string>;
  relevantFiles: ReadonlyMap<string, CatalogDirFileStamp>;
}

function captureCatalogDirFingerprint(
  dir: string,
  shouldInvalidateFilename: (filename: string | null) => boolean,
): CatalogDirFingerprint | undefined {
  let dirStat: fs.Stats;
  let names: string[];
  try {
    dirStat = fs.statSync(dir);
    if (!dirStat.isDirectory()) return undefined;
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }

  const allNames = new Set(names);
  const relevantFiles = new Map<string, CatalogDirFileStamp>();
  for (const name of names) {
    if (!shouldInvalidateFilename(name)) continue;
    if (relevantFiles.size >= MAX_FINGERPRINT_RELEVANT_FILES) {
      return undefined;
    }
    try {
      const st = fs.lstatSync(path.join(dir, name));
      relevantFiles.set(name, {
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      });
    } catch {
      return undefined;
    }
  }

  return {
    dirDev: dirStat.dev,
    dirIno: dirStat.ino,
    dirMtimeMs: dirStat.mtimeMs,
    dirCtimeMs: dirStat.ctimeMs,
    allNames,
    relevantFiles,
  };
}

function fingerprintsMatch(
  a: CatalogDirFingerprint,
  b: CatalogDirFingerprint,
): boolean {
  if (a.dirDev !== b.dirDev || a.dirIno !== b.dirIno) return false;
  if (a.relevantFiles.size !== b.relevantFiles.size) return false;
  for (const [name, stampA] of a.relevantFiles) {
    const stampB = b.relevantFiles.get(name);
    if (
      !stampB ||
      stampA.ino !== stampB.ino ||
      stampA.size !== stampB.size ||
      stampA.mtimeMs !== stampB.mtimeMs ||
      stampA.ctimeMs !== stampB.ctimeMs
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Fast directory-entry freshness check that catches external file creates,
 * deletes, renames, atomic replaces, and directory self-renames even when
 * `fs.watch(dir)` is silent or two writes land within the same coarse kernel
 * filesystem clock tick (~4ms on Linux), while ignoring noisy non-catalog files.
 */
function checkCatalogDirEntriesFresh(
  dir: string,
  fp: CatalogDirFingerprint,
  shouldInvalidateFilename: (filename: string | null) => boolean,
  now: number,
): boolean {
  let dirStat: fs.Stats;
  let names: string[];
  try {
    dirStat = fs.statSync(dir);
    if (!dirStat.isDirectory()) return false;
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  if (dirStat.dev !== fp.dirDev || dirStat.ino !== fp.dirIno) {
    return false;
  }

  const nextNames = new Set(names);
  let sawNonRelevantChange = false;
  for (const name of nextNames) {
    if (!fp.allNames.has(name)) {
      if (shouldInvalidateFilename(name)) return false;
      sawNonRelevantChange = true;
    }
  }
  for (const name of fp.allNames) {
    if (!nextNames.has(name)) {
      if (shouldInvalidateFilename(name)) return false;
      sawNonRelevantChange = true;
    }
  }

  const dirClockChanged =
    dirStat.mtimeMs !== fp.dirMtimeMs || dirStat.ctimeMs !== fp.dirCtimeMs;
  if (dirClockChanged) {
    // Directory clock changed with zero net filename diff (e.g. atomic temp-file
    // rename overwriting an existing `.title.json` or `.jsonl`): fail closed.
    if (!sawNonRelevantChange) return false;
    fp.dirMtimeMs = dirStat.mtimeMs;
    fp.dirCtimeMs = dirStat.ctimeMs;
    fp.allNames = nextNames;
    return true;
  }

  // While still within a coarse kernel timestamp tick (~50ms) of the cached
  // directory mtime, an atomic temp->target rename or in-place write can modify
  // an existing relevant file without advancing `dirStat.mtimeMs`. Verify
  // relevant file stamps directly inside that short window.
  if (Math.abs(now - fp.dirMtimeMs) < 50) {
    for (const [name, prev] of fp.relevantFiles) {
      try {
        const st = fs.lstatSync(path.join(dir, name));
        if (
          st.ino !== prev.ino ||
          st.size !== prev.size ||
          st.mtimeMs !== prev.mtimeMs ||
          st.ctimeMs !== prev.ctimeMs
        ) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }
  return true;
}

export function isSessionCatalogRelevantFilename(
  filename: string | null,
): boolean {
  if (filename === null || filename === '') return true;
  if (filename.endsWith('.ledger.jsonl')) return false;
  return filename.endsWith('.jsonl') || filename.endsWith('.title.json');
}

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

export interface PersistedSessionListSnapshot {
  sessions: ReadonlyArray<Readonly<BridgeSessionSummary>>;
  truncated: boolean;
  scanPages: number;
  scanDurationMs: number;
  catalogReadFallbacks?: number;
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
  ttlMs: number;
  watchDir?: string;
  dirFingerprint?: CatalogDirFingerprint;
  expiryTimer: ReturnType<typeof setTimeout>;
}

interface SlotWatcher {
  dir: string;
  handle: PersistedSessionListWatcher;
}

export interface SessionListLoad<T> {
  controller: AbortController;
  promise: Promise<T>;
  waiterCount: number;
  settled: boolean;
}

interface InFlightLoad extends SessionListLoad<PersistedSessionListSnapshot> {
  generation: number;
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

interface CacheSlot {
  generation: number;
  value?: CachedSnapshot;
  inFlight?: InFlightLoad;
  watcher?: SlotWatcher;
}

export class PersistedSessionListCache {
  private readonly slots = new Map<string, CacheSlot>();
  private readonly watchedTtlMs: number;
  private readonly shouldInvalidateFilename: (
    filename: string | null,
  ) => boolean;
  private readonly watchDirectory: WatchSessionListDirectory;
  private readonly enableDirectoryFingerprint: boolean;
  private retainedSummaries = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxRetainedSummaries: number,
    options: PersistedSessionListCacheOptions = {},
  ) {
    this.watchedTtlMs = Math.max(ttlMs, options.watchedTtlMs ?? ttlMs);
    this.shouldInvalidateFilename =
      options.shouldInvalidateFilename ?? isSessionCatalogRelevantFilename;
    this.watchDirectory = options.watchDirectory ?? defaultWatchDirectory;
    this.enableDirectoryFingerprint =
      options.enableDirectoryFingerprint ??
      options.watchDirectory === undefined;
  }

  lookup(
    scope: PersistedSessionListScope,
    loader: (signal: AbortSignal) => Promise<PersistedSessionListSnapshot>,
    options: { signal?: AbortSignal; watchDir?: string } = {},
  ): PersistedSessionListLookup {
    options.signal?.throwIfAborted();
    const key = this.key(scope);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { generation: 0 };
      this.slots.set(key, slot);
    }

    const now = Date.now();
    if (slot.value) {
      const cacheAgeMs = Math.max(0, now - slot.value.completedAt);
      if (
        cacheAgeMs < slot.value.ttlMs &&
        this.isCachedDirectoryStillFresh(slot.value, now)
      ) {
        const snapshot = slot.value.snapshot;
        return {
          status: 'cache_hit',
          promise: Promise.resolve().then(() => {
            options.signal?.throwIfAborted();
            return snapshot;
          }),
          cacheAgeMs,
        };
      }
      this.removeValue(slot);
      if (slot.inFlight === undefined) {
        this.closeWatcher(slot);
      }
    }

    if (
      slot.inFlight !== undefined &&
      slot.inFlight.generation === slot.generation &&
      !slot.inFlight.controller.signal.aborted
    ) {
      return {
        status: 'single_flight',
        promise: this.attachWaiter(key, slot, slot.inFlight, options.signal),
      };
    }

    const generation = slot.generation;
    const watchDir = options.watchDir;
    const controller = new AbortController();
    const load: InFlightLoad = {
      generation,
      controller,
      promise: undefined as unknown as Promise<PersistedSessionListSnapshot>,
      waiterCount: 0,
      settled: false,
    };
    let preFingerprint: CatalogDirFingerprint | undefined;
    const managed = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        if (
          watchDir &&
          this.watchedTtlMs > this.ttlMs &&
          this.slots.get(key) === slot &&
          slot.generation === generation
        ) {
          this.ensureWatcher(key, slot, watchDir);
          if (this.enableDirectoryFingerprint && slot.watcher !== undefined) {
            preFingerprint = captureCatalogDirFingerprint(
              watchDir,
              this.shouldInvalidateFilename,
            );
          }
        }
        return loader(controller.signal);
      })
      .then(
        (snapshot) => {
          load.settled = true;
          const current = this.slots.get(key);
          if (current === slot && current.inFlight === load) {
            current.inFlight = undefined;
            if (
              current.generation === generation &&
              !controller.signal.aborted &&
              snapshot.sessions.length <= this.maxRetainedSummaries
            ) {
              let dirFingerprint: CatalogDirFingerprint | undefined;
              let mutatedDuringScan = false;
              if (
                watchDir &&
                this.enableDirectoryFingerprint &&
                preFingerprint !== undefined
              ) {
                const postFingerprint = captureCatalogDirFingerprint(
                  watchDir,
                  this.shouldInvalidateFilename,
                );
                if (
                  postFingerprint === undefined ||
                  !fingerprintsMatch(preFingerprint, postFingerprint)
                ) {
                  mutatedDuringScan = true;
                } else {
                  dirFingerprint = postFingerprint;
                }
              }
              if (mutatedDuringScan) {
                if (current.value === undefined) {
                  this.closeWatcher(current);
                  this.slots.delete(key);
                }
              } else {
                const canExtendTtl =
                  current.watcher !== undefined &&
                  (!this.enableDirectoryFingerprint ||
                    dirFingerprint !== undefined);
                const effectiveTtlMs = canExtendTtl
                  ? this.watchedTtlMs
                  : this.ttlMs;
                this.installValue(
                  key,
                  current,
                  snapshot,
                  effectiveTtlMs,
                  dirFingerprint !== undefined ? watchDir : undefined,
                  dirFingerprint,
                );
              }
            } else if (current.value === undefined) {
              this.closeWatcher(current);
              this.slots.delete(key);
            }
          }
          return snapshot;
        },
        (error: unknown) => {
          load.settled = true;
          const current = this.slots.get(key);
          if (current === slot && current.inFlight === load) {
            current.inFlight = undefined;
            if (current.value === undefined) {
              this.closeWatcher(current);
              this.slots.delete(key);
            }
          }
          throw error;
        },
      );
    load.promise = managed;
    slot.inFlight = load;

    return {
      status: 'scan',
      promise: this.attachWaiter(key, slot, load, options.signal),
    };
  }

  invalidate(scope: PersistedSessionListScope): void {
    const key = this.key(scope);
    const slot = this.slots.get(key);
    if (!slot) return;
    this.invalidateSlot(key, slot);
  }

  clear(): void {
    for (const slot of this.slots.values()) {
      if (slot.value) clearTimeout(slot.value.expiryTimer);
      this.closeWatcher(slot);
    }
    this.slots.clear();
    this.retainedSummaries = 0;
  }

  private invalidateSlot(key: string, slot: CacheSlot): void {
    slot.generation += 1;
    this.removeValue(slot);
    this.closeWatcher(slot);
    if (slot.inFlight === undefined) this.slots.delete(key);
  }

  private ensureWatcher(key: string, slot: CacheSlot, dir: string): void {
    if (slot.watcher?.dir === dir) return;
    this.closeWatcher(slot);
    const dirBasename = path.basename(dir);
    let watcherEntry: SlotWatcher | undefined;
    let revokedBeforeAttach = false;
    try {
      const handle = this.watchDirectory(
        dir,
        (filename) => {
          if (
            filename !== dirBasename &&
            !this.shouldInvalidateFilename(filename)
          ) {
            return;
          }
          if (watcherEntry === undefined) {
            revokedBeforeAttach = true;
            this.invalidateSlot(key, slot);
            return;
          }
          if (this.slots.get(key) !== slot || slot.watcher !== watcherEntry) {
            return;
          }
          this.invalidateSlot(key, slot);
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
      watcherEntry = { dir, handle };
      slot.watcher = watcherEntry;
    } catch {
      // Fail closed to the short `ttlMs` when the directory does not exist yet
      // or the host rejects new watches (e.g. ENOENT, EMFILE, ENOSPC).
    }
  }

  private downgradeWatchedSlotToShortTtl(key: string, slot: CacheSlot): void {
    this.closeWatcher(slot);
    const value = slot.value;
    if (!value || value.ttlMs <= this.ttlMs) return;
    const elapsed = Math.max(0, Date.now() - value.completedAt);
    if (elapsed >= this.ttlMs) {
      this.removeValue(slot);
      if (slot.inFlight === undefined) this.slots.delete(key);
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
    slot.watcher = undefined;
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
      if (current !== slot || current.value?.expiryTimer !== expiryTimer) {
        return;
      }
      this.removeValue(current);
      if (current.inFlight === undefined) {
        this.closeWatcher(current);
        this.slots.delete(key);
      }
    }, delayMs);
    if (typeof expiryTimer.unref === 'function') expiryTimer.unref();
    return expiryTimer;
  }

  private isCachedDirectoryStillFresh(
    value: CachedSnapshot,
    now: number,
  ): boolean {
    if (!value.watchDir || !value.dirFingerprint) return true;
    if (
      now < value.lastVerifiedAt ||
      now - value.lastVerifiedAt >= this.ttlMs
    ) {
      const next = captureCatalogDirFingerprint(
        value.watchDir,
        this.shouldInvalidateFilename,
      );
      if (!next || !fingerprintsMatch(value.dirFingerprint, next)) {
        return false;
      }
      value.dirFingerprint = next;
      value.lastVerifiedAt = now;
      return true;
    }
    return checkCatalogDirEntriesFresh(
      value.watchDir,
      value.dirFingerprint,
      this.shouldInvalidateFilename,
      now,
    );
  }

  private installValue(
    key: string,
    slot: CacheSlot,
    snapshot: PersistedSessionListSnapshot,
    effectiveTtlMs: number,
    watchDir?: string,
    dirFingerprint?: CatalogDirFingerprint,
  ): void {
    const completedAt = Date.now();
    this.evictFor(snapshot.sessions.length);
    const remainingTtlMs = Math.max(
      0,
      effectiveTtlMs - (Date.now() - completedAt),
    );
    const expiryTimer = this.scheduleExpiry(key, slot, remainingTtlMs);
    const value: CachedSnapshot = {
      snapshot,
      completedAt,
      lastVerifiedAt: completedAt,
      ttlMs: effectiveTtlMs,
      ...(watchDir !== undefined ? { watchDir } : {}),
      ...(dirFingerprint !== undefined ? { dirFingerprint } : {}),
      expiryTimer,
    };
    slot.value = value;
    this.retainedSummaries += snapshot.sessions.length;
  }

  private evictFor(incomingSummaries: number): void {
    while (
      this.retainedSummaries + incomingSummaries >
      this.maxRetainedSummaries
    ) {
      let oldest:
        | { key: string; slot: CacheSlot; completedAt: number }
        | undefined;
      for (const [key, slot] of this.slots) {
        if (
          slot.value &&
          (oldest === undefined || slot.value.completedAt < oldest.completedAt)
        ) {
          oldest = { key, slot, completedAt: slot.value.completedAt };
        }
      }
      if (!oldest) return;
      this.removeValue(oldest.slot);
      if (oldest.slot.inFlight === undefined) {
        this.closeWatcher(oldest.slot);
        this.slots.delete(oldest.key);
      }
    }
  }

  private removeValue(slot: CacheSlot): void {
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
        if (current.value === undefined) {
          this.closeWatcher(current);
          this.slots.delete(key);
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
