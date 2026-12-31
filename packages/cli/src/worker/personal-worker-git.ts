/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants, promises as fs } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import {
  isWorkspaceFilePath,
  signature,
  workspaceFileDirectories,
} from '@qwen-code/serve/managed-workspace-files.js';
import {
  execGit,
  readWorkspaceGit,
  type GitReader,
  type Query,
} from '@qwen-code/serve/workspace-git-read.js';
import { evaluateDirectoryAccess } from './personal-worker-policy.js';

const MAX_CONCURRENT_GIT_READS = 4;
const WORKER_DEADLINE_MS = 22_000;
const GIT_CAPABILITY_TIMEOUT_MS = 5_000;
const MAX_REFTABLE_LIST_BYTES = 1024 * 1024;

let activeReads = 0;

type ParsedGitRequest = { operation: 'capabilities' } | Query;

export interface PersonalWorkerGitReply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly errorCode?: string;
}

function parseGitQuery(raw: unknown): ParsedGitRequest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { protocolVersion, operation, ...rest } = raw as Record<
    string,
    unknown
  >;
  if (protocolVersion !== 1) return undefined;
  const keys = Object.keys(rest);
  if (
    (operation === 'capabilities' ||
      operation === 'status' ||
      operation === 'diff') &&
    keys.length === 0
  ) {
    return { operation };
  }
  const file = rest['path'];
  if (
    operation === 'diffFile' &&
    keys.length === 1 &&
    isWorkspaceFilePath(file) &&
    !/^[a-zA-Z]:/.test(file)
  ) {
    return { operation, path: file };
  }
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
    ) {
      return { operation, skip, limit };
    }
  }
  return undefined;
}

async function lstatOptional(target: string) {
  try {
    return await fs.lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) {
    throw new Error('Invalid checkout');
  }
}

async function validDiffPath(
  repoRoot: string,
  target: string,
): Promise<boolean> {
  let current = repoRoot;
  for (const segment of target.split('/')) {
    current = path.join(current, segment);
    const info = await lstatOptional(current);
    if (!info || info.isFile()) return true;
    if (
      !info.isDirectory() ||
      (await lstatOptional(path.join(current, '.git')))
    )
      return false;
  }
  return true;
}

async function verifyReftable(gitDir: string): Promise<boolean> {
  const reftableDir = path.join(gitDir, 'reftable');
  const dirInfo = await lstatOptional(reftableDir);
  if (!dirInfo) return false;
  requireValid(
    dirInfo.isDirectory() && (await fs.realpath(reftableDir)) === reftableDir,
  );
  const listPath = path.join(reftableDir, 'tables.list');
  requireValid((await lstatOptional(listPath))?.isFile());
  const handle = await fs.open(
    listPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const buffer = Buffer.allocUnsafe(MAX_REFTABLE_LIST_BYTES + 1);
    const { bytesRead } = await handle.read(buffer);
    requireValid(bytesRead <= MAX_REFTABLE_LIST_BYTES);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      buffer.subarray(0, bytesRead),
    );
    for (const raw of text.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!line) continue;
      requireValid(
        line.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*\.ref$/.test(line),
      );
    }
  } finally {
    await handle.close();
  }
  return true;
}

