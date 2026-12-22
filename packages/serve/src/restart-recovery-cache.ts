/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { runWithConcurrency } from './concurrency.js';
import {
  readRestartRecoveryDetails,
  type RestartRecoveryItem,
} from './restart-recovery-scan.js';
import {
  waitForSessionListLoad,
  type SessionListLoad,
} from './server/persisted-session-list-cache.js';

const LEDGER_STAT_CONCURRENCY = 16;
const PROMPT_LEDGER_SUFFIX = '.ledger.jsonl';
const PROMPT_LEDGER_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.ledger\.jsonl$/;

export const RESTART_RECOVERY_COARSE_FS_CLOCK_TICK_MS = 50;
export const RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY = 64;
/** Backoff between retries of a ledger whose tail read keeps yielding nothing. */
const RETRY_BACKOFF_MS = 5_000;

const DEFAULT_WATCHED_TTL_MS = 30_000;
const DEFAULT_UNWATCHED_TTL_MS = 2_000;
const DEFAULT_MAX_CACHED_DIRS = 256;
const DEFAULT_MAX_TOTAL_LEDGERS = 50_000;

export interface RestartRecoveryWatcher {
  close(): void;
}

export type WatchRecoveryDirectory = (
  dir: string,
  onEvent: (filename: string | null) => void,
  onError: () => void,
) => RestartRecoveryWatcher;

export interface RestartRecoveryCacheOptions {
  /** Defense-in-depth TTL while a healthy directory watcher is attached. */
  watchedTtlMs?: number;
  /** Short fail-closed TTL when no directory watcher is active (e.g. macOS). */
  unwatchedTtlMs?: number;
  /** Maximum cached chats directories (LRU-evicted). */
  maxCachedDirs?: number;
  /** Maximum total ledger index entries retained across all cached directories. */
  maxTotalLedgers?: number;
  /**
   * Optional directory watcher seam. Defaults to non-persistent `fs.watch` on
   * non-darwin platforms and `null` (unwatched) on darwin to avoid FSEvents
   * `FSWatcher.close()` main-thread stalls. Pass `null` to force unwatched mode.
   */
  watchDirectory?: WatchRecoveryDirectory | null;
  /** Clock override for deterministic testing. */
  now?: () => number;
}

export type RestartRecoveryScanService = Pick<
  SessionService,
  | 'getChatsDirForArchiveState'
  | 'getPromptLedgerPath'
  | 'listPromptLedgerSessionIds'
>;

export interface RestartRecoveryCacheScanInput {
  sessionService: RestartRecoveryScanService;
  sinceMs: number;
  signal?: AbortSignal;
}

type CachedLedgerState =
  | {
      readonly kind: 'interrupted';
      readonly interruption: string;
      readonly lastActivityAt: string;
      readonly newestAt: number;
      readonly autoContinueCircuitBroken?: boolean;
      readonly unplannedRecoveryCount?: number;
    }
  | { readonly kind: 'settled' }
  | { readonly kind: 'missing' };

interface CachedLedgerEntry {
  readonly sessionId: string;
  readonly isFile: boolean;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  /**
   * Window-independent verdict (`readRestartRecoveryState` with `sinceMs`
   * omitted). Populated when `isFile` and `mtimeMs >= slot.cachedSinceMs`.
   */
  readonly state?: CachedLedgerState;
}

type LedgerInspectOutcome =
  | {
      readonly kind: 'entry';
      readonly entry: CachedLedgerEntry;
      readonly hot: boolean;
      /**
       * A non-empty ledger whose tail read produced no usable evidence. The
       * reader collapses read failures (EMFILE, EIO, EACCES) into the same
       * `missing` verdict as genuinely unreadable content, so the verdict must
       * not be cached: retry it on the next scan instead of durably hiding a
       * session that is still `in_flight`.
       */
      readonly retry: boolean;
    }
  | { readonly kind: 'missing' }
  | { readonly kind: 'transient_error' };

