/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { constants, createWriteStream } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
  copyFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  isSameFileIdentity,
  openNoFollowWithParentIdentity,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import {
  analyzeIndexStatBaseline,
  fingerprintEquals,
  readIndexFingerprint,
} from '@qwen-code/qwen-code-core/services/git-shadow-index-cache.js';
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
import {
  isGitDirectorySegment,
  signature,
  workspaceFilePath,
} from './managed-workspace-files.js';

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
export interface ReadWorkspaceGitOptions {
  /** Safe only for read-only callers whose git invocations pass -c core.hooksPath=<devNull>. */
  allowOverriddenHooksPath?: boolean;
  /** Safe only for read-only callers whose git invocations disable lazy fetch and all protocols. */
  allowOfflinePartialClone?: boolean;
  verifyHeadAndIndex?: boolean;
}
export type GitReader = (
  repoRoot: string,
  query: Query,
  deadline?: number,
  options?: ReadWorkspaceGitOptions,
) => Promise<Result>;

type ReadFailure = 'timeout' | 'output_limit' | 'git_exit' | 'internal';

class ReadError extends Error {
  constructor(
    readonly code:
      | 'invalid_request'
      | 'workspace_git_not_repository'
      | 'workspace_git_unavailable' = 'workspace_git_unavailable',
    cause?: ReadFailure,
  ) {
    super(code, { cause });
  }
}

const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
// Keep serialized payloads below Java's 2 MiB worker response cap after escaping.
const RESULT_JSON_BUDGET = 1_800_000;
function isJavaBlankBranch(name: string): boolean {
  for (const ch of name) {
    const c = ch.codePointAt(0) ?? 0;
    if (
      !(
        c === 0x20 ||
        c === 0x1680 ||
        (c >= 0x2000 && c <= 0x2006) ||
        (c >= 0x2008 && c <= 0x200a) ||
        c === 0x2028 ||
        c === 0x2029 ||
        c === 0x205f ||
        c === 0x3000
      )
    )
      return false;
  }
  return true;
}
// Diff needs both rename endpoints and counts non-queryable rows as hidden.
const scope = ['--', ':(top,exclude,icase).qwen-managed-worktrees'];
const statusScope = [
  '--',
  ...['.git', '.qwen-child-workspaces', '.qwen-managed-*'].flatMap((name) => [
    `:(top,exclude,icase,glob)**/${name}`,
    `:(top,exclude,icase,glob)**/${name}/**`,
  ]),
];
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

// Git -z paths are byte strings. Escape non-UTF-8 runs for the JSON path
// field, including the leading tilde of any literal escape in a filename.
function gitPaths(bytes: Buffer): string {
  return bytes
    .toString('latin1')
    .replace(/~(?=x(?:7e|[89a-f][\da-f]))|[\x80-\xff]+/g, (run) => {
      if (run === '~') return '~x7e';
      const raw = Buffer.from(run, 'latin1');
      if (isUtf8(raw)) return raw.toString();
      return raw.toString('hex').replace(/../g, '~x$&');
    });
}

function pathBytes(path: string): Buffer {
  if (!path.includes('~x')) return Buffer.from(path);
  return Buffer.from(
    Buffer.from(path)
      .toString('latin1')
      .replace(/~x(7e|[89a-f][\da-f])/g, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      ),
    'latin1',
  );
}

