/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as tar from 'tar';
import { NO_EXEC_CONFIG } from '../utils/gitUtils.js';
import { runGit, runGitCapture } from '../utils/git-branches.js';
import {
  WORKTREE_SESSION_FILE,
  computeCarriedIdentities,
} from './gitWorktreeService.js';
import {
  disposableSubpathsUnderIgnoredDir,
  disposableWorktreeRoot,
  isCargoCacheFile,
  isDisposableIgnoredEntry,
  legacySnapshotPaths,
} from './worktree-disposable-paths.js';
import {
  getDisposableBuildEntries,
  isBuildCandidate,
} from './worktree-status.js';

export const DEFAULT_SNAPSHOT_MAX_FILES = 25_000;
export const DEFAULT_SNAPSHOT_MAX_BYTES = 512 * 1024 * 1024;
const EVENT_LOOP_YIELD_INTERVAL = 1_000;

export interface WorktreeSnapshotCaptureBounds {
  maxFiles?: number;
  maxTotalBytes?: number;
}

export class WorktreeSnapshotBoundExceededError extends Error {
  readonly limitKind: 'files' | 'bytes';
  readonly observed: number;
  readonly limit: number;

  constructor(limitKind: 'files' | 'bytes', observed: number, limit: number) {
    super(
      limitKind === 'files'
        ? `Worktree snapshot exceeds capture file bound (${observed} > ${limit})`
        : `Worktree snapshot exceeds capture byte bound (${observed} > ${limit})`,
    );
    this.name = 'WorktreeSnapshotBoundExceededError';
    this.limitKind = limitKind;
    this.observed = observed;
    this.limit = limit;
  }
}

export interface SnapshotExclusionMatcher {
  dirs: Set<string>;
  files: Set<string>;
  legacyV3: boolean;
  paths: ReturnType<typeof legacySnapshotPaths>;
}

export interface DeltaSnapshotPlan {
  tarEntries: string[];
  regularFiles: Set<string>;
  symlinks: Set<string>;
  emptyDirs: Set<string>;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function normalizeDeltaRel(relativePath: string): string {
  const posix = relativePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const trimmed = posix.replace(/^(?:\.\/)+/, '');
  return trimmed === '.' ? '' : trimmed;
}

function isProtectedDeltaRel(relativePath: string): boolean {
  const first = normalizeDeltaRel(relativePath).split('/')[0]?.toLowerCase();
  return first === '.git' || first === WORKTREE_SESSION_FILE.toLowerCase();
}

function safeDeltaArchiveMemberName(
  memberPath: string,
  allowRoot: boolean,
): string | undefined {
  if (memberPath.includes('\0')) return undefined;
  const posix = memberPath.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) return undefined;
  const trimmed = posix.replace(/\/+$/, '').replace(/^(?:\.\/)+/, '');
  if (trimmed === '' || trimmed === '.') {
    return allowRoot ? '' : undefined;
  }
  const segments = trimmed.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    return undefined;
  }
  return trimmed;
}

function isExcludedBySnapshotMatcher(
  relativePath: string,
  matcher: SnapshotExclusionMatcher,
): boolean {
  const normalized = normalizeDeltaRel(relativePath);
  if (normalized === '') return false;
  const first = normalized.split('/')[0];
  if (first === '.git' || first === WORKTREE_SESSION_FILE) return true;
  if (matcher.files.has(normalized) || matcher.dirs.has(normalized)) {
    return true;
  }
  let slash = normalized.indexOf('/');
  while (slash !== -1) {
    if (matcher.dirs.has(normalized.slice(0, slash))) return true;
    slash = normalized.indexOf('/', slash + 1);
  }
  return false;
}

