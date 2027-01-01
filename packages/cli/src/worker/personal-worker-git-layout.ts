/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BigIntStats, Dirent } from 'node:fs';
import { promises as fs } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import {
  openNoFollow,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import { signature } from '@qwen-code/serve/managed-workspace-files.js';
import { execGit } from '@qwen-code/serve/workspace-git-read.js';
import {
  hasControlChars,
  isPathWithinRoots,
} from './personal-worker-policy.js';

const MAX_POINTER_BYTES = 8192;
const MAX_REFTABLE_LIST_BYTES = 1024 * 1024;
const MAX_CONFIG_FILE_BYTES = 4 * 1024 * 1024;
const MAX_CONFIG_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_WORKTREE_GITDIR_ENTRIES = 2_000;
const MAX_WORKTREE_GITDIR_DEPTH = 16;
const MAX_METADATA_ENTRIES = 20_000;
const MAX_REF_METADATA_DIRS = 100_000;
const MAX_METADATA_DEPTH = 32;
const MAX_OBJECTS_DIRECT_ENTRIES = 512;
const MAX_BUCKET_CONCURRENCY = 16;
const ALTERNATES = ['objects/info/alternates', 'objects/info/http-alternates'];

export interface PersonalWorkerGitLayout {
  readonly kind: 'main-repo' | 'linked-worktree';
  readonly repoRoot: string;
  readonly mainRepoRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly commonReftableDir?: string;
  readonly worktreeReftableDir?: string;
  readonly worktreeRefsDir?: string;
  readonly identity: string;
}

export class PersonalWorkerGitConfigError extends Error {
  readonly code = 'workspace_git_unavailable' as const;
}

export class PersonalWorkerGitBudgetError extends Error {
  readonly code = 'workspace_git_unavailable' as const;
}

export function sanitizedGitEnv(
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'],
    ...(process.env['SYSTEMROOT'] && { SYSTEMROOT: process.env['SYSTEMROOT'] }),
    LC_ALL: 'C',
    HOME: devNull,
    XDG_CONFIG_HOME: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    ...extra,
  };
}