export function execGit(
  argv: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    maxBytes: number;
    signal?: AbortSignal;
    stdin?: string;
    rawPathspecs?: Buffer;
    allowOne?: boolean;
  },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const { signal, rawPathspecs } = options;
    const stdin = rawPathspecs ?? options.stdin;
    if (options.timeout <= 0 || signal?.aborted)
      throw new ReadError('workspace_git_unavailable', 'timeout');
    const detached =
      (!!signal || !!rawPathspecs) && process.platform !== 'win32';
    // Node converts argv to UTF-8. For byte paths, pass the exact literal
    // pathspecs through a NUL-delimited pipe, without a shell or globs.
    const child = spawn(
      rawPathspecs ? 'xargs' : 'git',
      rawPathspecs ? ['-0', '-x', 'git', ...argv] : argv,
      {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        detached,
        stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const onAbort = () => finish('timeout');
    const timer = setTimeout(onAbort, options.timeout);
    signal?.addEventListener('abort', onAbort, { once: true });
    function finish(cause?: ReadFailure) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!cause) {
        resolve(Buffer.concat(chunks, size));
        return;
      }
      // A descendant can hold stdout open even after Git has exited.
      // Keep group kill after leader exit for surviving descendants; pgid reuse
      // is only possible once the group is empty, before close fires.
      if (detached && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The process group may already be gone.
        }
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      reject(new ReadError('workspace_git_unavailable', cause));
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > options.maxBytes) return finish('output_limit');
      chunks.push(chunk);
    });
    child.stdout?.on('error', () => finish('internal'));
    child.on('error', () => finish('internal'));
    const succeeded = (code: number | null) =>
      code === 0 || (options.allowOne && code === 1);
    child.on('exit', (code) => {
      if (!succeeded(code)) finish('git_exit');
    });
    child.on('close', (code) =>
      finish(succeeded(code) ? undefined : 'git_exit'),
    );
    // Git can close stdin early. Its exit code determines success.
    child.stdin?.on('error', () => undefined).end(stdin);
  });
}

function reader(
  root: string,
  deadline: number,
  {
    indexFile,
    gitDir,
    commonDir,
    signal,
    fatal = false,
  }: {
    indexFile?: string;
    gitDir?: string;
    commonDir?: string;
    signal?: AbortSignal;
    fatal?: boolean;
  },
): Git {
  return async (...args) => {
    const timeout = Math.min(5000, deadline - Date.now());
    const env: NodeJS.ProcessEnv = {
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
      ...(commonDir || gitDir ? { GIT_COMMON_DIR: commonDir ?? gitDir } : {}),
    };
    const separator = args.indexOf('--');
    const escaped =
      separator >= 0 &&
      args.slice(separator + 1).some((arg) => arg.includes('~x'));
    let rawPathspecs: Buffer | undefined;
    if (escaped) {
      const specs = args.splice(separator + 1).map(pathBytes);
      if (specs.every(isUtf8))
        args.push(...specs.map((spec) => spec.toString()));
      else
        rawPathspecs = Buffer.concat(
          specs.flatMap((spec) => [spec, Buffer.from([0])]),
        );
    }
    const output = await execGit(
      [
        `--git-dir=${gitDir ?? '.git'}`,
        '--work-tree=.',
        '--no-pager',
        '--no-optional-locks',
        ...(args[0] === 'config'
          ? // Injecting core.fsmonitor= here would trip our own config scan.
            []
          : [
              ...NO_EXEC_CONFIG,
              '-c',
              `core.hooksPath=${devNull}`,
              '-c',
              'core.multiPackIndex=false',
              '-c',
              'diff.autoRefreshIndex=false',
              '-c',
              'log.mailmap=false',
              '-c',
              'mailmap.file=',
            ]),
        '-c',
        'core.quotePath=false',
        '-c',
        'core.untrackedCache=false',
        '-c',
        'core.splitIndex=false',
        '-c',
        'color.ui=false',
        '-c',
        'diff.suppressBlankEmpty=false',
        ...args,
      ],
      {
        cwd: root,
        timeout,
        env,
        signal,
        rawPathspecs,
        maxBytes: MAX_STDOUT_BYTES,
      },
    );
    const decoder = new TextDecoder('utf-8', { fatal, ignoreBOM: true });
    if (args[0] === 'config') return output.toString('latin1');
    if (args[0] === 'ls-files' && args.includes('--cached'))
      return output.toString('latin1');
    if (args[0] === 'status') {
      const start = output.indexOf(0) + 1;
      return (
        decoder.decode(output.subarray(0, start)) +
        output.toString('latin1', start)
      );
    }
    if (args[0] === 'ls-files' || (args[0] === 'diff' && args.includes('-z')))
      return gitPaths(output);
    if (escaped) {
      const hunk = output.indexOf('\n@@ ');
      if (hunk < 0) return gitPaths(output);
      return (
        gitPaths(output.subarray(0, hunk)) +
        decoder.decode(output.subarray(hunk))
      );
    }
    return decoder.decode(output);
  };
}

async function stat(path: string | Buffer) {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return undefined;
  });
}

