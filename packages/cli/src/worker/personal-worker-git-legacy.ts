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
import { join, sep } from 'node:path';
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

function gitReaderEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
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
    ...extra,
  };
}
import { evaluateDirectoryAccess } from './personal-worker-policy.js';

const MAX_BYTES = 256 * 1024;
const MAX_STATUS_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_UNTRACKED_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_UNTRACKED_DIFF_FILES = 128;
let active = 0;

function listUntrackedPaths(
  root: string,
  index: string,
  gitDir: string,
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
        env: gitReaderEnv({ GIT_INDEX_FILE: index }),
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

async function lstatOptional(target: string) {
  try {
    return await lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function checkedPersonalGitDir(
  root: string,
  deadline: number,
  signal: AbortSignal,
) {
  const dir = join(root, '.git');
  const dirInfo = await lstat(dir, { bigint: true });
  if (!dirInfo.isDirectory() || (await realpath(dir)) !== dir)
    throw new Error();
  for (const rel of ['objects', 'refs']) {
    const info = await lstat(join(dir, rel), { bigint: true });
    if (!info.isDirectory()) throw new Error();
  }
  const headInfo = await lstat(join(dir, 'HEAD'), { bigint: true });
  if (!headInfo.isFile()) throw new Error();
  const reftable = await lstatOptional(join(dir, 'reftable'));
  if (reftable && !reftable.isDirectory()) throw new Error();
  for (const rel of ['objects/info', 'objects/pack']) {
    const info = await lstatOptional(join(dir, rel));
    if (info && !info.isDirectory()) throw new Error();
  }
  // A reftable repository keeps placeholder files at refs/heads and refs/tags.
  if (!reftable) {
    for (const rel of ['refs/heads', 'refs/tags']) {
      const info = await lstatOptional(join(dir, rel));
      if (info && !info.isDirectory()) throw new Error();
    }
  }
  for (const rel of ['config', 'config.worktree', 'index', 'packed-refs']) {
    const info = await lstatOptional(join(dir, rel));
    if (info && !info.isFile()) throw new Error();
  }
  for (const forbidden of [
    'commondir',
    'objects/info/alternates',
    'objects/info/http-alternates',
  ]) {
    if (await lstatOptional(join(dir, forbidden))) throw new Error();
  }
  const scanOut = new TextDecoder('utf8', { fatal: true }).decode(
    await execGit(
      [
        '--git-dir=.git',
        '--work-tree=.',
        '--no-pager',
        '--no-optional-locks',
        'config',
        '--no-includes',
        '--name-only',
        '--list',
        '-z',
      ],
      {
        cwd: root,
        maxBytes: MAX_BYTES,
        timeout: deadline - Date.now(),
        signal,
        env: gitReaderEnv(),
      },
    ),
  );
  if (scanOut) {
    if (!scanOut.endsWith('\0')) throw new Error();
    for (const key of scanOut.slice(0, -1).split('\0')) {
      if (
        /^(filter|include|includeif)\./i.test(key) ||
        /^core\.(worktree|attributesfile|excludesfile|fsmonitor|sshcommand|pager|askpass|gitproxy)$/i.test(
          key,
        ) ||
        /^diff\.(external|orderfile|.*\.(command|textconv))$/is.test(key) ||
        /^merge\..*\.driver$/is.test(key)
      )
        throw new Error();
    }
  }
  const resolved = new TextDecoder('utf8', { fatal: true })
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
        ],
        {
          cwd: root,
          maxBytes: 8192,
          timeout: deadline - Date.now(),
          signal,
          env: gitReaderEnv(),
        },
      ),
    )
    .trimEnd();
  if ((await realpath(resolved)) !== dir) throw new Error();
  return {
    dir,
    gitSig: `${dirInfo.dev}:${dirInfo.ino}:${dirInfo.birthtimeNs}`,
    reftable: Boolean(reftable),
  };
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
  identity: Awaited<ReturnType<typeof workspaceIdentity>>,
  operation: 'status' | 'diff',
  deadline: number,
) {
  const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const { dir, gitSig, reftable } = await checkedPersonalGitDir(
    root,
    deadline,
    signal,
  );
  const temp = await mkdtemp(join(tmpdir(), 'qwen-worker-git-'));
  try {
    const index = join(temp, 'index');
    await copyIndex(dir, index, signal);
    // Read Git state through a private git-dir overlay so swapped `.git/config`
    // files or worktree `.gitattributes` can never load filter drivers mid-run.
    const gitDir = join(temp, 'git');
    await mkdir(join(gitDir, 'info'), { recursive: true, mode: 0o700 });
    await linkPrivateEntry(
      join(dir, 'objects'),
      join(gitDir, 'objects'),
      'dir',
    );
    await linkPrivateEntry(join(dir, 'refs'), join(gitDir, 'refs'), 'dir');
    for (const optional of [
      'packed-refs',
      'shallow',
      'info/exclude',
    ] as const) {
      if (await lstatOptional(join(dir, optional))) {
        await linkPrivateEntry(
          join(dir, optional),
          join(gitDir, optional),
          'file',
        );
      }
    }
    if (reftable) {
      await linkPrivateEntry(
        join(dir, 'reftable'),
        join(gitDir, 'reftable'),
        'dir',
      );
    }
    const head = await readSmallFileSafe(join(dir, 'HEAD'), 4096, signal);
    if (!head) throw new Error();
    await writeFile(join(gitDir, 'HEAD'), head, { mode: 0o600 });
    const carried: string[] = [];
    for (const key of [
      'core.filemode',
      'core.symlinks',
      'core.ignorecase',
      'core.precomposeunicode',
      'core.autocrlf',
    ]) {
      try {
        const value = new TextDecoder('utf8', { fatal: true })
          .decode(
            await execGit(
              [
                '--git-dir=.git',
                '--work-tree=.',
                '--no-pager',
                '--no-optional-locks',
                'config',
                '--no-includes',
                '--type=bool-or-str',
                '--get',
                key,
              ],
              {
                cwd: root,
                maxBytes: 32,
                timeout: deadline - Date.now(),
                signal,
                env: gitReaderEnv(),
              },
            ),
          )
          .trim()
          .toLowerCase();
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
    const extensionKeys: Array<[string, string[]]> = [
      ['extensions.objectformat', ['sha1', 'sha256']],
      ['extensions.refstorage', ['files', 'reftable']],
    ];
    for (const [key, allowed] of extensionKeys) {
      try {
        const value = new TextDecoder('utf8', { fatal: true })
          .decode(
            await execGit(
              [
                '--git-dir=.git',
                '--work-tree=.',
                '--no-pager',
                '--no-optional-locks',
                'config',
                '--no-includes',
                '--get',
                key,
              ],
              {
                cwd: root,
                maxBytes: 64,
                timeout: deadline - Date.now(),
                signal,
                env: gitReaderEnv(),
              },
            ),
          )
          .trim()
          .toLowerCase();
        if (allowed.includes(value)) {
          extensions.push(`\t${key.slice('extensions.'.length)} = ${value}`);
        }
      } catch {
        // Unset: keep git's default.
      }
    }
    await writeFile(
      join(gitDir, 'config'),
      '[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = false\n' +
        carried.join('\n') +
        (carried.length ? '\n' : '') +
        (extensions.length ? `[extensions]\n${extensions.join('\n')}\n` : ''),
      { mode: 0o600 },
    );
    const infoAttributes = await readSmallFileSafe(
      join(dir, 'info', 'attributes'),
      64 * 1024,
      signal,
    );
    const repoInfoAttributes = infoAttributes
      ? infoAttributes.toString('utf8')
      : '';
    await writeFile(
      join(gitDir, 'info', 'attributes'),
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
          'core.untrackedCache=false',
          '-c',
          'core.splitIndex=false',
          '-c',
          'diff.autoRefreshIndex=false',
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
          env: gitReaderEnv({ GIT_INDEX_FILE: index }),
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
        'ls-files',
        '--cached',
        '-z',
      ],
      {
        cwd: root,
        maxBytes: MAX_STATUS_STDOUT_BYTES,
        timeout: deadline - Date.now(),
        signal,
        env: gitReaderEnv({ GIT_INDEX_FILE: index }),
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
      listUntrackedPaths(root, index, gitDir, deadline - Date.now(), signal),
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
    const payload: { branch: string | null; changed: number; diff?: string } = {
      branch: branch.branch,
      changed: paths.size + untrackedListing.count,
    };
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
    const afterDir = await lstat(dir, { bigint: true });
    if (
      signal.aborted ||
      afterRoot.markerId !== identity.markerId ||
      !afterDir.isDirectory() ||
      (await realpath(dir)) !== dir ||
      `${afterDir.dev}:${afterDir.ino}:${afterDir.birthtimeNs}` !== gitSig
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
      body: await inspect(body.path, identity, body.operation, deadline),
      errorCode: undefined,
    };
  } catch {
    return fail(409, 'workspace_git_unavailable');
  } finally {
    active--;
  }
}