interface MissingDirSlot {
  readonly kind: 'missing';
  readonly chatsDir: string;
  readonly completedAt: number;
  expired: boolean;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

interface PopulatedDirSlot {
  readonly kind: 'populated';
  readonly chatsDir: string;
  readonly dirDev: number;
  readonly dirIno: number;
  dirMtimeMs: number;
  dirCtimeMs: number;
  lastDirMutationAt: number;
  clockTickSettled: boolean;
  pendingDirReconcile: boolean;
  completedAt: number;
  cachedSinceMs: number;
  accountedLedgerCount: number;
  readonly ledgersById: Map<string, CachedLedgerEntry>;
  readonly interruptedIds: Set<string>;
  readonly hotSessionIds: Set<string>;
  sessionIdsByMtimeDesc: string[];
  mtimeIndexDirty: boolean;
  readonly dirtySessionIds: Set<string>;
  /**
   * Ledgers whose tail read produced no evidence. Kept apart from the dirty set
   * so a permanently unreadable file neither trips the incremental-dirty cap nor
   * costs the warm path on every request; retried on a bounded cadence.
   */
  readonly retryDeadlines: Map<string, number>;
  fullRescanRequired: boolean;
  watcher?: RestartRecoveryWatcher;
  watcherHealthy: boolean;
  expired: boolean;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

type RecoveryDirSlot = MissingDirSlot | PopulatedDirSlot;

interface InterruptedSnapshotEntry {
  readonly sessionId: string;
  readonly mtimeMs: number;
  readonly newestAt: number;
  readonly lastActivityAt: string;
  readonly interruption: string;
  readonly autoContinueCircuitBroken?: boolean;
  readonly unplannedRecoveryCount?: number;
}

interface InFlightScanOutcome {
  readonly interrupted: readonly InterruptedSnapshotEntry[];
  readonly coveredSinceMs: number;
  readonly mutatedDuringScan: boolean;
}

interface InFlightRecoveryScan extends SessionListLoad<InFlightScanOutcome> {
  readonly dirtySessionIds: Set<string>;
  fullRescanRequired: boolean;
  watcherErrored: boolean;
}

type DirStatResult =
  | {
      readonly kind: 'dir';
      readonly dev: number;
      readonly ino: number;
      readonly mtimeMs: number;
      readonly ctimeMs: number;
    }
  | { readonly kind: 'missing' }
  | { readonly kind: 'other' };

const activeCaches = new Set<RestartRecoveryCache>();

/**
 * Synchronously notifies active restart-recovery caches that a prompt ledger
 * file was written by this daemon so the next scan refreshes only that session.
 */
export function notifyRestartRecoveryLedgerChanged(ledgerPath: string): void {
  for (const cache of activeCaches) {
    cache.notifyLedgerChanged(ledgerPath);
  }
}

function defaultWatchDirectory(
  dir: string,
  onEvent: (filename: string | null) => void,
  onError: () => void,
): RestartRecoveryWatcher {
  const watcher = fs.watch(dir, { persistent: false }, (_eventType, name) => {
    onEvent(typeof name === 'string' ? name : null);
  });
  watcher.on('error', onError);
  return watcher;
}

function extractLedgerSessionId(filename: string | null): string | undefined {
  if (!filename || !PROMPT_LEDGER_FILE_PATTERN.test(filename)) {
    return undefined;
  }
  return filename.slice(0, -PROMPT_LEDGER_SUFFIX.length);
}

function compareSessionIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isTimestampSettled(
  now: number,
  timestampMs: number,
  coarseClockTickMs: number,
): boolean {
  return now - timestampMs >= coarseClockTickMs;
}

function isDirClockSettled(
  now: number,
  mtimeMs: number,
  ctimeMs: number,
  coarseClockTickMs: number,
): boolean {
  return (
    isTimestampSettled(now, mtimeMs, coarseClockTickMs) &&
    isTimestampSettled(now, ctimeMs, coarseClockTickMs)
  );
}

/** The four fields that decide whether a cached ledger fact still describes the file. */
interface LedgerIdentity {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

function hasDueRetry(
  deadlines: ReadonlyMap<string, number>,
  now: number,
): boolean {
  for (const deadline of deadlines.values()) {
    if (deadline <= now) return true;
  }
  return false;
}

function hasSameLedgerIdentity(a: LedgerIdentity, b: LedgerIdentity): boolean {
  return (
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

/**
 * Keep an armed backoff across an expiry reinstall only for a ledger that
 * still has no verdict — one this scan did not read because it falls outside
 * the window, or one whose re-read produced no evidence. An unchanged identity
 * is not enough on its own: a transient read failure arms a backoff without
 * touching the file, so a ledger the reinstall read successfully owes no retry.
 * A newly discovered failure retries on the next request.
 */
function carryRetryDeadlines(
  previous: PopulatedDirSlot | undefined,
  ledgersById: ReadonlyMap<string, CachedLedgerEntry>,
  retrySessionIds: ReadonlySet<string>,
): Map<string, number> {
  const deadlines = new Map<string, number>();
  if (previous) {
    for (const [sessionId, deadline] of previous.retryDeadlines) {
      const before = previous.ledgersById.get(sessionId);
      const after = ledgersById.get(sessionId);
      if (
        before !== undefined &&
        after !== undefined &&
        after.state === undefined &&
        hasSameLedgerIdentity(before, after)
      ) {
        deadlines.set(sessionId, deadline);
      }
    }
  }
  for (const sessionId of retrySessionIds) {
    if (!deadlines.has(sessionId)) deadlines.set(sessionId, 0);
  }
  return deadlines;
}

function canReusePreviousLedgerState(
  prev: CachedLedgerEntry | undefined,
  stat: fs.Stats,
  scanStartedAt: number,
  coarseClockTickMs: number,
): prev is CachedLedgerEntry & { readonly state: CachedLedgerState } {
  return (
    prev !== undefined &&
    prev.isFile &&
    prev.state !== undefined &&
    prev.ino !== 0 &&
    hasSameLedgerIdentity(prev, stat) &&
    isDirClockSettled(
      scanStartedAt,
      stat.mtimeMs,
      stat.ctimeMs,
      coarseClockTickMs,
    )
  );
}

async function statDirAsync(
  dir: string,
  signal?: AbortSignal,
): Promise<DirStatResult> {
  signal?.throwIfAborted();
  try {
    const st = await fs.promises.stat(dir);
    signal?.throwIfAborted();
    if (!st.isDirectory()) return { kind: 'other' };
    return {
      kind: 'dir',
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
    };
  } catch (error) {
    signal?.throwIfAborted();
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'other' };
  }
}

async function readWindowIndependentState(
  ledgerPath: string,
  signal?: AbortSignal,
): Promise<CachedLedgerState> {
  const details = await readRestartRecoveryDetails(ledgerPath, signal);
  const { state } = details;
  if (state.kind !== 'interrupted') return state;
  return {
    kind: 'interrupted',
    interruption: state.interruption,
    lastActivityAt: state.lastActivityAt,
    newestAt: Date.parse(state.lastActivityAt),
    ...(details.autoContinueCircuitBroken
      ? {
          autoContinueCircuitBroken: true,
          unplannedRecoveryCount: details.unplannedRecoveryCount,
        }
      : {}),
  };
}

async function inspectLedgerEntry(
  sessionId: string,
  ledgerPath: string,
  readCutoffMs: number,
  startedAt: number,
  coarseClockTickMs: number,
  prevEntry: CachedLedgerEntry | undefined,
  signal?: AbortSignal,
  armedRetryDeadline?: number,
): Promise<LedgerInspectOutcome> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(ledgerPath);
  } catch (error) {
    signal?.throwIfAborted();
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'transient_error' };
  }
  signal?.throwIfAborted();

