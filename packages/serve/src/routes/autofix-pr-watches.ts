/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import type { DaemonAutofixPrWatch } from '@qwen-code/sdk/daemon';
import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, open, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  refreshWatchStatusTime,
  runStatusAsync,
  type ObservedWatchFileSig,
  type StatusAsyncSnapshot,
  type StatusOutcome,
  type WatchStatus,
  type WatchTimeInputs,
} from '../support/commands/autofix-pr/status.js';
import * as autofixPrState from '../support/commands/autofix-pr/state.js';
import { sanitizedGitEnv } from '../support/commands/review/lib/sanitized-git-env.js';
import { runWithConcurrency } from '../concurrency.js';
import { matchesIfNoneMatch } from '../server/if-none-match.js';
import {
  setBoundedLru,
  statSigAsync,
  touchLru,
} from '../support/serve/stat-cache-utils.js';
import {
  canSkipColdValidation,
  cloneWorktreeRecord,
  COLD_WORKTREE_REVALIDATE_INTERVAL_MS,
  computeWatchesViewEtag,
  hasObservedWatchNames,
  HOT_WORKTREE_GRACE_MS,
  isColdWorktreeRecord,
  observeWorktreeRecord,
  pathsWithoutMembershipChanges,
  RACY_TMP_DIR_WINDOW_MS,
  resolveWorktreeRealPathsIncremental,
  retainVerifiedColdWatches,
  unobservableWorktreeRecord,
  validateWatchFileSigs,
  validateWorktreeRecord,
  type CachedWorktreeRecord,
} from './autofix-pr-watches-cache.js';
import {
  matchesColdWatchRevisions,
  snapshotColdWatchRevisions,
  startColdWorktreeWatch,
  supportsColdWorktreeWatch,
  type ColdWorktreeWatch,
} from './autofix-pr-watches-observer.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceEntry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  captureWorkspaceEntryCurrency,
  failedBatchMember,
  isGenerationClosedError,
  MAX_SELECTOR_CHARS,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceEntryBySelector,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
  type BatchMemberFailure,
} from '../workspace-route-runtime.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import { applyReadHeaders } from './workspace-file-read.js';

const execFileAsync = promisify(execFile);

/** One `git worktree list`: a hang must not hold the page. */
const GIT_TIMEOUT_MS = 10_000;
const WORKTREE_SCAN_CONCURRENCY = 16;
const BATCH_CLONE_CONCURRENCY = 4;
const MAX_GIT_POINTER_BYTES = 4096;
/**
 * Five Web Shell background polling intervals. The absolute expiry recovers
 * changes that warm validation misses, including dropped filesystem events.
 */
export const AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 300_000;
const MAX_CLONE_CACHE_ENTRIES = 64;

/**
 * Maximum workspaces accepted by `POST /autofix-pr/watches`. Higher than the
 * session-catalog batch cap because shared git clones are deduplicated into a
 * single `clones` entry per repository.
 */
export const MAX_AUTOFIX_PR_WATCHES_BATCH_WORKSPACES = 100;

const autofixPrWatchesBatchRequestSchema = z
  .object({
    workspaces: z
      // Shares `MAX_SELECTOR_CHARS` with the sibling `/sessions/catalog` and
      // `/sessions/live-state` batch routes so workspace selectors accept the
      // same path/ID length across all batch endpoints.
      .array(z.string().min(1).max(MAX_SELECTOR_CHARS))
      .min(1)
      .max(MAX_AUTOFIX_PR_WATCHES_BATCH_WORKSPACES),
  })
  .strict();

interface CloneScanResult {
  snapshot: StatusAsyncSnapshot;
  worktreeRecords: CachedWorktreeRecord[] | null;
  /** Non-null when an incremental refresh reused the cached watch view without re-running status. */
  reusedView?: AutofixPrWatchesView;
  /** Inherited absolute expiry ceiling when any per-worktree state was reused from a prior entry. */
  expiresAtOverride?: number;
  /** Set when incremental refresh already confirmed the primary worktree still resolves to `commonDir`. */
  verifiedCommonDir?: string;
}

export {
  COLD_WORKTREE_REVALIDATE_INTERVAL_MS,
  HOT_WORKTREE_GRACE_MS,
  RACY_TMP_DIR_WINDOW_MS,
};

interface CachedCloneWatchesEntry {
  commonDir: string;
  worktrees: string[];
  realWorktrees: string[];
  worktreeRecords: CachedWorktreeRecord[];
  worktreeByPath: Map<string, CachedWorktreeRecord>;
  coldWatches: Map<string, ColdWorktreeWatch | null>;
  worktreesDirSig: string;
  watchFileSigs: ObservedWatchFileSig[];
  baseView: AutofixPrWatchesView;
  watchTimeInputs: WatchTimeInputs[];
  expiresAt: number;
}

interface CloneWatchesRead {
  entry: CachedCloneWatchesEntry | undefined;
  revisions: ReadonlyMap<ColdWorktreeWatch, number>;
}

interface ValidationRunResult {
  valid: boolean;
  validatedRecords: ReadonlySet<CachedWorktreeRecord>;
}

// Single-flight coalescing across concurrent requests for workspaces sharing
// the same git clone, paired with a fingerprint-validated cache keyed by
// canonical `commonDir`. Every hit verifies `<commonDir>/worktrees`, hot and
// requested worktrees' `.qwen/tmp` (plus cold worktrees once their short reuse
// window elapses), and every observed watch file's stat signature plus the TTL
// ceiling before serving a time-refreshed view.
const inFlightCloneScans = new Map<
  string,
  { before: CloneWatchesRead; pending: Promise<CloneScanResult> }
>();
const inFlightCloneValidations = new WeakMap<
  CachedCloneWatchesEntry,
  Promise<ValidationRunResult>
>();
const cloneWatchesCache = new Map<string, CachedCloneWatchesEntry>();
const nonGitWorkspaceCache = new Map<string, number>();
const NON_GIT_WORKSPACE_CACHE_MAX_ENTRIES = 128;

function evictCloneWatches(commonDir: string): void {
  const entry = cloneWatchesCache.get(commonDir);
  if (entry === undefined) return;
  cloneWatchesCache.delete(commonDir);
  for (const watch of entry.coldWatches.values()) watch?.close();
}

export function clearAutofixPrWatchesCacheForTesting(): void {
  for (const key of cloneWatchesCache.keys()) evictCloneWatches(key);
  nonGitWorkspaceCache.clear();
}

function isConfirmedNonGitWorkspace(realCwd: string): boolean {
  const expiresAt = nonGitWorkspaceCache.get(realCwd);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    nonGitWorkspaceCache.delete(realCwd);
    return false;
  }
  touchLru(nonGitWorkspaceCache, realCwd, expiresAt);
  return true;
}

function recordConfirmedNonGitWorkspace(realCwd: string): void {
  setBoundedLru(
    nonGitWorkspaceCache,
    realCwd,
    Date.now() + AUTOFIX_PR_WATCHES_CACHE_TTL_MS,
    NON_GIT_WORKSPACE_CACHE_MAX_ENTRIES,
  );
}

async function runStatusFromRecords(
  worktrees: string[],
  records: CachedWorktreeRecord[],
  tmpNamesOk: boolean,
): Promise<CloneScanResult> {
  const namesByRoot = new Map<string, string[]>();
  for (const record of records) {
    if (hasObservedWatchNames(record.tmp)) {
      namesByRoot.set(record.worktree, record.tmp.names.split('\0'));
    }
  }

  const scanRoots = await autofixPrState.vouchedScanRootsAsync(worktrees, {
    onlyRoots: new Set(namesByRoot.keys()),
  });
  if (scanRoots.length === 0) {
    return {
      snapshot: {
        outcome: { now: new Date().toISOString(), watches: [] },
        watchTimeInputs: [],
        observedFileSigs: [],
        cacheable: true,
      },
      worktreeRecords: tmpNamesOk ? records : null,
    };
  }
  const primary = scanRoots[0]!;
  // Always include `primary` first so a primary `.qwen/tmp` read failure still
  // surfaces from `runStatusAsync` identically to the synchronous path.
  const candidateRoots = [
    primary,
    ...scanRoots.slice(1).filter((root) => namesByRoot.has(root)),
  ];
  const snapshot = await runStatusAsync({
    roots: candidateRoots,
    session: null,
    preVouched: true,
    preScanNames: namesByRoot,
  });
  return {
    snapshot,
    worktreeRecords: tmpNamesOk ? records : null,
  };
}

