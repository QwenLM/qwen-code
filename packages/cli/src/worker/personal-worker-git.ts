/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  isWorkspaceFilePath,
  workspaceFileDirectories,
} from '@qwen-code/serve/managed-workspace-files.js';
import {
  diffFileIdentity,
  execGit,
  readWorkspaceGit,
  type GitReader,
  type Query,
} from '@qwen-code/serve/workspace-git-read.js';
import {
  lstatOptional,
  resolvePersonalWorkerGitLayout,
  sanitizedGitEnv,
  scanPersonalWorkerGitConfig,
} from './personal-worker-git-layout.js';
import { evaluateDirectoryAccess } from './personal-worker-policy.js';

const MAX_CONCURRENT_GIT_READS = 4;
const WORKER_DEADLINE_MS = 22_000;
const GIT_CAPABILITY_TIMEOUT_MS = 5_000;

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

function requireValid(condition: unknown): asserts condition {
  if (!condition) {
    throw new Error('Invalid checkout');
  }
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
      env: sanitizedGitEnv(),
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
      const beforeLayout = await resolvePersonalWorkerGitLayout(
        repoRoot,
        allowedRoots,
        deadline,
      );
      if (
        query.operation === 'diffFile' &&
        !(await diffFileIdentity(repoRoot, query.path))
      ) {
        return envelopeError(clientVersion, 'invalid_request');
      }

      const readerFn = options.read ?? readWorkspaceGit;
      let gitResult: Record<string, unknown>;
      try {
        if (beforeLayout.kind === 'linked-worktree') {
          await scanPersonalWorkerGitConfig(beforeLayout, deadline, undefined, {
            worktreeFilesOnly: true,
            allowNeutralizedCommonWorktreeKeys: true,
          });
        }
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
      const afterLayout = await resolvePersonalWorkerGitLayout(
        repoRoot,
        allowedRoots,
        deadline,
      );
      requireValid(afterLayout.identity === beforeLayout.identity);
      if (query.operation === 'diffFile') {
        requireValid(await diffFileIdentity(repoRoot, query.path));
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
      if (code === 'workspace_git_unavailable' || isTransientFsCode(code)) {
        return envelopeError(clientVersion, 'workspace_git_unavailable');
      }
      return envelopeError(clientVersion, 'workspace_git_scope_invalid');
    }
  } finally {
    activeReads -= 1;
  }
}
