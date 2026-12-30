/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockExecFile = vi.hoisted(() => vi.fn());
const mockSpawnSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: mockExecFile,
    spawnSync: mockSpawnSync,
  };
});

import {
  ProcessExitError,
  ProcessRegistry,
  ProcessTreeExitTimeoutError,
} from './process-registry.js';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;

type StringExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

function fakeChild(pid: number): ChildProcess {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  }) as unknown as ChildProcess;
}

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    enumerable: true,
    value: platform,
  });
}

function taskkillError(
  code: number | string,
  message: string,
  extra?: { killed?: boolean },
): Error {
  return Object.assign(new Error(message), { code, ...extra });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mockExecFile.mockReset();
  mockSpawnSync.mockReset();
  Object.defineProperty(process, 'platform', originalPlatform);
});

describe('ProcessRegistry — Windows shutdown preparation', () => {
  it('caps Windows shutdown preparation at 500ms and counts it against the 10s exit deadline', async () => {
    vi.useFakeTimers();
    setPlatform('win32');
    const child = fakeChild(1234);
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      callback(null, '', '');
      return new EventEmitter();
    });
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });
    const prepareShutdown = vi.fn(() => new Promise<void>(() => {}));
    tracked.prepareShutdown = prepareShutdown;

    let settled = false;
    const terminating = tracked.terminate(true).catch((error: unknown) => {
      settled = true;
      return error;
    });

    await vi.advanceTimersByTimeAsync(499);
    expect(prepareShutdown).toHaveBeenCalledOnce();
    expect(mockExecFile).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(mockExecFile).toHaveBeenCalledWith(
      TASKKILL,
      ['/f', '/t', '/pid', '1234'],
      expect.objectContaining({ windowsHide: true, timeout: 2_000 }),
      expect.any(Function),
    );

    await vi.advanceTimersByTimeAsync(9_499);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const failure = await terminating;
    expect(failure).toBeInstanceOf(ProcessTreeExitTimeoutError);
    expect(failure).toMatchObject({
      message: expect.stringContaining('did not exit within 10000ms'),
    });
    child.emit('exit', 0, null);
    await tracked.registryReleased;
  });

  it('finishes Windows shutdown cleanly when the child exits on its own during prepare', async () => {
    vi.useFakeTimers();
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      callback(
        taskkillError(128, 'ERROR: The process "1234" not found.'),
        '',
        '',
      );
      return new EventEmitter();
    });
    tracked.prepareShutdown = vi.fn(() => new Promise<void>(() => {}));

    const closing = registry.shutdown();
    await vi.advanceTimersByTimeAsync(0);
    expect(tracked.prepareShutdown).toHaveBeenCalledOnce();

    child.emit('exit', 0, null);
    await closing;
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(registry.activeProcessCount).toBe(0);
  });

  it('skips async taskkill when killAllSync taskkillSync succeeded before exit is emitted', async () => {
    vi.useFakeTimers();
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      callback(
        taskkillError(128, 'ERROR: The process "1234" not found.'),
        '',
        '',
      );
      return new EventEmitter();
    });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 0,
      stderr: '',
      stdout: '',
    });
    let releasePrepare!: () => void;
    tracked.prepareShutdown = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releasePrepare = resolve;
        }),
    );

    const closing = registry.shutdown();
    await vi.advanceTimersByTimeAsync(0);
    registry.killAllSync();
    // Prepare settles before Node delivers the child's exit event.
    releasePrepare();
    await vi.advanceTimersByTimeAsync(10);
    expect(mockExecFile).not.toHaveBeenCalled();

    child.emit('exit', 0, null);
    await closing;
    expect(registry.activeProcessCount).toBe(0);
  });

  it('reports tree cleanup failure when killAllSync taskkillSync fails and falls back to direct kill', async () => {
    vi.useFakeTimers();
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockImplementation(() => {
      child.emit('exit', 0, null);
      return true;
    });
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 1,
      stderr: 'Access is denied.',
      stdout: '',
    });
    tracked.prepareShutdown = vi.fn(() => new Promise<void>(() => {}));

    const closing = registry.shutdown().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    registry.killAllSync();

    const failure = (await closing) as AggregateError;
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors[0]).not.toBeInstanceOf(ProcessExitError);
    expect(String(failure.errors[0])).toContain('process-tree cleanup failed');
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(registry.activeProcessCount).toBe(0);
  });

  it.each([
    ['exit 128 not-found', taskkillError(128, 'not found'), false],
    ['exit 1 access-denied', taskkillError(1, 'Access is denied.'), true],
    ['EACCES', taskkillError('EACCES', 'EACCES'), true],
    ['timeout', taskkillError(128, 'timed out', { killed: true }), true],
  ] as const)(
    'handles in-flight Windows taskkill %s after root exits',
    async (_label, error, shouldReject) => {
      setPlatform('win32');
      const registry = new ProcessRegistry();
      const child = fakeChild(1234);
      const tracked = registry
        .reserve()
        .attach(child, { ownsProcessTree: true });
      let finishTaskkill: StringExecCallback | undefined;
      mockExecFile.mockImplementation((...args: unknown[]) => {
        finishTaskkill = args[3] as StringExecCallback;
        return new EventEmitter();
      });
      tracked.prepareShutdown = vi.fn(async () => {});

      const closing = registry.shutdown();
      await vi.waitFor(() => expect(finishTaskkill).toBeDefined());
      child.emit('exit', 0, null);
      finishTaskkill!(error, '', '');

      if (shouldReject) {
        const failure = (await closing.catch(
          (err: unknown) => err,
        )) as AggregateError;
        expect(failure).toBeInstanceOf(AggregateError);
        expect(failure.errors[0]).not.toBeInstanceOf(ProcessExitError);
        expect(String(failure.errors[0])).toContain(
          'process-tree cleanup failed',
        );
      } else {
        await expect(closing).resolves.toBeUndefined();
        expect(child.kill).not.toHaveBeenCalled();
      }
      expect(registry.activeProcessCount).toBe(0);
    },
  );

  it('does not let a concurrent killAllSync after root exit mask an in-flight taskkill failure', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    let finishTaskkill: StringExecCallback | undefined;
    mockExecFile.mockImplementation((...args: unknown[]) => {
      finishTaskkill = args[3] as StringExecCallback;
      return new EventEmitter();
    });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 128,
      stderr: 'not found',
      stdout: '',
    });
    tracked.prepareShutdown = vi.fn(async () => {});

    const closing = registry.shutdown();
    await vi.waitFor(() => expect(finishTaskkill).toBeDefined());
    child.emit('exit', 0, null);
    registry.killAllSync();
    finishTaskkill!(taskkillError(1, 'Access is denied.'), '', '');

    const failure = (await closing.catch(
      (err: unknown) => err,
    )) as AggregateError;
    expect(mockSpawnSync).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors[0]).not.toBeInstanceOf(ProcessExitError);
    expect(String(failure.errors[0])).toContain('process-tree cleanup failed');
    expect(registry.activeProcessCount).toBe(0);
  });

  it('still reports tree cleanup failure when killSync fails before terminate is called', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockImplementation(() => {
      child.emit('exit', 0, null);
      return true;
    });
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 1,
      stderr: 'Access is denied.',
      stdout: '',
    });

    tracked.killSync();
    const failure = await tracked.terminate().catch((err: unknown) => err);
    expect(failure).not.toBeInstanceOf(ProcessExitError);
    expect(String(failure)).toContain('process-tree cleanup failed');
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(registry.activeProcessCount).toBe(0);
  });

  it('resolves cleanly when in-flight taskkill returns 128 before exit(0) is delivered', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockReturnValue(false);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    let finishTaskkill: StringExecCallback | undefined;
    mockExecFile.mockImplementation((...args: unknown[]) => {
      finishTaskkill = args[3] as StringExecCallback;
      return new EventEmitter();
    });
    tracked.prepareShutdown = vi.fn(async () => {});

    const closing = registry.shutdown();
    await vi.waitFor(() => expect(finishTaskkill).toBeDefined());
    finishTaskkill!(taskkillError(128, 'not found', { killed: false }), '', '');
    setImmediate(() => child.emit('exit', 0, null));

    await expect(closing).resolves.toBeUndefined();
    expect(registry.activeProcessCount).toBe(0);
  });

  it.each(['sync-direct-kill', 'async-sigkill-exit'] as const)(
    'reports cleanup failure when taskkill returns 128 and child only exits via direct kill (%s)',
    async (mode) => {
      setPlatform('win32');
      const registry = new ProcessRegistry();
      const child = fakeChild(1234);
      vi.mocked(child.kill).mockImplementation(() => {
        if (mode === 'sync-direct-kill') {
          child.emit('exit', 0, null);
        } else {
          setImmediate(() => child.emit('exit', null, 'SIGKILL'));
        }
        return true;
      });
      const tracked = registry
        .reserve()
        .attach(child, { ownsProcessTree: true });
      let finishTaskkill: StringExecCallback | undefined;
      mockExecFile.mockImplementation((...args: unknown[]) => {
        finishTaskkill = args[3] as StringExecCallback;
        return new EventEmitter();
      });
      tracked.prepareShutdown = vi.fn(async () => {});

      const closing = registry.shutdown().catch((err: unknown) => err);
      await vi.waitFor(() => expect(finishTaskkill).toBeDefined());
      finishTaskkill!(
        taskkillError(128, 'not found', { killed: false }),
        '',
        '',
      );

      const failure = (await closing) as AggregateError;
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.errors[0]).not.toBeInstanceOf(ProcessExitError);
      expect(String(failure.errors[0])).toContain(
        'process-tree cleanup failed',
      );
      expect(registry.activeProcessCount).toBe(0);
    },
  );

  it('resolves cleanly when killSync taskkillSync returns 128 before a clean exit(0)', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockReturnValue(false);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 128,
      stderr: 'not found',
      stdout: '',
    });

    tracked.killSync();
    child.emit('exit', 0, null);
    await expect(tracked.terminate()).resolves.toBeUndefined();
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(registry.activeProcessCount).toBe(0);
  });

  it('reports cleanup failure when killSync taskkillSync returns 128 and child exits via SIGKILL', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 128,
      stderr: 'not found',
      stdout: '',
    });

    tracked.killSync();
    child.emit('exit', null, 'SIGKILL');
    const failure = await tracked.terminate().catch((err: unknown) => err);
    expect(failure).not.toBeInstanceOf(ProcessExitError);
    expect(String(failure)).toContain('process-tree cleanup failed');
    expect(registry.activeProcessCount).toBe(0);
  });

  it('ignores in-flight taskkill rejection when concurrent killAllSync succeeded', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    let finishTaskkill: StringExecCallback | undefined;
    mockExecFile.mockImplementation((...args: unknown[]) => {
      finishTaskkill = args[3] as StringExecCallback;
      return new EventEmitter();
    });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 0,
      stderr: '',
      stdout: '',
    });
    tracked.prepareShutdown = vi.fn(async () => {});

    const closing = registry.shutdown();
    await vi.waitFor(() => expect(finishTaskkill).toBeDefined());
    registry.killAllSync();
    finishTaskkill!(taskkillError(128, 'not found'), '', '');
    child.emit('exit', 0, null);

    await expect(closing).resolves.toBeUndefined();
    expect(child.kill).not.toHaveBeenCalled();
    expect(registry.activeProcessCount).toBe(0);
  });

  it('does not ignore in-flight taskkill 128 after a failed concurrent killAllSync', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockReturnValue(true);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    let finishTaskkill: StringExecCallback | undefined;
    mockExecFile.mockImplementation((...args: unknown[]) => {
      finishTaskkill = args[3] as StringExecCallback;
      return new EventEmitter();
    });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 1,
      stderr: 'Access is denied.',
      stdout: '',
    });
    tracked.prepareShutdown = vi.fn(async () => {});

    const closing = registry.shutdown().catch((err: unknown) => err);
    await vi.waitFor(() => expect(finishTaskkill).toBeDefined());
    registry.killAllSync();
    child.emit('exit', 0, null);
    finishTaskkill!(taskkillError(128, 'not found'), '', '');

    const failure = (await closing) as AggregateError;
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors[0]).not.toBeInstanceOf(ProcessExitError);
    expect(String(failure.errors[0])).toContain('process-tree cleanup failed');
    expect(registry.activeProcessCount).toBe(0);
  });

  it('reports cleanup failure when concurrent killAllSync gets 128, child exits via SIGKILL, and in-flight taskkill gets 128', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockReturnValue(true);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    let finishTaskkill: StringExecCallback | undefined;
    mockExecFile.mockImplementation((...args: unknown[]) => {
      finishTaskkill = args[3] as StringExecCallback;
      return new EventEmitter();
    });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 128,
      stderr: 'not found',
      stdout: '',
    });
    tracked.prepareShutdown = vi.fn(async () => {});

    const closing = registry.shutdown().catch((err: unknown) => err);
    await vi.waitFor(() => expect(finishTaskkill).toBeDefined());
    registry.killAllSync();
    child.emit('exit', null, 'SIGKILL');
    finishTaskkill!(taskkillError(128, 'not found', { killed: false }), '', '');

    const failure = (await closing) as AggregateError;
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors[0]).not.toBeInstanceOf(ProcessExitError);
    expect(String(failure.errors[0])).toContain('process-tree cleanup failed');
    expect(registry.activeProcessCount).toBe(0);
  });

  it('preserves a successful async taskkill against a subsequent failed killAllSync', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    let finishTaskkill: StringExecCallback | undefined;
    mockExecFile.mockImplementation((...args: unknown[]) => {
      finishTaskkill = args[3] as StringExecCallback;
      return new EventEmitter();
    });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 1,
      stderr: 'Access is denied.',
      stdout: '',
    });
    tracked.prepareShutdown = vi.fn(async () => {});

    const closing = registry.shutdown();
    await vi.waitFor(() => expect(finishTaskkill).toBeDefined());
    finishTaskkill!(null, '', '');
    await Promise.resolve();
    registry.killAllSync();
    child.emit('exit', 0, null);

    await expect(closing).resolves.toBeUndefined();
    expect(mockSpawnSync).not.toHaveBeenCalled();
    expect(registry.activeProcessCount).toBe(0);
  });

  it('preserves a successful async taskkill even after an earlier concurrent killAllSync failed', async () => {
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockReturnValue(false);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    let finishTaskkill: StringExecCallback | undefined;
    mockExecFile.mockImplementation((...args: unknown[]) => {
      finishTaskkill = args[3] as StringExecCallback;
      return new EventEmitter();
    });
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 1,
      stderr: 'Access is denied.',
      stdout: '',
    });
    tracked.prepareShutdown = vi.fn(async () => {});

    const closing = registry.shutdown();
    await vi.waitFor(() => expect(finishTaskkill).toBeDefined());
    registry.killAllSync();
    finishTaskkill!(null, '', '');
    child.emit('exit', 0, null);

    await expect(closing).resolves.toBeUndefined();
    expect(registry.activeProcessCount).toBe(0);
  });

  it.each(['clean', 'unclean', 'late'] as const)(
    'uses a successful killAllSync after async taskkill failed (%s exit)',
    async (exit) => {
      vi.useFakeTimers();
      setPlatform('win32');
      const registry = new ProcessRegistry();
      const child = fakeChild(1234);
      vi.mocked(child.kill).mockReturnValue(false);
      const tracked = registry
        .reserve()
        .attach(child, { ownsProcessTree: true });
      mockExecFile.mockImplementation((...args: unknown[]) => {
        const callback = args[3] as StringExecCallback;
        callback(taskkillError(1, 'Access is denied.'), '', '');
        return new EventEmitter();
      });
      mockSpawnSync.mockReturnValue({ status: 0 });

      const closing = tracked.terminate().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      registry.killAllSync();
      expect(mockSpawnSync).toHaveBeenCalledOnce();

      if (exit === 'late') {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await closing).toBeInstanceOf(ProcessTreeExitTimeoutError);
        child.emit('exit', 0, null);
      } else {
        child.emit('exit', exit === 'clean' ? 0 : 1, null);
        if (exit === 'clean') expect(await closing).toBeUndefined();
        else expect(await closing).toBeInstanceOf(ProcessExitError);
      }
      expect(registry.activeProcessCount).toBe(0);
    },
  );

  it('reports cleanup failure when the child crashes uncleanly during Windows prepare', async () => {
    vi.useFakeTimers();
    setPlatform('win32');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    tracked.prepareShutdown = vi.fn(() => new Promise<void>(() => {}));

    const closing = registry.shutdown().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(0);
    child.emit('exit', 1, null);

    const failure = (await closing) as AggregateError;
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors[0]).not.toBeInstanceOf(ProcessExitError);
    expect(String(failure.errors[0])).toContain('process-tree cleanup failed');
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(registry.activeProcessCount).toBe(0);
  });
});