async function scanCloneWatchesAsync(
  worktrees: string[],
): Promise<CloneScanResult> {
  // Capture pre-scan watch-state names for every worktree before vouching and
  // reading, so any concurrent or later addition/removal invalidates the cache
  // immediately, and reuse them to pick the siblings worth reading.
  const records: CachedWorktreeRecord[] = new Array(worktrees.length);
  let tmpNamesOk = true;
  await runWithConcurrency(
    worktrees,
    WORKTREE_SCAN_CONCURRENCY,
    async (wt, idx) => {
      const observed = await observeWorktreeRecord(wt, {
        isPrimary: idx === 0,
        isAdded: false,
      });
      if (observed === null) {
        tmpNamesOk = false;
        records[idx] = unobservableWorktreeRecord(wt);
        return;
      }
      records[idx] = observed;
    },
  );
  return runStatusFromRecords(worktrees, records, tmpNamesOk);
}

function coalesceCloneScan(
  worktrees: string[],
  before: CloneWatchesRead = { entry: undefined, revisions: new Map() },
): Promise<CloneScanResult> {
  const key = worktrees.join('\0');
  const existing = inFlightCloneScans.get(key);
  if (
    existing &&
    existing.before.entry === before.entry &&
    matchesColdWatchRevisions(existing.before.revisions, before.revisions)
  ) {
    return existing.pending;
  }
  const pending = scanCloneWatchesAsync(worktrees).finally(() => {
    if (inFlightCloneScans.get(key)?.pending === pending)
      inFlightCloneScans.delete(key);
  });
  inFlightCloneScans.set(key, { before, pending });
  return pending;
}

function hasPendingColdWatch(entry: CachedCloneWatchesEntry): boolean {
  for (const watch of entry.coldWatches.values()) {
    if (watch && watch.revision !== watch.verifiedRevision) return true;
  }
  return false;
}

async function validateCloneWorktree(
  entry: CachedCloneWatchesEntry,
  record: CachedWorktreeRecord,
  forceRead = false,
): Promise<boolean> {
  const watch = entry.coldWatches.get(record.worktree);
  const revision = watch?.revision;
  const valid = await validateWorktreeRecord(
    record,
    forceRead || (watch != null && revision !== watch.verifiedRevision),
  );
  if (!valid || revision !== watch?.revision) return false;
  if (
    watch &&
    !watch.membershipChanged &&
    cloneWatchesCache.get(entry.commonDir) === entry
  ) {
    if (watch.failed || watch.rearm) {
      watch.close();
      if (watch.failed) entry.coldWatches.set(record.worktree, null);
      else entry.coldWatches.delete(record.worktree);
    } else {
      watch.verifiedRevision = watch.revision;
    }
  }
  return true;
}

async function validateCachedCloneEntry(
  entry: CachedCloneWatchesEntry,
): Promise<ValidationRunResult> {
  const startedAtMs = Date.now();
  const validatedRecords = new Set<CachedWorktreeRecord>();
  let currentWorktreesDirSig: string;
  try {
    currentWorktreesDirSig = await statSigAsync(
      join(entry.commonDir, 'worktrees'),
      false,
    );
  } catch {
    return { valid: false, validatedRecords };
  }
  if (currentWorktreesDirSig !== entry.worktreesDirSig) {
    return { valid: false, validatedRecords };
  }

  const recordsToValidate = entry.worktreeRecords.filter(
    (record, idx) =>
      !canSkipColdValidation(
        record,
        idx === 0,
        startedAtMs,
        entry.coldWatches.get(record.worktree),
      ),
  );
  const candidates = new Set(
    recordsToValidate
      .filter(
        (record) =>
          record.realPath === record.worktree &&
          !entry.coldWatches.has(record.worktree) &&
          isColdWorktreeRecord(
            record,
            record === entry.worktreeRecords[0],
            startedAtMs,
          ),
      )
      .map((record) => record.worktree),
  );
  const vouched =
    candidates.size > 0 && (await supportsColdWorktreeWatch(entry.commonDir))
      ? new Set(
          await autofixPrState.vouchedScanRootsAsync(entry.worktrees, {
            onlyRoots: candidates,
          }),
        )
      : new Set<string>();

  if (vouched.size > 0) {
    for (const [key, cached] of cloneWatchesCache) {
      if (cached !== entry && startedAtMs >= cached.expiresAt)
        evictCloneWatches(key);
    }
  }

  let mismatched = false;
  const shouldStop = () => mismatched;
  await runWithConcurrency(
    recordsToValidate,
    WORKTREE_SCAN_CONCURRENCY,
    async (record) => {
      if (candidates.has(record.worktree)) {
        const watch = vouched.has(record.worktree)
          ? await startColdWorktreeWatch(record.worktree)
          : null;
        if (cloneWatchesCache.get(entry.commonDir) !== entry) {
          watch?.close();
          mismatched = true;
          return;
        }
        entry.coldWatches.set(record.worktree, watch);
      }
      if (
        entry.coldWatches.get(record.worktree)?.membershipChanged ||
        !(await validateCloneWorktree(entry, record))
      ) {
        mismatched = true;
        return;
      }
      validatedRecords.add(record);
    },
    { shouldStop },
  );
  if (
    !mismatched &&
    !(await validateWatchFileSigs(
      entry.watchFileSigs,
      WORKTREE_SCAN_CONCURRENCY,
    ))
  ) {
    mismatched = true;
  }
  return {
    valid: !mismatched && !hasPendingColdWatch(entry),
    validatedRecords,
  };
}

function coalesceCloneValidation(
  entry: CachedCloneWatchesEntry,
): Promise<ValidationRunResult> {
  const existing = inFlightCloneValidations.get(entry);
  if (existing) return existing;
  const pending = validateCachedCloneEntry(entry).finally(() => {
    if (inFlightCloneValidations.get(entry) === pending) {
      inFlightCloneValidations.delete(entry);
    }
  });
  inFlightCloneValidations.set(entry, pending);
  return pending;
}

function buildTimeRefreshedView(
  entry: Pick<CachedCloneWatchesEntry, 'baseView' | 'watchTimeInputs'>,
): AutofixPrWatchesView {
  const refreshedAt = Date.now();
  return {
    ...entry.baseView,
    now: new Date(refreshedAt).toISOString(),
    watches: entry.baseView.watches.map((watch, idx) =>
      refreshWatchStatusTime(watch, entry.watchTimeInputs[idx]!, refreshedAt),
    ),
  };
}

