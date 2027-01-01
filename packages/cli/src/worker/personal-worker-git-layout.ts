/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BigIntStats } from 'node:fs';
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
const MAX_CONFIG_SCAN_BYTES = 256 * 1024;
const MAX_WORKTREE_GITDIR_ENTRIES = 2_000;
const MAX_WORKTREE_GITDIR_DEPTH = 16;
const MAX_METADATA_ENTRIES = 20_000;
const MAX_REF_METADATA_DIRS = 100_000;
const MAX_METADATA_DEPTH = 32;
const MAX_OBJECTS_DIRECT_ENTRIES = 512;
const ALTERNATES = ['objects/info/alternates', 'objects/info/http-alternates'];

export interface PersonalWorkerGitLayout {
  readonly kind: 'main-repo' | 'linked-worktree';
  readonly repoRoot: string;
  readonly mainRepoRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly reftableDir?: string;
  readonly commonReftableDir?: string;
  readonly worktreeReftableDir?: string;
  readonly identity: string;
}

export class PersonalWorkerGitConfigError extends Error {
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
  const absolute = drive || rawTarget.startsWith('/');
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
  requireValid(real === path.resolve(baseDir, rawTarget));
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
  requireValid(Date.now() <= deadline);
  const rootInfo = await lstatOptional(rootDir);
  if (!rootInfo) return;
  await requireRealDir(rootDir, rootInfo);
  let seen = 0;
  const visit = async (dir: string, depth: number): Promise<void> => {
    requireValid(Date.now() <= deadline);
    for await (const entry of await fs.opendir(dir)) {
      if ((++seen & 0x3ff) === 0) requireValid(Date.now() <= deadline);
      requireValid(!entry.name.includes('\uFFFD'));
      if (entry.isFile()) {
        if (countRegularFiles) requireValid(--budget.remaining >= 0);
        continue;
      }
      const child = path.join(dir, entry.name);
      const info = await lstatOptional(child);
      if (!info) continue;
      if (info.isFile()) {
        if (countRegularFiles) requireValid(--budget.remaining >= 0);
        continue;
      }
      requireValid(
        --budget.remaining >= 0 &&
          info.isDirectory() &&
          depth + 1 <= maxDepth &&
          (await fs.realpath(child)) === child,
      );
      await visit(child, depth + 1);
    }
  };
  await visit(rootDir, 0);
}

async function verifyObjectsDirectChildren(
  objectsDir: string,
  deadline: number,
): Promise<void> {
  let count = 0;
  for await (const entry of await fs.opendir(objectsDir)) {
    requireValid(
      Date.now() <= deadline &&
        ++count <= MAX_OBJECTS_DIRECT_ENTRIES &&
        !entry.name.includes('\uFFFD'),
    );
    const child = path.join(objectsDir, entry.name);
    const info = await lstatOptional(child);
    if (!info) continue;
    const isLooseBucket = /^[0-9a-f]{2}$/.test(entry.name);
    if (
      entry.name === 'info' ||
      entry.name === 'pack' ||
      isLooseBucket ||
      info.isDirectory()
    ) {
      await requireRealDir(child, info);
      if (isLooseBucket) {
        let objSeen = 0;
        for await (const obj of await fs.opendir(child)) {
          if ((++objSeen & 0x3ff) === 0) requireValid(Date.now() <= deadline);
          requireValid(!obj.name.includes('\uFFFD'));
          if (obj.isFile()) continue;
          const objInfo = await lstatOptional(path.join(child, obj.name));
          requireValid(!objInfo || objInfo.isFile());
        }
      }
    } else {
      requireValid(info.isFile());
    }
  }
}

