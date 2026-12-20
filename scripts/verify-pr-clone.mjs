#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Materialize a clean, standalone, non-promisor PR clone for `/verify-pr`.
 *
 * A container or VM round needs a standalone `.git` directory inside `<pr-clone>`
 * (not a linked worktree pointing at a host path) and a non-promisor object
 * store (git < 2.45 cannot disable promisor lazy-fetch on host-side prepare).
 *
 * Cloning from a maintainer's local partial (`blob:none`) checkout via
 * `git clone --no-local` fails inside `git-upload-pack` when historical blobs
 * are absent, and two separate unreferenced `git fetch --depth=1` calls
 * download the full tree pack twice. This script keeps a dedicated, public,
 * non-promisor bare cache per repository, fetches both PR coordinates in a
 * single transfer, streams only the target PR's reachable closure into fresh
 * pack files on the destination filesystem (structurally hardlink-free on
 * every OS and immune to cross-device EXDEV), and atomically swaps `<dest>`
 * into place.
 *
 * Exit codes:
 *   0    standalone PR clone ready at `--dest`
 *   2    usage or argument error
 *   3    git, gh, lock, safety-check, or filesystem failure
 *   129/130/143  interrupted by SIGHUP / SIGINT / SIGTERM after staging cleanup
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isEntryPoint } from './lib/entry-point.js';

export const OID = /^[0-9a-f]{40}$/;
export const REPO = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
export const DEFAULT_DEPTH = 50;
export const MERGE_BASE_DEEPEN_STEP = 200;
export const DEFAULT_LOCK_TIMEOUT_MS = 120_000;
export const DEFAULT_LOCK_POLL_MS = 150;
export const STALE_LOCK_AGE_MS = 15 * 60 * 1000;
export const REPACK_PACK_THRESHOLD = 16;
export const OWNERSHIP_MARKER_NAME = 'verify-pr-clone.json';
export const CACHE_DEPTH_META_NAME = 'verify-pr-cache-depth';

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

export const GIT_ENV_SCRUB_KEYS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

export const GIT_SAFE_ENV_OVERRIDES = Object.freeze({
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
});

export const GIT_LOCAL_ENV_OVERRIDES = Object.freeze({
  ...GIT_SAFE_ENV_OVERRIDES,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: NULL_DEVICE,
});

export const GIT_FETCH_HARDENING = Object.freeze([
  '-c',
  'core.fsmonitor=false',
  '-c',
  `core.hooksPath=${NULL_DEVICE}`,
  '-c',
  `core.excludesFile=${NULL_DEVICE}`,
  '-c',
  `core.attributesFile=${NULL_DEVICE}`,
  '-c',
  'fetch.recurseSubmodules=false',
  '-c',
  'protocol.ext.allow=never',
]);

export const GIT_LOCAL_HARDENING = Object.freeze([
  ...GIT_FETCH_HARDENING,
  '-c',
  'credential.helper=',
]);

const SIGNAL_EXIT_CODES = Object.freeze({
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
});

const HELP = `Usage: node scripts/verify-pr-clone.mjs <pr> --repo <owner>/<repo> --dest <dir> [options]

Materializes a clean, standalone, non-promisor PR clone checked out at PR HEAD
and carrying the PR base commit, suitable for \`verify-pr-prepare.mjs\` and
container/VM verification rounds.

Options:
  --repo <owner>/<repo>  Required GitHub repository slug (never inferred from origin)
  --dest <dir>           Required destination directory for the standalone clone
  --head <oid>           Optional 40-hex PR head commit (must be paired with --base)
  --base <oid>           Optional 40-hex PR base commit (must be paired with --head)
  --base-ref <name>      Optional base branch name used as fetch fallback
  --cache <dir>          Bare cache directory (default: ~/.cache/qwen-verify/repo-cache/<owner>/<repo>.git,
                         or $QWEN_VERIFY_REPO_CACHE)
  --remote-url <url>     Override remote git URL (default: https://github.com/<owner>/<repo>.git)
  --no-cache             Bypass the shared bare cache and run one direct remote fetch
  --depth <n>            Shallow fetch depth (default: ${DEFAULT_DEPTH} with automatic merge-base deepening;
                         0 disables --depth for full history)
  --force                Atomically replace an existing verify-pr-clone-managed --dest directory
  -h, --help             Show this help message
`;

export function parseRepo(value) {
  const match = REPO.exec(String(value ?? '').trim());
  if (!match) return null;
  if (
    match[1] === '.' ||
    match[1] === '..' ||
    match[2] === '.' ||
    match[2] === '..'
  ) {
    return null;
  }
  return { owner: match[1], name: match[2], slug: `${match[1]}/${match[2]}` };
}

export function defaultCachePath(owner, name, env = process.env) {
  const override = env?.QWEN_VERIFY_REPO_CACHE?.trim();
  if (override) return resolve(override);
  const home = env?.HOME || env?.USERPROFILE || homedir();
  return join(
    home,
    '.cache',
    'qwen-verify',
    'repo-cache',
    owner,
    `${name}.git`,
  );
}

export function isSafeRefName(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.startsWith('.') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock') ||
    name.includes('.lock/') ||
    name.includes('/.')
  ) {
    return false;
  }
  if (
    name.includes('..') ||
    name.includes('@{') ||
    name.includes('//') ||
    name.includes('\\')
  ) {
    return false;
  }
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return !/[ ~^:?*[\]]/.test(name);
}