  const hot = !isTimestampSettled(startedAt, stat.mtimeMs, coarseClockTickMs);
  // An unchanged ledger still inside its retry backoff is not re-read, even by
  // a TTL-expiry full scan: otherwise the unwatched TTL would reopen a
  // permanently unreadable file on every cycle.
  if (
    armedRetryDeadline !== undefined &&
    armedRetryDeadline > startedAt &&
    prevEntry !== undefined &&
    prevEntry.isFile &&
    hasSameLedgerIdentity(prevEntry, stat)
  ) {
    return { kind: 'entry', hot, retry: true, entry: prevEntry };
  }
  if (!stat.isFile()) {
    return {
      kind: 'entry',
      hot,
      retry: false,
      entry: {
        sessionId,
        isFile: false,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      },
    };
  }

  let state: CachedLedgerState | undefined;
  if (stat.mtimeMs >= readCutoffMs) {
    state = canReusePreviousLedgerState(
      prevEntry,
      stat,
      startedAt,
      coarseClockTickMs,
    )
      ? prevEntry.state
      : await readWindowIndependentState(ledgerPath, signal);
  }
  const retry = state?.kind === 'missing' && stat.size > 0;

  return {
    kind: 'entry',
    hot,
    retry,
    entry: {
      sessionId,
      isFile: true,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ...(state !== undefined && !retry ? { state } : {}),
    },
  };
}

function collectInterruptedEntries(
  ledgersById: ReadonlyMap<string, CachedLedgerEntry>,
  interruptedIds: ReadonlySet<string>,
): InterruptedSnapshotEntry[] {
  const entries: InterruptedSnapshotEntry[] = [];
  for (const sessionId of interruptedIds) {
    const entry = ledgersById.get(sessionId);
    if (!entry || !entry.isFile || entry.state?.kind !== 'interrupted') {
      continue;
    }
    entries.push({
      sessionId,
      mtimeMs: entry.mtimeMs,
      newestAt: entry.state.newestAt,
      lastActivityAt: entry.state.lastActivityAt,
      interruption: entry.state.interruption,
      ...(entry.state.autoContinueCircuitBroken
        ? {
            autoContinueCircuitBroken: true,
            ...(entry.state.unplannedRecoveryCount !== undefined
              ? { unplannedRecoveryCount: entry.state.unplannedRecoveryCount }
              : {}),
          }
        : {}),
    });
  }
  return entries;
}

function projectItemsFromEntries(
  entries: readonly InterruptedSnapshotEntry[],
  sinceMs: number,
): RestartRecoveryItem[] {
  const matched = entries.filter(
    (entry) => entry.mtimeMs >= sinceMs && entry.newestAt >= sinceMs,
  );
  matched.sort(
    (left, right) =>
      right.newestAt - left.newestAt ||
      compareSessionIds(left.sessionId, right.sessionId),
  );
  return matched.map(
    ({
      sessionId,
      lastActivityAt,
      interruption,
      autoContinueCircuitBroken,
      unplannedRecoveryCount,
    }) => ({
      sessionId,
      lastActivityAt,
      interruption,
      ...(autoContinueCircuitBroken
        ? {
            autoContinueCircuitBroken: true,
            ...(unplannedRecoveryCount !== undefined
              ? { unplannedRecoveryCount }
              : {}),
          }
        : {}),
    }),
  );
}

/**
 * Per-`chatsDir` mtime-ordered prompt-ledger index and restart-recovery cache.
 *
 * Caches only project-agnostic ledger facts (file metadata and window-independent
 * ledger tail verdicts) so workspace trust, runtime generation, live-active
 * suppression, project ownership, and hidden-source filtering always run fresh
 * against the requesting workspace runtime.
 */
export class RestartRecoveryCache {
  private readonly slots = new Map<string, RecoveryDirSlot>();
  private readonly inFlights = new Map<string, InFlightRecoveryScan>();
  private readonly watchedTtlMs: number;
  private readonly unwatchedTtlMs: number;
  private readonly coarseClockTickMs = RESTART_RECOVERY_COARSE_FS_CLOCK_TICK_MS;
  private readonly maxCachedDirs: number;
  private readonly maxTotalLedgers: number;
  private readonly watchDirectory: WatchRecoveryDirectory | undefined;
  private readonly now: () => number;
  private totalCachedLedgers = 0;
  private closed = false;

  constructor(options: RestartRecoveryCacheOptions = {}) {
    this.unwatchedTtlMs = Math.max(
      0,
      options.unwatchedTtlMs ?? DEFAULT_UNWATCHED_TTL_MS,
    );
    this.watchedTtlMs = Math.max(
      this.unwatchedTtlMs,
      options.watchedTtlMs ?? DEFAULT_WATCHED_TTL_MS,
    );
    this.maxCachedDirs = Math.max(
      1,
      options.maxCachedDirs ?? DEFAULT_MAX_CACHED_DIRS,
    );
    this.maxTotalLedgers = Math.max(
      1,
      options.maxTotalLedgers ?? DEFAULT_MAX_TOTAL_LEDGERS,
    );
    if (options.watchDirectory === null) {
      this.watchDirectory = undefined;
    } else if (options.watchDirectory !== undefined) {
      this.watchDirectory = options.watchDirectory;
    } else {
      // Match PersistedSessionListCache: avoid macOS FSEvents FSWatcher.close()
      // main-thread stalls by staying fingerprint/TTL-backed on darwin.
      this.watchDirectory =
        process.platform === 'darwin' ? undefined : defaultWatchDirectory;
    }
    this.now = options.now ?? (() => Date.now());
  }

