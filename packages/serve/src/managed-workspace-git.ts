/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Input, Output } from './managed-git/changes/changes.js';
import type { GitReader, Query } from './workspace-git-read.js';
import type { Input as IndexInput } from './managed-git/index/index.js';
import type { Input as RefsInput } from './managed-git/refs/refs.js';
import {
  MAX_METADATA_DEPTH,
  MAX_METADATA_ENTRIES,
} from './managed-git/metadata.js';
import {
  sessionWorkspaceFileScope,
  isPrivateWorkspaceSegment,
  isWorkspaceFilePath,
  signature,
  workspaceFileDirectories,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';

const MAX_CACHE_ENTRIES = 100_000;
// Leave margin under Java's 30s worker kill so errors still return an envelope.
const WORKER_DEADLINE_MS = 22_000;

class MetadataLimitError extends Error {}
class MetadataBudgetError extends Error {}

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
    isWorkspaceFilePath(file) &&
    !/^[a-zA-Z]:/.test(file)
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

async function validDiffPath(
  repoRoot: string,
  target: string,
): Promise<boolean> {
  const { diffFileIdentity } = await import('./workspace-git-read.js');
  return Boolean(await diffFileIdentity(repoRoot, target));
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

async function resolvePointer(baseDir: string, rawTarget: string) {
  requireScope(
    rawTarget && !rawTarget.includes('\0') && !rawTarget.includes('\\'),
  );
  const absolute = rawTarget.startsWith('/');
  const parts = (absolute ? rawTarget.slice(1) : rawTarget).split('/');
  let seenNormal = false;
  for (const part of parts) {
    requireScope(part && part !== '.');
    if (part === '..') {
      requireScope(!absolute && !seenNormal);
    } else {
      seenNormal = true;
    }
  }
  const rawPath = absolute ? rawTarget : `${baseDir}/${rawTarget}`;
  const resolved = path.resolve(baseDir, rawTarget);
  requireScope((await fs.realpath(rawPath)) === resolved);
  return resolved;
}

async function verifyReftableTables(...dirs: string[]) {
  for (const base of new Set(dirs)) {
    const reftableDir = path.join(base, 'reftable');
    if (!(await stat(reftableDir))?.isDirectory()) continue;
    const listPath = path.join(reftableDir, 'tables.list');
    requireScope((await stat(listPath))?.isFile());
    const handle = await fs.open(
      listPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024 + 1);
      const { bytesRead } = await handle.read(buffer);
      requireScope(bytesRead <= 1024 * 1024);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        buffer.subarray(0, bytesRead),
      );
      for (const raw of text.split('\n')) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (!line) continue;
        requireScope(
          line.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*\.ref$/.test(line),
        );
      }
    } finally {
      await handle.close();
    }
  }
}

