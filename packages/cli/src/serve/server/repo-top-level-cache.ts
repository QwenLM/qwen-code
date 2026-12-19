/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';

const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_TTL_MS = 60_000;
const MAX_ANCESTOR_DEPTH = 128;
const MAX_GITFILE_BYTES = 4096;
const GITDIR_LINE_RE = /^gitdir:\s*(.+?)\s*$/m;

interface DirSnapshot {
  dir: string;
  dirSig: string;
  gitPresent: boolean;
  gitSig: string;
}

interface CacheEntry {
  value: string | null;
  dirs: readonly string[];
  signature: string;
  expiresAt: number;
}

export interface RepoTopLevelCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
  load?: (workspaceCwd: string) => Promise<string | null>;
}

export interface RepoTopLevelCache {
  get(workspaceCwd: string): Promise<string | null>;
  clear(): void;
  size(): number;
}

function isCaseFoldingPlatform(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function normalizePathForMatch(value: string): string {
  const resolved = path.resolve(value);
  return isCaseFoldingPlatform() ? resolved.toLowerCase() : resolved;
}

function isMissingEntryError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function fingerprintHeadPresence(gitDir: string): Promise<string> {
  try {
    const stat = await fs.lstat(path.join(gitDir, 'HEAD'));
    if (stat.isFile()) return 'head:f';
    if (stat.isSymbolicLink()) {
      const target = await fs
        .readlink(path.join(gitDir, 'HEAD'))
        .catch(() => '');
      return `head:l:${target}`;
    }
    return 'head:o';
  } catch (error) {
    return isMissingEntryError(error) ? 'head:absent' : 'head:err';
  }
}

async function fingerprintGitTarget(targetPath: string): Promise<string> {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isDirectory()) {
      const headSig = await fingerprintHeadPresence(targetPath);
      return `target:dir:${stat.dev}:${stat.ino}:${stat.mode}:${headSig}`;
    }
    if (stat.isSymbolicLink()) {
      const linkTarget = await fs.readlink(targetPath).catch(() => '');
      try {
        const resolved = await fs.stat(targetPath);
        if (resolved.isDirectory()) {
          const headSig = await fingerprintHeadPresence(targetPath);
          return `target:link:${stat.dev}:${stat.ino}:${linkTarget}:dir:${resolved.dev}:${resolved.ino}:${resolved.mode}:${headSig}`;
        }
        return `target:link:${stat.dev}:${stat.ino}:${linkTarget}:other:${resolved.dev}:${resolved.ino}:${resolved.mode}`;
      } catch {
        return `target:link:${stat.dev}:${stat.ino}:${linkTarget}:dangling`;
      }
    }
    return `target:other:${stat.dev}:${stat.ino}:${stat.mode}`;
  } catch (error) {
    return isMissingEntryError(error) ? 'target:absent' : 'target:err';
  }
}

async function fingerprintGitEntry(
  dir: string,
): Promise<{ present: boolean; sig: string } | null> {
  const gitPath = path.join(dir, '.git');
  let stat;
  try {
    stat = await fs.lstat(gitPath);
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { present: false, sig: 'absent' };
    }
    return null;
  }

  if (stat.isDirectory()) {
    const headSig = await fingerprintHeadPresence(gitPath);
    return {
      present: true,
      sig: `dir:${stat.dev}:${stat.ino}:${stat.mode}:${headSig}`,
    };
  }

  if (stat.isFile()) {
    if (stat.size > MAX_GITFILE_BYTES) return null;
    let raw: string;
    try {
      raw = await fs.readFile(gitPath, 'utf8');
    } catch {
      return null;
    }
    const baseSig = `file:${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${raw}`;
    const match = GITDIR_LINE_RE.exec(raw);
    if (!match?.[1]) {
      return { present: true, sig: baseSig };
    }
    const targetSig = await fingerprintGitTarget(path.resolve(dir, match[1]));
    return { present: true, sig: `${baseSig}:${targetSig}` };
  }

  if (stat.isSymbolicLink()) {
    let linkTarget: string;
    try {
      linkTarget = await fs.readlink(gitPath);
    } catch {
      return null;
    }
    let targetSig = 'dangling';
    try {
      const resolved = await fs.stat(gitPath);
      if (resolved.isDirectory()) {
        const headSig = await fingerprintHeadPresence(gitPath);
        targetSig = `dir:${resolved.dev}:${resolved.ino}:${resolved.mode}:${headSig}`;
      } else if (resolved.isFile()) {
        targetSig = `file:${resolved.dev}:${resolved.ino}:${resolved.mode}:${resolved.size}:${resolved.mtimeMs}:${resolved.ctimeMs}`;
      } else {
        targetSig = `other:${resolved.dev}:${resolved.ino}:${resolved.mode}`;
      }
    } catch {
      targetSig = 'dangling';
    }
    return {
      present: true,
      sig: `symlink:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${linkTarget}:${targetSig}`,
    };
  }

  return null;
}

