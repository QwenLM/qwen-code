/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isPathInsideWorktreeRoot } from '../utils/worktree-root.js';

// V2 and V3 omitted these paths from the archive. Extend only the current
// lists below when adding new disposable paths.
const LEGACY_SNAPSHOT_ROOTS = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.next',
  '.nuxt',
  '.vite',
  '.parcel-cache',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  '.gradle',
]);

const LEGACY_SNAPSHOT_SUBPATHS = [
  '.qwen/worktrees',
  '.qwen/tmp',
  '.qwen/cache',
  'target/debug',
  'target/release',
];

export const DISPOSABLE_IGNORED_ROOTS: ReadonlySet<string> = new Set(
  LEGACY_SNAPSHOT_ROOTS,
);

/**
 * Multi-segment ignored subpaths that are always regenerable or tool-managed
 * scratch/nested worktrees (e.g. `.qwen/worktrees/`, `.qwen/tmp/`,
 * `.qwen/cache/`, `target/debug/`, `target/release/`). Using multi-segment
 * subpaths preserves sibling user/agent files such as `.qwen/settings.local.json`
 * or `.qwen/pr-drafts/`.
 */
export const DISPOSABLE_IGNORED_SUBPATHS: readonly string[] = [
  ...LEGACY_SNAPSHOT_SUBPATHS,
  '.turbo/cache',
];

// The configured root belongs to the parent repository. Inside one of
// its checkouts, the same relative path can hold ordinary user files.
export function disposableWorktreeRoot(
  worktreePath: string,
  root?: string,
): string | undefined {
  return root && isPathInsideWorktreeRoot(worktreePath, root)
    ? undefined
    : root;
}

function normalizeDisposableSubpath(
  rawPath: string | undefined,
): string | undefined {
  if (!rawPath) return undefined;
  const posix = rawPath
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (posix.length === 0 || posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) {
    return undefined;
  }
  const segments = posix.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    return undefined;
  }
  return posix;
}

export function legacySnapshotPaths(worktreeRoot?: string) {
  const custom = normalizeDisposableSubpath(worktreeRoot);
  const subpaths = custom
    ? [...LEGACY_SNAPSHOT_SUBPATHS, custom]
    : LEGACY_SNAPSHOT_SUBPATHS;
  return {
    isDisposableIgnoredEntry(entry: string): boolean {
      const isDir = entry.endsWith('/');
      const trimmed = entry.replace(/\/+$/, '');
      return (
        LEGACY_SNAPSHOT_ROOTS.has(entry.split('/')[0]) ||
        (isDir && LEGACY_SNAPSHOT_ROOTS.has(path.posix.basename(trimmed))) ||
        subpaths.some(
          (sub) =>
            trimmed === sub ||
            trimmed.startsWith(`${sub}/`) ||
            (isDir && trimmed.endsWith(`/${sub}`)),
        )
      );
    },
    disposableSubpathsUnderIgnoredDir(ignoredDir: string): string[] {
      return subpathsUnderIgnoredDir(ignoredDir, subpaths);
    },
  };
}

// Cargo writes these files next to debug/ and release/. Never exempt the
// entire target/ directory, which can also contain user deliverables.
export function isCargoCacheFile(entry: string): boolean {
  return /(?:^|\/)target\/(?:CACHEDIR\.TAG|\.rustc_info\.json)$/.test(entry);
}

/**
 * Returns whether a `git status --porcelain --ignored=matching` entry (`!!`)
 * is disposable build/cache or nested-worktree output.
 */
export function isDisposableIgnoredEntry(
  entry: string,
  worktreeRoot?: string,
): boolean {
  if (isCargoCacheFile(entry)) return true;
  const isDir = entry.endsWith('/');
  const trimmed = entry.replace(/\/+$/, '');
  if (trimmed.length === 0) return false;
  // A child listed separately by Git needs its own ignore-rule check.
  if (DISPOSABLE_IGNORED_ROOTS.has(trimmed)) return true;
  if (isDir && DISPOSABLE_IGNORED_ROOTS.has(path.posix.basename(trimmed))) {
    return true;
  }
  // The configured root is repository-relative. Only built-ins match at depth.
  const custom = normalizeDisposableSubpath(worktreeRoot);
  if (isDir && trimmed === custom) return true;
  for (const sub of DISPOSABLE_IGNORED_SUBPATHS) {
    if (trimmed === sub || (isDir && trimmed.startsWith(`${sub}/`)))
      return true;
    if (isDir && trimmed.endsWith(`/${sub}`)) return true;
  }
  return false;
}

