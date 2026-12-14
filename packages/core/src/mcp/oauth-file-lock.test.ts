/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  McpOAuthLockTimeoutError,
  acquireMcpOAuthRefreshLock,
  getMcpOAuthLockDir,
  getMcpOAuthLockFilePath,
  withMcpOAuthRefreshLock,
} from './oauth-file-lock.js';

const require = createRequire(import.meta.url);
const tsxLoaderUrl = pathToFileURL(require.resolve('tsx')).href;
const lockModuleUrl = pathToFileURL(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    'oauth-file-lock.ts',
  ),
).href;

describe('oauth-file-lock', () => {
  let tempQwenHome: string;
  let previousQwenHome: string | undefined;

  beforeEach(async () => {
    previousQwenHome = process.env['QWEN_HOME'];
    tempQwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-mcp-oauth-lock-test-'),
    );
    process.env['QWEN_HOME'] = tempQwenHome;
  });

  afterEach(async () => {
    if (previousQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = previousQwenHome;
    }
    await fs.rm(tempQwenHome, { recursive: true, force: true });
  });

  it('derives the lock directory from Storage.getGlobalQwenDir() and writes lock metadata', async () => {
    const expectedDir = path.join(tempQwenHome, 'mcp-oauth-locks');
    expect(getMcpOAuthLockDir()).toBe(expectedDir);

    const lock = await acquireMcpOAuthRefreshLock('github-mcp');
    try {
      expect(path.dirname(lock.lockPath)).toBe(expectedDir);
      expect(path.basename(lock.lockPath)).toMatch(
        /^refresh-[a-f0-9]{16}\.lock$/,
      );

      const raw = await fs.readFile(lock.lockPath, 'utf-8');
      const metadata = JSON.parse(raw) as {
        ownerId: string;
        pid: number;
        hostname: string;
        createdAt: number;
      };
      expect(metadata.pid).toBe(process.pid);
      expect(metadata.hostname).toBe(os.hostname());
      expect(metadata.ownerId.length).toBeGreaterThan(0);
      expect(typeof metadata.createdAt).toBe('number');
    } finally {
      await lock.release();
    }

    await expect(fs.stat(lock.lockPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('serializes concurrent contenders until the active holder releases', async () => {
    const events: string[] = [];
    const first = await acquireMcpOAuthRefreshLock('shared-server', {
      waitMs: 5_000,
    });
    events.push('first-acquired');

    const secondPromise = withMcpOAuthRefreshLock(
      'shared-server',
      async () => {
        events.push('second-entered');
        return 'ok';
      },
      { waitMs: 5_000 },
    );

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(events).toEqual(['first-acquired']);

    events.push('first-releasing');
    await first.release();

    await expect(secondPromise).resolves.toBe('ok');
    expect(events).toEqual([
      'first-acquired',
      'first-releasing',
      'second-entered',
    ]);
  });

  it('throws McpOAuthLockTimeoutError (ELOCKED) when bounded wait expires', async () => {
    const active = await acquireMcpOAuthRefreshLock('busy-server', {
      waitMs: 1_000,
      staleMs: 30_000,
    });

    try {
      await expect(
        acquireMcpOAuthRefreshLock('busy-server', {
          waitMs: 120,
          staleMs: 30_000,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof McpOAuthLockTimeoutError && error.code === 'ELOCKED',
      );
    } finally {
      await active.release();
    }
  });

  it('reclaims a stale lock past staleMs (even if corrupted) but never reclaims a fresh empty lock', async () => {
    const lockPath = getMcpOAuthLockFilePath('stale-server');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, '{truncated', 'utf-8');

    // Fresh truncated file must NOT be treated as stale immediately.
    await expect(
      acquireMcpOAuthRefreshLock('stale-server', {
        waitMs: 80,
        staleMs: 10_000,
      }),
    ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);

    // Age mtime past staleMs so reclaim succeeds.
    const oldTime = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, oldTime, oldTime);

    const reclaimed = await acquireMcpOAuthRefreshLock('stale-server', {
      waitMs: 1_000,
      staleMs: 1_000,
    });
    try {
      const metadata = JSON.parse(await fs.readFile(lockPath, 'utf-8')) as {
        pid: number;
      };
      expect(metadata.pid).toBe(process.pid);
    } finally {
      await reclaimed.release();
    }
  });

  it('reclaims a lock left by a dead process on the same host without waiting for the full TTL', async () => {
    const lockPath = getMcpOAuthLockFilePath('dead-pid-server');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ownerId: 'dead-owner',
        pid: 999_999_999,
        hostname: os.hostname(),
        createdAt: Date.now() - 500,
      }),
      'utf-8',
    );

    const lock = await acquireMcpOAuthRefreshLock('dead-pid-server', {
      waitMs: 2_000,
      staleMs: 60_000,
    });
    try {
      const metadata = JSON.parse(await fs.readFile(lockPath, 'utf-8')) as {
        ownerId: string;
        pid: number;
      };
      expect(metadata.pid).toBe(process.pid);
      expect(metadata.ownerId).not.toBe('dead-owner');
    } finally {
      await lock.release();
    }
  });

  it('does not delete a replacement lock file owned by another holder on stale release', async () => {
    const lockA = await acquireMcpOAuthRefreshLock('ownership-server');

    // Simulate another process replacing the lock file with a new inode & owner.
    await fs.unlink(lockA.lockPath);
    const lockB = await acquireMcpOAuthRefreshLock('ownership-server');
    const ownerBefore = JSON.parse(
      await fs.readFile(lockB.lockPath, 'utf-8'),
    ) as { ownerId: string };

    try {
      await lockA.release();
      // Assert identity, not mere existence: an ownership-stealing rewrite would
      // keep the file present while silently displacing lockB.
      const ownerAfter = JSON.parse(
        await fs.readFile(lockB.lockPath, 'utf-8'),
      ) as { ownerId: string };
      expect(ownerAfter.ownerId).toBe(ownerBefore.ownerId);
    } finally {
      await lockB.release();
    }
  });

  it('bails out on an in-place ownership rewrite so the ownerId comparison is load-bearing', async () => {
    const lockA = await acquireMcpOAuthRefreshLock('inplace-server');
    const ownMetadata = JSON.parse(
      await fs.readFile(lockA.lockPath, 'utf-8'),
    ) as { ownerId: string; pid: number; hostname: string; createdAt: number };

    // Rewrite in place: same inode, different owner. Only the metadata
    // comparison can detect this; the inode check still passes.
    const thiefMetadata = { ...ownMetadata, ownerId: 'thief-owner' };
    await fs.writeFile(lockA.lockPath, JSON.stringify(thiefMetadata), 'utf-8');

    await lockA.release();

    const stillThere = JSON.parse(
      await fs.readFile(lockA.lockPath, 'utf-8'),
    ) as { ownerId: string };
    expect(stillThere.ownerId).toBe('thief-owner');
    await fs.unlink(lockA.lockPath);
  });

  it('keeps refreshing liveness after one transient filesystem error on a heartbeat tick', async () => {
    const lock = await acquireMcpOAuthRefreshLock('heartbeat-server', {
      waitMs: 2_000,
      staleMs: 3_000,
    });

    try {
      const realReadFile = fs.readFile;
      let injected = false;
      const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
        ...args: unknown[]
      ) => {
        if (!injected && args[0] === lock.lockPath) {
          injected = true;
          throw Object.assign(new Error('too many open files'), {
            code: 'EMFILE',
          });
        }
        return (realReadFile as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as unknown as typeof fs.readFile);

      const before = (await fs.stat(lock.lockPath)).mtimeMs;
      // Heartbeat interval is max(1000, staleMs/3) = 1000ms: the first tick eats
      // the injected error, the second must still refresh liveness.
      await new Promise((resolve) => setTimeout(resolve, 2_400));
      expect(injected).toBe(true);
      const after = (await fs.stat(lock.lockPath)).mtimeMs;
      readSpy.mockRestore();

      // A single transient error must not freeze the holder's mtime.
      expect(after).toBeGreaterThan(before);

      // And a contender must still be excluded while the holder is alive.
      await expect(
        acquireMcpOAuthRefreshLock('heartbeat-server', {
          waitMs: 200,
          staleMs: 3_000,
        }),
      ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);
    } finally {
      await lock.release();
    }
  });

  it('retries a transiently busy unlink so release does not abandon a live-pid lock', async () => {
    const lock = await acquireMcpOAuthRefreshLock('busy-unlink-server');

    const realUnlink = fs.unlink;
    let calls = 0;
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (args[0] === lock.lockPath) {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error('resource busy or locked'), {
            code: 'EBUSY',
          });
        }
      }
      return (realUnlink as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as unknown as typeof fs.unlink);

    try {
      await lock.release();
      expect(calls).toBeGreaterThanOrEqual(2);
      await expect(fs.stat(lock.lockPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      unlinkSpy.mockRestore();
    }
  });

  it('does not reclaim while a live contender holds a fresh reclaim gate', async () => {
    const lockPath = getMcpOAuthLockFilePath('gated-server');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    const old = new Date(Date.now() - 120_000);
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ownerId: 'aged-owner',
        pid: 999_999_999,
        hostname: os.hostname(),
        createdAt: Date.now() - 120_000,
      }),
      'utf-8',
    );
    await fs.utimes(lockPath, old, old);
    // A live contender is mid-reclaim: its gate must exclude everyone else.
    await fs.writeFile(
      `${lockPath}.reclaim`,
      JSON.stringify({
        ownerId: 'live-contender',
        pid: process.pid,
        hostname: os.hostname(),
        createdAt: Date.now(),
      }),
      'utf-8',
    );

    await expect(
      acquireMcpOAuthRefreshLock('gated-server', {
        waitMs: 300,
        staleMs: 60_000,
      }),
    ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);

    await fs.unlink(`${lockPath}.reclaim`);
    await fs.unlink(lockPath);
  });

  it('drops a reclaim gate left by a dead process instead of waiting out the lock TTL', async () => {
    const lockPath = getMcpOAuthLockFilePath('dead-gate-server');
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
    // Fresh gate, but its owner is dead: recovery must not wait for the TTL.
    await fs.writeFile(
      `${lockPath}.reclaim`,
      JSON.stringify({
        ownerId: 'dead-contender',
        pid: 999_999_998,
        hostname: os.hostname(),
        createdAt: Date.now() - 500,
      }),
      'utf-8',
    );

    const started = Date.now();
    const lock = await acquireMcpOAuthRefreshLock('dead-gate-server', {
      waitMs: 1_000,
      staleMs: 60_000,
    });
    try {
      expect(Date.now() - started).toBeLessThan(1_000);
      await expect(fs.stat(`${lockPath}.reclaim`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await lock.release();
    }
  });

  it('drops a gate whose live owner stopped making progress past the short gate TTL', async () => {
    const lockPath = getMcpOAuthLockFilePath('aged-gate-server');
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
    // The gate owner is alive, so only the short gate TTL can retire it. Its
    // mtime is past min(staleMs, 1000) but far inside the lock's own TTL.
    await fs.writeFile(
      `${lockPath}.reclaim`,
      JSON.stringify({
        ownerId: 'stalled-contender',
        pid: process.pid,
        hostname: os.hostname(),
        createdAt: Date.now() - 2_000,
      }),
      'utf-8',
    );
    const aged = new Date(Date.now() - 2_000);
    await fs.utimes(`${lockPath}.reclaim`, aged, aged);

    const lock = await acquireMcpOAuthRefreshLock('aged-gate-server', {
      waitMs: 600,
      staleMs: 60_000,
    });
    try {
      await expect(fs.stat(`${lockPath}.reclaim`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await lock.release();
    }
  });

  it('never reclaims a dead-pid lock recorded on a foreign host', async () => {
    const lockPath = getMcpOAuthLockFilePath('foreign-host-server');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ownerId: 'foreign-owner',
        pid: 999_999_999,
        hostname: `${os.hostname()}-other`,
        createdAt: Date.now() - 5_000,
      }),
      'utf-8',
    );

    // A pid that is dead here says nothing about the host that wrote the lock.
    await expect(
      acquireMcpOAuthRefreshLock('foreign-host-server', {
        waitMs: 250,
        staleMs: 60_000,
      }),
    ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);
    const metadata = JSON.parse(await fs.readFile(lockPath, 'utf-8')) as {
      ownerId: string;
    };
    expect(metadata.ownerId).toBe('foreign-owner');
    await fs.unlink(lockPath);
  });

  it('gives a just-written lock a grace period before probing its pid', async () => {
    const lockPath = getMcpOAuthLockFilePath('grace-server');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        ownerId: 'starting-owner',
        pid: 999_999_999,
        hostname: os.hostname(),
        // Inside DEAD_PID_GRACE_MS: the writer may still be starting up.
        createdAt: Date.now(),
      }),
      'utf-8',
    );

    await expect(
      acquireMcpOAuthRefreshLock('grace-server', {
        waitMs: 120,
        staleMs: 60_000,
      }),
    ).rejects.toBeInstanceOf(McpOAuthLockTimeoutError);
    const metadata = JSON.parse(await fs.readFile(lockPath, 'utf-8')) as {
      ownerId: string;
    };
    expect(metadata.ownerId).toBe('starting-owner');
    await fs.unlink(lockPath);
  });

  it('releases the lock when the guarded action throws', async () => {
    await expect(
      withMcpOAuthRefreshLock('throwing-server', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const next = await acquireMcpOAuthRefreshLock('throwing-server', {
      waitMs: 500,
    });
    await next.release();
  });

  it('enforces mutual exclusion across real concurrent OS processes', async () => {
    const traceFile = path.join(tempQwenHome, 'trace.log');
    const workerScript = path.join(tempQwenHome, 'lock-worker.mjs');
    await fs.writeFile(
      workerScript,
      `
import { promises as fs } from 'node:fs';
import { withMcpOAuthRefreshLock } from ${JSON.stringify(lockModuleUrl)};

const workerId = process.argv[2];
const tracePath = process.argv[3];
const readyPath = process.argv[4];
const goPath = process.argv[5];

// Rendezvous: without it, startup skew alone can serialise the workers and the
// trace would look identical for a lock that does nothing.
await fs.appendFile(readyPath, workerId + '\\n', 'utf-8');
for (let i = 0; i < 800; i++) {
  try { await fs.access(goPath); break; } catch { await new Promise((r) => setTimeout(r, 25)); }
}

await withMcpOAuthRefreshLock('cross-proc-server', async () => {
  await fs.appendFile(tracePath, \`ENTER \${workerId}\\n\`, 'utf-8');
  await new Promise((resolve) => setTimeout(resolve, 120));
  await fs.appendFile(tracePath, \`EXIT \${workerId}\\n\`, 'utf-8');
}, { waitMs: 10_000 });
`,
      'utf-8',
    );
    const readyFile = path.join(tempQwenHome, 'ready.log');
    const goFile = path.join(tempQwenHome, 'go.flag');

    const runWorker = (id: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--import',
            tsxLoaderUrl,
            workerScript,
            id,
            traceFile,
            readyFile,
            goFile,
          ],
          {
            env: { ...process.env, QWEN_HOME: tempQwenHome },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('exit', (code) => {
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`worker ${id} exited ${code}: ${stderr}`));
          }
        });
      });

    const workers = Promise.all([runWorker('A'), runWorker('B')]);
    // Release both only once both are parked at the barrier.
    for (let i = 0; i < 800; i++) {
      const ready = await fs.readFile(readyFile, 'utf-8').catch(() => '');
      if (ready.trim().split('\n').filter(Boolean).length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await fs.writeFile(goFile, 'go', 'utf-8');
    await workers;

    const lines = (await fs.readFile(traceFile, 'utf-8'))
      .trim()
      .split('\n')
      .map((line) => line.trim());
    expect(lines).toHaveLength(4);
    const firstWorker = lines[0].split(' ')[1];
    const secondWorker = lines[2].split(' ')[1];
    expect(firstWorker).not.toBe(secondWorker);
    expect(lines).toEqual([
      `ENTER ${firstWorker}`,
      `EXIT ${firstWorker}`,
      `ENTER ${secondWorker}`,
      `EXIT ${secondWorker}`,
    ]);
  });

  it('makes an undeletable lock immediately reclaimable after release gives up', async () => {
    const lock = await acquireMcpOAuthRefreshLock('stuck-unlink-server', {
      waitMs: 1_000,
      staleMs: 30_000,
    });

    const realUnlink = fs.unlink;
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (args[0] === lock.lockPath) {
        throw Object.assign(new Error('resource busy or locked'), {
          code: 'EBUSY',
        });
      }
      return (realUnlink as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as unknown as typeof fs.unlink);

    try {
      await expect(lock.release()).rejects.toThrow(/busy/i);
    } finally {
      unlinkSpy.mockRestore();
    }

    // Backdating only mtime would be discarded by isLockStale's max(mtime,
    // createdAt), leaving a live-pid lock unreclaimable for the whole TTL.
    const next = await acquireMcpOAuthRefreshLock('stuck-unlink-server', {
      waitMs: 500,
      staleMs: 30_000,
    });
    await next.release();
  });

  it('ages out a lock whose ownership could not be confirmed at release', async () => {
    const lock = await acquireMcpOAuthRefreshLock('unreadable-server', {
      waitMs: 1_000,
      staleMs: 30_000,
    });

    const realReadFile = fs.readFile;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (args[0] === lock.lockPath) {
        throw Object.assign(new Error('I/O error'), { code: 'EIO' });
      }
      return (realReadFile as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as unknown as typeof fs.readFile);

    try {
      await lock.release();
    } finally {
      readSpy.mockRestore();
    }

    const next = await acquireMcpOAuthRefreshLock('unreadable-server', {
      waitMs: 500,
      staleMs: 30_000,
    });
    await next.release();
  });

  it('removes the lock file when the handle close reports a delayed write error', async () => {
    const realOpen = fs.open;
    let injected = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (
      ...args: unknown[]
    ) => {
      const handle = await (
        realOpen as (...a: unknown[]) => ReturnType<typeof realOpen>
      )(...args);
      if (!injected && String(args[0]).endsWith('.lock')) {
        injected = true;
        const realClose = handle.close.bind(handle);
        handle.close = async () => {
          await realClose().catch(() => {});
          throw Object.assign(new Error('delayed write failure'), {
            code: 'EIO',
          });
        };
      }
      return handle;
    }) as unknown as typeof fs.open);

    try {
      await expect(
        acquireMcpOAuthRefreshLock('close-fails-server', {
          waitMs: 300,
          staleMs: 30_000,
        }),
      ).rejects.toThrow(/delayed write failure/i);
      expect(injected).toBe(true);
      const lockPath = getMcpOAuthLockFilePath('close-fails-server');
      await expect(fs.stat(lockPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      openSpy.mockRestore();
    }

    // No orphan: the next contender acquires immediately.
    const next = await acquireMcpOAuthRefreshLock('close-fails-server', {
      waitMs: 300,
      staleMs: 30_000,
    });
    await next.release();
  });
});
