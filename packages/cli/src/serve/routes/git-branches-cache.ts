/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  fetchGitBranches,
  type GitBranchesResult,
} from '@qwen-code/qwen-code-core/utils/git-branches.js';
import {
  realpathOrAsync,
  setBoundedLru,
  statSigAsync,
  touchLru,
} from '@qwen-code/serve/support/serve/stat-cache-utils.js';

/**
 * Hard ceiling before a fingerprint-validated `GET /git/branches` snapshot is
 * re-probed even when all ref/HEAD/config signatures match (coarse-mtime
 * backstop, aligned with `AUTOFIX_PR_WATCHES_CACHE_TTL_MS`).
 */
export const GIT_BRANCHES_CACHE_TTL_MS = 300_000;
export const GIT_BRANCHES_BUDGET_EXHAUSTED_TTL_MS = 10_000;
export const GIT_BRANCHES_MAX_STAT_ENTRIES = 1_000;
const MAX_CACHE_ENTRIES = 64;
const STAT_BATCH_SIZE = 32;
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

type FingerprintResult =
  | { kind: 'ok'; fingerprint: string }
  | { kind: 'budget_exhausted' }
  | { kind: 'error' };

const cache = new Map<string, CacheEntry>();
const budgetExhaustedUntil = new Map<string, number>();
const inFlight = new Map<string, Promise<GitBranchesResult>>();
let invalidationGeneration = 0;

async function findGitRootAsync(directory: string): Promise<string | null> {
  let currentDir = path.resolve(directory);
  for (;;) {
    try {
      await fs.promises.access(path.join(currentDir, '.git'));
      return currentDir;
    } catch {
      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        return null;
      }
      currentDir = parentDir;
    }
  }
}

async function readBoundedRegularFileAsync(
  filePath: string,
  cap: number,
): Promise<string | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    const flags = (fs.constants.O_RDONLY ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    handle = await fs.promises.open(filePath, flags);
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const buf = Buffer.alloc(cap + 1);
    let offset = 0;
    while (offset < cap + 1) {
      const { bytesRead } = await handle.read(
        buf,
        offset,
        cap + 1 - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > cap) return null;
    return buf.toString('utf8', 0, offset);
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {
        // Ignore close errors after read settled.
      });
    }
  }
}

async function resolveGitDirsAsync(cwd: string): Promise<GitDirs | null> {
  const repoRoot = await findGitRootAsync(cwd);
  if (!repoRoot) return null;
  const dotgit = path.join(repoRoot, '.git');
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(dotgit);
  } catch {
    return null;
  }
  if (st.isDirectory()) {
    const canonical = await realpathOrAsync(dotgit);
    return { gitDir: canonical, commonDir: canonical };
  }
  if (!st.isFile()) return null;

  const content = await readBoundedRegularFileAsync(
    dotgit,
    MAX_GITDIR_POINTER_BYTES,
  );
  if (!content) return null;
  const match = /^gitdir:\s*(\S[^\n]*?)(?:\r?\n|$)/m.exec(content);
  if (!match) return null;
  const rawTarget = (match[1] ?? '').split('\0')[0]?.trim();
  if (!rawTarget) return null;
  const gitDir = await realpathOrAsync(path.resolve(repoRoot, rawTarget));

  const commonDirFile = path.join(gitDir, 'commondir');
  let commonDirExists = false;
  try {
    await fs.promises.lstat(commonDirFile);
    commonDirExists = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return null;
    }
  }
  if (!commonDirExists) {
    return { gitDir, commonDir: gitDir };
  }
  const commonDirPointer = await readBoundedRegularFileAsync(
    commonDirFile,
    MAX_GITDIR_POINTER_BYTES,
  );
  if (commonDirPointer === null) return null;
  const firstLine = commonDirPointer.split('\n', 1)[0]?.split('\0')[0]?.trim();
  if (!firstLine) return null;
  const commonDir = await realpathOrAsync(path.resolve(gitDir, firstLine));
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

async function collectRefTreeSigs(
  rootDir: string,
  parts: string[],
  budget: { remaining: number },
): Promise<'ok' | 'budget_exhausted' | 'error'> {
  const rootSig = await statSigAsync(rootDir, false);
  parts.push(`${rootDir}=${rootSig}`);
  if (rootSig === 'missing') return 'ok';
  if (--budget.remaining < 0) return 'budget_exhausted';

  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return 'error';
    }
    if (entries.length > budget.remaining) {
      return 'budget_exhausted';
    }
    budget.remaining -= entries.length;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (let i = 0; i < entries.length; i += STAT_BATCH_SIZE) {
      const batch = entries.slice(i, i + STAT_BATCH_SIZE);
      const sigs = await Promise.all(
        batch.map((entry) => statSigAsync(path.join(dir, entry.name), false)),
      );
      for (let j = 0; j < batch.length; j += 1) {
        const entry = batch[j]!;
        const fullPath = path.join(dir, entry.name);
        parts.push(`${fullPath}=${sigs[j]}`);
        if (entry.isDirectory()) {
          stack.push(fullPath);
        }
      }
    }
  }
  return 'ok';
}