async function metadataIdentity(
  common: string,
  git: string,
  deadline: number,
  entries?: Set<string>,
) {
  const hash = createHash('sha256');
  const hasReftable = Boolean(
    (await stat(path.join(common, 'reftable')))?.isDirectory(),
  );
  const directories = new Set([
    path.join(common, 'objects'),
    path.join(common, 'objects', 'info'),
    path.join(common, 'objects', 'pack'),
    path.join(common, 'refs'),
    ...(hasReftable ? [] : [path.join(common, 'refs', 'heads')]),
    path.join(common, 'refs', 'tags'),
    ...(git !== common ? [git] : []),
  ]);
  const worktreesDir = path.join(common, 'worktrees');
  const commonIndex = path.join(common, 'index');
  const commonLogsHead = path.join(common, 'logs', 'HEAD');
  const lfsDir = path.join(common, 'lfs');
  const modulesPrefix = path.join(common, 'modules') + path.sep;
  const metadata = { remaining: MAX_METADATA_ENTRIES };
  const caches = { remaining: MAX_CACHE_ENTRIES };

  function skipSignature(file: string): boolean {
    if (file === worktreesDir) return true;
    if (
      file.startsWith(worktreesDir + path.sep) &&
      (git === common || (file !== git && !file.startsWith(git + path.sep)))
    ) {
      return true;
    }
    return git !== common && (file === commonIndex || file === commonLogsHead);
  }

  async function visit(
    file: string,
    depth: number,
    parent: string,
    name: string,
    budget = metadata,
  ): Promise<void> {
    if (Date.now() > deadline) throw new MetadataBudgetError();
    const info = await stat(file);
    requireScope(info);
    if (depth && budget === metadata)
      entries?.add(file.slice(common.length + 1));
    if ((parent === common || parent === git) && /^sharedindex\./i.test(name)) {
      requireScope(info.isFile());
      return;
    }
    if (!skipSignature(file)) {
      hash.update(JSON.stringify([file, signature(info)]));
    }
    if (info.isFile() && depth > 0 && !directories.has(file)) return;
    requireScope(info.isDirectory() && (await fs.realpath(file)) === file);
    if (depth > MAX_METADATA_DEPTH) throw new MetadataLimitError();
    // LFS and submodule objects still need the same link and identity checks.
    if (
      name === 'objects' &&
      (parent === lfsDir || parent.startsWith(modulesPrefix))
    ) {
      budget = caches;
    }
    const names: string[] = [];
    for await (const entry of await fs.opendir(file)) {
      if (--budget.remaining < 0) throw new MetadataLimitError();
      // A lossy UTF-8 name could make lstat inspect a different entry.
      requireScope(!entry.name.includes('\uFFFD'));
      names.push(entry.name);
    }
    for (const child of names.sort()) {
      await visit(path.join(file, child), depth + 1, file, child, budget);
    }
  }
  await visit(common, 0, '', '');
  if (Date.now() > deadline) throw new MetadataBudgetError();
  return hash.digest('hex');
}

async function checkout(
  root: string,
  base: string,
  scope: SessionWorkspaceFileScope | undefined,
  deadline: number,
  mode: 'read' | 'inspect' | 'exact',
  entries?: Set<string>,
) {
  const exact = mode === 'exact';
  const boundary = scope
    ? path.join(root, '.qwen-managed-worktrees', scope.worktreeId)
    : root;
  if (exact && scope) requireScope(base === boundary);
  let repo = base;
  while (!(await stat(path.join(repo, '.git')))) {
    if (exact || repo === boundary) {
      requireScope(!scope);
      return undefined;
    }
    repo = path.dirname(repo);
  }
  const marker = path.join(repo, '.git');
  let git = marker;
  let common = marker;
  if (scope) {
    requireScope(repo === boundary && (await fs.realpath(repo)) === repo);
    const link = await pointer(marker);
    requireScope(link.startsWith('gitdir: '));
    git = await resolvePointer(repo, link.slice(8));
    common = path.dirname(path.dirname(git));
    const relative = path.relative(root, common).split(path.sep);
    requireScope(
      relative.at(-1) === '.git' &&
        relative
          .slice(0, -1)
          .every((part) => part !== '..' && !isPrivateWorkspaceSegment(part)) &&
        path.dirname(git) === path.join(common, 'worktrees') &&
        (await fs.realpath(git)) === git,
    );
    requireScope(
      (await resolvePointer(
        git,
        await pointer(path.join(git, 'commondir')),
      )) === common &&
        (await resolvePointer(git, await pointer(path.join(git, 'gitdir')))) ===
          marker,
    );
  }
  const identity = [repo, git];
  const markerStat = await stat(marker);
  if (scope) {
    if (!markerStat?.isFile()) throw new Error('Invalid checkout');
    identity.push(`marker:${signature(markerStat)}`);
  }
  requireScope((await stat(path.join(common, 'objects')))?.isDirectory());
  requireScope((await stat(path.join(common, 'refs')))?.isDirectory());
  requireScope((await stat(path.join(git, 'HEAD')))?.isFile());
  for (const name of [
    'commondir',
    'objects/info/alternates',
    'objects/info/http-alternates',
  ]) {
    requireScope(!(await stat(path.join(common, name))));
  }
  if (scope) {
    for (const name of ['commondir', 'gitdir']) {
      const info = await stat(path.join(git, name));
      requireScope(info && info.isFile());
      if (exact) identity.push(signature(info));
    }
  }
  await verifyReftableTables(common, git);
  if (mode === 'inspect') {
    // Git freshens shared object mtimes during a read; bind only private checkout metadata here.
    const stats: string[] = [];
    for (const name of [
      'HEAD',
      'commondir',
      'gitdir',
      'index',
      'config',
      'config.worktree',
    ]) {
      const info = await stat(path.join(git, name));
      if (name === 'HEAD' || name === 'commondir' || name === 'gitdir')
        requireScope(info?.isFile());
      else if (info) requireScope(info.isFile());
      stats.push(`${name}:${info ? signature(info) : 'absent'}`);
    }
    const commonConfig = await stat(path.join(common, 'config'));
    requireScope(commonConfig && commonConfig.isFile());
    stats.push(`common-config:${signature(commonConfig)}`);
    identity.push(...stats);
  }
  if (exact) {
    let parent = path.dirname(common);
    while (parent !== root) {
      parent = path.dirname(parent);
      requireScope(!(await stat(path.join(parent, '.git'))));
    }
    for (const dir of new Set([
      git,
      common,
      path.join(common, 'objects'),
      path.join(common, 'refs'),
    ])) {
      const info = await stat(dir);
      requireScope(info && info.isDirectory());
      identity.push(`${info.dev}:${info.ino}:${info.birthtimeNs}`);
    }
  }
  const binding = exact ? JSON.stringify(identity) : undefined;
  if (mode !== 'inspect')
    identity.push(await metadataIdentity(common, git, deadline, entries));
  return { repo, git, binding, identity: JSON.stringify(identity) };
}