export function parseArgs(argv, env = process.env) {
  const options = {
    pr: null,
    repo: null,
    dest: null,
    head: null,
    base: null,
    baseRef: null,
    cache: null,
    remoteUrl: null,
    noCache: false,
    depth: DEFAULT_DEPTH,
    explicitDepth: false,
    force: false,
    help: false,
  };

  const readValue = (flag, inlineValue, index) => {
    if (inlineValue !== null) {
      if (inlineValue.length === 0) {
        return { error: `${flag} requires a value` };
      }
      return { value: inlineValue, nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      return { error: `${flag} requires a value` };
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') {
      options.help = true;
      return options;
    }
    if (raw === '--no-cache') {
      options.noCache = true;
      continue;
    }
    if (raw === '--force') {
      options.force = true;
      continue;
    }
    if (raw.startsWith('--')) {
      const eq = raw.indexOf('=');
      const flag = eq === -1 ? raw : raw.slice(0, eq);
      const inlineValue = eq === -1 ? null : raw.slice(eq + 1);
      if (
        ![
          '--repo',
          '--dest',
          '--head',
          '--base',
          '--base-ref',
          '--cache',
          '--remote-url',
          '--depth',
        ].includes(flag)
      ) {
        return { error: `unknown option: ${flag}` };
      }
      const parsed = readValue(flag, inlineValue, i);
      if (parsed.error) return { error: parsed.error };
      i = parsed.nextIndex;
      const value = parsed.value;
      if (flag === '--repo') options.repo = value;
      else if (flag === '--dest') options.dest = value;
      else if (flag === '--head') options.head = value.trim().toLowerCase();
      else if (flag === '--base') options.base = value.trim().toLowerCase();
      else if (flag === '--base-ref') options.baseRef = value.trim();
      else if (flag === '--cache') options.cache = value;
      else if (flag === '--remote-url') options.remoteUrl = value.trim();
      else if (flag === '--depth') {
        if (!/^\d+$/.test(value)) {
          return { error: `--depth must be a non-negative integer: ${value}` };
        }
        options.depth = Number(value);
        options.explicitDepth = true;
      }
      continue;
    }
    if (raw.startsWith('-')) {
      return { error: `unknown option: ${raw}` };
    }
    if (options.pr !== null) {
      return { error: `unexpected extra argument: ${raw}` };
    }
    if (!/^[1-9]\d*$/.test(raw)) {
      return { error: `PR number must be a positive integer: ${raw}` };
    }
    options.pr = Number(raw);
  }

  if (options.pr === null) {
    return { error: 'a PR number is required' };
  }
  const parsedRepo = parseRepo(options.repo);
  if (!parsedRepo) {
    return { error: '--repo <owner>/<repo> is required' };
  }
  if (!options.dest || !options.dest.trim()) {
    return { error: '--dest <dir> is required' };
  }
  if (Boolean(options.head) !== Boolean(options.base)) {
    return { error: '--head and --base must be provided together' };
  }
  if (options.head && !OID.test(options.head)) {
    return { error: `--head must be a 40-character hex OID: ${options.head}` };
  }
  if (options.base && !OID.test(options.base)) {
    return { error: `--base must be a 40-character hex OID: ${options.base}` };
  }
  if (options.baseRef !== null && !isSafeRefName(options.baseRef)) {
    return { error: `invalid --base-ref: ${options.baseRef}` };
  }
  if (options.remoteUrl !== null) {
    if (options.remoteUrl.length === 0 || options.remoteUrl.startsWith('-')) {
      return { error: `invalid --remote-url: ${options.remoteUrl}` };
    }
  }

  return {
    ...options,
    owner: parsedRepo.owner,
    name: parsedRepo.name,
    slug: parsedRepo.slug,
    dest: resolve(options.dest),
    cache: options.noCache
      ? null
      : resolve(
          options.cache ??
            defaultCachePath(parsedRepo.owner, parsedRepo.name, env),
        ),
    remoteUrl: options.remoteUrl ?? `https://github.com/${parsedRepo.slug}.git`,
  };
}

export function buildSafeGitEnv(baseEnv = process.env, scope = 'local') {
  const env = {
    ...baseEnv,
    ...(scope === 'fetch' ? GIT_SAFE_ENV_OVERRIDES : GIT_LOCAL_ENV_OVERRIDES),
  };
  for (const key of GIT_ENV_SCRUB_KEYS) {
    delete env[key];
  }
  return env;
}

function defaultRun(command, args, options = {}) {
  const { gitScope = 'local', ...spawnOptions } = options;
  const env =
    command === 'git'
      ? buildSafeGitEnv(spawnOptions.env ?? process.env, gitScope)
      : spawnOptions.env;
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...spawnOptions,
    ...(env ? { env } : {}),
  });
}

function summarizeError(result) {
  if (result.signal) return `terminated by ${result.signal}`;
  const text = `${result.stderr || ''}\n${result.stdout || ''}`.trim();
  if (text) {
    return text.split('\n').slice(0, 6).join(' | ');
  }
  if (result.error?.message) return result.error.message;
  return `exit ${result.status}`;
}

function throwIfSignaled(result) {
  if (result?.signal && Object.hasOwn(SIGNAL_EXIT_CODES, result.signal)) {
    const error = new Error(`interrupted by ${result.signal}`);
    error.signal = result.signal;
    error.exitCode = SIGNAL_EXIT_CODES[result.signal];
    throw error;
  }
}

function canonicalizePath(targetPath) {
  const abs = resolve(targetPath);
  const tail = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  let base = cursor;
  try {
    base = realpathSync(cursor);
  } catch {
    base = cursor;
  }
  return tail.length ? join(base, ...tail) : base;
}

function isSameOrAncestor(ancestor, descendant) {
  if (ancestor === descendant) return true;
  const prefix = ancestor.endsWith(sep) ? ancestor : `${ancestor}${sep}`;
  return descendant.startsWith(prefix);
}

export function hasOwnershipMarker(dir) {
  const gitDir = join(dir, '.git');
  const markerPath = join(gitDir, OWNERSHIP_MARKER_NAME);
  try {
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    const gitStat = lstatSync(gitDir);
    if (gitStat.isSymbolicLink() || !gitStat.isDirectory()) return false;
    const markerStat = lstatSync(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) return false;
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8'));
    return parsed?.managedBy === 'verify-pr-clone';
  } catch {
    return false;
  }
}

