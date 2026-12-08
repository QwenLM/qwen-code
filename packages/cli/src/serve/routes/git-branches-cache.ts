/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  fetchGitBranches,
  type GitBranchesResult,
} from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { findGitRoot } from '@qwen-code/qwen-code-core/utils/gitUtils.js';

export const GIT_BRANCHES_CACHE_TTL_MS = 10_000;
const MAX_CACHE_ENTRIES = 64;
const MAX_STAT_ENTRIES = 1_000;
const MAX_GITDIR_POINTER_BYTES = 8_192;
const MAX_HEAD_READ_BYTES = 256;

interface GitDirs {
  gitDir: string;
  commonDir: string;
}

interface CacheEntry {
  commonDir: string;
  fingerprint: string;
  expiresAt: number;
  result: GitBranchesResult;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<GitBranchesResult>>();
let invalidationGeneration = 0;

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function readBoundedRegularFile(filePath: string, cap: number): string | null {
  let fd: number | null = null;
  try {
    const flags = (fs.constants.O_RDONLY ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const buf = Buffer.alloc(cap + 1);
    const bytes = fs.readSync(fd, buf, 0, cap + 1, 0);
    if (bytes > cap) return null;
    return buf.toString('utf8', 0, bytes);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors after read settled.
      }
    }
  }
}

function resolveGitDirs(cwd: string): GitDirs | null {
  const repoRoot = findGitRoot(cwd);
  if (!repoRoot) return null;
  const dotgit = path.join(repoRoot, '.git');
  let st: fs.Stats | undefined;
  try {
    st = fs.statSync(dotgit, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!st) return null;
  if (st.isDirectory()) {
    const canonical = realpathOr(dotgit);
    return { gitDir: canonical, commonDir: canonical };
  }
  if (!st.isFile()) return null;

  const content = readBoundedRegularFile(dotgit, MAX_GITDIR_POINTER_BYTES);
  if (!content) return null;
  const match = /^gitdir:\s*(\S[^\n]*?)(?:\r?\n|$)/m.exec(content);
  if (!match) return null;
  const rawTarget = (match[1] ?? '').split('\0')[0]?.trim();
  if (!rawTarget) return null;
  const gitDir = realpathOr(path.resolve(repoRoot, rawTarget));

  const commonDirFile = path.join(gitDir, 'commondir');
  let commonDirStat: fs.Stats | undefined;
  try {
    commonDirStat = fs.lstatSync(commonDirFile, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!commonDirStat) {
    return { gitDir, commonDir: gitDir };
  }
  const commonDirPointer = readBoundedRegularFile(
    commonDirFile,
    MAX_GITDIR_POINTER_BYTES,
  );
  if (commonDirPointer === null) return null;
  const firstLine = commonDirPointer.split('\n', 1)[0]?.split('\0')[0]?.trim();
  if (!firstLine) return null;
  const commonDir = realpathOr(path.resolve(gitDir, firstLine));
  return { gitDir, commonDir };
}

function readEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(env, name)) {
    return env[name];
  }
  if (process.platform !== 'win32') return undefined;
  const target = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target) {
      return env[key];
    }
  }
  return undefined;
}

function resolveEnvHome(
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (env === undefined) return os.homedir();
  const explicitHome =
    readEnvValue(env, 'HOME') ??
    (process.platform === 'win32'
      ? readEnvValue(env, 'USERPROFILE')
      : undefined);
  return explicitHome || undefined;
}

