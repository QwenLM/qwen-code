/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, open, rm, utimes } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  DEFAULT_LOG_LIMIT,
  MAX_DIFF_SIZE_BYTES,
  MAX_FILES,
  MAX_FILES_FOR_DETAILS,
  MAX_LINES_PER_FILE,
  MAX_LOG_LIMIT,
  parseDeletedFromNameStatus,
  parseGitDiff,
  parseGitNumstat,
  parseStatusBranchLine,
  parseStatusEntries,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import type {
  DaemonGitLog,
  DaemonWorkspaceGitDiff,
  DaemonWorkspaceGitDiffHunks,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';

const querySchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('status') }),
  z.strictObject({ operation: z.literal('diff') }),
  z.strictObject({ operation: z.literal('diffFile'), path: z.string().min(1) }),
  z.strictObject({
    operation: z.literal('log'),
    skip: z.int().min(0).max(10000).optional(),
    limit: z.int().min(1).max(MAX_LOG_LIMIT).optional(),
  }),
]);
export type Query = z.infer<typeof querySchema>;
type Public<T> = Omit<T, 'workspaceCwd' | 'worktreeSupported'>;
type Status = Pick<
  DaemonWorkspaceGitStatus,
  'hasUpstream' | 'ahead' | 'behind' | 'stashCount' | 'operation' | 'computedAt'
> & {
  v: 2;
  branch: string;
  detached: boolean;
  hasHead: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
};
export type Result =
  | { operation: 'status'; data: Status }
  | { operation: 'diff'; data: Public<DaemonWorkspaceGitDiff> }
  | { operation: 'diffFile'; data: Public<DaemonWorkspaceGitDiffHunks> }
  | { operation: 'log'; data: Public<DaemonGitLog> };
export type GitReader = (repoRoot: string, query: Query) => Promise<Result>;

class ReadError extends Error {
  constructor(
    readonly code:
      | 'invalid_request'
      | 'workspace_git_not_repository'
      | 'workspace_git_unavailable' = 'workspace_git_unavailable',
  ) {
    super(code);
  }
}

const run = promisify(execFile);
const reserved = '.qwen-managed-worktrees';
const scope = ['--', `:(top,exclude,icase)${reserved}`];
const diff = [
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  // Never descend into submodule gitdirs: git diff can run their fsmonitor hooks.
  '--ignore-submodules=all',
  '-M',
];
const others = ['ls-files', '-z', '--others', '--exclude-standard'];
type Git = (...args: string[]) => Promise<string>;

function reader(root: string, deadline: number, indexFile?: string): Git {
  return async (...args) => {
    const timeout = Math.min(5000, deadline - Date.now());
    if (timeout <= 0) throw new ReadError();
    const { stdout } = await run(
      'git',
      [
        '--git-dir=.git',
        '--work-tree=.',
        '--no-pager',
        '--no-optional-locks',
        ...(args[0] === 'config'
          ? // Injecting core.fsmonitor= here would trip our own config scan.
            []
          : [...NO_EXEC_CONFIG, '-c', `core.hooksPath=${devNull}`]),
        '-c',
        'core.quotePath=false',
        '-c',
        'core.untrackedCache=false',
        '-c',
        'color.ui=false',
        ...args,
      ],
      {
        cwd: root,
        timeout,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        env: {
          PATH: process.env['PATH'],
          ...(process.env['SYSTEMROOT']
            ? { SYSTEMROOT: process.env['SYSTEMROOT'] }
            : {}),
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
          ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
        },
      },
    );
    return stdout;
  };
}

async function stat(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return undefined;
  });
}

function scopeSegments(path: string): boolean {
  return (
    !path.startsWith('/') &&
    !path.includes('\0') &&
    path.split('/').every((s, i) => {
      const lower = s.toLowerCase();
      return (
        !!s &&
        s !== '.' &&
        s !== '..' &&
        lower !== '.git' &&
        (i !== 0 || lower !== reserved)
      );
    })
  );
}

