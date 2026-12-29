/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { NO_EXEC_CONFIG } from '../utils/gitUtils.js';
import { runGit } from '../utils/git-branches.js';
import {
  isNonGitSnapshotAnchorError,
  withWorktreeSnapshotAnchorOp,
} from './worktree-snapshot-anchor-lock.js';
import { readWorktreeSession } from './worktreeSessionService.js';

export const WORKTREE_SNAPSHOT_ARCHIVE_SUFFIX = '.worktree-snapshot.tar.gz';
export const WORKTREE_SNAPSHOT_META_SUFFIX = '.worktree-snapshot.json';
export const DEFAULT_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_SNAPSHOT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_SNAPSHOT_PRUNE_GRACE_MS = 10 * 60 * 1000;

const SNAPSHOT_REF_PREFIX = 'refs/qwen-worktree-snapshots/';
const SAFE_REF_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

const SNAPSHOT_STEM_PATTERN = /^(.+)\.(\d+)\.(\d+)$/;

function parseSnapshotEntryName(
  name: string,
): { stem: string; sessionId: string; archiveKey: string } | undefined {
  let stem: string;
  if (name.endsWith(WORKTREE_SNAPSHOT_ARCHIVE_SUFFIX)) {
    stem = name.slice(0, -WORKTREE_SNAPSHOT_ARCHIVE_SUFFIX.length);
  } else if (name.endsWith(WORKTREE_SNAPSHOT_META_SUFFIX)) {
    stem = name.slice(0, -WORKTREE_SNAPSHOT_META_SUFFIX.length);
  } else {
    return undefined;
  }
  const match = SNAPSHOT_STEM_PATTERN.exec(stem);
  const sessionId = match?.[1];
  if (!stem || !sessionId) return undefined;
  return {
    stem,
    sessionId,
    archiveKey: `${stem}${WORKTREE_SNAPSHOT_ARCHIVE_SUFFIX}`,
  };
}

/** Return whether a path is a prune-recognized snapshot member of a session. */
export function isWorktreeSnapshotFileForSessionSync(
  filePath: string,
  sessionId: string,
): boolean {
  if (!sessionId) return false;
  const parsed = parseSnapshotEntryName(path.basename(filePath));
  if (parsed?.sessionId !== sessionId) return false;
  // Missing files do not need anchors; any other read failure propagates so
  // callers cannot mistake an unreadable path for empty snapshot storage.
  return (
    fsSync.lstatSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false
  );
}

