/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  SessionTranscriptChangedError,
  SessionWriterLostError,
} from './session-writer-lease.js';

interface ArchiveWriteLock {
  assertHeld(): void;
  release(): Promise<void>;
}

const ARCHIVE_LOCK_STALE_MS = 60_000;
const debugLogger = createDebugLogger('SESSION_ARCHIVE_WRITE_FENCE');

export function sessionArchiveGenerationPath(activeTranscript: string): string {
  return `${activeTranscript}.archive-generation`;
}

function generationPath(activeTranscript: string): string {
  return sessionArchiveGenerationPath(activeTranscript);
}

function lockOptions(onCompromised: () => void): lockfile.LockOptions {
  return { realpath: false, stale: ARCHIVE_LOCK_STALE_MS, onCompromised };
}

/**
 * Short storage mutation lock, not an exclusive lifetime writer lease.
 * Legacy recorders and archive maintenance keep their existing independent
 * ownership rules, but must agree about when the active pathname can move.
 */
export async function acquireSessionArchiveWriteLock(
  activeTranscript: string,
  { retryContention = false } = {},
): Promise<ArchiveWriteLock> {
  let compromised = false;
  const options = {
    ...lockOptions(() => {
      compromised = true;
    }),
    retries: { retries: 8, factor: 2, minTimeout: 5, maxTimeout: 100 },
  };
  const lockPath = generationPath(activeTranscript);
  // proper-lockfile can round a new lock's mtime up when probing precision.
  const deadline = performance.now() + ARCHIVE_LOCK_STALE_MS + 2_000;
  let release: () => Promise<void>;
  for (;;) {
    try {
      release = await lockfile.lock(lockPath, options);
      break;
    } catch (error) {
      if (
        !retryContention ||
        (error as NodeJS.ErrnoException).code !== 'ELOCKED' ||
        performance.now() >= deadline
      ) {
        throw error;
      }
    }
  }
  return {
    assertHeld() {
      if (compromised) throw new SessionWriterLostError();
    },
    async release() {
      // A compromised lock is already released by proper-lockfile.
      if (!compromised) await release().catch(() => {});
    },
  };
}

/** For the existing synchronous empty-file initialization and title seed. */
export function withSessionArchiveWriteLockSync<T>(
  activeTranscript: string,
  mutate: () => T,
): T {
  const release = lockfile.lockSync(
    generationPath(activeTranscript),
    lockOptions(() => {}),
  );
  try {
    return mutate();
  } finally {
    release();
  }
}