function validQueryPath(path: string): boolean {
  if (/^[a-z]:|[\\\0]/i.test(path) || /\p{Cs}/u.test(path)) return false;
  return path
    .toLowerCase()
    .split('/')
    .every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        part !== '.git' &&
        part !== '.qwen-child-workspaces' &&
        !part.startsWith('.qwen-managed-'),
    );
}

async function checkFile(root: string, path: string) {
  if (!validQueryPath(path)) throw new ReadError('invalid_request');
  let current = root;
  for (const segment of path.split('/')) {
    current = join(current, segment);
    const info = await stat(current);
    if (!info) break;
    if (info.isSymbolicLink()) throw new ReadError('invalid_request');
  }
}

async function hasSplitIndex(indexPath: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(indexPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const buf = await handle.readFile();
    if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'DIRC')
      return false;
    const version = buf.readUInt32BE(4);
    if (version < 2 || version > 4) return true;
    const count = buf.readUInt32BE(8);
    let pos = 12;
    for (let i = 0; i < count; i++) {
      if (pos + 62 > buf.length) return true;
      const flags = buf.readUInt16BE(pos + 60);
      const fixed = flags & 0x4000 ? 64 : 62;
      let p = pos + fixed;
      if (version === 4) {
        while (p < buf.length && buf[p]! & 0x80) p++;
        p++;
      }
      const nul = p >= buf.length ? -1 : buf.indexOf(0, p);
      if (nul < 0) return true;
      pos = version === 4 ? nul + 1 : pos + Math.ceil((nul - pos + 1) / 8) * 8;
    }
    while (pos + 8 <= buf.length) {
      const size = buf.readUInt32BE(pos + 4);
      if (pos + 8 + size > buf.length) break;
      if (buf.toString('latin1', pos, pos + 4) === 'link') return true;
      pos += 8 + size;
    }
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  } finally {
    await handle?.close().catch(() => {});
  }
}
function records(output: string) {
  if (!output) return [];
  if (!output.endsWith('\0')) throw new ReadError();
  return output.slice(0, -1).split('\0');
}

async function untracked(root: string, path: string, keep = false) {
  const file = join(root, path);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (!(await stat(file))?.isFile()) return null;
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const cap = Math.min(info.size, MAX_DIFF_SIZE_BYTES);
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, cap));
    const kept = keep ? Buffer.allocUnsafe(cap) : undefined;
    let offset = 0;
    let added = 0;
    let lastByte = -1;
    while (offset < cap) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, cap - offset),
        offset,
      );
      if (!bytesRead) break;
      const sniffEnd = Math.min(bytesRead, 8192 - offset);
      for (let i = 0; i < sniffEnd; i++) if (chunk[i] === 0) return null;
      for (let i = 0; i < bytesRead; i++) if (chunk[i] === 10) added++;
      lastByte = chunk[bytesRead - 1] ?? -1;
      kept?.set(chunk.subarray(0, bytesRead), offset);
      offset += bytesRead;
    }
    const truncated = info.size > offset;
    if (!truncated && offset > 0 && lastByte !== 10) added++;
    return { bytes: kept?.subarray(0, offset), added, truncated };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function summary(
  root: string,
  git: Git,
  available: boolean,
  deadline: number,
): Promise<Public<DaemonWorkspaceGitDiff>> {
  const { stats, perFileStats } = parseGitNumstat(
    available ? await git(...diff, '--numstat', '-z', 'HEAD', ...scope) : '',
  );
  const paths = available ? records(await git(...others, ...scope)) : [];
  stats.filesCount += paths.length;
  if (stats.filesCount > MAX_FILES_FOR_DETAILS) perFileStats.clear();
  else if (available) {
    const deleted = parseDeletedFromNameStatus(
      await git(...diff, '--name-status', '-z', 'HEAD', ...scope),
    );
    for (const [path, row] of perFileStats)
      if (deleted.has(path)) row.isDeleted = true;
    for (const path of paths) {
      if (Date.now() > deadline) throw new ReadError();
      const file = await untracked(root, path);
      const added = file?.added ?? 0;
      stats.linesAdded += added;
      if (perFileStats.size < MAX_FILES && !perFileStats.has(path))
        perFileStats.set(path, {
          added,
          removed: 0,
          isBinary: !file,
          isUntracked: true,
          truncated: file?.truncated ?? false,
        });
    }
  }
  const files: Public<DaemonWorkspaceGitDiff>['files'] = [];
  for (const [path, row] of perFileStats) {
    // Keep files.length + hiddenCount == filesCount and emit only rows diffFile can serve.
    if (!validQueryPath(path)) continue;
    const { oldPath, ...rest } = row;
    files.push({
      path,
      ...(oldPath !== undefined && validQueryPath(oldPath) ? { oldPath } : {}),
      ...rest,
      isDeleted: row.isDeleted ?? false,
      isUntracked: row.isUntracked ?? false,
      truncated: row.truncated ?? false,
    });
  }
  return {
    v: 1,
    available,
    ...stats,
    files,
    hiddenCount: stats.filesCount - files.length,
  };
}