export function validateTargetPaths({
  dest,
  cache,
  force,
  cwd = process.cwd(),
  home = homedir(),
  tmp = tmpdir(),
}) {
  const absDest = resolve(dest);
  if (dirname(absDest) === absDest) {
    return 'refusing to use filesystem root as --dest';
  }

  let destStat = null;
  try {
    destStat = lstatSync(absDest);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      return `cannot inspect --dest ${absDest}: ${error.message}`;
    }
  }
  if (destStat?.isSymbolicLink()) {
    return `refusing symlink --dest: ${absDest}`;
  }

  const canonDest = canonicalizePath(absDest);
  if (dirname(canonDest) === canonDest) {
    return 'refusing to use filesystem root as --dest';
  }
  const canonHome = canonicalizePath(home);
  if (isSameOrAncestor(canonDest, canonHome)) {
    return `refusing home directory or its ancestor as --dest: ${absDest}`;
  }
  const canonTmp = canonicalizePath(tmp);
  if (isSameOrAncestor(canonDest, canonTmp)) {
    return `refusing protected directory as --dest: ${absDest}`;
  }
  const canonCwd = canonicalizePath(cwd);
  if (isSameOrAncestor(canonDest, canonCwd)) {
    return `refusing --dest that equals or contains the current directory: ${absDest}`;
  }

  if (cache) {
    const absCache = resolve(cache);
    if (dirname(absCache) === absCache) {
      return 'refusing to use filesystem root as --cache';
    }
    try {
      if (lstatSync(absCache).isSymbolicLink()) {
        return `refusing symlink --cache: ${absCache}`;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        return `cannot inspect --cache ${absCache}: ${error.message}`;
      }
    }
    const canonCache = canonicalizePath(absCache);
    if (dirname(canonCache) === canonCache) {
      return 'refusing to use filesystem root as --cache';
    }
    if (isSameOrAncestor(canonCache, canonHome)) {
      return `refusing home directory or its ancestor as --cache: ${absCache}`;
    }
    if (isSameOrAncestor(canonCache, canonTmp)) {
      return `refusing protected directory as --cache: ${absCache}`;
    }
    if (isSameOrAncestor(canonCache, canonCwd)) {
      return `refusing --cache that equals or contains the current directory: ${absCache}`;
    }
    if (
      isSameOrAncestor(canonDest, canonCache) ||
      isSameOrAncestor(canonCache, canonDest)
    ) {
      return `--dest (${absDest}) and --cache (${absCache}) must not overlap`;
    }
  }

  if (destStat) {
    if (!destStat.isDirectory()) {
      return `refusing to replace non-directory --dest (${absDest}) — remove it manually or choose a fresh --dest`;
    }
    let entries;
    try {
      entries = readdirSync(absDest);
    } catch (error) {
      return `cannot inspect --dest ${absDest}: ${error.message}`;
    }
    if (entries.length > 0) {
      if (!force) {
        return `--dest already exists and is not empty (${absDest}) — pass --force to replace a verify-pr-clone checkout`;
      }
      if (!hasOwnershipMarker(absDest)) {
        return `refusing --force on non-empty --dest without verify-pr-clone ownership marker (.git/${OWNERSHIP_MARKER_NAME}): ${absDest} — remove it manually or choose a fresh --dest`;
      }
    }
  }
  return null;
}

