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
   * Extended TTL used while a directory watcher or stat-based directory
   * fingerprint is actively monitoring the slot's chats directory. Falls back
   * to `ttlMs` whenever monitoring is disabled, unavailable, or reports an
   * error.
   */
  watchedTtlMs?: number;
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
   * OS directory watchers. Defaults to `true` when no custom `watchDirectory`
   * test harness is supplied, and `false` otherwise.
   */
  enableDirectoryFingerprint?: boolean;
}

const MAX_FINGERPRINT_RELEVANT_FILES = 5_000;

interface CatalogDirIdentity {
  dirDev: number;
  dirIno: number;
}

interface CatalogDirFileStamp {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CatalogDirFingerprint extends CatalogDirIdentity {
  dirMtimeMs: number;
  dirCtimeMs: number;
  relevantFiles: ReadonlyMap<string, CatalogDirFileStamp>;
}

type CatalogDirState =
  | { kind: 'missing' }
  | { kind: 'oversized'; identity: CatalogDirIdentity }
  | { kind: 'stat_failed'; identity: CatalogDirIdentity }
  | { kind: 'fingerprinted'; fingerprint: CatalogDirFingerprint };

function captureCatalogDirState(
  dir: string,
  shouldInvalidateFilename: (filename: string | null) => boolean,
): CatalogDirState {
  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(dir);
    if (!dirStat.isDirectory()) return { kind: 'missing' };
  } catch {
    return { kind: 'missing' };
  }
  const identity: CatalogDirIdentity = {
    dirDev: dirStat.dev,
    dirIno: dirStat.ino,
  };

  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return isExistingDirectory(dir)
      ? { kind: 'stat_failed', identity }
      : { kind: 'missing' };
  }

  // Count relevant filenames in memory before calling lstatSync so oversized
  // directories (> 5,000 relevant files) fail closed to the short TTL with
  // zero wasted lstat syscalls while preserving the directory identity.
  const relevantNames: string[] = [];
  for (const name of names) {
    if (!shouldInvalidateFilename(name)) continue;
    relevantNames.push(name);
    if (relevantNames.length > MAX_FINGERPRINT_RELEVANT_FILES) {
      return { kind: 'oversized', identity };
    }
  }

  const relevantFiles = new Map<string, CatalogDirFileStamp>();
  for (const name of relevantNames) {
    try {
      const st = fs.lstatSync(path.join(dir, name));
      relevantFiles.set(name, {
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      });
    } catch {
      return { kind: 'stat_failed', identity };
    }
  }

  return {
    kind: 'fingerprinted',
    fingerprint: {
      dirDev: dirStat.dev,
      dirIno: dirStat.ino,
      dirMtimeMs: dirStat.mtimeMs,
      dirCtimeMs: dirStat.ctimeMs,
      relevantFiles,
    },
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

type DirectoryFreshness = 'fresh' | 'content_changed' | 'dir_replaced';

type InFlightDirectoryFreshness = DirectoryFreshness | 'dir_clock_only';

function isDirectorySameInode(dir: string, dev: number, ino: number): boolean {
  try {
    const st = fs.statSync(dir);
    return st.isDirectory() && st.dev === dev && st.ino === ino;
  } catch {
    return false;
  }
}

function isExistingDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Fast directory-entry freshness check that catches external file creates,
 * deletes, renames, atomic replaces, and directory self-renames even when
 * `fs.watch(dir)` is silent or two writes land within the same coarse kernel
 * filesystem clock tick (~4ms on Linux), while ignoring non-catalog sidecar
 * updates (such as atomic `.artifacts.json` writes or new `.ledger.jsonl` files).
 */
function checkCatalogDirEntriesFresh(
  dir: string,
  fp: CatalogDirFingerprint,
  shouldInvalidateFilename: (filename: string | null) => boolean,
  now: number,
): DirectoryFreshness {
  let dirStat: fs.Stats;
  let names: string[];
  try {
    dirStat = fs.statSync(dir);
    if (!dirStat.isDirectory()) return 'dir_replaced';
    names = fs.readdirSync(dir);
  } catch {
    return 'dir_replaced';
  }
  if (dirStat.dev !== fp.dirDev || dirStat.ino !== fp.dirIno) {
    return 'dir_replaced';
  }

  let relevantCount = 0;
  for (const name of names) {
    if (!shouldInvalidateFilename(name)) continue;
    if (!fp.relevantFiles.has(name)) return 'content_changed';
    relevantCount += 1;
  }
  if (relevantCount !== fp.relevantFiles.size) return 'content_changed';

  const dirClockChanged =
    dirStat.mtimeMs !== fp.dirMtimeMs || dirStat.ctimeMs !== fp.dirCtimeMs;
  // When the directory clock advances (e.g. atomic temp->target rename of
  // either `.artifacts.json` or `.title.json`, or concurrent non-catalog file
  // creation) or we are still within a coarse kernel timestamp tick (~50ms),
  // verify relevant file stamps directly instead of guessing from unrelated
  // filenames.
  if (dirClockChanged || Math.abs(now - fp.dirMtimeMs) < 50) {
    for (const [name, prev] of fp.relevantFiles) {
      try {
        const st = fs.lstatSync(path.join(dir, name));
        if (
          st.ino !== prev.ino ||
          st.size !== prev.size ||
          st.mtimeMs !== prev.mtimeMs ||
          st.ctimeMs !== prev.ctimeMs
        ) {
          return 'content_changed';
        }
      } catch {
        return 'content_changed';
      }
    }
    if (dirClockChanged) {
      fp.dirMtimeMs = dirStat.mtimeMs;
      fp.dirCtimeMs = dirStat.ctimeMs;
    }
  }
  return 'fresh';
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
  dirIdentity?: CatalogDirIdentity;
  dirFingerprint?: CatalogDirFingerprint;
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

interface InFlightLoad extends SessionListLoad<PersistedSessionListSnapshot> {
  generation: number;
  watchDir?: string;
  dirStartKind?: CatalogDirState['kind'];
  dirIdentity?: CatalogDirIdentity;
  dirFingerprint?: CatalogDirFingerprint;
  startDirMtimeMs?: number;
  startDirCtimeMs?: number;
  lastVerifiedAt: number;
}

interface QueuedFollowUp extends SessionListLoad<PersistedSessionListSnapshot> {
  watchDir: string | undefined;
  loader: (signal: AbortSignal) => Promise<PersistedSessionListSnapshot>;
  started: boolean;
  run: (existingLoad?: InFlightLoad) => void;
  cancel: (reason: unknown) => void;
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
  queuedFollowUp?: QueuedFollowUp;
  watcher?: SlotWatcher;
}

export class PersistedSessionListCache {
  private readonly slots = new Map<string, CacheSlot>();
  private readonly watchedTtlMs: number;
  private readonly shouldInvalidateFilename: (
    filename: string | null,
  ) => boolean;
  private readonly watchDirectory: WatchSessionListDirectory | undefined;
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
      const expired = cacheAgeMs >= slot.value.ttlMs;
      const freshness: DirectoryFreshness = expired
        ? 'content_changed'
        : this.isCachedDirectoryStillFresh(slot.value, now);
      if (!expired && freshness === 'fresh') {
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
        const keepWatcher =
          freshness !== 'dir_replaced' &&
          this.canReuseSlotWatcher(slot, options.watchDir);
        if (!keepWatcher) {
          this.closeWatcher(slot);
        }
      }
    }

    if (
      slot.inFlight !== undefined &&
      slot.inFlight.generation === slot.generation &&
      !slot.inFlight.controller.signal.aborted
    ) {
      const inFlightFreshness = this.isInFlightDirectoryStillFresh(
        slot.inFlight,
        options.watchDir,
        now,
      );
      if (inFlightFreshness === 'fresh') {
        return {
          status: 'single_flight',
          promise: this.attachWaiter(key, slot, slot.inFlight, options.signal),
        };
      }
      if (inFlightFreshness === 'dir_clock_only') {
        return {
          status: 'single_flight',
          promise: this.enqueueFollowUp(
            key,
            slot,
            loader,
            options.watchDir,
            options.signal,
          ),
        };
      }
      slot.generation += 1;
      const keepWatcher =
        inFlightFreshness !== 'dir_replaced' &&
        this.canReuseSlotWatcher(slot, options.watchDir);
      if (!keepWatcher) {
        this.closeWatcher(slot);
      }
    }

    const load = this.startScan(key, slot, loader, options.watchDir, now);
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

  private startScan(
    key: string,
    slot: CacheSlot,
    loader: (signal: AbortSignal) => Promise<PersistedSessionListSnapshot>,
    watchDir: string | undefined,
    now: number,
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
    };
    this.clearWatcherIdleTimer(slot.watcher);
    let preState: CatalogDirState | undefined;
    let preDirMtimeMs: number | undefined;
    let preDirCtimeMs: number | undefined;
    const managed = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        if (this.slots.get(key) === slot && slot.generation === generation) {
          if (watchDir && this.watchedTtlMs > this.ttlMs) {
            if (this.watchDirectory !== undefined) {
              this.ensureWatcher(key, slot, watchDir);
            }
            if (
              this.enableDirectoryFingerprint &&
              (this.watchDirectory === undefined || slot.watcher !== undefined)
            ) {
              preState = captureCatalogDirState(
                watchDir,
                this.shouldInvalidateFilename,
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
                preDirMtimeMs = preState.fingerprint.dirMtimeMs;
                preDirCtimeMs = preState.fingerprint.dirCtimeMs;
                load.startDirMtimeMs = preDirMtimeMs;
                load.startDirCtimeMs = preDirCtimeMs;
              } else if (preState.kind !== 'missing') {
                load.dirIdentity = preState.identity;
              }
            }
          } else if (slot.watcher !== undefined) {
            this.closeWatcher(slot);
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
            const queuedFollowUp = current.queuedFollowUp;
            if (
              queuedFollowUp === undefined &&
              current.generation === generation &&
              !controller.signal.aborted &&
              snapshot.sessions.length <= this.maxRetainedSummaries
            ) {
              let dirFingerprint: CatalogDirFingerprint | undefined;
              let dirIdentity: CatalogDirIdentity | undefined;
              let mutatedDuringScan = false;
              let dirReplacedDuringScan = false;
              if (
                watchDir &&
                this.enableDirectoryFingerprint &&
                preState !== undefined
              ) {
                if (preState.kind === 'missing') {
                  if (isExistingDirectory(watchDir)) {
                    mutatedDuringScan = true;
                    dirReplacedDuringScan = true;
                  }
                } else if (preState.kind === 'stat_failed') {
                  mutatedDuringScan = true;
                  dirReplacedDuringScan = !isDirectorySameInode(
                    watchDir,
                    preState.identity.dirDev,
                    preState.identity.dirIno,
                  );
                } else if (preState.kind === 'oversized') {
                  if (
                    !isDirectorySameInode(
                      watchDir,
                      preState.identity.dirDev,
                      preState.identity.dirIno,
                    )
                  ) {
                    mutatedDuringScan = true;
                    dirReplacedDuringScan = true;
                  } else {
                    dirIdentity = preState.identity;
                  }
                } else {
                  const postState = captureCatalogDirState(
                    watchDir,
                    this.shouldInvalidateFilename,
                  );
                  if (postState.kind !== 'fingerprinted') {
                    mutatedDuringScan = true;
                    dirReplacedDuringScan =
                      postState.kind === 'missing' ||
                      postState.identity.dirDev !==
                        preState.fingerprint.dirDev ||
                      postState.identity.dirIno !== preState.fingerprint.dirIno;
                  } else if (
                    !fingerprintsMatch(
                      preState.fingerprint,
                      postState.fingerprint,
                    )
                  ) {
                    mutatedDuringScan = true;
                    dirReplacedDuringScan =
                      preState.fingerprint.dirDev !==
                        postState.fingerprint.dirDev ||
                      preState.fingerprint.dirIno !==
                        postState.fingerprint.dirIno;
                  } else if (
                    this.watchDirectory === undefined &&
                    (postState.fingerprint.dirMtimeMs !== preDirMtimeMs ||
                      postState.fingerprint.dirCtimeMs !== preDirCtimeMs)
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
              if (mutatedDuringScan) {
                this.parkOrCloseWatcher(
                  key,
                  current,
                  !dirReplacedDuringScan &&
                    current.watcher !== undefined &&
                    this.isSlotWatcherSameDir(current.watcher),
                );
              } else {
                const watcherMatchesDir =
                  watchDir !== undefined &&
                  current.watcher?.dir === watchDir &&
                  (!this.enableDirectoryFingerprint ||
                    (dirFingerprint !== undefined &&
                      current.watcher.dirDev === dirFingerprint.dirDev &&
                      current.watcher.dirIno === dirFingerprint.dirIno));
                if (
                  current.watcher !== undefined &&
                  this.enableDirectoryFingerprint &&
                  dirFingerprint !== undefined &&
                  !watcherMatchesDir
                ) {
                  this.closeWatcher(current);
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
                this.installValue(
                  key,
                  current,
                  snapshot,
                  effectiveTtlMs,
                  dirFingerprint !== undefined || dirIdentity !== undefined
                    ? watchDir
                    : undefined,
                  dirFingerprint,
                  dirIdentity,
                );
              }
            } else if (queuedFollowUp !== undefined) {
              queuedFollowUp.run();
            } else if (current.value === undefined) {
              const keepWatcher =
                !controller.signal.aborted &&
                snapshot.sessions.length <= this.maxRetainedSummaries &&
                current.generation !== generation &&
                current.watcher !== undefined &&
                this.isSlotWatcherSameDir(current.watcher);
              this.parkOrCloseWatcher(key, current, keepWatcher);
            }
          }
          return snapshot;
        },
        (error: unknown) => {
          load.settled = true;
          const current = this.slots.get(key);
          if (current === slot && current.inFlight === load) {
            current.inFlight = undefined;
            const queuedFollowUp = current.queuedFollowUp;
            if (queuedFollowUp !== undefined) {
              queuedFollowUp.run();
            } else {
              const keepWatcher =
                current.watcher !== undefined &&
                this.isSlotWatcherSameDir(current.watcher);
              this.parkOrCloseWatcher(key, current, keepWatcher);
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
            this.startScan(key, slot, entry.loader, entry.watchDir, Date.now());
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
          this.parkOrCloseWatcher(
            key,
            slot,
            slot.watcher !== undefined &&
              this.isSlotWatcherSameDir(slot.watcher),
          );
        }
      }
    });
  }

  invalidate(scope: PersistedSessionListScope): void {
    const key = this.key(scope);
    const slot = this.slots.get(key);
    if (!slot) return;
    const keepWatcher =
      slot.watcher !== undefined && this.isSlotWatcherSameDir(slot.watcher);
    this.invalidateSlot(key, slot, keepWatcher);
  }

  clear(): void {
    const clearError = new DOMException(
      'Session list cache cleared',
      'AbortError',
    );
    for (const slot of this.slots.values()) {
      if (slot.value) clearTimeout(slot.value.expiryTimer);
      slot.queuedFollowUp?.cancel(clearError);
      this.closeWatcher(slot);
    }
    this.slots.clear();
    this.retainedSummaries = 0;
  }

  private isSlotWatcherSameDir(watcher: SlotWatcher): boolean {
    if (!this.enableDirectoryFingerprint) return true;
    return (
      watcher.dirDev !== undefined &&
      watcher.dirIno !== undefined &&
      isDirectorySameInode(watcher.dir, watcher.dirDev, watcher.dirIno)
    );
  }

  private canReuseSlotWatcher(
    slot: CacheSlot,
    watchDir: string | undefined,
  ): boolean {
    const watcher = slot.watcher;
    if (
      !watcher ||
      !watchDir ||
      this.watchedTtlMs <= this.ttlMs ||
      watcher.dir !== watchDir
    ) {
      return false;
    }
    return this.isSlotWatcherSameDir(watcher);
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

  private invalidateSlot(
    key: string,
    slot: CacheSlot,
    keepWatcher: boolean,
  ): void {
    slot.generation += 1;
    this.removeValue(slot);
    if (!keepWatcher) {
      this.closeWatcher(slot);
    }
    if (slot.inFlight === undefined) {
      this.parkOrCloseWatcher(key, slot, keepWatcher);
    }
  }

  private ensureWatcher(key: string, slot: CacheSlot, dir: string): void {
    const watchDirectory = this.watchDirectory;
    if (!watchDirectory) return;
    if (this.canReuseSlotWatcher(slot, dir)) {
      this.clearWatcherIdleTimer(slot.watcher);
      return;
    }
    this.closeWatcher(slot);
    let dirDev: number | undefined;
    let dirIno: number | undefined;
    if (this.enableDirectoryFingerprint) {
      try {
        const st = fs.statSync(dir);
        if (!st.isDirectory()) return;
        dirDev = st.dev;
        dirIno = st.ino;
      } catch {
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
          const keepWatcher = this.enableDirectoryFingerprint
            ? this.isSlotWatcherSameDir(watcherEntry)
            : !mayBeDirEvent;
          this.invalidateSlot(key, slot, keepWatcher);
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
    const elapsed = Math.max(0, Date.now() - value.completedAt);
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

  private isInFlightDirectoryStillFresh(
    load: InFlightLoad,
    requestedWatchDir: string | undefined,
    now: number,
  ): InFlightDirectoryFreshness {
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
      return load.watchDir !== undefined && isExistingDirectory(load.watchDir)
        ? 'dir_replaced'
        : 'fresh';
    }
    if (load.dirStartKind === 'stat_failed') {
      if (load.watchDir === undefined) return 'content_changed';
      const probe = captureCatalogDirState(
        load.watchDir,
        this.shouldInvalidateFilename,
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
        return 'dir_clock_only';
      }
      return 'content_changed';
    }
    const freshness = this.checkTrackedDirectoryFreshness(load, now);
    if (freshness !== 'fresh') return freshness;
    if (
      this.watchDirectory === undefined &&
      load.dirFingerprint !== undefined &&
      load.startDirMtimeMs !== undefined &&
      load.startDirCtimeMs !== undefined &&
      (load.dirFingerprint.dirMtimeMs !== load.startDirMtimeMs ||
        load.dirFingerprint.dirCtimeMs !== load.startDirCtimeMs)
    ) {
      return 'dir_clock_only';
    }
    return 'fresh';
  }

  private isCachedDirectoryStillFresh(
    value: CachedSnapshot,
    now: number,
  ): DirectoryFreshness {
    return this.checkTrackedDirectoryFreshness(value, now);
  }

  private checkTrackedDirectoryFreshness(
    target: {
      watchDir?: string;
      dirIdentity?: CatalogDirIdentity;
      dirFingerprint?: CatalogDirFingerprint;
      lastVerifiedAt: number;
    },
    now: number,
  ): DirectoryFreshness {
    if (!target.watchDir) return 'fresh';
    if (!target.dirFingerprint) {
      if (
        target.dirIdentity &&
        !isDirectorySameInode(
          target.watchDir,
          target.dirIdentity.dirDev,
          target.dirIdentity.dirIno,
        )
      ) {
        return 'dir_replaced';
      }
      return 'fresh';
    }
    if (
      now < target.lastVerifiedAt ||
      now - target.lastVerifiedAt >= this.ttlMs
    ) {
      if (
        !isDirectorySameInode(
          target.watchDir,
          target.dirFingerprint.dirDev,
          target.dirFingerprint.dirIno,
        )
      ) {
        return 'dir_replaced';
      }
      const nextState = captureCatalogDirState(
        target.watchDir,
        this.shouldInvalidateFilename,
      );
      if (nextState.kind !== 'fingerprinted') {
        return nextState.kind === 'missing' ||
          nextState.identity.dirDev !== target.dirFingerprint.dirDev ||
          nextState.identity.dirIno !== target.dirFingerprint.dirIno
          ? 'dir_replaced'
          : 'content_changed';
      }
      const next = nextState.fingerprint;
      if (
        next.dirDev !== target.dirFingerprint.dirDev ||
        next.dirIno !== target.dirFingerprint.dirIno
      ) {
        return 'dir_replaced';
      }
      if (!fingerprintsMatch(target.dirFingerprint, next)) {
        return 'content_changed';
      }
      target.dirFingerprint = next;
      target.lastVerifiedAt = now;
      return 'fresh';
    }
    return checkCatalogDirEntriesFresh(
      target.watchDir,
      target.dirFingerprint,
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
    dirIdentity?: CatalogDirIdentity,
  ): void {
    this.clearWatcherIdleTimer(slot.watcher);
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
      ...(dirIdentity !== undefined ? { dirIdentity } : {}),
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
        const keepWatcher =
          current.watcher !== undefined &&
          this.isSlotWatcherSameDir(current.watcher);
        this.parkOrCloseWatcher(key, current, keepWatcher);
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
