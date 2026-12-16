/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Response } from 'express';
import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  refreshWatchStatusTime,
  runStatusAsync,
  STATE_FILE_RE,
  type ObservedWatchFileSig,
  type StatusAsyncSnapshot,
  type StatusOutcome,
  type WatchStatus,
  type WatchTimeInputs,
} from '../../commands/autofix-pr/status.js';
import * as autofixPrState from '../../commands/autofix-pr/state.js';
import { sanitizedGitEnv } from '@qwen-code/serve/support/commands/review/lib/sanitized-git-env.js';
import { runWithConcurrency } from '../concurrency.js';
import { setBoundedLru, statSigAsync, touchLru } from '../stat-cache-utils.js';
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
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { applyReadHeaders } from './workspace-file-read.js';

const execFileAsync = promisify(execFile);

/** One `git worktree list`: a hang must not hold the page. */
const GIT_TIMEOUT_MS = 10_000;
const WORKTREE_SCAN_CONCURRENCY = 16;
const BATCH_CLONE_CONCURRENCY = 4;
const MAX_GIT_POINTER_BYTES = 4096;
/**
 * Hard ceiling on a cached snapshot's age, not the freshness signal: every hit
 * re-validates clone membership, each worktree's watch-state file names, and
 * every watch file's stat signature. It only backstops changes that validation
 * does not observe: an in-place edit keeping inode, size, mtime and ctime on a
 * coarse-granularity filesystem, or a change that makes git itself refuse the
 * repository while every recorded signature stays put.
 *
 * Five times the Web Shell's slowest ambient cadence
 * (`AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS = 60_000`), so steady polling lands
 * inside the window instead of expiring on every poll.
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
  tmpWatchNames: ObservedTmpWatchNames[] | null;
}

/**
 * Minimum age of a `.qwen/tmp` directory's mtime before a matching `stat`
 * signature can skip `readdir`. Guards against coarse filesystem timestamp
 * resolution where a watch file is created in the same clock quantum as a
 * prior observation (the classic racy-git window).
 */
export const RACY_TMP_DIR_WINDOW_MS = 2_000;

/**
 * The watch-state file names a worktree's `.qwen/tmp` held, sorted and joined.
 * Names rather than the directory's stat signature: a shared clone's siblings
 * write unrelated scratch into the same directory, and a directory mtime would
 * invalidate the whole clone cache on every such write.
 */
interface ObservedTmpWatchNames {
  path: string;
  names: string;
  dirSig: string;
  dirLatestMs: number | null;
  observedAtMs: number;
}

interface CachedCloneWatchesEntry {
  commonDir: string;
  realWorktrees: string[];
  worktreesDirSig: string;
  tmpWatchNames: ObservedTmpWatchNames[];
  watchFileSigs: ObservedWatchFileSig[];
  baseView: AutofixPrWatchesView;
  watchTimeInputs: WatchTimeInputs[];
  expiresAt: number;
}

// Single-flight coalescing across concurrent requests for workspaces sharing
// the same git clone, paired with a fingerprint-validated cache keyed by
// canonical `commonDir`. Every hit verifies `<commonDir>/worktrees`, each
// worktree's `.qwen/tmp` (`stat`-first with a racy-mtime guard, falling back
// to `readdir` when dirty or fresh), and every observed watch file's stat
// signature plus the TTL ceiling before serving a time-refreshed view.
const inFlightCloneScans = new Map<string, Promise<CloneScanResult>>();
const inFlightCloneValidations = new WeakMap<
  CachedCloneWatchesEntry,
  Promise<boolean>
>();
const cloneWatchesCache = new Map<string, CachedCloneWatchesEntry>();
const nonGitWorkspaceCache = new Map<string, number>();
const NON_GIT_WORKSPACE_CACHE_MAX_ENTRIES = 128;