export function resolveCoordinates(options, run = defaultRun) {
  if (options.head && options.base) {
    return {
      ok: true,
      head: options.head,
      base: options.base,
      baseRefName: options.baseRef,
    };
  }
  const view = run('gh', [
    'pr',
    'view',
    String(options.pr),
    '--repo',
    options.slug,
    '--json',
    'baseRefName,baseRefOid,headRefOid',
  ]);
  throwIfSignaled(view);
  if (view.status !== 0) {
    return { ok: false, error: `gh pr view failed: ${summarizeError(view)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(view.stdout);
  } catch {
    return { ok: false, error: 'gh pr view returned non-JSON output' };
  }
  const head = String(parsed?.headRefOid ?? '')
    .trim()
    .toLowerCase();
  const base = String(parsed?.baseRefOid ?? '')
    .trim()
    .toLowerCase();
  const rawBaseRef =
    typeof parsed?.baseRefName === 'string' ? parsed.baseRefName.trim() : null;
  if (!OID.test(head) || !OID.test(base)) {
    return {
      ok: false,
      error: 'gh pr view returned missing or invalid baseRefOid / headRefOid',
    };
  }
  return {
    ok: true,
    head,
    base,
    baseRefName:
      rawBaseRef && isSafeRefName(rawBaseRef) ? rawBaseRef : options.baseRef,
  };
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function sleepSync(ms) {
  if (ms <= 0) return;
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

export function withCacheLock(
  lockPath,
  fn,
  {
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    pollMs = DEFAULT_LOCK_POLL_MS,
    staleMs = STALE_LOCK_AGE_MS,
    isPidAlive = defaultIsPidAlive,
    sleep = sleepSync,
  } = {},
) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(
          fd,
          `${JSON.stringify({ pid: process.pid, token, at: Date.now() })}\n`,
        );
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;

      // Reclaim lock files left behind by dead processes or corrupt/PID-less
      // stale files, but never steal a lock held by a live same-host PID on
      // age alone.
      let reclaimed = false;
      try {
        const st = lstatSync(lockPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`refusing non-regular cache lock file: ${lockPath}`);
        }
        const ageMs = Date.now() - st.mtimeMs;
        let holder = null;
        try {
          holder = JSON.parse(readFileSync(lockPath, 'utf8'));
        } catch {
          holder = null;
        }
        const hasValidPid =
          holder && Number.isInteger(holder.pid) && holder.pid > 0;
        const deadHolder = hasValidPid && !isPidAlive(holder.pid);
        const corruptOld = !holder && ageMs > 5_000;
        const expiredWithoutPid = !hasValidPid && ageMs > staleMs;
        if (deadHolder || corruptOld || expiredWithoutPid) {
          // Atomically claim the stale lock via rename so two concurrent
          // waiters can never unlink a fresh lock created by the winning racer.
          const reclaimPath = `${lockPath}.reclaim-${process.pid}-${randomBytes(6).toString('hex')}`;
          try {
            renameSync(lockPath, reclaimPath);
            reclaimed = true;
            try {
              unlinkSync(reclaimPath);
            } catch {
              // Best-effort cleanup of claimed stale lock file.
            }
          } catch (renameErr) {
            if (renameErr.code === 'ENOENT') reclaimed = true;
          }
        }
      } catch (statErr) {
        if (statErr.code === 'ENOENT') {
          reclaimed = true;
        } else {
          throw statErr;
        }
      }

      if (reclaimed) continue;
      if (Date.now() >= deadline) {
        throw new Error(
          `timed out waiting for cache lock ${lockPath} after ${timeoutMs}ms`,
        );
      }
      sleep(pollMs);
    }
  }

  const touchLock = () => {
    try {
      const st = lstatSync(lockPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const current = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (current?.token === token) {
          const now = new Date();
          utimesSync(lockPath, now, now);
        }
      }
    } catch {
      // Best-effort heartbeat.
    }
  };

  try {
    return fn(touchLock);
  } finally {
    try {
      const unlockStat = lstatSync(lockPath);
      if (!unlockStat.isSymbolicLink() && unlockStat.isFile()) {
        const current = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (current?.token === token) {
          unlinkSync(lockPath);
        }
      }
    } catch {
      // Best-effort unlock; never mask the primary result or error.
    }
  }
}

function extractStagingOwnerPid(entry, sortedPrefixes) {
  for (const prefix of sortedPrefixes) {
    if (!entry.startsWith(prefix)) continue;
    const match = /^([1-9]\d*)-/.exec(entry.slice(prefix.length));
    return match ? Number(match[1]) : null;
  }
  return null;
}

export function reapStaleStagingDirs(
  parentDir,
  prefixes,
  maxAgeMs = STALE_LOCK_AGE_MS,
  { isPidAlive = defaultIsPidAlive } = {},
) {
  let entries;
  try {
    entries = readdirSync(parentDir);
  } catch {
    return 0;
  }
  // Match longest prefix first so `.verify-pr-clone-old-<pid>-` is not shadowed
  // by `.verify-pr-clone-`.
  const sortedPrefixes = [...prefixes].sort((a, b) => b.length - a.length);
  const now = Date.now();
  let removed = 0;
  for (const entry of entries) {
    if (!sortedPrefixes.some((prefix) => entry.startsWith(prefix))) continue;
    const fullPath = join(parentDir, entry);
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (now - st.mtimeMs <= maxAgeMs) continue;
      const ownerPid = extractStagingOwnerPid(entry, sortedPrefixes);
      if (ownerPid !== null && isPidAlive(ownerPid)) continue;
      rmSync(fullPath, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Best-effort sweep; never fail the current clone.
    }
  }
  return removed;
}

function hasSymlinkUnder(dirPath) {
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    const st = lstatSync(current);
    if (st.isSymbolicLink()) return true;
    if (st.isDirectory()) {
      for (const entry of readdirSync(current)) {
        stack.push(join(current, entry));
      }
    }
  }
  return false;
}

const ALLOWED_CACHE_CONFIG_KEYS = new Set([
  'core.bare',
  'core.filemode',
  'core.hidedotfiles',
  'core.ignorecase',
  'core.logallrefupdates',
  'core.precomposeunicode',
  'core.repositoryformatversion',
  'core.symlinks',
  'remote.origin.fetch',
  'remote.origin.url',
]);

export function assertCleanBareCache(cacheDir, run = defaultRun) {
  if (lstatSync(cacheDir).isSymbolicLink()) {
    throw new Error(`refusing symlink cache directory: ${cacheDir}`);
  }
  for (const redirectFile of ['commondir', 'gitdir']) {
    const redirectPath = join(cacheDir, redirectFile);
    try {
      lstatSync(redirectPath);
      throw new Error(
        `cache repository must not contain ${redirectFile} redirection: ${redirectPath}`,
      );
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  for (const topEntry of [
    'config',
    'HEAD',
    'refs',
    'info',
    'packed-refs',
    'logs',
    CACHE_DEPTH_META_NAME,
  ]) {
    const entryPath = join(cacheDir, topEntry);
    try {
      const st = lstatSync(entryPath);
      if (st.isSymbolicLink()) {
        throw new Error(`refusing symlink in cache repository: ${entryPath}`);
      }
      if (st.isDirectory() && hasSymlinkUnder(entryPath)) {
        throw new Error(
          `cache directory contains symlinks under ${topEntry}: ${entryPath}`,
        );
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const bare = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    cacheDir,
    'rev-parse',
    '--is-bare-repository',
  ]);
  if (bare.status !== 0 || bare.stdout.trim() !== 'true') {
    throw new Error(
      `cache directory is not a clean bare git repository: ${cacheDir}`,
    );
  }
  const commonDirRes = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    cacheDir,
    'rev-parse',
    '--git-common-dir',
  ]);
  if (commonDirRes.status !== 0) {
    throw new Error(`could not resolve cache git-common-dir: ${cacheDir}`);
  }
  const resolvedCommon = canonicalizePath(
    resolve(cacheDir, commonDirRes.stdout.trim()),
  );
  if (resolvedCommon !== canonicalizePath(cacheDir)) {
    throw new Error(
      `cache repository git-common-dir (${resolvedCommon}) does not match cache root (${cacheDir})`,
    );
  }
  const alternates = join(cacheDir, 'objects', 'info', 'alternates');
  const httpAlternates = join(cacheDir, 'objects', 'info', 'http-alternates');
  if (existsSync(alternates) || existsSync(httpAlternates)) {
    throw new Error(
      `cache repository must not use alternates: ${cacheDir} — remove it and retry`,
    );
  }
  const packDir = join(cacheDir, 'objects', 'pack');
  if (existsSync(packDir)) {
    const promisor = readdirSync(packDir).find((entry) =>
      entry.endsWith('.promisor'),
    );
    if (promisor) {
      throw new Error(
        `cache repository contains promisor pack (${promisor}): ${cacheDir} — remove it and retry`,
      );
    }
  }
  const cfg = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    cacheDir,
    'config',
    '--includes',
    '--local',
    '--null',
    '--list',
  ]);
  if (cfg.status !== 0 && cfg.status !== 1) {
    throw new Error(`could not inspect cache git config: ${cacheDir}`);
  }
  const configKeys = [];
  for (const entry of (cfg.stdout || '').split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const key = (nl === -1 ? entry : entry.slice(0, nl)).toLowerCase();
    configKeys.push(key);
    if (
      key === 'extensions.partialclone' ||
      (key.startsWith('remote.') &&
        (key.endsWith('.promisor') || key.endsWith('.partialclonefilter')))
    ) {
      throw new Error(
        `cache repository is configured as a partial/promisor clone (${key}): ${cacheDir} — remove it and retry`,
      );
    }
  }
  for (const key of configKeys) {
    if (!ALLOWED_CACHE_CONFIG_KEYS.has(key)) {
      throw new Error(
        `cache repository contains disallowed git config (${key}): ${cacheDir} — remove it and retry`,
      );
    }
  }
  const objectsDir = join(cacheDir, 'objects');
  if (!existsSync(objectsDir) || hasSymlinkUnder(objectsDir)) {
    throw new Error(
      `cache objects directory is missing or contains symlinks: ${objectsDir}`,
    );
  }
  const cacheShallow = join(cacheDir, 'shallow');
  try {
    const shallowStat = lstatSync(cacheShallow);
    if (shallowStat.isSymbolicLink() || !shallowStat.isFile()) {
      throw new Error(
        `refusing non-regular shallow file in cache: ${cacheShallow}`,
      );
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function readRecordedCacheDepth(cacheDir) {
  const metaPath = join(cacheDir, CACHE_DEPTH_META_NAME);
  try {
    const st = lstatSync(metaPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const text = readFileSync(metaPath, 'utf8').trim();
    if (!/^[1-9]\d*$/.test(text)) return null;
    return Number(text);
  } catch {
    return null;
  }
}

function writeRecordedCacheDepth(cacheDir, depth) {
  const metaPath = join(cacheDir, CACHE_DEPTH_META_NAME);
  if (!existsSync(join(cacheDir, 'shallow')) || depth <= 0) {
    rmSync(metaPath, { force: true });
    return;
  }
  const tmpMeta = join(
    cacheDir,
    `.${CACHE_DEPTH_META_NAME}-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  writeFreshFile(tmpMeta, `${depth}\n`);
  renameSync(tmpMeta, metaPath);
}

function hasCommit(repoDir, oid, run) {
  const res = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    repoDir,
    'cat-file',
    '-e',
    `${oid}^{commit}`,
  ]);
  throwIfSignaled(res);
  return res.status === 0;
}