async function tryReadCachedCloneWatches(
  commonDir: string,
  requestedRealCwds: readonly string[],
): Promise<{ view: AutofixPrWatchesView; realWorktrees: string[] } | null> {
  const entry = cloneWatchesCache.get(commonDir);
  if (!entry) return null;
  const now = Date.now();
  if (now >= entry.expiresAt) return null;
  const matchesRequested = createRequestedCwdMatcher(requestedRealCwds);
  if (!entry.realWorktrees.some((wt) => matchesRequested(wt))) {
    return null;
  }

  const validation = await coalesceCloneValidation(entry);
  if (!validation.valid || cloneWatchesCache.get(commonDir) !== entry) {
    return null;
  }

  // Always validate the caller's own worktree(s) even when they were cold and
  // skipped by the shared pass so local watch creation is observed immediately.
  const skippedRequested = entry.worktreeRecords.filter((record) => {
    const realPath = record.realPath;
    return (
      realPath !== undefined &&
      !validation.validatedRecords.has(record) &&
      matchesRequested(realPath)
    );
  });
  if (skippedRequested.length > 0) {
    let mismatched = false;
    await runWithConcurrency(
      skippedRequested,
      WORKTREE_SCAN_CONCURRENCY,
      async (record) => {
        if (
          entry.coldWatches.get(record.worktree)?.membershipChanged ||
          !(await validateCloneWorktree(
            entry,
            record,
            Boolean(entry.coldWatches.get(record.worktree)),
          ))
        ) {
          mismatched = true;
        }
      },
      { shouldStop: () => mismatched },
    );
    if (mismatched || cloneWatchesCache.get(commonDir) !== entry) {
      return null;
    }
  }

  if (hasPendingColdWatch(entry)) return null;
  touchLru(cloneWatchesCache, commonDir, entry);
  return {
    view: buildTimeRefreshedView(entry),
    realWorktrees: entry.realWorktrees,
  };
}

function getReusableIncrementalBase(
  commonDir: string,
  worktrees: readonly string[],
  before: CloneWatchesRead,
): CachedCloneWatchesEntry | undefined {
  const entry = before.entry;
  if (!entry || cloneWatchesCache.get(commonDir) !== entry) return undefined;
  if (Date.now() >= entry.expiresAt) return undefined;
  if (
    worktrees.length === 0 ||
    entry.worktrees.length === 0 ||
    entry.worktrees[0] !== worktrees[0]
  ) {
    return undefined;
  }
  return entry;
}

function readCloneBeforeListing(
  commonDir: string | undefined,
): CloneWatchesRead {
  const entry =
    commonDir === undefined ? undefined : cloneWatchesCache.get(commonDir);
  return {
    entry,
    revisions: snapshotColdWatchRevisions(entry?.coldWatches.values()),
  };
}

/**
 * Incrementally refreshes a cached clone when worktrees were added/removed or
 * a targeted invalidation occurred, avoiding full `realpath` and `.qwen/tmp`
 * rescans across hundreds of untouched cold worktrees while preserving the
 * original entry's absolute TTL ceiling.
 */
async function refreshCloneWatchesIncremental(params: {
  commonDir: string;
  worktrees: string[];
  prevEntry: CachedCloneWatchesEntry;
  requestedRealCwds?: readonly string[];
  realPathByWorktree?: ReadonlyMap<string, string | undefined>;
}): Promise<CloneScanResult> {
  const { commonDir, worktrees, prevEntry, requestedRealCwds } = params;
  const nowMs = Date.now();
  const startingWatchRevisions = snapshotColdWatchRevisions(
    prevEntry.coldWatches.values(),
  );
  const receivedEventDuringScan = () =>
    [...prevEntry.coldWatches.values()].some(
      (watch) => watch && startingWatchRevisions.get(watch) !== watch.revision,
    );
  const nextSet = new Set(worktrees);
  const matchesRequested =
    requestedRealCwds !== undefined
      ? createRequestedCwdMatcher(requestedRealCwds)
      : undefined;

  let needsStatusRescan = false;
  for (const [wt, prevRecord] of prevEntry.worktreeByPath.entries()) {
    if (!nextSet.has(wt) && hasObservedWatchNames(prevRecord.tmp)) {
      needsStatusRescan = true;
      break;
    }
  }

  const nextRecords: CachedWorktreeRecord[] = new Array(worktrees.length);
  let tmpNamesOk = true;

  await runWithConcurrency(
    worktrees,
    WORKTREE_SCAN_CONCURRENCY,
    async (wt, idx) => {
      const prevRecord = prevEntry.worktreeByPath.get(wt);
      const membershipChanged =
        prevEntry.coldWatches.get(wt)?.membershipChanged;
      let preResolvedRealPath =
        params.realPathByWorktree !== undefined
          ? params.realPathByWorktree.get(wt)
          : membershipChanged
            ? undefined
            : prevRecord?.realPath;
      // A worktree recorded while prunable has no realPath; it may have
      // reappeared since, and a direct query from it must recognize itself.
      if (prevRecord && preResolvedRealPath === undefined) {
        preResolvedRealPath = await realpath(wt).catch(() => undefined);
      }

      if (!prevRecord) {
        const observed = await observeWorktreeRecord(wt, {
          isPrimary: idx === 0,
          isAdded: true,
          realPath: preResolvedRealPath,
        });
        if (observed === null) {
          tmpNamesOk = false;
          needsStatusRescan = true;
          nextRecords[idx] = unobservableWorktreeRecord(
            wt,
            preResolvedRealPath,
          );
          return;
        }
        if (hasObservedWatchNames(observed.tmp)) {
          needsStatusRescan = true;
        }
        nextRecords[idx] = observed;
        return;
      }

      const isRequested =
        preResolvedRealPath !== undefined &&
        matchesRequested !== undefined &&
        matchesRequested(preResolvedRealPath);

      const candidate = cloneWorktreeRecord(prevRecord);
      if (
        membershipChanged ||
        (candidate.realPath === undefined && preResolvedRealPath !== undefined)
      ) {
        candidate.realPath = preResolvedRealPath;
      }
      if (
        !isRequested &&
        canSkipColdValidation(
          prevRecord,
          idx === 0,
          nowMs,
          prevEntry.coldWatches.get(wt),
        )
      ) {
        nextRecords[idx] = candidate;
        return;
      }
      if (
        await validateCloneWorktree(
          prevEntry,
          candidate,
          isRequested && Boolean(prevEntry.coldWatches.get(wt)),
        )
      ) {
        nextRecords[idx] = candidate;
        return;
      }

      needsStatusRescan = true;
      const resolvedRealPath =
        candidate.realPath ?? (await realpath(wt).catch(() => undefined));
      const reobserved = await observeWorktreeRecord(wt, {
        isPrimary: idx === 0,
        isAdded: false,
        realPath: resolvedRealPath,
      });
      if (reobserved === null) {
        tmpNamesOk = false;
        nextRecords[idx] = unobservableWorktreeRecord(wt, resolvedRealPath);
        return;
      }
      reobserved.hotUntilMs = Math.max(
        reobserved.hotUntilMs,
        nowMs + HOT_WORKTREE_GRACE_MS,
      );
      nextRecords[idx] = reobserved;
    },
  );

  if (!needsStatusRescan && tmpNamesOk) {
    const [watchSigsOk, primary] = await Promise.all([
      validateWatchFileSigs(prevEntry.watchFileSigs, WORKTREE_SCAN_CONCURRENCY),
      resolveGitCommonDirAsync(worktrees[0]!),
    ]);
    if (
      watchSigsOk &&
      primary?.commonDir === commonDir &&
      !receivedEventDuringScan()
    ) {
      const reusedView = buildTimeRefreshedView(prevEntry);
      return {
        snapshot: {
          outcome: {
            now: reusedView.now ?? new Date().toISOString(),
            watches: [],
          },
          watchTimeInputs: prevEntry.watchTimeInputs,
          observedFileSigs: prevEntry.watchFileSigs,
          cacheable: true,
        },
        worktreeRecords: nextRecords,
        reusedView,
        expiresAtOverride: prevEntry.expiresAt,
        verifiedCommonDir: commonDir,
      };
    }
    if (primary?.commonDir !== commonDir) {
      if (cloneWatchesCache.get(commonDir) === prevEntry) {
        evictCloneWatches(commonDir);
      }
    }
  }

  const rescanned = receivedEventDuringScan()
    ? await scanCloneWatchesAsync(worktrees)
    : await runStatusFromRecords(worktrees, nextRecords, tmpNamesOk);
  return {
    ...rescanned,
    expiresAtOverride: prevEntry.expiresAt,
  };
}