async function fileDiff(
  root: string,
  git: Git,
  path: string,
  available: boolean,
): Promise<Public<DaemonWorkspaceGitDiffHunks>> {
  const result: Public<DaemonWorkspaceGitDiffHunks> = {
    v: 1,
    path,
    available: false,
    hunks: [],
  };
  if (!available) return result;
  // A destination-only pathspec hides the delete side from Git's rename detection.
  const renames = records(
    await git(
      ...diff,
      '--diff-filter=R',
      '--name-status',
      '-z',
      'HEAD',
      ...scope,
    ),
  );
  const literal = `:(top,literal)${path}`;
  const paths = [literal];
  for (let i = 0; i < renames.length; i += 3) {
    if (renames[i + 2] !== path) continue;
    const oldPath = renames[i + 1];
    if (!scopeSegments(oldPath) || /^[a-z]:/i.test(oldPath))
      throw new ReadError();
    paths.unshift(`:(top,literal)${oldPath}`);
    break;
  }
  const patch = await git(
    ...diff,
    '--src-prefix=a/',
    '--dst-prefix=b/',
    'HEAD',
    '--',
    ...paths,
  );
  if (Buffer.byteLength(patch) > MAX_DIFF_SIZE_BYTES) throw new ReadError();
  const truncated = new Set<string>();
  const parsed = parseGitDiff(patch, truncated);
  const firstKey = parsed.keys().next().value;
  if (firstKey !== undefined) {
    result.hunks = parsed.get(firstKey) ?? [];
    if (truncated.has(firstKey)) result.truncated = true;
  }
  if (
    !result.hunks.length &&
    (await git(...others, '--', literal)) === `${path}\0`
  ) {
    const file = await untracked(root, path, true);
    if (file?.bytes?.length) {
      const lines = file.bytes.toString().split('\n', MAX_LINES_PER_FILE + 1);
      if (lines.at(-1) === '' && file.added <= MAX_LINES_PER_FILE) lines.pop();
      if (file.truncated || lines.length > MAX_LINES_PER_FILE)
        result.truncated = true;
      const shown = lines.slice(0, MAX_LINES_PER_FILE);
      result.hunks.push({
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: shown.length,
        lines: shown.map((line) => '+' + line),
      });
    }
  }
  result.available = result.hunks.length > 0;
  return result;
}

async function history(
  git: Git,
  available: boolean,
  skip = 0,
  limit = DEFAULT_LOG_LIMIT,
): Promise<Public<DaemonGitLog>> {
  if (!available) return { v: 1, available, entries: [], hasMore: false };
  const fields = records(
    await git(
      'log',
      '--no-show-signature',
      '--no-color',
      '--date-order',
      '-z',
      '--format=%H%x00%h%x00%an%x00%ae%x00%at%x00%s%x00%D%x00%P',
      `--skip=${skip}`,
      `--max-count=${limit + 1}`,
      'HEAD',
      '--',
    ),
  );
  if (fields.length % 8) throw new ReadError();
  const entries = [];
  for (let i = 0; i < fields.length; i += 8) {
    const [
      sha,
      shortSha,
      authorName,
      authorEmail,
      date,
      subject,
      refs,
      parents,
    ] = fields.slice(i, i + 8);
    entries.push({
      sha,
      shortSha,
      authorName,
      authorEmail,
      authorDate: Number(date),
      subject,
      ...(refs ? { refs } : {}),
      parents: parents ? parents.split(' ') : [],
    });
  }
  return {
    v: 1,
    available,
    entries: entries.slice(0, limit),
    hasMore: entries.length > limit,
  };
}

