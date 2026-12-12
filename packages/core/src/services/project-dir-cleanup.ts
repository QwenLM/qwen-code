/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Dirent, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrnoCode } from '../utils/errors.js';
import { getProjectKey, sanitizeCwd } from '../utils/paths.js';
import { listSessionStorageRoots } from './session-registry.js';

const debugLogger = createDebugLogger('PROJECT_DIR_CLEANUP');

export const DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MIN_EMPTY_PROJECT_DIR_AGE_MS = 60 * 60 * 1000;

// Depth counts the project directory itself as 0 (so 4 allows up to 4 nested
// levels, e.g. chats/archive/...). MAX_SUBTREE_DIRS counts the project root as
// 1 (allowing up to 31 nested subdirectories) before failing closed.
const MAX_SUBTREE_DEPTH = 4;
const MAX_SUBTREE_DIRS = 32;
const SWEEP_CONCURRENCY = 20;

export interface CleanupEmptyProjectDirsOptions {
  /** Root projects directory (defaults to `Storage.getProjectsDir()`). */
  projectsDir?: string;
  /**
   * Reclaim empty project directories whose entire subtree `mtime` is strictly
   * older than this cutoff. Clamped to at most `now - MIN_EMPTY_PROJECT_DIR_AGE_MS`
   * so freshly initialized sessions are never swept.
   * Defaults to 24 hours ago.
   */
  cutoffDate?: Date;
  /** Project directory paths under `projectsDir` to never remove. */
  excludeProjectDirs?: Iterable<string>;
  /**
   * Workspace roots whose derived project directories (`sanitizeCwd` and
   * `getProjectKey`) must never be removed.
   */
  excludeProjectRoots?: Iterable<string>;
  /** When true, count removable empty directories without deleting them. */
  dryRun?: boolean;
}

export interface EmptyProjectDirCleanupResult {
  scanned: number;
  removed: number;
  skipped: number;
  errors: number;
  completed: boolean;
}

function normalizeEntryKey(name: string): string {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? name.toLowerCase()
    : name;
}

function extractTopLevelChild(
  rootDir: string,
  candidatePath: string,
): string | undefined {
  const rel = path.relative(rootDir, candidatePath);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return undefined;
  }
  const firstSegment = rel.split(path.sep)[0];
  return firstSegment && firstSegment !== '.' && firstSegment !== '..'
    ? firstSegment
    : undefined;
}

async function safeRealpath(targetPath: string): Promise<string | undefined> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return undefined;
  }
}

async function addWorkspaceRootExclusions(
  excludedNames: Set<string>,
  root: string,
): Promise<void> {
  if (!root) return;
  const variants = new Set<string>([root, path.resolve(root)]);
  const real = await safeRealpath(path.resolve(root));
  if (real) {
    variants.add(real);
  }
  for (const variant of variants) {
    excludedNames.add(normalizeEntryKey(sanitizeCwd(variant)));
    excludedNames.add(normalizeEntryKey(getProjectKey(variant)));
  }
}

async function buildExclusionSet(
  resolvedProjectsDir: string,
  realProjectsDir: string | undefined,
  options: CleanupEmptyProjectDirsOptions,
): Promise<{ excludedNames: Set<string>; ok: boolean }> {
  const excludedNames = new Set<string>();

  if (options.excludeProjectDirs) {
    for (const rawDir of options.excludeProjectDirs) {
      if (!rawDir) continue;
      const resolved = path.resolve(rawDir);
      const candidates = [resolved];
      const real = await safeRealpath(resolved);
      if (real && real !== resolved) {
        candidates.push(real);
      }
      for (const candidate of candidates) {
        const direct = extractTopLevelChild(resolvedProjectsDir, candidate);
        if (direct) {
          excludedNames.add(normalizeEntryKey(direct));
        }
        if (realProjectsDir) {
          const viaReal = extractTopLevelChild(realProjectsDir, candidate);
          if (viaReal) {
            excludedNames.add(normalizeEntryKey(viaReal));
          }
        }
      }
    }
  }

  if (options.excludeProjectRoots) {
    for (const root of options.excludeProjectRoots) {
      await addWorkspaceRootExclusions(excludedNames, root);
    }
  }

  try {
    const sessionRoots = await listSessionStorageRoots();
    for (const root of sessionRoots) {
      await addWorkspaceRootExclusions(excludedNames, root);
    }
  } catch (error) {
    debugLogger.debug(
      'Failed to read session registry; skipping empty project cleanup:',
      error,
    );
    return { excludedNames, ok: false };
  }

  return { excludedNames, ok: true };
}

type InspectResult =
  | { kind: 'empty'; postOrderDirs: string[] }
  | { kind: 'skip' }
  | { kind: 'vanished' }
  | { kind: 'error' };