/**
 * Sole owner of the store-side guards shared by the single and batch listing
 * paths: a scan is cached only when its pre-scan signatures survived, the
 * primary worktree still resolves to the same clone, and (when the caller
 * requires it) the requested cwd is inside the clone. `cacheable` is judged
 * here alone so a future pre-scan signature is added in one place.
 */
async function maybeStoreCloneWatches(params: {
  commonDir: string;
  worktrees: string[];
  /**
   * The batch path already resolved these to split verified from unverified
   * members before scanning. The single path leaves it unset so the realpath
   * fan-out stays behind the cheap guards below and runs alongside the
   * clone re-resolve, rather than on every refused poll.
   */
  realWorktrees?: string[];
  realPathByWorktree?: ReadonlyMap<string, string | undefined>;
  incrementalBase?: CachedCloneWatchesEntry;
  worktreesDirSigBefore: string | null;
  scan: CloneScanResult;
  view: AutofixPrWatchesView;
  containedCwd?: string;
  before: CloneWatchesRead;
}): Promise<void> {
  const { worktreesDirSigBefore, scan, incrementalBase, before } = params;
  const current = before.entry;
  if (cloneWatchesCache.get(params.commonDir) !== current) return;
  const expiredBase =
    current && Date.now() >= current.expiresAt ? current : undefined;
  const base = incrementalBase ?? expiredBase;
  const evictStaleBase = () => {
    if (
      base !== undefined &&
      cloneWatchesCache.get(params.commonDir) === base
    ) {
      evictCloneWatches(params.commonDir);
    }
  };
  if (
    worktreesDirSigBefore === null ||
    scan.worktreeRecords === null ||
    !scan.snapshot.cacheable ||
    params.worktrees.length === 0
  ) {
    evictStaleBase();
    return;
  }
  const [resolvedPaths, primaryCommonDir] = await Promise.all([
    params.realWorktrees !== undefined &&
    params.realPathByWorktree !== undefined
      ? Promise.resolve({
          realPathByWorktree: params.realPathByWorktree,
          realWorktrees: params.realWorktrees,
        })
      : resolveWorktreeRealPathsIncremental(
          params.worktrees,
          pathsWithoutMembershipChanges(
            incrementalBase?.worktreeByPath,
            incrementalBase?.coldWatches,
          ),
          WORKTREE_SCAN_CONCURRENCY,
        ),
    scan.verifiedCommonDir === params.commonDir
      ? Promise.resolve(params.commonDir)
      : resolveGitCommonDirAsync(params.worktrees[0]!).then(
          (res) => res?.commonDir,
        ),
  ]);
  const { realPathByWorktree } = resolvedPaths;
  const recordsWithRealPaths = scan.worktreeRecords.map((record) =>
    record.realPath !== undefined
      ? record
      : { ...record, realPath: realPathByWorktree.get(record.worktree) },
  );
  const storedRealWorktrees = recordsWithRealPaths
    .map((record) => record.realPath)
    .filter((rp): rp is string => rp !== undefined);
  if (
    storedRealWorktrees.length === 0 ||
    primaryCommonDir !== params.commonDir
  ) {
    evictStaleBase();
    return;
  }
  const containedCwd = params.containedCwd;
  if (
    containedCwd !== undefined &&
    !storedRealWorktrees.some((wt) => isPathWithinOrEqual(containedCwd, wt))
  ) {
    return;
  }
  const retained =
    expiredBase && !incrementalBase
      ? await retainVerifiedColdWatches(
          recordsWithRealPaths,
          expiredBase.coldWatches,
          WORKTREE_SCAN_CONCURRENCY,
        )
      : undefined;
  if (
    cloneWatchesCache.get(params.commonDir) !== current ||
    [...(base?.coldWatches.values() ?? [])].some(
      (watch) =>
        watch &&
        (retained !== undefined || watch.membershipChanged) &&
        before.revisions.get(watch) !== watch.revision,
    )
  ) {
    return;
  }
  storeCachedCloneWatches({
    commonDir: params.commonDir,
    base,
    retained,
    priorWatchRevisions: before.revisions,
    worktrees: [...params.worktrees],
    realWorktrees: storedRealWorktrees,
    worktreeRecords: recordsWithRealPaths,
    worktreesDirSig: worktreesDirSigBefore,
    snapshot: scan.snapshot,
    view: params.view,
    expiresAt:
      scan.expiresAtOverride ?? Date.now() + AUTOFIX_PR_WATCHES_CACHE_TTL_MS,
  });
}

function storeCachedCloneWatches(params: {
  commonDir: string;
  base?: CachedCloneWatchesEntry;
  retained?: ReadonlySet<string>;
  priorWatchRevisions: ReadonlyMap<ColdWorktreeWatch, number>;
  worktrees: string[];
  realWorktrees: string[];
  worktreeRecords: CachedWorktreeRecord[];
  worktreesDirSig: string;
  snapshot: StatusAsyncSnapshot;
  view: AutofixPrWatchesView;
  expiresAt: number;
}): void {
  const worktreeByPath = new Map<string, CachedWorktreeRecord>();
  for (const record of params.worktreeRecords) {
    worktreeByPath.set(record.worktree, record);
  }
  const coldWatches =
    params.base?.coldWatches ?? new Map<string, ColdWorktreeWatch | null>();
  for (const [worktree, watch] of coldWatches) {
    const record = worktreeByPath.get(worktree);
    if (
      !record ||
      hasObservedWatchNames(record.tmp) ||
      record.realPath !== worktree ||
      (params.retained !== undefined && !params.retained.has(worktree)) ||
      (watch?.membershipChanged &&
        params.priorWatchRevisions.get(watch) === watch.revision)
    ) {
      watch?.close();
      coldWatches.delete(worktree);
    }
  }
  if (!params.base) evictCloneWatches(params.commonDir);
  touchLru(cloneWatchesCache, params.commonDir, {
    commonDir: params.commonDir,
    worktrees: params.worktrees,
    realWorktrees: params.realWorktrees,
    worktreeRecords: params.worktreeRecords,
    worktreeByPath,
    coldWatches,
    worktreesDirSig: params.worktreesDirSig,
    watchFileSigs: params.snapshot.observedFileSigs,
    baseView: params.view,
    watchTimeInputs: params.snapshot.watchTimeInputs,
    expiresAt: params.expiresAt,
  });
  if (cloneWatchesCache.size > MAX_CLONE_CACHE_ENTRIES) {
    const oldest = cloneWatchesCache.keys().next().value;
    if (oldest !== undefined) evictCloneWatches(oldest);
  }
}

/**
 * A watch as the Web Shell sees it: what `status` lists but `thisSession`
 * (the daemon is no session), the worktree's path and what git alone tells
 * (`gitTrusted`, `worktreeWork`), which the listing does not run git for.
 */
export type AutofixPrWatchView = Omit<
  WatchStatus,
  'thisSession' | 'worktreePath' | 'gitTrusted' | 'worktreeWork' | 'pushTarget'
> & { health?: WatchHealth; nativeWorkspaceId?: string };

type WatchHealth = NonNullable<DaemonAutofixPrWatch['health']>;
export type WatchEvidence =
  | Exclude<WatchHealth, 'watching' | 'stalled' | 'degraded'>
  | 'present'
  | 'missing'
  | 'unknown';
export type ReadWatchEvidence = (
  watch: AutofixPrWatchView,
  root: string,
) =>
  | WatchEvidence
  | {
      status: WatchEvidence;
      nativeWorkspaceId?: string;
      lastCheck: string | null;
      boundAt?: string;
      intervalMs?: number;
    };

