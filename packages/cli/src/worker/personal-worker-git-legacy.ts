/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { openNoFollowWithParentIdentity } from '@qwen-code/qwen-code-core/noFollowOpen';
import { parseStatusBranchLine } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { isWorkspaceFilePath } from '@qwen-code/serve/managed-workspace-files.js';
import {
  copyIndex,
  execGit,
  isUnsafeIndexPath,
  linkPrivateEntry,
} from '@qwen-code/serve/workspace-git-read.js';
import type { RelayedWorkerRequest } from './personal-worker-agent.js';
import {
  lstatOptional,
  resolvePersonalWorkerGitLayout,
  sanitizedGitEnv,
  scanPersonalWorkerGitConfig,
} from './personal-worker-git-layout.js';
import { evaluateDirectoryAccess } from './personal-worker-policy.js';

// Legacy protocol support for the Serve-managed worker Git endpoint
// (`/v1/personal-workers/workspaces/:id/git`). New callers use the
// protocolVersion 1 handler in personal-worker-git.ts.
export const EXCLUDE_PATHSPECS = [
  '.git',
  '.qwen-child-workspaces',
  '.qwen-managed-*',
].flatMap((name) => [
  `:(top,exclude,icase,glob)**/${name}`,
  `:(top,exclude,icase,glob)**/${name}/**`,
]);

const MAX_BYTES = 256 * 1024;
const MAX_STATUS_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_UNTRACKED_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_UNTRACKED_DIFF_FILES = 128;
let active = 0;

function listUntrackedPaths(
  root: string,
  index: string,
  gitDir: string,
  commonDir: string,
  timeout: number,
  signal: AbortSignal,
) {
  return new Promise<{ count: number; names: string[] }>((resolve, reject) => {
    if (timeout <= 0 || signal.aborted) return reject(new Error());
    const detached = process.platform !== 'win32';
    const child = spawn(
      'git',
      [
        `--git-dir=${gitDir}`,
        '--work-tree=.',
        '--no-pager',
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        '-c',
        `core.hooksPath=${devNull}`,
        '-c',
        'core.multiPackIndex=false',
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        '.',
        ...EXCLUDE_PATHSPECS,
      ],
      {
        cwd: root,
        env: sanitizedGitEnv({
          GIT_INDEX_FILE: index,
          GIT_COMMON_DIR: commonDir,
        }),
        windowsHide: true,
        detached,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    let bytes = 0;
    let count = 0;
    const chunks: Buffer[] = [];
    let kept = 0;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (ok) {
        const prefix = Buffer.concat(chunks, kept);
        const lastNul = prefix.lastIndexOf(0);
        const names =
          lastNul < 0
            ? []
            : prefix
                .subarray(0, lastNul)
                .toString('utf8')
                .split('\0')
                .filter(Boolean)
                .slice(0, MAX_UNTRACKED_DIFF_FILES);
        resolve({ count, names });
        return;
      }
      if (detached && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Process group already exited.
        }
      }
      child.stdout.destroy();
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      reject(new Error());
    };
    const timer = setTimeout(() => finish(false), timeout);
    const onAbort = () => finish(false);
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', () => finish(false));
    child.stdout.on('error', () => finish(false));
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_UNTRACKED_STREAM_BYTES) return finish(false);
      for (const byte of chunk) if (byte === 0) count++;
      if (kept < MAX_BYTES) {
        const slice = chunk.subarray(0, MAX_BYTES - kept);
        chunks.push(slice);
        kept += slice.length;
      }
    });
    child.on('exit', (code) => {
      if (code !== 0) finish(false);
    });
    child.on('close', (code) => {
      if (!settled) finish(code === 0);
    });
  });
}

