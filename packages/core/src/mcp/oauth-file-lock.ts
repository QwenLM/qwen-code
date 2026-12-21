/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrnoCode, getErrorMessage } from '../utils/errors.js';

const debugLogger = createDebugLogger('MCP_OAUTH_LOCK');

export const DEFAULT_STALE_LOCK_MS = 30_000;
export const DEFAULT_LOCK_WAIT_MS = 15_000;

const MIN_RETRY_DELAY_MS = 20;
const MAX_RETRY_DELAY_MS = 150;
const DEAD_PID_GRACE_MS = 200;
// The reclaim gate has no heartbeat, so it must expire well inside a waiter's
// budget; inheriting the lock TTL would block crash recovery for that whole TTL.
const MAX_RECLAIM_GATE_MS = 1_000;
const RELEASE_UNLINK_ATTEMPTS = 3;
const RETRYABLE_UNLINK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

let ownerSequence = 0;

interface LockMetadata {
  ownerId: string;
  pid: number;
  hostname: string;
  createdAt: number;
}

/**
 * 'unknown' means the check could not be completed (transient EMFILE/EIO/…).
 * It must never be treated as a lost lock, or a single filesystem hiccup would
 * stop the holder's liveness refresh and let a contender reclaim a live lock.
 */
type OwnershipState =
  | 'owned'
  | 'owned-inode-only'
  | 'missing'
  | 'changed'
  | 'unknown';

export class McpOAuthLockTimeoutError extends Error {
  readonly code = 'ELOCKED' as const;

  constructor(lockKey: string, waitMs: number) {
    super(
      `Timed out after ${waitMs}ms waiting for MCP OAuth refresh lock "${lockKey}"`,
    );
    this.name = 'McpOAuthLockTimeoutError';
  }
}

export interface McpOAuthLockOptions {
  /** Maximum time to wait for an active lock held by another process. */
  waitMs?: number;
  /** Age after which an unrefreshed lock file is treated as stale. */
  staleMs?: number;
  /** Override lock directory (defaults to `<globalQwenDir>/mcp-oauth-locks`). */
  lockDir?: string;
}

export interface McpOAuthFileLock {
  readonly lockPath: string;
  release: () => Promise<void>;
}

export function getMcpOAuthLockDir(): string {
  return path.join(Storage.getGlobalQwenDir(), 'mcp-oauth-locks');
}

export function getMcpOAuthLockFilePath(
  lockKey: string,
  lockDir: string = getMcpOAuthLockDir(),
): string {
  let digest = '';
  try {
    digest = crypto
      .createHash('sha256')
      .update(lockKey)
      .digest('hex')
      .slice(0, 16);
  } catch {
    digest = '';
  }
  const safeKey =
    digest && /^[a-f0-9]+$/i.test(digest)
      ? digest
      : Buffer.from(lockKey, 'utf8').toString('hex').slice(0, 32) || 'empty';
  return path.join(lockDir, `refresh-${safeKey}.lock`);
}

function createOwnerId(): string {
  const randomUuid =
    typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : undefined;
  if (typeof randomUuid === 'string' && randomUuid.length > 0) {
    return randomUuid;
  }
  ownerSequence += 1;
  return `${process.pid}-${Date.now()}-${ownerSequence}-${Math.random().toString(36).slice(2)}`;
}

function parseLockMetadata(raw: string): LockMetadata | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed['ownerId'] === 'string' &&
      parsed['ownerId'].length > 0 &&
      typeof parsed['pid'] === 'number' &&
      Number.isInteger(parsed['pid']) &&
      parsed['pid'] > 0 &&
      typeof parsed['hostname'] === 'string' &&
      typeof parsed['createdAt'] === 'number' &&
      Number.isFinite(parsed['createdAt'])
    ) {
      return {
        ownerId: parsed['ownerId'],
        pid: parsed['pid'],
        hostname: parsed['hostname'],
        createdAt: parsed['createdAt'],
      };
    }
  } catch {
    // Partially written or corrupted lock file; fall back to mtime TTL.
  }
  return null;
}