export function readSessionArchiveGeneration(
  activeTranscript: string,
): string | undefined {
  try {
    return fs.readFileSync(generationPath(activeTranscript), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

export interface SessionArchiveReadIdentity {
  readonly generation: string | undefined;
  readonly dev: number;
  readonly ino: number;
}

export function readSessionArchiveReadIdentity(
  activeTranscript: string,
  throwOnNonEnoentError = false,
): SessionArchiveReadIdentity | undefined {
  let stats: fs.Stats | undefined;
  try {
    stats = fs.statSync(activeTranscript, { throwIfNoEntry: false });
  } catch (error) {
    if (
      throwOnNonEnoentError &&
      (error as NodeJS.ErrnoException).code !== 'ENOENT'
    ) {
      throw error;
    }
    debugLogger.error('Error reading session file:', error);
    return undefined;
  }
  if (!stats?.isFile()) return undefined;
  return {
    generation: readSessionArchiveGeneration(activeTranscript),
    dev: stats.dev,
    ino: stats.ino,
  };
}

export function assertSessionArchiveReadIdentity(
  activeTranscript: string,
  expected: SessionArchiveReadIdentity,
  throwOnNonEnoentError = false,
): void {
  const current = readSessionArchiveReadIdentity(
    activeTranscript,
    throwOnNonEnoentError,
  );
  if (
    current?.generation !== expected.generation ||
    current?.dev !== expected.dev ||
    current?.ino !== expected.ino
  ) {
    throw new SessionTranscriptChangedError();
  }
}

/**
 * Publish a new epoch before moving/removing either copy. An old recorder
 * must remain fenced after unarchive brings the same inode back, or after
 * deletion removes the archived copy. A failed move may revoke old writers
 * but cannot restore their authority accidentally.
 */
export function advanceSessionArchiveGeneration(
  activeTranscript: string,
): void {
  atomicWriteFileSync(generationPath(activeTranscript), randomUUID(), {
    mode: 0o600,
    noFollow: true,
  });
}

/** Publish synced replacements under the group's shared archive locks. */
export function replaceSessionsForWorkspaceMove(
  moves: ReadonlyArray<{
    sourcePath: string;
    tempPath: string;
    runtimeStatus: string;
    targetPublished?: boolean;
    worktreeSidecar?: { targetPath: string; stagedPath?: string };
  }>,
  assertCleanupOwned: () => void,
): void {
  const backups = new Map<string, string>();
  const sidecarBackups = new Map<
    string,
    { backup?: string; installed: boolean }
  >();
  const withBackup = (file: string, backup: string, apply: () => void) => {
    fs.linkSync(file, backup);
    try {
      apply();
    } catch (error) {
      fs.unlinkSync(backup);
      throw error;
    }
    backups.set(file, backup);
  };
  const applySidecar = (sidecar: {
    targetPath: string;
    stagedPath?: string;
  }): void => {
    const backup = `${sidecar.targetPath}.move-${randomUUID()}.original`;
    let hasBackup = false;
    try {
      fs.linkSync(sidecar.targetPath, backup);
      hasBackup = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const record = sidecarBackups.get(sidecar.targetPath) ?? {
      installed: false,
    };
    if (hasBackup) record.backup = backup;
    sidecarBackups.set(sidecar.targetPath, record);
    if (sidecar.stagedPath) {
      fs.renameSync(sidecar.stagedPath, sidecar.targetPath);
      record.installed = true;
    } else if (hasBackup) {
      fs.unlinkSync(sidecar.targetPath);
      record.installed = true;
    }
  };
  try {
    for (const [index, move] of moves.entries()) {
      const { sourcePath, tempPath, runtimeStatus } = move;
      if (move.worktreeSidecar) applySidecar(move.worktreeSidecar);
      advanceSessionArchiveGeneration(sourcePath);
      const last = index === moves.length - 1;
      const hasStatus = fs.existsSync(runtimeStatus);
      const replace = () => {
        fs.renameSync(tempPath, sourcePath);
        move.targetPublished = true;
      };
      if (last && !hasStatus) {
        replace();
        break;
      }
      withBackup(sourcePath, `${tempPath}.original`, replace);
      // Legacy /cd sessions can depend on this file for ownership. Keep it
      // recoverable until the last member has been published.
      if (hasStatus) {
        const clear = () => fs.rmSync(runtimeStatus, { force: true });
        if (last) clear();
        else withBackup(runtimeStatus, `${tempPath}.runtime`, clear);
      }
    }
  } catch (error) {
    assertCleanupOwned();
    for (const move of [...moves].reverse()) {
      const { sourcePath, runtimeStatus, worktreeSidecar } = move;
      const original = backups.get(sourcePath);
      let restoredTranscript = !move.targetPublished;
      if (original) {
        try {
          // If the old owner cannot be restored, leave the published copy
          // readable in the target and keep both originals for recovery.
          const status = backups.get(runtimeStatus);
          if (status) fs.renameSync(status, runtimeStatus);
          fs.renameSync(original, sourcePath);
          move.targetPublished = false;
          restoredTranscript = true;
        } catch (rollbackError) {
          debugLogger.warn(
            `Failed to restore ${sourcePath} from ${original}: ${rollbackError}`,
          );
        }
      }
      if (worktreeSidecar && restoredTranscript) {
        const record = sidecarBackups.get(worktreeSidecar.targetPath);
        if (record) {
          try {
            if (record.backup) {
              fs.renameSync(record.backup, worktreeSidecar.targetPath);
              record.backup = undefined;
            } else if (record.installed) {
              fs.rmSync(worktreeSidecar.targetPath, { force: true });
              record.installed = false;
            }
          } catch (sidecarRollbackError) {
            debugLogger.warn(
              `Failed to restore worktree sidecar ${worktreeSidecar.targetPath}: ${sidecarRollbackError}`,
            );
          }
        }
      }
    }
    for (const move of moves) {
      const staged = move.worktreeSidecar?.stagedPath;
      if (!staged) continue;
      try {
        fs.rmSync(staged, { force: true });
      } catch (cleanupError) {
        debugLogger.warn(
          `Failed to remove staged worktree sidecar ${staged}: ${cleanupError}`,
        );
      }
    }
    throw error;
  }
  for (const backup of backups.values()) {
    try {
      fs.unlinkSync(backup);
    } catch (error) {
      debugLogger.warn(
        `Failed to remove session move backup ${backup}: ${error}`,
      );
    }
  }
  for (const record of sidecarBackups.values()) {
    if (!record.backup) continue;
    try {
      fs.unlinkSync(record.backup);
    } catch (error) {
      debugLogger.warn(
        `Failed to remove worktree sidecar backup ${record.backup}: ${error}`,
      );
    }
  }
}

export function assertSessionArchiveGeneration(
  activeTranscript: string,
  generation: string | undefined,
  readIdentity?: SessionArchiveReadIdentity,
): void {
  if (readIdentity) {
    assertSessionArchiveReadIdentity(activeTranscript, readIdentity);
  } else if (readSessionArchiveGeneration(activeTranscript) !== generation) {
    throw new SessionTranscriptChangedError();
  }
  // Also fence snapshots archived before generations were introduced.
  try {
    fs.statSync(
      path.join(
        path.dirname(activeTranscript),
        'archive',
        path.basename(activeTranscript),
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new SessionTranscriptChangedError();
}
