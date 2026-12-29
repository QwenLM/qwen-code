/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const childProcessMocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: childProcessMocks.execFile,
  execFileSync: childProcessMocks.execFileSync,
}));

import {
  getGitAvailability,
  isGitAvailable,
  primeGitAvailability,
  resetGitAvailabilityForTesting,
} from './git-availability.js';

describe('git-availability', () => {
  afterEach(() => {
    resetGitAvailabilityForTesting();
    childProcessMocks.execFile.mockReset();
    childProcessMocks.execFileSync.mockReset();
  });

  it('probes git asynchronously once, deduplicates concurrent callers, and feeds the sync cache', async () => {
    let finishProbe: ((error: Error | null) => void) | undefined;
    childProcessMocks.execFile.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        callback: (error: Error | null) => void,
      ) => {
        finishProbe = callback;
      },
    );

    const first = primeGitAvailability();
    const second = getGitAvailability();
    expect(childProcessMocks.execFile).toHaveBeenCalledTimes(1);
    expect(childProcessMocks.execFile).toHaveBeenCalledWith(
      'git',
      ['--version'],
      { timeout: 3000, windowsHide: true },
      expect.any(Function),
    );
    expect(childProcessMocks.execFileSync).not.toHaveBeenCalled();

    finishProbe?.(null);
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);

    expect(isGitAvailable()).toBe(true);
    await expect(getGitAvailability()).resolves.toBe(true);
    expect(childProcessMocks.execFile).toHaveBeenCalledTimes(1);
    expect(childProcessMocks.execFileSync).not.toHaveBeenCalled();
  });

  it('caches false when the async git probe fails and avoids sync fallback', async () => {
    childProcessMocks.execFile.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        callback: (error: Error | null) => void,
      ) => {
        callback(new Error('spawn git ENOENT'));
      },
    );

    await expect(getGitAvailability()).resolves.toBe(false);
    expect(isGitAvailable()).toBe(false);
    expect(childProcessMocks.execFile).toHaveBeenCalledTimes(1);
    expect(childProcessMocks.execFileSync).not.toHaveBeenCalled();
  });

  it('falls back to synchronous probing only when unprimed and shares the cached result with async callers', async () => {
    childProcessMocks.execFileSync.mockReturnValue(Buffer.from('git version'));

    expect(isGitAvailable()).toBe(true);
    await expect(getGitAvailability()).resolves.toBe(true);
    expect(childProcessMocks.execFileSync).toHaveBeenCalledTimes(1);
    expect(childProcessMocks.execFile).not.toHaveBeenCalled();
  });

  it('ignores stale async probe completions that settle after reset', async () => {
    const callbacks: Array<(error: Error | null) => void> = [];
    childProcessMocks.execFile.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        callback: (error: Error | null) => void,
      ) => {
        callbacks.push(callback);
      },
    );

    // Order 1: stale settles BEFORE the fresh probe — must not poison cache or
    // clear the active in-flight promise.
    const first = primeGitAvailability();
    resetGitAvailabilityForTesting();
    const second = primeGitAvailability();

    callbacks[0]?.(new Error('stale failure'));
    await expect(first).resolves.toBe(false);
    expect(primeGitAvailability()).toBe(second);

    callbacks[1]?.(null);
    await expect(second).resolves.toBe(true);
    expect(isGitAvailable()).toBe(true);
    expect(childProcessMocks.execFileSync).not.toHaveBeenCalled();

    // Order 2: stale settles AFTER the fresh probe — must not overwrite the
    // cached true result with the stale false.
    resetGitAvailabilityForTesting();
    const third = primeGitAvailability();
    resetGitAvailabilityForTesting();
    const fourth = primeGitAvailability();

    callbacks[3]?.(null);
    await expect(fourth).resolves.toBe(true);
    callbacks[2]?.(new Error('late stale failure'));
    await expect(third).resolves.toBe(false);
    expect(isGitAvailable()).toBe(true);
    expect(childProcessMocks.execFileSync).not.toHaveBeenCalled();
  });
});