async function checkedPersonalGitDir(
  root: string,
  allowedRoots: readonly string[],
  deadline: number,
  signal: AbortSignal,
) {
  const layout = await resolvePersonalWorkerGitLayout(
    root,
    allowedRoots,
    deadline,
  );
  await scanPersonalWorkerGitConfig(layout, deadline, signal);
  const resolvedLines = new TextDecoder('utf8', { fatal: true })
    .decode(
      await execGit(
        [
          '--git-dir=.git',
          '--work-tree=.',
          '--no-pager',
          '--no-optional-locks',
          ...NO_EXEC_CONFIG,
          '-c',
          `core.hooksPath=${devNull}`,
          'rev-parse',
          '--absolute-git-dir',
          '--git-common-dir',
        ],
        {
          cwd: root,
          maxBytes: 8192,
          timeout: deadline - Date.now(),
          signal,
          env: sanitizedGitEnv(),
        },
      ),
    )
    .trimEnd()
    .split(/\r?\n/);
  if (
    resolvedLines.length !== 2 ||
    (await realpath(resolvedLines[0])) !== layout.gitDir ||
    (await realpath(resolve(root, resolvedLines[1]))) !== layout.commonDir
  ) {
    throw new Error();
  }
  return layout;
}

export async function workspaceIdentity(root: string) {
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory() || (await realpath(root)) !== root) throw new Error();
  return {
    device: String(info.dev),
    inode: String(info.ino),
    markerId: createHash('sha256')
      .update(
        JSON.stringify([root, `${info.dev}:${info.ino}:${info.birthtimeNs}`]),
      )
      .digest('hex'),
  };
}

async function untrackedDiff(root: string, name: string, remaining: number) {
  const file = join(root, name);
  if (!isWorkspaceFilePath(name)) return undefined;
  let listing: Awaited<ReturnType<typeof lstat>>;
  try {
    listing = await lstat(file, { bigint: true });
  } catch {
    return undefined;
  }
  if (listing.isDirectory() || listing.isSymbolicLink()) return undefined;
  if ((await realpath(file).catch(() => undefined)) !== file) return undefined;
  let handle: Awaited<ReturnType<typeof openNoFollowWithParentIdentity>>;
  try {
    handle = await openNoFollowWithParentIdentity(file, {
      nonBlocking: true,
    });
  } catch {
    return undefined;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > remaining)
      return undefined;
    if ((await realpath(file).catch(() => undefined)) !== file)
      return undefined;
    const bytes = Buffer.alloc(info.size);
    if ((await handle.read(bytes)).bytesRead !== info.size) return undefined;
    if (bytes.includes(0))
      return `diff --git a/${name} b/${name}\nBinary file b/${name} added\n`;
    const decoded = new TextDecoder('utf8', { fatal: true });
    let text: string;
    try {
      text = decoded.decode(bytes);
    } catch {
      return undefined;
    }
    const lines = text ? text.replace(/\n$/, '').split('\n') : [];
    return (
      `diff --git a/${name} b/${name}\nnew file mode ${info.mode & 0o111 ? '100755' : '100644'}\n` +
      (lines.length
        ? `--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,${lines.length} @@\n+${lines.join('\n+')}\n` +
          (text.endsWith('\n') ? '' : '\\ No newline at end of file\n')
        : '')
    );
  } finally {
    await handle.close();
  }
}