/**
 * Reads metadata, rethrowing I/O errors including ENOENT. A vanished file and
 * an unparseable body both yield no metadata, but they mean opposite things to
 * an owner: gone versus still ours. Callers that only want a hint use
 * tryReadLockMetadata; checkOwnership must tell them apart.
 */
async function readLockMetadata(
  lockPath: string,
): Promise<LockMetadata | null> {
  return parseLockMetadata(await fs.readFile(lockPath, 'utf-8'));
}

/** Best-effort read for callers that only need a stale/dead hint. */
async function tryReadLockMetadata(
  lockPath: string,
): Promise<LockMetadata | null> {
  try {
    return await readLockMetadata(lockPath);
  } catch {
    return null;
  }
}

function isProcessDefinitelyDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return getErrnoCode(error) === 'ESRCH';
  }
}

function isOwnerDefinitelyDead(metadata: LockMetadata, now: number): boolean {
  return (
    metadata.hostname === os.hostname() &&
    now - metadata.createdAt >= DEAD_PID_GRACE_MS &&
    isProcessDefinitelyDead(metadata.pid)
  );
}

function isLockStale(
  stat: { mtimeMs: number },
  metadata: LockMetadata | null,
  staleMs: number,
  now: number,
): boolean {
  const rawActivityMs = Math.max(stat.mtimeMs, metadata?.createdAt ?? 0);
  // Both clocks are stamped by the holder, which may be another host. A stamp
  // ahead of us would keep `now - lastActivity` negative forever, so a crashed
  // foreign holder could never be reclaimed. Clamp to `now`: elapsed starts at
  // 0 and ages the lock out once the skew plus `staleMs` passes, while a live
  // holder with a fast clock keeps its lock. Mapping the future stamp to epoch
  // instead would reclaim a live foreign holder immediately.
  const lastActivityMs = Math.min(rawActivityMs, now);
  if (now - lastActivityMs >= staleMs) {
    return true;
  }
  return metadata !== null && isOwnerDefinitelyDead(metadata, now);
}

async function checkOwnership(
  lockPath: string,
  ownerId: string,
  ownIno: number,
): Promise<OwnershipState> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(lockPath);
  } catch (error) {
    return getErrnoCode(error) === 'ENOENT' ? 'missing' : 'unknown';
  }
  if (ownIno !== 0 && stat.ino !== 0 && stat.ino !== ownIno) {
    return 'changed';
  }
  let metadata: LockMetadata | null;
  try {
    metadata = await readLockMetadata(lockPath);
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      // The file vanished after lstat. A peer may already have re-created it,
      // so treating this as "still ours" would let abandonLock backdate the
      // peer's live lock.
      return 'missing';
    }
    // lstat already proved the inode is ours, so a sustained metadata read
    // failure must not age out a live holder.
    return 'owned-inode-only';
  }
  if (metadata === null) {
    return 'owned-inode-only';
  }
  return metadata.ownerId === ownerId ? 'owned' : 'changed';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Makes a lock we can no longer delete immediately reclaimable. Backdating only
 * `mtime` is not enough: `isLockStale` folds `createdAt` into the same max(), so
 * a lock held for less than `staleMs` would stay fresh. Rewrite both clocks.
 */
async function abandonLock(
  lockPath: string,
  staleMs: number,
  ownerId: string,
): Promise<void> {
  const agedMs = Date.now() - staleMs;
  // The ownership check may have failed precisely because the file is
  // unreadable, so fall back to the owner we know we are rather than skipping
  // the rewrite and leaving createdAt fresh.
  const metadata = (await tryReadLockMetadata(lockPath)) ?? {
    ownerId,
    pid: process.pid,
    hostname: os.hostname(),
    createdAt: agedMs,
  };
  await fs
    .writeFile(
      lockPath,
      JSON.stringify({ ...metadata, createdAt: agedMs }),
      'utf-8',
    )
    .catch(() => {});
  const aged = new Date(agedMs);
  await fs.utimes(lockPath, aged, aged).catch(() => {});
}