export async function runGitProbe(
  key: 'gitIndex' | 'gitPlan' | 'gitRefs' | 'gitClone',
  request: Record<string, unknown>,
  root: string,
) {
  if (
    key === 'gitClone' ||
    request['nodeId'] !== 'local-files' ||
    process.platform === 'win32' ||
    'identity' in request ||
    'marker' in request
  )
    return failure('workspace_git_unsupported');
  const allowed = [
    'protocolVersion',
    'operation',
    'nodeId',
    'stateDirectory',
    'root',
    'allowedRoots',
    'cwdRelative',
    'localRootIdentity',
    'sessionFileScope',
    key,
  ];
  const cwd = request['cwdRelative'];
  const expected = request['localRootIdentity'];
  const raw = request[key];
  if (
    Object.keys(request).some((field) => !allowed.includes(field)) ||
    typeof cwd !== 'string' ||
    !expected ||
    typeof expected !== 'object' ||
    Object.keys(expected).length !== 2 ||
    !('device' in expected) ||
    typeof expected.device !== 'string' ||
    !('inode' in expected) ||
    typeof expected.inode !== 'string' ||
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw)
  )
    return failure('invalid_request');
  const { protocolVersion, ...input } = raw as Record<string, unknown>;
  if (protocolVersion !== 1) return failure('invalid_request');
  const mutation = key === 'gitPlan' ? input['input'] : input;
  if (!mutation || typeof mutation !== 'object' || !('operation' in mutation))
    return failure('invalid_request');
  const refs =
    key === 'gitRefs' || (key === 'gitPlan' && 'refsVersion' in mutation);
  let scope: SessionWorkspaceFileScope | undefined;
  try {
    scope = sessionWorkspaceFileScope(request['sessionFileScope'], cwd);
  } catch {
    return failure('invalid_request');
  }
  const deadline = Date.now() + WORKER_DEADLINE_MS;
  const signal = AbortSignal.timeout(WORKER_DEADLINE_MS);
  // Session linked worktrees cannot switch branches, and the index engine has
  // no switch operation; refuse before probing the checkout so an expired
  // worktree keeps the same error code.
  if (mutation.operation === 'switchBranch' && (scope || !refs))
    return failure('workspace_git_unsupported');
  try {
    const dirs = await workspaceFileDirectories(
      root,
      cwd,
      { device: expected.device, inode: expected.inode },
      scope,
      !(key === 'gitRefs' && mutation.operation === 'switchBranch'),
    );
    const resolve = (entries?: Set<string>) =>
      checkout(root, dirs.base, scope, deadline, 'exact', entries);
    const before = await resolve();
    if (!before) return failure('workspace_git_not_repository');
    // The index engine requires a real .git directory, not a linked worktree.
    if (scope && !refs) return failure('workspace_git_unsupported');
    const { checkedGitDirectory } = await import('./workspace-git-read.js');
    requireScope(
      (await checkedGitDirectory(dirs.base, deadline, signal)) === before.git,
    );
    await dirs.verify();
    const metadataEntries = new Set<string>();
    requireScope(
      (await resolve(metadataEntries))?.identity === before.identity,
    );
    const ctx = { root: dirs.base, signal, metadataEntries };
    try {
      let result;
      if (refs) {
        const engine = await import('./managed-git/refs/refs.js');
        result =
          key === 'gitPlan'
            ? await engine.plan(ctx, input)
            : await engine.run(ctx, input as RefsInput);
      } else {
        const engine = await import('./managed-git/index/index.js');
        result =
          key === 'gitPlan'
            ? await engine.plan(ctx, input)
            : await engine.run(ctx, input as IndexInput);
      }
      if (
        result.operation !== input[key === 'gitPlan' ? 'phase' : 'operation'] ||
        result.data.v !== 1
      )
        return failure('workspace_git_unavailable');
      return {
        protocolVersion: 1,
        operation: result.operation,
        data: result.data,
      };
    } catch (error) {
      const status =
        error instanceof Error && 'status' in error ? error.status : undefined;
      if (status === 400) return failure('invalid_request');
      if (status === 409) return failure('workspace_git_conflict');
      return failure('workspace_git_unavailable');
    } finally {
      await dirs.verify();
      const after = await resolve();
      requireScope(after && after.binding === before.binding);
      if (
        key === 'gitPlan' ||
        mutation.operation === 'refs' ||
        mutation.operation === 'preview'
      )
        requireScope(after.identity === before.identity);
    }
  } catch (error) {
    return checkoutFailure(error, signal);
  }
}