function hasMergeBase(repoDir, base, head, run) {
  const res = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    repoDir,
    'merge-base',
    base,
    head,
  ]);
  throwIfSignaled(res);
  return res.status === 0;
}

function isRepoShallow(repoDir) {
  return (
    existsSync(join(repoDir, 'shallow')) ||
    existsSync(join(repoDir, '.git', 'shallow'))
  );
}

function isEmptyRepo(repoDir, run) {
  const res = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    repoDir,
    'rev-list',
    '-n1',
    '--all',
  ]);
  throwIfSignaled(res);
  return res.status === 0 && (res.stdout || '').trim() === '';
}

function ensureOriginUrl(repoDir, remoteUrl, run) {
  const existing = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    repoDir,
    'remote',
    'get-url',
    'origin',
  ]);
  throwIfSignaled(existing);
  if (existing.status !== 0) {
    const added = run('git', [
      ...GIT_LOCAL_HARDENING,
      '-C',
      repoDir,
      'remote',
      'add',
      'origin',
      remoteUrl,
    ]);
    throwIfSignaled(added);
    if (added.status !== 0) {
      throw new Error(`git remote add failed: ${summarizeError(added)}`);
    }
    return;
  }
  if (existing.stdout.trim() !== remoteUrl) {
    const updated = run('git', [
      ...GIT_LOCAL_HARDENING,
      '-C',
      repoDir,
      'remote',
      'set-url',
      'origin',
      remoteUrl,
    ]);
    throwIfSignaled(updated);
    if (updated.status !== 0) {
      throw new Error(`git remote set-url failed: ${summarizeError(updated)}`);
    }
  }
}

function runSingleFetch(repoDir, depthArgs, specs, run) {
  const res = run(
    'git',
    [
      ...GIT_FETCH_HARDENING,
      '-C',
      repoDir,
      'fetch',
      '-q',
      '--no-tags',
      ...depthArgs,
      'origin',
      ...specs,
    ],
    { gitScope: 'fetch' },
  );
  throwIfSignaled(res);
  return res;
}

export function fetchPrCommits(
  repoDir,
  { remoteUrl, head, base, pr, baseRefName, depth, ensureMergeBase = false },
  run = defaultRun,
) {
  ensureOriginUrl(repoDir, remoteUrl, run);
  const isShallow = isRepoShallow(repoDir);
  const isEmpty = isEmptyRepo(repoDir, run);
  // Never pass --depth to an already-complete non-empty cache; git fetch
  // --depth would silently truncate the persistent cache back into shallow.
  const depthArgs = isShallow
    ? depth > 0
      ? [`--depth=${depth}`]
      : ['--unshallow']
    : isEmpty && depth > 0
      ? [`--depth=${depth}`]
      : [];

  const exactSpecs = [`+${head}:refs/verify/head`];
  if (base !== head) {
    exactSpecs.push(`+${base}:refs/verify/base`);
  }
  const namedSpecs = [`+refs/pull/${pr}/head:refs/verify/head`];
  if (baseRefName && isSafeRefName(baseRefName)) {
    namedSpecs.push(`+refs/heads/${baseRefName}:refs/verify/base`);
  }

  const clearStaleBaseRef = () => {
    if (base === head) {
      run('git', [
        ...GIT_LOCAL_HARDENING,
        '-C',
        repoDir,
        'update-ref',
        '-d',
        'refs/verify/base',
      ]);
    }
  };

  let activeSpecs = null;
  const exactFetch = runSingleFetch(repoDir, depthArgs, exactSpecs, run);
  if (
    exactFetch.status === 0 &&
    hasCommit(repoDir, head, run) &&
    hasCommit(repoDir, base, run)
  ) {
    activeSpecs = exactSpecs;
  } else {
    // Fallback for remotes that reject fetching by raw commit OID: fetch named
    // refs in a single transfer, then strictly verify both expected OIDs landed.
    const namedFetch = runSingleFetch(repoDir, depthArgs, namedSpecs, run);
    if (
      namedFetch.status === 0 &&
      hasCommit(repoDir, head, run) &&
      hasCommit(repoDir, base, run)
    ) {
      activeSpecs = namedSpecs;
    } else {
      const missing = [];
      if (!hasCommit(repoDir, head, run)) missing.push(`head ${head}`);
      if (!hasCommit(repoDir, base, run)) missing.push(`base ${base}`);
      const fetchErr =
        exactFetch.status !== 0
          ? summarizeError(exactFetch)
          : namedFetch.status !== 0
            ? summarizeError(namedFetch)
            : null;
      const parts = [];
      if (missing.length > 0) parts.push(`missing ${missing.join(' and ')}`);
      if (fetchErr) parts.push(fetchErr);
      throw new Error(
        `failed to fetch PR #${pr} commits (${head.slice(0, 10)}, ${base.slice(0, 10)}) from ${remoteUrl}: ${parts.join(' — ') || 'unknown fetch failure'}`,
      );
    }
  }

  clearStaleBaseRef();

  // For default shallow fetches on stale PRs (> DEFAULT_DEPTH commits from
  // base), deepen automatically so downstream merge-base / trial-merge steps
  // never fail with "refusing to merge unrelated histories".
  let deepenedBy = 0;
  if (
    ensureMergeBase &&
    head !== base &&
    isRepoShallow(repoDir) &&
    !hasMergeBase(repoDir, base, head, run)
  ) {
    const deepenRes = runSingleFetch(
      repoDir,
      [`--deepen=${MERGE_BASE_DEEPEN_STEP}`],
      activeSpecs,
      run,
    );
    if (deepenRes.status === 0) {
      deepenedBy += MERGE_BASE_DEEPEN_STEP;
    }
    let unshallowRes = null;
    if (isRepoShallow(repoDir) && !hasMergeBase(repoDir, base, head, run)) {
      unshallowRes = runSingleFetch(repoDir, ['--unshallow'], activeSpecs, run);
    }
    clearStaleBaseRef();
    if (
      !hasMergeBase(repoDir, base, head, run) &&
      (isRepoShallow(repoDir) ||
        (unshallowRes !== null && unshallowRes.status !== 0))
    ) {
      const detail =
        unshallowRes && unshallowRes.status !== 0
          ? summarizeError(unshallowRes)
          : deepenRes.status !== 0
            ? summarizeError(deepenRes)
            : 'merge-base remains unreachable in shallow history';
      throw new Error(
        `failed to deepen PR #${pr} history for merge-base (${base.slice(0, 10)}..${head.slice(0, 10)}): ${detail}`,
      );
    }
  }

  return { deepenedBy };
}

