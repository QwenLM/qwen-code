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
 * non-promisor shallow bare cache per repository, fetches both PR coordinates
 * in a single transfer, and materializes `<dest>` with independent inodes
 * (never hardlinks or alternates) so untrusted container code cannot corrupt
 * the host cache.
 *
 * Exit codes:
 *   0  standalone PR clone ready at `--dest`
 *   2  usage or argument error
 *   3  git, gh, lock, safety-check, or filesystem failure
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
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isEntryPoint } from './lib/entry-point.js';

export const OID = /^[0-9a-f]{40}$/;
export const REPO = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
export const DEFAULT_DEPTH = 50;
export const DEFAULT_LOCK_TIMEOUT_MS = 120_000;
export const DEFAULT_LOCK_POLL_MS = 150;
export const STALE_LOCK_AGE_MS = 15 * 60 * 1000;
export const REPACK_PACK_THRESHOLD = 16;

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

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
  'fetch.recurseSubmodules=false',
  '-c',
  'protocol.ext.allow=never',
]);

export const GIT_LOCAL_HARDENING = Object.freeze([
  ...GIT_FETCH_HARDENING,
  '-c',
  'credential.helper=',
]);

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
  --depth <n>            Shallow fetch depth (default: ${DEFAULT_DEPTH}; 0 disables --depth)
  --force                Atomically replace an existing non-empty --dest directory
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
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock') ||
    name.includes('.lock/')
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

function defaultRun(command, args, options = {}) {
  const { gitScope = 'local', ...spawnOptions } = options;
  const env =
    command === 'git'
      ? {
          ...(spawnOptions.env ?? process.env),
          ...(gitScope === 'fetch'
            ? GIT_SAFE_ENV_OVERRIDES
            : GIT_LOCAL_ENV_OVERRIDES),
        }
      : spawnOptions.env;
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...spawnOptions,
    ...(env ? { env } : {}),
  });
}