function checkoutFailure(error: unknown, signal: AbortSignal) {
  const code =
    error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === 'workspace_git_not_repository') return failure(code);
  if (
    error instanceof MetadataLimitError ||
    error instanceof MetadataBudgetError ||
    code === 'workspace_git_unavailable' ||
    signal.aborted ||
    (typeof code === 'string' &&
      /^(?:EACCES|EPERM|EIO|EMFILE|ENFILE)$/.test(code))
  )
    return failure('workspace_git_unavailable');
  return failure('workspace_git_scope_invalid');
}

function failure(code: string) {
  return { protocolVersion: 1, error: { code } };
}

async function verifiedCheckout(
  root: string,
  cwdRelative: string,
  expected: { device: string; inode: string },
  scope: SessionWorkspaceFileScope | undefined,
  deadline: number,
  mode: 'read' | 'inspect',
) {
  const dirs = await workspaceFileDirectories(
    root,
    cwdRelative,
    expected,
    scope,
    mode === 'read',
  );
  const resolve = () => checkout(root, dirs.base, scope, deadline, mode);
  const before = await resolve();
  if (!before) return;
  return {
    repo: before.repo,
    async verify() {
      await dirs.verify();
      requireScope(before.identity === (await resolve())?.identity);
    },
  };
}