function validQueryPath(path: string): boolean {
  if (path === '.' || /^[a-z]:/i.test(path)) return false;
  try {
    workspaceFilePath(path);
    if (path.includes('~x')) {
      const bytes = pathBytes(path);
      if (process.platform === 'win32' && !isUtf8(bytes)) return false;
      return gitPaths(bytes) === path;
    }
    return true;
  } catch {
    return false;
  }
}

export async function diffFileIdentity(root: string, path: string) {
  if (!validQueryPath(path)) return undefined;
  const file = (relative: string) =>
    relative.includes('~x')
      ? Buffer.concat([Buffer.from(root + '/'), pathBytes(relative)])
      : join(root, relative);
  let current = '';
  for (const segment of path.split('/')) {
    current = current ? current + '/' + segment : segment;
    const info = await stat(file(current));
    // A deleted HEAD path can now be a directory or have a file as its parent.
    if (!info) return 'missing';
    if (info.isFile()) return info.nlink === 1n ? signature(info) : undefined;
    if (!info.isDirectory() || (await stat(file(current + '/.git'))))
      return undefined;
  }
  return 'directory';
}

export async function copyIndex(
  dir: string,
  target: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const source = join(dir, 'index');
  const info = await readIndexFingerprint(source);
  if (!info) {
    if (await stat(source)) throw new ReadError();
    return;
  }
  if (!info.size) throw new ReadError();
  const handle = await open(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!fingerprintEquals(info, await handle.stat({ bigint: true })))
      throw new ReadError();
    // Keep the fingerprint's size bound even if the source grows during the copy.
    const size = Number(info.size);
    const output = createWriteStream(target, { flags: 'wx', mode: 0o600 });
    await pipeline(
      handle.createReadStream({ end: size - 1, autoClose: false }),
      output,
      signal ? { signal } : {},
    );
    if (output.bytesWritten !== size) throw new ReadError();
  } finally {
    await handle.close();
  }
  // Git uses the index timestamp to decide when to recheck equal-size edits.
  signal?.throwIfAborted();
  const seconds = Number(info.mtimeNs / 1_000_000_000n);
  await utimes(target, seconds, seconds);

  // Git refreshes shared indexes even with optional locks off. Check the
  // copy because stale shared files can outlive a switch back to a full index.
  if ((await readdir(dir)).some((name) => /^sharedindex\./i.test(name))) {
    const bytes = await readFile(target);
    if (
      !analyzeIndexStatBaseline(bytes, 20) &&
      !analyzeIndexStatBaseline(bytes, 32)
    )
      throw new ReadError();
  }
}

function records(output: string) {
  if (!output) return [];
  if (!output.endsWith('\0')) throw new ReadError();
  return output.slice(0, -1).split('\0');
}

