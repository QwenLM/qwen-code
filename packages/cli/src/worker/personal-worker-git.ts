/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNoFollowWithParentIdentity } from '@qwen-code/qwen-code-core/noFollowOpen';
import {
  parseStatusBranchLine,
  parseStatusEntries,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import { isWorkspaceFilePath } from '@qwen-code/serve/managed-workspace-files.js';
import { runManagedWorkspaceGit } from '@qwen-code/serve/managed-workspace-git.js';
import {
  checkedGitDirectory,
  copyIndex,
  execGit,
} from '@qwen-code/serve/workspace-git-read.js';
import type { RelayedWorkerRequest } from './personal-worker-agent.js';
import { evaluateDirectoryAccess } from './personal-worker-policy.js';

const MAX_BYTES = 256 * 1024;
let active = 0;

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
  if (!isWorkspaceFilePath(name) || (await realpath(file)) !== file)
    throw new Error();
  const handle = await openNoFollowWithParentIdentity(file, {
    nonBlocking: true,
  });
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > remaining ||
      (await realpath(file)) !== file
    )
      throw new Error();
    const bytes = Buffer.alloc(info.size);
    if ((await handle.read(bytes)).bytesRead !== info.size) throw new Error();
    if (bytes.includes(0)) return `Binary file b/${name} added\n`;
    const text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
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

async function inspect(
  root: string,
  identity: Awaited<ReturnType<typeof workspaceIdentity>>,
  operation: 'status' | 'diff',
  deadline: number,
) {
  const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  let payload:
    | { branch: string | null; changed: number; diff?: string }
    | undefined;
  // Reuse the managed checkout fence (including metadata links, alternates and
  // before/after identity checks); release the payload only after verification.
  const result = await runManagedWorkspaceGit(
    root,
    '.',
    { protocolVersion: 1, operation: 'status' },
    identity,
    undefined,
    async () => {
      const dir = await checkedGitDirectory(root, deadline, signal);
      if (dir !== join(root, '.git')) throw new Error();
      const temp = await mkdtemp(join(tmpdir(), 'qwen-worker-git-'));
      try {
        const index = join(temp, 'index');
        await copyIndex(dir, index, signal);
        const git = async (...args: string[]) =>
          new TextDecoder('utf8', { fatal: true }).decode(
            await execGit(
              [
                '--git-dir=.git',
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
                ...[
                  '.git',
                  '.qwen-managed-*',
                  '.qwen-child-workspaces',
                ].flatMap((name) => [
                  `:(top,exclude,icase,glob)**/${name}`,
                  `:(top,exclude,icase,glob)**/${name}/**`,
                ]),
              ],
              {
                cwd: root,
                maxBytes: MAX_BYTES,
                timeout: deadline - Date.now(),
                signal,
                env: {
                  PATH: process.env['PATH'],
                  SYSTEMROOT: process.env['SYSTEMROOT'],
                  LC_ALL: 'C',
                  HOME: devNull,
                  XDG_CONFIG_HOME: devNull,
                  GIT_CONFIG_NOSYSTEM: '1',
                  GIT_CONFIG_GLOBAL: devNull,
                  GIT_ATTR_NOSYSTEM: '1',
                  GIT_NO_REPLACE_OBJECTS: '1',
                  GIT_NO_LAZY_FETCH: '1',
                  GIT_TERMINAL_PROMPT: '0',
                  GIT_ALLOW_PROTOCOL: '',
                  GIT_INDEX_FILE: index,
                },
              },
            ),
          );
        const raw = await git(
          'status',
          '--porcelain=v1',
          '--branch',
          '-z',
          '--untracked-files=all',
          '--ignore-submodules=all',
          '--renames',
        );
        if (!raw.endsWith('\0')) throw new Error();
        const [header, ...tokens] = raw.slice(0, -1).split('\0');
        const branch = parseStatusBranchLine(header);
        if (!branch.detached && !branch.branch) throw new Error();
        const paths = new Set<string>();
        const untracked: string[] = [];
        for (let i = 0; i < tokens.length; i++) {
          const entry = tokens[i];
          const name = entry.slice(3);
          paths.add(name);
          if (entry.startsWith('?? ')) untracked.push(name);
          if (/[RC]/.test(entry.slice(0, 2))) i++;
        }
        payload = { branch: branch.branch, changed: paths.size };
        if (operation === 'diff') {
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
            Buffer.byteLength(patches[0]) -
            Buffer.byteLength(patches[1]);
          for (const name of untracked) {
            signal.throwIfAborted();
            const addition = await untrackedDiff(root, name, remaining);
            remaining -= Buffer.byteLength(addition);
            if (remaining < 0) throw new Error();
            patches.push(addition);
          }
          payload.diff = patches.join('');
        }
        if (Buffer.byteLength(JSON.stringify(payload)) > MAX_BYTES)
          throw new Error();
        return {
          operation: 'status',
          data: {
            ...branch,
            v: 2,
            branch: branch.branch ?? 'HEAD',
            ...parseStatusEntries(tokens),
          },
        };
      } finally {
        await rm(temp, { force: true, recursive: true });
      }
    },
  );
  if (!payload || result['operation'] !== 'status' || signal.aborted)
    throw new Error();
  return payload;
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
    const deadline = Math.min(req.expiresAt ?? Infinity, Date.now() + 10000);
    if (deadline <= Date.now()) return fail(408, 'workspace_git_timeout');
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