export function maybeCompactCache(cacheDir, run = defaultRun) {
  const packDir = join(cacheDir, 'objects', 'pack');
  if (!existsSync(packDir)) return false;
  let packCount = 0;
  try {
    packCount = readdirSync(packDir).filter((entry) =>
      entry.endsWith('.pack'),
    ).length;
  } catch {
    return false;
  }
  if (packCount <= REPACK_PACK_THRESHOLD) return false;
  const res = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    cacheDir,
    'gc',
    '--auto',
    '--quiet',
  ]);
  throwIfSignaled(res);
  if (res.status !== 0) {
    process.stderr.write(
      `verify-pr clone: cache gc warning (${cacheDir}): ${summarizeError(res)}\n`,
    );
    return false;
  }
  return true;
}

function initFreshStandaloneDir(dir, remoteUrl, run) {
  const inited = run('git', [...GIT_LOCAL_HARDENING, 'init', '-q', dir]);
  throwIfSignaled(inited);
  if (inited.status !== 0) {
    throw new Error(`git init failed: ${summarizeError(inited)}`);
  }
  ensureOriginUrl(dir, remoteUrl, run);
}

function writeFreshFile(filePath, content, mode = 0o644) {
  const fd = openSync(filePath, 'wx', mode);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

function readAndValidateCacheShallow(cacheDir) {
  // Inspect and parse cacheDir/shallow BEFORE invoking git so a symlinked
  // shallow file can never be read or leaked into git stderr.
  const cacheShallow = join(cacheDir, 'shallow');
  const uniqueShallow = [];
  let shallowStat = null;
  try {
    shallowStat = lstatSync(cacheShallow);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (shallowStat) {
    if (shallowStat.isSymbolicLink() || !shallowStat.isFile()) {
      throw new Error(
        `refusing non-regular shallow file in cache: ${cacheShallow}`,
      );
    }
    const rawLines = readFileSync(cacheShallow, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const seen = new Set();
    for (const line of rawLines) {
      if (!OID.test(line)) {
        throw new Error(
          `cache shallow file contains invalid OID (${line}): ${cacheShallow}`,
        );
      }
      if (!seen.has(line)) {
        seen.add(line);
        uniqueShallow.push(line);
      }
    }
  }
  return uniqueShallow;
}

function streamPackFromCache(cacheDir, tmpDest, { head, base }, run) {
  const uniqueShallow = readAndValidateCacheShallow(cacheDir);
  const destPackDir = join(tmpDest, '.git', 'objects', 'pack');
  mkdirSync(destPackDir, { recursive: true });

  const revs = base === head ? `${head}\n` : `${head}\n${base}\n`;
  const tmpPackPath = join(
    destPackDir,
    `.incoming-${process.pid}-${randomBytes(6).toString('hex')}.pack`,
  );

  // Stream only the commits/trees/blobs reachable from head and base straight
  // into a fresh file on the destination filesystem. This is structurally
  // hardlink-free on every OS, avoids cross-device EXDEV renames when cache
  // and dest sit on different filesystems, avoids buffering large packs in
  // Node memory, and excludes unrelated PR objects stored in the shared cache.
  const outFd = openSync(tmpPackPath, 'wx', 0o644);
  let packed;
  try {
    packed = run(
      'git',
      [
        ...GIT_LOCAL_HARDENING,
        '-C',
        cacheDir,
        'pack-objects',
        '--revs',
        '--quiet',
        '--stdout',
      ],
      { input: revs, stdio: ['pipe', outFd, 'pipe'] },
    );
  } finally {
    closeSync(outFd);
  }
  throwIfSignaled(packed);
  if (packed.status !== 0) {
    rmSync(tmpPackPath, { force: true });
    throw new Error(
      `git pack-objects failed while materializing clone: ${summarizeError(packed)}`,
    );
  }

  return { tmpPackPath, uniqueShallow };
}

function finalizeStreamedPack(tmpDest, { tmpPackPath, uniqueShallow }, run) {
  const destGit = join(tmpDest, '.git');
  const destPackDir = join(destGit, 'objects', 'pack');
  const tmpIdxPath = tmpPackPath.replace(/\.pack$/, '.idx');
  const indexed = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    tmpDest,
    'index-pack',
    tmpPackPath,
  ]);
  try {
    throwIfSignaled(indexed);
    const packHash = (indexed.stdout || '').trim().replace(/^pack\t/, '');
    if (indexed.status !== 0 || !OID.test(packHash)) {
      throw new Error(
        `git index-pack failed while materializing clone: ${summarizeError(indexed)}`,
      );
    }
    renameSync(tmpPackPath, join(destPackDir, `pack-${packHash}.pack`));
    renameSync(tmpIdxPath, join(destPackDir, `pack-${packHash}.idx`));
  } catch (error) {
    rmSync(tmpPackPath, { force: true });
    rmSync(tmpIdxPath, { force: true });
    throw error;
  }

  if (uniqueShallow.length > 0) {
    const checked = run(
      'git',
      [
        ...GIT_LOCAL_HARDENING,
        '-C',
        tmpDest,
        'cat-file',
        '--batch-check=%(objecttype)',
      ],
      { input: `${uniqueShallow.join('\n')}\n` },
    );
    throwIfSignaled(checked);
    if (checked.status !== 0) {
      throw new Error(
        `could not filter shallow boundaries for clone: ${summarizeError(checked)}`,
      );
    }
    const types = (checked.stdout || '').split(/\r?\n/);
    const relevantShallow = uniqueShallow.filter(
      (_oid, idx) => types[idx]?.trim() === 'commit',
    );
    if (relevantShallow.length > 0) {
      writeFreshFile(
        join(destGit, 'shallow'),
        `${relevantShallow.join('\n')}\n`,
      );
    }
  }
}

export function materializeObjectsFromCache(
  cacheDir,
  tmpDest,
  { head, base },
  run = defaultRun,
) {
  const streamed = streamPackFromCache(cacheDir, tmpDest, { head, base }, run);
  finalizeStreamedPack(tmpDest, streamed, run);
}

function checkoutAndVerify(dir, head, base, run) {
  const checkedOut = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    dir,
    'checkout',
    '-q',
    '--detach',
    head,
  ]);
  throwIfSignaled(checkedOut);
  if (checkedOut.status !== 0) {
    throw new Error(`git checkout failed: ${summarizeError(checkedOut)}`);
  }
  const actualHead = run('git', [
    ...GIT_LOCAL_HARDENING,
    '-C',
    dir,
    'rev-parse',
    'HEAD',
  ]);
  throwIfSignaled(actualHead);
  if (actualHead.status !== 0 || actualHead.stdout.trim() !== head) {
    throw new Error(
      `post-checkout HEAD mismatch: expected ${head}, got ${actualHead.stdout.trim() || 'unreadable'}`,
    );
  }
  if (!hasCommit(dir, base, run)) {
    throw new Error(`base commit ${base} is missing from materialized clone`);
  }
}