async function untracked(root: string, path: string, keep = false) {
  const bytes = pathBytes(path);
  if (!isUtf8(bytes)) return null;
  const file = join(root, bytes.toString());
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (!(await diffFileIdentity(root, path))) return null;
    const before = await lstat(file, { bigint: true });
    if (!before.isFile()) return null;
    handle = await openNoFollowWithParentIdentity(file, { nonBlocking: true });
    const info = await handle.stat({ bigint: true });
    // O_NOFOLLOW only covers the last component. Recheck parents after open.
    if (
      !info.isFile() ||
      !isSameFileIdentity(before, info) ||
      !(await diffFileIdentity(root, path))
    )
      return null;
    const cap = Math.min(Number(info.size), MAX_DIFF_SIZE_BYTES);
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
      if (path.endsWith('/')) continue;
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
    if (row.oldPath && !validQueryPath(row.oldPath)) continue;
    if (!(await diffFileIdentity(root, path).catch(() => false))) continue;
    files.push({
      path,
      ...row,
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

type Hunks = Public<DaemonWorkspaceGitDiffHunks>['hunks'];

function jsonPrefix(text: string, budgetBytes: number): string {
  if (budgetBytes <= 2) return '';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(JSON.stringify(text.slice(0, mid))) <= budgetBytes)
      lo = mid;
    else hi = mid - 1;
  }
  const before = text.charCodeAt(lo - 1);
  if (lo > 0 && before >= 0xd800 && before <= 0xdbff) lo--;
  return text.slice(0, lo);
}

function fitHunks(hunks: Hunks): { hunks: Hunks; truncated: boolean } {
  let used = 2;
  let truncated = false;
  const fitted: Hunks = [];
  for (const hunk of hunks) {
    used += 96;
    const lines: string[] = [];
    let kept = 0;
    for (const line of hunk.lines) {
      const cost = Buffer.byteLength(JSON.stringify(line)) + 1;
      if (used + cost > RESULT_JSON_BUDGET) {
        if (kept === 0 && !fitted.length) {
          const prefix = jsonPrefix(line, RESULT_JSON_BUDGET - used);
          if (prefix) {
            lines.push(prefix);
            used += Buffer.byteLength(JSON.stringify(prefix)) + 1;
          }
        }
        truncated = true;
        break;
      }
      lines.push(line);
      used += cost;
      kept++;
    }
    if (lines.length || hunk.lines.length === 0)
      fitted.push({ ...hunk, lines });
    if (kept < hunk.lines.length) {
      truncated = true;
      break;
    }
  }
  return { hunks: fitted, truncated };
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
  // A literal path also matches descendants when a file replaces a directory.
  const excludeChildren = `:(top,exclude,literal)${path}/`;
  let oldPath: string | undefined;
  let renamedAway = false;
  for (let i = 0; i < renames.length; i += 3) {
    if (renames[i + 1] === path) {
      // Any untracked replacement at the source is a separate addition.
      renamedAway = true;
      break;
    }
    if (renames[i + 2] !== path) continue;
    oldPath = renames[i + 1];
    if (!validQueryPath(oldPath)) return result;
    break;
  }
  const patch = renamedAway
    ? ''
    : await git(
        ...diff,
        ...(oldPath ? ['--diff-filter=R'] : []),
        '--src-prefix=a/',
        '--dst-prefix=b/',
        'HEAD',
        '--',
        literal,
        oldPath ? `:(top,literal)${oldPath}` : excludeChildren,
      );
  if (Buffer.byteLength(patch) > MAX_DIFF_SIZE_BYTES)
    throw new ReadError('workspace_git_unavailable', 'output_limit');
  const truncated = new Set<string>();
  result.hunks = parseGitDiff(patch, truncated).get(path) ?? [];
  if (truncated.has(path)) result.truncated = true;
  if (
    !patch &&
    (await git(...others, '--', literal, excludeChildren)) === `${path}\0`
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
  const fitted = fitHunks(result.hunks);
  result.hunks = fitted.hunks;
  if (fitted.truncated) result.truncated = true;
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
      '--no-mailmap',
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
    const authorDate = Number(date);
    if (!Number.isSafeInteger(authorDate)) throw new ReadError();
    entries.push({
      sha,
      shortSha,
      authorName,
      authorEmail,
      authorDate,
      subject,
      ...(refs ? { refs } : {}),
      parents: parents ? parents.split(' ') : [],
    });
  }
  const page: typeof entries = [];
  let used = 2;
  let cutByBudget = false;
  for (const entry of entries.slice(0, limit)) {
    let item = entry;
    let cost = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (used + cost > RESULT_JSON_BUDGET && !page.length) {
      const copy = { ...item };
      delete copy.refs;
      const overhead = Buffer.byteLength(
        JSON.stringify({ ...copy, subject: '' }),
      );
      item = {
        ...copy,
        subject: jsonPrefix(
          copy.subject,
          Math.max(0, RESULT_JSON_BUDGET - used - overhead),
        ),
      };
      cost = Buffer.byteLength(JSON.stringify(item)) + 1;
    }
    if (used + cost > RESULT_JSON_BUDGET) {
      if (!page.length) throw new ReadError();
      cutByBudget = true;
      break;
    }
    page.push(item);
    used += cost;
  }
  return {
    v: 1,
    available,
    entries: page,
    hasMore: cutByBudget || entries.length > limit,
  };
}

export function isUnsafeIndexPath(
  entry: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (entry.startsWith('/') || (platform === 'win32' && /^[a-z]:/i.test(entry)))
    return true;
  return entry
    .split('/')
    .some(
      (segment) =>
        segment === '' ||
        segment === '.' ||
        segment === '..' ||
        isGitDirectorySegment(segment, platform) ||
        (platform === 'win32' && segment.includes('\\')),
    );
}

function isUnsafeGitConfigEntry(
  entry: string,
  options?: ReadWorkspaceGitOptions,
): boolean {
  const nl = entry.indexOf('\n');
  const key = nl >= 0 ? entry.slice(0, nl) : entry;
  const value = nl >= 0 ? entry.slice(nl + 1).toLowerCase() : '';
  if (isUnsafeGitKey(key, options)) return true;
  if (/^extensions\.refstorage$/i.test(key))
    return value !== 'files' && value !== 'reftable';
  if (/^extensions\.objectformat$/i.test(key))
    return value !== 'sha1' && value !== 'sha256';
  return false;
}

function isUnsafeGitKey(
  key: string,
  options?: ReadWorkspaceGitOptions,
): boolean {
  return (
    /^(filter|include|includeif|hook)\./i.test(key) ||
    /^core\.(worktree|attributesfile|excludesfile|fsmonitor)$/i.test(key) ||
    (!options?.allowOverriddenHooksPath && /^core\.hookspath$/i.test(key)) ||
    (!options?.allowOfflinePartialClone &&
      /^(extensions\.partialclone|remote\..*\.promisor)$/is.test(key)) ||
    /^diff\.(external|orderfile|.*\.(command|textconv))$/is.test(key) ||
    /^merge\..*\.driver$/is.test(key) ||
    /^mailmap\./i.test(key)
  );
}

async function readPrivateSmallFile(file: string, maxBytes: number) {
  let handle: Awaited<ReturnType<typeof openNoFollowWithParentIdentity>>;
  try {
    handle = await openNoFollowWithParentIdentity(file, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new ReadError();
    const bytes = Buffer.alloc(info.size);
    if (info.size > 0 && (await handle.read(bytes)).bytesRead !== info.size)
      throw new ReadError();
    return bytes;
  } finally {
    await handle.close();
  }
}

export function privateLinkMode(
  kind: 'dir' | 'file',
  platform: NodeJS.Platform = process.platform,
): 'symlink' | 'junction' | 'copy' {
  if (platform !== 'win32') return 'symlink';
  return kind === 'dir' ? 'junction' : 'copy';
}

export async function linkPrivateEntry(
  target: string,
  link: string,
  kind: 'dir' | 'file',
) {
  // Windows symlinks need SeCreateSymbolicLinkPrivilege and fail on default
  // consumer installs; junctions for directories and copies for files do not.
  const mode = privateLinkMode(kind);
  if (mode === 'symlink') return symlink(target, link);
  if (mode === 'junction') return symlink(target, link, 'junction');
  await copyFile(target, link, constants.COPYFILE_EXCL);
}

async function buildReadOverlay(realGitDir: string, indexTemp: string) {
  const gitDir = join(indexTemp, 'git');
  const commondirText = await readPrivateSmallFile(
    join(realGitDir, 'commondir'),
    8192,
  );
  const commonDir = commondirText
    ? await realpath(resolve(realGitDir, commondirText.toString('utf8').trim()))
    : realGitDir;
  const overlayCommonDir = commondirText ? join(indexTemp, 'common') : gitDir;
  await mkdir(join(overlayCommonDir, 'info'), { recursive: true, mode: 0o700 });
  if (overlayCommonDir !== gitDir) {
    await mkdir(gitDir, { recursive: true, mode: 0o700 });
    await writeFile(join(gitDir, 'commondir'), '../common\n', { mode: 0o600 });
  }
  const linkCommon = async (
    target: string,
    name: string,
    kind: 'dir' | 'file',
  ) => {
    if (await stat(target))
      await linkPrivateEntry(target, join(overlayCommonDir, name), kind);
  };
  await linkCommon(join(commonDir, 'objects'), 'objects', 'dir');
  await linkCommon(join(commonDir, 'refs'), 'refs', 'dir');
  if (await stat(join(commonDir, 'packed-refs')))
    await linkCommon(join(commonDir, 'packed-refs'), 'packed-refs', 'file');
  else
    await writeFile(join(overlayCommonDir, 'packed-refs'), '', {
      mode: 0o600,
    });
  await linkCommon(join(commonDir, 'shallow'), 'shallow', 'file');
  await linkCommon(join(commonDir, 'reftable'), 'reftable', 'dir');
  if (overlayCommonDir !== gitDir) {
    if ((await stat(join(realGitDir, 'reftable')))?.isDirectory())
      await linkPrivateEntry(
        join(realGitDir, 'reftable'),
        join(gitDir, 'reftable'),
        'dir',
      );
    if ((await stat(join(realGitDir, 'refs')))?.isDirectory())
      await linkPrivateEntry(
        join(realGitDir, 'refs'),
        join(gitDir, 'refs'),
        'dir',
      );
  }
  if (await stat(join(commonDir, 'info', 'exclude')))
    await linkPrivateEntry(
      join(commonDir, 'info', 'exclude'),
      join(overlayCommonDir, 'info', 'exclude'),
      'file',
    );
  const infoAttributes =
    (await readPrivateSmallFile(
      join(commonDir, 'info', 'attributes'),
      256 * 1024,
    )) ?? Buffer.alloc(0);
  const infoText = infoAttributes.toString('utf8');
  await writeFile(
    join(overlayCommonDir, 'info', 'attributes'),
    `${infoText.endsWith('\n') || !infoText ? infoText : infoText + '\n'}* -filter\n`,
    { mode: 0o600 },
  );
  const head = await readPrivateSmallFile(join(realGitDir, 'HEAD'), 64 * 1024);
  const config = await readPrivateSmallFile(
    join(commonDir, 'config'),
    4 * 1024 * 1024,
  );
  if (!head || !config) throw new ReadError();
  await writeFile(join(gitDir, 'HEAD'), head, { mode: 0o600 });
  await writeFile(join(overlayCommonDir, 'config'), config, { mode: 0o600 });
  const worktreeConfig = await readPrivateSmallFile(
    join(realGitDir, 'config.worktree'),
    4 * 1024 * 1024,
  );
  if (worktreeConfig)
    await writeFile(join(gitDir, 'config.worktree'), worktreeConfig, {
      mode: 0o600,
    });
  return { gitDir, commonDir: overlayCommonDir, realCommonDir: commonDir };
}

async function readStashCount(commonDir: string, git: Git) {
  // The overlay has refs but deliberately does not expose repository logs to Git.
  try {
    if (await stat(join(commonDir, 'reftable'))) return undefined;
    const tip = (await git('rev-parse', '--revs-only', 'refs/stash')).trim();
    if (!tip && (await stat(join(commonDir, 'refs', 'stash'))))
      return undefined;
    const logs = join(commonDir, 'logs');
    const info = await stat(logs);
    if (info && !info.isDirectory()) return undefined;
    const log = await readPrivateSmallFile(
      join(logs, 'refs', 'stash'),
      1024 * 1024,
    );
    if (!log) return tip ? undefined : 0;
    if (!tip || log.at(-1) !== 10) return undefined;
    let count = 0;
    let last;
    for (let start = 0; start < log.length; ) {
      const end = log.indexOf(10, start);
      const line = log.toString('latin1', start, end);
      const entry =
        /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]+) [^\0\t]*> \d+ [+-]\d{4}(?:\t|$)/.exec(
          line,
        );
      if (
        !entry ||
        entry[1].length !== tip.length ||
        entry[2].length !== tip.length
      )
        return undefined;
      last = entry[2];
      count++;
      start = end + 1;
    }
    return last === tip ? count : undefined;
  } catch (error) {
    if (error instanceof ReadError && error.cause && error.cause !== 'git_exit')
      throw error;
    return undefined;
  }
}

