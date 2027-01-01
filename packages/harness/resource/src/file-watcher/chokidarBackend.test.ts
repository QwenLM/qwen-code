/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChokidarBackendPool } from './chokidarBackend.js';
import { FileSystemWatcher } from './fileWatcher.js';

const mocks = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock('chokidar', () => ({ watch: mocks.watch }));

// Some assertions are captured without `await` on purpose: the handler must
// attach before fake timers advance, so the rejection is never unhandled. The
// captured promise is awaited further down in each of those cases.
afterEach(() => vi.useRealTimers());

function createPool() {
  const backend = Object.assign(new EventEmitter(), {
    add: vi.fn(), close: vi.fn(async () => {}), unwatch: vi.fn(),
  });
  mocks.watch.mockReturnValue(backend);
  const onError = vi.fn();
  const pool = new ChokidarBackendPool({ onError }, vi.fn(), () => false);
  pool.start();
  pool.retain(process.cwd(), false, 2);
  return { pool, backend, onError };
}

describe('Chokidar startup lifecycle', () => {
  it('clears the deadline after success and keeps reporting runtime errors', async () => {
    vi.useFakeTimers();
    const { pool, backend, onError } = createPool();
    backend.emit('ready');
    const pending = pool.ready();
    await vi.advanceTimersByTimeAsync(10000);
    await pending;
    expect(onError).not.toHaveBeenCalled();
    expect(backend.close).not.toHaveBeenCalled();
    const error = new Error('runtime failure');
    backend.emit('error', error);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    await pool.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('remembers ready emitted before the caller waits, including repeated waits', async () => {
    vi.useFakeTimers();
    const { pool, backend } = createPool();
    try {
      backend.emit('ready');
      for (let i = 0; i < 2; i++) {
        // oxlint-disable-next-line vitest/valid-expect
        const result = expect(pool.ready()).resolves.toBeUndefined();
        await vi.runAllTimersAsync();
        await result;
      }
    } finally { await pool.stop(); }
  });

  it('keeps waiting after a recoverable warning and still catches a later fatal error', async () => {
    const { pool, backend } = createPool();
    const error = Object.assign(new Error('I/O error'), { code: 'EIO' });
    try {
      backend.emit('error', Object.assign(new Error('cycle'), { code: 'ELOOP' }));
      backend.emit('error', error);
      await expect(pool.ready()).rejects.toBe(error);
    } finally { await pool.stop(); }
  });

  it('settles pending startup when stopped', async () => {
    const { pool } = createPool();
    // oxlint-disable-next-line vitest/valid-expect
    const pending = expect(pool.ready()).rejects.toThrow('Watcher stopped before ready');
    await pool.stop();
    await pending;
  });

  it('does not allocate a backend for a missing anchor', async () => {
    mocks.watch.mockClear();
    const pool = new ChokidarBackendPool({}, vi.fn(), () => false);
    pool.start();
    pool.retain(`${process.cwd()}/nonexistent-watcher-anchor`, false);
    await pool.ready();
    expect(mocks.watch).not.toHaveBeenCalled();
    await pool.stop();
  });

  it('closes the Chokidar instance when its last anchor is released, settles pending ready(), and absorbs late errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chokidar-last-anchor-'));
    try {
      const closeFailure = new Error('network handle close failed');
      const onError = vi.fn();
      const backend = new EventEmitter();
      const decorated = Object.assign(backend, {
        add: vi.fn(),
        unwatch: vi.fn(),
        close: vi.fn(async () => {
          // Real Chokidar calls removeAllListeners() synchronously inside close().
          backend.removeAllListeners();
          throw closeFailure;
        }),
      });
      mocks.watch.mockReturnValue(decorated);
      const pool = new ChokidarBackendPool({ onError }, vi.fn(), () => false);
      pool.start();
      pool.retain(dir, false, 2);
      const pendingReady = pool.ready();

      // Releasing the last anchor before Chokidar emits 'ready' must close the
      // instance and resolve pending ready() cleanly rather than rejecting.
      pool.release(dir, false, 2);
      await expect(pendingReady).resolves.toBeUndefined();
      expect(decorated.close).toHaveBeenCalledTimes(1);
      expect(decorated.unwatch).not.toHaveBeenCalled();

      // Late OS error arriving after close() and async close() rejection must
      // never surface as ERR_UNHANDLED_ERROR or unhandledRejection.
      expect(() =>
        decorated.emit(
          'error',
          Object.assign(new Error('UNKNOWN'), { code: 'UNKNOWN' }),
        ),
      ).not.toThrow();
      await pool.stop();
      expect(onError).toHaveBeenCalledWith(closeFailure);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('closes sibling backends on startup failure and can start again', async () => {
  vi.useFakeTimers();
  const backends: Array<ReturnType<typeof createPool>['backend']> = [];
  mocks.watch.mockImplementation(() => {
    const backend = Object.assign(new EventEmitter(), {
      add: vi.fn(), close: vi.fn(async () => {}), unwatch: vi.fn(),
    });
    backends.push(backend);
    return backend;
  });
  const watcher = new FileSystemWatcher({ usePolling: true });
  watcher.watch({ path: process.cwd(), depth: 1 }, vi.fn());
  watcher.watch({ path: process.cwd(), depth: 2 }, vi.fn());
  try {
    const error = Object.assign(new Error('watch limit'), { code: 'EMFILE' });
    // oxlint-disable-next-line vitest/valid-expect
    const failed = expect(watcher.start()).rejects.toBe(error);
    expect(backends).toHaveLength(2);
    backends[0].emit('error', error);
    await failed;
    for (const backend of backends) expect(backend.close).toHaveBeenCalledTimes(1);
    const restarted = watcher.start();
    expect(backends).toHaveLength(4);
    backends[2].emit('ready');
    backends[3].emit('ready');
    await vi.advanceTimersByTimeAsync(100);
    await restarted;
  } finally { await watcher.stop(); }
  expect(vi.getTimerCount()).toBe(0);
});