export function swapIntoDestination(
  tmpDest,
  dest,
  force,
  { rename = renameSync } = {},
) {
  const parent = dirname(dest);
  let backup = null;
  let existingStat = null;
  try {
    existingStat = lstatSync(dest);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new Error(`refusing symlink --dest: ${dest}`);
    }
    if (!existingStat.isDirectory()) {
      throw new Error(`refusing to replace non-directory --dest: ${dest}`);
    }
    const entries = readdirSync(dest);
    if (entries.length > 0) {
      if (!force) {
        throw new Error(`--dest already exists (${dest}) — pass --force`);
      }
      if (!hasOwnershipMarker(dest)) {
        throw new Error(
          `refusing --force on non-empty --dest without verify-pr-clone ownership marker (.git/${OWNERSHIP_MARKER_NAME}): ${dest}`,
        );
      }
    }
    backup = join(
      parent,
      `.verify-pr-clone-old-${process.pid}-${randomBytes(6).toString('hex')}`,
    );
    rename(dest, backup);
    try {
      const now = new Date();
      utimesSync(backup, now, now);
    } catch {
      // Best-effort mtime refresh so backup does not inherit a stale mtime.
    }
  }
  try {
    rename(tmpDest, dest);
  } catch (error) {
    if (backup && existsSync(backup) && !existsSync(dest)) {
      try {
        rename(backup, dest);
      } catch {
        // Preserve original rename error.
      }
    }
    throw error;
  }
  if (backup) {
    try {
      rmSync(backup, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of replaced tree.
    }
  }
}

