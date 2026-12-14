/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  McpOAuthLockTimeoutError,
  acquireMcpOAuthRefreshLock,
  getMcpOAuthLockFilePath,
} from './oauth-file-lock.js';

describe('oauth-file-lock liveness and cleanup edges', () => {
  let tempQwenHome: string;
  let previousQwenHome: string | undefined;

  beforeEach(async () => {
    previousQwenHome = process.env['QWEN_HOME'];
    tempQwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-mcp-oauth-liveness-test-'),
    );
    process.env['QWEN_HOME'] = tempQwenHome;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = previousQwenHome;
    }
    await fs.rm(tempQwenHome, { recursive: true, force: true });
  });

  /** Seeds a dead-pid lock whose stamps sit `offsetMs` from now. */
  async function seedForeignLock(
    key: string,
    offsetMs: number,
  ): Promise<string> {
    const lockPath = getMcpOAuthLockFilePath(key);
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    const stamp = Date.now() + offsetMs;
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ownerId: 'foreign-dead-holder',
        pid: 999_999_999,
        hostname: `${os.hostname()}-other`,
        createdAt: stamp,
      }),
      'utf-8',
    );
    const when = new Date(stamp);
    await fs.utimes(lockPath, when, when);
    return lockPath;
  }

  it('keeps a live holder exclusive when staleMs is below one second', async () => {
    const lock = await acquireMcpOAuthRefreshLock('short-ttl', {
      staleMs: 600,
      waitMs: 2_000,
    });
    try {
      const before = (await fs.stat(lock.lockPath)).mtimeMs;
      // Past staleMs, but the holder is still inside its critical section: the
      // heartbeat must have beaten before the TTL elapsed.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const after = (await fs.stat(lock.lockPath)).mtimeMs;
      expect(after).toBeGreaterThan(before);

      await expect(
        acquireMcpOAuthRefreshLock('short-ttl', {
          staleMs: 600,
          waitMs: 250,
        }),
      ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);
    } finally {
      await lock.release();
    }
  });

  it('reclaims a dead foreign lock whose stamps are ahead of the local clock', async () => {
    // Another host's clock is a minute fast. Its pid cannot be probed here, so
    // only the age comparison can retire the lock.
    await seedForeignLock('future-stamped', 60_000);

    const lock = await acquireMcpOAuthRefreshLock('future-stamped', {
      waitMs: 1_000,
      staleMs: 30_000,
    });
    await lock.release();
  });

  it('still reclaims the same dead foreign lock with a past stamp', async () => {
    await seedForeignLock('past-stamped', -120_000);
    const lock = await acquireMcpOAuthRefreshLock('past-stamped', {
      waitMs: 1_000,
      staleMs: 30_000,
    });
    await lock.release();
  });

  it('leaves the path absent when the lock vanishes between lstat and read', async () => {
    const lock = await acquireMcpOAuthRefreshLock('vanish-gap', {
      staleMs: 60_000,
    });
    const realReadFile = fs.readFile;
    let injected = false;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (!injected && args[0] === lock.lockPath) {
        injected = true;
        // A peer reclaimed and has not re-created the file yet.
        await fs.unlink(lock.lockPath);
        throw Object.assign(new Error('no such file or directory'), {
          code: 'ENOENT',
        });
      }
      return (realReadFile as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as unknown as typeof fs.readFile);

    try {
      await lock.release();
      expect(injected).toBe(true);
      // Rewriting it here would backdate whatever the peer creates next.
      await expect(fs.stat(lock.lockPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      readSpy.mockRestore();
    }
  });

  it('ages the lock when the close-error cleanup cannot unlink it', async () => {
    const lockPath = getMcpOAuthLockFilePath('cleanup-unlink-fails');
    const realOpen = fs.open;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (
      ...args: unknown[]
    ) => {
      const handle = await (realOpen as (...a: unknown[]) => Promise<unknown>)(
        ...args,
      );
      if (args[0] === lockPath) {
        const realClose = (handle as { close: () => Promise<void> }).close;
        (handle as { close: () => Promise<void> }).close = async () => {
          await realClose.call(handle);
          throw Object.assign(new Error('delayed write failure'), {
            code: 'EIO',
          });
        };
      }
      return handle;
    }) as unknown as typeof fs.open);

    const realUnlink = fs.unlink;
    let unlinkCalls = 0;
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (args[0] === lockPath) {
        unlinkCalls += 1;
        if (unlinkCalls === 1) {
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
      }
      return (realUnlink as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as unknown as typeof fs.unlink);

    try {
      await expect(
        acquireMcpOAuthRefreshLock('cleanup-unlink-fails', {
          waitMs: 300,
          staleMs: 30_000,
        }),
      ).rejects.toThrow(/delayed write failure/i);
      expect(unlinkCalls).toBeGreaterThanOrEqual(1);
    } finally {
      openSpy.mockRestore();
      unlinkSpy.mockRestore();
    }

    // Without the abandon fallback this file keeps a live pid and fresh stamps
    // with no heartbeat, and the next contender waits out the whole TTL.
    const next = await acquireMcpOAuthRefreshLock('cleanup-unlink-fails', {
      waitMs: 500,
      staleMs: 30_000,
    });
    await next.release();
  });

  it('gives up reclaiming when the gate metadata cannot be recorded', async () => {
    const lockPath = await seedForeignLock('gate-write-fails', -120_000);
    const realOpen = fs.open;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (
      ...args: unknown[]
    ) => {
      const handle = await (realOpen as (...a: unknown[]) => Promise<unknown>)(
        ...args,
      );
      if (String(args[0]).endsWith('.reclaim')) {
        (handle as { writeFile: () => Promise<void> }).writeFile = async () => {
          throw Object.assign(new Error('gate write failed'), {
            code: 'EIO',
          });
        };
      }
      return handle;
    }) as unknown as typeof fs.open);

    try {
      // An unrecorded gate reads as "writer died" and is dropped on the short
      // TTL, which would let a second contender in mid-reclaim.
      await expect(
        acquireMcpOAuthRefreshLock('gate-write-fails', {
          waitMs: 400,
          staleMs: 60_000,
        }),
      ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);
    } finally {
      openSpy.mockRestore();
    }

    const survivor = JSON.parse(await fs.readFile(lockPath, 'utf-8')) as {
      ownerId: string;
    };
    expect(survivor.ownerId).toBe('foreign-dead-holder');
    await expect(fs.stat(`${lockPath}.reclaim`)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('honours an explicit lockDir override', async () => {
    const lockDir = path.join(tempQwenHome, 'custom-locks');
    const lock = await acquireMcpOAuthRefreshLock('override', { lockDir });
    try {
      expect(path.dirname(lock.lockPath)).toBe(lockDir);
    } finally {
      await lock.release();
    }
  });
});