  async scan({
    sessionService,
    sinceMs,
    signal,
  }: RestartRecoveryCacheScanInput): Promise<RestartRecoveryItem[]> {
    signal?.throwIfAborted();
    const chatsDir = path.resolve(
      sessionService.getChatsDirForArchiveState('active'),
    );
    if (this.closed) {
      return this.scanUncached(sessionService, sinceMs, signal);
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      signal?.throwIfAborted();

      const existingInFlight = this.inFlights.get(chatsDir);
      if (existingInFlight?.controller.signal.aborted) {
        // The last waiter abandoned this load, so its shared controller is
        // already aborted while the work has not observed it yet. Joining it
        // would hand a still-connected caller that teardown AbortError.
        if (this.inFlights.get(chatsDir) === existingInFlight) {
          this.inFlights.delete(chatsDir);
        }
        // The abandoned flight may still be parked mid-refresh, mutating this
        // slot in place. Drop the slot so the replacement re-reads instead of
        // being served a half-refreshed snapshot; the orphan's later writes
        // land on a detached object and its identity checks discard them.
        const orphanedSlot = this.slots.get(chatsDir);
        if (orphanedSlot) this.deleteSlot(chatsDir, orphanedSlot);
        continue;
      }
      if (existingInFlight) {
        const outcome = await waitForSessionListLoad(existingInFlight, signal);
        signal?.throwIfAborted();
        if (!outcome.mutatedDuringScan && outcome.coveredSinceMs <= sinceMs) {
          return projectItemsFromEntries(outcome.interrupted, sinceMs);
        }
        continue;
      }

      const slot = this.slots.get(chatsDir);
      const now = this.now();

      if (slot?.kind === 'missing') {
        const expired =
          slot.expired ||
          now < slot.completedAt ||
          now - slot.completedAt >= this.watchedTtlMs;
        if (!expired) {
          const dirCheck = await statDirAsync(chatsDir, signal);
          signal?.throwIfAborted();
          if (
            this.slots.get(chatsDir) !== slot ||
            this.inFlights.has(chatsDir)
          ) {
            continue;
          }
          if (dirCheck.kind === 'missing') {
            this.touchSlot(chatsDir, slot);
            return [];
          }
        }
        this.deleteSlot(chatsDir, slot);
      } else if (slot?.kind === 'populated') {
        const ttlMs = slot.watcherHealthy
          ? this.watchedTtlMs
          : this.unwatchedTtlMs;
        const expired =
          slot.expired ||
          now < slot.completedAt ||
          now - slot.completedAt >= ttlMs;

        if (
          !expired &&
          !slot.fullRescanRequired &&
          slot.dirtySessionIds.size <= RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY
        ) {
          const dirCheck = await statDirAsync(chatsDir, signal);
          signal?.throwIfAborted();
          if (
            this.slots.get(chatsDir) !== slot ||
            this.inFlights.has(chatsDir)
          ) {
            continue;
          }
          if (
            dirCheck.kind === 'dir' &&
            dirCheck.dev === slot.dirDev &&
            dirCheck.ino === slot.dirIno
          ) {
            const checkNow = this.now();
            const dirClockChanged =
              dirCheck.mtimeMs !== slot.dirMtimeMs ||
              dirCheck.ctimeMs !== slot.dirCtimeMs;
            const withinCoarseDirWindow =
              !slot.clockTickSettled ||
              checkNow < slot.lastDirMutationAt ||
              checkNow - slot.lastDirMutationAt < this.coarseClockTickMs;
            const needsDirReconcile =
              dirClockChanged ||
              slot.pendingDirReconcile ||
              withinCoarseDirWindow;
            const needsEntryRefresh =
              slot.dirtySessionIds.size > 0 ||
              slot.hotSessionIds.size > 0 ||
              hasDueRetry(slot.retryDeadlines, checkNow);
            const needsWindowWiden = sinceMs < slot.cachedSinceMs;

            if (!needsDirReconcile && !needsEntryRefresh && !needsWindowWiden) {
              this.touchSlot(chatsDir, slot);
              return projectItemsFromEntries(
                collectInterruptedEntries(
                  slot.ledgersById,
                  slot.interruptedIds,
                ),
                sinceMs,
              );
            }

            const refreshed = await this.runIncrementalRefreshSingleFlight(
              chatsDir,
              slot,
              dirCheck,
              sessionService,
              sinceMs,
              needsDirReconcile,
              dirClockChanged,
              signal,
            );
            if (refreshed !== undefined) {
              return projectItemsFromEntries(refreshed.interrupted, sinceMs);
            }
            continue;
          }
          this.deleteSlot(chatsDir, slot);
        } else {
          const prevSlotForReuse =
            expired && !slot.fullRescanRequired ? slot : undefined;
          this.deleteSlot(chatsDir, slot);
          const outcome = await this.runFullScanSingleFlight(
            chatsDir,
            sessionService,
            sinceMs,
            prevSlotForReuse,
            signal,
          );
          return projectItemsFromEntries(outcome.interrupted, sinceMs);
        }
      }

      const outcome = await this.runFullScanSingleFlight(
        chatsDir,
        sessionService,
        sinceMs,
        undefined,
        signal,
      );
      return projectItemsFromEntries(outcome.interrupted, sinceMs);
    }

    return this.scanUncached(sessionService, sinceMs, signal);
  }

  notifyLedgerChanged(ledgerPath: string): void {
    const chatsDir = path.resolve(path.dirname(ledgerPath));
    const sessionId = extractLedgerSessionId(path.basename(ledgerPath));
    if (sessionId === undefined) {
      this.notifyChatsDirChanged(chatsDir);
      return;
    }
    const inFlight = this.inFlights.get(chatsDir);
    if (inFlight) {
      inFlight.dirtySessionIds.add(sessionId);
      if (
        inFlight.dirtySessionIds.size > RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY
      ) {
        inFlight.fullRescanRequired = true;
      }
    }
    const slot = this.slots.get(chatsDir);
    if (!slot) return;
    if (slot.kind === 'missing') {
      this.deleteSlot(chatsDir, slot);
      return;
    }
    slot.dirtySessionIds.add(sessionId);
    if (slot.dirtySessionIds.size > RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY) {
      slot.fullRescanRequired = true;
    }
  }

  private notifyChatsDirChanged(chatsDir: string): void {
    const key = path.resolve(chatsDir);
    const inFlight = this.inFlights.get(key);
    if (inFlight) inFlight.fullRescanRequired = true;
    const slot = this.slots.get(key);
    if (!slot) return;
    if (slot.kind === 'missing') {
      this.deleteSlot(key, slot);
      return;
    }
    slot.fullRescanRequired = true;
  }

