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

function generationPath(activeTranscript: string): string {
  return `${activeTranscript}.archive-generation`;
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

/** Publish a synced replacement under the shared transcript's archive lock. */
export function replaceSessionForWorkspaceMove(
  transcript: string,
  replacement: string,
  runtimeStatus: string,
): void {
  advanceSessionArchiveGeneration(transcript);
  if (!fs.existsSync(runtimeStatus)) {
    fs.renameSync(replacement, transcript);
    return;
  }

  // A legacy /cd session can depend on runtime status for ownership. Keep
  // both originals until publication succeeds, then retire that fallback.
  const backup = `${replacement}.original`;
  fs.linkSync(transcript, backup);
  try {
    fs.renameSync(replacement, transcript);
  } catch (error) {
    fs.unlinkSync(backup);
    throw error;
  }
  try {
    fs.rmSync(runtimeStatus, { force: true });
  } catch (error) {
    fs.renameSync(backup, transcript);
    throw error;
  }
  try {
    fs.unlinkSync(backup);
  } catch (error) {
    debugLogger.warn(
      `Failed to remove session move backup ${backup}: ${error}`,
    );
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
