/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Dirent, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getProjectKey, sanitizeCwd } from '../utils/paths.js';
import { listLiveSessions } from './session-registry.js';

const debugLogger = createDebugLogger('PROJECT_DIR_CLEANUP');

export const DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MIN_EMPTY_PROJECT_DIR_AGE_MS = 60 * 60 * 1000;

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
   * Defaults to `new Date(now - DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS)`.
   */
  cutoffDate?: Date;
  /** Project directory paths under `projectsDir` to never remove. */
  excludeProjectDirs?: Iterable<string>;
  /**
   * Workspace roots whose derived project directories (`sanitizeCwd` and
   * `getProjectKey`) must never be removed.
   */
  excludeProjectRoots?: Iterable<string>;
  /**
   * Exclude project directories belonging to live sessions in
   * `session-registry` (default: `true`).
   */
  excludeLiveSessions?: boolean;
  /** Optional maximum top-level entries to inspect per pass. */
  maxEntries?: number;
  /** Optional signal to cancel cleanup cleanly on shutdown. */
  signal?: AbortSignal;
  /** Injectable current timestamp (ms since epoch) for deterministic tests. */
  now?: number;
}

export interface EmptyProjectDirCleanupResult {
  scanned: number;
  removed: number;
  skipped: number;
  errors: number;
  completed: boolean;
}

function getErrnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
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

  if (options.excludeLiveSessions ?? true) {
    try {
      const liveSessions = await listLiveSessions();
      for (const session of liveSessions) {
        if (session.cwd) {
          await addWorkspaceRootExclusions(excludedNames, session.cwd);
        }
      }
    } catch (error) {
      debugLogger.debug(
        'Failed to read live sessions; skipping empty project cleanup:',
        error,
      );
      return { excludedNames, ok: false };
    }
  }

  return { excludedNames, ok: true };
}

type InspectResult =
  | { kind: 'empty'; postOrderDirs: string[] }
  | { kind: 'skip' }
  | { kind: 'vanished' }
  | { kind: 'aborted' }
  | { kind: 'error' };

async function inspectEmptyProjectSubtree(
  projectDir: string,
  effectiveCutoffMs: number,
  signal?: AbortSignal,
): Promise<InspectResult> {
  if (signal?.aborted) return { kind: 'aborted' };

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
  ): Promise<'ok' | 'skip' | 'vanished' | 'aborted' | 'error'> => {
    if (signal?.aborted) return 'aborted';

    let children: Dirent[];
    try {
      children = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      return getErrnoCode(error) === 'ENOENT' ? 'vanished' : 'error';
    }

    for (const child of children) {
      if (signal?.aborted) return 'aborted';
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

type RemoveOutcome = 'removed' | 'race' | 'vanished' | 'aborted' | 'error';

async function removeEmptyDirsBottomUp(
  postOrderDirs: readonly string[],
  signal?: AbortSignal,
): Promise<RemoveOutcome> {
  const lastIndex = postOrderDirs.length - 1;
  for (let i = 0; i <= lastIndex; i++) {
    if (signal?.aborted) return 'aborted';
    const dir = postOrderDirs[i]!;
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

  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) {
    result.errors = 1;
    return result;
  }

  const requestedCutoffMs = options.cutoffDate
    ? options.cutoffDate.getTime()
    : now - DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS;
  if (!Number.isFinite(requestedCutoffMs)) {
    result.errors = 1;
    return result;
  }

  const maxEntries = options.maxEntries;
  if (
    maxEntries !== undefined &&
    (!Number.isInteger(maxEntries) || maxEntries < 1)
  ) {
    result.errors = 1;
    return result;
  }

  if (options.signal?.aborted) {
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
  let hitLimit = false;
  try {
    while (true) {
      if (options.signal?.aborted) {
        return result;
      }
      const entry = await dirHandle.read();
      if (!entry) break;
      if (maxEntries !== undefined && entries.length >= maxEntries) {
        hitLimit = true;
        break;
      }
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
  let aborted = false;

  const worker = async (): Promise<void> => {
    while (cursor < entries.length) {
      if (options.signal?.aborted) {
        aborted = true;
        return;
      }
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
        options.signal,
      );

      if (inspected.kind === 'aborted') {
        aborted = true;
        return;
      }
      if (inspected.kind === 'error') {
        result.errors++;
        continue;
      }
      if (inspected.kind !== 'empty') {
        result.skipped++;
        continue;
      }

      const removed = await removeEmptyDirsBottomUp(
        inspected.postOrderDirs,
        options.signal,
      );
      if (removed === 'aborted') {
        aborted = true;
        return;
      }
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

  result.completed =
    !aborted && !options.signal?.aborted && !hitLimit && result.errors === 0;

  if (result.removed > 0) {
    debugLogger.debug(
      `Reclaimed ${result.removed} empty project directories (scanned=${result.scanned}, skipped=${result.skipped}, errors=${result.errors})`,
    );
  } else if (result.errors > 0) {
    debugLogger.warn(
      `${result.errors} errors during empty project directory cleanup`,
    );
  }

  return result;
}