async function snapshotDirectoryEntry(
  dir: string,
): Promise<DirSnapshot | null> {
  let stat;
  try {
    stat = await fs.lstat(dir);
  } catch {
    return null;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return null;
  }
  const git = await fingerprintGitEntry(dir);
  if (!git) return null;
  return {
    dir,
    dirSig: `${stat.dev}:${stat.ino}`,
    gitPresent: git.present,
    gitSig: git.sig,
  };
}

function serializeSnapshots(snapshots: readonly DirSnapshot[]): string {
  return snapshots
    .map((entry) => `${entry.dir}\0${entry.dirSig}\0${entry.gitSig}`)
    .join('\0\0');
}

async function snapshotChainToRoot(
  startDir: string,
): Promise<{ snapshots: DirSnapshot[]; reachedRoot: boolean } | null> {
  const snapshots: DirSnapshot[] = [];
  let cursor = path.resolve(startDir);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const snap = await snapshotDirectoryEntry(cursor);
    if (!snap) {
      return snapshots.length > 0 ? { snapshots, reachedRoot: false } : null;
    }
    snapshots.push(snap);
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return { snapshots, reachedRoot: true };
    }
    cursor = parent;
  }
  return snapshots.length > 0 ? { snapshots, reachedRoot: false } : null;
}

async function snapshotSpecificDirsSignature(
  dirs: readonly string[],
): Promise<string | null> {
  const snapshots = await Promise.all(
    dirs.map((dir) => snapshotDirectoryEntry(dir)),
  );
  if (snapshots.some((snap) => snap === null)) {
    return null;
  }
  return serializeSnapshots(snapshots as DirSnapshot[]);
}

export function createRepoTopLevelCache(
  options: RepoTopLevelCacheOptions = {},
): RepoTopLevelCache {
  const maxEntries = Math.max(0, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_TTL_MS);
  const now = options.now ?? (() => Date.now());
  const load =
    options.load ??
    ((workspaceCwd: string) =>
      new GitWorktreeService(workspaceCwd).getRepoTopLevel());
  const entries = new Map<string, CacheEntry>();

  const store = (key: string, entry: CacheEntry): void => {
    if (maxEntries === 0 || ttlMs === 0) return;
    if (entries.has(key)) {
      entries.delete(key);
    } else if (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) {
        entries.delete(oldest);
      }
    }
    entries.set(key, entry);
  };

  return {
    async get(workspaceCwd: string): Promise<string | null> {
      const key = path.resolve(workspaceCwd);
      const cached = entries.get(key);
      if (cached) {
        if (now() < cached.expiresAt) {
          const currentSig = await snapshotSpecificDirsSignature(cached.dirs);
          if (currentSig !== null && currentSig === cached.signature) {
            entries.delete(key);
            entries.set(key, cached);
            return cached.value;
          }
        }
        entries.delete(key);
      }

      const beforeChain = await snapshotChainToRoot(key);
      const value = await load(workspaceCwd);
      if (beforeChain === null) {
        return value;
      }

      if (value === null) {
        // Only negatively cache when we inspected up to the filesystem root and
        // no `.git` entry exists along the chain; otherwise `null` may reflect
        // a transient git failure or an unreadable ancestor.
        if (
          beforeChain.reachedRoot &&
          beforeChain.snapshots.every((entry) => !entry.gitPresent)
        ) {
          const dirs = beforeChain.snapshots.map((entry) => entry.dir);
          const afterSig = await snapshotSpecificDirsSignature(dirs);
          if (
            afterSig !== null &&
            afterSig === serializeSnapshots(beforeChain.snapshots)
          ) {
            store(key, {
              value: null,
              dirs,
              signature: afterSig,
              expiresAt: now() + ttlMs,
            });
          }
        }
        return value;
      }

      if (value.length > 0) {
        const normalizedTop = normalizePathForMatch(value);
        const topIndex = beforeChain.snapshots.findIndex(
          (entry) => normalizePathForMatch(entry.dir) === normalizedTop,
        );
        if (topIndex !== -1 && beforeChain.snapshots[topIndex]!.gitPresent) {
          const relevantBefore = beforeChain.snapshots.slice(0, topIndex + 1);
          const dirs = relevantBefore.map((entry) => entry.dir);
          const afterSig = await snapshotSpecificDirsSignature(dirs);
          if (
            afterSig !== null &&
            afterSig === serializeSnapshots(relevantBefore)
          ) {
            store(key, {
              value,
              dirs,
              signature: afterSig,
              expiresAt: now() + ttlMs,
            });
          }
        }
      }
      return value;
    },
    clear(): void {
      entries.clear();
    },
    size(): number {
      return entries.size;
    },
  };
}

const defaultRepoTopLevelCache = createRepoTopLevelCache();

export function getCachedRepoTopLevel(
  realWorkspace: string,
): Promise<string | null> {
  return defaultRepoTopLevelCache.get(realWorkspace);
}

export function clearRepoTopLevelCacheForTesting(): void {
  defaultRepoTopLevelCache.clear();
}
