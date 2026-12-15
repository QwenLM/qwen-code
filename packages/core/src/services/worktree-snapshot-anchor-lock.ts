/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { runGit } from '../utils/git-branches.js';
import { NO_EXEC_CONFIG } from '../utils/gitUtils.js';

// Snapshot refs are shared by linked worktrees of one repository. Key by the
// common Git directory, not the checkout path. This coordinates operations
// within this process; it is not a cross-daemon filesystem lock.
const anchorOperationTails = new Map<string, Promise<void>>();

export async function worktreeSnapshotAnchorKey(
  repoDir: string,
): Promise<string> {
  const commonDir = (
    await runGit(repoDir, [...NO_EXEC_CONFIG, 'rev-parse', '--git-common-dir'])
  ).trim();
  return fs.realpath(path.resolve(repoDir, commonDir));
}

export function isNonGitSnapshotAnchorError(error: unknown): boolean {
  return String((error as { stderr?: unknown }).stderr ?? '').includes(
    'not a git repository',
  );
}

export function isMissingSnapshotGitBackend(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    syscall?: unknown;
    path?: unknown;
  };
  const executable =
    typeof candidate.path === 'string' ? path.basename(candidate.path) : 'git';
  return (
    candidate.code === 'ENOENT' &&
    typeof candidate.syscall === 'string' &&
    candidate.syscall.startsWith('spawn') &&
    (executable === 'git' || executable === 'git.exe')
  );
}

const SNAPSHOT_ANCHOR_INFRASTRUCTURE_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EAGAIN',
  'ENOMEM',
  'ETIMEDOUT',
]);

export function isInfrastructureSnapshotAnchorError(error: unknown): boolean {
  const candidate = error as { killed?: unknown; code?: unknown };
  return (
    candidate.killed === true ||
    (typeof candidate.code === 'string' &&
      SNAPSHOT_ANCHOR_INFRASTRUCTURE_CODES.has(candidate.code))
  );
}

// spawn ENOENT conflates a deleted cwd with a missing Git executable.
export async function isMissingSnapshotWorkspace(
  repoDir: string,
): Promise<boolean> {
  try {
    await fs.stat(repoDir);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

export async function withWorktreeSnapshotAnchorOp<T>(
  repoDir: string,
  operation: (repoCommonDir?: string) => Promise<T>,
): Promise<T> {
  let key: string;
  try {
    key = await worktreeSnapshotAnchorKey(repoDir);
  } catch (error) {
    if (
      isNonGitSnapshotAnchorError(error) ||
      isMissingSnapshotGitBackend(error)
    ) {
      await isMissingSnapshotWorkspace(repoDir);
      // A non-Git workspace cannot hold a snapshot ref. Archive moves and
      // ordinary session deletion must still work without creating a warning.
      return operation();
    }
    if (!isInfrastructureSnapshotAnchorError(error)) {
      // A repository Git cannot resolve cannot hold a snapshot ref either.
      return operation();
    }
    throw error;
  }
  const previous = anchorOperationTails.get(key);
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const tail = (previous ?? Promise.resolve()).then(() => gate);
  anchorOperationTails.set(key, tail);
  if (previous) await previous;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseGate();
    if (anchorOperationTails.get(key) === tail) {
      anchorOperationTails.delete(key);
    }
  };
  try {
    return await operation(key);
  } finally {
    release();
  }
}