export async function inspectSessionGit(
  root: string,
  cwdRelative: string,
  raw: unknown,
  expected: { device: string; inode: string },
  scope: SessionWorkspaceFileScope | undefined,
) {
  if (!scope) return failure('workspace_git_scope_invalid');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return failure('invalid_request');
  const { protocolVersion, baseCommit, scopeVersion, ...input } = raw as Record<
    string,
    unknown
  >;
  if (
    protocolVersion !== 1 ||
    typeof baseCommit !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit) ||
    /^0+$/.test(baseCommit) ||
    typeof scopeVersion !== 'string' ||
    !/^[a-f0-9]{64}$/.test(scopeVersion)
  )
    return failure('invalid_request');
  const { operation, snapshot } = input;
  let query: Input;
  if (operation === 'changes' && Object.keys(input).length === 1)
    query = { operation };
  else if (
    operation === 'patch' &&
    Object.keys(input).length === 2 &&
    typeof snapshot === 'string' &&
    /^[a-f0-9]{64}$/.test(snapshot)
  )
    query = { operation, snapshot };
  else return failure('invalid_request');
  const deadline = Date.now() + WORKER_DEADLINE_MS;
  const signal = AbortSignal.timeout(WORKER_DEADLINE_MS);
  try {
    const target = await verifiedCheckout(
      root,
      cwdRelative,
      expected,
      scope,
      deadline,
      'inspect',
    );
    requireScope(target);
    const { checkedGitDirectory } = await import('./workspace-git-read.js');
    await checkedGitDirectory(target.repo, deadline, signal);
    const { run, PatchTooLarge, StaleSnapshot } = await import(
      './managed-git/changes/changes.js'
    );
    let result: Output;
    try {
      result = await run(
        { root: target.repo, baseCommit, scopeVersion, deadline, signal },
        query,
      );
    } catch (error) {
      return failure(
        error instanceof PatchTooLarge
          ? 'workspace_git_too_large'
          : error instanceof StaleSnapshot && query.operation === 'patch'
            ? 'workspace_git_conflict'
            : 'workspace_git_unavailable',
      );
    }
    if (signal.aborted) return failure('workspace_git_unavailable');
    await target.verify();
    if (signal.aborted) return failure('workspace_git_unavailable');
    return { protocolVersion: 1, ...result };
  } catch (error) {
    return checkoutFailure(error, signal);
  }
}

export async function runManagedWorkspaceGit(
  root: string,
  cwdRelative: string,
  rawRequest: unknown,
  expected: { device: string; inode: string },
  sessionScope: SessionWorkspaceFileScope | undefined,
  read: GitReader,
): Promise<Record<string, unknown>> {
  const query = parseQuery(rawRequest);
  if (!query) return failure('invalid_request');
  const deadline = Date.now() + WORKER_DEADLINE_MS;
  try {
    const before = await verifiedCheckout(
      root,
      cwdRelative,
      expected,
      sessionScope,
      deadline,
      'read',
    );
    if (!before) return failure('workspace_git_not_repository');
    if (
      query.operation === 'diffFile' &&
      !(await validDiffPath(before.repo, query.path))
    )
      return failure('invalid_request');
    let response: Record<string, unknown>;
    try {
      const result = await read(before.repo, query, deadline);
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
    await before.verify();
    if (query.operation === 'diffFile')
      requireScope(await validDiffPath(before.repo, query.path));
    return response;
  } catch (error) {
    if (
      error instanceof MetadataLimitError ||
      error instanceof MetadataBudgetError
    )
      return failure('workspace_git_unavailable');
    const code =
      error instanceof Error && 'code' in error ? error.code : undefined;
    if (
      typeof code === 'string' &&
      /^(?:EACCES|EPERM|EIO|EMFILE|ENFILE)$/.test(code)
    )
      return failure('workspace_git_unavailable');
    return failure('workspace_git_scope_invalid');
  }
}