export async function checkedGitDirectory(
  root: string,
  deadline: number,
  signal?: AbortSignal,
  options?: ReadWorkspaceGitOptions,
) {
  const marker = await stat(join(root, '.git'));
  if (!marker) throw new ReadError('workspace_git_not_repository');
  if (!marker.isFile() && !marker.isDirectory()) throw new ReadError();
  const scanGit = reader(root, deadline, { signal });
  const entries = records(
    await scanGit('config', '--no-includes', '--list', '-z'),
  );
  for (const entry of entries) {
    if (isUnsafeGitConfigEntry(entry, options)) throw new ReadError();
  }
  return (await scanGit('rev-parse', '--absolute-git-dir')).trimEnd();
}

export const readWorkspaceGit: GitReader = async (
  root,
  raw,
  suppliedDeadline,
  options,
) => {
  let indexTemp: string | undefined;
  try {
    const query = querySchema.parse(raw);
    if (!isAbsolute(root)) throw new ReadError('invalid_request');
    const fileBefore =
      query.operation === 'diffFile'
        ? await diffFileIdentity(root, query.path)
        : undefined;
    if (query.operation === 'diffFile' && !fileBefore)
      throw new ReadError('invalid_request');
    const deadline = Math.min(
      Date.now() + 25000,
      suppliedDeadline ?? Number.POSITIVE_INFINITY,
    );
    const dir = await checkedGitDirectory(root, deadline, undefined, options);
    // git diff can rewrite stat-dirty index entries even with optional locks off.
    indexTemp = await mkdtemp(join(tmpdir(), 'qwen-git-read-'));
    const realGitDir = await realpath(dir);
    const overlay = await buildReadOverlay(realGitDir, indexTemp);
    // `commonDir` is the private overlay (GIT_COMMON_DIR); stash reflogs stay on
    // the real common dir because the overlay deliberately hides `logs`.
    const { realCommonDir } = overlay;
    const indexFile = join(indexTemp, 'index');
    const git = reader(root, deadline, {
      indexFile,
      gitDir: overlay.gitDir,
      commonDir: overlay.commonDir,
      fatal: options?.verifyHeadAndIndex,
    });
    for (const entry of records(
      await git('config', '--no-includes', '--list', '-z'),
    )) {
      if (isUnsafeGitConfigEntry(entry, options)) throw new ReadError();
    }
    const before = options?.verifyHeadAndIndex
      ? await headAndIndexSnapshot(dir, git)
      : undefined;
    await copyIndex(dir, indexFile);
    for (const entry of (await git('ls-files', '--cached', '-z')).split('\0')) {
      if (entry && isUnsafeIndexPath(entry)) throw new ReadError();
    }
    const result = await readGitData(root, dir, git, query, deadline);
    if (result.operation === 'status') {
      const count = await readStashCount(realCommonDir, git);
      if (Date.now() >= deadline)
        throw new ReadError('workspace_git_unavailable', 'timeout');
      if (count !== undefined) result.data.stashCount = count;
    }
    if (
      before !== undefined &&
      before !== (await headAndIndexSnapshot(dir, git))
    )
      throw new ReadError();
    if (
      query.operation === 'diffFile' &&
      fileBefore !== (await diffFileIdentity(root, query.path))
    )
      throw new ReadError();
    return result;
  } catch (error) {
    if (error instanceof ReadError) throw error;
    if (error instanceof z.ZodError) throw new ReadError('invalid_request');
    throw new ReadError('workspace_git_unavailable', 'internal');
  } finally {
    if (indexTemp)
      await rm(indexTemp, { recursive: true, force: true }).catch(() => {});
  }
};

