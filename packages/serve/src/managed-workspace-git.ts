/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  DaemonGitLog,
  DaemonWorkspaceGitDiff,
  DaemonWorkspaceGitDiffHunks,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import {
  workspaceFileDirectories,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';

type Query =
  | { operation: 'status' }
  | { operation: 'diff' }
  | { operation: 'diffFile'; path: string }
  | { operation: 'log'; skip?: number; limit?: number };
type Public<T> = Omit<T, 'workspaceCwd' | 'worktreeSupported'>;
type Result =
  | { operation: 'status'; data: Public<DaemonWorkspaceGitStatus> }
  | { operation: 'diff'; data: Public<DaemonWorkspaceGitDiff> }
  | { operation: 'diffFile'; data: Public<DaemonWorkspaceGitDiffHunks> }
  | { operation: 'log'; data: Public<DaemonGitLog> };
type GitReader = (repoRoot: string, query: Query) => Promise<Result>;

const reserved = /^(?:\.git$|\.qwen-child-workspaces$|\.qwen-managed-)/i;

function parseQuery(raw: unknown): Query | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { protocolVersion, operation, ...rest } = raw as Record<
    string,
    unknown
  >;
  if (protocolVersion !== 1) return;
  const keys = Object.keys(rest);
  if ((operation === 'status' || operation === 'diff') && !keys.length)
    return { operation };
  const file = rest['path'];
  if (
    operation === 'diffFile' &&
    keys.length === 1 &&
    typeof file === 'string' &&
    !/^[a-zA-Z]:|[\\\0\p{Cs}]/u.test(file) &&
    file
      .split('/')
      .every(
        (part) => part && part !== '.' && part !== '..' && !reserved.test(part),
      )
  )
    return { operation, path: file };
  if (
    operation === 'log' &&
    keys.every((key) => key === 'skip' || key === 'limit')
  ) {
    const { skip = 0, limit = 50 } = rest;
    if (
      typeof skip === 'number' &&
      Number.isInteger(skip) &&
      skip >= 0 &&
      skip <= 10000 &&
      typeof limit === 'number' &&
      Number.isInteger(limit) &&
      limit >= 1 &&
      limit <= 200
    )
      return { operation, skip, limit };
  }
  return;
}