async function inspectEmptyProjectSubtree(
  projectDir: string,
  effectiveCutoffMs: number,
): Promise<InspectResult> {
  let rootStat;
  try {
    rootStat = await fs.lstat(projectDir);
  } catch (error) {
    return getErrnoCode(error) === 'ENOENT'
      ? { kind: 'vanished' }
      : { kind: 'error' };
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { kind: 'skip' };
  }
  if (rootStat.mtimeMs >= effectiveCutoffMs) {
    return { kind: 'skip' };
  }

  const postOrderDirs: string[] = [];
  let visitedDirs = 1;

  const visit = async (
    dir: string,
    depth: number,
  ): Promise<'ok' | 'skip' | 'vanished' | 'error'> => {
    let children: Dirent[];
    try {
      children = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      return getErrnoCode(error) === 'ENOENT' ? 'vanished' : 'error';
    }

    for (const child of children) {
      // Any non-directory entry (file, symlink, FIFO, socket, etc.) means the
      // project directory is non-empty and must never be reclaimed.
      if (!child.isDirectory()) {
        return 'skip';
      }
      if (depth >= MAX_SUBTREE_DEPTH) {
        return 'skip';
      }
      visitedDirs++;
      if (visitedDirs > MAX_SUBTREE_DIRS) {
        return 'skip';
      }

      const childPath = path.join(dir, child.name);
      let childStat;
      try {
        childStat = await fs.lstat(childPath);
      } catch (error) {
        return getErrnoCode(error) === 'ENOENT' ? 'vanished' : 'error';
      }

      if (childStat.isSymbolicLink() || !childStat.isDirectory()) {
        return 'skip';
      }
      if (childStat.mtimeMs >= effectiveCutoffMs) {
        return 'skip';
      }

      const childOutcome = await visit(childPath, depth + 1);
      if (childOutcome !== 'ok') {
        return childOutcome;
      }
    }

    postOrderDirs.push(dir);
    return 'ok';
  };

  const outcome = await visit(projectDir, 0);
  if (outcome === 'ok') {
    return { kind: 'empty', postOrderDirs };
  }
  return { kind: outcome };
}

type PathCheckOutcome = 'ok' | 'missing' | 'unsafe' | 'error';

/**
 * Re-validates every path component from `managedRoot` down to `targetDir` via
 * `lstat` (plus `realpath` parent containment) immediately before `rmdir`,
 * narrowing the intermediate-symlink-swap window between scan and delete.
 * Note: Node.js lacks `unlinkat(AT_REMOVEDIR)`, so a same-user concurrent
 * swap inside the single `rmdir(path)` syscall remains a POSIX platform limit.
 */
async function verifyNoSymlinkAncestors(
  managedRoot: string,
  realManagedRoot: string | undefined,
  targetDir: string,
): Promise<PathCheckOutcome> {
  const rel = path.relative(managedRoot, targetDir);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return 'unsafe';
  }

  let cur = managedRoot;
  for (const segment of rel.split(path.sep)) {
    cur = path.join(cur, segment);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (error) {
      return getErrnoCode(error) === 'ENOENT' ? 'missing' : 'error';
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return 'unsafe';
    }
  }

  if (realManagedRoot) {
    const realParent = await safeRealpath(path.dirname(targetDir));
    if (!realParent) {
      return 'missing';
    }
    const parentRel = path.relative(realManagedRoot, realParent);
    if (
      parentRel === '..' ||
      parentRel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(parentRel)
    ) {
      return 'unsafe';
    }
  }

  return 'ok';
}

type RemoveOutcome = 'removed' | 'race' | 'vanished' | 'error';

async function removeEmptyDirsBottomUp(
  managedRoot: string,
  realManagedRoot: string | undefined,
  postOrderDirs: readonly string[],
  dryRun = false,
): Promise<RemoveOutcome> {
  const lastIndex = postOrderDirs.length - 1;
  for (let i = 0; i <= lastIndex; i++) {
    const dir = postOrderDirs[i]!;
    const check = await verifyNoSymlinkAncestors(
      managedRoot,
      realManagedRoot,
      dir,
    );
    if (check === 'unsafe') {
      return 'race';
    }
    if (check === 'error') {
      return 'error';
    }
    if (check === 'missing') {
      if (i === lastIndex) {
        return 'vanished';
      }
      continue;
    }

    if (dryRun) {
      continue;
    }

    try {
      await fs.rmdir(dir);
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === 'ENOENT') {
        if (i === lastIndex) {
          return 'vanished';
        }
        continue;
      }
      if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'EBUSY') {
        // Concurrent session created an entry before rmdir; abort cleanly.
        return 'race';
      }
      debugLogger.debug(`Failed to rmdir empty project dir ${dir}:`, error);
      return 'error';
    }
  }
  return 'removed';
}

