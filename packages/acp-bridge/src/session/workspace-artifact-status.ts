/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  hasVerifiableInode,
  isSameFileIdentity,
  isUnverifiableIdentityError,
  openNoFollow,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import {
  WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
  WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import type { DaemonSessionArtifactStatus } from './sessionArtifacts.js';

const MAX_WORKSPACE_HASH_BYTES = 100 * 1024 * 1024;

export interface WorkspaceStatusExpected {
  sizeBytes?: number;
  mtimeMs?: string | number | boolean | null;
  sha256?: string | number | boolean | null;
}

export async function getWorkspaceStatus(
  workspacePath: string,
  realWorkspaceCwd: Promise<string>,
  expected: WorkspaceStatusExpected | undefined,
  options: { hashContent: boolean; rejectSymlinks: boolean },
): Promise<{
  status: DaemonSessionArtifactStatus;
  sizeBytes?: number;
  sha256?: string;
  mtimeMs?: number;
  escaped?: boolean;
}> {
  const realWorkspace = await realWorkspaceCwd;
  const absolutePath = path.resolve(realWorkspace, workspacePath);
  try {
    const realPath = await fs.realpath(absolutePath);
    const relative = path.relative(realWorkspace, realPath);
    if (!relative || isOutsidePath(relative)) {
      return { status: 'missing', escaped: true };
    }
    if (options.rejectSymlinks && realPath !== absolutePath) {
      return { status: 'missing' };
    }
    // Identity is compared on bigint stats: NTFS file ids are 64-bit and the
    // Number spelling loses precision above 2^53, so two files created close
    // together can round to the SAME numeric ino and defeat the swap check.
    const preOpenStat = await fs.lstat(realPath, { bigint: true });
    // Where O_NOFOLLOW does not exist (Windows) the helper compensates
    // with an lstat/open/fstat identity check instead of collapsing to a
    // plain open that follows symlinks (#8227).
    const handle = await openNoFollow(realPath);
    try {
      const handleStat = await handle.stat({ bigint: true });
      if (!isSameFileIdentity(preOpenStat, handleStat)) {
        // An inode-0 volume cannot prove identity either way; fail closed
        // like a missing artifact without flagging an unobserved escape,
        // matching the isUnverifiableIdentityError branch below.
        if (
          !hasVerifiableInode(preOpenStat.ino) ||
          !hasVerifiableInode(handleStat.ino)
        ) {
          return { status: 'missing' };
        }
        return { status: 'missing', escaped: true };
      }
      // The identity fstat cannot be reused here: bigint stats return BigInt
      // fields and truncate mtimeMs, breaking the Number comparisons below.
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error('path is not a regular file');
      }
      const expectedMtimeMs =
        typeof expected?.mtimeMs === 'number' ? expected.mtimeMs : undefined;
      const expectedSha256 =
        typeof expected?.sha256 === 'string' ? expected.sha256 : undefined;
      const unchanged =
        expected?.sizeBytes === stat.size && expectedMtimeMs === stat.mtimeMs;
      const sizeChanged =
        expected?.sizeBytes !== undefined && expected.sizeBytes !== stat.size;
      if (sizeChanged) {
        return {
          status: 'changed',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
      if (unchanged) {
        return {
          status: 'available',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
      if (stat.size > MAX_WORKSPACE_HASH_BYTES) {
        return {
          status: expectedSha256 ? 'changed' : 'available',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
      if (!options.hashContent) {
        return {
          status: expectedSha256 ? 'changed' : 'available',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
      const sha256 = await hashFile(handle);
      if (expectedSha256 && sha256 !== expectedSha256) {
        return {
          status: 'changed',
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          sha256,
        };
      }
      return {
        status: 'available',
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        sha256,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isNoFollowSymlinkError(error)) {
      return { status: 'missing', escaped: true };
    }
    if (isUnverifiableIdentityError(error)) {
      // inode-0 volume: the file could not be proven identical to the one
      // the pre-open check saw. Fail closed like a missing artifact, but
      // do NOT flag a symlink escape we did not observe — the path passed
      // the containment check above (#8227 follow-up).
      return { status: 'missing' };
    }
    if (!isNotFoundError(error)) {
      throw error;
    }
    if (await danglingSymlinkEscapesWorkspace(absolutePath, realWorkspace)) {
      return { status: 'missing', escaped: true };
    }
    return { status: 'missing' };
  }
}

export function withWorkspaceContentHashMetadata(
  metadata: Record<string, string | number | boolean | null> | undefined,
  workspaceStatus:
    | {
        status: DaemonSessionArtifactStatus;
        sha256?: string;
        mtimeMs?: number;
        sizeBytes?: number;
      }
    | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (
    workspaceStatus?.status !== 'available' ||
    (workspaceStatus.sha256 === undefined &&
      workspaceStatus.sizeBytes === undefined)
  ) {
    return metadata;
  }
  // The recorded size is the only baseline left when the file was too large to
  // hash, so it must be stored even without a sha256.
  const next = {
    ...(metadata ?? {}),
    ...(workspaceStatus.sha256
      ? { [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: workspaceStatus.sha256 }
      : {}),
    ...(workspaceStatus.mtimeMs !== undefined
      ? { [WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY]: workspaceStatus.mtimeMs }
      : {}),
    ...(workspaceStatus.sizeBytes !== undefined
      ? {
          [WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY]:
            workspaceStatus.sizeBytes,
        }
      : {}),
  };
  return next;
}

async function hashFile(handle: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of handle.createReadStream({ start: 0 })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

async function danglingSymlinkEscapesWorkspace(
  absolutePath: string,
  realWorkspace: string,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(absolutePath);
    if (!stat.isSymbolicLink()) {
      return false;
    }
    const target = await fs.readlink(absolutePath);
    const parent = await fs.realpath(path.dirname(absolutePath));
    const targetPath = path.resolve(parent, target);
    return isOutsidePath(path.relative(realWorkspace, targetPath));
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

function isNoFollowSymlinkError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  return (error as { code?: unknown }).code === 'ELOOP';
}

export function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function isOutsidePath(relative: string): boolean {
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}