async function stat(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function requireScope(valid: unknown): asserts valid {
  if (!valid) throw new Error('Invalid checkout');
}

function signature(info: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

async function validDiffPath(
  repoRoot: string,
  target: string,
): Promise<boolean> {
  let file = repoRoot;
  for (const segment of target.split('/')) {
    file = path.join(file, segment);
    const info = await stat(file);
    if (!info || info.isFile()) return true;
    if (info.isSymbolicLink()) return false;
  }
  return true;
}

async function pointer(file: string) {
  requireScope((await stat(file))?.isFile());
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const buffer = Buffer.alloc(8193);
    const { bytesRead } = await handle.read(buffer);
    requireScope(bytesRead > 0 && bytesRead < buffer.length);
    const text = new TextDecoder('utf-8', { fatal: true })
      .decode(buffer.subarray(0, bytesRead))
      .replace(/\r?\n$/, '');
    requireScope(text && !/[\r\n\0]/.test(text));
    return text;
  } finally {
    await handle.close();
  }
}

async function checkout(
  root: string,
  base: string,
  scope?: SessionWorkspaceFileScope,
) {
  const boundary = scope
    ? path.join(root, '.qwen-managed-worktrees', scope.worktreeId)
    : root;
  let repo = base;
  while (!(await stat(path.join(repo, '.git')))) {
    if (repo === boundary) {
      requireScope(!scope);
      return undefined;
    }
    repo = path.dirname(repo);
  }
  const marker = path.join(repo, '.git');
  let git = marker;
  let common = marker;
  if (scope) {
    requireScope(repo === boundary);
    const link = await pointer(marker);
    requireScope(link.startsWith('gitdir: '));
    git = path.resolve(repo, link.slice(8));
    common = path.dirname(path.dirname(git));
    const relative = path.relative(root, common).split(path.sep);
    requireScope(
      relative.at(-1) === '.git' &&
        relative
          .slice(0, -1)
          .every((part) => part !== '..' && !reserved.test(part)) &&
        path.dirname(git) === path.join(common, 'worktrees') &&
        (await fs.realpath(git)) === git,
    );
    requireScope(
      path.resolve(git, await pointer(path.join(git, 'commondir'))) ===
        common &&
        path.resolve(git, await pointer(path.join(git, 'gitdir'))) === marker,
    );
  }
  const identity = [repo, git];
  const markerStat = await stat(marker);
  if (scope) {
    if (!markerStat?.isFile()) throw new Error('Invalid checkout');
    identity.push(signature(markerStat));
  }
  for (const dir of new Set([
    git,
    common,
    path.join(common, 'objects'),
    path.join(common, 'refs'),
  ])) {
    const info = await stat(dir);
    requireScope(
      info && info.isDirectory() && (await fs.realpath(dir)) === dir,
    );
    identity.push(signature(info));
  }
  for (const dir of [
    path.join(common, 'objects', 'info'),
    path.join(common, 'objects', 'pack'),
    path.join(common, 'refs', 'heads'),
    path.join(common, 'refs', 'tags'),
  ]) {
    const info = await stat(dir);
    if (info) {
      requireScope(info.isDirectory() && (await fs.realpath(dir)) === dir);
      identity.push(signature(info));
    }
  }
  const head = await stat(path.join(git, 'HEAD'));
  if (!head?.isFile()) throw new Error('Invalid checkout');
  identity.push(signature(head));
  requireScope(!(await stat(path.join(common, 'commondir'))));
  for (const name of [
    'config',
    'config.worktree',
    'objects/info/alternates',
    'objects/info/http-alternates',
  ]) {
    const info = await stat(path.join(common, name));
    if (info) {
      requireScope(name.startsWith('config') && info.isFile());
      if (name.startsWith('config')) identity.push(signature(info));
    }
  }
  const wtConfig =
    git !== common ? await stat(path.join(git, 'config.worktree')) : undefined;
  if (wtConfig) {
    if (!wtConfig.isFile()) throw new Error('Invalid checkout');
    identity.push(signature(wtConfig));
  }
  if (scope) {
    for (const name of ['commondir', 'gitdir']) {
      const info = await stat(path.join(git, name));
      if (!info?.isFile()) throw new Error('Invalid checkout');
      identity.push(signature(info));
    }
  }
  const packedRefs = await stat(path.join(common, 'packed-refs'));
  if (packedRefs) {
    if (!packedRefs.isFile()) throw new Error('Invalid checkout');
    identity.push(signature(packedRefs));
  }
  return { repo, identity: JSON.stringify(identity) };
}

export async function runManagedWorkspaceGit(
  root: string,
  cwdRelative: string,
  rawRequest: unknown,
  expected: { device: string; inode: string },
  sessionScope: SessionWorkspaceFileScope | undefined,
  read: GitReader,
): Promise<Record<string, unknown>> {
  const failure = (code: string) => ({ protocolVersion: 1, error: { code } });
  const query = parseQuery(rawRequest);
  if (!query) return failure('invalid_request');
  try {
    const dirs = await workspaceFileDirectories(
      root,
      cwdRelative,
      expected,
      sessionScope,
      true,
    );
    const before = await checkout(root, dirs.base, sessionScope);
    if (!before) return failure('workspace_git_not_repository');
    if (
      query.operation === 'diffFile' &&
      !(await validDiffPath(before.repo, query.path))
    )
      return failure('invalid_request');
    let response: Record<string, unknown>;
    try {
      const result = await read(before.repo, query);
      response =
        result.operation === query.operation
          ? {
              protocolVersion: 1,
              operation: result.operation,
              data: result.data,
            }
          : failure('workspace_git_unavailable');
    } catch (error) {
      const code =
        error instanceof Error && 'code' in error ? error.code : undefined;
      response = failure(
        code === 'invalid_request' || code === 'workspace_git_not_repository'
          ? code
          : 'workspace_git_unavailable',
      );
    }
    await dirs.verify();
    requireScope(
      before.identity ===
        (await checkout(root, dirs.base, sessionScope))?.identity,
    );
    if (query.operation === 'diffFile')
      requireScope(await validDiffPath(before.repo, query.path));
    return response;
  } catch {
    return failure('workspace_git_scope_invalid');
  }
}
