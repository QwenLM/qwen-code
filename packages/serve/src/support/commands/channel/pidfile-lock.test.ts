import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import {
  withChannelPidfileLock,
  withChannelPidfileLockAsync,
} from './pidfile-lock.js';

describe('withChannelPidfileLock', () => {
  const tempDirs: string[] = [];
  const itPosix = process.platform === 'win32' ? it.skip : it;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  itPosix('creates a missing directory with the requested dirMode', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'private', 'service.pid');

    expect(
      withChannelPidfileLock(pidfile, () => 'locked', { dirMode: 0o700 }),
    ).toBe('locked');
    expect(fs.statSync(path.dirname(pidfile)).mode & 0o777).toBe(0o700);
  });

  it('acquires and releases the real synchronous proper-lockfile adapter', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');

    expect(withChannelPidfileLock(pidfile, () => 'locked')).toBe('locked');
    expect(fs.existsSync(`${pidfile}.lock`)).toBe(false);
  });

  it('describes exhausted lock contention and its stale recovery window', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');
    fs.mkdirSync(path.dirname(pidfile), { recursive: true });
    const release = lockfile.lockSync(pidfile, {
      realpath: false,
      stale: 10_000,
    });

    try {
      let thrown: NodeJS.ErrnoException | undefined;
      try {
        withChannelPidfileLock(pidfile, () => undefined);
      } catch (error) {
        thrown = error as NodeJS.ErrnoException;
      }

      expect(thrown?.code).toBe('ELOCKED');
      expect(thrown?.message).toContain(pidfile);
      expect(thrown?.message).toContain('10 seconds');
    } finally {
      release();
    }
  });

  it('releases the lock when the protected operation throws', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');

    expect(() =>
      withChannelPidfileLock(pidfile, () => {
        throw new Error('operation failed');
      }),
    ).toThrow('operation failed');
    expect(withChannelPidfileLock(pidfile, () => 'reacquired')).toBe(
      'reacquired',
    );
  });
});

describe('withChannelPidfileLockAsync', () => {
  const tempDirs: string[] = [];
  const itPosix = process.platform === 'win32' ? it.skip : it;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  itPosix(
    'creates a missing directory with the requested dirMode',
    async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-channel-pid-lock-async-'),
      );
      tempDirs.push(tempDir);
      const pidfile = path.join(tempDir, 'private', 'service.pid');

      expect(
        await withChannelPidfileLockAsync(pidfile, async () => 'locked', {
          dirMode: 0o700,
        }),
      ).toBe('locked');
      expect(fs.statSync(path.dirname(pidfile)).mode & 0o777).toBe(0o700);
    },
  );

  it('acquires and releases the async proper-lockfile adapter', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-async-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');

    expect(
      await withChannelPidfileLockAsync(pidfile, async () => 'locked'),
    ).toBe('locked');
    expect(fs.existsSync(`${pidfile}.lock`)).toBe(false);
  });

  it('describes exhausted lock contention and its stale recovery window', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-async-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');
    fs.mkdirSync(path.dirname(pidfile), { recursive: true });
    const release = await lockfile.lock(pidfile, {
      realpath: false,
      stale: 10_000,
      onCompromised: () => {},
    });

    try {
      let thrown: NodeJS.ErrnoException | undefined;
      try {
        await withChannelPidfileLockAsync(pidfile, async () => undefined);
      } catch (error) {
        thrown = error as NodeJS.ErrnoException;
      }

      expect(thrown?.code).toBe('ELOCKED');
      expect(thrown?.message).toContain(pidfile);
      expect(thrown?.message).toContain('10 seconds');
    } finally {
      await release();
    }
  });

  it('releases the lock when the protected async operation rejects', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-async-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');

    await expect(
      withChannelPidfileLockAsync(pidfile, async () => {
        throw new Error('operation failed');
      }),
    ).rejects.toThrow('operation failed');
    expect(
      await withChannelPidfileLockAsync(pidfile, async () => 'reacquired'),
    ).toBe('reacquired');
  });

  it('logs a warning on lock compromise and ignores ERELEASED without crashing', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-async-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const lockSpy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementation(async (_filePath, opts) => {
        opts?.onCompromised?.(new Error('lock removed externally'));
        return async () => {
          throw Object.assign(new Error('already released'), {
            code: 'ERELEASED',
          });
        };
      });
    try {
      expect(await withChannelPidfileLockAsync(pidfile, async () => 'ok')).toBe(
        'ok',
      );
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('[pidfile-lock] lock compromised'),
      );
    } finally {
      lockSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });
});