export function watchHealth(
  w: AutofixPrWatchView,
  evidence: WatchEvidence,
  now: number,
  options?: { intervalMs?: number; boundAt?: string },
): WatchHealth {
  if (w.ended || w.stopped || evidence === 'completed') return 'completed';
  if (evidence === 'paused') return 'paused';
  if (
    evidence === 'needs_human' ||
    w.needsHuman.some((n) => n.sha === w.headSha)
  )
    return 'needs_human';
  if (w.fix?.fresh || evidence === 'fixing') return 'fixing';
  if (evidence === 'initializing') return 'initializing';
  const anchor =
    options?.boundAt &&
    (!w.preparedAt || Date.parse(options.boundAt) > Date.parse(w.preparedAt))
      ? options.boundAt
      : w.preparedAt;
  const time = w.lastCheck ?? anchor;
  if (!time) return 'degraded';
  const age = now - Date.parse(time);
  if (!(age >= 0)) return 'degraded';
  if (!w.watch) return 'degraded';
  const cadenceMs = options?.intervalMs ?? w.watch.every * 60_000;
  if (age >= 2 * cadenceMs) return 'stalled';
  if (!w.lastCheck) return 'initializing';
  return evidence === 'present' && w.worktreeExists ? 'watching' : 'degraded';
}

function withHealth(
  view: AutofixPrWatchesView,
  read?: ReadWatchEvidence,
): AutofixPrWatchesView {
  const now = Date.now();
  return {
    ...view,
    watches: view.watches.map((w) => {
      const evidence = view.root && read ? read(w, view.root) : 'unknown';
      const status = typeof evidence === 'string' ? evidence : evidence.status;
      // Legacy watches written before task ids cannot be linked to a
      // reconciler observation; keep their historical phase semantics rather
      // than projecting a synthetic degraded health state.
      if (w.watch && !w.watch.task) return w;
      // One-shot (`--once`) / unscheduled entries have no standing watch to
      // degrade; leave `health` omitted so clients keep unscheduled clean-up
      // and restart actions.
      if (
        !w.watch &&
        !w.fix?.fresh &&
        !w.ended &&
        !w.stopped &&
        status !== 'fixing' &&
        status !== 'completed'
      ) {
        return w;
      }
      if (typeof evidence === 'string')
        return { ...w, health: watchHealth(w, evidence, now) };
      const { lastCheck, nativeWorkspaceId, intervalMs, boundAt } = evidence;
      const age = lastCheck ? now - Date.parse(lastCheck) : NaN;
      const cadenceMs = intervalMs ?? (w.watch?.every ?? 0) * 60_000;
      const watch = {
        ...w,
        ...(nativeWorkspaceId ? { nativeWorkspaceId } : {}),
        lastCheck,
        checkedRecently: cadenceMs > 0 && age >= 0 && age < 2 * cadenceMs,
      };
      return {
        ...watch,
        health: watchHealth(watch, status, now, { intervalMs, boundAt }),
      };
    }),
  };
}

export interface AutofixPrWatchesView {
  v: 1;
  /** False when no git repository is found for the workspace (or git
   * cannot be run there): it holds no watch. */
  available: boolean;
  /** Present only when filesystem discovery confirmed no Git repository
   * covers the workspace, distinct from a real enumeration failure. */
  reason?: 'not-a-repository';
  /** The clone's main worktree: two workspaces of one clone list the same
   * watches. */
  root?: string;
  /** When the files were read, for comparing `lastCheck` with. */
  now?: string;
  watches: AutofixPrWatchView[];
  /** State files that could not be read, with the reason. */
  unreadable?: StatusOutcome['unreadable'];
}

export type AutofixPrWatchesBatchMember =
  | {
      workspace: string;
      workspaceId: string;
      cwd: string;
      available: true;
      cloneKey: string;
    }
  | {
      workspace: string;
      workspaceId: string;
      cwd: string;
      available: false;
      reason?: 'not-a-repository';
    }
  | BatchMemberFailure;

export interface AutofixPrWatchesBatchResponse {
  v: 1;
  /** Deduplicated clone watch listings keyed by clone `root`. */
  clones: Record<string, AutofixPrWatchesView>;
  /** Per-selector results in request order. */
  workspaces: AutofixPrWatchesBatchMember[];
}

/**
 * Matches a worktree realpath against a poll's requested cwds without a
 * `path.relative` per record x cwd pair. True when the record equals, or is an
 * ancestor of, a requested cwd — i.e. the requested cwd sits inside the record
 * — which is exactly the direction `isPathWithinOrEqual(cwd, record)` tests.
 *
 * The ancestor closure of the requested cwds is built once per poll, so each
 * record is a single Set lookup. Inputs are `realpath` outputs: absolute and
 * free of trailing separators except the filesystem root, which `dirname`
 * reports as its own parent (so the walk terminates on POSIX, drive and UNC
 * roots alike). Case sensitivity matches string equality on those canonical
 * paths, as `path.relative` does after its own normalization.
 */
