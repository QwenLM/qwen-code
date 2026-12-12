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

/**
 * Removes a session's worktree sidecars and the snapshot pairs beside them,
 * for every supplied archive-state path. Missing sidecars stay silent; other
 * unlink failures are reported through `warn` without aborting the cleanup.
 */
export function removeWorktreeSidecarsAndSnapshotsSync(
  sidecarPaths: readonly string[],
  sessionId: string,
  warn: (message: string) => void,
): void {
  for (const sidecar of sidecarPaths) {
    let present = false;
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
    removeWorktreeSnapshotsForSessionSync(path.dirname(sidecar), sessionId);
  }
}

function snapshotRefName(sessionId: string): string | undefined {
  if (!SAFE_REF_SESSION_ID_RE.test(sessionId)) return undefined;
  return `${SNAPSHOT_REF_PREFIX}${sessionId}`;
}

/**
 * Best-effort anchors an unreachable detached commit under
 * `refs/qwen-worktree-snapshots/<sessionId>` so `git gc` will not collect the
 * base commit needed by a delta worktree snapshot. Skips anchoring when the
 * commit is already reachable from any local branch, remote-tracking branch,
 * or tag.
 */
export async function anchorDetachedSnapshotCommit(
  repoDir: string,
  sessionId: string,
  commitSha: string,
): Promise<boolean> {
  const ref = snapshotRefName(sessionId);
  if (!ref || !/^[0-9a-f]{40,64}$/i.test(commitSha)) return false;
  try {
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
  } catch {
    return false;
  }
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
}

export interface PruneWorktreeSnapshotsReport {
  removedGroups: number;
  removedFiles: number;
  freedBytes: number;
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
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      continue;
    }
    const byStem = new Map<string, SnapshotGroup>();
    for (const name of entries) {
      const parsed = parseSnapshotEntryName(name);
      if (!parsed) continue;
      const filePath = path.join(dir, name);
      const stat = await fs.lstat(filePath).catch(() => null);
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
  const removedSessions = new Set<string>();
  const kept: SnapshotGroup[] = [];

  const removeGroup = async (group: SnapshotGroup): Promise<number> => {
    let groupGoneBytes = 0;
    let groupUnlinked = 0;
    let allRemoved = true;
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
        }
      }
    }
    if (groupUnlinked > 0) {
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

  if (options.repoDir && removedSessions.size > 0) {
    // Only unanchor a session if no remaining snapshot group belongs to it.
    const remainingSessions = new Set(
      groups.filter((g) => !removedGroupSet.has(g)).map((g) => g.sessionId),
    );
    for (const sessionId of removedSessions) {
      if (!remainingSessions.has(sessionId)) {
        await unanchorDetachedSnapshotCommit(options.repoDir, sessionId);
      }
    }
  }

  return { removedGroups, removedFiles, freedBytes };
}