export async function lstatOptional(
  target: string,
): Promise<BigIntStats | undefined> {
  try {
    return await fs.lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid checkout');
}

function requireBudget(condition: unknown): asserts condition {
  if (!condition)
    throw new PersonalWorkerGitBudgetError('Git metadata check limit exceeded');
}

async function readdirOptional(dir: string): Promise<Dirent[] | undefined> {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function realpathOptional(target: string): Promise<string | undefined> {
  try {
    return await fs.realpath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

const dirId = (i: BigIntStats) => `${i.dev}:${i.ino}:${i.birthtimeNs}`;

async function requireRealDir(
  target: string,
  existing?: BigIntStats,
): Promise<BigIntStats> {
  const info = existing ?? (await lstatOptional(target));
  requireValid(info);
  requireValid(info.isDirectory() && (await fs.realpath(target)) === target);
  return info;
}

async function readBoundedFile(file: string, maxBytes: number) {
  const handle = await openNoFollow(file, { nonBlocking: true });
  try {
    const info = await handle.stat({ bigint: true });
    requireValid(info.isFile() && info.size <= BigInt(maxBytes));
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const total = await readRangeAsync(handle, buf, buf.length, 0);
    requireValid(total <= maxBytes);
    return { bytes: buf.subarray(0, total), info };
  } finally {
    await handle.close();
  }
}

export async function readGitPointerFile(file: string) {
  const { bytes, info } = await readBoundedFile(file, MAX_POINTER_BYTES);
  const text = new TextDecoder('utf-8', { fatal: true })
    .decode(bytes)
    .replace(/\r?\n$/, '');
  requireValid(
    bytes.length > 0 &&
      text.length > 0 &&
      !/[\r\n\0\\]/.test(text) &&
      !hasControlChars(text),
  );
  return { text, info };
}

export async function resolveContainedPointer(
  baseDir: string,
  rawTarget: string,
): Promise<string> {
  requireValid(
    rawTarget && !/[\\\0]/.test(rawTarget) && !hasControlChars(rawTarget),
  );
  const drive = process.platform === 'win32' && /^[A-Za-z]:\//.test(rawTarget);
  if (process.platform === 'win32' && rawTarget.startsWith('/'))
    requireValid(false);
  const absolute =
    process.platform === 'win32' ? drive : rawTarget.startsWith('/');
  const rest = drive
    ? rawTarget.slice(3)
    : absolute
      ? rawTarget.slice(1)
      : rawTarget;
  let seenNormal = false;
  for (const part of rest.split('/')) {
    requireValid(part && part !== '.');
    if (part === '..') requireValid(!absolute && !seenNormal);
    else seenNormal = true;
  }
  const real = await fs.realpath(
    absolute ? rawTarget : `${baseDir}/${rawTarget}`,
  );
  const expected = path.resolve(baseDir, rawTarget);
  requireValid(
    process.platform === 'win32'
      ? real.toLowerCase() === expected.toLowerCase()
      : real === expected,
  );
  return real;
}

export async function verifyReftable(baseDir: string) {
  const reftableDir = path.join(baseDir, 'reftable');
  const dirInfo = await lstatOptional(reftableDir);
  if (!dirInfo) return undefined;
  await requireRealDir(reftableDir, dirInfo);
  const { bytes } = await readBoundedFile(
    path.join(reftableDir, 'tables.list'),
    MAX_REFTABLE_LIST_BYTES,
  );
  for (const raw of new TextDecoder('utf-8', { fatal: true })
    .decode(bytes)
    .split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line)
      requireValid(
        line.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*\.ref$/.test(line),
      );
  }
  return dirInfo;
}

async function walkNoSymlinkTree(
  rootDir: string,
  maxDepth: number,
  budget: { remaining: number },
  deadline: number,
  countRegularFiles = true,
): Promise<void> {
  requireBudget(Date.now() <= deadline);
  const rootInfo = await lstatOptional(rootDir);
  if (!rootInfo) return;
  requireValid(rootInfo.isDirectory());
  const rootReal = await realpathOptional(rootDir);
  if (!rootReal) return;
  requireValid(rootReal === rootDir);
  let seen = 0;
  const visit = async (dir: string, depth: number): Promise<void> => {
    requireBudget(Date.now() <= deadline);
    let entries: Dirent[] | undefined;
    try {
      entries = await readdirOptional(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') {
        const info = await lstatOptional(dir);
        requireValid(!info || info.isFile());
        return;
      }
      throw error;
    }
    if (!entries) return;
    for (const entry of entries) {
      if ((++seen & 0x3ff) === 0) requireBudget(Date.now() <= deadline);
      requireValid(!entry.name.includes('\uFFFD'));
      if (entry.isFile()) {
        if (countRegularFiles) requireBudget(--budget.remaining >= 0);
        continue;
      }
      const child = path.join(dir, entry.name);
      const info = await lstatOptional(child);
      if (!info) continue;
      if (info.isFile()) {
        if (countRegularFiles) requireBudget(--budget.remaining >= 0);
        continue;
      }
      requireValid(info.isDirectory());
      requireBudget(--budget.remaining >= 0 && depth + 1 <= maxDepth);
      const real = await realpathOptional(child);
      if (!real) continue;
      requireValid(real === child);
      await visit(child, depth + 1);
    }
  };
  await visit(rootDir, 0);
}

async function verifyWorktreeGitDir(
  gitDir: string,
  deadline: number,
): Promise<void> {
  requireBudget(Date.now() <= deadline);
  const entries = await fs.readdir(gitDir, { withFileTypes: true });
  const budget = { remaining: MAX_WORKTREE_GITDIR_ENTRIES };
  const refDirBudget = { remaining: MAX_REF_METADATA_DIRS };
  for (const entry of entries) {
    requireBudget(Date.now() <= deadline);
    requireValid(!entry.name.includes('\uFFFD'));
    if (entry.isFile()) {
      requireBudget(--budget.remaining >= 0);
      continue;
    }
    const child = path.join(gitDir, entry.name);
    const info = await lstatOptional(child);
    if (!info) continue;
    if (info.isFile()) {
      requireBudget(--budget.remaining >= 0);
      continue;
    }
    if (entry.name === 'fsmonitor--daemon.ipc' && info.isSocket()) continue;
    requireValid(info.isDirectory());
    requireBudget(--budget.remaining >= 0);
    const real = await realpathOptional(child);
    if (!real) continue;
    requireValid(real === child);
    if (entry.name === 'modules') continue;
    if (entry.name === 'refs' || entry.name === 'logs') {
      await walkNoSymlinkTree(
        child,
        MAX_WORKTREE_GITDIR_DEPTH - 1,
        refDirBudget,
        deadline,
        false,
      );
    } else {
      await walkNoSymlinkTree(
        child,
        MAX_WORKTREE_GITDIR_DEPTH - 1,
        budget,
        deadline,
      );
    }
  }
}

async function verifyObjectsDirectChildren(
  objectsDir: string,
  deadline: number,
): Promise<void> {
  requireBudget(Date.now() <= deadline);
  const entries = await fs.readdir(objectsDir, { withFileTypes: true });
  requireBudget(entries.length <= MAX_OBJECTS_DIRECT_ENTRIES);
  const buckets: string[] = [];
  for (const entry of entries) {
    requireBudget(Date.now() <= deadline);
    requireValid(!entry.name.includes('\uFFFD'));
    if (
      (/^[0-9a-f]{2}$/i.test(entry.name) ||
        /^(info|pack)$/i.test(entry.name)) &&
      entry.name !== entry.name.toLowerCase()
    )
      requireValid(false);
    const child = path.join(objectsDir, entry.name);
    const isLooseBucket = /^[0-9a-f]{2}$/.test(entry.name);
    if (isLooseBucket) {
      buckets.push(child);
      continue;
    }
    const info = await lstatOptional(child);
    if (!info) continue;
    if (entry.name === 'info' || entry.name === 'pack') {
      await requireRealDir(child, info);
    } else if (info.isDirectory()) {
      const real = await realpathOptional(child);
      if (real) requireValid(real === child);
    } else {
      requireValid(info.isFile());
    }
  }
  let cursor = 0;
  let failed = false;
  let firstError: unknown;
  const workerCount = Math.min(MAX_BUCKET_CONCURRENCY, buckets.length);
  await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      try {
        while (!failed && cursor < buckets.length) {
          const bucket = buckets[cursor++];
          requireBudget(Date.now() <= deadline);
          const info = await lstatOptional(bucket);
          if (!info) continue;
          requireValid(info.isDirectory());
          const real = await realpathOptional(bucket);
          if (!real) continue;
          requireValid(real === bucket);
          const objs = await readdirOptional(bucket);
          if (!objs) continue;
          let seen = 0;
          for (const obj of objs) {
            if (failed) return;
            if ((++seen & 0x3ff) === 0) requireBudget(Date.now() <= deadline);
            requireValid(!obj.name.includes('\uFFFD'));
            if (obj.isFile()) continue;
            const oi = await lstatOptional(path.join(bucket, obj.name));
            requireValid(!oi || oi.isFile());
          }
        }
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }),
  );
  if (failed) throw firstError;
}

export function isUnsafePersonalGitConfigKey(
  key: string,
  allowOverriddenHooksPath = false,
  allowNeutralizedKeys = false,
): boolean {
  return (
    /^(filter|include|includeif|mailmap|hook)\./i.test(key) ||
    /^core\.(worktree|attributesfile|excludesfile|fsmonitor)$/i.test(key) ||
    (!allowNeutralizedKeys &&
      /^core\.(sshcommand|pager|askpass|gitproxy)$/i.test(key)) ||
    (!allowOverriddenHooksPath && /^core\.hookspath$/i.test(key)) ||
    /^diff\.(external|orderfile|.*\.(command|textconv))$/is.test(key) ||
    /^merge\..*\.driver$/is.test(key)
  );
}

export async function scanGitConfigFile(
  configPath: string,
  cwd: string,
  deadline: number,
  allowOverriddenHooksPath: boolean,
  signal?: AbortSignal,
  allowNeutralizedKeys = false,
): Promise<void> {
  let handle: Awaited<ReturnType<typeof openNoFollow>>;
  try {
    handle = await openNoFollow(configPath, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new PersonalWorkerGitConfigError('Invalid Git config file');
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > BigInt(MAX_CONFIG_FILE_BYTES))
      throw new PersonalWorkerGitConfigError('Invalid Git config file');
  } finally {
    await handle.close();
  }

  let text: string;
  try {
    const args = [
      '--no-pager',
      'config',
      `--file=${configPath}`,
      '--no-includes',
      '--list',
      '-z',
    ];
    text = (
      await execGit(args, {
        cwd,
        maxBytes: MAX_CONFIG_SCAN_BYTES,
        timeout: Math.max(0, deadline - Date.now()),
        signal,
        env: sanitizedGitEnv(),
      })
    ).toString('latin1');
  } catch {
    throw new PersonalWorkerGitConfigError('Failed to scan Git config');
  }
  if (!text) return;
  if (!text.endsWith('\0'))
    throw new PersonalWorkerGitConfigError('Malformed Git config output');
  for (const entry of text.slice(0, -1).split('\0')) {
    const nl = entry.indexOf('\n');
    const key = nl >= 0 ? entry.slice(0, nl) : entry;
    const value = nl >= 0 ? entry.slice(nl + 1).toLowerCase() : '';
    if (
      isUnsafePersonalGitConfigKey(
        key,
        allowOverriddenHooksPath,
        allowNeutralizedKeys,
      )
    )
      throw new PersonalWorkerGitConfigError(`Unsafe Git config key: ${key}`);
    if (
      /^extensions\.refstorage$/i.test(key) &&
      value !== 'files' &&
      value !== 'reftable'
    )
      throw new PersonalWorkerGitConfigError(`Unsafe Git refStorage: ${value}`);
    if (
      /^extensions\.objectformat$/i.test(key) &&
      value !== 'sha1' &&
      value !== 'sha256'
    )
      throw new PersonalWorkerGitConfigError(
        `Unsafe Git objectFormat: ${value}`,
      );
  }
}

export async function scanPersonalWorkerGitConfig(
  layout: PersonalWorkerGitLayout,
  deadline: number,
  signal?: AbortSignal,
  options?: {
    readonly worktreeFilesOnly?: boolean;
    readonly allowNeutralizedCommonWorktreeKeys?: boolean;
  },
): Promise<void> {
  const { repoRoot, commonDir, gitDir } = layout;
  const allowCommonWorktreeNeutralized =
    options?.allowNeutralizedCommonWorktreeKeys === true;
  const files: Array<[string, boolean, boolean]> = [
    ...(options?.worktreeFilesOnly
      ? []
      : ([[path.join(commonDir, 'config'), true, false]] as Array<
          [string, boolean, boolean]
        >)),
    [path.join(gitDir, 'config.worktree'), false, false],
    ...(gitDir === commonDir
      ? []
      : ([
          [
            path.join(commonDir, 'config.worktree'),
            allowCommonWorktreeNeutralized,
            allowCommonWorktreeNeutralized,
          ],
          [path.join(gitDir, 'config'), false, false],
        ] as Array<[string, boolean, boolean]>)),
  ];
  for (const [f, allowHooks, allowNeutralized] of files)
    await scanGitConfigFile(
      f,
      repoRoot,
      deadline,
      allowHooks,
      signal,
      allowNeutralized,
    );
}

async function pinnedOptionalFile(file: string): Promise<string> {
  const info = await lstatOptional(file);
  if (info) requireValid(info.isFile());
  return info ? signature(info) : 'absent';
}

export async function resolvePersonalWorkerGitLayout(
  repoRoot: string,
  allowedRoots: readonly string[],
  deadline: number,
): Promise<PersonalWorkerGitLayout> {
  requireBudget(Date.now() <= deadline);
  const canonicalRoots = (
    await Promise.all(allowedRoots.map((r) => fs.realpath(r).catch(() => '')))
  ).filter(Boolean);
  requireValid(canonicalRoots.length > 0);
  const repoInfo = await requireRealDir(repoRoot);
  requireValid(isPathWithinRoots(repoRoot, canonicalRoots));

  const marker = path.join(repoRoot, '.git');
  const markerInfo = await lstatOptional(marker);
  requireValid(markerInfo && (markerInfo.isDirectory() || markerInfo.isFile()));
  const isMain = markerInfo.isDirectory();

  let mainRepoRoot = repoRoot;
  let mainRepoInfo = repoInfo;
  let gitDir = marker;
  let commonDir = marker;
  let commonDirInfo: BigIntStats;
  const extraIds: string[] = [];

  if (isMain) {
    commonDirInfo = await requireRealDir(marker, markerInfo);
  } else {
    const markerFile = await readGitPointerFile(marker);
    requireValid(
      markerFile.info.dev === markerInfo.dev &&
        markerFile.info.ino === markerInfo.ino &&
        markerFile.text.startsWith('gitdir: '),
    );
    gitDir = await resolveContainedPointer(repoRoot, markerFile.text.slice(8));
    const gitDirInfo = await requireRealDir(gitDir);
    const name = path.basename(gitDir);
    const worktreesDir = path.dirname(gitDir);
    requireValid(
      isPathWithinRoots(gitDir, canonicalRoots) &&
        Boolean(name) &&
        name !== '.' &&
        name !== '..' &&
        !hasControlChars(name) &&
        path.basename(worktreesDir) === 'worktrees',
    );
    const worktreesDirInfo = await requireRealDir(worktreesDir);
    const commondirFile = await readGitPointerFile(
      path.join(gitDir, 'commondir'),
    );
    commonDir = await resolveContainedPointer(gitDir, commondirFile.text);
    commonDirInfo = await requireRealDir(commonDir);
    mainRepoRoot = path.dirname(commonDir);
    requireValid(
      path.basename(commonDir) === '.git' &&
        worktreesDir === path.join(commonDir, 'worktrees') &&
        mainRepoRoot !== commonDir &&
        isPathWithinRoots(commonDir, canonicalRoots) &&
        isPathWithinRoots(mainRepoRoot, canonicalRoots),
    );
    mainRepoInfo = await requireRealDir(mainRepoRoot);
    const gitdirFile = await readGitPointerFile(path.join(gitDir, 'gitdir'));
    requireValid(
      (await resolveContainedPointer(gitDir, gitdirFile.text)) === marker,
    );
    extraIds.push(
      `worktrees:${dirId(worktreesDirInfo)}`,
      `git:${dirId(gitDirInfo)}`,
      `marker:${signature(markerFile.info)}`,
      `commondir:${signature(commondirFile.info)}`,
      `gitdir:${signature(gitdirFile.info)}`,
      `git-config:${await pinnedOptionalFile(path.join(gitDir, 'config'))}`,
      `common-config.worktree:${await pinnedOptionalFile(path.join(commonDir, 'config.worktree'))}`,
    );
  }

  requireValid(!(await lstatOptional(path.join(commonDir, 'commondir'))));
  for (const dir of isMain ? [commonDir] : [commonDir, gitDir])
    for (const rel of ALTERNATES)
      requireValid(!(await lstatOptional(path.join(dir, rel))));

  const objectsDir = path.join(commonDir, 'objects');
  const objectsInfo = await requireRealDir(objectsDir);
  const refsInfo = await requireRealDir(path.join(commonDir, 'refs'));
  requireValid((await lstatOptional(path.join(gitDir, 'HEAD')))?.isFile());

  const commonReftable = await verifyReftable(commonDir);
  const gitReftable = isMain ? undefined : await verifyReftable(gitDir);
  const commonReftableDir = commonReftable
    ? path.join(commonDir, 'reftable')
    : undefined;
  const worktreeReftableDir = gitReftable
    ? path.join(gitDir, 'reftable')
    : undefined;

  for (const rel of ['refs/heads', 'refs/tags']) {
    const dir = path.join(commonDir, rel);
    const info = await lstatOptional(dir);
    if (info && !(commonReftable && info.isFile()))
      await requireRealDir(dir, info);
  }
  await pinnedOptionalFile(path.join(gitDir, 'index'));
  await pinnedOptionalFile(path.join(commonDir, 'packed-refs'));
  if (!isMain) await verifyWorktreeGitDir(gitDir, deadline);
  await verifyObjectsDirectChildren(objectsDir, deadline);

  const logsDir = path.join(commonDir, 'logs');
  const logsInfo = await lstatOptional(logsDir);
  if (logsInfo) {
    await requireRealDir(logsDir, logsInfo);
    await pinnedOptionalFile(path.join(logsDir, 'HEAD'));
  }
  const budget = { remaining: MAX_METADATA_ENTRIES };
  for (const sub of ['info', 'reftable', 'objects/info'])
    await walkNoSymlinkTree(
      path.join(commonDir, sub),
      MAX_METADATA_DEPTH,
      budget,
      deadline,
    );
  const refDirBudget = { remaining: MAX_REF_METADATA_DIRS };
  for (const sub of ['refs', 'logs/refs', 'objects/pack'])
    await walkNoSymlinkTree(
      path.join(commonDir, sub),
      MAX_METADATA_DEPTH,
      refDirBudget,
      deadline,
      false,
    );

  const kind = isMain ? 'main-repo' : 'linked-worktree';
  const pinned = [
    ['config', path.join(commonDir, 'config')],
    ['config.worktree', path.join(gitDir, 'config.worktree')],
    ['info/exclude', path.join(commonDir, 'info', 'exclude')],
    ['info/attributes', path.join(commonDir, 'info', 'attributes')],
    ['shallow', path.join(commonDir, 'shallow')],
    ['packed-refs', path.join(commonDir, 'packed-refs')],
  ] as const;
  const objectsInfoDir = await lstatOptional(path.join(objectsDir, 'info'));
  if (objectsInfoDir) requireValid(objectsInfoDir.isDirectory());
  const gitRefsPath = path.join(gitDir, 'refs');
  const gitRefsInfo = isMain ? undefined : await lstatOptional(gitRefsPath);
  if (gitRefsInfo) await requireRealDir(gitRefsPath, gitRefsInfo);
  const worktreeRefsDir = gitRefsInfo ? gitRefsPath : undefined;
  const identity = JSON.stringify([
    kind,
    repoRoot,
    mainRepoRoot,
    gitDir,
    commonDir,
    `main:${dirId(mainRepoInfo)}`,
    `common:${dirId(commonDirInfo)}`,
    `objects:${dirId(objectsInfo)}`,
    ...(objectsInfoDir ? [`objects-info:${dirId(objectsInfoDir)}`] : []),
    `refs:${dirId(refsInfo)}`,
    ...(!isMain
      ? [gitRefsInfo ? `git-refs:${dirId(gitRefsInfo)}` : 'git-refs:absent']
      : []),
    ...(commonReftable ? [`common-reftable:${dirId(commonReftable)}`] : []),
    ...(gitReftable ? [`git-reftable:${dirId(gitReftable)}`] : []),
    ...extraIds,
    ...(await Promise.all(
      pinned.map(async ([k, f]) => `${k}:${await pinnedOptionalFile(f)}`),
    )),
  ]);

  return {
    kind,
    repoRoot,
    mainRepoRoot,
    gitDir,
    commonDir,
    commonReftableDir,
    worktreeReftableDir,
    worktreeRefsDir,
    identity,
  };
}