/**
 * When `.gitignore` ignores an entire directory (e.g. `.qwen/` or `target/`),
 * `git status --ignored=matching` collapses it to a single `!! <dir>/` row.
 * Returns any disposable subpaths nested strictly inside that directory so
 * both snapshot exclusion and has-work checks can waive those subtrees while
 * preserving real sibling files (like `.qwen/settings.local.json`).
 */
export function disposableSubpathsUnderIgnoredDir(
  ignoredDir: string,
  worktreeRoot?: string,
): string[] {
  return subpathsUnderIgnoredDir(
    ignoredDir,
    DISPOSABLE_IGNORED_SUBPATHS,
    normalizeDisposableSubpath(worktreeRoot),
  );
}

function subpathsUnderIgnoredDir(
  ignoredDir: string,
  subpaths: readonly string[],
  custom?: string,
): string[] {
  if (!ignoredDir.endsWith('/')) return [];
  const trimmed = ignoredDir.replace(/\/+$/, '');
  if (trimmed.length === 0) return [];
  const found = new Set<string>();
  const prefix = `${trimmed}/`;
  const lastSeg = trimmed.split('/').at(-1) ?? '';
  if (custom?.startsWith(prefix)) found.add(custom);
  for (const sub of subpaths) {
    if (sub.startsWith(prefix)) {
      found.add(sub);
    } else if (sub.includes('/')) {
      const slash = sub.indexOf('/');
      const head = sub.slice(0, slash);
      const tail = sub.slice(slash + 1);
      if (head === lastSeg && !trimmed.startsWith(`${head}/`)) {
        found.add(`${trimmed}/${tail}`);
      }
    }
  }
  return [...found];
}

/**
 * Checks whether a collapsed ignored ancestor directory (such as `!! .qwen/`)
 * contains at least one entry and every entry inside it is either a disposable
 * subpath/root or a symlink. Fails closed (`false`) on empty dirs, read errors,
 * or any unrecognized sibling file/directory.
 */
export async function isCollapsedIgnoredDirOnlyDisposable(
  worktreePath: string,
  ignoredDir: string,
  isSymlink: (rel: string) => Promise<boolean>,
  worktreeRoot?: string,
  options?: { waiveSymlinks?: boolean },
): Promise<boolean> {
  if (
    disposableSubpathsUnderIgnoredDir(ignoredDir, worktreeRoot).length === 0
  ) {
    return false;
  }
  const trimmed = ignoredDir.replace(/\/+$/, '');
  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(path.join(worktreePath, trimmed), {
      withFileTypes: true,
    });
  } catch {
    return false;
  }
  if (entries.length === 0) return false;
  for (const entry of entries) {
    if (entry.name.includes('\uFFFD')) return false;
    const childRel = `${trimmed}/${entry.name}`;
    const childEntry = entry.isDirectory() ? `${childRel}/` : childRel;
    if (entry.isSymbolicLink() || (await isSymlink(childEntry))) {
      if (options?.waiveSymlinks === false) return false;
      continue;
    }
    if (isDisposableIgnoredEntry(childEntry, worktreeRoot)) {
      continue;
    }
    if (
      entry.isDirectory() &&
      disposableSubpathsUnderIgnoredDir(`${childRel}/`, worktreeRoot).length > 0
    ) {
      if (
        await isCollapsedIgnoredDirOnlyDisposable(
          worktreePath,
          `${childRel}/`,
          isSymlink,
          worktreeRoot,
          options,
        )
      ) {
        continue;
      }
    }
    return false;
  }
  return true;
}
