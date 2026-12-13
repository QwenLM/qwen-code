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

let ownerSequence = 0;

interface LockMetadata {
  ownerId: string;
  pid: number;
  hostname: string;
  createdAt: number;
}

export class McpOAuthLockTimeoutError extends Error {
  readonly code = 'ELOCKED' as const;

  constructor(serverName: string, waitMs: number) {
    super(
      `Timed out after ${waitMs}ms waiting for MCP OAuth refresh lock for server "${serverName}"`,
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
  serverName: string,
  lockDir: string = getMcpOAuthLockDir(),
): string {
  let digest = '';
  try {
    digest = crypto
      .createHash('sha256')
      .update(serverName)
      .digest('hex')
      .slice(0, 16);
  } catch {
    digest = '';
  }
  const safeKey =
    digest && /^[a-f0-9]+$/i.test(digest)
      ? digest
      : Buffer.from(serverName, 'utf8').toString('hex').slice(0, 32) || 'empty';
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

async function readLockMetadata(
  lockPath: string,
): Promise<LockMetadata | null> {
  try {
    const raw = await fs.readFile(lockPath, 'utf-8');
    return parseLockMetadata(raw);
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

function isLockStale(
  stat: { mtimeMs: number },
  metadata: LockMetadata | null,
  staleMs: number,
  now: number,
): boolean {
  const lastActivityMs = Math.max(stat.mtimeMs, metadata?.createdAt ?? 0);
  if (now - lastActivityMs >= staleMs) {
    return true;
  }
  if (
    metadata !== null &&
    metadata.hostname === os.hostname() &&
    now - metadata.createdAt >= DEAD_PID_GRACE_MS &&
    isProcessDefinitelyDead(metadata.pid)
  ) {
    return true;
  }
  return false;
}

async function checkOwnership(
  lockPath: string,
  ownerId: string,
  ownIno: number,
): Promise<'owned' | 'missing' | 'changed'> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(lockPath);
  } catch (error) {
    return getErrnoCode(error) === 'ENOENT' ? 'missing' : 'changed';
  }
  if (ownIno !== 0 && stat.ino !== 0 && stat.ino !== ownIno) {
    return 'changed';
  }
  const metadata = await readLockMetadata(lockPath);
  return metadata !== null && metadata.ownerId === ownerId
    ? 'owned'
    : 'changed';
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
    await fs.unlink(lockPath).catch(() => {});
    throw writeError;
  }
  await handle.close();

  let released = false;
  const heartbeatIntervalMs = Math.max(1_000, Math.floor(staleMs / 3));
  const heartbeat = setInterval(() => {
    if (released) {
      return;
    }
    void (async () => {
      const ownership = await checkOwnership(lockPath, ownerId, ownIno);
      if (ownership !== 'owned' || released) {
        clearInterval(heartbeat);
        return;
      }
      const now = new Date();
      await fs.utimes(lockPath, now, now).catch(() => {});
    })();
  }, heartbeatIntervalMs);
  heartbeat.unref();

  const release = async (): Promise<void> => {
    if (released) {
      return;
    }
    released = true;
    clearInterval(heartbeat);

    const ownership = await checkOwnership(lockPath, ownerId, ownIno);
    if (ownership === 'missing') {
      return;
    }
    if (ownership !== 'owned') {
      debugLogger.warn(
        `Skipped releasing MCP OAuth lock ${lockPath} because ownership changed`,
      );
      return;
    }

    try {
      await fs.unlink(lockPath);
    } catch (error) {
      if (getErrnoCode(error) !== 'ENOENT') {
        throw error;
      }
    }
  };

  return { lockPath, release };
}

async function tryReclaimStaleLock(
  lockPath: string,
  staleMs: number,
): Promise<boolean> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(lockPath);
  } catch (error) {
    return getErrnoCode(error) === 'ENOENT';
  }

  const metadata = await readLockMetadata(lockPath);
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
      try {
        const reclaimStat = await fs.stat(reclaimPath);
        if (Date.now() - reclaimStat.mtimeMs >= staleMs) {
          await fs.unlink(reclaimPath).catch(() => {});
        }
      } catch {
        // Reclaim lock already gone.
      }
    }
    return false;
  }

  try {
    let currentStat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      currentStat = await fs.stat(lockPath);
    } catch (error) {
      return getErrnoCode(error) === 'ENOENT';
    }
    const currentMetadata = await readLockMetadata(lockPath);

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
    await fs.unlink(reclaimPath).catch(() => {});
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function acquireMcpOAuthRefreshLock(
  serverName: string,
  options?: McpOAuthLockOptions,
): Promise<McpOAuthFileLock> {
  const waitMs = options?.waitMs ?? DEFAULT_LOCK_WAIT_MS;
  const staleMs = options?.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const lockDir = options?.lockDir ?? getMcpOAuthLockDir();
  const lockPath = getMcpOAuthLockFilePath(serverName, lockDir);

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
        if (Date.now() >= deadline) {
          throw new McpOAuthLockTimeoutError(serverName, waitMs);
        }
        continue;
      }

      if (code !== 'EEXIST') {
        throw error;
      }

      if (finalAttemptAfterReclaim) {
        throw new McpOAuthLockTimeoutError(serverName, waitMs);
      }

      const reclaimed = await tryReclaimStaleLock(lockPath, staleMs);
      if (reclaimed) {
        if (Date.now() >= deadline) {
          finalAttemptAfterReclaim = true;
        }
        continue;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new McpOAuthLockTimeoutError(serverName, waitMs);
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
  serverName: string,
  action: () => Promise<T>,
  options?: McpOAuthLockOptions,
): Promise<T> {
  const lock = await acquireMcpOAuthRefreshLock(serverName, options);
  try {
    return await action();
  } finally {
    await lock.release().catch((error) => {
      debugLogger.warn(
        `Failed to release MCP OAuth refresh lock for "${serverName}": ${getErrorMessage(error)}`,
      );
    });
  }
}