export async function readDeltaSnapshotExclusions(
  worktreePath: string,
  configuredRoot?: string,
  legacyV3 = false,
): Promise<SnapshotExclusionMatcher> {
  const worktreeRoot = legacyV3
    ? configuredRoot
    : disposableWorktreeRoot(worktreePath, configuredRoot);
  const paths = legacyV3
    ? legacySnapshotPaths(worktreeRoot)
    : {
        isDisposableIgnoredEntry: (entry: string) =>
          isDisposableIgnoredEntry(entry, worktreeRoot),
        disposableSubpathsUnderIgnoredDir: (entry: string) =>
          disposableSubpathsUnderIgnoredDir(entry, worktreeRoot),
      };
  const matcher: SnapshotExclusionMatcher = {
    dirs: new Set<string>(),
    files: new Set<string>(),
    legacyV3,
    paths,
  };
  const { stdout } = await runGitCapture(
    worktreePath,
    [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=normal',
      '--ignored=matching',
      '-z',
    ],
    undefined,
    64 * 1024 * 1024,
  );
  const buildCandidates: string[] = [];
  const records = stdout.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record || record.length < 4) continue;
    const xy = record.slice(0, 2);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1;
      continue;
    }
    if (xy !== '!!') continue;
    const entry = record.slice(3);
    if (!legacyV3 && isBuildCandidate(entry)) {
      buildCandidates.push(entry);
    } else if (paths.isDisposableIgnoredEntry(entry)) {
      const normalized = normalizeDeltaRel(entry);
      if (!normalized) continue;
      if (entry.endsWith('/')) {
        matcher.dirs.add(normalized);
      } else {
        const stat = await fs
          .lstat(path.join(worktreePath, normalized))
          .catch(() => null);
        if (stat?.isDirectory()) {
          matcher.dirs.add(normalized);
        } else {
          matcher.files.add(normalized);
        }
      }
    } else if (entry.endsWith('/')) {
      for (const sub of paths.disposableSubpathsUnderIgnoredDir(entry)) {
        matcher.dirs.add(sub);
      }
    }
  }
  const disposable = await getDisposableBuildEntries(
    worktreePath,
    buildCandidates,
  );
  for (const entry of disposable) {
    const normalized = normalizeDeltaRel(entry);
    if (!normalized) continue;
    if (entry.endsWith('/')) matcher.dirs.add(normalized);
    else matcher.files.add(normalized);
  }
  return matcher;
}

async function assertSymlinkTargetUtf8(
  fullPath: string,
  relativePath: string,
): Promise<string> {
  const raw = await fs.readlink(fullPath, { encoding: 'buffer' });
  const text = raw.toString('utf8');
  if (text.includes('\uFFFD') || !Buffer.from(text, 'utf8').equals(raw)) {
    throw new Error(
      `Worktree symlink target cannot be preserved byte-for-byte in UTF-8 tar headers: ${relativePath}`,
    );
  }
  return text;
}

interface ParsedDeltaStatus {
  trackedDirty: Set<string>;
  trackedTypechanged: Set<string>;
  untrackedEntries: Set<string>;
  ignoredNonDisposableDirs: Set<string>;
  ignoredNonDisposableFiles: Set<string>;
  deletedTracked: Set<string>;
}