export function clonePr(options, deps = {}) {
  const run = deps.run ?? defaultRun;
  const startedAt = Date.now();
  const pathError = validateTargetPaths({
    dest: options.dest,
    cache: options.cache,
    force: options.force,
    cwd: deps.cwd,
    home: deps.home,
    tmp: deps.tmp,
  });
  if (pathError) {
    return { ok: false, code: 3, error: pathError };
  }

  let coords;
  try {
    coords = resolveCoordinates(options, run);
  } catch (error) {
    return {
      ok: false,
      code: error?.exitCode ?? 3,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (!coords.ok) {
    return { ok: false, code: 3, error: coords.error };
  }

  const destParent = dirname(options.dest);
  reapStaleStagingDirs(
    destParent,
    ['.verify-pr-clone-', '.verify-pr-clone-old-'],
    deps.staleStagingMs ?? STALE_LOCK_AGE_MS,
  );
  if (options.cache) {
    reapStaleStagingDirs(
      dirname(options.cache),
      ['.verify-pr-cache-init-'],
      deps.staleStagingMs ?? STALE_LOCK_AGE_MS,
    );
  }

  let tmpDest = null;
  let activeTmpCache = null;
  let source = 'direct-fetch';
  const ensureMergeBase = !options.explicitDepth && options.depth > 0;

  const cleanupStaging = () => {
    if (activeTmpCache) {
      try {
        rmSync(activeTmpCache, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
      activeTmpCache = null;
    }
    if (tmpDest) {
      try {
        rmSync(tmpDest, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
      tmpDest = null;
    }
  };

  const signalHandlers = [];
  const installSignalHandlers = () => {
    for (const sig of Object.keys(SIGNAL_EXIT_CODES)) {
      const handler = () => {
        cleanupStaging();
        process.exit(SIGNAL_EXIT_CODES[sig]);
      };
      signalHandlers.push([sig, handler]);
      process.once(sig, handler);
    }
  };
  const removeSignalHandlers = () => {
    while (signalHandlers.length > 0) {
      const [sig, handler] = signalHandlers.pop();
      process.off(sig, handler);
    }
  };

  installSignalHandlers();

  const touchDir = (dirPath) => {
    if (!dirPath) return;
    try {
      const now = new Date();
      utimesSync(dirPath, now, now);
    } catch {
      // Best-effort mtime heartbeat.
    }
  };

  try {
    mkdirSync(destParent, { recursive: true });
    tmpDest = mkdtempSync(join(destParent, `.verify-pr-clone-${process.pid}-`));
    initFreshStandaloneDir(tmpDest, options.remoteUrl, run);

    if (options.noCache) {
      fetchPrCommits(
        tmpDest,
        {
          remoteUrl: options.remoteUrl,
          head: coords.head,
          base: coords.base,
          pr: options.pr,
          baseRefName: coords.baseRefName,
          depth: options.depth,
          ensureMergeBase,
        },
        run,
      );
      touchDir(tmpDest);
      // Drop transient fetch refs so the materialized clone carries only HEAD.
      for (const ref of ['refs/verify/head', 'refs/verify/base']) {
        run('git', [
          ...GIT_LOCAL_HARDENING,
          '-C',
          tmpDest,
          'update-ref',
          '-d',
          ref,
        ]);
      }
      source = 'direct-fetch';
    } else {
      const cacheDir = options.cache;
      const lockPath = `${cacheDir}.lock`;
      let streamedPack = null;

      withCacheLock(
        lockPath,
        (touchLock) => {
          if (!existsSync(cacheDir)) {
            const cacheParent = dirname(cacheDir);
            mkdirSync(cacheParent, { recursive: true });
            const tmpCache = mkdtempSync(
              join(cacheParent, `.verify-pr-cache-init-${process.pid}-`),
            );
            activeTmpCache = tmpCache;
            try {
              const initBare = run('git', [
                ...GIT_LOCAL_HARDENING,
                'init',
                '-q',
                '--bare',
                tmpCache,
              ]);
              throwIfSignaled(initBare);
              if (initBare.status !== 0) {
                throw new Error(
                  `git init --bare failed: ${summarizeError(initBare)}`,
                );
              }
              ensureOriginUrl(tmpCache, options.remoteUrl, run);
              renameSync(tmpCache, cacheDir);
              activeTmpCache = null;
            } catch (error) {
              try {
                rmSync(tmpCache, { recursive: true, force: true });
              } catch {
                // Best-effort cleanup; never mask the primary init error.
              }
              activeTmpCache = null;
              throw error;
            }
            touchLock();
          }

          assertCleanBareCache(cacheDir, run);

          const headHit = hasCommit(cacheDir, coords.head, run);
          const baseHit = hasCommit(cacheDir, coords.base, run);
          const cacheShallow = existsSync(join(cacheDir, 'shallow'));
          const recordedDepth = readRecordedCacheDepth(cacheDir);
          const depthSatisfied =
            !cacheShallow ||
            (options.depth > 0 &&
              recordedDepth !== null &&
              recordedDepth >= options.depth);
          const mergeBaseSatisfied =
            !ensureMergeBase ||
            coords.head === coords.base ||
            !cacheShallow ||
            hasMergeBase(cacheDir, coords.base, coords.head, run);

          if (headHit && baseHit && depthSatisfied && mergeBaseSatisfied) {
            source = 'cache-hit';
          } else {
            const effectiveDepth =
              options.depth === 0
                ? 0
                : Math.max(options.depth, recordedDepth ?? 0);
            const fetchMeta = fetchPrCommits(
              cacheDir,
              {
                remoteUrl: options.remoteUrl,
                head: coords.head,
                base: coords.base,
                pr: options.pr,
                baseRefName: coords.baseRefName,
                depth: effectiveDepth,
                ensureMergeBase,
              },
              run,
            );
            const achievedDepth =
              effectiveDepth === 0
                ? 0
                : effectiveDepth + (fetchMeta?.deepenedBy ?? 0);
            writeRecordedCacheDepth(cacheDir, achievedDepth);
            touchLock();
            touchDir(tmpDest);
            maybeCompactCache(cacheDir, run);
            touchLock();
            source = 'cache-fetch';
          }

          // Re-verify before packing and stream only this PR's reachable
          // closure onto the destination filesystem inside the lock so
          // concurrent gc/fetch never races the read.
          assertCleanBareCache(cacheDir, run);
          streamedPack = streamPackFromCache(
            cacheDir,
            tmpDest,
            { head: coords.head, base: coords.base },
            run,
          );
          touchLock();
          touchDir(tmpDest);
        },
        deps.lockOptions,
      );

      // Finalize indexing and shallow filtering outside the cache lock so
      // concurrent rounds do not wait on CPU-bound index-pack / checkout.
      finalizeStreamedPack(tmpDest, streamedPack, run);
      touchDir(tmpDest);
    }

    checkoutAndVerify(tmpDest, coords.head, coords.base, run);

    // Ensure the materialized pack directory has independent regular files
    // (no symlinks, no promisor markers, no alternates).
    const destPackDir = join(tmpDest, '.git', 'objects', 'pack');
    if (existsSync(destPackDir)) {
      for (const entry of readdirSync(destPackDir)) {
        if (entry.endsWith('.promisor')) {
          throw new Error(
            `materialized clone unexpectedly contains promisor marker: ${entry}`,
          );
        }
        const entryPath = join(destPackDir, entry);
        const st = lstatSync(entryPath);
        if (st.isSymbolicLink()) {
          throw new Error(
            `materialized clone pack entry must not be a symlink: ${entry}`,
          );
        }
        if (st.nlink > 1) {
          throw new Error(
            `materialized clone pack file must not be hardlinked: ${entry}`,
          );
        }
      }
    }

    // Stamp ownership marker so subsequent --force runs can safely distinguish
    // helper-managed checkouts from arbitrary user directories.
    writeFreshFile(
      join(tmpDest, '.git', OWNERSHIP_MARKER_NAME),
      `${JSON.stringify({
        managedBy: 'verify-pr-clone',
        repo: options.slug,
        pr: options.pr,
      })}\n`,
    );

    swapIntoDestination(tmpDest, options.dest, options.force);
    tmpDest = null;
  } catch (error) {
    cleanupStaging();
    return {
      ok: false,
      code: error?.exitCode ?? 3,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    removeSignalHandlers();
  }

  return {
    ok: true,
    code: 0,
    repo: options.slug,
    pr: options.pr,
    head: coords.head,
    base: coords.base,
    dest: options.dest,
    cache: options.cache,
    source,
    elapsedMs: Date.now() - startedAt,
  };
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const parsed = parseArgs(argv, deps.env ?? process.env);
  if (parsed.error) {
    process.stderr.write(`verify-pr clone: ${parsed.error}\n\n${HELP}`);
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const result = clonePr(parsed, deps);
  if (!result.ok) {
    process.stderr.write(`verify-pr clone: ${result.error}\n`);
    return result.code;
  }
  const elapsed = `${(result.elapsedMs / 1000).toFixed(1)}s`;
  process.stdout.write(
    [
      'verify-pr clone',
      `  repo       ${result.repo}`,
      `  pr         #${result.pr}`,
      `  base       ${result.base}`,
      `  head       ${result.head}`,
      `  dest       ${result.dest}`,
      `  source     ${result.source}`,
      `  cache      ${result.cache ?? 'disabled'}`,
      `  elapsed    ${elapsed}`,
      '',
    ].join('\n'),
  );
  return 0;
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  process.exitCode = main();
}
