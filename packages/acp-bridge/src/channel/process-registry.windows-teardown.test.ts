/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  errno,
  fakeChild,
  mockExecFile,
  mockGroupKills,
  mockSpawnSync,
  setPlatform,
  type StringExecCallback,
} from './__tests__/process-registry-fixtures.js';
import {
  ProcessRegistry,
  ProcessTreeExitTimeoutError,
  ProcessTreeUnverifiedError,
} from './process-registry.js';
import { terminateChannel } from './channel-transport.js';
import { makeChannel } from '../internal/testUtils.js';
import { BridgeTimeoutError } from '../status.js';

const TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;

function deferTaskkill() {
  let finish!: StringExecCallback;
  mockExecFile.mockImplementationOnce((...args: unknown[]) => {
    finish = args[3] as StringExecCallback;
    return new EventEmitter();
  });
  return (error: Error | null = null) => finish(error, '', '');
}

describe('Windows process tree teardown', () => {
  it('finishes teardown of a channel that exited before termination', async () => {
    setPlatform('win32');
    const handle = makeChannel();
    try {
      const child = fakeChild(1234);
      const tracked = new ProcessRegistry().reserve().attach(child, {
        ownsProcessTree: true,
      });
      const channel = {
        ...handle.channel,
        kill: () => tracked.terminate(),
        killSync: () => tracked.killSync(),
      };
      child.emit('spawn');
      child.emit('exit', 0, null);

      await expect(
        terminateChannel(channel, 1000, 'test'),
      ).resolves.toBeUndefined();
      await tracked.registryReleased;
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(mockSpawnSync).not.toHaveBeenCalled();
    } finally {
      await handle.channel.kill();
    }
  });

  it('does not retry an exited PID when the channel timeout forces synchronous cleanup', async () => {
    setPlatform('win32');
    vi.useFakeTimers();
    const handle = makeChannel();
    try {
      const registry = new ProcessRegistry();
      const child = fakeChild(1234);
      const finish = deferTaskkill();
      const tracked = registry
        .reserve()
        .attach(child, { ownsProcessTree: true });
      const channel = {
        ...handle.channel,
        kill: () => tracked.terminate(),
        killSync: vi.fn(() => tracked.killSync()),
      };
      child.emit('spawn');
      const teardown = terminateChannel(channel, 1000, 'test').catch(
        (error: unknown) => error,
      );
      child.emit('exit', 0, null);

      // The async taskkill still owns the slot, but the PID may be reused.
      await vi.advanceTimersByTimeAsync(1000);
      expect(await teardown).toBeInstanceOf(BridgeTimeoutError);
      expect(registry.activeProcessCount).toBe(1);
      expect(channel.killSync).toHaveBeenCalledOnce();
      expect(mockSpawnSync).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();

      finish();
      await tracked.registryReleased;
      expect(registry.activeProcessCount).toBe(0);
    } finally {
      await handle.channel.kill();
    }
  });

  it.each(['win32', 'linux'] as const)(
    'keeps post-exit cleanup idempotent for ordinary Windows and opted-in POSIX owners (%s)',
    async (platform) => {
      setPlatform(platform);
      mockGroupKills(new Set(), vi.fn());
      const child = fakeChild(1234);
      const tracked = new ProcessRegistry().reserve().attach(child, {
        ownsProcessTree: true,
        reportUnverifiedWindowsTree: platform === 'linux',
      });
      child.emit('spawn');
      child.emit('exit', platform === 'win32' ? 1 : 0, null);

      await expect(tracked.terminate()).resolves.toBeUndefined();
      await tracked.registryReleased;
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    'reports Windows cleanup according to taskkillSync success (%s), even after a direct fallback',
    async (success) => {
      setPlatform('win32');
      mockSpawnSync.mockReturnValue({ status: success ? 0 : 1 });
      const child = fakeChild(1234);
      const tracked = new ProcessRegistry().reserve().attach(child, {
        ownsProcessTree: true,
        reportUnverifiedWindowsTree: true,
      });
      child.emit('spawn');
      tracked.killSync();
      child.emit('exit', null, 'SIGKILL');

      if (success) {
        expect(child.kill).not.toHaveBeenCalled();
        await expect(tracked.terminate()).resolves.toBeUndefined();
      } else {
        expect(child.kill).toHaveBeenCalledWith('SIGKILL');
        const failure = tracked.terminate();
        await expect(failure).rejects.toBeInstanceOf(
          ProcessTreeUnverifiedError,
        );
        await expect(failure).rejects.toThrow(
          /exited after Windows process-tree cleanup failed/,
        );
      }
      await tracked.registryReleased;
      expect(mockSpawnSync).toHaveBeenCalledTimes(1);
      expect(mockExecFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    [true, 0, 'before', undefined],
    [false, 0, 'before', undefined],
    [true, 1, 'before', undefined],
    [false, 1, 'before', undefined],
    [true, 1, 'after', false],
    [false, 1, 'after', false],
    // Bun can return true from kill() before delivering a queued natural exit.
    [true, 1, 'after', true],
  ] as const)(
    'handles a root exit (report=%s, code=%i) %s taskkill 128 (kill=%s)',
    async (reportUnverifiedWindowsTree, exitCode, timing, killResult) => {
      setPlatform('win32');
      const child = fakeChild(1234);
      const tracked = new ProcessRegistry().reserve().attach(child, {
        ownsProcessTree: true,
        reportUnverifiedWindowsTree,
      });
      const finish = deferTaskkill();
      const pending = tracked.terminate();
      if (killResult === undefined) {
        child.emit('exit', exitCode, null);
      } else {
        vi.mocked(child.kill).mockReturnValue(killResult);
        setImmediate(() => child.emit('exit', exitCode, null));
      }
      finish(Object.assign(new Error('not found'), { code: 128 }));

      if (reportUnverifiedWindowsTree) {
        await expect(pending).rejects.toBeInstanceOf(
          ProcessTreeUnverifiedError,
        );
      } else if (exitCode !== 0) {
        await expect(pending).rejects.toThrow(
          'process-tree cleanup failed: not found',
        );
      } else {
        await expect(pending).resolves.toBeUndefined();
      }
      if (timing === 'before') {
        expect(child.kill).not.toHaveBeenCalled();
      } else {
        expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      }
      await tracked.registryReleased;
    },
  );

  it('keeps taskkill 128 as a hard failure if the adapter never exits', async () => {
    vi.useFakeTimers();
    setPlatform('win32');
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockReturnValue(false);
    const tracked = new ProcessRegistry().reserve().attach(child, {
      ownsProcessTree: true,
      reportUnverifiedWindowsTree: true,
    });
    const finish = deferTaskkill();
    const pending = tracked.terminate();
    finish(Object.assign(new Error('not found'), { code: 128 }));
    await Promise.all([
      expect(pending).rejects.toThrow('did not exit within 10000ms; not found'),
      vi.advanceTimersByTimeAsync(10_000),
    ]);
    child.emit('exit', 1, null);
    await tracked.registryReleased;
  });

  it('keeps taskkill EACCES as a hard failure after a nonzero adapter exit', async () => {
    setPlatform('win32');
    const child = fakeChild(1234);
    const tracked = new ProcessRegistry().reserve().attach(child, {
      ownsProcessTree: true,
      reportUnverifiedWindowsTree: true,
    });
    const finish = deferTaskkill();
    const pending = tracked.terminate();
    child.emit('exit', 1, null);
    finish(errno('EACCES'));

    await expect(pending).rejects.toThrow(
      'process-tree cleanup failed: EACCES',
    );
    expect(child.kill).not.toHaveBeenCalled();
    await tracked.registryReleased;
  });

  it('preserves a taskkill 128 failure when a direct kill delivers SIGKILL later', async () => {
    setPlatform('win32');
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockImplementation(() => {
      setImmediate(() => child.emit('exit', null, 'SIGKILL'));
      return true;
    });
    const tracked = new ProcessRegistry().reserve().attach(child, {
      ownsProcessTree: true,
      reportUnverifiedWindowsTree: true,
    });
    const finish = deferTaskkill();
    const pending = tracked.terminate();
    finish(Object.assign(new Error('not found'), { code: 128 }));

    await expect(pending).rejects.toThrow(
      'process-tree cleanup failed: not found',
    );
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await tracked.registryReleased;
  });

  it('accepts synchronous proof even when the pending adapter taskkill returns 128', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, {
      ownsProcessTree: true,
      reportUnverifiedWindowsTree: true,
    });
    const finish = deferTaskkill();
    mockSpawnSync.mockReturnValue({ status: 0 });
    const pending = tracked.terminate();
    registry.killAllSync();
    child.emit('exit', 0, null);
    finish(Object.assign(new Error('not found'), { code: 128 }));

    await expect(pending).resolves.toBeUndefined();
    expect(mockSpawnSync).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    await tracked.registryReleased;
  });

  it('reports an owned Windows tree whose root already exited without reusing its PID', async () => {
    setPlatform('win32');
    const child = fakeChild(1234);
    const registry = new ProcessRegistry();
    const released = vi.fn();
    registry.onChildReleased(released);
    const tracked = registry.reserve().attach(child, {
      ownsProcessTree: true,
      reportUnverifiedWindowsTree: true,
    });
    child.emit('spawn');
    child.emit('exit', 0, null);
    // No microtask gap: the registry knows this synchronously.
    await expect(tracked.terminate()).rejects.toThrow(
      /exited before Windows process-tree cleanup/,
    );
    await tracked.registryReleased;
    expect(released).toHaveBeenCalledExactlyOnceWith(tracked);
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('does not report a Windows tree for a failed spawn', async () => {
    setPlatform('win32');
    const child = fakeChild(undefined);
    const tracked = new ProcessRegistry().reserve().attach(child, {
      ownsProcessTree: true,
      reportUnverifiedWindowsTree: true,
    });
    child.emit(
      'error',
      Object.assign(new Error('missing'), { code: 'ENOENT' }),
    );
    await expect(tracked.exited).resolves.toBeUndefined();
    await expect(tracked.terminate()).resolves.toBeUndefined();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('prepares the daemon before killing a live Windows tree', async () => {
    setPlatform('win32');
    const child = fakeChild(1234);
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      callback(null, '', '');
      child.emit('exit', 0, null);
      return new EventEmitter();
    });
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });
    const prepareShutdown = vi.fn(async () => {
      expect(mockExecFile).not.toHaveBeenCalled();
    });
    tracked.prepareShutdown = prepareShutdown;
    await tracked.terminate(true);
    expect(prepareShutdown).toHaveBeenCalledOnce();
    expect(mockExecFile).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'does not reuse a PID that exited during preparation (report=%s)',
    async (reportUnverifiedWindowsTree) => {
      setPlatform('win32');
      const child = fakeChild(1234);
      const registry = new ProcessRegistry();
      const tracked = registry.reserve().attach(child, {
        ownsProcessTree: true,
        reportUnverifiedWindowsTree,
      });
      child.emit('spawn');
      tracked.prepareShutdown = async () => {
        child.emit('exit', 0, null);
      };
      mockExecFile.mockImplementation((...args: unknown[]) => {
        const callback = args[3] as StringExecCallback;
        callback(null, '', '');
        return new EventEmitter();
      });

      const result = tracked.terminate(true);
      if (reportUnverifiedWindowsTree) {
        await expect(result).rejects.toBeInstanceOf(ProcessTreeUnverifiedError);
      } else {
        await expect(result).resolves.toBeUndefined();
      }
      expect(registry.activeProcessCount).toBe(0);
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    },
  );

  it('uses the absolute taskkill path and never retries a PID after exit', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const finish = deferTaskkill();
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });

    const pending = tracked.terminate();
    child.emit('exit', 0, null);
    registry.killAllSync();
    finish();
    await pending;

    expect(mockSpawnSync).not.toHaveBeenCalled();
    expect(registry.activeProcessCount).toBe(0);
    expect(mockExecFile).toHaveBeenCalledWith(
      TASKKILL,
      ['/f', '/t', '/pid', '1234'],
      expect.objectContaining({ windowsHide: true, timeout: 2_000 }),
      expect.any(Function),
    );
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'preserves a hard taskkill failure after direct fallback (report=%s)',
    async (reportUnverifiedWindowsTree) => {
      setPlatform('win32');
      const child = fakeChild(1234);
      mockExecFile.mockImplementation((...args: unknown[]) => {
        const callback = args[3] as StringExecCallback;
        callback(errno('EACCES'), '', '');
        return new EventEmitter();
      });
      vi.mocked(child.kill).mockImplementation(() => {
        child.emit('exit', null, 'SIGKILL');
        return true;
      });
      const tracked = new ProcessRegistry()
        .reserve()
        .attach(child, { ownsProcessTree: true, reportUnverifiedWindowsTree });

      await expect(tracked.terminate()).rejects.toThrow(
        'process-tree cleanup failed: EACCES',
      );
      await tracked.registryReleased;
      await expect(tracked.terminate()).rejects.not.toBeInstanceOf(
        ProcessTreeExitTimeoutError,
      );
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    },
  );

  it.each([true, false])(
    'distinguishes a late Windows exit after taskkill succeeds or fails (success: %s)',
    async (success) => {
      vi.useFakeTimers();
      setPlatform('win32');
      const child = fakeChild(1234);
      mockExecFile.mockImplementation((...args: unknown[]) => {
        const callback = args[3] as StringExecCallback;
        callback(success ? null : errno('EACCES'), '', '');
        return new EventEmitter();
      });
      const tracked = new ProcessRegistry()
        .reserve()
        .attach(child, { ownsProcessTree: true });
      const terminating = tracked.terminate().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);
      const failure = await terminating;
      expect(failure).toMatchObject({
        message: expect.stringContaining('did not exit within 10000ms'),
      });
      expect(failure instanceof ProcessTreeExitTimeoutError).toBe(success);
      child.emit('exit', 0, null);
      await tracked.registryReleased;
    },
  );

  it('uses synchronous Windows taskkill before the direct fallback', () => {
    setPlatform('win32');
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 1,
      stderr: '',
      stdout: '',
    });
    const child = fakeChild(1234);
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });

    tracked.killSync();
    tracked.killSync();

    expect(mockSpawnSync).toHaveBeenCalledOnce();
    expect(mockSpawnSync).toHaveBeenCalledWith(
      TASKKILL,
      ['/f', '/t', '/pid', '1234'],
      expect.objectContaining({ windowsHide: true, timeout: 2_000 }),
    );
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