export async function readSnapshotDirectoryEntries(
  dir: string,
): Promise<readonly string[]> {
  try {
    return await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function hasSnapshotFileForSessionInEntries(
  dir: string,
  sessionId: string,
  entries: readonly string[],
): Promise<boolean> {
  const candidates = entries.filter((entry) =>
    entry.startsWith(`${sessionId}.`),
  );
  if (
    candidates.some((entry) =>
      isWorktreeSnapshotFileForSessionSync(path.join(dir, entry), sessionId),
    )
  ) {
    return true;
  }
  // Recovery accepts nonnumeric stems that pruning deliberately does not delete.
  // A regular archive can still need its base ref when its metadata is missing or
  // unreadable: that uncertainty is not evidence of a consumerless ref.
  for (const entry of candidates) {
    // A dotted numeric sibling belongs to that parsed session, not to a legacy
    // stem of the shorter prefix. Unknown nonnumeric archives stay fail-closed.
    if (
      parseSnapshotEntryName(entry) !== undefined ||
      !entry.endsWith(WORKTREE_SNAPSHOT_ARCHIVE_SUFFIX)
    ) {
      continue;
    }
    try {
      if ((await fs.lstat(path.join(dir, entry))).isFile()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}

/**
 * Return whether a directory contains a regular snapshot member that can retain
 * its anchor. Missing directories and entries are absent; other I/O errors
 * propagate so callers cannot mistake unreadable snapshot state for absence.
 */
export async function hasWorktreeSnapshotFileForSession(
  dir: string,
  sessionId: string,
): Promise<boolean> {
  if (!sessionId) return false;
  const entries = await readSnapshotDirectoryEntries(dir);
  return hasSnapshotFileForSessionInEntries(dir, sessionId, entries);
}

export interface WorktreeSnapshotDirIndex {
  readonly byDir: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
}

function normalizeSnapshotDirKey(dir: string): string {
  return path.resolve(dir) || dir;
}

/**
 * Builds a single-pass async snapshot index across `directories` so bulk
 * session deletion enumerates each directory once instead of O(N) times.
 */
export async function buildWorktreeSnapshotDirIndex(
  directories: readonly string[],
): Promise<WorktreeSnapshotDirIndex> {
  const byDir = new Map<string, Map<string, string[]>>();
  for (const rawDir of directories) {
    const dirKey = normalizeSnapshotDirKey(rawDir);
    if (byDir.has(dirKey)) continue;
    const bySession = new Map<string, string[]>();
    let entries: string[];
    try {
      entries = await fsSync.promises.readdir(rawDir);
    } catch {
      byDir.set(dirKey, bySession);
      continue;
    }
    for (const name of entries) {
      const parsed = parseSnapshotEntryName(name);
      if (!parsed) continue;
      let list = bySession.get(parsed.sessionId);
      if (!list) {
        list = [];
        bySession.set(parsed.sessionId, list);
      }
      list.push(name);
    }
    byDir.set(dirKey, bySession);
  }
  return { byDir };
}

/**
 * Asynchronously removes any `.worktree-snapshot.{tar.gz,json}` files
 * belonging to `sessionId` inside `chatsDir` (best-effort; ignores missing
 * directories and individual unlink errors). Reuses `snapshotIndex` when it
 * covers `chatsDir` instead of re-enumerating the directory.
 */
export async function removeWorktreeSnapshotsForSession(
  chatsDir: string,
  sessionId: string,
  snapshotIndex?: WorktreeSnapshotDirIndex,
  options?: { syncUnlink?: boolean; assertCleanupOwned?: () => void },
): Promise<number> {
  if (!sessionId) return 0;
  let names: readonly string[];
  const indexedDir = snapshotIndex?.byDir.get(
    normalizeSnapshotDirKey(chatsDir),
  );
  if (indexedDir !== undefined) {
    names = indexedDir.get(sessionId) ?? [];
  } else {
    let entries: string[];
    try {
      entries = await fsSync.promises.readdir(chatsDir);
    } catch {
      return 0;
    }
    names = entries.filter((name) => {
      const parsed = parseSnapshotEntryName(name);
      return parsed !== undefined && parsed.sessionId === sessionId;
    });
  }
  let removed = 0;
  for (const name of names) {
    options?.assertCleanupOwned?.();
    const filePath = path.join(chatsDir, name);
    try {
      if (options?.syncUnlink) {
        fsSync.unlinkSync(filePath);
      } else {
        await fsSync.promises.unlink(filePath);
      }
      removed += 1;
    } catch {
      // Best-effort cleanup alongside sidecar deletion.
    }
  }
  return removed;
}

/**
 * Asynchronously removes a session's worktree sidecars and the snapshot pairs
 * beside them, for every supplied archive-state path. Missing sidecars stay
 * silent; other unlink failures are reported through `warn` without aborting
 * the cleanup. When a sidecar was present in a directory, a fresh async scan
 * runs instead of reusing `snapshotIndex` so snapshots captured after pre-scan
 * cannot be missed.
 */
export async function removeWorktreeSidecarsAndSnapshots(
  sidecarPaths: readonly string[],
  sessionId: string,
  warn: (message: string) => void,
  snapshotIndex?: WorktreeSnapshotDirIndex,
  options?: {
    syncSidecarUnlink?: boolean;
    assertCleanupOwned?: () => void;
  },
): Promise<void> {
  const prune = await removeWorktreeSidecars(
    sidecarPaths,
    sessionId,
    warn,
    snapshotIndex,
    options,
  );
  await prune();
}

export async function removeWorktreeSidecars(
  sidecarPaths: readonly string[],
  sessionId: string,
  warn: (message: string) => void,
  snapshotIndex?: WorktreeSnapshotDirIndex,
  options?: {
    syncSidecarUnlink?: boolean;
    assertCleanupOwned?: () => void;
  },
): Promise<() => Promise<void>> {
  const directories = new Map<string, WorktreeSnapshotDirIndex | undefined>();
  for (const sidecar of sidecarPaths) {
    options?.assertCleanupOwned?.();
    let present = false;
    if (options?.syncSidecarUnlink) {
      try {
        present =
          fsSync.lstatSync(sidecar, { throwIfNoEntry: false }) !== undefined;
      } catch {
        present = false;
      }
      if (present) {
        try {
          fsSync.unlinkSync(sidecar);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            warn(
              `worktree sidecar not removed: ${sidecar}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      }
    } else {
      try {
        await fsSync.promises.lstat(sidecar);
        present = true;
      } catch {
        present = false;
      }
      options?.assertCleanupOwned?.();
      if (present) {
        try {
          await fsSync.promises.unlink(sidecar);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            warn(
              `worktree sidecar not removed: ${sidecar}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        options?.assertCleanupOwned?.();
      }
    }
    directories.set(path.dirname(sidecar), present ? undefined : snapshotIndex);
  }
  return async () => {
    for (const [dir, index] of directories) {
      await removeWorktreeSnapshotsForSession(dir, sessionId, index, {
        ...(options?.syncSidecarUnlink ? { syncUnlink: true } : {}),
        ...(options?.assertCleanupOwned
          ? { assertCleanupOwned: options.assertCleanupOwned }
          : {}),
      });
    }
  };
}

/**
 * Synchronously removes any `.worktree-snapshot.{tar.gz,json}` files belonging
 * to `sessionId` inside `chatsDir` (best-effort; ignores missing directories
 * and individual unlink errors).
 */
export function removeWorktreeSnapshotsForSessionSync(
  chatsDir: string,
  sessionId: string,
): number {
  if (!sessionId) return 0;
  let entries: string[];
  try {
    entries = fsSync.readdirSync(chatsDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    const parsed = parseSnapshotEntryName(name);
    if (!parsed || parsed.sessionId !== sessionId) continue;
    try {
      fsSync.unlinkSync(path.join(chatsDir, name));
      removed += 1;
    } catch {
      // Best-effort cleanup alongside sidecar deletion.
    }
  }
  return removed;
}

function snapshotRefName(sessionId: string): string | undefined {
  if (!SAFE_REF_SESSION_ID_RE.test(sessionId)) return undefined;
  return `${SNAPSHOT_REF_PREFIX}${sessionId}`;
}

/**
 * Anchors an unreachable detached commit under
 * `refs/qwen-worktree-snapshots/<sessionId>` so `git gc` will not collect the
 * base commit needed by a delta worktree snapshot. Skips anchoring when the
 * commit is already reachable from any local branch, remote-tracking branch,
 * or tag. A failed anchor write propagates instead of letting cleanup
 * delete an unprotected checkout.
 */
export async function anchorDetachedSnapshotCommit(
  repoDir: string,
  sessionId: string,
  commitSha: string,
): Promise<boolean> {
  const ref = snapshotRefName(sessionId);
  if (!ref || !/^[0-9a-f]{40,64}$/i.test(commitSha)) return false;
  const reachable = await runGit(repoDir, [
    ...NO_EXEC_CONFIG,
    '--no-optional-locks',
    'for-each-ref',
    '--count=1',
    '--contains',
    commitSha,
    '--format=%(refname)',
    'refs/heads',
    'refs/remotes',
    'refs/tags',
  ]);
  if (reachable.trim().length > 0) return false;
  await runGit(repoDir, [...NO_EXEC_CONFIG, 'update-ref', ref, commitSha]);
  return true;
}

/**
 * Best-effort deletes the detached snapshot anchor ref for `sessionId`.
 */
export async function unanchorDetachedSnapshotCommit(
  repoDir: string,
  sessionId: string,
): Promise<void> {
  const ref = snapshotRefName(sessionId);
  if (!ref) return;
  try {
    await runGit(repoDir, [...NO_EXEC_CONFIG, 'update-ref', '-d', ref]);
  } catch {
    // Ref may not exist or repo may no longer be accessible.
  }
}

/** Restore the captured object when a membership intent races the deletion. */
export class SnapshotAnchorRestoreError extends Error {
  constructor(
    readonly repoDir: string,
    readonly ref: string,
    readonly sessionId: string,
    readonly previousObject: string,
    cause: unknown,
    readonly retryable = true,
  ) {
    super(`Failed to restore snapshot ref ${ref} in ${repoDir}`, { cause });
    this.name = 'SnapshotAnchorRestoreError';
  }
}

export async function restoreDetachedSnapshotAnchorCommit(
  repoDir: string,
  sessionId: string,
  previousObject: string,
): Promise<void> {
  const ref = `${SNAPSHOT_REF_PREFIX}${sessionId}`;
  const readRef = async () =>
    (
      await runGit(repoDir, [
        ...NO_EXEC_CONFIG,
        'for-each-ref',
        '--format=%(objectname)',
        ref,
      ])
    ).trim();
  try {
    if (await readRef()) return;
    // A failed deletion can share its sessionId with a later capture.
    try {
      await runGit(repoDir, [
        ...NO_EXEC_CONFIG,
        'update-ref',
        ref,
        previousObject,
        '0'.repeat(previousObject.length),
      ]);
    } catch (error) {
      if (await readRef()) return;
      try {
        await runGit(repoDir, [
          ...NO_EXEC_CONFIG,
          'cat-file',
          '-e',
          `${previousObject}^{commit}`,
        ]);
      } catch (missingObjectError) {
        const message =
          missingObjectError instanceof Error
            ? missingObjectError.message
            : String(missingObjectError);
        if (
          /(?:not a valid object name|bad object|invalid object|does not exist)/i.test(
            message,
          )
        ) {
          throw new SnapshotAnchorRestoreError(
            repoDir,
            ref,
            sessionId,
            previousObject,
            missingObjectError,
            false,
          );
        }
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof SnapshotAnchorRestoreError) throw error;
    throw new SnapshotAnchorRestoreError(
      repoDir,
      ref,
      sessionId,
      previousObject,
      error,
    );
  }
}

export async function unanchorDetachedSnapshotCommitWithRestore(
  repoDir: string,
  sessionId: string,
  canUnanchor: () => boolean = () => true,
): Promise<void> {
  if (!canUnanchor()) return;
  const ref = snapshotRefName(sessionId);
  if (!ref) return;
  let previousObject: string;
  try {
    previousObject = (
      await runGit(repoDir, [
        ...NO_EXEC_CONFIG,
        'for-each-ref',
        '--format=%(objectname)',
        ref,
      ])
    ).trim();
  } catch (error) {
    if (isNonGitSnapshotAnchorError(error)) return;
    throw error;
  }
  if (!previousObject) return;
  if (!/^[0-9a-f]{40,64}$/i.test(previousObject)) {
    throw new Error(`Snapshot anchor ${ref} has no commit object`);
  }
  if (!canUnanchor()) return;
  await unanchorDetachedSnapshotCommit(repoDir, sessionId);
  if (canUnanchor()) return;
  await restoreDetachedSnapshotAnchorCommit(repoDir, sessionId, previousObject);
}

export interface PruneWorktreeSnapshotsOptions {
  directories: ReadonlyArray<{
    dir: string;
    archiveState: 'active' | 'archived';
  }>;
  referencedArchiveKeys?: ReadonlySet<string>;
  maxAgeMs?: number;
  maxTotalBytes?: number;
  graceWindowMs?: number;
  nowMs?: number;
  repoDir?: string;
  /** Execute anchor removal inside a repository's consumer-critical section. */
  withSnapshotConsumers?: <T>(
    operation: (
      directories: readonly string[] | undefined,
      canUnanchor: () => boolean,
    ) => Promise<T>,
    resolvedRepoCommonDir?: string,
  ) => Promise<T>;
}

export interface PruneWorktreeSnapshotsReport {
  removedGroups: number;
  removedFiles: number;
  freedBytes: number;
}

export class WorktreeSnapshotPruneError extends Error {
  readonly code?: string;

  constructor(
    readonly partialReport: PruneWorktreeSnapshotsReport,
    cause: unknown,
  ) {
    super(
      `Worktree snapshot pruning stopped after partial removal: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause },
    );
    this.name = 'WorktreeSnapshotPruneError';
    this.code = (cause as NodeJS.ErrnoException | undefined)?.code;
  }
}

interface SnapshotGroup {
  dir: string;
  archiveState: 'active' | 'archived';
  stem: string;
  archiveKey: string;
  sessionId: string;
  files: Array<{ filePath: string; size: number; mtimeMs: number }>;
  totalBytes: number;
  newestMtimeMs: number;
  referenced: boolean;
}

/**
 * Prunes expired or over-quota worktree snapshot pairs across active and
 * archived chat directories.
 *
 * Safety invariants:
 * - Never touches any snapshot group whose newest file `mtimeMs` is within
 *   `graceWindowMs` (default 10 minutes), protecting in-flight captures,
 *   concurrent restores, and freshly written rescue snapshots.
 * - Age pruning removes eligible groups older than `maxAgeMs` (default 30d).
 * - Size pruning keeps total snapshot bytes across `directories` at or below
 *   `maxTotalBytes` (default 1 GiB), evicting unreferenced orphans first, then
 *   archived sessions, then oldest active sessions by `mtimeMs`.
 */
async function readCurrentReferencedArchiveKeys(
  directories: PruneWorktreeSnapshotsOptions['directories'],
): Promise<Set<string>> {
  const keys = new Set<string>();
  for (const { dir } of directories) {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.worktree.json')) continue;
      const sidecarPath = path.join(dir, entry);
      let invalid = false;
      let session;
      try {
        // Use the lenient reader so benign link-then-unlink crash residues
        // (nlink === 2) and concurrent disappearances do not disable pruning
        // permanently while still capturing any live archiveKey reference.
        session = await readWorktreeSession(sidecarPath, {
          onInvalid: () => {
            invalid = true;
          },
        });
      } catch (error) {
        throw new Error(
          `unreadable worktree record during prune (${sidecarPath}): ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error },
        );
      }
      if (invalid) {
        throw new Error(
          `unreadable worktree record during prune (${sidecarPath}): invalid sidecar`,
        );
      }
      if (!session) continue;
      const archiveKey = session.worktreeRemoved?.archiveKey;
      if (archiveKey !== undefined) keys.add(archiveKey);
    }
  }
  return keys;
}

export async function pruneWorktreeSnapshots(
  options: PruneWorktreeSnapshotsOptions,
): Promise<PruneWorktreeSnapshotsReport> {
  if (!options.repoDir) {
    return pruneWorktreeSnapshotsInternal(options);
  }
  return withWorktreeSnapshotAnchorOp(options.repoDir, (repoCommonDir) =>
    pruneWorktreeSnapshotsInternal(options, repoCommonDir),
  );
}

async function pruneWorktreeSnapshotsInternal(
  options: PruneWorktreeSnapshotsOptions,
  resolvedRepoCommonDir?: string,
): Promise<PruneWorktreeSnapshotsReport> {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_SNAPSHOT_MAX_AGE_MS;
  const maxTotalBytes =
    options.maxTotalBytes ?? DEFAULT_SNAPSHOT_MAX_TOTAL_BYTES;
  const graceWindowMs =
    options.graceWindowMs ?? DEFAULT_SNAPSHOT_PRUNE_GRACE_MS;
  const referencedKeys = new Set(options.referencedArchiveKeys);
  for (const key of await readCurrentReferencedArchiveKeys(
    options.directories,
  )) {
    referencedKeys.add(key);
  }

  const groups: SnapshotGroup[] = [];
  for (const { dir, archiveState } of options.directories) {
    const entries = await readSnapshotDirectoryEntries(dir);
    const byStem = new Map<string, SnapshotGroup>();
    for (const name of entries) {
      const parsed = parseSnapshotEntryName(name);
      if (!parsed) continue;
      const filePath = path.join(dir, name);
      const stat = await fs.lstat(filePath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return undefined;
        }
        throw error;
      });
      if (!stat?.isFile()) continue;
      let group = byStem.get(parsed.stem);
      if (!group) {
        group = {
          dir,
          archiveState,
          stem: parsed.stem,
          archiveKey: parsed.archiveKey,
          sessionId: parsed.sessionId,
          files: [],
          totalBytes: 0,
          newestMtimeMs: 0,
          referenced: referencedKeys.has(parsed.archiveKey),
        };
        byStem.set(parsed.stem, group);
      }
      group.files.push({ filePath, size: stat.size, mtimeMs: stat.mtimeMs });
      group.totalBytes += stat.size;
      if (stat.mtimeMs > group.newestMtimeMs) {
        group.newestMtimeMs = stat.mtimeMs;
      }
    }
    groups.push(...byStem.values());
  }

  let removedGroups = 0;
  let removedFiles = 0;
  let freedBytes = 0;
  const removedGroupSet = new Set<SnapshotGroup>();
  const reportedGroupSet = new Set<SnapshotGroup>();
  const removedSessions = new Set<string>();
  const kept: SnapshotGroup[] = [];

  const removeGroup = async (group: SnapshotGroup): Promise<number> => {
    let groupGoneBytes = 0;
    let groupUnlinked = 0;
    let allRemoved = true;
    const remainingFiles: SnapshotGroup['files'] = [];
    for (const file of group.files) {
      try {
        await fs.unlink(file.filePath);
        removedFiles += 1;
        groupUnlinked += 1;
        freedBytes += file.size;
        groupGoneBytes += file.size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          groupGoneBytes += file.size;
        } else {
          allRemoved = false;
          remainingFiles.push(file);
        }
      }
    }
    if (remainingFiles.length > 0) {
      // Only still-present members consume the remaining budget; ENOENT must
      // not deduct the same bytes again if a phase retries this group.
      group.files = remainingFiles;
      group.totalBytes = remainingFiles.reduce(
        (sum, file) => sum + file.size,
        0,
      );
      group.newestMtimeMs = remainingFiles.reduce(
        (latest, file) => Math.max(latest, file.mtimeMs),
        0,
      );
    }
    if (groupUnlinked > 0 && !reportedGroupSet.has(group)) {
      reportedGroupSet.add(group);
      removedGroups += 1;
    }
    if (allRemoved) {
      removedGroupSet.add(group);
      removedSessions.add(group.sessionId);
    }
    return groupGoneBytes;
  };

  // Phase 1: age-based pruning (respecting grace window).
  for (const group of groups) {
    const ageMs = nowMs - group.newestMtimeMs;
    if (ageMs < graceWindowMs) {
      kept.push(group);
      continue;
    }
    if (maxAgeMs > 0 && ageMs > maxAgeMs) {
      await removeGroup(group);
      if (!removedGroupSet.has(group)) kept.push(group);
      continue;
    }
    kept.push(group);
  }

  // Phase 2: total-size cap (orphans first, then archived, then active; oldest first).
  if (maxTotalBytes > 0) {
    let totalBytes = kept.reduce((sum, g) => sum + g.totalBytes, 0);
    if (totalBytes > maxTotalBytes) {
      const priority = (g: SnapshotGroup): number => {
        if (!g.referenced) return 0;
        if (g.archiveState === 'archived') return 1;
        return 2;
      };
      const eligible = kept
        .filter((g) => nowMs - g.newestMtimeMs >= graceWindowMs)
        .sort((a, b) => {
          const pDiff = priority(a) - priority(b);
          if (pDiff !== 0) return pDiff;
          if (a.newestMtimeMs !== b.newestMtimeMs) {
            return a.newestMtimeMs - b.newestMtimeMs;
          }
          return a.archiveKey < b.archiveKey
            ? -1
            : a.archiveKey > b.archiveKey
              ? 1
              : 0;
        });
      for (const group of eligible) {
        if (totalBytes <= maxTotalBytes) break;
        const goneBytes = await removeGroup(group);
        if (goneBytes > 0) {
          totalBytes -= goneBytes;
        }
      }
    }
  }

  if (options.repoDir) {
    const repoDir = options.repoDir;
    const remainingSessions = new Set(
      groups.filter((g) => !removedGroupSet.has(g)).map((g) => g.sessionId),
    );
    // Check post-deletion entries once per directory: legacy archives never
    // enter groups, and a new capture may arrive after the initial scan.
    try {
      const removeUnusedAnchors = async (
        sharedDirs: readonly string[] | undefined,
        canUnanchor: () => boolean = () => true,
      ): Promise<void> => {
        if (sharedDirs === undefined || !canUnanchor()) return;
        const candidates = new Set(removedSessions);
        if (options.withSnapshotConsumers) {
          const refs = await runGit(repoDir, [
            ...NO_EXEC_CONFIG,
            'for-each-ref',
            '--format=%(refname)',
            SNAPSHOT_REF_PREFIX,
          ]);
          for (const ref of refs.split('\n').map((ref) => ref.trim())) {
            const sessionId = ref.slice(SNAPSHOT_REF_PREFIX.length);
            if (snapshotRefName(sessionId) === ref) candidates.add(sessionId);
          }
        }
        const entriesByDir = new Map<string, readonly string[]>();
        for (const dir of new Set([
          ...options.directories.map(({ dir }) => dir),
          ...sharedDirs,
        ])) {
          entriesByDir.set(dir, await readSnapshotDirectoryEntries(dir));
        }
        const errors: unknown[] = [];
        for (const sessionId of candidates) {
          if (remainingSessions.has(sessionId)) continue;
          try {
            let hasSnapshot = false;
            for (const [dir, entries] of entriesByDir) {
              if (
                await hasSnapshotFileForSessionInEntries(
                  dir,
                  sessionId,
                  entries,
                )
              ) {
                hasSnapshot = true;
                break;
              }
            }
            if (!hasSnapshot && canUnanchor()) {
              await unanchorDetachedSnapshotCommitWithRestore(
                repoDir,
                sessionId,
                canUnanchor,
              );
            }
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) {
          throw new AggregateError(
            errors,
            'Some snapshot anchors could not be removed',
          );
        }
      };
      if (options.withSnapshotConsumers) {
        await options.withSnapshotConsumers(
          removeUnusedAnchors,
          resolvedRepoCommonDir,
        );
      } else {
        await removeUnusedAnchors([]);
      }
    } catch (error) {
      throw new WorktreeSnapshotPruneError(
        { removedGroups, removedFiles, freedBytes },
        error,
      );
    }
  }

  return { removedGroups, removedFiles, freedBytes };
}
