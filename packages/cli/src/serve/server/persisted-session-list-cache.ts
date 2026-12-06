/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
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

const FINGERPRINT_STAT_CONCURRENCY = 16;
const COARSE_FS_CLOCK_TICK_MS = 50;

interface CatalogDirFileStamp {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
}

interface CatalogDirFingerprint {
  dirDev: number;
  dirIno: number;
  dirMtimeMs: number;
  dirCtimeMs: number;
  /**
   * True once directory mtime/ctime have been observed strictly older than the
   * coarse filesystem clock tick with verified entries. While true and the
   * directory clock has not moved, a single async `stat(dir)` proves no entry
   * was created, deleted, renamed, or atomically replaced.
   */
  clockTickSettled: boolean;
  relevantFiles: ReadonlyMap<string, CatalogDirFileStamp>;
}

async function captureCatalogDirFingerprintAsync(
  dir: string,
  shouldInvalidateFilename: (filename: string | null) => boolean,
  signal?: AbortSignal,
): Promise<CatalogDirFingerprint | undefined> {
  signal?.throwIfAborted();
  const statStartedAt = Date.now();
  let dirStat: fs.Stats;
  let names: string[];
  try {
    dirStat = await fsPromises.stat(dir);
    if (!dirStat.isDirectory()) return undefined;
    signal?.throwIfAborted();
    names = await fsPromises.readdir(dir);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
  signal?.throwIfAborted();

  const relevantNames: string[] = [];
  for (const name of names) {
    if (shouldInvalidateFilename(name)) {
      relevantNames.push(name);
    }
  }

  const relevantFiles = new Map<string, CatalogDirFileStamp>();
  let nextIndex = 0;
  let failed = false;
  const workerCount = Math.min(
    FINGERPRINT_STAT_CONCURRENCY,
    relevantNames.length,
  );
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!failed && !signal?.aborted) {
        const index = nextIndex++;
        if (index >= relevantNames.length) return;
        const name = relevantNames[index]!;
        try {
          const st = await fsPromises.lstat(path.join(dir, name));
          if (failed || signal?.aborted) return;
          relevantFiles.set(name, {
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            mode: st.mode,
          });
        } catch {
          if (!signal?.aborted) failed = true;
          return;
        }
      }
    }),
  );
  signal?.throwIfAborted();
  if (failed) return undefined;

  return {
    dirDev: dirStat.dev,
    dirIno: dirStat.ino,
    dirMtimeMs: dirStat.mtimeMs,
    dirCtimeMs: dirStat.ctimeMs,
    clockTickSettled:
      statStartedAt - dirStat.mtimeMs >= COARSE_FS_CLOCK_TICK_MS &&
      statStartedAt - dirStat.ctimeMs >= COARSE_FS_CLOCK_TICK_MS,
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
      stampA.ctimeMs !== stampB.ctimeMs ||
      stampA.mode !== stampB.mode
    ) {
      return false;
    }
  }
  return true;
}

type DirectoryFreshness = 'fresh' | 'content_changed' | 'dir_replaced';

