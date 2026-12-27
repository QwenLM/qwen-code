/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  STATE_FILE_RE,
  type ObservedWatchFileSig,
} from '../support/commands/autofix-pr/status.js';
import { runWithConcurrency } from '../concurrency.js';
import { statSigAsync } from '../support/serve/stat-cache-utils.js';
import type { ColdWorktreeWatch } from './autofix-pr-watches-observer.js';

/**
 * Minimum age of a `.qwen/tmp` directory's mtime before a matching `stat`
 * signature can skip `readdir`. Guards against coarse filesystem timestamp
 * resolution where a watch file is created in the same clock quantum as a
 * prior observation (the classic racy-git window).
 */
export const RACY_TMP_DIR_WINDOW_MS = 2_000;

/**
 * Duration after a worktree's creation or last observed `.qwen/tmp` activity
 * during which a watch-less worktree stays in the hot validation tier and is
 * checked on every cache hit. Older watch-less worktrees settle into the cold
 * tier.
 */
export const HOT_WORKTREE_GRACE_MS = 60_000;

/**
 * Bounded reuse window for settled cold worktrees (no watch files and past
 * both `HOT_WORKTREE_GRACE_MS` and `RACY_TMP_DIR_WINDOW_MS`). Within this
 * window, cache hits validate hot worktrees, requested worktrees, and observed
 * watch files on every poll while skipping repeated `stat` syscalls across
 * hundreds of dormant worktrees.
 */
export const COLD_WORKTREE_REVALIDATE_INTERVAL_MS = 10_000;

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

export interface CachedWorktreeRecord {
  worktree: string;
  realPath?: string;
  tmp: ObservedTmpWatchNames;
  wtMtimeMs: number | null;
  wtAbsent: boolean;
  hotUntilMs: number;
  lastValidatedAtMs: number;
}

type TmpDirProbe =
  | { kind: 'absent' }
  | { kind: 'dir'; dirSig: string; dirLatestMs: number }
  | { kind: 'error' };

type WorktreeDirProbe =
  | { kind: 'dir'; mtimeMs: number }
  | { kind: 'absent' }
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

