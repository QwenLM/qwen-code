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
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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

    try {
      await lockA.release();
      const metadata = JSON.parse(
        await fs.readFile(lockB.lockPath, 'utf-8'),
      ) as { ownerId: string };
      expect(metadata.ownerId.length).toBeGreaterThan(0);
    } finally {
      await lockB.release();
    }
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

await withMcpOAuthRefreshLock('cross-proc-server', async () => {
  await fs.appendFile(tracePath, \`ENTER \${workerId}\\n\`, 'utf-8');
  await new Promise((resolve) => setTimeout(resolve, 120));
  await fs.appendFile(tracePath, \`EXIT \${workerId}\\n\`, 'utf-8');
}, { waitMs: 10_000 });
`,
      'utf-8',
    );

    const runWorker = (id: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', tsxLoaderUrl, workerScript, id, traceFile],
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

    await Promise.all([runWorker('A'), runWorker('B')]);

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
});