export function createRequestedCwdMatcher(
  requestedRealCwds: readonly string[],
): (realPath: string) => boolean {
  const ancestors = new Set<string>();
  for (const cwd of requestedRealCwds) {
    let dir = cwd;
    while (!ancestors.has(dir)) {
      ancestors.add(dir);
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return (realPath) => ancestors.has(realPath);
}

/**
 * True when `candidate` equals or sits inside some path in `roots`, walking the
 * candidate's ancestor chain against a Set instead of a `path.relative` per
 * pair. The `isPathWithinOrEqual(candidate, root)` direction, with the same
 * canonical-realpath precondition as `createRequestedCwdMatcher`.
 */
function isWithinOrEqualAny(
  candidate: string,
  roots: ReadonlySet<string>,
): boolean {
  let dir = candidate;
  while (true) {
    if (roots.has(dir)) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function isPathWithinOrEqual(candidate: string, ancestor: string): boolean {
  const rel = relative(ancestor, candidate);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

async function readSmallRegularFileAsync(
  filePath: string,
  maxBytes = MAX_GIT_POINTER_BYTES,
): Promise<
  { found: true; text: string } | { found: false; notFound: boolean }
> {
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(filePath, flags);
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) {
      return { found: false, notFound: false };
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const { bytesRead } = await handle.read(buf, 0, maxBytes + 1, 0);
    if (bytesRead > maxBytes) {
      return { found: false, notFound: false };
    }
    return { found: true, text: buf.subarray(0, bytesRead).toString('utf8') };
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    return { found: false, notFound: code === 'ENOENT' || code === 'ENOTDIR' };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

async function isBareGitDirAsync(dir: string): Promise<boolean> {
  try {
    const [headStat, objectsStat, refsStat] = await Promise.all([
      lstat(join(dir, 'HEAD')),
      lstat(join(dir, 'objects')),
      lstat(join(dir, 'refs')),
    ]);
    return (
      headStat.isFile() && objectsStat.isDirectory() && refsStat.isDirectory()
    );
  } catch {
    return false;
  }
}

async function resolveCommonDirFromGitDirAsync(
  gitDir: string,
): Promise<string | undefined> {
  const commonFile = await readSmallRegularFileAsync(join(gitDir, 'commondir'));
  if (commonFile.found) {
    const commonPtr = (commonFile.text.split(/\r?\n/, 1)[0] ?? '').trim();
    if (!commonPtr) return undefined;
    try {
      return await realpath(
        isAbsolute(commonPtr) ? commonPtr : resolve(gitDir, commonPtr),
      );
    } catch {
      return undefined;
    }
  }
  if (commonFile.notFound) {
    return gitDir;
  }
  return undefined;
}

/**
 * Best-effort async git common-dir resolution without spawning `git`, used to
 * group workspaces that belong to the same git clone before running
 * `git worktree list`. Returns `commonDir: undefined` whenever discovery is
 * ambiguous so callers fall back to an independent `cloneWorktreesOf` call.
 */
export async function resolveGitCommonDirAsync(
  cwd: string,
): Promise<
  | { realCwd: string; commonDir?: string; definitelyNotRepo?: boolean }
  | undefined
> {
  let realCwd: string;
  let startDev: number | bigint;
  try {
    realCwd = await realpath(cwd);
    startDev = (await stat(realCwd)).dev;
  } catch {
    return undefined;
  }

  let dir = realCwd;
  while (true) {
    const dotGit = join(dir, '.git');
    let st;
    try {
      st = await lstat(dotGit);
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { realCwd };
      }
      // A bare repository (or a directory inside one) is itself the git dir
      // and has no `.git` child; stop here so a bare clone nested inside an
      // outer worktree is never grouped into the outer clone.
      if (await isBareGitDirAsync(dir)) {
        const commonDir = await resolveCommonDirFromGitDirAsync(dir);
        return commonDir ? { realCwd, commonDir } : { realCwd };
      }
      const parent = dirname(dir);
      if (parent === dir) return { realCwd, definitelyNotRepo: true };
      try {
        if ((await stat(parent)).dev !== startDev) {
          return {
            realCwd,
            // Read through the sanitized git env (same env passed to git
            // children) instead of direct process.env, per serve env guard.
            definitelyNotRepo:
              !sanitizedGitEnv()['GIT_DISCOVERY_ACROSS_FILESYSTEM'],
          };
        }
      } catch {
        return { realCwd };
      }
      dir = parent;
      continue;
    }

    if (st.isDirectory()) {
      try {
        await access(join(dotGit, 'HEAD'));
        return { realCwd, commonDir: await realpath(dotGit) };
      } catch {
        return { realCwd };
      }
    }

    if (st.isFile()) {
      const pointerFile = await readSmallRegularFileAsync(dotGit);
      if (!pointerFile.found) return { realCwd };
      const firstLine = pointerFile.text.split(/\r?\n/, 1)[0] ?? '';
      const match = /^gitdir:[ \t]+(.+?)[ \t]*$/.exec(firstLine);
      if (!match?.[1]) return { realCwd };
      const rawGitDir = match[1];
      let gitDir: string;
      try {
        gitDir = await realpath(
          isAbsolute(rawGitDir) ? rawGitDir : resolve(dir, rawGitDir),
        );
      } catch {
        return { realCwd };
      }
      const commonDir = await resolveCommonDirFromGitDirAsync(gitDir);
      return commonDir ? { realCwd, commonDir } : { realCwd };
    }

    return { realCwd };
  }
}

function buildWatchesView(
  worktrees: string[],
  outcome: StatusOutcome,
): AutofixPrWatchesView {
  // The main worktree names the clone for display; the scan covers every
  // worktree, so a watch prepared from any of them is listed.
  const root = worktrees[0]!;
  // The CLI prints `unreadable[].error` with the full state-file path; this
  // view crosses the workspace boundary, so a sibling checkout's absolute
  // path and state-file name are redacted (the remedy names only the PR).
  const redactError = (error: string): string => {
    let redacted = error;
    for (const worktree of worktrees) {
      redacted = redacted.split(worktree).join('<worktree>');
    }
    return redacted.replace(/autofix-pr-\d+-state\.json/g, '<state-file>');
  };
  return {
    v: 1,
    available: true,
    root,
    now: outcome.now,
    watches: outcome.watches.map(
      ({
        thisSession: _session,
        worktreePath: _path,
        gitTrusted: _trusted,
        worktreeWork: _work,
        pushTarget: _target,
        ...watch
      }) => watch,
    ),
    ...(outcome.unreadable
      ? {
          unreadable: outcome.unreadable.map(({ pr, error }) => ({
            pr,
            error: redactError(error),
          })),
        }
      : {}),
  };
}

/**
 * Every worktree of the clone of `cwd`, main first; empty when the directory
 * is in no git repository. A watch keeps its files (`.qwen/tmp`) under the
 * worktree it was prepared from — under the daemon, the session's own — so
 * the listing scans all of them to find every watch of the clone. One git
 * call answers, on the listing's own short timeout.
 */
export async function cloneWorktreesOf(cwd: string): Promise<string[]> {
  const opts = {
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    // As the helpers run git: an exported `GIT_DIR` or `GIT_CONFIG_*` would
    // point it at another repository, and `LC_ALL: 'C'` keeps the non-repo
    // diagnostic stable across localized daemons.
    env: { ...sanitizedGitEnv(), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
  };
  try {
    // NUL-delimited so a worktree path holding a newline cannot fabricate an
    // extra root the listing would then read outside the clone.
    const { stdout } = await execFileAsync(
      'git',
      ['-C', cwd, 'worktree', 'list', '--porcelain', '-z'],
      opts,
    );
    return autofixPrState.parseWorktreePaths(stdout);
  } catch (err) {
    const stderr =
      err &&
      typeof err === 'object' &&
      'stderr' in err &&
      typeof err.stderr === 'string'
        ? err.stderr
        : '';
    if (/not a git repository/i.test(stderr)) {
      return [];
    }
    // git before 2.36 has no `-z`, and the line form cannot safely list a
    // path that holds a newline, so fall back to the main worktree alone
    // (always the first record) rather than risk a fabricated root.
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', cwd, 'worktree', 'list', '--porcelain'],
        opts,
      );
      const first = stdout
        .split('\n')
        .find((line) => line.startsWith('worktree '));
      return first ? [first.slice('worktree '.length).replace(/\r$/, '')] : [];
    } catch {
      return [];
    }
  }
}

/** Status picks one root per PR. Recovery must not guess between siblings. */
export async function scanReconciliationWatches(
  cwd: string,
): Promise<AutofixPrWatchesView> {
  const worktrees = await cloneWorktreesOf(cwd);
  if (!worktrees.length) return { v: 1, available: false, watches: [] };
  const { snapshot, worktreeRecords } = await coalesceCloneScan(worktrees);
  if (!worktreeRecords || !snapshot.cacheable)
    return { v: 1, available: false, watches: [] };
  const counts = new Map<string, number>();
  for (const { tmp } of worktreeRecords) {
    if (!hasObservedWatchNames(tmp)) continue;
    for (const name of tmp.names.split('\0')) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const view = buildWatchesView(worktrees, snapshot.outcome);
  view.watches = view.watches.filter(
    (w) => counts.get(`autofix-pr-${w.pr}-state.json`) === 1,
  );
  return view;
}

/**
 * What `qwen autofix-pr status` lists for the clone of `cwd`, read from the
 * files alone: no lock is taken, GitHub is not asked, and no git command
 * runs but the one that finds the clone (design Section 6.15). The files
 * are read without blocking, so one put in place of a watch's file cannot
 * hold the daemon.
 */
export async function listAutofixPrWatches(
  cwd: string,
  /** Throws once the workspace's runtime generation closed: a workspace
   * removed or replaced while git was asked lists nothing. */
  assertGenerationOpen?: () => void,
): Promise<AutofixPrWatchesView> {
  assertGenerationOpen?.();
  const resolved = await resolveGitCommonDirAsync(cwd);
  if (
    resolved?.definitelyNotRepo &&
    isConfirmedNonGitWorkspace(resolved.realCwd)
  ) {
    assertGenerationOpen?.();
    return {
      v: 1,
      available: false,
      watches: [],
      reason: 'not-a-repository',
    };
  }
  const commonDir = resolved?.commonDir;
  if (commonDir && resolved.realCwd) {
    const cached = await tryReadCachedCloneWatches(commonDir, [
      resolved.realCwd,
    ]);
    if (cached) {
      assertGenerationOpen?.();
      return cached.view;
    }
  }

  const worktreesDirSigBefore = commonDir
    ? await statSigAsync(join(commonDir, 'worktrees'), false).catch(() => null)
    : null;
  const before = readCloneBeforeListing(commonDir);
  const worktrees = await cloneWorktreesOf(cwd);
  assertGenerationOpen?.();
  if (worktrees.length === 0) {
    if (commonDir && cloneWatchesCache.get(commonDir) === before.entry) {
      evictCloneWatches(commonDir);
    }
    if (resolved?.definitelyNotRepo) {
      recordConfirmedNonGitWorkspace(resolved.realCwd);
      return {
        v: 1,
        available: false,
        watches: [],
        reason: 'not-a-repository',
      };
    }
    return { v: 1, available: false, watches: [] };
  }
  const incrementalBase =
    commonDir !== undefined
      ? getReusableIncrementalBase(commonDir, worktrees, before)
      : undefined;
  const scan =
    incrementalBase !== undefined && commonDir !== undefined
      ? await refreshCloneWatchesIncremental({
          commonDir,
          worktrees,
          prevEntry: incrementalBase,
          requestedRealCwds: resolved?.realCwd ? [resolved.realCwd] : undefined,
        })
      : await coalesceCloneScan(worktrees, before);
  assertGenerationOpen?.();
  const view =
    scan.reusedView ?? buildWatchesView(worktrees, scan.snapshot.outcome);

  if (commonDir && resolved.realCwd) {
    await maybeStoreCloneWatches({
      commonDir,
      worktrees,
      incrementalBase,
      worktreesDirSigBefore,
      scan,
      view,
      containedCwd: resolved.realCwd,
      before,
    });
  }
  return view;
}

async function respond(
  req: Request,
  res: Response,
  cwd: string,
  assertGenerationOpen?: () => void,
  read?: ReadWatchEvidence,
): Promise<void> {
  applyReadHeaders(res);
  try {
    const view = await listAutofixPrWatches(cwd, assertGenerationOpen);
    assertGenerationOpen?.();
    const projected = withHealth(view, read);
    const etag = computeWatchesViewEtag(projected);
    res.setHeader('ETag', etag);
    if (matchesIfNoneMatch(req.header('if-none-match'), etag)) {
      res.status(304).end();
      return;
    }
    res.status(200).json(projected);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    // The reason goes to the daemon's log; the answer names none of its
    // paths.
    writeStderrLine(
      `autofix-pr watches of ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
    );
    res.status(500).json({
      error: 'Could not read the autofix-pr watches of this workspace',
      code: 'autofix_pr_watches_failed',
    });
  }
}

/** `GET /autofix-pr/watches`: the primary workspace's. */
export function registerAutofixPrWatchesRoutes(
  app: Application,
  deps: {
    boundWorkspace: string;
    readWatchEvidence?: ReadWatchEvidence;
    isWorkspaceTrusted?: () => boolean;
    /** The primary runtime's generation, captured as a request starts. */
    captureGenerationAssertion?: () => (() => void) | undefined;
  },
): void {
  app.get('/autofix-pr/watches', async (req, res) => {
    if (deps.isWorkspaceTrusted && !deps.isWorkspaceTrusted()) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    await respond(
      req,
      res,
      deps.boundWorkspace,
      deps.captureGenerationAssertion?.(),
      deps.readWatchEvidence,
    );
  });
}

interface BatchActiveTarget {
  index: number;
  workspace: string;
  entry: WorkspaceEntry;
  runtime: WorkspaceRuntime;
  isCurrent: () => boolean;
  realCwd?: string;
}

/**
 * `GET /workspaces/:workspace/autofix-pr/watches` and `POST /autofix-pr/watches`:
 * registered workspace watches, single or batched with per-clone deduplication.
 */
export function registerWorkspaceQualifiedAutofixPrWatchesRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    readWatchEvidence?: ReadWatchEvidence;
  },
): void {
  app.get('/workspaces/:workspace/autofix-pr/watches', async (req, res) => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
    await respond(
      req,
      res,
      runtime.workspaceCwd,
      () => runtime.generationGuard?.assertOpen(),
      deps.readWatchEvidence,
    );
  });

  app.post('/autofix-pr/watches', async (req, res) => {
    const parsed = autofixPrWatchesBatchRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: 'invalid_autofix_pr_watches_batch_request',
        error: 'Invalid autofix-pr watches batch request.',
      });
      return;
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    const onClose = () => {
      if (!res.writableEnded) abort();
    };
    req.once('aborted', abort);
    res.once('close', onClose);
    if (req.aborted || res.destroyed) abort();

    try {
      const selectors = parsed.data.workspaces;
      const results = new Array<AutofixPrWatchesBatchMember>(selectors.length);
      const activeTargets: BatchActiveTarget[] = [];

      const unavailable = (
        workspace: string,
        entry: WorkspaceEntry,
      ): BatchMemberFailure =>
        failedBatchMember(
          workspace,
          entry,
          503,
          'workspace_runtime_unavailable',
          'Workspace runtime is not active.',
        );

      for (let index = 0; index < selectors.length; index += 1) {
        const selector = selectors[index]!;
        const entry = resolveWorkspaceEntryBySelector(
          deps.workspaceRegistry,
          selector,
        );
        if (!entry) {
          results[index] = failedBatchMember(
            selector,
            undefined,
            404,
            'workspace_not_found',
            'Workspace is not registered with this daemon.',
          );
          continue;
        }
        const { generation, isCurrent } = captureWorkspaceEntryCurrency(
          deps.workspaceRegistry,
          entry,
        );
        if (!generation || !isCurrent()) {
          results[index] = unavailable(selector, entry);
          continue;
        }
        const runtime = generation.runtime;
        if (!runtime.trusted) {
          results[index] = failedBatchMember(
            selector,
            entry,
            403,
            'untrusted_workspace',
            'Workspace is not trusted.',
          );
          continue;
        }
        activeTargets.push({
          index,
          workspace: selector,
          entry,
          runtime,
          isCurrent,
        });
      }

      const clones: Record<string, AutofixPrWatchesView> = Object.create(
        null,
      ) as Record<string, AutofixPrWatchesView>;

      const recordAvailable = (
        target: BatchActiveTarget,
        view: AutofixPrWatchesView,
      ): void => {
        if (!target.isCurrent()) {
          results[target.index] = unavailable(target.workspace, target.entry);
          return;
        }
        if (!view.available || !view.root) {
          results[target.index] = {
            workspace: target.workspace,
            workspaceId: target.runtime.workspaceId,
            cwd: target.runtime.workspaceCwd,
            available: false,
            ...(view.reason === 'not-a-repository'
              ? { reason: 'not-a-repository' as const }
              : {}),
          };
          return;
        }
        // Last available view wins: within a clone group the cache-verified
        // members record first and the unverified fallback runs after them,
        // so the fallback view is at least as fresh (a revived worktree's
        // new watch must not be dropped by an earlier cached view).
        clones[view.root] = view;
        results[target.index] = {
          workspace: target.workspace,
          workspaceId: target.runtime.workspaceId,
          cwd: target.runtime.workspaceCwd,
          available: true,
          cloneKey: view.root,
        };
      };

      const runIndividual = async (
        target: BatchActiveTarget,
      ): Promise<void> => {
        if (controller.signal.aborted) return;
        if (!target.isCurrent()) {
          results[target.index] = unavailable(target.workspace, target.entry);
          return;
        }
        try {
          const view = await listAutofixPrWatches(
            target.runtime.workspaceCwd,
            () => {
              if (!target.isCurrent()) {
                throw new WorkspaceGenerationClosedError();
              }
            },
          );
          recordAvailable(target, view);
        } catch (err) {
          if (isGenerationClosedError(err) || !target.isCurrent()) {
            results[target.index] = unavailable(target.workspace, target.entry);
            return;
          }
          writeStderrLine(
            `autofix-pr watches of ${target.runtime.workspaceCwd}: ${err instanceof Error ? err.message : String(err)}`,
          );
          results[target.index] = failedBatchMember(
            target.workspace,
            target.entry,
            500,
            'autofix_pr_watches_failed',
            'Could not read the autofix-pr watches of this workspace',
          );
        }
      };

      const cloneGroups = new Map<string, BatchActiveTarget[]>();
      const ungrouped: BatchActiveTarget[] = [];

      const resolutions = await Promise.all(
        activeTargets.map((target) =>
          resolveGitCommonDirAsync(target.runtime.workspaceCwd),
        ),
      );
      if (controller.signal.aborted) return;

      for (let i = 0; i < activeTargets.length; i += 1) {
        const target = activeTargets[i]!;
        const resolved = resolutions[i];
        if (resolved?.commonDir) {
          target.realCwd = resolved.realCwd;
          const group = cloneGroups.get(resolved.commonDir);
          if (group) {
            group.push(target);
          } else {
            cloneGroups.set(resolved.commonDir, [target]);
          }
        } else if (
          resolved?.definitelyNotRepo &&
          isConfirmedNonGitWorkspace(resolved.realCwd)
        ) {
          recordAvailable(target, {
            v: 1,
            available: false,
            reason: 'not-a-repository',
            watches: [],
          });
        } else {
          ungrouped.push(target);
        }
      }

      const workUnits: Array<() => Promise<void>> = [];

      for (const [commonDir, members] of cloneGroups.entries()) {
        workUnits.push(async () => {
          if (controller.signal.aborted) return;
          const live: BatchActiveTarget[] = [];
          for (const member of members) {
            if (!member.isCurrent()) {
              results[member.index] = unavailable(
                member.workspace,
                member.entry,
              );
            } else {
              live.push(member);
            }
          }
          if (live.length === 0) return;

          const rep = live[0]!;
          const liveRealCwds = live
            .map((member) => member.realCwd)
            .filter((cwd): cwd is string => cwd !== undefined);
          if (liveRealCwds.length > 0) {
            const cached = await tryReadCachedCloneWatches(
              commonDir,
              liveRealCwds,
            );
            if (controller.signal.aborted) return;
            if (cached) {
              const verified: BatchActiveTarget[] = [];
              const unverified: BatchActiveTarget[] = [];
              const cachedWorktreeRoots = new Set(cached.realWorktrees);
              for (const member of live) {
                if (!member.isCurrent()) {
                  results[member.index] = unavailable(
                    member.workspace,
                    member.entry,
                  );
                  continue;
                }
                if (
                  member.realCwd &&
                  isWithinOrEqualAny(member.realCwd, cachedWorktreeRoots)
                ) {
                  verified.push(member);
                } else {
                  unverified.push(member);
                }
              }
              for (const member of verified) {
                recordAvailable(member, cached.view);
              }
              for (const member of unverified) {
                await runIndividual(member);
              }
              return;
            }
          }

          const worktreesDirSigBefore = await statSigAsync(
            join(commonDir, 'worktrees'),
            false,
          ).catch(() => null);
          const before = readCloneBeforeListing(commonDir);
          const worktrees = await cloneWorktreesOf(rep.runtime.workspaceCwd);
          if (controller.signal.aborted) return;
          if (worktrees.length === 0) {
            if (cloneWatchesCache.get(commonDir) === before.entry) {
              evictCloneWatches(commonDir);
            }
            recordAvailable(rep, { v: 1, available: false, watches: [] });
            for (const other of live.slice(1)) {
              await runIndividual(other);
            }
            return;
          }

          const stillLive: BatchActiveTarget[] = [];
          for (const member of live) {
            if (!member.isCurrent()) {
              results[member.index] = unavailable(
                member.workspace,
                member.entry,
              );
            } else {
              stillLive.push(member);
            }
          }
          if (stillLive.length === 0) return;

          const incrementalBase = getReusableIncrementalBase(
            commonDir,
            worktrees,
            before,
          );
          const { realPathByWorktree, realWorktrees } =
            await resolveWorktreeRealPathsIncremental(
              worktrees,
              pathsWithoutMembershipChanges(
                incrementalBase?.worktreeByPath,
                incrementalBase?.coldWatches,
              ),
              WORKTREE_SCAN_CONCURRENCY,
            );

          const verified: BatchActiveTarget[] = [];
          const unverified: BatchActiveTarget[] = [];
          const freshWorktreeRoots = new Set(realWorktrees);
          for (const member of stillLive) {
            if (
              member.realCwd &&
              isWithinOrEqualAny(member.realCwd, freshWorktreeRoots)
            ) {
              verified.push(member);
            } else {
              unverified.push(member);
            }
          }

          if (verified.length > 0 && !controller.signal.aborted) {
            try {
              const verifiedRealCwds = verified
                .map((member) => member.realCwd)
                .filter((cwd): cwd is string => cwd !== undefined);
              const scan = incrementalBase
                ? await refreshCloneWatchesIncremental({
                    commonDir,
                    worktrees,
                    prevEntry: incrementalBase,
                    requestedRealCwds: verifiedRealCwds,
                    realPathByWorktree,
                  })
                : await coalesceCloneScan(worktrees, before);
              if (!controller.signal.aborted) {
                const view =
                  scan.reusedView ??
                  buildWatchesView(worktrees, scan.snapshot.outcome);
                await maybeStoreCloneWatches({
                  commonDir,
                  worktrees,
                  realWorktrees,
                  realPathByWorktree,
                  incrementalBase,
                  worktreesDirSigBefore,
                  before,
                  scan,
                  view,
                });
                for (const member of verified) {
                  recordAvailable(member, view);
                }
              }
            } catch (err) {
              writeStderrLine(
                `autofix-pr watches of ${rep.runtime.workspaceCwd}: ${err instanceof Error ? err.message : String(err)}`,
              );
              for (const member of verified) {
                if (!member.isCurrent()) {
                  results[member.index] = unavailable(
                    member.workspace,
                    member.entry,
                  );
                } else {
                  results[member.index] = failedBatchMember(
                    member.workspace,
                    member.entry,
                    500,
                    'autofix_pr_watches_failed',
                    'Could not read the autofix-pr watches of this workspace',
                  );
                }
              }
            }
          }

          for (const member of unverified) {
            await runIndividual(member);
          }
        });
      }

      for (const target of ungrouped) {
        workUnits.push(() => runIndividual(target));
      }

      let nextUnit = 0;
      const workerCount = Math.min(BATCH_CLONE_CONCURRENCY, workUnits.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextUnit < workUnits.length && !controller.signal.aborted) {
            const unit = workUnits[nextUnit++]!;
            await unit();
          }
        }),
      );

      if (controller.signal.aborted || res.writableEnded) return;

      // Re-validate every surviving member's currency after all concurrent
      // clone groups finish, so a workspace closed while another group was
      // still scanning cannot be serialized as available, and prune any clone
      // entry that is no longer referenced.
      for (const target of activeTargets) {
        const current = results[target.index];
        if (current && !('error' in current) && !target.isCurrent()) {
          results[target.index] = unavailable(target.workspace, target.entry);
        }
      }

      const referencedClones: Record<string, AutofixPrWatchesView> =
        Object.create(null) as Record<string, AutofixPrWatchesView>;
      for (const member of results) {
        if (
          member &&
          !('error' in member) &&
          member.available &&
          Object.hasOwn(clones, member.cloneKey) &&
          !Object.hasOwn(referencedClones, member.cloneKey)
        ) {
          referencedClones[member.cloneKey] = withHealth(
            clones[member.cloneKey]!,
            deps.readWatchEvidence,
          );
        }
      }

      applyReadHeaders(res);
      res.status(200).json({
        v: 1,
        clones: referencedClones,
        workspaces: results,
      } satisfies AutofixPrWatchesBatchResponse);
    } finally {
      req.off('aborted', abort);
      res.off('close', onClose);
    }
  });
}