  close(): void {
    this.closed = true;
    for (const [key, slot] of [...this.slots.entries()]) {
      this.deleteSlot(key, slot);
    }
    for (const inFlight of this.inFlights.values()) {
      inFlight.fullRescanRequired = true;
    }
    activeCaches.delete(this);
  }

  private syncActiveRegistry(): void {
    if (this.closed || (this.slots.size === 0 && this.inFlights.size === 0)) {
      activeCaches.delete(this);
    } else {
      activeCaches.add(this);
    }
  }

  private touchSlot(chatsDir: string, slot: RecoveryDirSlot): void {
    if (this.slots.get(chatsDir) !== slot) return;
    this.slots.delete(chatsDir);
    this.slots.set(chatsDir, slot);
  }

  private deleteSlot(chatsDir: string, slot: RecoveryDirSlot): void {
    if (slot.expiryTimer !== undefined) {
      clearTimeout(slot.expiryTimer);
      slot.expiryTimer = undefined;
    }
    if (slot.kind === 'populated') this.closeWatcher(slot);
    if (this.slots.get(chatsDir) === slot) {
      this.slots.delete(chatsDir);
      if (slot.kind === 'populated') {
        this.totalCachedLedgers = Math.max(
          0,
          this.totalCachedLedgers - slot.accountedLedgerCount,
        );
        slot.accountedLedgerCount = 0;
      }
    }
    this.syncActiveRegistry();
  }

  private closeWatcher(slot: PopulatedDirSlot): void {
    const watcher = slot.watcher;
    slot.watcher = undefined;
    slot.watcherHealthy = false;
    if (!watcher) return;
    try {
      watcher.close();
    } catch {
      // Best-effort cleanup on an already-closed watcher.
    }
  }

  private downgradeSlotToUnwatched(
    chatsDir: string,
    slot: PopulatedDirSlot,
  ): void {
    this.closeWatcher(slot);
    if (this.slots.get(chatsDir) !== slot) return;
    const elapsed = Math.max(0, this.now() - slot.completedAt);
    if (elapsed >= this.unwatchedTtlMs) {
      this.deleteSlot(chatsDir, slot);
      return;
    }
    if (slot.expiryTimer !== undefined) clearTimeout(slot.expiryTimer);
    slot.expiryTimer = this.scheduleExpiry(
      chatsDir,
      slot,
      Math.max(1, this.unwatchedTtlMs - elapsed),
    );
  }