/**
 * Unlinks only the lock we created. Cleanup runs after the heartbeat stops (or
 * before it starts), so a stall past staleMs lets a peer reclaim and re-create
 * the path; a name-only unlink would then delete the peer's fresh lock. The
 * inode alone is not an identity — filesystems reuse it immediately after a
 * delete — so the recorded owner must still match too. mtime cannot be part of
 * this identity because our own heartbeat keeps advancing it.
 * Errno semantics are preserved for callers that retry on them.
 */
async function unlinkIfStillOwned(
  lockPath: string,
  ownerId: string,
  ownIno: number,
): Promise<void> {
  if (ownIno !== 0) {
    const stat = await fs.lstat(lockPath);
    if (stat.ino !== 0 && stat.ino !== ownIno) {
      return;
    }
  }
  const metadata = await tryReadLockMetadata(lockPath);
  if (metadata !== null && metadata.ownerId !== ownerId) {
    return;
  }
  await fs.unlink(lockPath);
}

async function createOwnedLock(
  lockPath: string,
  ownerId: string,
  staleMs: number,
): Promise<McpOAuthFileLock> {
  const handle = await fs.open(lockPath, 'wx', 0o600);
  let ownIno = 0;
  try {
    const metadata: LockMetadata = {
      ownerId,
      pid: process.pid,
      hostname: os.hostname(),
      createdAt: Date.now(),
    };
    await handle.writeFile(JSON.stringify(metadata), 'utf-8');
    const stat = await handle.stat();
    ownIno = stat.ino;
  } catch (writeError) {
    await handle.close().catch(() => {});
    await unlinkIfStillOwned(lockPath, ownerId, ownIno).catch(() => {});
    throw writeError;
  }
  try {
    await handle.close();
  } catch (closeError) {
    // A delayed write error (NFS EIO/ENOSPC) surfaces here, after the metadata
    // landed. Without cleanup the file keeps a live pid and a fresh createdAt
    // with no heartbeat, so no contender can reclaim it for a full staleMs.
    // A transiently failing unlink must not leave that orphan either.
    await unlinkIfStillOwned(lockPath, ownerId, ownIno).catch(async () => {
      await abandonLock(lockPath, staleMs, ownerId);
    });
    throw closeError;
  }

  let released = false;
  // The floor must stay below staleMs, or a caller-configured short TTL would
  // declare a live holder stale before its first beat and let a peer in.
  const heartbeatIntervalMs = Math.max(
    50,
    Math.min(1_000, Math.floor(staleMs / 3)),
  );
  const heartbeat = setInterval(() => {
    if (released) {
      return;
    }
    void (async () => {
      const ownership = await checkOwnership(lockPath, ownerId, ownIno);
      if (released) {
        return;
      }
      // Only a positive mismatch retires the heartbeat. An unreadable lock may
      // be a transient EMFILE/EIO while the holder is still in its section.
      if (ownership === 'changed' || ownership === 'missing') {
        clearInterval(heartbeat);
        return;
      }
      if (ownership !== 'owned' && ownership !== 'owned-inode-only') {
        return;
      }
      const now = new Date();
      await fs.utimes(lockPath, now, now).catch(() => {});
    })();
  }, heartbeatIntervalMs);
  heartbeat.unref();

  const doRelease = async (): Promise<void> => {
    clearInterval(heartbeat);

    const ownership = await checkOwnership(lockPath, ownerId, ownIno);
    if (ownership === 'missing') {
      released = true;
      return;
    }
    if (ownership !== 'owned') {
      released = true;
      debugLogger.warn(
        `Skipped releasing MCP OAuth lock ${lockPath} because ownership is ${ownership}`,
      );
      // An unreadable lock may still be ours. The critical section is over, so
      // age it out rather than leaving contenders to wait out the full TTL.
      if (ownership === 'unknown' || ownership === 'owned-inode-only') {
        await abandonLock(lockPath, staleMs, ownerId);
      }
      return;
    }

    let lastError: unknown;
    for (let attempt = 0; attempt < RELEASE_UNLINK_ATTEMPTS; attempt++) {
      try {
        await unlinkIfStillOwned(lockPath, ownerId, ownIno);
        released = true;
        return;
      } catch (error) {
        if (getErrnoCode(error) === 'ENOENT') {
          released = true;
          return;
        }
        lastError = error;
        if (!RETRYABLE_UNLINK_CODES.has(getErrnoCode(error) ?? '')) {
          break;
        }
        await sleep(MIN_RETRY_DELAY_MS * (attempt + 1));
      }
    }

    // The critical section is already over, so age the file out now instead of
    // leaving a live-pid lock unreclaimable for a full staleMs.
    await abandonLock(lockPath, staleMs, ownerId);
    throw lastError;
  };

  let releasePromise: Promise<void> | null = null;
  const release = (): Promise<void> => {
    releasePromise ??= doRelease();
    return releasePromise;
  };

  return { lockPath, release };
}