export function clearAutofixPrWatchesCacheForTesting(): void {
  cloneWatchesCache.clear();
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

/**
 * A `.qwen/tmp` that is not there, as distinct from one that is there and holds
 * no watch. Collapsing the two hides a worktree whose directory disappeared:
 * `git worktree move` rewrites the admin entry's `gitdir` without touching the
 * admin directory's own signature, so for a worktree that had a `.qwen/tmp` the
 * disappearance is the only signal that the cached worktree list went stale. A
 * worktree that never had one stays absent across a move and is not caught here;
 * that shape is bounded by the ceiling and disclosed in the design. No name join
 * can equal this — file names are non-empty and cannot contain NUL.
 */
const TMP_DIR_ABSENT = '\u0000absent';
const TMP_DIR_UNSTAT = '\u0000unstat';

type TmpDirProbe =
  | { kind: 'absent' }
  | { kind: 'dir'; dirSig: string; dirLatestMs: number }
  | { kind: 'error' };

async function probeTmpDirStat(tmpPath: string): Promise<TmpDirProbe> {
  try {
    const st = await stat(tmpPath);
    if (!st.isDirectory()) return { kind: 'absent' };
    return {
      kind: 'dir',
      dirSig: `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
      dirLatestMs: st.mtimeMs,
    };
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' };
    return { kind: 'error' };
  }
}

function isSettledDirSig(
  observedAtMs: number,
  dirLatestMs: number | null,
): boolean {
  return (
    dirLatestMs !== null && observedAtMs - dirLatestMs >= RACY_TMP_DIR_WINDOW_MS
  );
}

/**
 * Watch-state file names under `tmpPath`, or `null` when the path cannot be
 * observed at all. An absent directory costs one failed `readdir` and nothing
 * else.
 *
 * A directory that can be stat'ed but not listed reads as no names: it holds no
 * watch this listing could read, because `runStatusAsync` skips a non-primary
 * root it cannot list. Refusing to cache over it would let one such sibling on a
 * shared clone force a full cold scan on every poll.
 */
async function observeTmpWatchNames(tmpPath: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(tmpPath);
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return TMP_DIR_ABSENT;
    try {
      return (await stat(tmpPath)).isDirectory() ? '' : null;
    } catch {
      return null;
    }
  }
  return entries
    .filter((name) => STATE_FILE_RE.test(name))
    .sort()
    .join('\0');
}

async function observeTmpWatchTarget(
  tmpPath: string,
): Promise<ObservedTmpWatchNames | null> {
  // Capture `stat` BEFORE `readdir` so a concurrent write during enumeration
  // cannot be stamped with a post-write directory signature.
  const observedAtMs = Date.now();
  const probe = await probeTmpDirStat(tmpPath);
  if (probe.kind === 'absent') {
    return {
      path: tmpPath,
      names: TMP_DIR_ABSENT,
      dirSig: TMP_DIR_ABSENT,
      dirLatestMs: null,
      observedAtMs,
    };
  }
  const names = await observeTmpWatchNames(tmpPath);
  if (names === null) return null;
  if (names === TMP_DIR_ABSENT) {
    return {
      path: tmpPath,
      names: TMP_DIR_ABSENT,
      dirSig: TMP_DIR_ABSENT,
      dirLatestMs: null,
      observedAtMs,
    };
  }
  return {
    path: tmpPath,
    names,
    dirSig: probe.kind === 'dir' ? probe.dirSig : TMP_DIR_UNSTAT,
    dirLatestMs: probe.kind === 'dir' ? probe.dirLatestMs : null,
    observedAtMs,
  };
}

async function validateTmpWatchTarget(
  target: ObservedTmpWatchNames,
): Promise<boolean> {
  const probe = await probeTmpDirStat(target.path);
  if (probe.kind === 'absent') {
    return target.names === TMP_DIR_ABSENT;
  }
  if (
    probe.kind === 'dir' &&
    target.names !== TMP_DIR_ABSENT &&
    probe.dirSig === target.dirSig &&
    isSettledDirSig(target.observedAtMs, target.dirLatestMs)
  ) {
    return true;
  }
  const names = await observeTmpWatchNames(target.path);
  if (names === null || names !== target.names) {
    return false;
  }
  if (probe.kind === 'dir') {
    target.dirSig = probe.dirSig;
    target.dirLatestMs = probe.dirLatestMs;
    target.observedAtMs = Date.now();
  }
  return true;
}

async function scanCloneWatchesAsync(
  worktrees: string[],
): Promise<CloneScanResult> {
  // Capture pre-scan watch-state names for every worktree before vouching and
  // reading, so any concurrent or later addition/removal invalidates the cache
  // immediately, and reuse them to pick the siblings worth reading.
  const namesByRoot = new Map<string, string[]>();
  const tmpWatchNames: ObservedTmpWatchNames[] = new Array(worktrees.length);
  let tmpNamesOk = true;
  await runWithConcurrency(
    worktrees,
    WORKTREE_SCAN_CONCURRENCY,
    async (wt, idx) => {
      const tmpPath = join(wt, '.qwen', 'tmp');
      const observed = await observeTmpWatchTarget(tmpPath);
      if (observed === null) {
        tmpNamesOk = false;
        tmpWatchNames[idx] = {
          path: tmpPath,
          names: '',
          dirSig: TMP_DIR_UNSTAT,
          dirLatestMs: null,
          observedAtMs: 0,
        };
        return;
      }
      if (observed.names !== '' && observed.names !== TMP_DIR_ABSENT) {
        namesByRoot.set(wt, observed.names.split('\0'));
      }
      tmpWatchNames[idx] = observed;
    },
  );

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
      tmpWatchNames: tmpNamesOk ? tmpWatchNames : null,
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
    tmpWatchNames: tmpNamesOk ? tmpWatchNames : null,
  };
}

function coalesceCloneScan(worktrees: string[]): Promise<CloneScanResult> {
  const key = worktrees.join('\0');
  const existing = inFlightCloneScans.get(key);
  if (existing) return existing;
  const pending = scanCloneWatchesAsync(worktrees).finally(() => {
    if (inFlightCloneScans.get(key) === pending) {
      inFlightCloneScans.delete(key);
    }
  });
  inFlightCloneScans.set(key, pending);
  return pending;
}

async function validateCachedCloneEntry(
  entry: CachedCloneWatchesEntry,
): Promise<boolean> {
  let currentWorktreesDirSig: string;
  try {
    currentWorktreesDirSig = await statSigAsync(
      join(entry.commonDir, 'worktrees'),
      false,
    );
  } catch {
    return false;
  }
  if (currentWorktreesDirSig !== entry.worktreesDirSig) {
    return false;
  }

  let mismatched = false;
  const shouldStop = () => mismatched;
  await runWithConcurrency(
    entry.tmpWatchNames,
    WORKTREE_SCAN_CONCURRENCY,
    async (target) => {
      if (!(await validateTmpWatchTarget(target))) {
        mismatched = true;
      }
    },
    { shouldStop },
  );
  if (!mismatched) {
    await runWithConcurrency(
      entry.watchFileSigs,
      WORKTREE_SCAN_CONCURRENCY,
      async (target) => {
        try {
          const currentSig = await statSigAsync(
            target.path,
            target.followSymlinks,
          );
          if (currentSig !== target.sig) {
            mismatched = true;
          }
        } catch {
          mismatched = true;
        }
      },
      { shouldStop },
    );
  }
  return !mismatched;
}

function coalesceCloneValidation(
  entry: CachedCloneWatchesEntry,
): Promise<boolean> {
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

async function tryReadCachedCloneWatches(
  commonDir: string,
  realCwd: string,
): Promise<{ view: AutofixPrWatchesView; realWorktrees: string[] } | null> {
  const entry = cloneWatchesCache.get(commonDir);
  if (!entry) return null;
  const now = Date.now();
  if (now >= entry.expiresAt) {
    cloneWatchesCache.delete(commonDir);
    return null;
  }
  if (!entry.realWorktrees.some((wt) => isPathWithinOrEqual(realCwd, wt))) {
    return null;
  }

  const valid = await coalesceCloneValidation(entry);
  if (!valid || cloneWatchesCache.get(commonDir) !== entry) {
    return null;
  }

  touchLru(cloneWatchesCache, commonDir, entry);
  const refreshedAt = Date.now();
  const refreshedView: AutofixPrWatchesView = {
    ...entry.baseView,
    now: new Date(refreshedAt).toISOString(),
    watches: entry.baseView.watches.map((watch, idx) =>
      refreshWatchStatusTime(watch, entry.watchTimeInputs[idx]!, refreshedAt),
    ),
  };
  return { view: refreshedView, realWorktrees: entry.realWorktrees };
}

async function resolveRealWorktrees(worktrees: string[]): Promise<string[]> {
  return (
    await Promise.all(
      worktrees.map((wt) => realpath(wt).catch(() => undefined)),
    )
  ).filter((wt): wt is string => wt !== undefined);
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
  worktreesDirSigBefore: string | null;
  scan: CloneScanResult;
  view: AutofixPrWatchesView;
  containedCwd?: string;
}): Promise<void> {
  const { worktreesDirSigBefore, scan } = params;
  if (
    worktreesDirSigBefore === null ||
    scan.tmpWatchNames === null ||
    !scan.snapshot.cacheable ||
    params.worktrees.length === 0
  ) {
    return;
  }
  const [realWorktrees, primary] = await Promise.all([
    params.realWorktrees ?? resolveRealWorktrees(params.worktrees),
    resolveGitCommonDirAsync(params.worktrees[0]!),
  ]);
  if (realWorktrees.length === 0 || primary?.commonDir !== params.commonDir) {
    return;
  }
  const containedCwd = params.containedCwd;
  if (
    containedCwd !== undefined &&
    !realWorktrees.some((wt) => isPathWithinOrEqual(containedCwd, wt))
  ) {
    return;
  }
  storeCachedCloneWatches({
    commonDir: params.commonDir,
    realWorktrees,
    worktreesDirSig: worktreesDirSigBefore,
    tmpWatchNames: scan.tmpWatchNames,
    snapshot: scan.snapshot,
    view: params.view,
  });
}

function storeCachedCloneWatches(params: {
  commonDir: string;
  realWorktrees: string[];
  worktreesDirSig: string;
  tmpWatchNames: ObservedTmpWatchNames[];
  snapshot: StatusAsyncSnapshot;
  view: AutofixPrWatchesView;
}): void {
  setBoundedLru(
    cloneWatchesCache,
    params.commonDir,
    {
      commonDir: params.commonDir,
      realWorktrees: params.realWorktrees,
      worktreesDirSig: params.worktreesDirSig,
      tmpWatchNames: params.tmpWatchNames,
      watchFileSigs: params.snapshot.observedFileSigs,
      baseView: params.view,
      watchTimeInputs: params.snapshot.watchTimeInputs,
      expiresAt: Date.now() + AUTOFIX_PR_WATCHES_CACHE_TTL_MS,
    },
    MAX_CLONE_CACHE_ENTRIES,
  );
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

type WatchHealth =
  | 'initializing'
  | 'watching'
  | 'fixing'
  | 'stalled'
  | 'degraded'
  | 'needs_human'
  | 'paused'
  | 'completed';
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
    }
  | BatchMemberFailure;

export interface AutofixPrWatchesBatchResponse {
  v: 1;
  /** Deduplicated clone watch listings keyed by clone `root`. */
  clones: Record<string, AutofixPrWatchesView>;
  /** Per-selector results in request order. */
  workspaces: AutofixPrWatchesBatchMember[];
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
  const { snapshot, tmpWatchNames } = await coalesceCloneScan(worktrees);
  if (!tmpWatchNames || !snapshot.cacheable)
    return { v: 1, available: false, watches: [] };
  const counts = new Map<string, number>();
  for (const { names } of tmpWatchNames) {
    for (const name of names.split('\0')) {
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
    const cached = await tryReadCachedCloneWatches(commonDir, resolved.realCwd);
    if (cached) {
      assertGenerationOpen?.();
      return cached.view;
    }
  }

  const worktreesDirSigBefore = commonDir
    ? await statSigAsync(join(commonDir, 'worktrees'), false).catch(() => null)
    : null;
  const worktrees = await cloneWorktreesOf(cwd);
  assertGenerationOpen?.();
  if (worktrees.length === 0) {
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
  const scan = await coalesceCloneScan(worktrees);
  assertGenerationOpen?.();
  const view = buildWatchesView(worktrees, scan.snapshot.outcome);

  if (commonDir && resolved.realCwd) {
    await maybeStoreCloneWatches({
      commonDir,
      worktrees,
      worktreesDirSigBefore,
      scan,
      view,
      containedCwd: resolved.realCwd,
    });
  }
  return view;
}

async function respond(
  res: Response,
  cwd: string,
  assertGenerationOpen?: () => void,
  read?: ReadWatchEvidence,
): Promise<void> {
  applyReadHeaders(res);
  try {
    const view = await listAutofixPrWatches(cwd, assertGenerationOpen);
    assertGenerationOpen?.();
    res.status(200).json(withHealth(view, read));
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
  app.get('/autofix-pr/watches', async (_req, res) => {
    if (deps.isWorkspaceTrusted && !deps.isWorkspaceTrusted()) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    await respond(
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
          };
          return;
        }
        if (!Object.hasOwn(clones, view.root)) {
          clones[view.root] = view;
        }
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
          recordAvailable(target, { v: 1, available: false, watches: [] });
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
          if (rep.realCwd) {
            const cached = await tryReadCachedCloneWatches(
              commonDir,
              rep.realCwd,
            );
            if (controller.signal.aborted) return;
            if (cached) {
              const verified: BatchActiveTarget[] = [];
              const unverified: BatchActiveTarget[] = [];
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
                  cached.realWorktrees.some((wt) =>
                    isPathWithinOrEqual(member.realCwd!, wt),
                  )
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
          const worktrees = await cloneWorktreesOf(rep.runtime.workspaceCwd);
          if (controller.signal.aborted) return;
          if (worktrees.length === 0) {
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

          const realWorktrees = await resolveRealWorktrees(worktrees);

          const verified: BatchActiveTarget[] = [];
          const unverified: BatchActiveTarget[] = [];
          for (const member of stillLive) {
            if (
              member.realCwd &&
              realWorktrees.some((wt) =>
                isPathWithinOrEqual(member.realCwd!, wt),
              )
            ) {
              verified.push(member);
            } else {
              unverified.push(member);
            }
          }

          if (verified.length > 0 && !controller.signal.aborted) {
            try {
              const scan = await coalesceCloneScan(worktrees);
              if (!controller.signal.aborted) {
                const view = buildWatchesView(worktrees, scan.snapshot.outcome);
                await maybeStoreCloneWatches({
                  commonDir,
                  worktrees,
                  realWorktrees,
                  worktreesDirSigBefore,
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