/**
 * Conservatively reclaims empty project directories under `projectsDir`.
 *
 * Fail-closed invariants:
 * - Never deletes any project directory containing files, metadata, or symlinks.
 * - Never parses `sanitizeCwd` slugs or discriminates by path prefix (e.g. `/tmp`).
 * - Fails closed when the session registry or any record is unreadable or has
 *   an unknown newer schema version; excludes live local sessions (including
 *   peer slots and worktree `projectRoot` storage anchors) as well as foreign
 *   PID-namespace and foreign-boot records.
 * - Requires every directory in the empty subtree to be older than `effectiveCutoffMs`
 *   (always clamped to at least `MIN_EMPTY_PROJECT_DIR_AGE_MS`).
 * - Uses bottom-up `fs.rmdir()` exclusively so concurrent writes win atomically.
 */
export async function cleanupEmptyProjectDirs(
  options: CleanupEmptyProjectDirsOptions = {},
): Promise<EmptyProjectDirCleanupResult> {
  const result: EmptyProjectDirCleanupResult = {
    scanned: 0,
    removed: 0,
    skipped: 0,
    errors: 0,
    completed: false,
  };

  const now = Date.now();
  const requestedCutoffMs = options.cutoffDate
    ? options.cutoffDate.getTime()
    : now - DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS;
  if (!Number.isFinite(requestedCutoffMs)) {
    result.errors = 1;
    return result;
  }

  const effectiveCutoffMs = Math.min(
    requestedCutoffMs,
    now - MIN_EMPTY_PROJECT_DIR_AGE_MS,
  );
  const resolvedProjectsDir = path.resolve(
    options.projectsDir ?? Storage.getProjectsDir(),
  );

  let dirHandle: Awaited<ReturnType<typeof fs.opendir>>;
  try {
    dirHandle = await fs.opendir(resolvedProjectsDir);
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      result.completed = true;
      return result;
    }
    debugLogger.debug(`Cannot open projectsDir ${resolvedProjectsDir}:`, error);
    result.errors = 1;
    return result;
  }

  const entries: Dirent[] = [];
  try {
    while (true) {
      const entry = await dirHandle.read();
      if (!entry) break;
      entries.push(entry);
    }
  } catch (error) {
    debugLogger.debug(
      `Failed reading projectsDir ${resolvedProjectsDir}:`,
      error,
    );
    result.errors = 1;
    return result;
  } finally {
    // Close the directory stream before any rmdir runs to avoid mutating a
    // directory while iterating its open DIR* handle on POSIX/APFS.
    await dirHandle.close().catch(() => {});
  }

  const realProjectsDir = await safeRealpath(resolvedProjectsDir);
  const { excludedNames, ok } = await buildExclusionSet(
    resolvedProjectsDir,
    realProjectsDir,
    options,
  );
  if (!ok) {
    result.errors = 1;
    return result;
  }

  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < entries.length) {
      const entry = entries[cursor++]!;
      result.scanned++;

      if (!entry.isDirectory()) {
        result.skipped++;
        continue;
      }
      if (excludedNames.has(normalizeEntryKey(entry.name))) {
        result.skipped++;
        continue;
      }

      const projectDir = path.join(resolvedProjectsDir, entry.name);
      const inspected = await inspectEmptyProjectSubtree(
        projectDir,
        effectiveCutoffMs,
      );

      if (inspected.kind === 'error') {
        result.errors++;
        continue;
      }
      if (inspected.kind !== 'empty') {
        result.skipped++;
        continue;
      }

      const removed = await removeEmptyDirsBottomUp(
        resolvedProjectsDir,
        realProjectsDir,
        inspected.postOrderDirs,
        options.dryRun === true,
      );
      if (removed === 'removed') {
        result.removed++;
      } else if (removed === 'error') {
        result.errors++;
      } else {
        result.skipped++;
      }
    }
  };

  const workerCount = Math.min(SWEEP_CONCURRENCY, entries.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  // Reaching the end of the listing completes the pass even if individual
  // entries returned errors (e.g. a persistent EACCES dir on a shared $HOME)
  // so the 24h throttle marker is not suppressed forever. Root-level failures
  // (unreadable projectsDir or session registry) returned completed=false above.
  result.completed = true;

  if (result.removed > 0) {
    debugLogger.debug(
      options.dryRun === true
        ? `Would reclaim ${result.removed} empty project directories (scanned=${result.scanned}, skipped=${result.skipped}, errors=${result.errors})`
        : `Reclaimed ${result.removed} empty project directories (scanned=${result.scanned}, skipped=${result.skipped}, errors=${result.errors})`,
    );
  } else if (result.errors > 0) {
    debugLogger.warn(
      `${result.errors} errors during empty project directory cleanup`,
    );
  }

  return result;
}