/**
 * Drops a reclaim gate whose owner is definitely dead, or that has outlived its
 * TTL. The gate has no heartbeat, so an owner whose liveness cannot be probed
 * gets a short TTL rather than the lock's much longer one.
 */
async function dropAbandonedReclaimGate(
  reclaimPath: string,
  staleMs: number,
): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(reclaimPath);
  } catch {
    return;
  }

  const metadata = await tryReadLockMetadata(reclaimPath);
  // A gate whose owner is provably alive on this host gets the lock's own
  // liveness budget, not the short gate TTL: dropping it after 1s would let a
  // second contender reclaim while the first is still mid-reclaim. It is still
  // bounded, so a wedged holder cannot block recovery forever. An owner we
  // cannot probe (another host on a shared lock directory, or a writer that died
  // before recording one) keeps the short TTL.
  const gateTtlMs = Math.min(staleMs, MAX_RECLAIM_GATE_MS);
  const abandoned =
    metadata !== null && metadata.hostname === os.hostname()
      ? isOwnerDefinitelyDead(metadata, Date.now()) ||
        Date.now() - stat.mtimeMs >= staleMs
      : Date.now() - stat.mtimeMs >= gateTtlMs;
  if (!abandoned) {
    return;
  }

  try {
    await fs.unlink(reclaimPath);
  } catch (error) {
    if (getErrnoCode(error) !== 'ENOENT') {
      debugLogger.warn(
        `Failed to drop abandoned MCP OAuth reclaim gate ${reclaimPath}: ${getErrorMessage(error)}`,
      );
    }
  }
}

async function tryReclaimStaleLock(
  lockPath: string,
  staleMs: number,
  ownerId: string,
): Promise<boolean> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(lockPath);
  } catch (error) {
    return getErrnoCode(error) === 'ENOENT';
  }

  const metadata = await tryReadLockMetadata(lockPath);
  if (!isLockStale(stat, metadata, staleMs, Date.now())) {
    return false;
  }

  // Coordinate stale lock cleanup with a short-lived exclusive reclaim file so
  // two contenders cannot race and delete a freshly acquired lock.
  const reclaimPath = `${lockPath}.reclaim`;
  let reclaimHandle: fs.FileHandle;
  try {
    reclaimHandle = await fs.open(reclaimPath, 'wx', 0o600);
  } catch (error) {
    if (getErrnoCode(error) === 'EEXIST') {
      await dropAbandonedReclaimGate(reclaimPath, staleMs);
    }
    return false;
  }

  try {
    const gateMetadata: LockMetadata = {
      ownerId,
      pid: process.pid,
      hostname: os.hostname(),
      createdAt: Date.now(),
    };
    try {
      await reclaimHandle.writeFile(JSON.stringify(gateMetadata), 'utf-8');
    } catch (error) {
      // An unrecorded gate reads as "writer died before recording one" and is
      // dropped on the short TTL, which would let a second contender reclaim
      // while we are still mid-reclaim. Give up this attempt instead; the
      // finally below removes the gate so nobody is blocked behind it.
      debugLogger.warn(
        `Failed to record MCP OAuth reclaim gate ${reclaimPath}: ${getErrorMessage(error)}`,
      );
      return false;
    }

    let currentStat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      currentStat = await fs.stat(lockPath);
    } catch (error) {
      return getErrnoCode(error) === 'ENOENT';
    }
    const currentMetadata = await tryReadLockMetadata(lockPath);

    const sameInstance =
      currentStat.ino === stat.ino &&
      currentStat.mtimeMs === stat.mtimeMs &&
      currentMetadata?.ownerId === metadata?.ownerId;
    if (!sameInstance) {
      return false;
    }

    if (!isLockStale(currentStat, currentMetadata, staleMs, Date.now())) {
      return false;
    }

    // Instance-conditional delete: re-read immediately before unlinking so a
    // contender that was stalled between the comparison and here cannot remove
    // a lock another process acquired in the meantime.
    let finalStat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      finalStat = await fs.stat(lockPath);
    } catch (error) {
      return getErrnoCode(error) === 'ENOENT';
    }
    if (
      finalStat.ino !== currentStat.ino ||
      finalStat.mtimeMs !== currentStat.mtimeMs
    ) {
      return false;
    }

    await fs.unlink(lockPath);
    debugLogger.debug(`Reclaimed stale MCP OAuth lock: ${lockPath}`);
    return true;
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return true;
    }
    return false;
  } finally {
    await reclaimHandle.close().catch(() => {});
    try {
      await fs.unlink(reclaimPath);
    } catch (error) {
      if (getErrnoCode(error) !== 'ENOENT') {
        debugLogger.warn(
          `Failed to remove MCP OAuth reclaim gate ${reclaimPath}: ${getErrorMessage(error)}`,
        );
      }
    }
  }
}