async function readDeltaGitStatus(
  worktreePath: string,
  matcher: SnapshotExclusionMatcher,
): Promise<ParsedDeltaStatus> {
  const { stdout, stderr } = await runGitCapture(
    worktreePath,
    [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored=matching',
      '-z',
    ],
    undefined,
    64 * 1024 * 1024,
  );
  if (stderr.trim().length > 0) {
    throw new Error(`git status reported stderr warning: ${stderr.trim()}`);
  }
  const trackedDirty = new Set<string>();
  const trackedTypechanged = new Set<string>();
  const untrackedEntries = new Set<string>();
  const ignoredNonDisposableDirs = new Set<string>();
  const ignoredNonDisposableFiles = new Set<string>();
  const deletedTracked = new Set<string>();

  const records = stdout.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record || record.length < 4) continue;
    const x = record[0] ?? ' ';
    const y = record[1] ?? ' ';
    const xy = `${x}${y}`;
    const rawEntry = record.slice(3);
    const rel = normalizeDeltaRel(rawEntry);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const sourceRaw = records[++i];
      if (sourceRaw) {
        const sourceRel = normalizeDeltaRel(sourceRaw);
        if (sourceRel && (x === 'R' || y === 'R')) {
          deletedTracked.add(sourceRel);
        }
      }
      if (rel) trackedDirty.add(rel);
      continue;
    }
    if (!rel) continue;
    if (xy === '!!') {
      if (rel === WORKTREE_SESSION_FILE) continue;
      const excluded = matcher.legacyV3
        ? matcher.paths.isDisposableIgnoredEntry(rawEntry)
        : isExcludedBySnapshotMatcher(rel, matcher);
      if (excluded) continue;
      if (rawEntry.endsWith('/')) {
        ignoredNonDisposableDirs.add(rel);
      } else {
        ignoredNonDisposableFiles.add(rel);
      }
    } else if (xy === '??') {
      if (rel === WORKTREE_SESSION_FILE) continue;
      untrackedEntries.add(rel);
    } else if (x === 'D' || y === 'D') {
      deletedTracked.add(rel);
    } else {
      if (x === 'T' || y === 'T') {
        trackedTypechanged.add(rel);
      }
      trackedDirty.add(rel);
    }
  }
  return {
    trackedDirty,
    trackedTypechanged,
    untrackedEntries,
    ignoredNonDisposableDirs,
    ignoredNonDisposableFiles,
    deletedTracked,
  };
}

interface WalkDeltaResult {
  collectedRegularFiles: Set<string>;
  collectedSymlinks: Set<string>;
  emptyDirs: Set<string>;
  caseVariantProtected: Set<string>;
  observedKnownDirs: Set<string>;
  suppressedDisposableDirs: ReadonlySet<string>;
}