async function isDirectorySameInodeAsync(
  dir: string,
  dev: number,
  ino: number,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    const st = await fsPromises.stat(dir);
    signal?.throwIfAborted();
    return st.isDirectory() && st.dev === dev && st.ino === ino;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

/**
 * Asynchronous directory freshness check that runs off the Node.js main thread
 * to catch external creates, deletes, renames, atomic replaces, in-place
 * appends (when `forceFullStat` is true), and directory self-renames even when
 * `fs.watch(dir)` is silent or two writes land within the same coarse kernel
 * filesystem clock tick (~4ms on Linux), while ignoring non-catalog sidecar
 * updates (such as atomic `.artifacts.json` writes or new `.ledger.jsonl` files).
 */
async function verifyCatalogDirFreshAsync(
  dir: string,
  fp: CatalogDirFingerprint,
  shouldInvalidateFilename: (filename: string | null) => boolean,
  forceFullStat: boolean,
  signal?: AbortSignal,
): Promise<DirectoryFreshness> {
  signal?.throwIfAborted();
  const checkStartedAt = Date.now();
  let dirStat: fs.Stats;
  try {
    dirStat = await fsPromises.stat(dir);
  } catch {
    signal?.throwIfAborted();
    return 'dir_replaced';
  }
  signal?.throwIfAborted();
  if (
    !dirStat.isDirectory() ||
    dirStat.dev !== fp.dirDev ||
    dirStat.ino !== fp.dirIno
  ) {
    return 'dir_replaced';
  }

  const dirClockChanged =
    dirStat.mtimeMs !== fp.dirMtimeMs || dirStat.ctimeMs !== fp.dirCtimeMs;
  if (!forceFullStat && !dirClockChanged && fp.clockTickSettled) {
    return 'fresh';
  }

  let names: string[];
  try {
    names = await fsPromises.readdir(dir);
  } catch {
    signal?.throwIfAborted();
    return 'dir_replaced';
  }
  signal?.throwIfAborted();

  let relevantCount = 0;
  for (const name of names) {
    if (!shouldInvalidateFilename(name)) continue;
    if (!fp.relevantFiles.has(name)) return 'content_changed';
    relevantCount += 1;
  }
  if (relevantCount !== fp.relevantFiles.size) return 'content_changed';

  const entries = [...fp.relevantFiles.entries()];
  let nextIndex = 0;
  let changed = false;
  const workerCount = Math.min(FINGERPRINT_STAT_CONCURRENCY, entries.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!changed && !signal?.aborted) {
        const index = nextIndex++;
        if (index >= entries.length) return;
        const [name, prev] = entries[index]!;
        try {
          const st = await fsPromises.lstat(path.join(dir, name));
          if (
            st.ino !== prev.ino ||
            st.size !== prev.size ||
            st.mtimeMs !== prev.mtimeMs ||
            st.ctimeMs !== prev.ctimeMs ||
            st.mode !== prev.mode
          ) {
            changed = true;
            return;
          }
        } catch {
          if (!signal?.aborted) changed = true;
          return;
        }
      }
    }),
  );
  signal?.throwIfAborted();
  if (changed) {
    return (await isDirectorySameInodeAsync(dir, fp.dirDev, fp.dirIno, signal))
      ? 'content_changed'
      : 'dir_replaced';
  }

  fp.dirMtimeMs = dirStat.mtimeMs;
  fp.dirCtimeMs = dirStat.ctimeMs;
  fp.clockTickSettled =
    checkStartedAt - dirStat.mtimeMs >= COARSE_FS_CLOCK_TICK_MS &&
    checkStartedAt - dirStat.ctimeMs >= COARSE_FS_CLOCK_TICK_MS;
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
}

interface RevalidationOutcome {
  freshness: DirectoryFreshness;
  fullVerified: boolean;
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

interface CacheSlot {
  generation: number;
  value?: CachedSnapshot;
  inFlight?: InFlightLoad;
  revalidation?: InFlightRevalidation;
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