  private scheduleExpiry(
    chatsDir: string,
    slot: RecoveryDirSlot,
    delayMs: number,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(
      () => {
        if (this.slots.get(chatsDir) !== slot) return;
        // Keep the entries so the next scan can reuse unchanged verdicts as
        // `prevSlotForReuse`; dropping them here would make every request
        // spaced past the TTL pay a full tail re-read. Eviction bounds the map.
        slot.expired = true;
        slot.expiryTimer = undefined;
        if (slot.kind === 'populated') this.closeWatcher(slot);
      },
      Math.max(1, delayMs),
    );
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  private installSlot(chatsDir: string, slot: RecoveryDirSlot): void {
    const existing = this.slots.get(chatsDir);
    if (existing) this.deleteSlot(chatsDir, existing);
    const addedLedgers = slot.kind === 'populated' ? slot.ledgersById.size : 0;
    if (addedLedgers > this.maxTotalLedgers) {
      if (slot.kind === 'populated') this.closeWatcher(slot);
      return;
    }
    while (
      this.slots.size >= this.maxCachedDirs ||
      this.totalCachedLedgers + addedLedgers > this.maxTotalLedgers
    ) {
      const oldestKey = this.slots.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.slots.get(oldestKey);
      if (oldest) this.deleteSlot(oldestKey, oldest);
    }
    const ttlMs =
      slot.kind === 'missing' || slot.watcherHealthy
        ? this.watchedTtlMs
        : this.unwatchedTtlMs;
    if (ttlMs <= 0) {
      if (slot.kind === 'populated') this.closeWatcher(slot);
      return;
    }
    slot.expiryTimer = this.scheduleExpiry(chatsDir, slot, ttlMs);
    this.slots.set(chatsDir, slot);
    if (slot.kind === 'populated') {
      slot.accountedLedgerCount = addedLedgers;
    }
    this.totalCachedLedgers += addedLedgers;
    this.syncActiveRegistry();
  }

  private attachWatcher(
    chatsDir: string,
    inFlight: InFlightRecoveryScan,
    getInstalledSlot: () => PopulatedDirSlot | undefined,
  ): RestartRecoveryWatcher | undefined {
    if (!this.watchDirectory) return undefined;
    const dirBasename = path.basename(chatsDir);
    let watcherHandle: RestartRecoveryWatcher | undefined;
    let revokedBeforeAttach = false;
    try {
      const handle = this.watchDirectory(
        chatsDir,
        (filename) => {
          const isDirLevelEvent =
            filename === null || filename === '' || filename === dirBasename;
          const sessionId = isDirLevelEvent
            ? undefined
            : extractLedgerSessionId(filename);
          if (!isDirLevelEvent && sessionId === undefined) return;
          if (watcherHandle === undefined) {
            revokedBeforeAttach = true;
            inFlight.fullRescanRequired = true;
            return;
          }
          const installed = getInstalledSlot();
          const target =
            installed !== undefined
              ? this.slots.get(chatsDir) === installed &&
                installed.watcher === watcherHandle
                ? installed
                : undefined
              : inFlight;
          if (!target) return;
          if (isDirLevelEvent) {
            target.fullRescanRequired = true;
          } else {
            target.dirtySessionIds.add(sessionId!);
            if (
              target.dirtySessionIds.size >
              RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY
            ) {
              target.fullRescanRequired = true;
            }
          }
        },
        () => {
          if (watcherHandle === undefined) {
            revokedBeforeAttach = true;
            inFlight.watcherErrored = true;
            return;
          }
          const installed = getInstalledSlot();
          if (installed !== undefined) {
            if (
              this.slots.get(chatsDir) === installed &&
              installed.watcher === watcherHandle
            ) {
              this.downgradeSlotToUnwatched(chatsDir, installed);
            }
          } else {
            inFlight.watcherErrored = true;
          }
        },
      );
      if (revokedBeforeAttach || this.closed) {
        try {
          handle.close();
        } catch {
          // Best-effort cleanup if revoked synchronously during registration.
        }
        return undefined;
      }
      watcherHandle = handle;
      return handle;
    } catch {
      return undefined;
    }
  }

  private runSingleFlight(
    chatsDir: string,
    signal: AbortSignal | undefined,
    work: (
      load: InFlightRecoveryScan,
      loadSignal: AbortSignal,
    ) => Promise<InFlightScanOutcome>,
  ): Promise<InFlightScanOutcome> {
    const controller = new AbortController();
    const load: InFlightRecoveryScan = {
      controller,
      waiterCount: 0,
      settled: false,
      dirtySessionIds: new Set<string>(),
      fullRescanRequired: false,
      watcherErrored: false,
      promise: undefined as unknown as Promise<InFlightScanOutcome>,
    };
    this.inFlights.set(chatsDir, load);
    this.syncActiveRegistry();
    load.promise = Promise.resolve()
      .then(() => work(load, controller.signal))
      .finally(() => {
        load.settled = true;
        if (this.inFlights.get(chatsDir) === load) {
          this.inFlights.delete(chatsDir);
        }
        this.syncActiveRegistry();
      });
    void load.promise.catch(() => undefined);
    return waitForSessionListLoad(load, signal);
  }

  private runFullScanSingleFlight(
    chatsDir: string,
    sessionService: RestartRecoveryScanService,
    sinceMs: number,
    prevSlotForReuse: PopulatedDirSlot | undefined,
    signal?: AbortSignal,
  ): Promise<InFlightScanOutcome> {
    return this.runSingleFlight(chatsDir, signal, async (load, loadSignal) => {
      const scanStartedAt = this.now();
      let installedSlot: PopulatedDirSlot | undefined;
      let watcher: RestartRecoveryWatcher | undefined;
      const closeUnusedWatcher = () => {
        const handle = watcher;
        watcher = undefined;
        if (!handle) return;
        try {
          handle.close();
        } catch {
          // Best-effort cleanup on an aborted or uncacheable scan.
        }
      };

      try {
        const preDir = await statDirAsync(chatsDir, loadSignal);
        if (preDir.kind === 'dir') {
          watcher = this.attachWatcher(chatsDir, load, () => installedSlot);
        }
        const sessionIds = await sessionService.listPromptLedgerSessionIds(
          'active',
          loadSignal,
        );
        loadSignal.throwIfAborted();

        if (preDir.kind === 'missing' && sessionIds.length === 0) {
          closeUnusedWatcher();
          const postDir = await statDirAsync(chatsDir, loadSignal);
          if (
            !this.closed &&
            !loadSignal.aborted &&
            !load.fullRescanRequired &&
            postDir.kind === 'missing'
          ) {
            this.installSlot(chatsDir, {
              kind: 'missing',
              chatsDir,
              completedAt: this.now(),
              expired: false,
            });
          }
          return {
            interrupted: [],
            coveredSinceMs: sinceMs,
            mutatedDuringScan:
              load.fullRescanRequired || postDir.kind !== 'missing',
          };
        }

        const sameDirAsPrev =
          prevSlotForReuse !== undefined &&
          preDir.kind === 'dir' &&
          preDir.dev === prevSlotForReuse.dirDev &&
          preDir.ino === prevSlotForReuse.dirIno;

        const ledgersById = new Map<string, CachedLedgerEntry>();
        const interruptedIds = new Set<string>();
        const hotSessionIds = new Set<string>();
        const retrySessionIds = new Set<string>();
        let hasTransientEntryError = false;

        await runWithConcurrency(
          sessionIds,
          LEDGER_STAT_CONCURRENCY,
          async (sessionId) => {
            const prevEntry =
              sameDirAsPrev && !prevSlotForReuse.dirtySessionIds.has(sessionId)
                ? prevSlotForReuse.ledgersById.get(sessionId)
                : undefined;
            const inspected = await inspectLedgerEntry(
              sessionId,
              sessionService.getPromptLedgerPath(sessionId),
              sinceMs,
              scanStartedAt,
              this.coarseClockTickMs,
              prevEntry,
              loadSignal,
              sameDirAsPrev
                ? prevSlotForReuse.retryDeadlines.get(sessionId)
                : undefined,
            );
            if (inspected.kind === 'missing') return;
            if (inspected.kind === 'transient_error') {
              hasTransientEntryError = true;
              return;
            }
            ledgersById.set(sessionId, inspected.entry);
            if (inspected.entry.state?.kind === 'interrupted') {
              interruptedIds.add(sessionId);
            }
            if (inspected.hot) hotSessionIds.add(sessionId);
            if (inspected.retry) retrySessionIds.add(sessionId);
          },
          { signal: loadSignal },
        );

        const postDir = await statDirAsync(chatsDir, loadSignal);
        const dirUnchanged =
          preDir.kind === 'dir' &&
          postDir.kind === 'dir' &&
          preDir.dev === postDir.dev &&
          preDir.ino === postDir.ino;
        const dirClockChangedDuringScan =
          dirUnchanged &&
          (postDir.mtimeMs !== preDir.mtimeMs ||
            postDir.ctimeMs !== preDir.ctimeMs);
        const canInstall =
          !this.closed &&
          !loadSignal.aborted &&
          !load.fullRescanRequired &&
          !hasTransientEntryError &&
          dirUnchanged &&
          ledgersById.size <= this.maxTotalLedgers &&
          load.dirtySessionIds.size <= RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY;

        if (canInstall) {
          const completedAt = this.now();
          const watcherHealthy = watcher !== undefined && !load.watcherErrored;
          if (!watcherHealthy) closeUnusedWatcher();
          const nextSlot: PopulatedDirSlot = {
            kind: 'populated',
            chatsDir,
            dirDev: postDir.dev,
            dirIno: postDir.ino,
            dirMtimeMs: postDir.mtimeMs,
            dirCtimeMs: postDir.ctimeMs,
            lastDirMutationAt: dirClockChangedDuringScan
              ? completedAt
              : Math.max(postDir.mtimeMs, postDir.ctimeMs),
            clockTickSettled:
              !dirClockChangedDuringScan &&
              isDirClockSettled(
                scanStartedAt,
                postDir.mtimeMs,
                postDir.ctimeMs,
                this.coarseClockTickMs,
              ),
            pendingDirReconcile: dirClockChangedDuringScan,
            completedAt,
            cachedSinceMs: sinceMs,
            accountedLedgerCount: 0,
            ledgersById,
            interruptedIds,
            hotSessionIds,
            sessionIdsByMtimeDesc: [],
            mtimeIndexDirty: true,
            dirtySessionIds: new Set(load.dirtySessionIds),
            retryDeadlines: carryRetryDeadlines(
              prevSlotForReuse,
              ledgersById,
              retrySessionIds,
            ),
            fullRescanRequired: false,
            watcher: watcherHealthy ? watcher : undefined,
            watcherHealthy,
            expired: false,
          };
          installedSlot = nextSlot;
          watcher = undefined;
          this.installSlot(chatsDir, nextSlot);
        } else {
          closeUnusedWatcher();
        }

        return {
          interrupted: collectInterruptedEntries(ledgersById, interruptedIds),
          coveredSinceMs: sinceMs,
          mutatedDuringScan:
            !canInstall ||
            dirClockChangedDuringScan ||
            load.dirtySessionIds.size > 0 ||
            retrySessionIds.size > 0,
        };
      } catch (error) {
        closeUnusedWatcher();
        throw error;
      }
    });
  }

  private async runIncrementalRefreshSingleFlight(
    chatsDir: string,
    slot: PopulatedDirSlot,
    dirCheck: Extract<DirStatResult, { kind: 'dir' }>,
    sessionService: RestartRecoveryScanService,
    sinceMs: number,
    needsDirReconcile: boolean,
    dirClockChanged: boolean,
    signal?: AbortSignal,
  ): Promise<InFlightScanOutcome | undefined> {
    let escalatedToFullScan = false;
    const outcome = await this.runSingleFlight(
      chatsDir,
      signal,
      async (load, loadSignal) => {
        try {
          const refreshStartedAt = this.now();
          const toRefresh = new Set<string>();

          if (needsDirReconcile) {
            let names: string[];
            try {
              names = await fs.promises.readdir(chatsDir);
            } catch {
              loadSignal.throwIfAborted();
              escalatedToFullScan = true;
              this.deleteSlot(chatsDir, slot);
              return {
                interrupted: [],
                coveredSinceMs: Number.POSITIVE_INFINITY,
                mutatedDuringScan: true,
              };
            }
            loadSignal.throwIfAborted();
            const currentIds = new Set<string>();
            for (const name of names) {
              const sessionId = extractLedgerSessionId(name);
              if (sessionId === undefined) continue;
              currentIds.add(sessionId);
              if (!slot.ledgersById.has(sessionId)) toRefresh.add(sessionId);
            }
            for (const prevId of slot.ledgersById.keys()) {
              if (!currentIds.has(prevId)) toRefresh.add(prevId);
            }
            slot.dirMtimeMs = dirCheck.mtimeMs;
            slot.dirCtimeMs = dirCheck.ctimeMs;
            slot.pendingDirReconcile = false;
            if (dirClockChanged) {
              slot.lastDirMutationAt = refreshStartedAt;
              slot.clockTickSettled = false;
            } else if (
              isDirClockSettled(
                refreshStartedAt,
                dirCheck.mtimeMs,
                dirCheck.ctimeMs,
                this.coarseClockTickMs,
              )
            ) {
              slot.clockTickSettled = true;
            }
          }

          // Drain both sets at the same synchronous point: a notification that
          // arrived before this batch (e.g. during the readdir await) is covered
          // by it, so only post-drain notifications may re-dirty the slot.
          for (const id of slot.dirtySessionIds) toRefresh.add(id);
          for (const id of load.dirtySessionIds) toRefresh.add(id);
          for (const id of slot.hotSessionIds) toRefresh.add(id);
          slot.dirtySessionIds.clear();
          load.dirtySessionIds.clear();
          const incrementalBudget = toRefresh.size;
          const retriedThisPass = new Set<string>();
          for (const [id, deadline] of slot.retryDeadlines) {
            if (deadline > refreshStartedAt) continue;
            toRefresh.add(id);
            retriedThisPass.add(id);
          }

          if (incrementalBudget > RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY) {
            escalatedToFullScan = true;
            this.deleteSlot(chatsDir, slot);
            return {
              interrupted: [],
              coveredSinceMs: Number.POSITIVE_INFINITY,
              mutatedDuringScan: true,
            };
          }

          const effectiveSinceMs = Math.min(slot.cachedSinceMs, sinceMs);

          if (toRefresh.size > 0) {
            await runWithConcurrency(
              [...toRefresh],
              LEDGER_STAT_CONCURRENCY,
              async (sessionId) => {
                const inspected = await inspectLedgerEntry(
                  sessionId,
                  sessionService.getPromptLedgerPath(sessionId),
                  effectiveSinceMs,
                  refreshStartedAt,
                  this.coarseClockTickMs,
                  undefined,
                  loadSignal,
                );
                if (inspected.kind === 'missing') {
                  slot.ledgersById.delete(sessionId);
                  slot.interruptedIds.delete(sessionId);
                  slot.hotSessionIds.delete(sessionId);
                  slot.retryDeadlines.delete(sessionId);
                  slot.mtimeIndexDirty = true;
                  return;
                }
                if (inspected.kind === 'transient_error') {
                  slot.dirtySessionIds.add(sessionId);
                  return;
                }
                slot.ledgersById.set(sessionId, inspected.entry);
                if (inspected.entry.state?.kind === 'interrupted') {
                  slot.interruptedIds.add(sessionId);
                } else {
                  slot.interruptedIds.delete(sessionId);
                }
                if (inspected.hot) slot.hotSessionIds.add(sessionId);
                else slot.hotSessionIds.delete(sessionId);
                if (inspected.retry) {
                  slot.retryDeadlines.set(
                    sessionId,
                    retriedThisPass.has(sessionId)
                      ? refreshStartedAt + RETRY_BACKOFF_MS
                      : 0,
                  );
                } else {
                  slot.retryDeadlines.delete(sessionId);
                }
                slot.mtimeIndexDirty = true;
              },
              { signal: loadSignal },
            );
          }

          if (sinceMs < slot.cachedSinceMs) {
            if (slot.mtimeIndexDirty) {
              slot.sessionIdsByMtimeDesc = [...slot.ledgersById.values()]
                .sort(
                  (left, right) =>
                    right.mtimeMs - left.mtimeMs ||
                    compareSessionIds(left.sessionId, right.sessionId),
                )
                .map((entry) => entry.sessionId);
              slot.mtimeIndexDirty = false;
            }
            const toInspect: CachedLedgerEntry[] = [];
            for (const sessionId of slot.sessionIdsByMtimeDesc) {
              const entry = slot.ledgersById.get(sessionId);
              if (!entry) continue;
              if (entry.mtimeMs < sinceMs) break;
              if (!entry.isFile || entry.state !== undefined) continue;
              const deadline = slot.retryDeadlines.get(entry.sessionId);
              if (deadline !== undefined && deadline > refreshStartedAt) {
                continue;
              }
              toInspect.push(entry);
            }
            if (toInspect.length > 0) {
              await runWithConcurrency(
                toInspect,
                LEDGER_STAT_CONCURRENCY,
                async (entry) => {
                  const state = await readWindowIndependentState(
                    sessionService.getPromptLedgerPath(entry.sessionId),
                    loadSignal,
                  );
                  const retry = state.kind === 'missing' && entry.size > 0;
                  slot.ledgersById.set(entry.sessionId, {
                    ...entry,
                    ...(retry ? {} : { state }),
                  });
                  if (state.kind === 'interrupted') {
                    slot.interruptedIds.add(entry.sessionId);
                  } else {
                    slot.interruptedIds.delete(entry.sessionId);
                  }
                  if (retry) {
                    slot.retryDeadlines.set(entry.sessionId, 0);
                  } else {
                    slot.retryDeadlines.delete(entry.sessionId);
                  }
                },
                { signal: loadSignal },
              );
            }
            slot.cachedSinceMs = sinceMs;
          }

          if (this.slots.get(chatsDir) === slot) {
            const nextSize = slot.ledgersById.size;
            const delta = nextSize - slot.accountedLedgerCount;
            slot.accountedLedgerCount = nextSize;
            this.totalCachedLedgers = Math.max(
              0,
              this.totalCachedLedgers + delta,
            );
            if (nextSize > this.maxTotalLedgers) {
              this.deleteSlot(chatsDir, slot);
            } else {
              while (this.totalCachedLedgers > this.maxTotalLedgers) {
                const oldestKey = this.slots.keys().next().value;
                if (oldestKey === undefined || oldestKey === chatsDir) break;
                const oldest = this.slots.get(oldestKey);
                if (oldest) this.deleteSlot(oldestKey, oldest);
              }
              this.touchSlot(chatsDir, slot);
            }
          }

          for (const id of load.dirtySessionIds) slot.dirtySessionIds.add(id);
          if (
            load.fullRescanRequired ||
            slot.dirtySessionIds.size > RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY
          ) {
            slot.fullRescanRequired = true;
          }

          return {
            interrupted: collectInterruptedEntries(
              slot.ledgersById,
              slot.interruptedIds,
            ),
            coveredSinceMs: slot.cachedSinceMs,
            mutatedDuringScan:
              this.slots.get(chatsDir) !== slot ||
              load.fullRescanRequired ||
              load.dirtySessionIds.size > 0 ||
              // Ids re-dirtied during this batch (watcher append, transient
              // lstat, unreadable tail) were not refreshed by it.
              slot.dirtySessionIds.size > 0 ||
              slot.fullRescanRequired,
          };
        } catch (error) {
          // Fail closed if incremental refresh aborts or throws mid-batch after
          // draining dirtySessionIds so unprocessed updates are not lost.
          slot.fullRescanRequired = true;
          throw error;
        }
      },
    );
    return escalatedToFullScan ? undefined : outcome;
  }

  private async scanUncached(
    sessionService: RestartRecoveryScanService,
    sinceMs: number,
    signal?: AbortSignal,
  ): Promise<RestartRecoveryItem[]> {
    const sessionIds = await sessionService.listPromptLedgerSessionIds(
      'active',
      signal,
    );
    const entries: InterruptedSnapshotEntry[] = [];
    const now = this.now();
    await runWithConcurrency(
      sessionIds,
      LEDGER_STAT_CONCURRENCY,
      async (sessionId) => {
        const inspected = await inspectLedgerEntry(
          sessionId,
          sessionService.getPromptLedgerPath(sessionId),
          sinceMs,
          now,
          this.coarseClockTickMs,
          undefined,
          signal,
        );
        if (
          inspected.kind === 'entry' &&
          inspected.entry.isFile &&
          inspected.entry.state?.kind === 'interrupted'
        ) {
          entries.push({
            sessionId,
            mtimeMs: inspected.entry.mtimeMs,
            newestAt: inspected.entry.state.newestAt,
            lastActivityAt: inspected.entry.state.lastActivityAt,
            interruption: inspected.entry.state.interruption,
            ...(inspected.entry.state.autoContinueCircuitBroken
              ? {
                  autoContinueCircuitBroken: true,
                  ...(inspected.entry.state.unplannedRecoveryCount !== undefined
                    ? {
                        unplannedRecoveryCount:
                          inspected.entry.state.unplannedRecoveryCount,
                      }
                    : {}),
                }
              : {}),
          });
        }
      },
      { signal },
    );
    return projectItemsFromEntries(entries, sinceMs);
  }
}