async function findRepositoryRoot(
  root: string,
  base: string,
): Promise<string | undefined> {
  let current = base;
  while (!(await lstatOptional(path.join(current, '.git')))) {
    if (current === root) {
      return undefined;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
  return current;
}

async function checkoutIdentity(repoRoot: string): Promise<string> {
  const gitDir = path.join(repoRoot, '.git');
  const gitInfo = await lstatOptional(gitDir);
  requireValid(gitInfo);
  requireValid(gitInfo.isDirectory() && (await fs.realpath(gitDir)) === gitDir);

  const identity: string[] = [
    repoRoot,
    gitDir,
    `${gitInfo.dev}:${gitInfo.ino}:${gitInfo.birthtimeNs}`,
  ];
  for (const dirRel of ['objects', 'refs']) {
    const dir = path.join(gitDir, dirRel);
    const info = await lstatOptional(dir);
    requireValid(info);
    requireValid(info.isDirectory() && (await fs.realpath(dir)) === dir);
    identity.push(`${dirRel}:${info.dev}:${info.ino}:${info.birthtimeNs}`);
  }
  const hasReftable = await verifyReftable(gitDir);
  for (const optDirRel of [
    'objects/info',
    'objects/pack',
    'refs/heads',
    'refs/tags',
  ]) {
    const dir = path.join(gitDir, optDirRel);
    const info = await lstatOptional(dir);
    if (info) {
      // Git uses a regular placeholder file here for reftable repositories.
      if (hasReftable && optDirRel === 'refs/heads' && info.isFile()) continue;
      requireValid(info.isDirectory() && (await fs.realpath(dir)) === dir);
    }
  }
  const headInfo = await lstatOptional(path.join(gitDir, 'HEAD'));
  requireValid(headInfo?.isFile());

  for (const optFileRel of [
    'config',
    'config.worktree',
    'index',
    'packed-refs',
  ]) {
    const file = path.join(gitDir, optFileRel);
    const info = await lstatOptional(file);
    if (info) {
      requireValid(info.isFile());
    }
    if (optFileRel === 'config' || optFileRel === 'config.worktree') {
      identity.push(`${optFileRel}:${info ? signature(info) : 'absent'}`);
    }
  }
  for (const forbidden of [
    'commondir',
    'objects/info/alternates',
    'objects/info/http-alternates',
  ]) {
    requireValid(!(await lstatOptional(path.join(gitDir, forbidden))));
  }
  return JSON.stringify(identity);
}

function envelopeError(
  clientVersion: string,
  code: string,
): PersonalWorkerGitReply {
  return {
    status: 200,
    body: {
      qwenVersion: clientVersion,
      git: {
        protocolVersion: 1,
        error: { code },
      },
    },
  };
}

function isTransientFsCode(code: unknown): boolean {
  return (
    typeof code === 'string' &&
    /^(?:EACCES|EPERM|EIO|EMFILE|ENFILE)$/.test(code)
  );
}

async function probeGitBinary(cwd: string): Promise<boolean> {
  try {
    await execGit(['--version'], {
      cwd,
      timeout: GIT_CAPABILITY_TIMEOUT_MS,
      maxBytes: 4096,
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
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    return true;
  } catch {
    return false;
  }
}

export async function runPersonalWorkerWorkspaceGit(options: {
  readonly body: Record<string, unknown> | null;
  readonly allowedRoots: readonly string[];
  readonly clientVersion: string;
  readonly read?: GitReader;
  readonly probeGit?: (cwd: string) => Promise<boolean>;
}): Promise<PersonalWorkerGitReply> {
  const { body, allowedRoots, clientVersion } = options;
  if (!body || body['protocolVersion'] !== 1) {
    return {
      status: 400,
      body: {
        code: 'invalid_request',
        error: 'Workspace Git request must include protocolVersion 1.',
      },
      errorCode: 'invalid_request',
    };
  }
  const canonicalRoot =
    typeof body['canonicalRoot'] === 'string' ? body['canonicalRoot'] : '';
  const cwdRelative =
    typeof body['cwdRelative'] === 'string' ? body['cwdRelative'] : '';
  const query = parseGitQuery(body['git']);
  if (
    !canonicalRoot ||
    (cwdRelative !== '.' && !isWorkspaceFilePath(cwdRelative)) ||
    !query
  ) {
    return {
      status: 400,
      body: {
        code: 'invalid_request',
        error: 'Workspace Git request is invalid.',
      },
      errorCode: 'invalid_request',
    };
  }

  if (activeReads >= MAX_CONCURRENT_GIT_READS) {
    return {
      status: 503,
      body: {
        code: 'workspace_git_busy',
        error: 'Personal worker Git access is busy; try again.',
      },
      errorCode: 'workspace_git_busy',
    };
  }
  activeReads += 1;
  try {
    const accessBefore = await evaluateDirectoryAccess(
      canonicalRoot,
      allowedRoots,
    );
    if (!accessBefore.allowed || accessBefore.canonicalPath !== canonicalRoot) {
      if (query.operation === 'capabilities') {
        return {
          status: 409,
          body: {
            code: 'workspace_git_scope_invalid',
            error: 'Workspace directory is outside allowed roots.',
          },
          errorCode: 'workspace_git_scope_invalid',
        };
      }
      return envelopeError(clientVersion, 'workspace_git_scope_invalid');
    }

    let rootInfo;
    try {
      rootInfo = await fs.lstat(canonicalRoot, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (query.operation === 'capabilities') {
        return {
          status: isTransientFsCode(code) ? 503 : 409,
          body: {
            code: isTransientFsCode(code)
              ? 'workspace_git_unavailable'
              : 'workspace_git_scope_invalid',
            error: 'Workspace root could not be inspected.',
          },
          errorCode: isTransientFsCode(code)
            ? 'workspace_git_unavailable'
            : 'workspace_git_scope_invalid',
        };
      }
      return envelopeError(
        clientVersion,
        isTransientFsCode(code)
          ? 'workspace_git_unavailable'
          : 'workspace_git_scope_invalid',
      );
    }
    if (!rootInfo.isDirectory()) {
      return query.operation === 'capabilities'
        ? {
            status: 409,
            body: {
              code: 'workspace_git_scope_invalid',
              error: 'Workspace root is not a directory.',
            },
            errorCode: 'workspace_git_scope_invalid',
          }
        : envelopeError(clientVersion, 'workspace_git_scope_invalid');
    }
    const expected = {
      device: String(rootInfo.dev),
      inode: String(rootInfo.ino),
    };

    let dirs;
    try {
      dirs = await workspaceFileDirectories(
        canonicalRoot,
        cwdRelative,
        expected,
        undefined,
        true,
      );
    } catch (error) {
      const code =
        error instanceof Error && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (query.operation === 'capabilities') {
        return {
          status: isTransientFsCode(code) ? 503 : 409,
          body: {
            code: isTransientFsCode(code)
              ? 'workspace_git_unavailable'
              : 'workspace_git_scope_invalid',
            error: 'Workspace Git directory scope is invalid.',
          },
          errorCode: isTransientFsCode(code)
            ? 'workspace_git_unavailable'
            : 'workspace_git_scope_invalid',
        };
      }
      return envelopeError(
        clientVersion,
        isTransientFsCode(code)
          ? 'workspace_git_unavailable'
          : 'workspace_git_scope_invalid',
      );
    }

    if (query.operation === 'capabilities') {
      const gitAvailable = await (options.probeGit ?? probeGitBinary)(
        dirs.base,
      );
      if (!gitAvailable) {
        return {
          status: 409,
          body: {
            code: 'workspace_git_unsupported',
            error: 'Git executable is unavailable on this personal worker.',
          },
          errorCode: 'workspace_git_unsupported',
        };
      }
      try {
        await dirs.verify();
      } catch {
        return {
          status: 409,
          body: {
            code: 'workspace_git_scope_invalid',
            error: 'Workspace Git directory scope changed.',
          },
          errorCode: 'workspace_git_scope_invalid',
        };
      }
      const accessAfter = await evaluateDirectoryAccess(
        canonicalRoot,
        allowedRoots,
      );
      if (!accessAfter.allowed || accessAfter.canonicalPath !== canonicalRoot) {
        return {
          status: 409,
          body: {
            code: 'workspace_git_scope_invalid',
            error: 'Workspace directory is outside allowed roots.',
          },
          errorCode: 'workspace_git_scope_invalid',
        };
      }
      return {
        status: 200,
        body: { workspaceGit: 1 },
      };
    }

    const deadline = Date.now() + WORKER_DEADLINE_MS;
    try {
      const repoRoot = await findRepositoryRoot(canonicalRoot, dirs.base);
      if (!repoRoot) {
        await dirs.verify();
        return envelopeError(clientVersion, 'workspace_git_not_repository');
      }
      const beforeIdentity = await checkoutIdentity(repoRoot);
      if (
        query.operation === 'diffFile' &&
        !(await validDiffPath(repoRoot, query.path))
      ) {
        return envelopeError(clientVersion, 'invalid_request');
      }

      const readerFn = options.read ?? readWorkspaceGit;
      let gitResult: Record<string, unknown>;
      try {
        const readResult = await readerFn(repoRoot, query, deadline, {
          allowOverriddenHooksPath: true,
          allowOfflinePartialClone: true,
          verifyHeadAndIndex: true,
        });
        gitResult =
          readResult.operation === query.operation
            ? {
                protocolVersion: 1,
                operation: readResult.operation,
                data: readResult.data,
              }
            : {
                protocolVersion: 1,
                error: { code: 'workspace_git_unavailable' },
              };
      } catch (error) {
        const code =
          error instanceof Error && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined;
        gitResult = {
          protocolVersion: 1,
          error: {
            code:
              code === 'invalid_request' ||
              code === 'workspace_git_not_repository'
                ? code
                : 'workspace_git_unavailable',
          },
        };
      }

      await dirs.verify();
      const accessAfter = await evaluateDirectoryAccess(
        canonicalRoot,
        allowedRoots,
      );
      requireValid(
        accessAfter.allowed && accessAfter.canonicalPath === canonicalRoot,
      );
      requireValid(
        (await findRepositoryRoot(canonicalRoot, dirs.base)) === repoRoot,
      );
      requireValid((await checkoutIdentity(repoRoot)) === beforeIdentity);
      if (query.operation === 'diffFile') {
        requireValid(await validDiffPath(repoRoot, query.path));
      }

      return {
        status: 200,
        body: {
          qwenVersion: clientVersion,
          git: gitResult,
        },
      };
    } catch (error) {
      const code =
        error instanceof Error && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (isTransientFsCode(code)) {
        return envelopeError(clientVersion, 'workspace_git_unavailable');
      }
      return envelopeError(clientVersion, 'workspace_git_scope_invalid');
    }
  } finally {
    activeReads -= 1;
  }
}
