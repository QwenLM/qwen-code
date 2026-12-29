/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  readFile,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname } from 'node:path';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('HOUSEKEEPING');

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const STALE_LOCK_MS = 60 * 60 * 1000;

export interface ThrottledOnceOptions {
  // mtime-bearing file: if its mtime is within minIntervalMs, skip.
  markerPath: string;
  // O_EXCL lock file (typically markerPath + '.lock').
  lockPath: string;
  // Skip if marker was touched in the last this many ms. Default 24h.
  minIntervalMs?: number;
  // Take over a lockfile older than this. Default 1h.
  staleLockMs?: number;
  // Tag for debug logs.
  name: string;
}

export type ThrottledOnceResult =
  | { status: 'completed' }
  | { status: 'fresh'; retryAfterMs: number }
  | { status: 'locked' }
  | { status: 'incomplete' };

// Run task at most once per minIntervalMs per machine across concurrent
// processes. Cooperative: no waiting, no retries — losers return immediately.
// Returns why the task completed or skipped so persistent schedulers can
// retry at the right cadence without guessing from one boolean.
export async function runThrottledOnce(
  opts: ThrottledOnceOptions,
  task: () => Promise<void | false>,
): Promise<ThrottledOnceResult> {
  const minIntervalMs = opts.minIntervalMs ?? ONE_DAY_MS;
  const staleLockMs = opts.staleLockMs ?? STALE_LOCK_MS;

  // First-ever housekeeping pass may run before ~/.qwen/ exists. mode 0o700
  // matches the rest of the codebase's convention for ~/.qwen/ subdirs
  // (e.g., file-token-storage.ts, sharedTokenManager.ts) so a slow main-app
  // initialization doesn't get races us into creating a world-readable dir.
  //
  // Deliberately NOT recursive. On a bind mount whose source directory was
  // deleted underneath us, the mountpoint still stats as a directory while
  // creating entries inside it fails with ENOENT. Node's recursive mkdir reads
  // that ENOENT as "parent is missing", creates the parent (EEXIST), confirms
  // it is a directory, retries the leaf, gets ENOENT again — forever. The
  // returned promise never settles, so the `.catch` below never runs and this
  // `await` wedges the whole housekeeping chain for the life of the process.
  // CI hit exactly that: orphaned e2e sandbox containers whose workspace had
  // already been cleaned up each burned a core on ~2.5k failing mkdir/s.
  //
  // One level is all this needs: every caller puts lockPath directly in the
  // global qwen dir, whose own parent is $HOME.
  await mkdir(dirname(opts.lockPath), { mode: 0o700 }).catch(() => {});

  const firstFreshForMs = await markerFreshForMs(
    opts.markerPath,
    minIntervalMs,
    opts.name,
  );
  if (firstFreshForMs !== undefined) {
    return { status: 'fresh', retryAfterMs: firstFreshForMs };
  }

  const ownerToken = randomUUID();
  let acquired = await tryAcquire(opts.lockPath, ownerToken);
  if (!acquired) {
    // Possibly stale from crashed process — check age and take over.
    // There is a tiny race between `unlink` and the second `tryAcquire`
    // where another process can grab the lock; this is intentional
    // best-effort semantics — losers just skip and retry next cycle.
    let shouldRetryAcquire = false;
    try {
      const s = await stat(opts.lockPath);
      const age = Date.now() - s.mtimeMs;
      if (Math.abs(age) > staleLockMs) {
        await unlink(opts.lockPath).catch(() => {});
        shouldRetryAcquire = true;
      }
    } catch {
      // Lock vanished between checks — try once more.
      shouldRetryAcquire = true;
    }
    if (shouldRetryAcquire) {
      acquired = await tryAcquire(opts.lockPath, ownerToken);
    }
    if (!acquired) {
      debugLogger.debug(`${opts.name}: skipping, lock held`);
      return { status: 'locked' };
    }
  }

  try {
    // Re-check marker AFTER acquiring the lock. Closes the TOCTOU window
    // where another process completed the work between our initial mtime
    // check and our lock acquisition. One extra `stat` per run; cheap.
    const secondFreshForMs = await markerFreshForMs(
      opts.markerPath,
      minIntervalMs,
      opts.name,
    );
    if (secondFreshForMs !== undefined) {
      return { status: 'fresh', retryAfterMs: secondFreshForMs };
    }

    let taskCompleted = false;
    try {
      taskCompleted = (await task()) !== false;
    } finally {
      // Persist the marker only after successful task completion. Marker
      // write failure is treated as benign: cleanup already ran, and the
      // worst outcome of a missing marker is that the next process re-runs
      // the (idempotent) task. Logging at debug level keeps it from
      // masquerading as a task failure in scheduler.ts's runPass log.
      if (taskCompleted) {
        try {
          await writeFile(opts.markerPath, new Date().toISOString());
        } catch (err) {
          debugLogger.debug(
            `${opts.name}: marker write failed (cleanup succeeded)`,
            err,
          );
        }
      }
    }
    return { status: taskCompleted ? 'completed' : 'incomplete' };
  } finally {
    // Only remove the lock if it still carries our token: if a slow run was
    // taken over as stale by a successor, an unconditional unlink would delete
    // the successor's lock.
    const currentToken = await readFile(opts.lockPath, 'utf8').catch(
      () => undefined,
    );
    if (currentToken === ownerToken) {
      await unlink(opts.lockPath).catch(() => {
        debugLogger.debug(`${opts.name}: lock unlink failed (harmless)`);
      });
    }
  }
}

async function markerFreshForMs(
  markerPath: string,
  minIntervalMs: number,
  name: string,
): Promise<number | undefined> {
  try {
    const s = await stat(markerPath);
    const age = Date.now() - s.mtimeMs;
    if (age < 0 && -age > minIntervalMs) return undefined;
    const effectiveAge = Math.max(age, 0);
    if (effectiveAge < minIntervalMs) {
      debugLogger.debug(`${name}: skipping, ran ${age}ms ago`);
      return minIntervalMs - effectiveAge;
    }
  } catch {
    // marker missing — treat as not fresh.
  }
  return undefined;
}

async function tryAcquire(
  lockPath: string,
  ownerToken: string,
): Promise<boolean> {
  let fh;
  try {
    fh = await open(lockPath, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') {
      return false;
    }
    throw e;
  }
  let closed = false;
  try {
    await fh.writeFile(ownerToken, 'utf8');
    closed = true;
    await fh.close();
  } catch (e) {
    if (!closed) {
      await fh.close().catch(() => {});
    }
    await unlink(lockPath).catch(() => {});
    throw e;
  }
  return true;
}
