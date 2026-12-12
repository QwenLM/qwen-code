/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { FileHandle } from 'node:fs/promises';
import { runThrottledOnce } from './throttledOnce.js';
import {
  getOpenAILogsMarkerPath,
  needsCatchUp,
  resolveOpenAILogCleanupTarget,
  runOpenAILogCleanup,
  type HousekeepingSettingsView,
} from './shared.js';

vi.mock('node:fs/promises', { spy: true });

const MS_PER_HOUR = 60 * 60 * 1000;

describe('runThrottledOnce', () => {
  let tempDir: string;
  let markerPath: string;
  let lockPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-throttle-test-'));
    markerPath = path.join(tempDir, '.marker');
    lockPath = path.join(tempDir, '.marker.lock');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('runs task, writes marker, releases lock on first call', async () => {
    const task = vi.fn(async () => {});
    const ran = await runThrottledOnce(
      { name: 'test', markerPath, lockPath },
      task,
    );
    expect(ran).toEqual({ status: 'completed' });
    expect(task).toHaveBeenCalledOnce();
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('skips immediate second call (mtime gate)', async () => {
    const task1 = vi.fn(async () => {});
    const task2 = vi.fn(async () => {});
    await runThrottledOnce({ name: 'test', markerPath, lockPath }, task1);
    const ran2 = await runThrottledOnce(
      { name: 'test', markerPath, lockPath },
      task2,
    );
    expect(task1).toHaveBeenCalledOnce();
    expect(ran2.status).toBe('fresh');
    if (ran2.status === 'fresh') {
      expect(ran2.retryAfterMs).toBeGreaterThan(23 * MS_PER_HOUR);
      expect(ran2.retryAfterMs).toBeLessThanOrEqual(24 * MS_PER_HOUR + 1000);
    }
    expect(task2).not.toHaveBeenCalled();
  });

  it('reports only the remaining freshness interval for an old marker', async () => {
    fs.writeFileSync(markerPath, '');
    const past = new Date(Date.now() - 23 * MS_PER_HOUR);
    fs.utimesSync(markerPath, past, past);
    const task = vi.fn(async () => {});

    const result = await runThrottledOnce(
      { name: 'test', markerPath, lockPath },
      task,
    );

    expect(result.status).toBe('fresh');
    if (result.status === 'fresh') {
      expect(result.retryAfterMs).toBeGreaterThan(59 * 60 * 1000);
      expect(result.retryAfterMs).toBeLessThanOrEqual(60 * 60 * 1000);
    }
    expect(task).not.toHaveBeenCalled();
  });

  it('runs again after marker mtime is older than interval', async () => {
    const task1 = vi.fn(async () => {});
    await runThrottledOnce({ name: 'test', markerPath, lockPath }, task1);
    // Backdate marker to 25 hours ago (default interval is 24h).
    const past = new Date(Date.now() - 25 * MS_PER_HOUR);
    fs.utimesSync(markerPath, past, past);

    const task2 = vi.fn(async () => {});
    const ran2 = await runThrottledOnce(
      { name: 'test', markerPath, lockPath },
      task2,
    );
    expect(ran2).toEqual({ status: 'completed' });
    expect(task2).toHaveBeenCalledOnce();
  });

  it('only one of two concurrent calls runs the task', async () => {
    const task = vi.fn(async (): Promise<void> => {
      await new Promise((r) => setTimeout(r, 50));
    });
    const [a, b] = await Promise.all([
      runThrottledOnce({ name: 'test', markerPath, lockPath }, task),
      runThrottledOnce({ name: 'test', markerPath, lockPath }, task),
    ]);
    expect(task).toHaveBeenCalledOnce();
    expect([a.status, b.status].sort()).toEqual(['completed', 'locked']);
  });

  it('rechecks marker freshness after acquiring the lock', async () => {
    vi.mocked(fsPromises.open).mockImplementationOnce(async () => {
      fs.writeFileSync(markerPath, 'completed elsewhere');
      return {
        writeFile: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      } as unknown as FileHandle;
    });
    const task = vi.fn(async () => {});

    const result = await runThrottledOnce(
      { name: 'test', markerPath, lockPath },
      task,
    );

    expect(result.status).toBe('fresh');
    expect(task).not.toHaveBeenCalled();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('skips when a fresh lock exists (lock held by another process)', async () => {
    // Simulate another process holding the lock.
    fs.writeFileSync(lockPath, '');
    const task = vi.fn(async () => {});
    const ran = await runThrottledOnce(
      { name: 'test', markerPath, lockPath, staleLockMs: MS_PER_HOUR },
      task,
    );
    expect(ran).toEqual({ status: 'locked' });
    expect(task).not.toHaveBeenCalled();
    // We did not own the lock, so we must not remove it.
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it('self-heals when a stale lock exists (older than staleLockMs)', async () => {
    fs.writeFileSync(lockPath, '');
    // Backdate lock to 2 hours ago.
    const past = new Date(Date.now() - 2 * MS_PER_HOUR);
    fs.utimesSync(lockPath, past, past);

    const task = vi.fn(async () => {});
    const ran = await runThrottledOnce(
      { name: 'test', markerPath, lockPath, staleLockMs: MS_PER_HOUR },
      task,
    );
    expect(ran).toEqual({ status: 'completed' });
    expect(task).toHaveBeenCalledOnce();
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('does not delete a successor lock when an overtaken holder finishes', async () => {
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseFirstTask!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      releaseFirstTask = resolve;
    });
    let releaseSecondTask!: () => void;
    const secondHold = new Promise<void>((resolve) => {
      releaseSecondTask = resolve;
    });
    let secondEntered!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      secondEntered = resolve;
    });

    const firstRun = runThrottledOnce(
      { name: 'test', markerPath, lockPath, staleLockMs: MS_PER_HOUR },
      async () => {
        releaseFirst();
        await firstHold;
        return false;
      },
    );
    await firstEntered;

    // Age the first holder's lock past staleLockMs so a second process takes over.
    const past = new Date(Date.now() - 2 * MS_PER_HOUR);
    fs.utimesSync(lockPath, past, past);

    const secondRun = runThrottledOnce(
      { name: 'test', markerPath, lockPath, staleLockMs: MS_PER_HOUR },
      async () => {
        secondEntered();
        await secondHold;
      },
    );
    await secondStarted;
    const successorToken = fs.readFileSync(lockPath, 'utf8');
    expect(successorToken.length).toBeGreaterThan(0);

    // First holder finishes while successor is still running: it must leave
    // the successor's lock intact so a third caller sees 'locked'.
    releaseFirstTask();
    await expect(firstRun).resolves.toEqual({ status: 'incomplete' });
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(successorToken);

    const thirdRun = await runThrottledOnce(
      { name: 'test', markerPath, lockPath, staleLockMs: MS_PER_HOUR },
      async () => {},
    );
    expect(thirdRun).toEqual({ status: 'locked' });

    releaseSecondTask();
    await expect(secondRun).resolves.toEqual({ status: 'completed' });
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('unlinks the lockfile and propagates ENOSPC when fh.writeFile() or fh.close() fails on initial or stale acquisition', async () => {
    const { open: realOpen } =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    let closeCalls = 0;
    const makeFailingCloseHandle = async (
      ...args: Parameters<typeof fsPromises.open>
    ) => {
      const realHandle = await realOpen(...args);
      return {
        writeFile: realHandle.writeFile.bind(realHandle),
        close: async () => {
          closeCalls++;
          await realHandle.close();
          throw Object.assign(new Error('no space left on device'), {
            code: 'ENOSPC',
          });
        },
      } as unknown as FileHandle;
    };

    // Initial acquisition: flush-on-close ENOSPC must clean up the new lockfile,
    // not double-close the handle, and surface the error instead of stranding a 1h lock.
    closeCalls = 0;
    vi.mocked(fsPromises.open).mockImplementationOnce(makeFailingCloseHandle);
    await expect(
      runThrottledOnce({ name: 'test', markerPath, lockPath }, async () => {}),
    ).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(closeCalls).toBe(1);
    expect(fs.existsSync(lockPath)).toBe(false);

    // writeFile failure: must close the handle exactly once and unlink lockPath.
    let writeFailCloseCalls = 0;
    vi.mocked(fsPromises.open).mockImplementationOnce(async (...args) => {
      const realHandle = await realOpen(...args);
      return {
        writeFile: async () => {
          throw Object.assign(new Error('no space left on device'), {
            code: 'ENOSPC',
          });
        },
        close: async () => {
          writeFailCloseCalls++;
          await realHandle.close();
        },
      } as unknown as FileHandle;
    });
    await expect(
      runThrottledOnce({ name: 'test', markerPath, lockPath }, async () => {}),
    ).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(writeFailCloseCalls).toBe(1);
    expect(fs.existsSync(lockPath)).toBe(false);

    // Stale-takeover acquisition: flush-on-close ENOSPC must not be swallowed
    // into `{ status: 'locked' }` or leave an orphaned lockfile behind.
    fs.writeFileSync(lockPath, 'stale-token');
    const past = new Date(Date.now() - 2 * MS_PER_HOUR);
    fs.utimesSync(lockPath, past, past);
    closeCalls = 0;
    vi.mocked(fsPromises.open)
      .mockImplementationOnce(realOpen)
      .mockImplementationOnce(makeFailingCloseHandle);
    await expect(
      runThrottledOnce(
        { name: 'test', markerPath, lockPath, staleLockMs: MS_PER_HOUR },
        async () => {},
      ),
    ).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(closeCalls).toBe(1);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('does not write marker when task reports incomplete, but releases lock', async () => {
    const task = vi.fn(async () => false as const);
    const result = await runThrottledOnce(
      { name: 'test', markerPath, lockPath },
      task,
    );

    expect(result).toEqual({ status: 'incomplete' });
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('does not write marker when task throws, but releases lock', async () => {
    const task = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(
      runThrottledOnce({ name: 'test', markerPath, lockPath }, task),
    ).rejects.toThrow('boom');
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('treats marker write failure as benign and still releases lock', async () => {
    const task = vi.fn(async () => {
      fs.mkdirSync(markerPath);
    });

    const result = await runThrottledOnce(
      { name: 'test', markerPath, lockPath },
      task,
    );

    expect(result).toEqual({ status: 'completed' });
    expect(task).toHaveBeenCalledOnce();
    expect(fs.statSync(markerPath).isDirectory()).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('creates the lock directory when it does not exist yet', async () => {
    const qwenDir = path.join(tempDir, 'qwen-dir');
    const task = vi.fn(async () => {});

    const result = await runThrottledOnce(
      {
        name: 'test',
        markerPath: path.join(qwenDir, '.marker'),
        lockPath: path.join(qwenDir, '.marker.lock'),
      },
      task,
    );

    expect(result).toEqual({ status: 'completed' });
    expect(task).toHaveBeenCalledOnce();
    const stat = fs.statSync(qwenDir);
    expect(stat.isDirectory()).toBe(true);
    // No group/other access, per the ~/.qwen/ convention. Asserting the
    // absence of those bits rather than an exact mode keeps this umask-proof.
    // On Windows mkdir's mode is a no-op and libuv duplicates owner bits to
    // group/other, so only POSIX platforms can pin the 0o700 convention.
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o077).toBe(0);
    }
  });

  // Regression: this mkdir used to pass `recursive: true`. On a bind mount
  // whose source directory was deleted, the mountpoint still stats as a
  // directory but rejects creates with ENOENT, and Node's recursive mkdir
  // retries the parent forever without ever settling its promise — wedging the
  // housekeeping chain and spinning a core per orphaned CI sandbox container.
  it('never asks for a recursive mkdir', async () => {
    const task = vi.fn(async () => {});

    await runThrottledOnce({ name: 'test', markerPath, lockPath }, task);

    expect(fsPromises.mkdir).toHaveBeenCalled();
    for (const [, options] of vi.mocked(fsPromises.mkdir).mock.calls) {
      expect(options).not.toMatchObject({ recursive: true });
    }
  });

  // Effect-shaped companion to the option-shape regression above: pin what
  // the deleted-mount state actually does. The non-recursive mkdir cannot
  // create a directory whose own parent is missing, and the lock open must
  // surface that ENOENT on the first attempt — not settle as 'locked'
  // (misread as contention by the scheduler), and never bootstrap the parent.
  it('surfaces ENOENT instead of bootstrapping a missing parent', async () => {
    const missingDir = path.join(tempDir, 'nope', 'nested');
    const task = vi.fn(async () => {});

    await expect(
      runThrottledOnce(
        {
          name: 'test',
          markerPath: path.join(missingDir, '.marker'),
          lockPath: path.join(missingDir, '.marker.lock'),
        },
        task,
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(task).not.toHaveBeenCalled();
  });
});

describe('runThrottledOnce future timestamps', () => {
  let tempDir: string;
  let marker: string;
  let lock: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-future-marker-'));
    marker = path.join(tempDir, '.marker');
    lock = path.join(tempDir, '.marker.lock');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('runs through a future marker and requests a catch-up pass', async () => {
    fs.writeFileSync(marker, '');
    const future = new Date(Date.now() + 365 * 24 * MS_PER_HOUR);
    fs.utimesSync(marker, future, future);
    expect(await needsCatchUp(marker)).toBe(true);
    const result = await runThrottledOnce(
      { name: 'future', markerPath: marker, lockPath: lock },
      async () => {},
    );
    expect(result.status).toBe('completed');
  });

  it('takes over a future lock left at an unsafe wall-clock timestamp', async () => {
    fs.writeFileSync(lock, '');
    const future = new Date(Date.now() + 365 * 24 * MS_PER_HOUR);
    fs.utimesSync(lock, future, future);
    const result = await runThrottledOnce(
      { name: 'future', markerPath: marker, lockPath: lock },
      async () => {},
    );
    expect(result.status).toBe('completed');
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('does not steal a live lock merely because the wall clock moved slightly backwards', async () => {
    fs.writeFileSync(lock, '');
    const nearFuture = new Date(Date.now() + 60_000);
    fs.utimesSync(lock, nearFuture, nearFuture);
    const result = await runThrottledOnce(
      { name: 'future', markerPath: marker, lockPath: lock },
      async () => {},
    );
    expect(result.status).toBe('locked');
    expect(fs.existsSync(lock)).toBe(true);
  });

  it('treats a near-future marker as recent rather than forcing an unsafe sweep', async () => {
    fs.writeFileSync(marker, '');
    const nearFuture = new Date(Date.now() + 60_000);
    fs.utimesSync(marker, nearFuture, nearFuture);
    const result = await runThrottledOnce(
      { name: 'future', markerPath: marker, lockPath: lock },
      async () => {},
    );
    expect(result.status).toBe('fresh');
    expect(await needsCatchUp(marker)).toBe(false);
  });
});

describe('resolveOpenAILogCleanupTarget', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-openai-target-')),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function settings(
    overrides: {
      trusted?: boolean;
      customLogDir?: string;
      workspaceRetention?: number;
      userRetention?: number;
      systemRetention?: number;
      systemDefaultsRetention?: number;
    } = {},
  ): HousekeepingSettingsView {
    return {
      isTrusted: overrides.trusted ?? true,
      merged: {
        model: {
          openAILoggingDir: overrides.customLogDir,
        },
      },
      ...(overrides.workspaceRetention !== undefined
        ? {
            workspace: {
              settings: {
                model: {
                  openAILogRetentionDays: overrides.workspaceRetention,
                },
              },
            },
          }
        : {}),
      ...(overrides.userRetention !== undefined
        ? {
            user: {
              settings: {
                model: { openAILogRetentionDays: overrides.userRetention },
              },
            },
          }
        : {}),
      ...(overrides.systemRetention !== undefined
        ? {
            system: {
              settings: {
                model: { openAILogRetentionDays: overrides.systemRetention },
              },
            },
          }
        : {}),
      ...(overrides.systemDefaultsRetention !== undefined
        ? {
            systemDefaults: {
              settings: {
                model: {
                  openAILogRetentionDays: overrides.systemDefaultsRetention,
                },
              },
            },
          }
        : {}),
    };
  }

  function seedOldLog(dir: string, body: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(
      dir,
      'openai-2025-01-01T00-00-00.000Z-a1b2c3d4.json',
    );
    fs.writeFileSync(file, body);
    const old = new Date(Date.now() - 30 * 24 * MS_PER_HOUR);
    fs.utimesSync(file, old, old);
    return file;
  }

  it('does not cross a repo log symlink merely because the workspace is an alias', async () => {
    const workspace = path.join(root, 'workspace-real');
    const outside = path.join(root, 'outside-openai');
    const alias = path.join(root, 'workspace-alias');
    fs.mkdirSync(path.join(workspace, 'logs'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(workspace, alias, 'dir');
    fs.symlinkSync(outside, path.join(workspace, 'logs', 'openai'), 'dir');
    const outsideLog = seedOldLog(outside, 'outside-must-survive');
    const untrusted = settings({ trusted: false, customLogDir: 'logs/openai' });

    const target = resolveOpenAILogCleanupTarget(untrusted, alias);
    if (target) {
      await runOpenAILogCleanup(
        target,
        getOpenAILogsMarkerPath(root, target.logDir),
      );
    }
    expect(fs.existsSync(outsideLog)).toBe(true);
    expect(fs.readFileSync(outsideLog, 'utf8')).toBe('outside-must-survive');
    expect(target).toBeUndefined();

    fs.rmSync(path.join(workspace, 'logs', 'openai'));
    const validLog = seedOldLog(path.join(workspace, 'logs', 'openai'), 'old');
    const validTarget = resolveOpenAILogCleanupTarget(untrusted, alias);
    expect(validTarget?.logDir).toBe(path.join(workspace, 'logs', 'openai'));
    if (validTarget) {
      await runOpenAILogCleanup(
        validTarget,
        getOpenAILogsMarkerPath(root, validTarget.logDir),
      );
    }
    expect(fs.existsSync(validLog)).toBe(false);
  });

  it.each([
    ['user', { userRetention: 30 }],
    ['systemDefaults', { systemDefaultsRetention: 30 }],
  ])(
    'uses %s retention instead of a workspace value for a custom directory',
    (_scope, retention) => {
      const custom = path.join(root, 'global-openai');
      fs.mkdirSync(custom);
      const target = resolveOpenAILogCleanupTarget(
        settings({
          customLogDir: custom,
          workspaceRetention: 7,
          ...retention,
        }),
        root,
      );
      expect(target).toEqual({ logDir: custom, retentionDays: 30 });
    },
  );

  it('keeps the conservative skip when only workspace retention exists', () => {
    const custom = path.join(root, 'global-openai');
    fs.mkdirSync(custom);
    expect(
      resolveOpenAILogCleanupTarget(
        settings({ customLogDir: custom, workspaceRetention: 7 }),
        root,
      ),
    ).toBeUndefined();
  });

  it('preserves the supported external custom-dir override', () => {
    const external = path.join(root, 'external-openai');
    const workspace = path.join(root, 'real-workspace');
    fs.mkdirSync(external);
    fs.mkdirSync(workspace);
    expect(
      resolveOpenAILogCleanupTarget(
        settings({ trusted: false, customLogDir: external, userRetention: 7 }),
        workspace,
      ),
    ).toEqual({ logDir: external, retentionDays: 7 });
  });

  it('rejects a missing default log dir under an escaping intermediate symlink and enforces confinedToDir on later swaps', async () => {
    const workspace = path.join(root, 'untrusted-ws');
    const outside = path.join(root, 'outside-target');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(workspace, 'logs'), 'dir');

    expect(
      resolveOpenAILogCleanupTarget(settings({ trusted: false }), workspace),
    ).toBeUndefined();

    fs.rmSync(path.join(workspace, 'logs'));
    const target = resolveOpenAILogCleanupTarget(
      settings({ trusted: false }),
      workspace,
    );
    expect(target).toEqual({
      logDir: path.join(workspace, 'logs', 'openai'),
      retentionDays: 7,
      confinedToDir: workspace,
    });

    const outsideLog = seedOldLog(outside, 'must-survive-swap');
    fs.mkdirSync(path.join(workspace, 'logs'), { recursive: true });
    fs.symlinkSync(outside, path.join(workspace, 'logs', 'openai'), 'dir');
    const markerPath = getOpenAILogsMarkerPath(root, target!.logDir);
    const result = await runOpenAILogCleanup(target!, markerPath);

    expect(result).toEqual({ status: 'incomplete' });
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(fs.readFileSync(outsideLog, 'utf8')).toBe('must-survive-swap');
  });

  it('falls back to settings openAILoggingDir when the CLI override is empty string', () => {
    const configured = path.join(root, 'configured-openai');
    const workspace = path.join(root, 'ws-empty-override');
    fs.mkdirSync(configured);
    fs.mkdirSync(workspace);
    expect(
      resolveOpenAILogCleanupTarget(
        settings({ customLogDir: configured, userRetention: 14 }),
        workspace,
        '',
      ),
    ).toEqual({ logDir: configured, retentionDays: 14 });
  });

  it('does not advance the OpenAI marker when aborted during an empty-dir opendir', async () => {
    const logDir = path.join(root, 'empty-openai');
    fs.mkdirSync(logDir);
    const markerPath = getOpenAILogsMarkerPath(root, logDir);
    const controller = new AbortController();
    const realOpendir = fsPromises.opendir;
    vi.spyOn(fsPromises, 'opendir').mockImplementationOnce(
      async (dirPath, options) => {
        const dir = await realOpendir(dirPath, options);
        controller.abort();
        return dir;
      },
    );

    const result = await runOpenAILogCleanup(
      { logDir, retentionDays: 7 },
      markerPath,
      controller.signal,
    );

    expect(result).toEqual({ status: 'incomplete' });
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it('confines an absolute customLogDir routed through an untrusted workspace symlink alias', async () => {
    const workspace = path.join(root, 'real-untrusted');
    const alias = path.join(root, 'alias-untrusted');
    const outside = path.join(root, 'outside-via-alias');
    fs.mkdirSync(path.join(workspace, 'logs'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(workspace, alias, 'dir');
    fs.symlinkSync(outside, path.join(workspace, 'logs', 'openai'), 'dir');
    const outsideLog = seedOldLog(outside, 'must-survive-alias-abs');
    const absViaAlias = path.join(alias, 'logs', 'openai');

    expect(
      resolveOpenAILogCleanupTarget(
        settings({
          trusted: false,
          customLogDir: absViaAlias,
          userRetention: 7,
        }),
        alias,
      ),
    ).toBeUndefined();
    expect(fs.readFileSync(outsideLog, 'utf8')).toBe('must-survive-alias-abs');

    fs.rmSync(path.join(workspace, 'logs', 'openai'));
    const validTarget = resolveOpenAILogCleanupTarget(
      settings({
        trusted: false,
        customLogDir: absViaAlias,
        userRetention: 7,
      }),
      alias,
    );
    expect(validTarget).toEqual({
      logDir: path.join(workspace, 'logs', 'openai'),
      retentionDays: 7,
      confinedToDir: workspace,
    });
  });
});
