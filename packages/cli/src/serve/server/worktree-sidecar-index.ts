/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import {
  readWorktreeSessionStrict,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';

const SIDECAR_SUFFIX = '.worktree.json';

export const PERMANENT_SIDECAR_CORRUPTION_REASONS = new Set([
  'invalid sidecar JSON',
  'invalid sidecar contents',
  'unsafe sidecar size or identity',
]);

export function canonicalPath(candidate: string): string {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
}

export interface WorktreeSidecarIndexEntry {
  resolvedPath: string;
  entry: string;
  session: WorktreeSession;
}

export interface WorktreeSidecarIndex {
  scannedDirs: ReadonlySet<string>;
  scanErrors: ReadonlyMap<string, string>;
  invalidFiles: ReadonlyMap<string, { filePath: string; dir: string }>;
  byLockKey: ReadonlyMap<string, WorktreeSidecarIndexEntry[]>;
  referencedArchiveKeys: ReadonlySet<string>;
}

/**
 * Single-pass O(S) sidecar index across active and archived chat directories,
 * allowing retention candidate screening to check sibling ownership in O(1)
 * per candidate instead of re-reading every historical `.worktree.json` O(E*S)
 * times per sweep. Final deletion still runs an unindexed fresh disk scan.
 */
export async function buildWorktreeSidecarIndex(
  directories: readonly string[],
): Promise<WorktreeSidecarIndex> {
  const scannedDirs = new Set<string>();
  const scanErrors = new Map<string, string>();
  const invalidFiles = new Map<string, { filePath: string; dir: string }>();
  const byLockKey = new Map<string, WorktreeSidecarIndexEntry[]>();
  const referencedArchiveKeys = new Set<string>();

  for (const rawDir of directories) {
    const dir = path.resolve(rawDir);
    if (scannedDirs.has(dir)) continue;
    scannedDirs.add(dir);
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      scanErrors.set(
        dir,
        `sidecar scan failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(SIDECAR_SUFFIX)) continue;
      const filePath = path.join(dir, entry);
      const resolvedPath = path.resolve(filePath);
      const other = await readWorktreeSessionStrict(filePath);
      if (other.state === 'missing') continue;
      if (other.state === 'invalid') {
        invalidFiles.set(resolvedPath, { filePath, dir });
        continue;
      }
      if (other.session.worktreeRemoved?.archiveKey) {
        referencedArchiveKeys.add(other.session.worktreeRemoved.archiveKey);
      }
      const lockKey = canonicalPath(other.session.worktreePath);
      let bucket = byLockKey.get(lockKey);
      if (!bucket) {
        bucket = [];
        byLockKey.set(lockKey, bucket);
      }
      bucket.push({ resolvedPath, entry, session: other.session });
    }
  }

  return {
    scannedDirs,
    scanErrors,
    invalidFiles,
    byLockKey,
    referencedArchiveKeys,
  };
}