async function walkWorktreeTree(options: {
  worktreePath: string;
  matcher: SnapshotExclusionMatcher;
  collectAllSubtrees: ReadonlySet<string>;
  collapsedIgnoredDirs: ReadonlySet<string>;
  knownDirs?: ReadonlySet<string>;
  knownFiles?: ReadonlySet<string>;
  throwOnProtected: boolean;
  validateSymlinkUtf8: boolean;
}): Promise<WalkDeltaResult> {
  const {
    worktreePath,
    matcher,
    collectAllSubtrees,
    collapsedIgnoredDirs,
    knownDirs,
    knownFiles,
    throwOnProtected,
    validateSymlinkUtf8,
  } = options;
  const collectedRegularFiles = new Set<string>();
  const collectedSymlinks = new Set<string>();
  const emptyDirs = new Set<string>();
  const caseVariantProtected = new Set<string>();
  const observedKnownDirs = new Set<string>();
  const suppressedDisposableDirs = new Set<string>();
  let visited = 0;

  const walk = async (
    relativeDir: string,
    collectingAll: boolean,
  ): Promise<boolean> => {
    const entries = await fs.readdir(
      relativeDir ? path.join(worktreePath, relativeDir) : worktreePath,
      { withFileTypes: true },
    );
    let hasVisibleChild = false;
    let hadExcludedChild = false;

    for (const entry of entries) {
      visited += 1;
      if (visited % EVENT_LOOP_YIELD_INTERVAL === 0) {
        await yieldEventLoop();
      }
      if (
        relativeDir === '' &&
        (entry.name === '.git' || entry.name === WORKTREE_SESSION_FILE)
      ) {
        continue;
      }
      const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (isProtectedDeltaRel(rel)) {
        if (throwOnProtected) {
          throw new Error(
            `Worktree contains case-variant protected path: ${rel}`,
          );
        }
        caseVariantProtected.add(rel);
        hasVisibleChild = true;
        continue;
      }
      const isDir = entry.isDirectory();
      const isFile = entry.isFile();
      const isLink = entry.isSymbolicLink();
      if (!isFile && !isDir && !isLink) {
        throw new Error(
          `Worktree contains non-regular filesystem entry: ${rel}`,
        );
      }
      const explicitlyKnown =
        (isDir && knownDirs?.has(rel) === true) ||
        (!isDir && knownFiles?.has(rel) === true);

      const excludedByMatcher =
        isExcludedBySnapshotMatcher(rel, matcher) ||
        (!matcher.legacyV3 &&
          isFile &&
          collapsedIgnoredDirs.has(relativeDir) &&
          isCargoCacheFile(rel));

      if (excludedByMatcher && !explicitlyKnown) {
        hadExcludedChild = true;
        continue;
      }

      if (isDir) {
        if (knownDirs?.has(rel)) {
          observedKnownDirs.add(rel);
        }
        const childCollapsedIgnored = collapsedIgnoredDirs.has(rel);
        const childCollectingAll =
          collectingAll || collectAllSubtrees.has(rel) || childCollapsedIgnored;
        const childVisible = await walk(rel, childCollectingAll);
        if (childVisible) {
          hasVisibleChild = true;
        } else {
          hadExcludedChild = true;
        }
      } else if (isLink) {
        if (validateSymlinkUtf8) {
          await assertSymlinkTargetUtf8(path.join(worktreePath, rel), rel);
        }
        hasVisibleChild = true;
        if (collectingAll || explicitlyKnown) {
          collectedSymlinks.add(rel);
        }
      } else {
        hasVisibleChild = true;
        if (collectingAll || explicitlyKnown) {
          collectedRegularFiles.add(rel);
        }
      }
    }

    if (relativeDir !== '' && !hasVisibleChild) {
      if (
        hadExcludedChild &&
        (collapsedIgnoredDirs.has(relativeDir) ||
          matcher.paths.isDisposableIgnoredEntry(`${relativeDir}/`) ||
          matcher.paths.disposableSubpathsUnderIgnoredDir(`${relativeDir}/`)
            .length > 0)
      ) {
        suppressedDisposableDirs.add(relativeDir);
        return false;
      }
      emptyDirs.add(relativeDir);
    }
    return true;
  };

  await walk('', false);
  return {
    collectedRegularFiles,
    collectedSymlinks,
    emptyDirs,
    caseVariantProtected,
    observedKnownDirs,
    suppressedDisposableDirs,
  };
}

function addAncestorDirs(target: Set<string>, relPath: string): void {
  let slash = relPath.indexOf('/');
  while (slash !== -1) {
    target.add(relPath.slice(0, slash));
    slash = relPath.indexOf('/', slash + 1);
  }
}