async function headAndIndexSnapshot(dir: string, git: Git) {
  // A commit can advance a symbolic HEAD without rewriting the HEAD file.
  // --revs-only returns an empty string for an unborn branch.
  const commit = await git('rev-parse', '--revs-only', 'HEAD');
  const files = await Promise.all(
    ['HEAD', 'index', 'reftable/tables.list'].map((name) =>
      stat(join(dir, name)),
    ),
  );
  return JSON.stringify([
    commit,
    ...files.map((info) => info && signature(info)),
  ]);
}

async function readGitData(
  root: string,
  dir: string,
  git: Git,
  query: Query,
  deadline: number,
): Promise<Result> {
  const { operation } = query;
  const [header, ...tokens] = records(
    await git(
      'status',
      '--porcelain=v1',
      '--branch',
      '-z',
      operation === 'status' ? '--untracked-files=all' : '--untracked-files=no',
      '--ignore-submodules=all',
      ...statusScope,
    ),
  );
  const parsedBranch = parseStatusBranchLine(header ?? '');
  const unborn = /^## (?:No commits yet|Initial commit) on ([\s\S]+)$/.exec(
    header ?? '',
  );
  const branch = unborn
    ? {
        ...parsedBranch,
        branch: unborn[1] ?? null,
        hasHead: false,
        detached: false,
      }
    : parsedBranch;
  if (!branch.detached && !branch.branch) throw new ReadError();
  if (operation === 'status') {
    const name = branch.detached
      ? (await git('rev-parse', '--short', 'HEAD')).trim()
      : branch.branch;
    if (!name || isJavaBlankBranch(name)) throw new ReadError();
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
}