function summarizeError(result) {
  const text = `${result.stderr || ''}\n${result.stdout || ''}`.trim();
  if (text) {
    return text.split('\n').slice(0, 6).join(' | ');
  }
  if (result.error?.message) return result.error.message;
  return `exit ${result.status}`;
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
  if (canonDest === canonicalizePath(tmp)) {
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
    if (canonCache === canonicalizePath(tmp)) {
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
      if (!force) {
        return `--dest already exists and is not a directory (${absDest}) — pass --force to replace it`;
      }
    } else if (readdirSync(absDest).length > 0 && !force) {
      return `--dest already exists and is not empty (${absDest}) — pass --force to replace it`;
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

      // Reclaim lock files left behind by crashed processes.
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
        const deadHolder =
          holder && Number.isInteger(holder.pid) && !isPidAlive(holder.pid);
        const corruptOld = !holder && ageMs > 5_000;
        const expired = ageMs > staleMs;
        if (deadHolder || corruptOld || expired) {
          try {
            unlinkSync(lockPath);
            reclaimed = true;
          } catch (unlinkErr) {
            if (unlinkErr.code === 'ENOENT') reclaimed = true;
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

  try {
    return fn();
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
  for (const topEntry of ['config', 'HEAD', 'refs', 'info']) {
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

function hasCommit(repoDir, oid, run) {
  return (
    run('git', [
      ...GIT_LOCAL_HARDENING,
      '-C',
      repoDir,
      'cat-file',
      '-e',
      `${oid}^{commit}`,
    ]).status === 0
  );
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
    if (updated.status !== 0) {
      throw new Error(`git remote set-url failed: ${summarizeError(updated)}`);
    }
  }
}

export function fetchPrCommits(
  repoDir,
  { remoteUrl, head, base, pr, baseRefName, depth },
  run = defaultRun,
) {
  ensureOriginUrl(repoDir, remoteUrl, run);
  const isShallow =
    existsSync(join(repoDir, 'shallow')) ||
    existsSync(join(repoDir, '.git', 'shallow'));
  const depthArgs =
    depth > 0 ? [`--depth=${depth}`] : isShallow ? ['--unshallow'] : [];
  const exactSpecs = [`+${head}:refs/verify/head`];
  if (base !== head) {
    exactSpecs.push(`+${base}:refs/verify/base`);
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

  const exactFetch = run(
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
      ...exactSpecs,
    ],
    { gitScope: 'fetch' },
  );
  if (
    exactFetch.status === 0 &&
    hasCommit(repoDir, head, run) &&
    hasCommit(repoDir, base, run)
  ) {
    clearStaleBaseRef();
    return;
  }

  // Fallback for remotes that reject fetching by raw commit OID: fetch named
  // refs in a single transfer, then strictly verify both expected OIDs landed.
  const namedSpecs = [`+refs/pull/${pr}/head:refs/verify/head`];
  if (baseRefName && isSafeRefName(baseRefName)) {
    namedSpecs.push(`+refs/heads/${baseRefName}:refs/verify/base`);
  }
  const namedFetch = run(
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
      ...namedSpecs,
    ],
    { gitScope: 'fetch' },
  );
  if (
    namedFetch.status === 0 &&
    hasCommit(repoDir, head, run) &&
    hasCommit(repoDir, base, run)
  ) {
    clearStaleBaseRef();
    return;
  }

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

function maybeCompactCache(cacheDir, run) {
  const packDir = join(cacheDir, 'objects', 'pack');
  if (!existsSync(packDir)) return;
  let packCount = 0;
  try {
    packCount = readdirSync(packDir).filter((entry) =>
      entry.endsWith('.pack'),
    ).length;
  } catch {
    return;
  }
  if (packCount <= REPACK_PACK_THRESHOLD) return;
  run('git', [...GIT_LOCAL_HARDENING, '-C', cacheDir, 'gc', '--quiet']);
}

function initFreshStandaloneDir(dir, remoteUrl, run) {
  const inited = run('git', [...GIT_LOCAL_HARDENING, 'init', '-q', dir]);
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

export function materializeObjectsFromCache(
  cacheDir,
  tmpDest,
  { head, base },
  run = defaultRun,
) {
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

  const destGit = join(tmpDest, '.git');
  const destPackDir = join(destGit, 'objects', 'pack');
  mkdirSync(destPackDir, { recursive: true });

  const revs = base === head ? `${head}\n` : `${head}\n${base}\n`;
  const packPrefix = join(destPackDir, 'pack');
  // Stream only the commits/trees/blobs reachable from head and base into a
  // brand-new pack+idx inside tmpDest. This is structurally hardlink-free on
  // every OS (never copies or links cache files) and excludes unrelated PR
  // objects stored in the shared cache.
  const packed = run(
    'git',
    [
      ...GIT_LOCAL_HARDENING,
      '-C',
      cacheDir,
      'pack-objects',
      '--revs',
      '--quiet',
      packPrefix,
    ],
    { input: revs },
  );
  const packHash = (packed.stdout || '').trim();
  if (packed.status !== 0 || !OID.test(packHash)) {
    throw new Error(
      `git pack-objects failed while materializing clone: ${summarizeError(packed)}`,
    );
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
  if (actualHead.status !== 0 || actualHead.stdout.trim() !== head) {
    throw new Error(
      `post-checkout HEAD mismatch: expected ${head}, got ${actualHead.stdout.trim() || 'unreadable'}`,
    );
  }
  if (!hasCommit(dir, base, run)) {
    throw new Error(`base commit ${base} is missing from materialized clone`);
  }
}

function swapIntoDestination(tmpDest, dest, force) {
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
    if (!force) {
      if (!existingStat.isDirectory() || readdirSync(dest).length > 0) {
        throw new Error(`--dest already exists (${dest}) — pass --force`);
      }
    }
    backup = join(
      parent,
      `.verify-pr-clone-old-${process.pid}-${randomBytes(6).toString('hex')}`,
    );
    renameSync(dest, backup);
  }
  try {
    renameSync(tmpDest, dest);
  } catch (error) {
    if (backup && existsSync(backup) && !existsSync(dest)) {
      try {
        renameSync(backup, dest);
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

  const coords = resolveCoordinates(options, run);
  if (!coords.ok) {
    return { ok: false, code: 3, error: coords.error };
  }

  const destParent = dirname(options.dest);
  mkdirSync(destParent, { recursive: true });
  const tmpDest = mkdtempSync(join(destParent, '.verify-pr-clone-'));
  let source = 'direct-fetch';

  try {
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
        },
        run,
      );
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
      withCacheLock(
        lockPath,
        () => {
          if (!existsSync(cacheDir)) {
            const cacheParent = dirname(cacheDir);
            mkdirSync(cacheParent, { recursive: true });
            const tmpCache = mkdtempSync(
              join(cacheParent, '.verify-pr-cache-init-'),
            );
            try {
              const initBare = run('git', [
                ...GIT_LOCAL_HARDENING,
                'init',
                '-q',
                '--bare',
                tmpCache,
              ]);
              if (initBare.status !== 0) {
                throw new Error(
                  `git init --bare failed: ${summarizeError(initBare)}`,
                );
              }
              ensureOriginUrl(tmpCache, options.remoteUrl, run);
              renameSync(tmpCache, cacheDir);
            } catch (error) {
              rmSync(tmpCache, { recursive: true, force: true });
              throw error;
            }
          }

          assertCleanBareCache(cacheDir, run);

          const headHit = hasCommit(cacheDir, coords.head, run);
          const baseHit = hasCommit(cacheDir, coords.base, run);
          const needsUnshallow =
            options.depth === 0 && existsSync(join(cacheDir, 'shallow'));
          if (headHit && baseHit && !needsUnshallow) {
            source = 'cache-hit';
          } else {
            fetchPrCommits(
              cacheDir,
              {
                remoteUrl: options.remoteUrl,
                head: coords.head,
                base: coords.base,
                pr: options.pr,
                baseRefName: coords.baseRefName,
                depth: options.depth,
              },
              run,
            );
            maybeCompactCache(cacheDir, run);
            source = 'cache-fetch';
          }

          // Re-verify before packing and stream only this PR's reachable
          // closure into fresh pack files inside the lock so concurrent
          // gc/fetch never races the read.
          assertCleanBareCache(cacheDir, run);
          materializeObjectsFromCache(
            cacheDir,
            tmpDest,
            { head: coords.head, base: coords.base },
            run,
          );
        },
        deps.lockOptions,
      );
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

    swapIntoDestination(tmpDest, options.dest, options.force);
  } catch (error) {
    rmSync(tmpDest, { recursive: true, force: true });
    return {
      ok: false,
      code: 3,
      error: error instanceof Error ? error.message : String(error),
    };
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