async function readSmallFileSafe(
  file: string,
  maxBytes: number,
  signal: AbortSignal,
) {
  let handle: Awaited<ReturnType<typeof openNoFollowWithParentIdentity>>;
  try {
    handle = await openNoFollowWithParentIdentity(file, { nonBlocking: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error();
    const bytes = Buffer.alloc(info.size);
    signal.throwIfAborted();
    if (info.size > 0 && (await handle.read(bytes)).bytesRead !== info.size) {
      throw new Error();
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function inspect(
  root: string,
  allowedRoots: readonly string[],
  identity: Awaited<ReturnType<typeof workspaceIdentity>>,
  operation: 'status' | 'diff',
  deadline: number,
) {
  const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const layout = await checkedPersonalGitDir(
    root,
    allowedRoots,
    deadline,
    signal,
  );
  const temp = await mkdtemp(join(tmpdir(), 'qwen-worker-git-'));
  try {
    const index = join(temp, 'index');
    await copyIndex(layout.gitDir, index, signal);
    // Read Git state through a private git-dir overlay so swapped `.git/config`
    // files or worktree `.gitattributes` can never load filter drivers mid-run.
    // For linked worktrees, split `git` and `common` overlays so both
    // `gitDir/reftable` (HEAD) and `commonDir/reftable` (branches) stay reachable.
    const gitDir = join(temp, 'git');
    const commonDir =
      layout.kind === 'linked-worktree' ? join(temp, 'common') : gitDir;
    await mkdir(join(commonDir, 'info'), { recursive: true, mode: 0o700 });
    if (commonDir !== gitDir) {
      await mkdir(gitDir, { recursive: true, mode: 0o700 });
      await writeFile(join(gitDir, 'commondir'), '../common\n', {
        mode: 0o600,
      });
    }
    await linkPrivateEntry(
      join(layout.commonDir, 'objects'),
      join(commonDir, 'objects'),
      'dir',
    );
    await linkPrivateEntry(
      join(layout.commonDir, 'refs'),
      join(commonDir, 'refs'),
      'dir',
    );
    for (const optional of ['shallow', 'info/exclude'] as const) {
      if (await lstatOptional(join(layout.commonDir, optional))) {
        await linkPrivateEntry(
          join(layout.commonDir, optional),
          join(commonDir, optional),
          'file',
        );
      }
    }
    if (await lstatOptional(join(layout.commonDir, 'packed-refs'))) {
      await linkPrivateEntry(
        join(layout.commonDir, 'packed-refs'),
        join(commonDir, 'packed-refs'),
        'file',
      );
    } else {
      await writeFile(join(commonDir, 'packed-refs'), '', { mode: 0o600 });
    }
    if (layout.commonReftableDir) {
      await linkPrivateEntry(
        layout.commonReftableDir,
        join(commonDir, 'reftable'),
        'dir',
      );
    }
    if (commonDir !== gitDir && layout.worktreeReftableDir) {
      await linkPrivateEntry(
        layout.worktreeReftableDir,
        join(gitDir, 'reftable'),
        'dir',
      );
    }
    if (commonDir !== gitDir && layout.worktreeRefsDir) {
      await linkPrivateEntry(
        layout.worktreeRefsDir,
        join(gitDir, 'refs'),
        'dir',
      );
    }
    const head = await readSmallFileSafe(
      join(layout.gitDir, 'HEAD'),
      4096,
      signal,
    );
    if (!head) throw new Error();
    await writeFile(join(gitDir, 'HEAD'), head, { mode: 0o600 });
    const readConfig = async (args: string[], maxBytes: number) =>
      new TextDecoder('utf8', { fatal: true })
        .decode(
          await execGit(
            [
              `--git-dir=${layout.gitDir}`,
              '--work-tree=.',
              '--no-pager',
              '--no-optional-locks',
              'config',
              '--no-includes',
              ...args,
            ],
            {
              cwd: root,
              maxBytes,
              timeout: deadline - Date.now(),
              signal,
              env: sanitizedGitEnv(),
            },
          ),
        )
        .trim()
        .toLowerCase();
    const carried: string[] = [];
    for (const key of [
      'core.filemode',
      'core.symlinks',
      'core.ignorecase',
      'core.precomposeunicode',
      'core.autocrlf',
    ]) {
      try {
        const value = await readConfig(
          ['--type=bool-or-str', '--get', key],
          32,
        );
        if (
          value === 'true' ||
          value === 'false' ||
          (key === 'core.autocrlf' && value === 'input')
        ) {
          carried.push(`\t${key.slice(5)} = ${value}`);
        }
      } catch {
        // Unset or non-boolean setting: keep the safe default.
      }
    }
    const extensions: string[] = [];
    for (const [key, allowed] of [
      ['extensions.objectformat', ['sha1', 'sha256']],
      ['extensions.refstorage', ['files', 'reftable']],
    ] as const) {
      try {
        const value = await readConfig(['--get', key], 64);
        if ((allowed as readonly string[]).includes(value)) {
          extensions.push(`\t${key.slice('extensions.'.length)} = ${value}`);
        }
      } catch {
        // Unset: keep git's default.
      }
    }
    await writeFile(
      join(commonDir, 'config'),
      '[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = false\n' +
        carried.join('\n') +
        (carried.length ? '\n' : '') +
        (extensions.length ? `[extensions]\n${extensions.join('\n')}\n` : ''),
      { mode: 0o600 },
    );
    const infoAttributes = await readSmallFileSafe(
      join(layout.commonDir, 'info', 'attributes'),
      64 * 1024,
      signal,
    );
    const repoInfoAttributes = infoAttributes
      ? infoAttributes.toString('utf8')
      : '';
    await writeFile(
      join(commonDir, 'info', 'attributes'),
      `${repoInfoAttributes.endsWith('\n') || !repoInfoAttributes ? repoInfoAttributes : repoInfoAttributes + '\n'}* -filter\n`,
      { mode: 0o600 },
    );
    const gitBytes = (maxBytes: number, ...args: string[]) =>
      execGit(
        [
          `--git-dir=${gitDir}`,
          '--work-tree=.',
          '--no-pager',
          '--no-optional-locks',
          ...NO_EXEC_CONFIG,
          '-c',
          `core.hooksPath=${devNull}`,
          '-c',
          'core.multiPackIndex=false',
          '-c',
          'core.untrackedCache=false',
          '-c',
          'core.splitIndex=false',
          ...args,
          '--',
          '.',
          ...EXCLUDE_PATHSPECS,
        ],
        {
          cwd: root,
          maxBytes,
          timeout: deadline - Date.now(),
          signal,
          env: sanitizedGitEnv({
            GIT_INDEX_FILE: index,
            GIT_COMMON_DIR: commonDir,
          }),
        },
      );
    const runGit = async (maxBytes: number, ...args: string[]) =>
      new TextDecoder('utf8').decode(await gitBytes(maxBytes, ...args));
    // Validate every index path before any status/diff can read worktree files.
    const cachedBytes = await execGit(
      [
        `--git-dir=${gitDir}`,
        '--work-tree=.',
        '--no-pager',
        '--no-optional-locks',
        ...NO_EXEC_CONFIG,
        '-c',
        'core.multiPackIndex=false',
        'ls-files',
        '--cached',
        '-z',
      ],
      {
        cwd: root,
        maxBytes: MAX_STATUS_STDOUT_BYTES,
        timeout: deadline - Date.now(),
        signal,
        env: sanitizedGitEnv({
          GIT_INDEX_FILE: index,
          GIT_COMMON_DIR: commonDir,
        }),
      },
    );
    const cachedPaths = cachedBytes.toString('utf8').split('\0');
    for (const entry of cachedPaths) {
      if (entry && isUnsafeIndexPath(entry)) throw new Error();
    }
    const git = (...args: string[]) => runGit(MAX_BYTES, ...args);
    const [statusBytes, untrackedListing] = await Promise.all([
      gitBytes(
        MAX_STATUS_STDOUT_BYTES,
        'status',
        '--porcelain=v1',
        '--branch',
        '-z',
        '--untracked-files=no',
        '--ignore-submodules=all',
        '--renames',
      ),
      listUntrackedPaths(
        root,
        index,
        gitDir,
        commonDir,
        deadline - Date.now(),
        signal,
      ),
    ]);
    if (statusBytes.at(-1) !== 0) throw new Error();
    const headerEnd = statusBytes.indexOf(0);
    const branch = parseStatusBranchLine(
      statusBytes.toString('utf8', 0, headerEnd),
    );
    // Git -z returns raw path bytes. Latin-1 round-trips them through the Set
    // without conflating distinct names that decode to the same UTF-8 replacement.
    const tokens = statusBytes.toString('latin1', headerEnd + 1).split('\0');
    tokens.pop();
    if (!branch.detached && !branch.branch) throw new Error();
    const paths = new Set<string>();
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      paths.add(entry.slice(3));
      if (/[RC]/.test(entry.slice(0, 2))) i++;
    }
    const payload: {
      branch: string | null;
      changed: number;
      isWorktree?: boolean;
      diff?: string;
    } = {
      branch: branch.branch,
      changed: paths.size + untrackedListing.count,
    };
    if (operation === 'status')
      payload.isWorktree = layout.kind === 'linked-worktree';
    if (operation === 'diff') {
      const realRoot = await realpath(root);
      const prefix = Buffer.from(`${realRoot}/`);
      const rootPrefix = realRoot.endsWith(sep)
        ? realRoot
        : `${realRoot}${sep}`;
      const assertTrackedPaths = async () => {
        for (const path of paths) {
          const rel = Buffer.from(path, 'latin1');
          const file = Buffer.concat([prefix, rel]);
          const info = await lstat(file, {
            bigint: true,
          }).catch((error: NodeJS.ErrnoException) => {
            // A tracked file can be deleted by replacing its parent with a file.
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
              return undefined;
            throw error;
          });
          if (!info) continue;
          if (info.isFile() && info.nlink !== 1n) throw new Error();
          const slash = path.lastIndexOf('/');
          const parentRel = slash < 0 ? '' : path.slice(0, slash);
          const parentReal = await realpath(
            Buffer.concat([
              Buffer.from(rootPrefix),
              Buffer.from(parentRel, 'latin1'),
            ]),
          ).catch(() => undefined);
          if (
            !parentReal ||
            (parentReal !== realRoot && !parentReal.startsWith(rootPrefix))
          )
            throw new Error();
        }
      };
      await assertTrackedPaths();
      const diff = [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=all',
        '--no-relative',
        '-M',
      ];
      const patches = [await git(...diff, '--cached'), await git(...diff)];
      let remaining =
        MAX_BYTES -
        512 -
        Buffer.byteLength(patches[0]) -
        Buffer.byteLength(patches[1]);
      if (remaining < 0) throw new Error();
      let shown = 0;
      for (const name of untrackedListing.names) {
        signal.throwIfAborted();
        const addition = await untrackedDiff(root, name, remaining);
        if (addition === undefined) continue;
        const size = Buffer.byteLength(addition);
        if (size > remaining) continue;
        remaining -= size;
        patches.push(addition);
        shown++;
      }
      const omitted = untrackedListing.count - shown;
      if (omitted > 0) {
        patches.push(
          `\n... ${omitted} untracked files omitted from diff preview ...\n`,
        );
      }
      payload.diff = patches.join('');
      await assertTrackedPaths();
    }
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_BYTES)
      throw new Error();
    const afterRoot = await workspaceIdentity(root);
    const afterLayout = await resolvePersonalWorkerGitLayout(
      root,
      allowedRoots,
      deadline,
    );
    if (
      signal.aborted ||
      afterRoot.markerId !== identity.markerId ||
      afterLayout.identity !== layout.identity
    ) {
      throw new Error();
    }
    return payload;
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
}

export async function handleWorkspaceGit(
  req: RelayedWorkerRequest,
  allowedRoots: readonly string[],
) {
  const fail = (status: number, errorCode: string) => ({
    status,
    errorCode,
    body: { error: 'Workspace Git unavailable.' },
  });
  if (active >= 2) return fail(429, 'workspace_git_busy');
  active++;
  try {
    if (
      req.method !== 'POST' ||
      req.path !== '/workspace-git' ||
      !req.body ||
      req.body.length > 8192
    )
      return fail(400, 'invalid_request');
    const body: unknown = JSON.parse(req.body);
    if (
      !body ||
      typeof body !== 'object' ||
      Object.keys(body).length !== 3 ||
      !('path' in body) ||
      typeof body.path !== 'string' ||
      body.path.length > 1024 ||
      !('markerId' in body) ||
      !('operation' in body) ||
      (body.operation !== 'status' && body.operation !== 'diff')
    )
      return fail(400, 'invalid_request');
    const deadline = Date.now() + 10_000;
    const access = await evaluateDirectoryAccess(body.path, allowedRoots);
    if (!access.allowed || access.canonicalPath !== body.path)
      return fail(403, 'local_policy_denied');
    const identity = await workspaceIdentity(body.path);
    if (body.markerId !== identity.markerId)
      return fail(403, 'local_policy_denied');
    return {
      status: 200,
      body: await inspect(
        body.path,
        allowedRoots,
        identity,
        body.operation,
        deadline,
      ),
      errorCode: undefined,
    };
  } catch {
    return fail(409, 'workspace_git_unavailable');
  } finally {
    active--;
  }
}
