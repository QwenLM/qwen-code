/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  extractWorktreeFromPath,
  InvalidWorktreeRootError,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';

const GIT_POINTER_MAX_BYTES = 8192;
const WORKTREE_GITDIR_RE = /(?:^|[\\/])worktrees[\\/][^\\/]+$/;
const SUBMODULE_GITDIR_RE = /(?:^|[\\/])modules[\\/][^\\/]+$/;

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function realOrResolved(target: string): string {
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const trailing: string[] = [];
  let cursor = resolved;
  for (;;) {
    const parent = dirname(cursor);
    if (parent === cursor) return resolved;
    trailing.push(basename(cursor));
    cursor = parent;
    try {
      return join(realpathSync(cursor), ...trailing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function readPointerFile(file: string): string | null {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > GIT_POINTER_MAX_BYTES) return null;
  return readFileSync(file, 'utf8').trim();
}

function readGitdirValue(file: string): string | null {
  const raw = readPointerFile(file);
  if (!raw) return null;
  return /^gitdir:\s*(.+)\s*$/m.exec(raw)?.[1]?.trim() ?? null;
}

function resolveCommonGitDir(checkout: string): string | null {
  const gitEntry = join(checkout, '.git');
  let stat;
  try {
    stat = lstatSync(gitEntry);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  if (stat.isDirectory()) return realOrResolved(gitEntry);
  if (!stat.isFile()) return null;
  const gitdir = readGitdirValue(gitEntry);
  if (!gitdir) return null;
  const gitDirPath = resolve(checkout, gitdir);
  try {
    if (!lstatSync(gitDirPath).isDirectory()) return null;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  const commonRaw = readPointerFile(join(gitDirPath, 'commondir'));
  if (!commonRaw) return realOrResolved(gitDirPath);
  const commonDir = resolve(gitDirPath, commonRaw);
  try {
    return realpathSync(commonDir);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

function isWithinDirectory(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function adminWorktreeContainsCwd(
  commonDir: string,
  recordedCwd: string,
): boolean {
  const adminDir = join(commonDir, 'worktrees');
  let entries;
  try {
    entries = readdirSync(adminDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  const recorded = realOrResolved(recordedCwd);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const entryDir = join(adminDir, entry.name);
    try {
      if (!lstatSync(entryDir).isDirectory()) continue;
    } catch (error) {
      if (isMissingPathError(error)) continue;
      throw error;
    }
    const raw = readPointerFile(join(entryDir, 'gitdir'));
    if (!raw) continue;
    const gitLink = resolve(realOrResolved(entryDir), raw);
    const worktreeDir = realOrResolved(dirname(gitLink));
    if (isWithinDirectory(recorded, worktreeDir)) return true;
  }
  return false;
}

export interface RecordedCwdWorktreeClassification {
  recordedInWorktree: boolean;
  invalidWorktreeRoot: boolean;
}

export function classifyRecordedSubSessionCwd(
  recordedCwd: string,
  boundWorkspace: string,
  worktreeRoot?: string,
): RecordedCwdWorktreeClassification {
  const resolvedBound = resolve(boundWorkspace);
  const resolvedRecorded = resolve(recordedCwd);
  if (resolvedRecorded === resolvedBound) {
    return { recordedInWorktree: false, invalidWorktreeRoot: false };
  }
  let recordedInWorktree = false;
  let invalidWorktreeRoot = false;
  try {
    let anchoredWorktreePath: string | undefined;
    try {
      anchoredWorktreePath = extractWorktreeFromPath(
        recordedCwd,
        worktreeRoot,
        boundWorkspace,
      )?.worktreePath;
    } catch (error) {
      if (!(error instanceof InvalidWorktreeRootError)) throw error;
      invalidWorktreeRoot = true;
    }
    if (!anchoredWorktreePath) {
      anchoredWorktreePath = extractWorktreeFromPath(
        recordedCwd,
        undefined,
        boundWorkspace,
      )?.worktreePath;
    }
    let unanchoredWorktreePath: string | undefined;
    if (!anchoredWorktreePath && !invalidWorktreeRoot) {
      try {
        unanchoredWorktreePath = extractWorktreeFromPath(
          recordedCwd,
          worktreeRoot,
        )?.worktreePath;
      } catch (error) {
        if (!(error instanceof InvalidWorktreeRootError)) throw error;
        invalidWorktreeRoot = true;
      }
    }
    const boundCommonDir = resolveCommonGitDir(boundWorkspace);
    let recordedInSubmodule = false;
    let foreignLinkedWorktree = false;
    let gitWorktreePath: string | undefined;
    if (!anchoredWorktreePath) {
      let cursor = resolvedRecorded;
      while (true) {
        try {
          const gitEntry = join(cursor, '.git');
          if (lstatSync(gitEntry).isFile()) {
            const gitdir = readGitdirValue(gitEntry);
            if (gitdir && WORKTREE_GITDIR_RE.test(gitdir)) {
              const candidateCommonDir = resolveCommonGitDir(cursor);
              const isForeignRepository =
                candidateCommonDir !== null &&
                (boundCommonDir === null ||
                  resolve(candidateCommonDir) !== resolve(boundCommonDir));
              if (isForeignRepository) {
                foreignLinkedWorktree = true;
              } else {
                gitWorktreePath = cursor;
                break;
              }
            } else if (gitdir && SUBMODULE_GITDIR_RE.test(gitdir)) {
              recordedInSubmodule = true;
              break;
            }
          }
        } catch (error) {
          if (!isMissingPathError(error)) throw error;
        }
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
    const worktreePath =
      anchoredWorktreePath ??
      gitWorktreePath ??
      (foreignLinkedWorktree ? undefined : unanchoredWorktreePath);
    if (worktreePath) {
      const resolvedWorktree = resolve(worktreePath);
      const rel = relative(resolvedWorktree, resolvedBound);
      const boundInsideWorktree =
        rel === '' ||
        (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
      recordedInWorktree =
        resolvedWorktree !== resolvedBound && !boundInsideWorktree;
    } else if (!recordedInSubmodule && !foreignLinkedWorktree) {
      if (invalidWorktreeRoot) {
        recordedInWorktree = true;
      } else if (
        boundCommonDir &&
        adminWorktreeContainsCwd(boundCommonDir, recordedCwd)
      ) {
        recordedInWorktree = true;
      }
    }
  } catch {
    recordedInWorktree = true;
  }
  return { recordedInWorktree, invalidWorktreeRoot };
}
