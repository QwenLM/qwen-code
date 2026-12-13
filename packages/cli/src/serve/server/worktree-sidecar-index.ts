/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import {
  readWorktreeSession,
  readWorktreeSessionStrict,
  type StrictWorktreeSession,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';

const SIDECAR_SUFFIX = '.worktree.json';

export const PERMANENT_SIDECAR_CORRUPTION_REASONS = new Set([
  'invalid sidecar JSON',
  'invalid sidecar contents',
  'unsafe sidecar size or identity',
]);

/**
 * Sidecar read for daemon decisions that must not fail on a benign crash
 * residue. `createWorktreeSession` publishes by link-then-unlink, so a crash
 * between the two leaves a complete, fsync'd record at nlink === 2 that the
 * strict reader reports as `unsafe sidecar file type`. Transient states are
 * retried first (an in-flight publish window resolves on its own); a residue
 * that survives the retries is read through the lenient reader, which still
 * lstats the path and refuses symlinks and non-regular files itself, so the
 * unsafe-type rejection is preserved for every genuinely unsafe shape.
 */
export async function readSidecarForDaemonDecision(
  sidecarPath: string,
): Promise<StrictWorktreeSession> {
  let record = await readWorktreeSessionStrict(sidecarPath);
  for (const delayMs of [5, 10, 20]) {
    if (
      record.state !== 'invalid' ||
      PERMANENT_SIDECAR_CORRUPTION_REASONS.has(record.reason)
    ) {
      return record;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    record = await readWorktreeSessionStrict(sidecarPath);
  }
  if (
    record.state !== 'invalid' ||
    record.reason !== 'unsafe sidecar file type'
  ) {
    return record;
  }
  let invalid = false;
  let session: WorktreeSession | null;
  try {
    session = await readWorktreeSession(sidecarPath, {
      onInvalid: () => {
        invalid = true;
      },
    });
  } catch (error) {
    // The strict reader never throws, and callers screen its `invalid` state
    // instead of catching. Keep that contract: the lenient reader's I/O and
    // inconclusive-identity throws stay a named invalid record.
    return {
      state: 'invalid',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (session) return { state: 'valid', session };
  return invalid ? record : { state: 'missing' };
}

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
      const other = await readSidecarForDaemonDecision(filePath);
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