export const readWorkspaceGit: GitReader = async (root, raw) => {
  let indexTemp: string | undefined;
  try {
    const query = querySchema.parse(raw);
    const { operation } = query;
    if (!isAbsolute(root)) throw new ReadError('invalid_request');
    if (operation === 'diffFile') await checkFile(root, query.path);
    const marker = await stat(join(root, '.git'));
    if (!marker) throw new ReadError('workspace_git_not_repository');
    if (!marker.isFile() && !marker.isDirectory()) throw new ReadError();
    const deadline = Date.now() + 25000;
    const scanGit = reader(root, deadline);
    const keys = records(
      await scanGit('config', '--no-includes', '--name-only', '--list', '-z'),
    );
    for (const key of keys) {
      if (
        /^(filter|include|includeif)\./i.test(key) ||
        /^core\.(worktree|attributesfile|excludesfile|fsmonitor|hookspath)$/i.test(
          key,
        ) ||
        /^(extensions\.partialclone|remote\..*\.promisor)$/is.test(key) ||
        /^diff\.(external|orderfile|.*\.(command|textconv))$/is.test(key) ||
        /^merge\..*\.driver$/is.test(key)
      )
        throw new ReadError();
    }
    const dir = (await scanGit('rev-parse', '--absolute-git-dir')).trimEnd();
    // Git updates real sharedindex mtimes on read even via a temp index copy.
    if (await hasSplitIndex(join(dir, 'index'))) throw new ReadError();
    indexTemp = await mkdtemp(join(tmpdir(), 'qwen-git-read-'));
    const indexFile = join(indexTemp, 'index');
    const sourceIndex = await stat(join(dir, 'index'));
    if (sourceIndex) {
      await copyFile(join(dir, 'index'), indexFile);
      await utimes(indexFile, sourceIndex.atime, sourceIndex.mtime);
    }
    const git = reader(root, deadline, indexFile);
    const [header, ...tokens] = records(
      await git(
        'status',
        '--porcelain=v1',
        '--branch',
        '-z',
        '--untracked-files=normal',
        '--ignore-submodules=all',
        ...scope,
      ),
    );
    const branch = parseStatusBranchLine(header ?? '');
    if (!branch.detached && !branch.branch) throw new ReadError();
    if (operation === 'status') {
      const name = branch.detached
        ? (await git('rev-parse', '--short', 'HEAD')).trim()
        : branch.branch;
      if (!name) throw new ReadError();
      return {
        operation,
        data: { ...branch, v: 2, branch: name, ...parseStatusEntries(tokens) },
      };
    }
    if (operation === 'log')
      return {
        operation,
        data: await history(git, branch.hasHead, query.skip, query.limit),
      };
    const transient = await Promise.all(
      [
        'MERGE_HEAD',
        'CHERRY_PICK_HEAD',
        'REVERT_HEAD',
        'rebase-merge',
        'rebase-apply',
      ].map((name) => stat(join(dir, name))),
    );
    const available = branch.hasHead && !transient.some(Boolean);
    if (operation === 'diff')
      return {
        operation,
        data: await summary(root, git, available, deadline),
      };
    return {
      operation,
      data: await fileDiff(root, git, query.path, available),
    };
  } catch (error) {
    if (error instanceof ReadError) throw error;
    throw new ReadError(
      error instanceof z.ZodError
        ? 'invalid_request'
        : 'workspace_git_unavailable',
    );
  } finally {
    if (indexTemp)
      await rm(indexTemp, { recursive: true, force: true }).catch(() => {});
  }
};