export async function planDeltaSnapshotCapture(options: {
  worktreePath: string;
  matcher: SnapshotExclusionMatcher;
  bounds?: WorktreeSnapshotCaptureBounds;
}): Promise<DeltaSnapshotPlan> {
  const { worktreePath, matcher, bounds } = options;
  const maxFiles = bounds?.maxFiles ?? DEFAULT_SNAPSHOT_MAX_FILES;
  const maxTotalBytes = bounds?.maxTotalBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES;

  const status = await readDeltaGitStatus(worktreePath, matcher);

  // Any status entry that resolves to a directory (nested untracked repo,
  // symlink->dir typechange, non-disposable ignored dir) must have all of its
  // non-excluded contents collected into the delta.
  const collectAllSubtrees = new Set<string>(status.ignoredNonDisposableDirs);
  const regularFiles = new Set<string>();
  const symlinks = new Set<string>();

  const candidatePaths = new Set<string>([
    ...status.trackedDirty,
    ...status.untrackedEntries,
    ...status.ignoredNonDisposableFiles,
  ]);
  let statCount = 0;
  for (const rel of candidatePaths) {
    statCount += 1;
    if (statCount % EVENT_LOOP_YIELD_INTERVAL === 0) {
      await yieldEventLoop();
    }
    if (isProtectedDeltaRel(rel)) {
      throw new Error(`Worktree contains case-variant protected path: ${rel}`);
    }
    if (isExcludedBySnapshotMatcher(rel, matcher)) continue;
    const full = path.join(worktreePath, rel);
    const stat = await fs.lstat(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (stat === null) continue;
    if (stat.isDirectory()) {
      collectAllSubtrees.add(rel);
    } else if (stat.isSymbolicLink()) {
      await assertSymlinkTargetUtf8(full, rel);
      symlinks.add(rel);
    } else if (stat.isFile()) {
      regularFiles.add(rel);
    } else {
      throw new Error(`Worktree contains non-regular filesystem entry: ${rel}`);
    }
  }

  const walked = await walkWorktreeTree({
    worktreePath,
    matcher,
    collectAllSubtrees,
    collapsedIgnoredDirs: status.ignoredNonDisposableDirs,
    throwOnProtected: true,
    validateSymlinkUtf8: true,
  });

  for (const f of walked.collectedRegularFiles) regularFiles.add(f);
  for (const s of walked.collectedSymlinks) symlinks.add(s);

  const totalEntries =
    regularFiles.size + symlinks.size + walked.emptyDirs.size;
  if (totalEntries > maxFiles) {
    throw new WorktreeSnapshotBoundExceededError(
      'files',
      totalEntries,
      maxFiles,
    );
  }

  let totalBytes = 0;
  const seenInodes = new Set<string>();
  let checkedFiles = 0;
  for (const rel of regularFiles) {
    checkedFiles += 1;
    if (checkedFiles % EVENT_LOOP_YIELD_INTERVAL === 0) {
      await yieldEventLoop();
    }
    const stat = await fs
      .lstat(path.join(worktreePath, rel))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
      });
    if (!stat?.isFile()) continue;
    const inodeKey = stat.ino > 0 ? `${stat.dev}:${stat.ino}` : '';
    if (inodeKey && seenInodes.has(inodeKey)) continue;
    if (inodeKey) seenInodes.add(inodeKey);
    totalBytes += stat.size;
    if (totalBytes > maxTotalBytes) {
      throw new WorktreeSnapshotBoundExceededError(
        'bytes',
        totalBytes,
        maxTotalBytes,
      );
    }
  }

  const entrySet = new Set<string>();
  for (const rel of regularFiles) {
    addAncestorDirs(entrySet, rel);
    entrySet.add(rel);
  }
  for (const rel of symlinks) {
    addAncestorDirs(entrySet, rel);
    entrySet.add(rel);
  }
  for (const dir of walked.emptyDirs) {
    addAncestorDirs(entrySet, dir);
    entrySet.add(dir);
  }

  const sorted = [...entrySet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    tarEntries: ['.', ...sorted],
    regularFiles,
    symlinks,
    emptyDirs: walked.emptyDirs,
  };
}