export async function acquireMcpOAuthRefreshLock(
  lockKey: string,
  options?: McpOAuthLockOptions,
): Promise<McpOAuthFileLock> {
  const waitMs = options?.waitMs ?? DEFAULT_LOCK_WAIT_MS;
  const staleMs = options?.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const lockDir = options?.lockDir ?? getMcpOAuthLockDir();
  const lockPath = getMcpOAuthLockFilePath(lockKey, lockDir);

  await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });

  const ownerId = createOwnerId();
  const deadline = Date.now() + waitMs;
  let retryDelayMs = MIN_RETRY_DELAY_MS;
  let finalAttemptAfterReclaim = false;

  while (true) {
    try {
      return await createOwnedLock(lockPath, ownerId, staleMs);
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === 'ENOENT') {
        await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new McpOAuthLockTimeoutError(lockKey, waitMs);
        }
        // Same cadence as every other contention path: a directory that keeps
        // disappearing must not turn this into a busy-loop for the whole budget.
        await sleep(
          Math.min(remainingMs, retryDelayMs + Math.floor(Math.random() * 15)),
        );
        retryDelayMs = Math.min(
          MAX_RETRY_DELAY_MS,
          Math.round(retryDelayMs * 1.5),
        );
        continue;
      }

      if (code !== 'EEXIST') {
        throw error;
      }

      if (finalAttemptAfterReclaim) {
        throw new McpOAuthLockTimeoutError(lockKey, waitMs);
      }

      const reclaimed = await tryReclaimStaleLock(lockPath, staleMs, ownerId);
      if (reclaimed) {
        if (Date.now() >= deadline) {
          finalAttemptAfterReclaim = true;
        }
        continue;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new McpOAuthLockTimeoutError(lockKey, waitMs);
      }

      const jitter = Math.floor(Math.random() * 15);
      await sleep(Math.min(remainingMs, retryDelayMs + jitter));
      retryDelayMs = Math.min(
        MAX_RETRY_DELAY_MS,
        Math.round(retryDelayMs * 1.5),
      );
    }
  }
}

export async function withMcpOAuthRefreshLock<T>(
  lockKey: string,
  action: () => Promise<T>,
  options?: McpOAuthLockOptions,
): Promise<T> {
  const lock = await acquireMcpOAuthRefreshLock(lockKey, options);
  try {
    return await action();
  } finally {
    await lock.release().catch((error) => {
      debugLogger.warn(
        `Failed to release MCP OAuth refresh lock for "${lockKey}": ${getErrorMessage(error)}`,
      );
    });
  }
}