async function probeWorktreeDirStat(wtPath: string): Promise<WorktreeDirProbe> {
  try {
    const st = await stat(wtPath);
    if (!st.isDirectory()) return { kind: 'absent' };
    return { kind: 'dir', mtimeMs: st.mtimeMs };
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

export function hasObservedWatchNames(tmp: ObservedTmpWatchNames): boolean {
  return tmp.names !== '' && tmp.names !== TMP_DIR_ABSENT;
}

export function unobservableWorktreeRecord(
  worktree: string,
  realPath?: string,
): CachedWorktreeRecord {
  return {
    worktree,
    realPath,
    tmp: {
      path: join(worktree, '.qwen', 'tmp'),
      names: '',
      dirSig: TMP_DIR_UNSTAT,
      dirLatestMs: null,
      observedAtMs: 0,
    },
    wtMtimeMs: null,
    wtAbsent: false,
    hotUntilMs: Number.POSITIVE_INFINITY,
    lastValidatedAtMs: 0,
  };
}

export async function observeWorktreeRecord(
  worktree: string,
  options: { isPrimary: boolean; isAdded: boolean; realPath?: string },
): Promise<CachedWorktreeRecord | null> {
  const tmpPath = join(worktree, '.qwen', 'tmp');
  const tmp = await observeTmpWatchTarget(tmpPath);
  if (tmp === null) return null;

  const nowMs = tmp.observedAtMs;
  const lastValidatedAtMs = nowMs;

  if (options.isPrimary || hasObservedWatchNames(tmp)) {
    return {
      worktree,
      realPath: options.realPath,
      tmp,
      wtMtimeMs: null,
      wtAbsent: false,
      hotUntilMs: Number.POSITIVE_INFINITY,
      lastValidatedAtMs,
    };
  }

  let wtMtimeMs: number | null = null;
  let wtAbsent = false;
  let hotUntilMs = options.isAdded ? nowMs + HOT_WORKTREE_GRACE_MS : 0;

  if (tmp.dirLatestMs !== null) {
    hotUntilMs = Math.max(hotUntilMs, tmp.dirLatestMs + HOT_WORKTREE_GRACE_MS);
  }

  // Only stat the worktree root when `.qwen/tmp` alone did not already put
  // this worktree into the hot grace window (or when `.qwen/tmp` is absent so
  // we need `wtMtimeMs` to enforce the racy-git boundary before settling cold).
  if (tmp.names === TMP_DIR_ABSENT || nowMs >= hotUntilMs) {
    const wtProbe = await probeWorktreeDirStat(worktree);
    if (wtProbe.kind === 'dir') {
      wtMtimeMs = wtProbe.mtimeMs;
      hotUntilMs = Math.max(
        hotUntilMs,
        wtProbe.mtimeMs + HOT_WORKTREE_GRACE_MS,
      );
    } else if (wtProbe.kind === 'absent') {
      wtAbsent = true;
    } else {
      hotUntilMs = Number.POSITIVE_INFINITY;
    }
  }

  return {
    worktree,
    realPath: options.realPath,
    tmp,
    wtMtimeMs,
    wtAbsent,
    hotUntilMs,
    lastValidatedAtMs,
  };
}

export function cloneWorktreeRecord(
  record: CachedWorktreeRecord,
): CachedWorktreeRecord {
  return {
    ...record,
    tmp: { ...record.tmp },
  };
}

export function isColdWorktreeRecord(
  record: CachedWorktreeRecord,
  isPrimary: boolean,
  nowMs: number,
): boolean {
  if (isPrimary) return false;
  if (hasObservedWatchNames(record.tmp)) return false;
  if (nowMs < record.hotUntilMs) return false;
  if (record.tmp.names !== TMP_DIR_ABSENT) {
    return isSettledDirSig(record.tmp.observedAtMs, record.tmp.dirLatestMs);
  }
  if (record.wtAbsent) return true;
  if (record.wtMtimeMs === null) return false;
  return record.tmp.observedAtMs - record.wtMtimeMs >= RACY_TMP_DIR_WINDOW_MS;
}

export function canSkipColdValidation(
  record: CachedWorktreeRecord,
  isPrimary: boolean,
  nowMs: number,
  watch?: ColdWorktreeWatch | null,
): boolean {
  if (!isColdWorktreeRecord(record, isPrimary, nowMs)) return false;
  const elapsed = nowMs - record.lastValidatedAtMs;
  return (
    elapsed >= 0 &&
    (watch
      ? watch.revision === watch.verifiedRevision
      : elapsed < COLD_WORKTREE_REVALIDATE_INTERVAL_MS)
  );
}

export function pathsWithoutMembershipChanges(
  records: Map<string, CachedWorktreeRecord> | undefined,
  watches: ReadonlyMap<string, ColdWorktreeWatch | null> | undefined,
): Map<string, CachedWorktreeRecord> | undefined {
  if (!records || !watches) return records;
  let paths = records;
  for (const [path, watch] of watches) {
    if (!watch?.membershipChanged) continue;
    if (paths === records) paths = new Map(records);
    paths.delete(path);
  }
  return paths;
}

export async function retainVerifiedColdWatches(
  records: readonly CachedWorktreeRecord[],
  watches: ReadonlyMap<string, ColdWorktreeWatch | null>,
  concurrency: number,
): Promise<Set<string>> {
  const retained = new Set<string>();
  if (watches.size === 0) return retained;
  await runWithConcurrency(records, concurrency, async (record) => {
    const watch = watches.get(record.worktree);
    if (
      watch &&
      record.realPath === record.worktree &&
      !hasObservedWatchNames(record.tmp) &&
      watch.revision === watch.verifiedRevision &&
      (await watch.coversCurrentDirectories())
    ) {
      retained.add(record.worktree);
    }
  });
  return retained;
}

export async function validateWorktreeRecord(
  record: CachedWorktreeRecord,
  forceRead = false,
): Promise<boolean> {
  const target = record.tmp;
  const probeStartedAtMs = Date.now();
  const probe = await probeTmpDirStat(target.path);
  if (probe.kind === 'absent') {
    if (target.names !== TMP_DIR_ABSENT) return false;
    target.observedAtMs = probeStartedAtMs;
    record.lastValidatedAtMs = probeStartedAtMs;
    return true;
  }
  if (
    !forceRead &&
    probe.kind === 'dir' &&
    target.names !== TMP_DIR_ABSENT &&
    probe.dirSig === target.dirSig &&
    isSettledDirSig(target.observedAtMs, target.dirLatestMs)
  ) {
    record.lastValidatedAtMs = probeStartedAtMs;
    return true;
  }
  const names = await observeTmpWatchNames(target.path);
  if (names === null || names !== target.names) {
    return false;
  }
  if (probe.kind === 'dir') {
    const dirChanged = probe.dirSig !== target.dirSig;
    target.dirSig = probe.dirSig;
    target.dirLatestMs = probe.dirLatestMs;
    target.observedAtMs = probeStartedAtMs;
    if (dirChanged) {
      record.hotUntilMs = Math.max(
        record.hotUntilMs,
        probe.dirLatestMs + HOT_WORKTREE_GRACE_MS,
      );
    }
  }
  record.lastValidatedAtMs = probeStartedAtMs;
  return true;
}

export async function validateWatchFileSigs(
  sigs: readonly ObservedWatchFileSig[],
  concurrency: number,
): Promise<boolean> {
  let mismatched = false;
  const shouldStop = () => mismatched;
  await runWithConcurrency(
    sigs,
    concurrency,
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
  return !mismatched;
}

export async function resolveWorktreeRealPathsIncremental(
  worktrees: readonly string[],
  prevWorktreeByPath: ReadonlyMap<string, CachedWorktreeRecord> | undefined,
  concurrency: number,
): Promise<{
  realPathByWorktree: Map<string, string | undefined>;
  realWorktrees: string[];
}> {
  const realPathByWorktree = new Map<string, string | undefined>();
  const toResolve: string[] = [];
  for (const wt of worktrees) {
    const prev = prevWorktreeByPath?.get(wt);
    if (prev) {
      realPathByWorktree.set(wt, prev.realPath);
    } else {
      toResolve.push(wt);
    }
  }
  if (toResolve.length > 0) {
    await runWithConcurrency(toResolve, concurrency, async (wt) => {
      realPathByWorktree.set(wt, await realpath(wt).catch(() => undefined));
    });
  }
  const realWorktrees: string[] = [];
  for (const wt of worktrees) {
    const rp = realPathByWorktree.get(wt);
    if (rp !== undefined) realWorktrees.push(rp);
  }
  return { realPathByWorktree, realWorktrees };
}

/**
 * Weak ETag over the time-invariant + live boolean fields of a watches view
 * (omits `now` so unchanged polls match `If-None-Match` while still busting
 * immediately when `checkedRecently` or `fix.fresh` flips).
 */
export function computeWatchesViewEtag<T extends { now?: string }>(
  view: T,
): string {
  const { now: _now, ...stable } = view;
  const digest = createHash('sha256')
    .update(JSON.stringify(stable))
    .digest('base64url')
    .slice(0, 27);
  return `W/"apw-${digest}"`;
}