export async function verifyDeltaCheckoutMatchesCapture(options: {
  worktreePath: string;
  snapshotPath: string;
  matcher: SnapshotExclusionMatcher;
  expected: {
    headCommit: string;
    branch: string;
    deleted: readonly string[];
  };
}): Promise<boolean> {
  const { worktreePath, snapshotPath, matcher, expected } = options;

  const objectFormat = (
    await runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'rev-parse',
      '--show-object-format',
    ])
  ).trim();
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256') {
    throw new Error(
      `Unsupported Git object format in worktree snapshot: ${objectFormat}`,
    );
  }

  const captured = new Map<string, string>();
  const archivedDirs = new Set<string>();
  const hardlinks = new Map<string, string>();
  let archiveValid = true;

  const recordMember = (rel: string, content: string): void => {
    if (captured.has(rel)) {
      archiveValid = false;
      return;
    }
    captured.set(rel, content);
  };

  await tar.t({
    file: snapshotPath,
    strict: true,
    onEntry: async (entry) => {
      const rel = safeDeltaArchiveMemberName(
        entry.path,
        entry.type === 'Directory',
      );
      if (rel === undefined) {
        archiveValid = false;
        return;
      }
      if (rel === '') return;
      if (isProtectedDeltaRel(rel)) {
        archiveValid = false;
        return;
      }
      if (entry.type === 'File') {
        const hash = createHash(objectFormat);
        hash.update(`blob ${entry.size}\0`);
        for await (const chunk of entry.body) {
          hash.update(chunk);
        }
        recordMember(
          rel,
          `file:${hash.digest('hex')}:${(entry.mode ?? 0) & 0o100 ? '1' : '0'}`,
        );
      } else if (entry.type === 'SymbolicLink') {
        recordMember(rel, `symlink:${JSON.stringify(entry.linkpath ?? '')}`);
      } else if (entry.type === 'Link') {
        const target = safeDeltaArchiveMemberName(entry.linkpath ?? '', false);
        if (target === undefined || hardlinks.has(rel)) {
          archiveValid = false;
        } else {
          hardlinks.set(rel, target);
        }
      } else if (entry.type === 'Directory') {
        if (archivedDirs.has(rel)) {
          archiveValid = false;
        } else {
          archivedDirs.add(rel);
        }
      } else {
        archiveValid = false;
      }
    },
  });

  for (const [rel, target] of hardlinks) {
    const content = captured.get(target);
    if (content === undefined || !content.startsWith('file:')) {
      archiveValid = false;
    } else {
      recordMember(rel, content);
    }
  }
  for (const dir of archivedDirs) {
    if (captured.has(dir)) {
      archiveValid = false;
      break;
    }
  }

  if (!archiveValid) return false;

  // Leaf archived dirs are directories with no archived child file/symlink/dir.
  const dirsWithChildren = new Set<string>();
  for (const rel of captured.keys()) {
    addAncestorDirs(dirsWithChildren, rel);
  }
  for (const dir of archivedDirs) {
    addAncestorDirs(dirsWithChildren, dir);
  }
  const capturedEmptyDirs = new Set<string>();
  for (const dir of archivedDirs) {
    if (!dirsWithChildren.has(dir)) {
      capturedEmptyDirs.add(dir);
    }
  }

  const status = await readDeltaGitStatus(worktreePath, matcher);

  const expectedDeleted = new Set<string>();
  for (const rawDel of expected.deleted) {
    const safeDel = safeDeltaArchiveMemberName(rawDel, false);
    if (safeDel === undefined || isProtectedDeltaRel(safeDel)) {
      return false;
    }
    expectedDeleted.add(safeDel);
  }

  // Every purely deleted path (deleted from HEAD and not recreated in archive)
  // must be absent on disk.
  for (const delPath of expectedDeleted) {
    if (captured.has(delPath) || archivedDirs.has(delPath)) continue;
    const exists = await fs
      .lstat(path.join(worktreePath, delPath))
      .then(() => true)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      });
    if (exists) return false;
  }

  // Every tracked deletion reported now must have been recorded in expectedDeleted.
  for (const delPath of status.deletedTracked) {
    if (!expectedDeleted.has(delPath)) {
      // If a file was replaced by something else it may still appear as D + ??,
      // check whether it was archived as a replacement.
      if (!captured.has(delPath) && !archivedDirs.has(delPath)) {
        return false;
      }
    }
  }

  const collectAllSubtrees = new Set<string>(status.ignoredNonDisposableDirs);
  const currentRegularSet = new Set<string>();
  const currentSymlinkSet = new Set<string>();

  const toInspect = new Set<string>([
    ...status.trackedDirty,
    ...status.untrackedEntries,
    ...status.ignoredNonDisposableFiles,
    ...captured.keys(),
  ]);

  let inspected = 0;
  for (const rel of toInspect) {
    inspected += 1;
    if (inspected % EVENT_LOOP_YIELD_INTERVAL === 0) {
      await yieldEventLoop();
    }
    if (isProtectedDeltaRel(rel)) {
      return false;
    }
    const isArchived = captured.has(rel);
    if (!isArchived && isExcludedBySnapshotMatcher(rel, matcher)) {
      continue;
    }
    const stat = await fs
      .lstat(path.join(worktreePath, rel))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
      });
    if (stat === null) {
      if (isArchived) return false;
      continue;
    }
    if (stat.isDirectory()) {
      if (isArchived) return false;
      if (status.trackedTypechanged.has(rel) && !archivedDirs.has(rel)) {
        return false;
      }
      collectAllSubtrees.add(rel);
    } else if (stat.isSymbolicLink()) {
      currentSymlinkSet.add(rel);
    } else if (stat.isFile()) {
      currentRegularSet.add(rel);
    } else {
      throw new Error(`Worktree contains non-regular filesystem entry: ${rel}`);
    }
  }

  const knownTraversalDirs = new Set<string>(archivedDirs);
  for (const rel of captured.keys()) {
    addAncestorDirs(knownTraversalDirs, rel);
  }
  const walked = await walkWorktreeTree({
    worktreePath,
    matcher,
    collectAllSubtrees,
    collapsedIgnoredDirs: status.ignoredNonDisposableDirs,
    knownDirs: knownTraversalDirs,
    knownFiles: new Set(captured.keys()),
    throwOnProtected: false,
    validateSymlinkUtf8: true,
  });

  if (walked.caseVariantProtected.size > 0) {
    return false;
  }
  for (const f of walked.collectedRegularFiles) currentRegularSet.add(f);
  for (const s of walked.collectedSymlinks) currentSymlinkSet.add(s);

  // Check archived directories all exist on disk.
  for (const dir of archivedDirs) {
    if (!walked.observedKnownDirs.has(dir)) {
      return false;
    }
  }

  // V3 snapshots captured before empty-ancestor suppression may retain
  // disposable shells. Tolerate exactly those shells when they still hold
  // disposable content; fresh empty directories and other drift still fail.
  let toleratedLegacyShells = 0;
  for (const dir of capturedEmptyDirs) {
    if (
      walked.suppressedDisposableDirs.has(dir) &&
      !walked.emptyDirs.has(dir)
    ) {
      toleratedLegacyShells += 1;
      continue;
    }
    if (!walked.emptyDirs.has(dir)) {
      return false;
    }
  }
  if (
    walked.emptyDirs.size + toleratedLegacyShells !==
    capturedEmptyDirs.size
  ) {
    return false;
  }

  // Build content map for current regular files and symlinks.
  const regularFiles = [...currentRegularSet];
  const current = new Map<string, string>();
  if (regularFiles.length > 0) {
    const identities = await computeCarriedIdentities(
      worktreePath,
      regularFiles,
    );
    let idx = 0;
    for (const entry of identities) {
      idx += 1;
      if (idx % (EVENT_LOOP_YIELD_INTERVAL * 10) === 0) {
        await yieldEventLoop();
      }
      if (entry.hash === null || !currentRegularSet.has(entry.path)) continue;
      current.set(
        entry.path,
        `file:${entry.hash}:${entry.executable ? '1' : '0'}`,
      );
    }
  }
  for (const rel of currentSymlinkSet) {
    let target: string;
    try {
      target = await assertSymlinkTargetUtf8(path.join(worktreePath, rel), rel);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw error;
    }
    current.set(rel, `symlink:${JSON.stringify(target)}`);
  }

  if (current.size !== captured.size) {
    return false;
  }
  for (const [rel, expectedValue] of captured) {
    if (current.get(rel) !== expectedValue) {
      return false;
    }
  }

  await fs.access(path.join(worktreePath, '.git'));
  const [headCommit, branch] = await Promise.all([
    runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'rev-parse',
      'HEAD',
    ]),
    runGit(worktreePath, [
      ...NO_EXEC_CONFIG,
      '--no-optional-locks',
      'branch',
      '--show-current',
    ]),
  ]);
  return (
    headCommit.trim() === expected.headCommit &&
    branch.trim() === expected.branch
  );
}
