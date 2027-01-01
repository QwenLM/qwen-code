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

  it('does not reclaim a future-stamped dead foreign lock before the skew elapses', async () => {
    // Another host's clock is a minute fast. Clamping its stamp to `now`
    // starts the TTL from our clock, so the lock is not instantly reclaimable.
    await seedForeignLock('future-stamped', 60_000);

    await expect(
      acquireMcpOAuthRefreshLock('future-stamped', {
        waitMs: 300,
        staleMs: 30_000,
      }),
    ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);
  });

  it('reclaims a future-stamped dead foreign lock once skew plus staleMs elapses', async () => {
    const skewMs = 400;
    const staleMs = 400;
    const startedAt = Date.now();
    await seedForeignLock('future-aged', skewMs);

    const lock = await acquireMcpOAuthRefreshLock('future-aged', {
      waitMs: 3_000,
      staleMs,
    });
    try {
      // Mapping a future stamp to epoch would acquire immediately; clamping
      // to `now` waits for the skew before the TTL starts counting.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(skewMs);
    } finally {
      await lock.release();
    }
  });

  it('keeps a live heartbeating foreign holder whose stamps are ahead', async () => {
    const lockPath = getMcpOAuthLockFilePath('future-live');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    const stamp = () => new Date(Date.now() + 2_000);
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ownerId: 'foreign-live-holder',
        pid: 999_999_999,
        hostname: `${os.hostname()}-other`,
        createdAt: stamp().getTime(),
      }),
      'utf-8',
    );
    await fs.utimes(lockPath, stamp(), stamp());
    const beat = setInterval(() => {
      void fs.utimes(lockPath, stamp(), stamp()).catch(() => {});
    }, 200);
    try {
      await expect(
        acquireMcpOAuthRefreshLock('future-live', {
          waitMs: 300,
          staleMs: 30_000,
        }),
      ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);
      const survivor = JSON.parse(await fs.readFile(lockPath, 'utf-8')) as {
        ownerId: string;
      };
      expect(survivor.ownerId).toBe('foreign-live-holder');
    } finally {
      clearInterval(beat);
      await fs.rm(lockPath, { force: true });
    }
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

  it('leaves a displaced lock untouched instead of aging it on release', async () => {
    const lock = await acquireMcpOAuthRefreshLock('displaced', {
      staleMs: 60_000,
    });
    // A different inode: ownership is positively 'changed', so release must
    // neither delete nor backdate it. Backdating would make the peer's live
    // lock reclaimable while the peer is still inside its section.
    await fs.unlink(lock.lockPath);
    await fs.writeFile(
      lock.lockPath,
      JSON.stringify({
        ownerId: 'peer-owner',
        pid: process.pid,
        hostname: os.hostname(),
        createdAt: Date.now(),
      }),
      'utf-8',
    );

    await lock.release();

    const survivor = JSON.parse(await fs.readFile(lock.lockPath, 'utf-8')) as {
      ownerId: string;
      createdAt: number;
    };
    expect(survivor.ownerId).toBe('peer-owner');
    expect(survivor.createdAt).toBeGreaterThan(Date.now() - 5_000);
    expect((await fs.stat(lock.lockPath)).mtimeMs).toBeGreaterThan(
      Date.now() - 5_000,
    );
  });

  it('retires the heartbeat when the same inode is rewritten by another owner', async () => {
    const lock = await acquireMcpOAuthRefreshLock('inode-reused-owner', {
      staleMs: 1_500,
      waitMs: 2_000,
    });
    // Same inode, different owner: only the ownerId comparison can catch this,
    // and the heartbeat must stop refreshing a lock that is no longer ours.
    await fs.writeFile(
      lock.lockPath,
      JSON.stringify({
        ownerId: 'someone-else',
        pid: process.pid,
        hostname: os.hostname(),
        createdAt: Date.now(),
      }),
      'utf-8',
    );
    const before = (await fs.stat(lock.lockPath)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const after = (await fs.stat(lock.lockPath)).mtimeMs;
    expect(after).toBe(before);
  });

  it('keeps a fresh reclaim gate from an owner it cannot probe', async () => {
    const lockPath = getMcpOAuthLockFilePath('fresh-foreign-gate');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ownerId: 'dead-holder',
        pid: 999_999_999,
        hostname: os.hostname(),
        createdAt: Date.now() - 500,
      }),
      'utf-8',
    );
    // Foreign owner, but the gate is well inside its TTL: the keep direction
    // must hold for unprobeable owners too, not just readable local ones.
    await fs.writeFile(
      `${lockPath}.reclaim`,
      JSON.stringify({
        ownerId: 'foreign-contender',
        pid: process.pid,
        hostname: `${os.hostname()}-other`,
        createdAt: Date.now(),
      }),
      'utf-8',
    );

    await expect(
      acquireMcpOAuthRefreshLock('fresh-foreign-gate', {
        waitMs: 300,
        staleMs: 60_000,
      }),
    ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);
    await expect(fs.stat(`${lockPath}.reclaim`)).resolves.toBeTruthy();
  });

  it('does not treat a pid that answers EPERM as dead', async () => {
    const lockPath = getMcpOAuthLockFilePath('eperm-pid');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    // pid 1 exists but belongs to another uid, so kill(pid, 0) reports EPERM,
    // not ESRCH. Only an ESRCH answer proves the holder is gone. Mock the probe
    // so the test does not depend on host uid or on pid 1 existing.
    const realKill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (pid === 1) {
        const error = new Error(
          'Operation not permitted',
        ) as NodeJS.ErrnoException;
        error.code = 'EPERM';
        throw error;
      }
      return realKill(pid, signal);
    }) as typeof process.kill);

    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ownerId: 'other-uid-holder',
        pid: 1,
        hostname: os.hostname(),
        createdAt: Date.now() - 1_000,
      }),
      'utf-8',
    );

    await expect(
      acquireMcpOAuthRefreshLock('eperm-pid', {
        waitMs: 300,
        staleMs: 60_000,
      }),
    ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);
    const survivor = JSON.parse(await fs.readFile(lockPath, 'utf-8')) as {
      ownerId: string;
    };
    expect(survivor.ownerId).toBe('other-uid-holder');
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