function statSig(filePath: string, followSymlinks = true): string {
  const st = followSymlinks
    ? fs.statSync(filePath, { throwIfNoEntry: false })
    : fs.lstatSync(filePath, { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : 'missing';
}

function collectRefTreeSigs(
  rootDir: string,
  parts: string[],
  budget: { remaining: number },
): boolean {
  const rootSig = statSig(rootDir, false);
  parts.push(`${rootDir}=${rootSig}`);
  if (rootSig === 'missing') return true;
  if (--budget.remaining < 0) return false;

  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (--budget.remaining < 0) return false;
      const fullPath = path.join(dir, entry.name);
      parts.push(`${fullPath}=${statSig(fullPath, false)}`);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
  return true;
}

function computeFingerprint(
  dirs: GitDirs,
  env?: Readonly<Record<string, string | undefined>>,
): string | null {
  try {
    const headPath = path.join(dirs.gitDir, 'HEAD');
    const headContent = readBoundedRegularFile(headPath, MAX_HEAD_READ_BYTES);
    const home = resolveEnvHome(env);
    const parts: string[] = [
      `HEAD=${statSig(headPath)}:${headContent ?? 'missing'}`,
      `logs/HEAD=${statSig(path.join(dirs.gitDir, 'logs', 'HEAD'))}`,
      `packed-refs=${statSig(path.join(dirs.commonDir, 'packed-refs'))}`,
      `config=${statSig(path.join(dirs.commonDir, 'config'))}`,
      `reftable=${statSig(path.join(dirs.commonDir, 'reftable', 'tables.list'))}`,
    ];
    if (dirs.gitDir !== dirs.commonDir) {
      parts.push(
        `wt-reftable=${statSig(path.join(dirs.gitDir, 'reftable', 'tables.list'))}`,
        `wt-config=${statSig(path.join(dirs.gitDir, 'config.worktree'))}`,
      );
    }
    if (home) {
      parts.push(
        `home-gitconfig=${statSig(path.join(home, '.gitconfig'))}`,
        `home-xdg-gitconfig=${statSig(path.join(home, '.config', 'git', 'config'))}`,
      );
    }
    const budget = { remaining: MAX_STAT_ENTRIES };
    for (const sub of ['heads', 'remotes', 'tags']) {
      if (
        !collectRefTreeSigs(
          path.join(dirs.commonDir, 'refs', sub),
          parts,
          budget,
        )
      ) {
        return null;
      }
    }
    return parts.join('\n');
  } catch {
    return null;
  }
}

function buildCacheKey(
  dirs: GitDirs,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  if (env === undefined) {
    return `${dirs.gitDir}\0${dirs.commonDir}\0inherited`;
  }
  const home = resolveEnvHome(env) ?? '';
  const pathEnv = readEnvValue(env, 'PATH') ?? '';
  return `${dirs.gitDir}\0${dirs.commonDir}\0explicit\0${home}\0${pathEnv}`;
}

export async function getCachedGitBranches(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  fetcher: typeof fetchGitBranches = fetchGitBranches,
): Promise<GitBranchesResult> {
  const dirs = resolveGitDirs(cwd);
  if (!dirs) {
    return fetcher(cwd, env);
  }
  const fingerprint = computeFingerprint(dirs, env);
  if (fingerprint === null) {
    return fetcher(cwd, env);
  }

  const cacheKey = buildCacheKey(dirs, env);
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (cached && cached.fingerprint === fingerprint && now < cached.expiresAt) {
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return cached.result;
  }

  const genAtStart = invalidationGeneration;
  const flightKey = `${cacheKey}\0${fingerprint}\0${genAtStart}`;
  const pending = inFlight.get(flightKey);
  if (pending) {
    return pending;
  }

  const request = fetcher(cwd, env)
    .then((result) => {
      if (invalidationGeneration === genAtStart) {
        cache.delete(cacheKey);
        cache.set(cacheKey, {
          commonDir: dirs.commonDir,
          fingerprint,
          expiresAt: Date.now() + GIT_BRANCHES_CACHE_TTL_MS,
          result,
        });
        if (cache.size > MAX_CACHE_ENTRIES) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
      }
      return result;
    })
    .finally(() => {
      if (inFlight.get(flightKey) === request) {
        inFlight.delete(flightKey);
      }
    });

  inFlight.set(flightKey, request);
  return request;
}

export function invalidateGitBranchesCache(cwd?: string): void {
  invalidationGeneration += 1;
  if (!cwd) {
    cache.clear();
    return;
  }
  const dirs = resolveGitDirs(cwd);
  if (!dirs) {
    cache.clear();
    return;
  }
  for (const [key, entry] of cache) {
    if (entry.commonDir === dirs.commonDir) {
      cache.delete(key);
    }
  }
}

export function clearGitBranchesCacheForTesting(): void {
  invalidationGeneration += 1;
  cache.clear();
  inFlight.clear();
}