async function computeFingerprint(
  dirs: GitDirs,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<FingerprintResult> {
  try {
    const headPath = path.join(dirs.gitDir, 'HEAD');
    const headContent = await readBoundedRegularFileAsync(
      headPath,
      MAX_HEAD_READ_BYTES,
    );
    const home = resolveEnvHome(env);
    const fixedTargets: Array<[string, string]> = [
      ['HEAD', headPath],
      ['logs/HEAD', path.join(dirs.gitDir, 'logs', 'HEAD')],
      ['packed-refs', path.join(dirs.commonDir, 'packed-refs')],
      ['config', path.join(dirs.commonDir, 'config')],
      ['reftable', path.join(dirs.commonDir, 'reftable', 'tables.list')],
    ];
    if (dirs.gitDir !== dirs.commonDir) {
      fixedTargets.push(
        ['wt-reftable', path.join(dirs.gitDir, 'reftable', 'tables.list')],
        ['wt-config', path.join(dirs.gitDir, 'config.worktree')],
      );
    }
    if (home) {
      fixedTargets.push(
        ['home-gitconfig', path.join(home, '.gitconfig')],
        ['home-xdg-gitconfig', path.join(home, '.config', 'git', 'config')],
      );
    }
    const fixedSigs = await Promise.all(
      fixedTargets.map(([, filePath]) => statSigAsync(filePath)),
    );
    const parts = fixedTargets.map(([label], idx) =>
      label === 'HEAD'
        ? `HEAD=${fixedSigs[idx]}:${headContent ?? 'missing'}`
        : `${label}=${fixedSigs[idx]}`,
    );

    const budget = { remaining: GIT_BRANCHES_MAX_STAT_ENTRIES };
    for (const sub of ['heads', 'remotes', 'tags']) {
      const status = await collectRefTreeSigs(
        path.join(dirs.commonDir, 'refs', sub),
        parts,
        budget,
      );
      if (status !== 'ok') {
        return { kind: status };
      }
    }
    return { kind: 'ok', fingerprint: parts.join('\n') };
  } catch {
    return { kind: 'error' };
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
  const dirs = await resolveGitDirsAsync(cwd);
  if (!dirs) {
    return fetcher(cwd, env);
  }

  // Skip repeated full-budget ref walks for repos recently observed above
  // `GIT_BRANCHES_MAX_STAT_ENTRIES`; stays fail-open (never caches stale refs)
  // and re-probes once the short TTL expires or a write invalidates the repo.
  const nowBeforeWalk = Date.now();
  const exhaustedUntil = budgetExhaustedUntil.get(dirs.commonDir);
  if (exhaustedUntil !== undefined) {
    if (nowBeforeWalk < exhaustedUntil) {
      touchLru(budgetExhaustedUntil, dirs.commonDir, exhaustedUntil);
      return fetcher(cwd, env);
    }
    budgetExhaustedUntil.delete(dirs.commonDir);
  }

  const genAtStart = invalidationGeneration;
  const fpResult = await computeFingerprint(dirs, env);
  if (fpResult.kind === 'budget_exhausted') {
    if (invalidationGeneration === genAtStart) {
      setBoundedLru(
        budgetExhaustedUntil,
        dirs.commonDir,
        Date.now() + GIT_BRANCHES_BUDGET_EXHAUSTED_TTL_MS,
        MAX_CACHE_ENTRIES,
      );
    }
    return fetcher(cwd, env);
  }
  if (fpResult.kind !== 'ok') {
    return fetcher(cwd, env);
  }

  const { fingerprint } = fpResult;
  const cacheKey = buildCacheKey(dirs, env);
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (cached && cached.fingerprint === fingerprint && now < cached.expiresAt) {
    touchLru(cache, cacheKey, cached);
    return cached.result;
  }

  const flightKey = `${cacheKey}\0${fingerprint}\0${genAtStart}`;
  const pending = inFlight.get(flightKey);
  if (pending) {
    return pending;
  }

  const request = fetcher(cwd, env)
    .then((result) => {
      if (invalidationGeneration === genAtStart) {
        setBoundedLru(
          cache,
          cacheKey,
          {
            commonDir: dirs.commonDir,
            fingerprint,
            expiresAt: Date.now() + GIT_BRANCHES_CACHE_TTL_MS,
            result,
          },
          MAX_CACHE_ENTRIES,
        );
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

export async function invalidateGitBranchesCache(cwd?: string): Promise<void> {
  // Bump synchronously before any `await` so in-flight reads started before
  // invalidation cannot repopulate the cache with pre-mutation results.
  invalidationGeneration += 1;
  if (!cwd) {
    cache.clear();
    budgetExhaustedUntil.clear();
    return;
  }
  const dirs = await resolveGitDirsAsync(cwd);
  if (!dirs) {
    cache.clear();
    budgetExhaustedUntil.clear();
    return;
  }
  budgetExhaustedUntil.delete(dirs.commonDir);
  for (const [key, entry] of cache) {
    if (entry.commonDir === dirs.commonDir) {
      cache.delete(key);
    }
  }
}

export function clearGitBranchesCacheForTesting(): void {
  invalidationGeneration += 1;
  cache.clear();
  budgetExhaustedUntil.clear();
  inFlight.clear();
}