export function isUnsafePersonalGitConfigKey(
  key: string,
  allowOverriddenHooksPath = false,
): boolean {
  return (
    /^(filter|include|includeif)\./i.test(key) ||
    /^core\.(worktree|attributesfile|excludesfile|fsmonitor|sshcommand|pager|askpass|gitproxy)$/i.test(
      key,
    ) ||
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
      '--name-only',
      '--list',
      '-z',
    ];
    text = new TextDecoder('utf-8', { fatal: true }).decode(
      await execGit(args, {
        cwd,
        maxBytes: MAX_CONFIG_SCAN_BYTES,
        timeout: Math.max(0, deadline - Date.now()),
        signal,
        env: sanitizedGitEnv(),
      }),
    );
  } catch {
    throw new PersonalWorkerGitConfigError('Failed to scan Git config');
  }
  if (!text) return;
  if (!text.endsWith('\0'))
    throw new PersonalWorkerGitConfigError('Malformed Git config output');
  for (const key of text.slice(0, -1).split('\0')) {
    if (isUnsafePersonalGitConfigKey(key, allowOverriddenHooksPath))
      throw new PersonalWorkerGitConfigError(`Unsafe Git config key: ${key}`);
  }
}

export async function scanPersonalWorkerGitConfig(
  layout: PersonalWorkerGitLayout,
  deadline: number,
  signal?: AbortSignal,
  options?: { readonly worktreeFilesOnly?: boolean },
): Promise<void> {
  const { repoRoot, commonDir, gitDir } = layout;
  const files: Array<[string, boolean]> = [
    ...(options?.worktreeFilesOnly
      ? []
      : ([[path.join(commonDir, 'config'), true]] as Array<[string, boolean]>)),
    [path.join(gitDir, 'config.worktree'), false],
    ...(gitDir === commonDir
      ? []
      : ([
          [path.join(commonDir, 'config.worktree'), false],
          [path.join(gitDir, 'config'), false],
        ] as Array<[string, boolean]>)),
  ];
  for (const [f, allowHooks] of files)
    await scanGitConfigFile(f, repoRoot, deadline, allowHooks, signal);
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
  requireValid(Date.now() <= deadline);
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
  const reftableDir = worktreeReftableDir ?? commonReftableDir;

  for (const rel of ['refs/heads', 'refs/tags']) {
    const dir = path.join(commonDir, rel);
    const info = await lstatOptional(dir);
    if (info && !(reftableDir && info.isFile()))
      await requireRealDir(dir, info);
  }
  await pinnedOptionalFile(path.join(gitDir, 'index'));
  await pinnedOptionalFile(path.join(commonDir, 'packed-refs'));
  if (!isMain)
    await walkNoSymlinkTree(
      gitDir,
      MAX_WORKTREE_GITDIR_DEPTH,
      { remaining: MAX_WORKTREE_GITDIR_ENTRIES },
      deadline,
    );
  await verifyObjectsDirectChildren(objectsDir, deadline);

  const logsDir = path.join(commonDir, 'logs');
  const logsInfo = await lstatOptional(logsDir);
  if (logsInfo) {
    await requireRealDir(logsDir, logsInfo);
    await pinnedOptionalFile(path.join(logsDir, 'HEAD'));
  }
  const budget = { remaining: MAX_METADATA_ENTRIES };
  for (const sub of ['info', 'reftable', 'objects/info', 'objects/pack'])
    await walkNoSymlinkTree(
      path.join(commonDir, sub),
      MAX_METADATA_DEPTH,
      budget,
      deadline,
    );
  const refDirBudget = { remaining: MAX_REF_METADATA_DIRS };
  for (const sub of ['refs', 'logs/refs'])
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
  ] as const;
  const identity = JSON.stringify([
    kind,
    repoRoot,
    mainRepoRoot,
    gitDir,
    commonDir,
    `main:${dirId(mainRepoInfo)}`,
    `common:${dirId(commonDirInfo)}`,
    `objects:${dirId(objectsInfo)}`,
    `refs:${dirId(refsInfo)}`,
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
    reftableDir,
    commonReftableDir,
    worktreeReftableDir,
    identity,
  };
}