  async lookup(
    scope: PersistedSessionListScope,
    loader: (signal: AbortSignal) => Promise<PersistedSessionListSnapshot>,
    options: { signal?: AbortSignal; watchDir?: string } = {},
  ): Promise<PersistedSessionListLookup> {
    options.signal?.throwIfAborted();
    const key = this.key(scope);

    while (true) {
      options.signal?.throwIfAborted();
      let slot = this.slots.get(key);
      if (!slot) {
        slot = { generation: 0 };
        this.slots.set(key, slot);
      }

      const now = Date.now();
      if (slot.value) {
        const value = slot.value;
        const generation = slot.generation;
        const cacheAgeMs = Math.max(0, now - value.completedAt);
        if (cacheAgeMs >= value.ttlMs) {
          this.removeValue(slot);
          if (slot.inFlight === undefined) {
            const keepWatcher =
              options.watchDir !== undefined &&
              slot.watcher?.dir === options.watchDir &&
              this.watchedTtlMs > this.ttlMs;
            if (!keepWatcher) {
              this.closeWatcher(slot);
            }
          }
        } else if (!value.watchDir || !value.dirFingerprint) {
          const snapshot = value.snapshot;
          return {
            status: 'cache_hit',
            promise: Promise.resolve().then(() => {
              options.signal?.throwIfAborted();
              return snapshot;
            }),
            cacheAgeMs,
          };
        } else {
          const forceFullStat =
            now < value.lastVerifiedAt ||
            now - value.lastVerifiedAt >= this.ttlMs;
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
            if (
              slot.inFlight === undefined &&
              !(
                options.watchDir !== undefined &&
                slot.watcher?.dir === options.watchDir &&
                this.watchedTtlMs > this.ttlMs
              )
            ) {
              this.closeWatcher(slot);
            }
          } else if (slot.value === value) {
            this.removeValue(slot);
            if (slot.inFlight === undefined) {
              const keepWatcher =
                outcome.freshness !== 'dir_replaced' &&
                options.watchDir !== undefined &&
                slot.watcher?.dir === options.watchDir &&
                this.watchedTtlMs > this.ttlMs;
              if (!keepWatcher) {
                this.closeWatcher(slot);
              }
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
      this.clearWatcherIdleTimer(slot.watcher);
      let preFingerprint: CatalogDirFingerprint | undefined;
      const managed = Promise.resolve()
        .then(async () => {
          controller.signal.throwIfAborted();
          if (this.slots.get(key) === slot && slot.generation === generation) {
            if (watchDir && this.watchedTtlMs > this.ttlMs) {
              await this.ensureWatcherAsync(
                key,
                slot,
                watchDir,
                generation,
                controller.signal,
              );
              controller.signal.throwIfAborted();
              if (
                this.enableDirectoryFingerprint &&
                slot.watcher !== undefined &&
                this.slots.get(key) === slot &&
                slot.generation === generation
              ) {
                preFingerprint = await captureCatalogDirFingerprintAsync(
                  watchDir,
                  this.shouldInvalidateFilename,
                  controller.signal,
                );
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
              const needsPostFingerprint =
                current.generation === generation &&
                !controller.signal.aborted &&
                watchDir !== undefined &&
                this.enableDirectoryFingerprint &&
                preFingerprint !== undefined;
              let postFingerprint: CatalogDirFingerprint | undefined;
              let postWatcherSameDir: boolean | undefined;
              if (needsPostFingerprint) {
                postFingerprint = await captureCatalogDirFingerprintAsync(
                  watchDir,
                  this.shouldInvalidateFilename,
                  controller.signal,
                );
                if (postFingerprint === undefined && current.watcher) {
                  postWatcherSameDir = await this.isSlotWatcherSameDirAsync(
                    current.watcher,
                    controller.signal,
                  );
                }
              }
              load.settled = true;
              const settledSlot = this.slots.get(key);
              if (settledSlot === slot && settledSlot.inFlight === load) {
                settledSlot.inFlight = undefined;
                if (
                  settledSlot.generation === generation &&
                  !controller.signal.aborted &&
                  snapshot.sessions.length <= this.maxRetainedSummaries
                ) {
                  let dirFingerprint: CatalogDirFingerprint | undefined;
                  let mutatedDuringScan = false;
                  let dirReplacedDuringScan = false;
                  if (needsPostFingerprint && preFingerprint !== undefined) {
                    if (postFingerprint === undefined) {
                      mutatedDuringScan = true;
                      dirReplacedDuringScan =
                        settledSlot.watcher === undefined ||
                        postWatcherSameDir !== true;
                    } else if (
                      !fingerprintsMatch(preFingerprint, postFingerprint)
                    ) {
                      mutatedDuringScan = true;
                      dirReplacedDuringScan =
                        preFingerprint.dirDev !== postFingerprint.dirDev ||
                        preFingerprint.dirIno !== postFingerprint.dirIno;
                    } else {
                      dirFingerprint = postFingerprint;
                    }
                  }
                  if (mutatedDuringScan) {
                    await this.parkOrCloseWatcherAfterInodeCheckAsync(
                      key,
                      settledSlot,
                      !dirReplacedDuringScan &&
                        settledSlot.watcher !== undefined,
                      postWatcherSameDir,
                    );
                  } else {
                    const watcherMatchesDir =
                      watchDir !== undefined &&
                      settledSlot.watcher?.dir === watchDir &&
                      (!this.enableDirectoryFingerprint ||
                        (dirFingerprint !== undefined &&
                          settledSlot.watcher.dirDev ===
                            dirFingerprint.dirDev &&
                          settledSlot.watcher.dirIno ===
                            dirFingerprint.dirIno));
                    if (
                      settledSlot.watcher !== undefined &&
                      this.enableDirectoryFingerprint &&
                      dirFingerprint !== undefined &&
                      !watcherMatchesDir
                    ) {
                      this.closeWatcher(settledSlot);
                    }
                    const effectiveTtlMs = watcherMatchesDir
                      ? this.watchedTtlMs
                      : this.ttlMs;
                    this.installValue(
                      key,
                      settledSlot,
                      snapshot,
                      effectiveTtlMs,
                      dirFingerprint !== undefined ? watchDir : undefined,
                      dirFingerprint,
                    );
                  }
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
            return snapshot;
          },
          async (error: unknown) => {
            load.settled = true;
            const current = this.slots.get(key);
            if (current === slot && current.inFlight === load) {
              current.inFlight = undefined;
              await this.parkOrCloseWatcherAfterInodeCheckAsync(
                key,
                current,
                current.watcher !== undefined,
              );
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
  }

  invalidate(scope: PersistedSessionListScope): void {
    const key = this.key(scope);
    const slot = this.slots.get(key);
    if (!slot) return;
    this.invalidateSlot(key, slot, slot.watcher !== undefined);
  }

  clear(): void {
    for (const slot of this.slots.values()) {
      this.abortRevalidationAsInvalidated(slot);
      if (slot.value) clearTimeout(slot.value.expiryTimer);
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
          const freshness = await verifyCatalogDirFreshAsync(
            value.watchDir!,
            value.dirFingerprint!,
            this.shouldInvalidateFilename,
            forceFullStat,
            controller.signal,
          );
          if (
            freshness === 'fresh' &&
            forceFullStat &&
            this.slots.get(key) === slot &&
            slot.value === value &&
            slot.generation === generation
          ) {
            value.lastVerifiedAt = now;
          }
          return { freshness, fullVerified: forceFullStat };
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
    return waitForSessionListLoad(revalidation, signal, () => {
      if (slot.revalidation === revalidation) {
        slot.revalidation = undefined;
      }
    });
  }

  private abortRevalidationAsInvalidated(slot: CacheSlot): void {
    const revalidation = slot.revalidation;
    if (!revalidation) return;
    revalidation.invalidated = true;
    slot.revalidation = undefined;
    if (!revalidation.settled && !revalidation.controller.signal.aborted) {
      revalidation.controller.abort(
        new DOMException('Catalog cache invalidated', 'AbortError'),
      );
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

  private async canReuseSlotWatcherAsync(
    slot: CacheSlot,
    watchDir: string | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const watcher = slot.watcher;
    if (
      !watcher ||
      !watchDir ||
      this.watchedTtlMs <= this.ttlMs ||
      watcher.dir !== watchDir
    ) {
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
      slot.inFlight !== undefined
    ) {
      return;
    }
    const idleTimer = setTimeout(() => {
      const current = this.slots.get(key);
      if (
        current !== slot ||
        current.watcher !== watcher ||
        current.value !== undefined ||
        current.inFlight !== undefined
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
    precomputedSameDir?: boolean,
  ): Promise<void> {
    if (slot.value !== undefined || slot.inFlight !== undefined) return;
    const watcher = slot.watcher;
    if (!canKeep || watcher === undefined) {
      this.parkOrCloseWatcher(key, slot, false);
      return;
    }
    const sameDir =
      precomputedSameDir ?? (await this.isSlotWatcherSameDirAsync(watcher));
    const current = this.slots.get(key);
    if (
      current !== slot ||
      current.watcher !== watcher ||
      current.value !== undefined ||
      current.inFlight !== undefined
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
    if (slot.value !== undefined || slot.inFlight !== undefined) return;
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
      if (current.value === undefined && current.inFlight === undefined) {
        this.slots.delete(key);
      }
    });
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

  private async ensureWatcherAsync(
    key: string,
    slot: CacheSlot,
    dir: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<void> {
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
            this.invalidateSlot(key, slot, false);
            return;
          }
          if (this.slots.get(key) !== slot || slot.watcher !== watcherEntry) {
            return;
          }
          const mayBeDirEvent =
            filename === null || filename === '' || filename === dirBasename;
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

  private downgradeWatchedSlotToShortTtl(key: string, slot: CacheSlot): void {
    this.closeWatcher(slot);
    const value = slot.value;
    if (!value) {
      if (slot.inFlight === undefined) this.slots.delete(key);
      return;
    }
    if (value.ttlMs <= this.ttlMs) return;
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
      if (current.inFlight === undefined) {
        this.closeWatcher(current);
        this.slots.delete(key);
      }
    }, delayMs);
    if (typeof expiryTimer.unref === 'function') expiryTimer.unref();
    return expiryTimer;
  }

  private installValue(
    key: string,
    slot: CacheSlot,
    snapshot: PersistedSessionListSnapshot,
    effectiveTtlMs: number,
    watchDir?: string,
    dirFingerprint?: CatalogDirFingerprint,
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
    this.abortRevalidationAsInvalidated(slot);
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
