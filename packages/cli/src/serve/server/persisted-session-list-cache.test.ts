/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import type { BridgeSessionSummary } from '../acp-session-bridge.js';
import {
  PersistedSessionListCache,
  isSessionCatalogRelevantFilename,
  type PersistedSessionListLookup,
  type PersistedSessionListScope,
  type PersistedSessionListSnapshot,
  type PersistedSessionPromptTimeEntry,
  type WatchSessionListDirectory,
} from './persisted-session-list-cache.js';

const SCOPE: PersistedSessionListScope = {
  runtimeBaseDir: '/runtime/one',
  workspaceCwd: '/workspace/one',
  archiveState: 'active',
};

function snapshot(count = 1): PersistedSessionListSnapshot {
  return {
    sessions: Array.from({ length: count }, (_, index) => ({
      sessionId: `session-${index}`,
      workspaceCwd: SCOPE.workspaceCwd,
      createdAt: '2026-08-10T00:00:00.000Z',
      clientCount: 0,
      hasActivePrompt: false,
    })),
    truncated: false,
    scanPages: 1,
    scanDurationMs: 10,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PersistedSessionListCache', () => {
  it('single-flights concurrent loads for the same scope', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const load = deferred<PersistedSessionListSnapshot>();
    const loader = vi.fn(() => load.promise);
    const lookups = await Promise.all(
      Array.from({ length: 5 }, () => cache.lookup(SCOPE, loader)),
    );

    expect(lookups.map((lookup) => lookup.status)).toEqual([
      'scan',
      'single_flight',
      'single_flight',
      'single_flight',
      'single_flight',
    ]);
    for (const lookup of lookups.slice(1)) {
      expect(lookup.promise).not.toBe(lookups[0]!.promise);
    }
    expect(loader).toHaveBeenCalledTimes(1);
    load.resolve(snapshot());
    await expect(
      Promise.all(lookups.map((lookup) => lookup.promise)),
    ).resolves.toHaveLength(5);
    expect(loader).toHaveBeenCalledTimes(1);
    cache.clear();
  });

  it('cancels one waiter without aborting the shared load', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const load = deferred<PersistedSessionListSnapshot>();
    let loadSignal: AbortSignal | undefined;
    const loader = vi.fn((signal: AbortSignal) => {
      loadSignal = signal;
      return load.promise;
    });
    const leaderController = new AbortController();
    const reason = new Error('leader disconnected');
    const [leader, follower] = await Promise.all([
      cache.lookup(SCOPE, loader, { signal: leaderController.signal }),
      cache.lookup(SCOPE, loader),
    ]);

    await Promise.resolve();
    leaderController.abort(reason);
    await expect(leader.promise).rejects.toBe(reason);
    expect(loadSignal?.aborted).toBe(false);

    load.resolve(snapshot());
    await expect(follower.promise).resolves.toEqual(snapshot());
    expect((await cache.lookup(SCOPE, loader)).status).toBe('cache_hit');
    cache.clear();
  });

  it('preserves a null caller abort reason', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const controller = new AbortController();
    const lookupPromise = cache.lookup(SCOPE, async () => snapshot(), {
      signal: controller.signal,
    });

    controller.abort(null);

    const lookup = await lookupPromise;
    await expect(lookup.promise).rejects.toBeNull();
    cache.clear();
  });

  it('keeps the load result when it settles before caller cancellation', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const load = deferred<PersistedSessionListSnapshot>();
    const controller = new AbortController();
    const reason = new Error('late caller cancellation');
    const completed = snapshot();
    const sessions = completed.sessions;
    Object.defineProperty(completed, 'sessions', {
      get() {
        controller.abort(reason);
        return sessions;
      },
    });
    const lookup = await cache.lookup(SCOPE, () => load.promise, {
      signal: controller.signal,
    });

    load.resolve(completed);

    await expect(lookup.promise).resolves.toBe(completed);
    expect(controller.signal.aborted).toBe(true);
    cache.clear();
  });

  it('does not start a load when its only waiter cancels before the loader microtask', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const controller = new AbortController();
    const reason = new Error('cancel before start');
    const loader = vi.fn(async () => snapshot());
    const lookupPromise = cache.lookup(SCOPE, loader, {
      signal: controller.signal,
    });

    controller.abort(reason);
    const lookup = await lookupPromise;
    await expect(lookup.promise).rejects.toBe(reason);
    await Promise.resolve();
    expect(loader).not.toHaveBeenCalled();

    const retry = await cache.lookup(SCOPE, loader);
    expect(retry.status).toBe('scan');
    await retry.promise;
    cache.clear();
  });

  it('detaches an aborted load so a new scan can start immediately', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const oldLoad = deferred<PersistedSessionListSnapshot>();
    const newLoad = deferred<PersistedSessionListSnapshot>();
    let oldLoadSignal: AbortSignal | undefined;
    const loader = vi
      .fn<(signal: AbortSignal) => Promise<PersistedSessionListSnapshot>>()
      .mockImplementationOnce((signal) => {
        oldLoadSignal = signal;
        return oldLoad.promise;
      })
      .mockImplementationOnce(() => newLoad.promise);
    const controller = new AbortController();
    const reason = new Error('last waiter disconnected');
    const oldLookup = await cache.lookup(SCOPE, loader, {
      signal: controller.signal,
    });
    await Promise.resolve();

    controller.abort(reason);
    await expect(oldLookup.promise).rejects.toBe(reason);
    expect(oldLoadSignal?.aborted).toBe(true);
    const newLookup = await cache.lookup(SCOPE, loader);
    expect(newLookup.status).toBe('scan');
    await Promise.resolve();
    expect(loader).toHaveBeenCalledTimes(2);

    oldLoad.resolve(snapshot(1));
    await Promise.resolve();
    expect((await cache.lookup(SCOPE, loader)).status).toBe('single_flight');
    newLoad.resolve(snapshot(2));
    await newLookup.promise;
    expect((await cache.lookup(SCOPE, loader)).status).toBe('cache_hit');
    cache.clear();
  });

  it('does not let a detached load rejection clear its replacement', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const oldLoad = deferred<PersistedSessionListSnapshot>();
    const newLoad = deferred<PersistedSessionListSnapshot>();
    const loader = vi
      .fn<(signal: AbortSignal) => Promise<PersistedSessionListSnapshot>>()
      .mockImplementationOnce(() => oldLoad.promise)
      .mockImplementationOnce(() => newLoad.promise);
    const controller = new AbortController();
    const reason = new Error('old waiter gone');
    const oldLookup = await cache.lookup(SCOPE, loader, {
      signal: controller.signal,
    });
    await Promise.resolve();

    controller.abort(reason);
    await expect(oldLookup.promise).rejects.toBe(reason);
    const newLookup = await cache.lookup(SCOPE, loader);
    await Promise.resolve();
    oldLoad.reject(new Error('late old failure'));
    await Promise.resolve();
    expect((await cache.lookup(SCOPE, loader)).status).toBe('single_flight');

    newLoad.resolve(snapshot());
    await newLookup.promise;
    cache.clear();
  });

  it('rejects an already-aborted caller without creating a slot or load', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const controller = new AbortController();
    const reason = new Error('already gone');
    controller.abort(reason);
    const loader = vi.fn(async () => snapshot());

    await expect(
      cache.lookup(SCOPE, loader, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(loader).not.toHaveBeenCalled();
    const lookup = await cache.lookup(SCOPE, loader);
    expect(lookup.status).toBe('scan');
    await lookup.promise;
    cache.clear();
  });

  it('honors cancellation before delivering a cache hit', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const loader = vi.fn(async () => snapshot());
    await (
      await cache.lookup(SCOPE, loader)
    ).promise;
    const controller = new AbortController();
    const reason = new Error('cache-hit caller disconnected');
    const lookupPromise = cache.lookup(SCOPE, loader, {
      signal: controller.signal,
    });

    controller.abort(reason);
    const lookup = await lookupPromise;
    await expect(lookup.promise).rejects.toBe(reason);
    expect(loader).toHaveBeenCalledTimes(1);
    cache.clear();
  });

  it('does not retain loader failures', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const error = new Error('scan failed');
    const loader = vi
      .fn<() => Promise<PersistedSessionListSnapshot>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(snapshot());
    const [first, joined] = await Promise.all([
      cache.lookup(SCOPE, loader),
      cache.lookup(SCOPE, loader),
    ]);

    const results = await Promise.allSettled([first.promise, joined.promise]);
    expect(results).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
    const retry = await cache.lookup(SCOPE, loader);
    expect(retry.status).toBe('scan');
    await retry.promise;
    expect(loader).toHaveBeenCalledTimes(2);
    cache.clear();
  });

  it('uses a non-sliding TTL measured from load completion', async () => {
    vi.useFakeTimers();
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const loader = vi.fn(async () => snapshot());
    await (
      await cache.lookup(SCOPE, loader)
    ).promise;

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await cache.lookup(SCOPE, loader)).toMatchObject({
      status: 'cache_hit',
      cacheAgeMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_001);
    expect((await cache.lookup(SCOPE, loader)).status).toBe('scan');
    cache.clear();
  });

  it('rejects an installed value when its read-path age reaches the TTL', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const cache = new PersistedSessionListCache(2_000, 50_000);
    await (
      await cache.lookup(SCOPE, async () => snapshot())
    ).promise;

    now.mockReturnValue(3_000);
    const reload = deferred<PersistedSessionListSnapshot>();
    const lookup = await cache.lookup(SCOPE, () => reload.promise);
    expect(lookup.status).toBe('scan');

    reload.resolve(snapshot());
    await lookup.promise;
    cache.clear();
  });

  it('isolates archive state, runtime root, and workspace', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const loader = vi.fn(async () => snapshot());
    const scopes: PersistedSessionListScope[] = [
      SCOPE,
      { ...SCOPE, archiveState: 'archived' },
      { ...SCOPE, runtimeBaseDir: '/runtime/two' },
      { ...SCOPE, workspaceCwd: '/workspace/two' },
    ];

    await Promise.all(
      scopes.map(async (scope) => (await cache.lookup(scope, loader)).promise),
    );
    expect(loader).toHaveBeenCalledTimes(4);
    cache.clear();
  });

  it('does not let an invalidated load install or clear a newer load', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const oldLoad = deferred<PersistedSessionListSnapshot>();
    const newLoad = deferred<PersistedSessionListSnapshot>();
    let oldLoadSignal: AbortSignal | undefined;
    const loader = vi
      .fn<(signal: AbortSignal) => Promise<PersistedSessionListSnapshot>>()
      .mockImplementationOnce((signal) => {
        oldLoadSignal = signal;
        return oldLoad.promise;
      })
      .mockImplementationOnce(() => newLoad.promise);

    const oldLookup = await cache.lookup(SCOPE, loader);
    await Promise.resolve();
    cache.invalidate(SCOPE);
    expect(oldLoadSignal?.aborted).toBe(false);
    const newLookup = await cache.lookup(SCOPE, loader);
    expect(newLookup.status).toBe('scan');
    oldLoad.resolve(snapshot(1));
    await oldLookup.promise;

    expect((await cache.lookup(SCOPE, loader)).status).toBe('single_flight');
    newLoad.resolve(snapshot(2));
    await newLookup.promise;
    expect((await cache.lookup(SCOPE, loader)).status).toBe('cache_hit');
    expect(loader).toHaveBeenCalledTimes(2);
    cache.clear();
  });

  it('does not let an old rejection clear a newer load', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const oldLoad = deferred<PersistedSessionListSnapshot>();
    const newLoad = deferred<PersistedSessionListSnapshot>();
    const loader = vi
      .fn<() => Promise<PersistedSessionListSnapshot>>()
      .mockImplementationOnce(() => oldLoad.promise)
      .mockImplementationOnce(() => newLoad.promise);

    const oldLookup = await cache.lookup(SCOPE, loader);
    cache.invalidate(SCOPE);
    const newLookup = await cache.lookup(SCOPE, loader);
    expect(newLookup.status).toBe('scan');
    oldLoad.reject(new Error('old failure'));
    await expect(oldLookup.promise).rejects.toThrow('old failure');
    expect((await cache.lookup(SCOPE, loader)).status).toBe('single_flight');
    newLoad.resolve(snapshot());
    await newLookup.promise;
    cache.clear();
  });

  it('evicts the oldest retained snapshot to honor the global cap', async () => {
    vi.useFakeTimers();
    const cache = new PersistedSessionListCache(10_000, 2);
    const firstLoader = vi.fn(async () => snapshot(2));
    const secondLoader = vi.fn(async () => snapshot(1));
    await (
      await cache.lookup(SCOPE, firstLoader)
    ).promise;
    await vi.advanceTimersByTimeAsync(1);
    const secondScope = { ...SCOPE, workspaceCwd: '/workspace/two' };
    await (
      await cache.lookup(secondScope, secondLoader)
    ).promise;

    const reload = deferred<PersistedSessionListSnapshot>();
    const evictedLookup = await cache.lookup(SCOPE, () => reload.promise);
    expect(evictedLookup.status).toBe('scan');
    expect((await cache.lookup(secondScope, secondLoader)).status).toBe(
      'cache_hit',
    );
    cache.clear();
    reload.resolve(snapshot(2));
    await evictedLookup.promise;
  });

  it('reclaims retained-summary capacity when evicting a snapshot', async () => {
    vi.useFakeTimers();
    const cache = new PersistedSessionListCache(10_000, 3);
    const firstScope = { ...SCOPE, workspaceCwd: '/workspace/first' };
    const secondScope = { ...SCOPE, workspaceCwd: '/workspace/second' };
    const thirdScope = { ...SCOPE, workspaceCwd: '/workspace/third' };

    await (
      await cache.lookup(firstScope, async () => snapshot(2))
    ).promise;
    await vi.advanceTimersByTimeAsync(1);
    await (
      await cache.lookup(secondScope, async () => snapshot(2))
    ).promise;
    await (
      await cache.lookup(thirdScope, async () => snapshot(1))
    ).promise;

    expect(
      (await cache.lookup(secondScope, async () => snapshot(2))).status,
    ).toBe('cache_hit');
    expect(
      (await cache.lookup(thirdScope, async () => snapshot(1))).status,
    ).toBe('cache_hit');
    cache.clear();
  });

  it('serves but does not retain a snapshot larger than the cap', async () => {
    const cache = new PersistedSessionListCache(2_000, 1);
    const loader = vi.fn(async () => snapshot(2));
    await expect(
      (await cache.lookup(SCOPE, loader)).promise,
    ).resolves.toMatchObject({
      sessions: expect.any(Array),
    });
    expect((await cache.lookup(SCOPE, loader)).status).toBe('scan');
    cache.clear();
  });

  it('unrefs expiry timers and clears retained values', async () => {
    const cache = new PersistedSessionListCache(10_000, 50_000);
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    await (
      await cache.lookup(SCOPE, async () => snapshot())
    ).promise;
    const timer = timerSpy.mock.results.at(-1)?.value as
      | ReturnType<typeof setTimeout>
      | undefined;
    expect(timer?.hasRef()).toBe(false);

    cache.clear();
    const retry = await cache.lookup(SCOPE, async () => snapshot());
    expect(retry.status).toBe('scan');
    await retry.promise;
    cache.clear();
  });

  describe('directory watcher freshness', () => {
    interface FakeWatcher {
      dir: string;
      emit: (filename: string | null) => void;
      emitError: () => void;
      closed: boolean;
    }

    function createWatcherHarness() {
      const watchers: FakeWatcher[] = [];
      const watchDirectory: WatchSessionListDirectory = (
        dir,
        onEvent,
        onError,
      ) => {
        const entry: FakeWatcher = {
          dir,
          emit: onEvent,
          emitError: onError,
          closed: false,
        };
        watchers.push(entry);
        return {
          close: () => {
            entry.closed = true;
          },
        };
      };
      return { watchers, watchDirectory };
    }

    it('filters catalog-relevant filenames accurately', () => {
      expect(isSessionCatalogRelevantFilename('abc.jsonl')).toBe(true);
      expect(isSessionCatalogRelevantFilename('abc.title.json')).toBe(true);
      expect(isSessionCatalogRelevantFilename(null)).toBe(true);
      expect(isSessionCatalogRelevantFilename('')).toBe(true);
      expect(isSessionCatalogRelevantFilename('abc.ledger.jsonl')).toBe(false);
      expect(isSessionCatalogRelevantFilename('abc.prompt-time.json')).toBe(
        false,
      );
    });

    it('extends TTL to watchedTtlMs while watcher is healthy and closes on expiry', async () => {
      vi.useFakeTimers();
      const { watchers, watchDirectory } = createWatcherHarness();
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory,
      });
      const loader = vi.fn(async () => snapshot());

      await (
        await cache.lookup(SCOPE, loader, { watchDir: '/chats/one' })
      ).promise;
      expect(watchers).toHaveLength(1);
      expect(watchers[0]?.closed).toBe(false);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(
        await cache.lookup(SCOPE, loader, { watchDir: '/chats/one' }),
      ).toMatchObject({ status: 'cache_hit', cacheAgeMs: 15_000 });

      // Noisy ledger writes do not invalidate the cached catalog.
      watchers[0]!.emit('session-1.ledger.jsonl');
      expect(
        (await cache.lookup(SCOPE, loader, { watchDir: '/chats/one' })).status,
      ).toBe('cache_hit');

      await vi.advanceTimersByTimeAsync(15_001);
      expect(watchers[0]?.closed).toBe(true);
      expect(
        (await cache.lookup(SCOPE, loader, { watchDir: '/chats/one' })).status,
      ).toBe('scan');
      cache.clear();
    });

    it('invalidates immediately on relevant watch events, reuses the watcher for same-dir files, and rebinds on dir events', async () => {
      vi.useFakeTimers();
      const { watchers, watchDirectory: baseWatchDirectory } =
        createWatcherHarness();
      const firstWatcherAttached = deferred<void>();
      const watchDirectory: WatchSessionListDirectory = (
        dir,
        onEvent,
        onError,
      ) => {
        const handle = baseWatchDirectory(dir, onEvent, onError);
        firstWatcherAttached.resolve();
        return handle;
      };
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory,
      });
      const firstLoad = deferred<PersistedSessionListSnapshot>();
      const loader = vi
        .fn<() => Promise<PersistedSessionListSnapshot>>()
        .mockImplementationOnce(() => firstLoad.promise)
        .mockResolvedValue(snapshot(2));

      const pending = await cache.lookup(SCOPE, loader, {
        watchDir: '/chats/one',
      });
      await firstWatcherAttached.promise;
      expect(watchers).toHaveLength(1);

      // A transcript changes while the initial scan is in flight: stale snapshot
      // is blocked, while the same-directory watcher stays open for reuse.
      watchers[0]!.emit('new-session.jsonl');
      expect(watchers[0]?.closed).toBe(false);

      firstLoad.resolve(snapshot(1));
      await expect(pending.promise).resolves.toMatchObject({
        sessions: [expect.objectContaining({ sessionId: 'session-0' })],
      });

      // The stale snapshot must NOT have been installed, and the rescan reuses watchers[0].
      const next = await cache.lookup(SCOPE, loader, {
        watchDir: '/chats/one',
      });
      expect(next.status).toBe('scan');
      await next.promise;
      expect(watchers).toHaveLength(1);
      expect(watchers[0]?.closed).toBe(false);

      // Once cached, a title sidecar event invalidates the snapshot immediately
      // without closing the watcher; the subsequent rescan keeps reusing it.
      expect(
        (await cache.lookup(SCOPE, loader, { watchDir: '/chats/one' })).status,
      ).toBe('cache_hit');
      watchers[0]!.emit('session-0.title.json');
      expect(watchers[0]?.closed).toBe(false);
      const afterTitle = await cache.lookup(SCOPE, loader, {
        watchDir: '/chats/one',
      });
      expect(afterTitle.status).toBe('scan');
      await afterTitle.promise;
      expect(watchers).toHaveLength(1);

      // A directory-level event (basename or null) closes and rebinds the watcher.
      watchers[0]!.emit('one');
      expect(watchers[0]?.closed).toBe(true);
      const afterDirEvent = await cache.lookup(SCOPE, loader, {
        watchDir: '/chats/one',
      });
      expect(afterDirEvent.status).toBe('scan');
      await afterDirEvent.promise;
      expect(watchers).toHaveLength(2);
      expect(watchers[1]?.closed).toBe(false);

      // An invalidated watcher that receives no follow-up lookup closes at the
      // original watchedTtlMs deadline even if background file events or
      // repeated invalidate() calls keep arriving while idle.
      watchers[1]!.emit('later.jsonl');
      expect(watchers[1]?.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      watchers[1]!.emit('bg-write-1.jsonl');
      cache.invalidate(SCOPE);
      expect(watchers[1]?.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      watchers[1]!.emit('bg-write-2.jsonl');
      expect(watchers[1]?.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(watchers[1]?.closed).toBe(true);
      cache.clear();
    });

    // On macOS the default cache intentionally skips fs.watch (using stat-based
    // directory fingerprinting instead) to avoid libuv FSEvents FSWatcher.close()
    // main-thread stalls; idle reclamation is covered on all platforms by the
    // fake-timer test above and on non-macOS hosts by this real-handle test.
    it.skipIf(process.platform === 'darwin')(
      'reclaims an idle real fs.watch handle at the original deadline despite continuous writes and invalidations',
      async () => {
        const tempDir = fs.mkdtempSync(
          path.join(tmpdir(), 'qwen-cache-idle-reclaim-'),
        );
        let closeCalls = 0;
        const origWatch = fs.watch.bind(fs);
        const watchSpy = vi.spyOn(fs, 'watch').mockImplementation(((
          ...args: Parameters<typeof fs.watch>
        ) => {
          const watcher = origWatch(...args);
          const origClose = watcher.close.bind(watcher);
          watcher.close = () => {
            closeCalls += 1;
            return origClose();
          };
          return watcher;
        }) as typeof fs.watch);
        const cache = new PersistedSessionListCache(100, 50_000, {
          watchedTtlMs: 350,
        });
        try {
          const target = path.join(tempDir, 'active-session.jsonl');
          fs.writeFileSync(target, '{"line":1}\n');
          await (
            await cache.lookup(SCOPE, async () => snapshot(), {
              watchDir: tempDir,
            })
          ).promise;
          expect(closeCalls).toBe(0);

          // First write/invalidation transitions the slot to idle (350ms deadline).
          fs.appendFileSync(target, '{"line":2}\n');
          cache.invalidate(SCOPE);
          expect(closeCalls).toBe(0);

          // Repeated background writes + invalidate() every 100ms must NOT extend
          // the idle deadline when no follow-up lookup arrives.
          for (let step = 0; step < 5; step++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            fs.appendFileSync(target, `{"line":${step + 3}}\n`);
            cache.invalidate(SCOPE);
          }
          expect(closeCalls).toBe(1);
        } finally {
          cache.clear();
          watchSpy.mockRestore();
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      },
    );

    it('closes a parked same-dir watcher if a subsequent reload omits watchDir', async () => {
      vi.useFakeTimers();
      const { watchers, watchDirectory } = createWatcherHarness();
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory,
      });
      const loader = vi.fn(async () => snapshot());

      await (
        await cache.lookup(SCOPE, loader, { watchDir: '/chats/one' })
      ).promise;
      watchers[0]!.emit('external.jsonl');
      expect(watchers[0]?.closed).toBe(false);

      // Reload without watchDir must close the parked watcher and use short ttlMs.
      await (
        await cache.lookup(SCOPE, loader)
      ).promise;
      expect(watchers[0]?.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(2_001);
      expect((await cache.lookup(SCOPE, loader)).status).toBe('scan');
      cache.clear();
    });

    it('closes an existing watcher when an expired slot is reloaded with a different watchDir', async () => {
      vi.useFakeTimers();
      const { watchers, watchDirectory } = createWatcherHarness();
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory,
      });
      const loader = vi.fn(async () => snapshot());

      await (
        await cache.lookup(SCOPE, loader, { watchDir: '/chats/one' })
      ).promise;
      expect(watchers).toHaveLength(1);
      expect(watchers[0]?.closed).toBe(false);

      // Jump past watchedTtlMs on the read path (without firing expiry timer)
      // and reload the same scope against a DIFFERENT watchDir: must close
      // watchers[0] instead of retaining it across directories.
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      await (
        await cache.lookup(SCOPE, loader, { watchDir: '/chats/two' })
      ).promise;
      expect(watchers[0]?.closed).toBe(true);
      expect(watchers).toHaveLength(2);
      expect(watchers[1]?.dir).toBe('/chats/two');
      expect(watchers[1]?.closed).toBe(false);
      cache.clear();
    });

    it('fails closed to short ttlMs when watching throws or emits an error', async () => {
      vi.useFakeTimers();
      const throwingCache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => {
          throw new Error('EMFILE');
        },
      });
      await (
        await throwingCache.lookup(SCOPE, async () => snapshot(), {
          watchDir: '/chats/unavailable',
        })
      ).promise;
      await vi.advanceTimersByTimeAsync(2_001);
      expect(
        (
          await throwingCache.lookup(SCOPE, async () => snapshot(), {
            watchDir: '/chats/unavailable',
          })
        ).status,
      ).toBe('scan');
      throwingCache.clear();

      // Watcher errors after 5s immediately expire a 30s watched snapshot.
      const { watchers, watchDirectory } = createWatcherHarness();
      const errorCache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory,
      });
      await (
        await errorCache.lookup(SCOPE, async () => snapshot(), {
          watchDir: '/chats/err',
        })
      ).promise;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(
        (
          await errorCache.lookup(SCOPE, async () => snapshot(), {
            watchDir: '/chats/err',
          })
        ).status,
      ).toBe('cache_hit');

      watchers[0]!.emitError();
      expect(watchers[0]?.closed).toBe(true);
      expect(
        (
          await errorCache.lookup(SCOPE, async () => snapshot(), {
            watchDir: '/chats/err',
          })
        ).status,
      ).toBe('scan');
      errorCache.clear();
    });

    it('closes watchers when snapshots are evicted or cleared', async () => {
      vi.useFakeTimers();
      const { watchers, watchDirectory } = createWatcherHarness();
      const cache = new PersistedSessionListCache(2_000, 2, {
        watchedTtlMs: 30_000,
        watchDirectory,
      });
      await (
        await cache.lookup(SCOPE, async () => snapshot(2), {
          watchDir: '/chats/first',
        })
      ).promise;
      await vi.advanceTimersByTimeAsync(1);
      await (
        await cache.lookup(
          { ...SCOPE, workspaceCwd: '/workspace/two' },
          async () => snapshot(1),
          { watchDir: '/chats/second' },
        )
      ).promise;

      expect(watchers[0]?.closed).toBe(true);
      expect(watchers[1]?.closed).toBe(false);
      cache.clear();
      expect(watchers[1]?.closed).toBe(true);
    });

    it('closes expired watched slots on the read path and guards synchronous watcher errors', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      const { watchers, watchDirectory } = createWatcherHarness();
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory,
      });

      await (
        await cache.lookup(SCOPE, async () => snapshot(), {
          watchDir: '/chats/one',
        })
      ).promise;
      expect(watchers[0]?.closed).toBe(false);

      // Jump past watchedTtlMs on the read path without firing timers, then reload without watchDir.
      now.mockReturnValue(32_000);
      await (
        await cache.lookup(SCOPE, async () => snapshot())
      ).promise;
      expect(watchers[0]?.closed).toBe(true);

      // The reloaded unwatched entry must expire at short ttlMs (2s), not watchedTtlMs (30s).
      now.mockReturnValue(34_001);
      expect((await cache.lookup(SCOPE, async () => snapshot())).status).toBe(
        'scan',
      );
      cache.clear();

      // A synchronous error callback during watchDirectory must close immediately and use short ttlMs.
      let syncClosed = false;
      const syncErrCache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: (_dir, _onEvent, onError) => {
          onError();
          return {
            close: () => {
              syncClosed = true;
            },
          };
        },
      });
      now.mockReturnValue(100_000);
      await (
        await syncErrCache.lookup(SCOPE, async () => snapshot(), {
          watchDir: '/chats/sync-err',
        })
      ).promise;
      expect(syncClosed).toBe(true);
      now.mockReturnValue(102_001);
      expect(
        (
          await syncErrCache.lookup(SCOPE, async () => snapshot(), {
            watchDir: '/chats/sync-err',
          })
        ).status,
      ).toBe('scan');
      syncErrCache.clear();
    });

    it('invalidates via real fs.watch on external create, append, rename, and unlink', async () => {
      const tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-cache-watch-'));
      const cache = new PersistedSessionListCache(500, 50_000, {
        watchedTtlMs: 30_000,
      });
      try {
        const loader = vi.fn(async () => snapshot());
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('cache_hit');

        const target = path.join(tempDir, 'external.jsonl');
        fs.writeFileSync(target, '{"line":1}\n');
        await vi.waitFor(
          async () => {
            expect(
              (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
            ).toBe('scan');
          },
          { timeout: 3_000 },
        );

        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;
        fs.appendFileSync(target, '{"line":2}\n');
        await vi.waitFor(
          async () => {
            expect(
              (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
            ).toBe('scan');
          },
          { timeout: 4_000 },
        );

        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;
        const renamed = path.join(tempDir, 'renamed.jsonl');
        fs.renameSync(target, renamed);
        await vi.waitFor(
          async () => {
            expect(
              (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
            ).toBe('scan');
          },
          { timeout: 3_000 },
        );

        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;
        fs.unlinkSync(renamed);
        await vi.waitFor(
          async () => {
            expect(
              (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
            ).toBe('scan');
          },
          { timeout: 3_000 },
        );

        // Renaming the watched directory itself must also invalidate instead of
        // stranding the watcher on an orphaned inode for 30s.
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('cache_hit');
        const movedDir = `${tempDir}-moved`;
        fs.renameSync(tempDir, movedDir);
        try {
          await vi.waitFor(
            async () => {
              expect(
                (await cache.lookup(SCOPE, loader, { watchDir: tempDir }))
                  .status,
              ).toBe('scan');
            },
            { timeout: 3_000 },
          );
        } finally {
          fs.rmSync(movedDir, { recursive: true, force: true });
        }
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }, 15_000);

    it('detects creates, renames, atomic replaces, unlinks, and appends even when the OS directory watcher is completely silent', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-silent-watch-'),
      );
      let watchCount = 0;
      let closeCount = 0;
      const cache = new PersistedSessionListCache(150, 50_000, {
        watchedTtlMs: 30_000,
        // Simulates macOS FSEvents returning a valid handle with zero callbacks and zero errors.
        watchDirectory: () => {
          watchCount += 1;
          return {
            close: () => {
              closeCount += 1;
            },
          };
        },
        enableDirectoryFingerprint: true,
      });
      try {
        const loader = vi.fn(async () => snapshot());
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;
        expect(watchCount).toBe(1);
        expect(closeCount).toBe(0);

        // Past short ttlMs (150ms) with no disk changes: async stat revalidation keeps cache_hit.
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('cache_hit');

        // Noisy non-catalog file create/append does not invalidate.
        const ledger = path.join(tempDir, 'session-0.ledger.jsonl');
        fs.writeFileSync(ledger, '{"seq":1}\n');
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('cache_hit');
        fs.appendFileSync(ledger, '{"seq":2}\n');
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('cache_hit');

        // External .jsonl create invalidates IMMEDIATELY (before ttlMs) despite silent watcher
        // while reusing the existing watcher without calling close().
        const target = path.join(tempDir, 'external.jsonl');
        fs.writeFileSync(target, '{"line":1}\n');
        const afterCreate = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(afterCreate.status).toBe('scan');
        await afterCreate.promise;
        expect(closeCount).toBe(0);
        expect(watchCount).toBe(1);

        // External in-place append invalidates once ttlMs elapses (never hidden for 30s).
        fs.appendFileSync(target, '{"line":2}\n');
        await new Promise((resolve) => setTimeout(resolve, 180));
        const afterAppend = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(afterAppend.status).toBe('scan');
        await afterAppend.promise;
        expect(closeCount).toBe(0);

        // Atomic temp-file replace overwriting an existing .title.json invalidates immediately.
        const titlePath = path.join(tempDir, 'external.title.json');
        fs.writeFileSync(
          titlePath,
          JSON.stringify({ version: 1, displayName: 'v1', source: 'manual' }),
        );
        const afterTitleCreate = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(afterTitleCreate.status).toBe('scan');
        await afterTitleCreate.promise;
        const tmpTitle = path.join(tempDir, '.title.tmp');
        fs.writeFileSync(
          tmpTitle,
          JSON.stringify({ version: 1, displayName: 'v2', source: 'manual' }),
        );
        fs.renameSync(tmpTitle, titlePath);
        const afterTitleReplace = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(afterTitleReplace.status).toBe('scan');
        await afterTitleReplace.promise;
        expect(closeCount).toBe(0);

        // Rename & unlink invalidate immediately without closing the watcher.
        const renamed = path.join(tempDir, 'renamed.jsonl');
        fs.renameSync(target, renamed);
        const afterRename = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(afterRename.status).toBe('scan');
        await afterRename.promise;
        fs.unlinkSync(renamed);
        const afterUnlink = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(afterUnlink.status).toBe('scan');
        await afterUnlink.promise;

        // Explicit invalidate on the same directory keeps the watcher open too.
        cache.invalidate(SCOPE);
        expect(closeCount).toBe(0);
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;
        expect(watchCount).toBe(1);

        // In-flight mutation during scan prevents installing a stale snapshot even with silent watcher,
        // without tearing down the same-directory watcher.
        cache.invalidate(SCOPE);
        const pending = deferred<PersistedSessionListSnapshot>();
        const raceStarted = deferred<void>();
        const race = await cache.lookup(
          SCOPE,
          () => {
            raceStarted.resolve();
            return pending.promise;
          },
          { watchDir: tempDir },
        );
        expect(race.status).toBe('scan');
        await raceStarted.promise;
        fs.writeFileSync(path.join(tempDir, 'mid-scan.jsonl'), '{"line":1}\n');
        pending.resolve(snapshot(1));
        await race.promise;
        const afterRace = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(afterRace.status).toBe('scan');
        await afterRace.promise;
        expect(closeCount).toBe(0);
        expect(watchCount).toBe(1);

        // Replacing the watched directory itself (new inode) MUST close the
        // orphaned watcher and rebind a fresh watcher on the new directory.
        const movedDir = `${tempDir}-replaced`;
        fs.renameSync(tempDir, movedDir);
        fs.mkdirSync(tempDir);
        try {
          const afterReplace = await cache.lookup(SCOPE, loader, {
            watchDir: tempDir,
          });
          expect(afterReplace.status).toBe('scan');
          await afterReplace.promise;
          expect(closeCount).toBe(1);
          expect(watchCount).toBe(2);
          expect(
            (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
          ).toBe('cache_hit');
        } finally {
          fs.rmSync(movedDir, { recursive: true, force: true });
        }
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('reuses watcher without invoking a slow/blocking close() when an external transcript is added to the same chats dir', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-slow-close-'),
      );
      let closeCalls = 0;
      let watchCalls = 0;
      let emitEvent: ((filename: string | null) => void) | undefined;
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: (_dir, onEvent) => {
          watchCalls += 1;
          emitEvent = onEvent;
          return {
            close: () => {
              closeCalls += 1;
            },
          };
        },
        enableDirectoryFingerprint: true,
      });
      try {
        const readDiskSessions =
          async (): Promise<PersistedSessionListSnapshot> => {
            const files = (await fsPromises.readdir(tempDir))
              .filter((name) => name.endsWith('.jsonl'))
              .sort();
            return snapshot(files.length);
          };

        fs.writeFileSync(path.join(tempDir, 's1.jsonl'), '{"id":1}\n');
        const first = await (
          await cache.lookup(SCOPE, readDiskSessions, { watchDir: tempDir })
        ).promise;
        expect(first.sessions).toHaveLength(1);
        expect(watchCalls).toBe(1);
        expect(closeCalls).toBe(0);

        // External write detected on lookup path before watcher callback fires:
        // must see the second session immediately with ZERO close() calls.
        fs.writeFileSync(path.join(tempDir, 's2.jsonl'), '{"id":2}\n');
        const refreshed = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(refreshed.status).toBe('scan');
        expect((await refreshed.promise).sessions).toHaveLength(2);
        expect(closeCalls).toBe(0);
        expect(watchCalls).toBe(1);

        // External write delivered via fs.watch callback (both filename and
        // coalesced null/basename) on the same inode also keeps closeCalls at 0.
        fs.writeFileSync(path.join(tempDir, 's3.jsonl'), '{"id":3}\n');
        emitEvent?.('s3.jsonl');
        expect(closeCalls).toBe(0);
        const third = await (
          await cache.lookup(SCOPE, readDiskSessions, { watchDir: tempDir })
        ).promise;
        expect(third.sessions).toHaveLength(3);
        expect(closeCalls).toBe(0);
        expect(watchCalls).toBe(1);

        emitEvent?.(null);
        await (
          await cache.lookup(SCOPE, readDiskSessions, { watchDir: tempDir })
        ).promise;
        expect(closeCalls).toBe(0);
        expect(watchCalls).toBe(1);

        // If the directory itself is replaced while the watcher is parked
        // (slot.value === undefined after an invalidation), ensureWatcherAsync
        // must detect the inode change and rebind.
        cache.invalidate(SCOPE);
        expect(closeCalls).toBe(0);
        const moved = `${tempDir}-parked-replace`;
        fs.renameSync(tempDir, moved);
        fs.mkdirSync(tempDir);
        try {
          await (
            await cache.lookup(SCOPE, readDiskSessions, { watchDir: tempDir })
          ).promise;
          expect(closeCalls).toBe(1);
          expect(watchCalls).toBe(2);
        } finally {
          fs.rmSync(moved, { recursive: true, force: true });
        }
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('keeps cache_hit on atomic .artifacts.json updates yet invalidates when .title.json is atomically replaced alongside a new .ledger.jsonl', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-sidecar-atomic-'),
      );
      const sessionId = '550e8400-e29b-41d4-a716-446655440099';
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        fs.writeFileSync(
          path.join(tempDir, `${sessionId}.jsonl`),
          '{"line":1}\n',
        );
        const artifactPath = sessionArtifactSummarySidecarPath(
          tempDir,
          sessionId,
        );
        const titlePath = sessionTitleSidecarPath(tempDir, sessionId);
        expect(writeSessionArtifactSummarySidecar(artifactPath, 2)).toBe(true);
        expect(writeSessionTitleSidecar(titlePath, 'old-title', 'manual')).toBe(
          true,
        );

        const loader = vi.fn(async () => snapshot());
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;

        // Wait ~170ms past coarse tick, then atomically overwrite `.artifacts.json`
        // via the production writer (changes dir mtime with zero net filename diff).
        // Must remain a cache_hit and NOT rescan transcripts.
        await new Promise((resolve) => setTimeout(resolve, 170));
        expect(writeSessionArtifactSummarySidecar(artifactPath, 7)).toBe(true);
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('cache_hit');

        // Simultaneously replace `.title.json` atomically via the production writer
        // AND create a new `.ledger.jsonl` under a silent watcher: must invalidate
        // immediately so the new title is never hidden behind the ledger change.
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(writeSessionTitleSidecar(titlePath, 'new-title', 'manual')).toBe(
          true,
        );
        fs.writeFileSync(
          path.join(tempDir, `${sessionId}.ledger.jsonl`),
          '{"seq":1}\n',
        );
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('scan');
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('skips fs.watch on darwin and maintains 30s freshness via directory fingerprinting alone', async () => {
      const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(
        process,
        'platform',
      );
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-darwin-fp-'),
      );
      const watchSpy = vi.spyOn(fs, 'watch');
      let cache: PersistedSessionListCache | undefined;
      try {
        Object.defineProperty(process, 'platform', {
          value: 'darwin',
          configurable: true,
        });
        cache = new PersistedSessionListCache(150, 50_000, {
          watchedTtlMs: 30_000,
        });
        const loader = vi.fn(async () => snapshot());
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;
        expect(watchSpy).not.toHaveBeenCalled();

        // Past short ttlMs (150ms) with no changes: stays cached under watchedTtlMs.
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('cache_hit');

        // Noisy non-catalog writes stay cached.
        fs.writeFileSync(path.join(tempDir, 's0.ledger.jsonl'), '{"seq":1}\n');
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('cache_hit');

        // External create invalidates immediately.
        const target = path.join(tempDir, 'external.jsonl');
        fs.writeFileSync(target, '{"line":1}\n');
        const afterCreate = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(afterCreate.status).toBe('scan');
        await afterCreate.promise;

        // In-place append invalidates once ttlMs elapses.
        fs.appendFileSync(target, '{"line":2}\n');
        await new Promise((resolve) => setTimeout(resolve, 180));
        const afterAppend = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(afterAppend.status).toBe('scan');
        await afterAppend.promise;

        // Directory replacement invalidates immediately.
        const movedDir = `${tempDir}-replaced`;
        fs.renameSync(tempDir, movedDir);
        fs.mkdirSync(tempDir);
        try {
          const afterReplace = await cache.lookup(SCOPE, loader, {
            watchDir: tempDir,
          });
          expect(afterReplace.status).toBe('scan');
          await afterReplace.promise;
        } finally {
          fs.rmSync(movedDir, { recursive: true, force: true });
        }

        // Mid-scan write: first clear cache so the scan actually runs, wait for
        // the loader to enumerate the current directory, verify concurrent reads
        // coalesce on unchanged/noisy directories, then write a new transcript
        // and verify a concurrent lookup starts a fresh scan with the new file
        // instead of joining the stale in-flight scan.
        const readDiskSessions =
          async (): Promise<PersistedSessionListSnapshot> => {
            const files = (await fsPromises.readdir(tempDir))
              .filter(
                (name) =>
                  name.endsWith('.jsonl') && !name.endsWith('.ledger.jsonl'),
              )
              .sort();
            return snapshot(files.length);
          };
        const ledgerNoisePath = path.join(
          tempDir,
          'noise-mid-scan.ledger.jsonl',
        );
        fs.writeFileSync(ledgerNoisePath, '{"seq":0}\n');
        cache.invalidate(SCOPE);
        const firstGate = deferred<void>();
        const firstEntered = deferred<void>();
        let firstReadCount = 0;
        const firstLoader = vi.fn(async () => {
          const initial = await readDiskSessions();
          firstReadCount += 1;
          firstEntered.resolve();
          await firstGate.promise;
          return initial;
        });
        const firstScan = await cache.lookup(SCOPE, firstLoader, {
          watchDir: tempDir,
        });
        expect(firstScan.status).toBe('scan');
        await firstEntered.promise;
        expect(firstReadCount).toBe(1);

        // Concurrent lookup with unchanged dir (or in-place noisy ledger append) still coalesces.
        fs.appendFileSync(ledgerNoisePath, '{"seq":1}\n');
        const coalesced = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(coalesced.status).toBe('single_flight');

        // External relevant write completes while firstScan is still paused:
        // a new concurrent lookup must NOT join the stale scan; it must start
        // a fresh scan and return the newly created session immediately.
        fs.writeFileSync(path.join(tempDir, 'mid-scan.jsonl'), '{"line":1}\n');
        const concurrentFresh = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(concurrentFresh.status).toBe('scan');
        const freshResult = await concurrentFresh.promise;
        expect(freshResult.sessions).toHaveLength(1);

        // Completing the older scan afterward must not clobber the fresh cache.
        firstGate.resolve();
        const staleResult = await firstScan.promise;
        expect(staleResult.sessions).toHaveLength(0);
        expect((await coalesced.promise).sessions).toHaveLength(0);
        const afterBoth = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(afterBoth.status).toBe('cache_hit');
        expect((await afterBoth.promise).sessions).toHaveLength(1);

        // Solo mid-scan write (no concurrent second request) still blocks
        // installing the stale snapshot when the scan resolves.
        cache.invalidate(SCOPE);
        const soloGate = deferred<void>();
        const soloEntered = deferred<void>();
        const soloLoader = vi.fn(async () => {
          const initial = await readDiskSessions();
          soloEntered.resolve();
          await soloGate.promise;
          return initial;
        });
        const soloScan = await cache.lookup(SCOPE, soloLoader, {
          watchDir: tempDir,
        });
        expect(soloScan.status).toBe('scan');
        await soloEntered.promise;
        fs.writeFileSync(
          path.join(tempDir, 'mid-scan-solo.jsonl'),
          '{"line":1}\n',
        );
        soloGate.resolve();
        expect((await soloScan.promise).sessions).toHaveLength(1);
        const afterSolo = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(afterSolo.status).toBe('scan');
        expect((await afterSolo.promise).sessions).toHaveLength(2);

        // Missing directory fails closed to short ttlMs, and creating it while
        // a scan is in flight splits concurrent lookups onto a fresh scan.
        const missingScope = { ...SCOPE, workspaceCwd: '/workspace/missing' };
        const missingDir = path.join(tempDir, 'does-not-exist');
        await (
          await cache.lookup(missingScope, loader, { watchDir: missingDir })
        ).promise;
        await new Promise((resolve) => setTimeout(resolve, 180));
        const missingGate = deferred<void>();
        const missingEntered = deferred<void>();
        const missingScan = await cache.lookup(
          missingScope,
          async () => {
            missingEntered.resolve();
            await missingGate.promise;
            return snapshot(0);
          },
          { watchDir: missingDir },
        );
        expect(missingScan.status).toBe('scan');
        await missingEntered.promise;
        fs.mkdirSync(missingDir);
        fs.writeFileSync(
          path.join(missingDir, 'created.jsonl'),
          '{"line":1}\n',
        );
        const afterDirCreated = await cache.lookup(
          missingScope,
          async () => snapshot(1),
          { watchDir: missingDir },
        );
        expect(afterDirCreated.status).toBe('scan');
        expect((await afterDirCreated.promise).sessions).toHaveLength(1);
        missingGate.resolve();
        await missingScan.promise;

        // Solo scan starting on a missing directory that gets created mid-scan
        // must not cache the stale empty snapshot even within short ttlMs.
        const soloMissingScope = {
          ...SCOPE,
          workspaceCwd: '/workspace/missing-solo',
        };
        const soloMissingDir = path.join(tempDir, 'created-mid-solo-scan');
        const soloMissingGate = deferred<void>();
        const soloMissingEntered = deferred<void>();
        const soloMissingScan = await cache.lookup(
          soloMissingScope,
          async () => {
            soloMissingEntered.resolve();
            await soloMissingGate.promise;
            return snapshot(0);
          },
          { watchDir: soloMissingDir },
        );
        expect(soloMissingScan.status).toBe('scan');
        await soloMissingEntered.promise;
        fs.mkdirSync(soloMissingDir);
        fs.writeFileSync(
          path.join(soloMissingDir, 'first.jsonl'),
          '{"line":1}\n',
        );
        soloMissingGate.resolve();
        expect((await soloMissingScan.promise).sessions).toHaveLength(0);
        const afterSoloMissing = await cache.lookup(
          soloMissingScope,
          async () => snapshot(1),
          { watchDir: soloMissingDir },
        );
        expect(afterSoloMissing.status).toBe('scan');
        expect((await afterSoloMissing.promise).sessions).toHaveLength(1);

        cache.clear();
        expect(watchSpy).not.toHaveBeenCalled();
      } finally {
        cache?.clear();
        watchSpy.mockRestore();
        if (originalPlatformDescriptor) {
          Object.defineProperty(
            process,
            'platform',
            originalPlatformDescriptor,
          );
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('skips caching and rejects coalescing when an ABA transient session is created and deleted mid-scan on darwin', async () => {
      const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(
        process,
        'platform',
      );
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-darwin-aba-'),
      );
      const watchSpy = vi.spyOn(fs, 'watch');
      let cache: PersistedSessionListCache | undefined;
      try {
        Object.defineProperty(process, 'platform', {
          value: 'darwin',
          configurable: true,
        });
        cache = new PersistedSessionListCache(2_000, 50_000, {
          watchedTtlMs: 30_000,
        });

        const readDiskSessions =
          async (): Promise<PersistedSessionListSnapshot> => {
            const files = (await fsPromises.readdir(tempDir))
              .filter(
                (name) =>
                  name.endsWith('.jsonl') && !name.endsWith('.ledger.jsonl'),
              )
              .sort();
            return snapshot(files.length);
          };

        // Wait past coarse filesystem clock tick (~4ms on Linux) so dir mtime advances on write/unlink.
        await new Promise((resolve) => setTimeout(resolve, 25));

        // 1) Solo scan ABA: scan starts on empty dir, transient.jsonl appears,
        // loader reads it, transient.jsonl is deleted before scan finishes.
        const readyToCreate = deferred<void>();
        const canRead = deferred<void>();
        const readDone = deferred<void>();
        const canFinish = deferred<void>();
        const soloScan = await cache.lookup(
          SCOPE,
          async () => {
            readyToCreate.resolve();
            await canRead.promise;
            const snap = await readDiskSessions();
            readDone.resolve();
            await canFinish.promise;
            return snap;
          },
          { watchDir: tempDir },
        );
        expect(soloScan.status).toBe('scan');
        await readyToCreate.promise;

        const transientFile = path.join(tempDir, 'transient-solo.jsonl');
        fs.writeFileSync(transientFile, '{"line":1}\n');
        canRead.resolve();
        await readDone.promise;
        fs.unlinkSync(transientFile);
        canFinish.resolve();
        expect((await soloScan.promise).sessions).toHaveLength(1);

        // Next lookup MUST NOT return cache_hit with the deleted session!
        const afterSoloAba = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(afterSoloAba.status).toBe('scan');
        expect((await afterSoloAba.promise).sessions).toHaveLength(0);

        // 2) Concurrent scan ABA: transient.jsonl appears, is read by scan 1,
        // and is deleted before scan 1 finishes; a concurrent lookup arriving
        // before scan 1 resolves coalesces onto one deferred follow-up scan
        // (no parallel scan storm) and receives 0 sessions once scan 1 settles.
        cache.invalidate(SCOPE);
        await new Promise((resolve) => setTimeout(resolve, 25));
        const cReady = deferred<void>();
        const cCanRead = deferred<void>();
        const cReadDone = deferred<void>();
        const cCanFinish = deferred<void>();
        let abaLoaderStarts = 0;
        const concurrentScan = await cache.lookup(
          SCOPE,
          async () => {
            abaLoaderStarts += 1;
            cReady.resolve();
            await cCanRead.promise;
            const snap = await readDiskSessions();
            cReadDone.resolve();
            await cCanFinish.promise;
            return snap;
          },
          { watchDir: tempDir },
        );
        expect(concurrentScan.status).toBe('scan');
        await cReady.promise;

        const transientConcurrent = path.join(
          tempDir,
          'transient-concurrent.jsonl',
        );
        fs.writeFileSync(transientConcurrent, '{"line":1}\n');
        cCanRead.resolve();
        await cReadDone.promise;
        fs.unlinkSync(transientConcurrent);

        const freshLookup = await cache.lookup(
          SCOPE,
          async () => {
            abaLoaderStarts += 1;
            return readDiskSessions();
          },
          { watchDir: tempDir },
        );
        expect(freshLookup.status).toBe('single_flight');
        // No parallel loader launched while scan 1 is still running.
        expect(abaLoaderStarts).toBe(1);

        cCanFinish.resolve();
        expect((await concurrentScan.promise).sessions).toHaveLength(1);
        expect((await freshLookup.promise).sessions).toHaveLength(0);
        expect(abaLoaderStarts).toBe(2);

        const afterConcurrent = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(afterConcurrent.status).toBe('cache_hit');
        expect((await afterConcurrent.promise).sessions).toHaveLength(0);
        expect(watchSpy).not.toHaveBeenCalled();
      } finally {
        cache?.clear();
        watchSpy.mockRestore();
        if (originalPlatformDescriptor) {
          Object.defineProperty(
            process,
            'platform',
            originalPlatformDescriptor,
          );
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('revalidates via a shared fresh scan when pre-scan fingerprinting hits stat_failed on darwin', async () => {
      const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(
        process,
        'platform',
      );
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-darwin-stat-failed-'),
      );
      const origLstat = fsPromises.lstat.bind(fsPromises);
      let failNextLstat = true;
      const lstatSpy = vi.spyOn(fsPromises, 'lstat').mockImplementation((async (
        p: fs.PathLike,
        opts?: fs.StatOptions,
      ) => {
        if (failNextLstat && String(p).endsWith('vanishing.jsonl')) {
          failNextLstat = false;
          // Simulate the file disappearing between readdir and lstat.
          try {
            fs.unlinkSync(String(p));
          } catch {
            // already removed
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return origLstat(p, opts);
      }) as typeof fsPromises.lstat);
      const watchSpy = vi.spyOn(fs, 'watch');
      let cache: PersistedSessionListCache | undefined;
      try {
        Object.defineProperty(process, 'platform', {
          value: 'darwin',
          configurable: true,
        });
        cache = new PersistedSessionListCache(2_000, 50_000, {
          watchedTtlMs: 30_000,
        });

        const readDiskSessions =
          async (): Promise<PersistedSessionListSnapshot> => {
            const files = (await fsPromises.readdir(tempDir))
              .filter(
                (name) =>
                  name.endsWith('.jsonl') && !name.endsWith('.ledger.jsonl'),
              )
              .sort();
            return snapshot(files.length);
          };

        fs.writeFileSync(path.join(tempDir, 'vanishing.jsonl'), '{"line":1}\n');

        const gate1 = deferred<void>();
        const entered1 = deferred<void>();
        const scan1 = await cache.lookup(
          SCOPE,
          async () => {
            const initial = await readDiskSessions();
            entered1.resolve();
            await gate1.promise;
            return initial;
          },
          { watchDir: tempDir },
        );
        expect(scan1.status).toBe('scan');
        await entered1.promise;
        expect(failNextLstat).toBe(false);

        // Write a valid new session while scan1 (which started with stat_failed) is paused.
        fs.writeFileSync(path.join(tempDir, 'created.jsonl'), '{"line":1}\n');

        // Request 2 must NOT join unverified scan1; it starts a revalidated scan2.
        const gate2 = deferred<void>();
        const entered2 = deferred<void>();
        const scan2 = await cache.lookup(
          SCOPE,
          async () => {
            const fresh = await readDiskSessions();
            entered2.resolve();
            await gate2.promise;
            return fresh;
          },
          { watchDir: tempDir },
        );
        expect(scan2.status).toBe('scan');
        await entered2.promise;

        // Request 3 arriving while scan2 is healthy shares scan2 via single_flight.
        const req3 = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(req3.status).toBe('single_flight');

        gate2.resolve();
        expect((await scan2.promise).sessions).toHaveLength(1);
        expect((await req3.promise).sessions).toHaveLength(1);

        // scan1 completing afterward must not overwrite the fresh cache.
        gate1.resolve();
        expect((await scan1.promise).sessions).toHaveLength(0);
        const cached = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(cached.status).toBe('cache_hit');
        expect((await cached.promise).sessions).toHaveLength(1);
        expect(watchSpy).not.toHaveBeenCalled();
      } finally {
        cache?.clear();
        lstatSpy.mockRestore();
        watchSpy.mockRestore();
        if (originalPlatformDescriptor) {
          Object.defineProperty(
            process,
            'platform',
            originalPlatformDescriptor,
          );
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('coalesces mid-scan atomic .artifacts.json updates into one follow-up scan without spawning parallel loaders on darwin', async () => {
      const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(
        process,
        'platform',
      );
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-darwin-artifacts-burst-'),
      );
      const watchSpy = vi.spyOn(fs, 'watch');
      let cache: PersistedSessionListCache | undefined;
      try {
        Object.defineProperty(process, 'platform', {
          value: 'darwin',
          configurable: true,
        });
        cache = new PersistedSessionListCache(2_000, 50_000, {
          watchedTtlMs: 30_000,
        });

        const readDiskSessions =
          async (): Promise<PersistedSessionListSnapshot> => {
            const files = (await fsPromises.readdir(tempDir))
              .filter(
                (name) =>
                  name.endsWith('.jsonl') && !name.endsWith('.ledger.jsonl'),
              )
              .sort();
            return snapshot(files.length);
          };

        fs.writeFileSync(path.join(tempDir, 's0.jsonl'), '{"line":1}\n');
        await new Promise((resolve) => setTimeout(resolve, 25));

        let activeLoaders = 0;
        let maxActiveLoaders = 0;
        let totalLoaders = 0;
        const gate1 = deferred<void>();
        const entered1 = deferred<void>();
        const trackedLoader =
          (gate?: ReturnType<typeof deferred<void>>) => async () => {
            totalLoaders += 1;
            activeLoaders += 1;
            maxActiveLoaders = Math.max(maxActiveLoaders, activeLoaders);
            try {
              const snap = await readDiskSessions();
              if (gate) {
                entered1.resolve();
                await gate.promise;
              }
              return snap;
            } finally {
              activeLoaders -= 1;
            }
          };

        const scan1 = await cache.lookup(SCOPE, trackedLoader(gate1), {
          watchDir: tempDir,
        });
        expect(scan1.status).toBe('scan');
        await entered1.promise;

        // Atomically replace .artifacts.json 5 times while scan1 is in flight,
        // issuing a lookup after each write.
        const queuedLookups: PersistedSessionListLookup[] = [];
        for (let i = 0; i < 5; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          const tmpArtifact = path.join(tempDir, `.artifacts.tmp.${i}`);
          const targetArtifact = path.join(tempDir, 's0.artifacts.json');
          fs.writeFileSync(tmpArtifact, JSON.stringify({ count: i + 1 }));
          fs.renameSync(tmpArtifact, targetArtifact);
          const next = await cache.lookup(SCOPE, trackedLoader(), {
            watchDir: tempDir,
          });
          expect(next.status).toBe('single_flight');
          queuedLookups.push(next);
        }

        // Peak parallelism remains 1 while scan1 is in flight (NOT 6 parallel loaders).
        expect(totalLoaders).toBe(1);
        expect(maxActiveLoaders).toBe(1);

        gate1.resolve();
        expect((await scan1.promise).sessions).toHaveLength(1);
        const results = await Promise.all(queuedLookups.map((l) => l.promise));
        expect(results.every((r) => r.sessions.length === 1)).toBe(true);
        // Only 1 initial scan + 1 coalesced follow-up scan ran sequentially.
        expect(totalLoaders).toBe(2);
        expect(maxActiveLoaders).toBe(1);

        // Confirmed relevant session write preempts a queued follow-up immediately,
        // and once the shared scan settles for another caller, a late abort on the
        // queued caller cannot overwrite its resolved result (first-wins settlement).
        cache.invalidate(SCOPE);
        await new Promise((resolve) => setTimeout(resolve, 25));
        const gate2 = deferred<void>();
        const entered2 = deferred<void>();
        const scan2 = await cache.lookup(
          SCOPE,
          async () => {
            const snap = await readDiskSessions();
            entered2.resolve();
            await gate2.promise;
            return snap;
          },
          { watchDir: tempDir },
        );
        expect(scan2.status).toBe('scan');
        await entered2.promise;

        await new Promise((resolve) => setTimeout(resolve, 15));
        const tmpArt = path.join(tempDir, '.artifacts.tmp.preempt');
        fs.writeFileSync(tmpArt, '{"count":99}');
        fs.renameSync(tmpArt, path.join(tempDir, 's0.artifacts.json'));
        const lateAbortCtrl = new AbortController();
        const waitingOnArtifacts = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
          signal: lateAbortCtrl.signal,
        });
        expect(waitingOnArtifacts.status).toBe('single_flight');

        // Now create a real session file and issue a lookup while scan2 is still paused.
        fs.writeFileSync(path.join(tempDir, 's1.jsonl'), '{"line":1}\n');
        const immediateScan = await cache.lookup(SCOPE, readDiskSessions, {
          watchDir: tempDir,
        });
        expect(immediateScan.status).toBe('scan');
        expect((await immediateScan.promise).sessions).toHaveLength(2);
        // Immediate caller already received the settled shared scan result:
        // aborting the queued caller now must NOT reject it with AbortError.
        lateAbortCtrl.abort(new Error('late abort after settlement'));
        expect((await waitingOnArtifacts.promise).sessions).toHaveLength(2);
        gate2.resolve();
        expect((await scan2.promise).sessions).toHaveLength(1);

        // Aborting all waiters on a queued follow-up cancels it cleanly (0 follow-up scans).
        cache.invalidate(SCOPE);
        await new Promise((resolve) => setTimeout(resolve, 25));
        const gate3 = deferred<void>();
        const entered3 = deferred<void>();
        let abortedFollowUpCalls = 0;
        const scan3 = await cache.lookup(
          SCOPE,
          async () => {
            const snap = await readDiskSessions();
            entered3.resolve();
            await gate3.promise;
            return snap;
          },
          { watchDir: tempDir },
        );
        expect(scan3.status).toBe('scan');
        await entered3.promise;

        await new Promise((resolve) => setTimeout(resolve, 15));
        const tmpArtAbort = path.join(tempDir, '.artifacts.tmp.abort');
        fs.writeFileSync(tmpArtAbort, '{"count":100}');
        fs.renameSync(tmpArtAbort, path.join(tempDir, 's0.artifacts.json'));
        const abortCtrl = new AbortController();
        const abortedFollowUp = await cache.lookup(
          SCOPE,
          async () => {
            abortedFollowUpCalls += 1;
            return readDiskSessions();
          },
          { watchDir: tempDir, signal: abortCtrl.signal },
        );
        expect(abortedFollowUp.status).toBe('single_flight');
        abortCtrl.abort(new Error('client left'));
        await expect(abortedFollowUp.promise).rejects.toThrow('client left');

        gate3.resolve();
        await scan3.promise;
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(abortedFollowUpCalls).toBe(0);
        expect(watchSpy).not.toHaveBeenCalled();
      } finally {
        cache?.clear();
        watchSpy.mockRestore();
        if (originalPlatformDescriptor) {
          Object.defineProperty(
            process,
            'platform',
            originalPlatformDescriptor,
          );
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('coalesces overlapping lookups into one shared retry when lstat persistently fails with EACCES on darwin', async () => {
      const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(
        process,
        'platform',
      );
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-darwin-eacces-lstat-'),
      );
      const origLstat = fsPromises.lstat.bind(fsPromises);
      const lstatSpy = vi.spyOn(fsPromises, 'lstat').mockImplementation((async (
        p: fs.PathLike,
        opts?: fs.StatOptions,
      ) => {
        if (String(p).endsWith('s0.title.json')) {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        return origLstat(p, opts);
      }) as typeof fsPromises.lstat);
      const watchSpy = vi.spyOn(fs, 'watch');
      let cache: PersistedSessionListCache | undefined;
      try {
        Object.defineProperty(process, 'platform', {
          value: 'darwin',
          configurable: true,
        });
        cache = new PersistedSessionListCache(2_000, 50_000, {
          watchedTtlMs: 30_000,
        });

        fs.writeFileSync(path.join(tempDir, 's0.jsonl'), '{"line":1}\n');
        fs.writeFileSync(
          path.join(tempDir, 's0.title.json'),
          '{"version":1,"displayName":"Locked","source":"manual"}',
        );

        let activeLoaders = 0;
        let maxActiveLoaders = 0;
        let totalLoaders = 0;
        const gate1 = deferred<void>();
        const entered1 = deferred<void>();
        const makeLoader =
          (gate?: ReturnType<typeof deferred<void>>) => async () => {
            totalLoaders += 1;
            activeLoaders += 1;
            maxActiveLoaders = Math.max(maxActiveLoaders, activeLoaders);
            try {
              if (gate) {
                entered1.resolve();
                await gate.promise;
              }
              return snapshot(1);
            } finally {
              activeLoaders -= 1;
            }
          };

        const scan1 = await cache.lookup(SCOPE, makeLoader(gate1), {
          watchDir: tempDir,
        });
        expect(scan1.status).toBe('scan');
        await entered1.promise;

        // 5 overlapping requests while lstat persistently fails on s0.title.json
        // must coalesce onto one shared follow-up retry (peak=1, not 6 parallel loaders).
        const overlapping: PersistedSessionListLookup[] = [];
        for (let i = 0; i < 5; i++) {
          const req = await cache.lookup(SCOPE, makeLoader(), {
            watchDir: tempDir,
          });
          expect(req.status).toBe('single_flight');
          overlapping.push(req);
        }
        expect(totalLoaders).toBe(1);
        expect(maxActiveLoaders).toBe(1);

        gate1.resolve();
        expect((await scan1.promise).sessions).toHaveLength(1);
        const results = await Promise.all(overlapping.map((r) => r.promise));
        expect(results.every((r) => r.sessions.length === 1)).toBe(true);
        expect(totalLoaders).toBe(2);
        expect(maxActiveLoaders).toBe(1);
        expect(watchSpy).not.toHaveBeenCalled();
      } finally {
        cache?.clear();
        lstatSpy.mockRestore();
        watchSpy.mockRestore();
        if (originalPlatformDescriptor) {
          Object.defineProperty(
            process,
            'platform',
            originalPlatformDescriptor,
          );
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('keeps same-directory watcher open and skips lstat when stat succeeds but readdir throws EACCES', async () => {
      const fakeDir = '/fake/eacces-readdir-chats';
      let readdirFails = false;
      const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementation((async (
        p: fs.PathLike,
      ) => {
        if (String(p) !== fakeDir) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return {
          isDirectory: () => true,
          dev: 1,
          ino: 777,
          mtimeMs: 1_000,
          ctimeMs: 1_000,
        } as fs.Stats;
      }) as typeof fsPromises.stat);
      const readdirSpy = vi
        .spyOn(fsPromises, 'readdir')
        .mockImplementation((async () => {
          if (readdirFails) {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          }
          return [];
        }) as unknown as typeof fsPromises.readdir);
      const lstatSpy = vi.spyOn(fsPromises, 'lstat');

      let watchCount = 0;
      let closeCount = 0;
      const cache = new PersistedSessionListCache(100, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        watchDirectory: () => {
          watchCount += 1;
          return {
            close: () => {
              closeCount += 1;
            },
          };
        },
      });
      try {
        // (a) Cached snapshot past ttlMs rescans on EACCES readdir without closing same-dir watcher.
        await (
          await cache.lookup(SCOPE, async () => snapshot(1), {
            watchDir: fakeDir,
          })
        ).promise;
        expect(watchCount).toBe(1);
        expect(closeCount).toBe(0);

        readdirFails = true;
        await new Promise((resolve) => setTimeout(resolve, 130));

        const gate = deferred<void>();
        const entered = deferred<void>();
        let loaderCalls = 0;
        const afterTtl = await cache.lookup(
          SCOPE,
          async () => {
            loaderCalls += 1;
            entered.resolve();
            await gate.promise;
            return snapshot(1);
          },
          { watchDir: fakeDir },
        );
        expect(afterTtl.status).toBe('scan');
        await entered.promise;
        expect(closeCount).toBe(0);
        expect(watchCount).toBe(1);

        // (b) Concurrent lookup during paused EACCES scan coalesces (single_flight) without closing watcher.
        const concurrent = await cache.lookup(
          SCOPE,
          async () => {
            loaderCalls += 1;
            return snapshot(1);
          },
          { watchDir: fakeDir },
        );
        expect(concurrent.status).toBe('single_flight');
        expect(loaderCalls).toBe(1);
        expect(closeCount).toBe(0);
        expect(watchCount).toBe(1);

        gate.resolve();
        await Promise.all([afterTtl.promise, concurrent.promise]);
        expect(closeCount).toBe(0);
        expect(watchCount).toBe(1);
        // (c) lstat is never reached when readdir fails.
        expect(lstatSpy).not.toHaveBeenCalled();
      } finally {
        cache.clear();
        statSpy.mockRestore();
        readdirSpy.mockRestore();
        lstatSpy.mockRestore();
      }
    });

    it('preserves directory identity for oversized (>50,000 files) directories on darwin without calling lstat', async () => {
      const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(
        process,
        'platform',
      );
      const fakeDir = '/fake/oversized-darwin-chats';
      const oversizedNames = Array.from(
        { length: 50_001 },
        (_, i) =>
          `00000000-0000-4000-8000-${String(i).padStart(12, '0')}.jsonl`,
      );
      let currentIno = 100;
      let currentNames: string[] = oversizedNames;
      const statSpy = vi.spyOn(fsPromises, 'stat').mockImplementation((async (
        p: fs.PathLike,
      ) => {
        if (String(p) !== fakeDir) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return {
          isDirectory: () => true,
          dev: 1,
          ino: currentIno,
          mtimeMs: 1_000,
          ctimeMs: 1_000,
        } as fs.Stats;
      }) as typeof fsPromises.stat);
      const readdirSpy = vi
        .spyOn(fsPromises, 'readdir')
        .mockImplementation(
          async () =>
            currentNames as unknown as Awaited<
              ReturnType<typeof fsPromises.readdir>
            >,
        );
      const lstatAsyncSpy = vi.spyOn(fsPromises, 'lstat');
      const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
      const watchSpy = vi.spyOn(fs, 'watch');
      let cache: PersistedSessionListCache | undefined;
      try {
        Object.defineProperty(process, 'platform', {
          value: 'darwin',
          configurable: true,
        });
        cache = new PersistedSessionListCache(150, 50_000, {
          watchedTtlMs: 30_000,
        });

        // 1) Same oversized directory still shares single_flight and fails closed to short ttlMs.
        const gate1 = deferred<void>();
        const entered1 = deferred<void>();
        const scan1 = await cache.lookup(
          SCOPE,
          async () => {
            entered1.resolve();
            await gate1.promise;
            return snapshot(5);
          },
          { watchDir: fakeDir },
        );
        expect(scan1.status).toBe('scan');
        await entered1.promise;

        const joined1 = await cache.lookup(SCOPE, async () => snapshot(5), {
          watchDir: fakeDir,
        });
        expect(joined1.status).toBe('single_flight');
        gate1.resolve();
        expect((await scan1.promise).sessions).toHaveLength(5);
        expect((await joined1.promise).sessions).toHaveLength(5);

        // Within short ttlMs, same inode hits cache; after short ttlMs (180ms), fails closed to scan.
        expect(
          (
            await cache.lookup(SCOPE, async () => snapshot(5), {
              watchDir: fakeDir,
            })
          ).status,
        ).toBe('cache_hit');
        await new Promise((resolve) => setTimeout(resolve, 180));
        const afterShortTtl = await cache.lookup(
          SCOPE,
          async () => snapshot(5),
          { watchDir: fakeDir },
        );
        expect(afterShortTtl.status).toBe('scan');
        await afterShortTtl.promise;

        // 2) Replacing the oversized directory while cached within short ttlMs immediately invalidates.
        currentIno = 101;
        currentNames = [];
        const afterCachedReplace = await cache.lookup(
          SCOPE,
          async () => snapshot(0),
          { watchDir: fakeDir },
        );
        expect(afterCachedReplace.status).toBe('scan');
        expect((await afterCachedReplace.promise).sessions).toHaveLength(0);

        // 3) Replacing the oversized directory while a scan is paused splits concurrent lookups onto a fresh scan.
        cache.invalidate(SCOPE);
        currentIno = 200;
        currentNames = oversizedNames;
        const gate2 = deferred<void>();
        const entered2 = deferred<void>();
        const scan2 = await cache.lookup(
          SCOPE,
          async () => {
            entered2.resolve();
            await gate2.promise;
            return snapshot(5);
          },
          { watchDir: fakeDir },
        );
        expect(scan2.status).toBe('scan');
        await entered2.promise;

        // Replace directory with an empty new inode while scan2 is still paused.
        currentIno = 201;
        currentNames = [];
        const concurrentAfterReplace = await cache.lookup(
          SCOPE,
          async () => snapshot(0),
          { watchDir: fakeDir },
        );
        expect(concurrentAfterReplace.status).toBe('scan');
        expect((await concurrentAfterReplace.promise).sessions).toHaveLength(0);
        gate2.resolve();
        expect((await scan2.promise).sessions).toHaveLength(5);

        // Fresh empty cache stays intact after stale scan2 settles.
        const postSettle = await cache.lookup(SCOPE, async () => snapshot(0), {
          watchDir: fakeDir,
        });
        expect(postSettle.status).toBe('cache_hit');
        expect((await postSettle.promise).sessions).toHaveLength(0);

        // 4) Solo paused oversized scan whose directory is replaced before completion must NOT cache stale items.
        cache.invalidate(SCOPE);
        currentIno = 300;
        currentNames = oversizedNames;
        const gate3 = deferred<void>();
        const entered3 = deferred<void>();
        const scan3 = await cache.lookup(
          SCOPE,
          async () => {
            entered3.resolve();
            await gate3.promise;
            return snapshot(5);
          },
          { watchDir: fakeDir },
        );
        expect(scan3.status).toBe('scan');
        await entered3.promise;

        currentIno = 301;
        currentNames = [];
        gate3.resolve();
        expect((await scan3.promise).sessions).toHaveLength(5);

        const afterSoloReplace = await cache.lookup(
          SCOPE,
          async () => snapshot(0),
          { watchDir: fakeDir },
        );
        expect(afterSoloReplace.status).toBe('scan');
        expect((await afterSoloReplace.promise).sessions).toHaveLength(0);

        expect(lstatAsyncSpy).not.toHaveBeenCalled();
        expect(lstatSyncSpy).not.toHaveBeenCalled();
        expect(watchSpy).not.toHaveBeenCalled();
      } finally {
        cache?.clear();
        statSpy.mockRestore();
        readdirSpy.mockRestore();
        lstatAsyncSpy.mockRestore();
        lstatSyncSpy.mockRestore();
        watchSpy.mockRestore();
        if (originalPlatformDescriptor) {
          Object.defineProperty(
            process,
            'platform',
            originalPlatformDescriptor,
          );
        }
      }
    });

    it('uses default fs.watch on non-darwin platforms', async () => {
      const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(
        process,
        'platform',
      );
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-linux-watch-'),
      );
      const closeSpy = vi.fn();
      const watchSpy = vi.spyOn(fs, 'watch').mockReturnValue({
        on: vi.fn(),
        close: closeSpy,
      } as unknown as fs.FSWatcher);
      let cache: PersistedSessionListCache | undefined;
      try {
        Object.defineProperty(process, 'platform', {
          value: 'linux',
          configurable: true,
        });
        cache = new PersistedSessionListCache(2_000, 50_000, {
          watchedTtlMs: 30_000,
        });
        await (
          await cache.lookup(SCOPE, async () => snapshot(), {
            watchDir: tempDir,
          })
        ).promise;
        expect(watchSpy).toHaveBeenCalledTimes(1);
        expect(watchSpy).toHaveBeenCalledWith(
          tempDir,
          { persistent: false },
          expect.any(Function),
        );
        expect(closeSpy).not.toHaveBeenCalled();

        cache.clear();
        expect(closeSpy).toHaveBeenCalledTimes(1);
      } finally {
        cache?.clear();
        watchSpy.mockRestore();
        if (originalPlatformDescriptor) {
          Object.defineProperty(
            process,
            'platform',
            originalPlatformDescriptor,
          );
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('preserves cache_hit when the sole waiter aborts during async revalidation', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-sole-reval-abort-'),
      );
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        fs.writeFileSync(path.join(tempDir, 's1.jsonl'), '{"id":1}\n');
        const loader = vi.fn(async () => snapshot(1));
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;

        // Touch an unrelated sidecar so revalidation performs readdir+lstat.
        await new Promise((resolve) => setTimeout(resolve, 60));
        fs.writeFileSync(path.join(tempDir, 's1.artifacts.json'), '{}');

        const gate = deferred<void>();
        const origReaddir = fsPromises.readdir.bind(fsPromises);
        let pausedOnce = false;
        vi.spyOn(fsPromises, 'readdir').mockImplementation((async (
          ...args: Parameters<typeof fsPromises.readdir>
        ) => {
          if (!pausedOnce) {
            pausedOnce = true;
            await gate.promise;
          }
          return origReaddir(...args);
        }) as typeof fsPromises.readdir);

        const controller = new AbortController();
        const reason = new Error('sole waiter left');
        const aborted = cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          signal: controller.signal,
        });
        await vi.waitFor(() => {
          expect(pausedOnce).toBe(true);
        });
        controller.abort(reason);
        await expect(aborted).rejects.toBe(reason);
        gate.resolve();

        // Next caller must still receive cache_hit (no silent downgrade to scan).
        const next = await cache.lookup(SCOPE, loader, { watchDir: tempDir });
        expect(next.status).toBe('cache_hit');
        expect((await next.promise).sessions).toHaveLength(1);
        expect(loader).toHaveBeenCalledTimes(1);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('detects same-tick creates/deletes before coarse clock settles and switches to single-stat fast path once settled', async () => {
      const fakeDir = '/fake/coarse-tick-chats';
      let nowMs = 1_000;
      vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
      let currentNames = ['s1.jsonl'];
      // Directory mtime/ctime stay pinned at 990 (only 10ms behind nowMs=1000 < 50ms).
      vi.spyOn(fsPromises, 'stat').mockResolvedValue({
        isDirectory: () => true,
        dev: 1,
        ino: 42,
        mtimeMs: 990,
        ctimeMs: 990,
      } as fs.Stats);
      const readdirSpy = vi
        .spyOn(fsPromises, 'readdir')
        .mockImplementation(
          async () =>
            currentNames as unknown as Awaited<
              ReturnType<typeof fsPromises.readdir>
            >,
        );
      const lstatSpy = vi.spyOn(fsPromises, 'lstat').mockResolvedValue({
        ino: 100,
        size: 64,
        mtimeMs: 990,
        ctimeMs: 990,
      } as fs.Stats);

      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        const loader = vi.fn(async () => snapshot(currentNames.length));
        await (
          await cache.lookup(SCOPE, loader, { watchDir: fakeDir })
        ).promise;
        expect(loader).toHaveBeenCalledTimes(1);

        // Within the same coarse tick (dir mtime/ctime unchanged at 990), an
        // external file creation MUST still invalidate immediately.
        nowMs = 1_005;
        currentNames = ['s1.jsonl', 's2.jsonl'];
        const afterSameTickCreate = await cache.lookup(SCOPE, loader, {
          watchDir: fakeDir,
        });
        expect(afterSameTickCreate.status).toBe('scan');
        await afterSameTickCreate.promise;
        expect(loader).toHaveBeenCalledTimes(2);

        // Still within the same coarse tick, deleting a file with unchanged dir
        // timestamps MUST also invalidate immediately.
        nowMs = 1_010;
        currentNames = ['s1.jsonl'];
        const afterSameTickDelete = await cache.lookup(SCOPE, loader, {
          watchDir: fakeDir,
        });
        expect(afterSameTickDelete.status).toBe('scan');
        await afterSameTickDelete.promise;
        expect(loader).toHaveBeenCalledTimes(3);

        // Advance past the 50ms coarse tick window and verify once: clockTickSettled becomes true.
        nowMs = 1_060;
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: fakeDir })).status,
        ).toBe('cache_hit');

        // Subsequent unchanged hit within ttlMs skips per-file lstat (0 lstat)
        // while keeping async readdir membership checks.
        readdirSpy.mockClear();
        lstatSpy.mockClear();
        nowMs = 1_100;
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: fakeDir })).status,
        ).toBe('cache_hit');
        expect(readdirSpy).toHaveBeenCalledTimes(1);
        expect(lstatSpy).not.toHaveBeenCalled();

        // Even after clockTickSettled is true, a same-bucket create on a
        // coarse-timestamp filesystem (1s HFS+ / 2s FAT/exFAT where dir
        // mtime/ctime stay unchanged at 990) MUST still invalidate immediately.
        nowMs = 1_150;
        currentNames = ['s1.jsonl', 's3.jsonl'];
        const afterSettledBucketCreate = await cache.lookup(SCOPE, loader, {
          watchDir: fakeDir,
        });
        expect(afterSettledBucketCreate.status).toBe('scan');
        await afterSettledBucketCreate.promise;
        expect(loader).toHaveBeenCalledTimes(4);
      } finally {
        cache.clear();
      }
    });

    it('retains watched cache freshness beyond 5,000 relevant files with zero sync filesystem calls', async () => {
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      const fakeDir = '/fake/oversized-chats';
      const oversizedNames = Array.from(
        { length: 5_200 },
        (_, i) =>
          `00000000-0000-4000-8000-${String(i).padStart(12, '0')}.jsonl`,
      );
      let nowMs = 10_000;
      vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
      const statSyncSpy = vi.spyOn(fs, 'statSync');
      const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');
      const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
      const statAsyncSpy = vi.spyOn(fsPromises, 'stat').mockResolvedValue({
        isDirectory: () => true,
        dev: 1,
        ino: 2,
        mtimeMs: 1_000,
        ctimeMs: 1_000,
      } as fs.Stats);
      const readdirAsyncSpy = vi
        .spyOn(fsPromises, 'readdir')
        .mockResolvedValue(
          oversizedNames as unknown as Awaited<
            ReturnType<typeof fsPromises.readdir>
          >,
        );
      const lstatAsyncSpy = vi.spyOn(fsPromises, 'lstat').mockResolvedValue({
        ino: 10,
        size: 128,
        mtimeMs: 1_000,
        ctimeMs: 1_000,
        mode: 0o100600,
      } as fs.Stats);
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        const loader = vi.fn(async () => snapshot());
        await (
          await cache.lookup(SCOPE, loader, { watchDir: fakeDir })
        ).promise;
        expect(loader).toHaveBeenCalledTimes(1);

        // Warm hit within ttlMs with settled clock tick: verifies async stat+readdir
        // with zero per-file lstat calls.
        readdirAsyncSpy.mockClear();
        lstatAsyncSpy.mockClear();
        nowMs = 10_500;
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: fakeDir })).status,
        ).toBe('cache_hit');
        expect(readdirAsyncSpy).toHaveBeenCalledTimes(1);
        expect(lstatAsyncSpy).not.toHaveBeenCalled();

        // Past short ttlMs (2.5s): revalidates asynchronously and retains cache_hit
        // instead of degrading to a 2s full rescan.
        nowMs = 12_500;
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: fakeDir })).status,
        ).toBe('cache_hit');
        expect(loader).toHaveBeenCalledTimes(1);
        expect(lstatAsyncSpy).toHaveBeenCalledTimes(5_200);

        // Zero main-thread synchronous FS calls throughout.
        expect(statSyncSpy).not.toHaveBeenCalled();
        expect(readdirSyncSpy).not.toHaveBeenCalled();
        expect(lstatSyncSpy).not.toHaveBeenCalled();
        expect(statAsyncSpy).toHaveBeenCalled();
      } finally {
        cache.clear();
      }
    });

    it('single-flights concurrent async revalidations and isolates per-waiter aborts', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-singleflight-reval-'),
      );
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        fs.writeFileSync(path.join(tempDir, 's1.jsonl'), '{"id":1}\n');
        const loader = vi.fn(async () => snapshot());
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;

        // Mutate an unrelated sidecar so directory clock advances and forces revalidation.
        await new Promise((resolve) => setTimeout(resolve, 60));
        fs.writeFileSync(path.join(tempDir, 's1.artifacts.json'), '{}');

        const gate = deferred<void>();
        const origReaddir = fsPromises.readdir.bind(fsPromises);
        let readdirCalls = 0;
        vi.spyOn(fsPromises, 'readdir').mockImplementation((async (
          ...args: Parameters<typeof fsPromises.readdir>
        ) => {
          readdirCalls += 1;
          await gate.promise;
          return origReaddir(...args);
        }) as typeof fsPromises.readdir);

        const abortedController = new AbortController();
        const reason = new Error('waiter cancelled');
        const first = cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          signal: abortedController.signal,
        });
        const second = cache.lookup(SCOPE, loader, { watchDir: tempDir });

        await vi.waitFor(() => {
          expect(readdirCalls).toBe(1);
        });
        abortedController.abort(reason);
        await expect(first).rejects.toBe(reason);

        gate.resolve();
        const secondLookup = await second;
        expect(secondLookup.status).toBe('cache_hit');
        expect(readdirCalls).toBe(1);
        expect(loader).toHaveBeenCalledTimes(1);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('fingerprints directories containing symlinks, dangling symlinks, and FIFOs via lstat without blocking', async () => {
      if (process.platform === 'win32') return;
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-symlink-fifo-'),
      );
      const cache = new PersistedSessionListCache(150, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        const realFile = path.join(tempDir, 'real.jsonl');
        fs.writeFileSync(realFile, '{"id":1}\n');
        fs.symlinkSync(realFile, path.join(tempDir, 'link.jsonl'));
        fs.symlinkSync(
          path.join(tempDir, 'missing-target.jsonl'),
          path.join(tempDir, 'dangling.jsonl'),
        );
        execFileSync('mkfifo', [path.join(tempDir, 'pipe.jsonl')]);

        const statSpy = vi.spyOn(fsPromises, 'stat');
        const lstatSpy = vi.spyOn(fsPromises, 'lstat');
        const loader = vi.fn(async () => snapshot());
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;
        expect(
          (await cache.lookup(SCOPE, loader, { watchDir: tempDir })).status,
        ).toBe('cache_hit');
        // Entry fingerprinting must use lstat (not stat), so dangling symlinks
        // stay fingerprinted instead of degrading the directory to stat_failed.
        const lstatTargets = lstatSpy.mock.calls.map(([p]) => String(p));
        expect(lstatTargets).toContain(path.join(tempDir, 'dangling.jsonl'));
        expect(lstatTargets).toContain(path.join(tempDir, 'pipe.jsonl'));
        const entryStats = statSpy.mock.calls
          .map(([p]) => String(p))
          .filter((p) => p !== tempDir);
        expect(entryStats).toEqual([]);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('single-flights concurrent in-flight freshness checks to avoid parallel readdir/lstat storms', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-inflight-singleflight-'),
      );
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        fs.writeFileSync(path.join(tempDir, 's1.jsonl'), '{"id":1}\n');
        const scanGate = deferred<void>();
        const scanEntered = deferred<void>();
        const scan = await cache.lookup(
          SCOPE,
          async () => {
            scanEntered.resolve();
            await scanGate.promise;
            return snapshot(1);
          },
          { watchDir: tempDir },
        );
        expect(scan.status).toBe('scan');
        await scanEntered.promise;

        // Pause readdir on the concurrent in-flight freshness checks and fire 8 overlapping lookups.
        const origReaddir = fsPromises.readdir.bind(fsPromises);
        const checkGate = deferred<void>();
        let checkReaddirCalls = 0;
        vi.spyOn(fsPromises, 'readdir').mockImplementation((async (
          ...args: Parameters<typeof fsPromises.readdir>
        ) => {
          checkReaddirCalls += 1;
          await checkGate.promise;
          return origReaddir(...args);
        }) as typeof fsPromises.readdir);

        const cancelledCtrl = new AbortController();
        const reason = new Error('waiter dropped');
        const joinPromises = [
          cache.lookup(SCOPE, async () => snapshot(1), {
            watchDir: tempDir,
            signal: cancelledCtrl.signal,
          }),
          ...Array.from({ length: 7 }, () =>
            cache.lookup(SCOPE, async () => snapshot(1), { watchDir: tempDir }),
          ),
        ];

        await vi.waitFor(() => {
          expect(checkReaddirCalls).toBe(1);
        });
        cancelledCtrl.abort(reason);
        await expect(joinPromises[0]).rejects.toBe(reason);

        checkGate.resolve();
        const joinedLookups = await Promise.all(joinPromises.slice(1));
        expect(joinedLookups.every((l) => l.status === 'single_flight')).toBe(
          true,
        );
        expect(checkReaddirCalls).toBe(1);

        scanGate.resolve();
        await scan.promise;
        await Promise.all(joinedLookups.map((l) => l.promise));
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('converts invalidate() during in-flight cached revalidation into a fresh scan instead of rejecting waiters', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-invalidate-mid-reval-'),
      );
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        fs.writeFileSync(path.join(tempDir, 's1.jsonl'), '{"id":1}\n');
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(snapshot(1))
          .mockResolvedValueOnce(snapshot(2));
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;

        const origReaddir = fsPromises.readdir.bind(fsPromises);
        const gate = deferred<void>();
        const paused = deferred<void>();
        let pausedOnce = false;
        vi.spyOn(fsPromises, 'readdir').mockImplementation((async (
          ...args: Parameters<typeof fsPromises.readdir>
        ) => {
          if (!pausedOnce) {
            pausedOnce = true;
            paused.resolve();
            await gate.promise;
          }
          return origReaddir(...args);
        }) as typeof fsPromises.readdir);

        const waiter = cache.lookup(SCOPE, loader, { watchDir: tempDir });
        await paused.promise;
        // Invalidate while revalidation is paused: waiter must NOT reject with
        // AbortError; it must fall through cleanly to a fresh scan.
        cache.invalidate(SCOPE);
        gate.resolve();

        const lookup = await waiter;
        expect(lookup.status).toBe('scan');
        expect((await lookup.promise).sessions).toHaveLength(2);
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('re-enters lookup when cache.clear() replaces the slot while awaiting cached revalidation', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-clear-mid-reval-'),
      );
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        fs.writeFileSync(path.join(tempDir, 's1.jsonl'), '{"id":1}\n');
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(snapshot(1))
          .mockResolvedValueOnce(snapshot(2));
        await (
          await cache.lookup(SCOPE, loader, { watchDir: tempDir })
        ).promise;

        const origStat = fsPromises.stat.bind(fsPromises);
        const gate = deferred<void>();
        const paused = deferred<void>();
        let pausedOnce = false;
        vi.spyOn(fsPromises, 'stat').mockImplementation((async (
          ...args: Parameters<typeof fsPromises.stat>
        ) => {
          if (!pausedOnce) {
            pausedOnce = true;
            paused.resolve();
            await gate.promise;
          }
          return origStat(...args);
        }) as typeof fsPromises.stat);

        const waiter = cache.lookup(SCOPE, loader, { watchDir: tempDir });
        await paused.promise;
        cache.clear();
        gate.resolve();

        const lookup = await waiter;
        expect(lookup.status).toBe('scan');
        expect((await lookup.promise).sessions).toHaveLength(2);
        expect(loader).toHaveBeenCalledTimes(2);

        // The re-entered lookup must have installed the fresh snapshot into the
        // live slots map (not the detached pre-clear slot), so the next lookup
        // gets a cache_hit without calling loader a third time.
        const followUp = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
        });
        expect(followUp.status).toBe('cache_hit');
        expect((await followUp.promise).sessions).toHaveLength(2);
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('re-enters lookup when slot.inFlight is superseded while awaiting an in-flight freshness check', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-inflight-superseded-'),
      );
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        fs.writeFileSync(path.join(tempDir, 's1.jsonl'), '{"id":1}\n');
        const scan1Gate = deferred<void>();
        const scan1Entered = deferred<void>();
        let loaderCalls = 0;
        const scan1 = await cache.lookup(
          SCOPE,
          async () => {
            loaderCalls += 1;
            scan1Entered.resolve();
            await scan1Gate.promise;
            return snapshot(1);
          },
          { watchDir: tempDir },
        );
        expect(scan1.status).toBe('scan');
        await scan1Entered.promise;

        const origReaddir = fsPromises.readdir.bind(fsPromises);
        const checkGate = deferred<void>();
        const checkPaused = deferred<void>();
        let pausedOnce = false;
        vi.spyOn(fsPromises, 'readdir').mockImplementation((async (
          ...args: Parameters<typeof fsPromises.readdir>
        ) => {
          if (!pausedOnce) {
            pausedOnce = true;
            checkPaused.resolve();
            await checkGate.promise;
          }
          return origReaddir(...args);
        }) as typeof fsPromises.readdir);

        // Waiter enters in-flight freshness check against scan1 and pauses on readdir.
        const waiterPromise = cache.lookup(
          SCOPE,
          async () => {
            loaderCalls += 1;
            return snapshot(2);
          },
          { watchDir: tempDir },
        );
        await checkPaused.promise;

        // While the freshness check is paused, invalidate scan1 so generation
        // bumps and scan1 is superseded.
        cache.invalidate(SCOPE);
        checkGate.resolve();

        const waiterLookup = await waiterPromise;
        // Must NOT join the invalidated scan1; must re-enter and start a fresh scan.
        expect(waiterLookup.status).toBe('scan');
        expect((await waiterLookup.promise).sessions).toHaveLength(2);
        expect(loaderCalls).toBe(2);

        scan1Gate.resolve();
        expect((await scan1.promise).sessions).toHaveLength(1);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('does not cache a solo scan whose pre-scan fingerprinting hit stat_failed', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-solo-stat-failed-'),
      );
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchDirectory: () => ({ close: () => {} }),
        enableDirectoryFingerprint: true,
      });
      try {
        fs.writeFileSync(path.join(tempDir, 's1.jsonl'), '{"id":1}\n');
        const origLstat = fsPromises.lstat.bind(fsPromises);
        let failOnce = true;
        vi.spyOn(fsPromises, 'lstat').mockImplementation((async (
          ...args: Parameters<typeof fsPromises.lstat>
        ) => {
          if (failOnce) {
            failOnce = false;
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          }
          return origLstat(...args);
        }) as typeof fsPromises.lstat);

        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(snapshot(1))
          .mockResolvedValueOnce(snapshot(2));
        const first = await cache.lookup(SCOPE, loader, { watchDir: tempDir });
        expect(first.status).toBe('scan');
        expect((await first.promise).sessions).toHaveLength(1);
        expect(failOnce).toBe(false);

        // Even immediately within short ttlMs, the unverified stat_failed scan
        // must NOT have been cached.
        const second = await cache.lookup(SCOPE, loader, { watchDir: tempDir });
        expect(second.status).toBe('scan');
        expect((await second.promise).sessions).toHaveLength(2);
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('incremental refresh and lightweight watcher mode (issue #19442)', () => {
    it('patches single-file writes incrementally without evicting the cold catalog or re-running the full loader', async () => {
      const tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-inc-cache-'));
      for (let i = 0; i < 3; i += 1) {
        fs.writeFileSync(path.join(tempDir, `session-${i}.jsonl`), '{}\n');
      }
      let onEvent: ((filename: string | null) => void) | undefined;
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        watchDirectory: (_dir, eventHandler) => {
          onEvent = eventHandler;
          return { close: vi.fn() };
        },
      });
      try {
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(snapshot(3));
        const refreshFiles = vi.fn(
          async (
            filenames: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ): Promise<PersistedSessionListSnapshot> => ({
            ...current,
            sessions: [
              ...current.sessions,
              {
                sessionId: `patched-${[...filenames].join(',')}`,
                workspaceCwd: '/repo/a',
                createdAt: '2026-06-01T00:00:00.000Z',
                updatedAt: '2026-06-01T00:01:00.000Z',
                clientCount: 0,
                hasActivePrompt: false,
              },
            ],
          }),
        );

        const first = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(first.status).toBe('scan');
        expect((await first.promise).sessions).toHaveLength(3);
        expect(loader).toHaveBeenCalledTimes(1);

        // Simulate repeated active-session appends arriving via fs.watch.
        onEvent?.('session-active.jsonl');
        onEvent?.('session-active.jsonl');
        onEvent?.('session-active.jsonl');

        const second = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(second.status).toBe('cache_hit');
        expect((await second.promise).sessions).toHaveLength(4);
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).toHaveBeenCalledTimes(1);
        expect([...refreshFiles.mock.calls[0]![0]]).toEqual([
          'session-active.jsonl',
        ]);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('keeps mid-scan cold snapshots cacheable when an active session writes during the scan', async () => {
      const tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-inc-midscan-'));
      for (let i = 0; i < 5; i += 1) {
        fs.writeFileSync(path.join(tempDir, `session-${i}.jsonl`), '{}\n');
      }
      let onEvent: ((filename: string | null) => void) | undefined;
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        watchDirectory: (_dir, eventHandler) => {
          onEvent = eventHandler;
          return { close: vi.fn() };
        },
      });
      try {
        let resolveLoader!: (value: PersistedSessionListSnapshot) => void;
        const loader = vi.fn(
          () =>
            new Promise<PersistedSessionListSnapshot>((resolve) => {
              resolveLoader = resolve;
            }),
        );
        const refreshFiles = vi.fn(
          async (
            _filenames: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ): Promise<PersistedSessionListSnapshot> => ({
            ...current,
            sessions: [...current.sessions],
          }),
        );

        const firstLookup = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(firstLookup.status).toBe('scan');
        await vi.waitFor(() => expect(onEvent).toBeDefined());

        // Active session writes repeatedly while the full scan is in flight.
        onEvent?.('active-live.jsonl');
        onEvent?.('active-live.jsonl');
        resolveLoader(snapshot(5));
        expect((await firstLookup.promise).sessions).toHaveLength(5);

        // Next request must NOT re-scan the workspace; it hits the cached cold
        // snapshot and incrementally refreshes just the dirty active file.
        const secondLookup = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(secondLookup.status).toBe('cache_hit');
        expect((await secondLookup.promise).sessions).toHaveLength(5);
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).toHaveBeenCalledTimes(1);
        expect([...refreshFiles.mock.calls[0]![0]]).toEqual([
          'active-live.jsonl',
        ]);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('falls back to a full scan without invoking refreshFiles at 65 dirty files and refreshes incrementally at the 64-file boundary (R1-13)', async () => {
      const tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-inc-overflow-'));
      let onEvent: ((filename: string | null) => void) | undefined;
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        watchDirectory: (_dir, eventHandler) => {
          onEvent = eventHandler;
          return { close: vi.fn() };
        },
      });
      try {
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(snapshot(2))
          .mockResolvedValueOnce(snapshot(3));
        const refreshFiles = vi.fn(
          async (
            _filenames: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ): Promise<PersistedSessionListSnapshot> => ({
            ...current,
            sessions: [...current.sessions],
          }),
        );

        const first = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await first.promise;
        await new Promise((r) => setTimeout(r, 70));

        // Exactly 64 dirty files stays on the incremental refresh path.
        for (let i = 0; i < 64; i += 1) {
          onEvent?.(`boundary-${i}.jsonl`);
        }
        const atCap = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(atCap.status).toBe('cache_hit');
        await atCap.promise;
        expect(refreshFiles).toHaveBeenCalledTimes(1);
        expect(refreshFiles.mock.calls[0]![0].size).toBe(64);
        expect(loader).toHaveBeenCalledTimes(1);

        // 65 dirty files exceeds the cap and falls back to full scan without calling refreshFiles.
        refreshFiles.mockClear();
        for (let i = 0; i < 65; i += 1) {
          onEvent?.(`bulk-${i}.jsonl`);
        }
        const overCap = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(overCap.status).toBe('scan');
        expect((await overCap.promise).sessions).toHaveLength(3);
        expect(refreshFiles).not.toHaveBeenCalled();
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('tracks sidecar/prompt-time watch events without rescanning and avoids full-dir lstat sweeps', async () => {
      const tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-inc-sidecar-'));
      for (let i = 0; i < 5; i += 1) {
        fs.writeFileSync(
          path.join(tempDir, `00000000-0000-4000-8000-00000000000${i}.jsonl`),
          '{}\n',
        );
      }
      let onEvent: ((filename: string | null) => void) | undefined;
      const onSidecarDirty = vi.fn();
      const cache = new PersistedSessionListCache(100, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        onSidecarDirty,
        watchDirectory: (_dir, eventHandler) => {
          onEvent = eventHandler;
          return { close: vi.fn() };
        },
      });
      const lstatSpy = vi.spyOn(fsPromises, 'lstat');
      try {
        const initial = snapshot(2);
        initial.promptTimesBySessionId = new Map([
          ['s-0', { value: '2026-06-01T00:00:00.000Z', persisted: true }],
          ['s-1', { value: '2026-06-01T00:01:00.000Z', persisted: true }],
        ]);
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(initial);
        const refreshFiles = vi.fn(async () => initial);

        const first = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await first.promise;
        expect(lstatSpy).not.toHaveBeenCalled();

        // Wait past short ttlMs (100ms) and coarse clock tick (50ms).
        await new Promise((r) => setTimeout(r, 150));

        const freshBefore = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(freshBefore).toBeDefined();
        expect(freshBefore?.hasHealthyWatcher).toBe(true);

        // Prompt-time sidecar write drops only s-0 from promptTimesBySessionId
        // and bumps sidecarVersion without triggering a rescan or refreshFiles.
        onEvent?.('s-0.prompt-time.json');
        expect(initial.promptTimesBySessionId.has('s-0')).toBe(false);
        expect(initial.promptTimesBySessionId.has('s-1')).toBe(true);

        const freshAfterPrompt = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(freshAfterPrompt?.sidecarVersion).not.toBe(
          freshBefore?.sidecarVersion,
        );

        // Row sidecar write invokes onSidecarDirty and bumps sidecarVersion.
        onEvent?.('s-1.artifacts.json');
        expect(onSidecarDirty).toHaveBeenCalledWith(initial, 's-1');
        const beforeRecency = await cache.peekFreshVersion(SCOPE, tempDir);
        onSidecarDirty.mockClear();
        onEvent?.('s-0.recency.json');
        expect(onSidecarDirty).not.toHaveBeenCalled();
        const afterRecency = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(afterRecency?.sidecarVersion).not.toBe(
          beforeRecency?.sidecarVersion,
        );

        const second = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(second.status).toBe('cache_hit');
        await second.promise;
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).not.toHaveBeenCalled();
        expect(lstatSpy).not.toHaveBeenCalled();

        // Dirty catalog file makes peekFreshVersion decline fast 304.
        onEvent?.('s-1.jsonl');
        expect(await cache.peekFreshVersion(SCOPE, tempDir)).toBeUndefined();
      } finally {
        lstatSpy.mockRestore();
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('restores dirty files when the sole waiter aborts during an incremental refresh', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-inc-abort-restore-'),
      );
      fs.writeFileSync(path.join(tempDir, 'session-0.jsonl'), '{}\n');
      let onEvent: ((filename: string | null) => void) | undefined;
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        watchDirectory: (_dir, eventHandler) => {
          onEvent = eventHandler;
          return { close: vi.fn() };
        },
      });
      try {
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(snapshot(1));
        let firstCall = true;
        const refreshFiles = vi.fn(
          async (
            filenames: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
            signal: AbortSignal,
          ): Promise<PersistedSessionListSnapshot> => {
            if (firstCall) {
              firstCall = false;
              await new Promise<void>((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), {
                  once: true,
                });
              });
            }
            return {
              ...current,
              sessions: [
                ...current.sessions,
                {
                  sessionId: `restored-${[...filenames].join(',')}`,
                  workspaceCwd: '/repo/a',
                  createdAt: '2026-06-01T00:00:00.000Z',
                  updatedAt: '2026-06-01T00:02:00.000Z',
                  clientCount: 0,
                  hasActivePrompt: false,
                },
              ],
            };
          },
        );

        const first = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await first.promise;

        onEvent?.('session-0.jsonl');

        const controller = new AbortController();
        const reason = new Error('caller cancelled incremental refresh');
        const aborted = cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
          signal: controller.signal,
        });
        await vi.waitFor(() => expect(refreshFiles).toHaveBeenCalledTimes(1));
        controller.abort(reason);
        await expect(aborted.then((r) => r.promise)).rejects.toBe(reason);

        // Next caller must still observe session-0.jsonl as dirty and refresh it.
        const retry = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(retry.status).toBe('cache_hit');
        const result = await retry.promise;
        expect(result.sessions).toHaveLength(2);
        expect(result.sessions[1]?.sessionId).toBe('restored-session-0.jsonl');
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).toHaveBeenCalledTimes(2);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('preserves worktree projections while invalidating ETags for worktree and recency sidecars', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-inc-worktree-sidecar-'),
      );
      let onEvent: ((filename: string | null) => void) | undefined;
      const onSidecarDirty = vi.fn();
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        onSidecarDirty,
        watchDirectory: (_dir, eventHandler) => {
          onEvent = eventHandler;
          return { close: vi.fn() };
        },
      });
      try {
        const initial = snapshot(1);
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(initial);
        const first = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles: async () => initial,
        });
        await first.promise;
        await new Promise((r) => setTimeout(r, 70));

        const v0 = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(v0).toBeDefined();

        onEvent?.('session-0.worktree.json');
        const v1 = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(v1?.sidecarVersion).not.toBe(v0?.sidecarVersion);
        expect(onSidecarDirty).not.toHaveBeenCalled();

        onEvent?.('session-0.1700000000000.1234.worktree-snapshot.tar.gz');
        const v2 = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(v2?.sidecarVersion).not.toBe(v1?.sidecarVersion);
        expect(onSidecarDirty).not.toHaveBeenCalled();

        onEvent?.('session-0.recency.json');
        const v3 = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(v3?.sidecarVersion).not.toBe(v2?.sidecarVersion);
        expect(onSidecarDirty).not.toHaveBeenCalled();
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('rechecks a missing watchDir (ENOENT) on subsequent lookups so the first created session is visible immediately', async () => {
      const parentDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-inc-missing-dir-'),
      );
      const missingChatsDir = path.join(parentDir, 'chats');
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
      });
      try {
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(snapshot(0))
          .mockResolvedValueOnce(snapshot(1));
        const refreshFiles = vi.fn(async () => undefined);

        const first = await cache.lookup(SCOPE, loader, {
          watchDir: missingChatsDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(first.status).toBe('scan');
        expect((await first.promise).sessions).toHaveLength(0);
        expect(
          await cache.peekFreshVersion(SCOPE, missingChatsDir),
        ).toBeUndefined();

        // While the directory still does not exist, hits stay cached.
        const stillMissing = await cache.lookup(SCOPE, loader, {
          watchDir: missingChatsDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(stillMissing.status).toBe('cache_hit');
        expect((await stillMissing.promise).sessions).toHaveLength(0);
        expect(loader).toHaveBeenCalledTimes(1);

        // Creating chats/ immediately invalidates the empty ENOENT snapshot.
        fs.mkdirSync(missingChatsDir, { recursive: true });
        fs.writeFileSync(path.join(missingChatsDir, 'session-0.jsonl'), '{}\n');

        const afterCreate = await cache.lookup(SCOPE, loader, {
          watchDir: missingChatsDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(afterCreate.status).toBe('scan');
        expect((await afterCreate.promise).sessions).toHaveLength(1);
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        cache.clear();
        fs.rmSync(parentDir, { recursive: true, force: true });
      }
    });

    it('joins an in-flight incremental refresh when a second concurrent lookup arrives after dirtyFiles was drained', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-inc-concurrent-join-'),
      );
      fs.writeFileSync(path.join(tempDir, 'session-0.jsonl'), '{}\n');
      let onEvent: ((filename: string | null) => void) | undefined;
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        watchDirectory: (_dir, eventHandler) => {
          onEvent = eventHandler;
          return { close: vi.fn() };
        },
      });
      try {
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(snapshot(1));
        let releaseRefresh!: () => void;
        let refreshStarted!: () => void;
        const refreshStartedPromise = new Promise<void>((resolve) => {
          refreshStarted = resolve;
        });
        const refreshFiles = vi.fn(
          async (
            _filenames: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ): Promise<PersistedSessionListSnapshot> => {
            refreshStarted();
            await new Promise<void>((resolve) => {
              releaseRefresh = resolve;
            });
            return {
              ...current,
              sessions: [
                {
                  ...current.sessions[0]!,
                  displayName: 'fresh-after-join',
                },
              ],
            };
          },
        );

        const warm = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await warm.promise;
        await new Promise((r) => setTimeout(r, 70));

        onEvent?.('session-0.jsonl');

        // Request 1 drains dirtyFiles and parks inside refreshFiles.
        const req1 = cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await refreshStartedPromise;

        // Request 2 arrives while dirtyFiles is empty and refreshFiles is in flight;
        // it must join req1's refresh rather than returning the stale pre-refresh snapshot.
        const req2 = cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await new Promise((r) => setTimeout(r, 20));
        releaseRefresh();

        const [res1, res2] = await Promise.all([
          req1.then((r) => r.promise),
          req2.then((r) => r.promise),
        ]);
        expect(res1.sessions[0]?.displayName).toBe('fresh-after-join');
        expect(res2.sessions[0]?.displayName).toBe('fresh-after-join');
        expect(refreshFiles).toHaveBeenCalledTimes(1);
        expect(loader).toHaveBeenCalledTimes(1);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('falls back to a fresh scan instead of rejecting when invalidate() interrupts an in-flight incremental refresh (R1-1)', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-inc-invalidate-'),
      );
      fs.writeFileSync(path.join(tempDir, 'session-0.jsonl'), '{}\n');
      let onEvent: ((filename: string | null) => void) | undefined;
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        watchDirectory: (_dir, eventHandler) => {
          onEvent = eventHandler;
          return { close: vi.fn() };
        },
      });
      try {
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(snapshot(1))
          .mockResolvedValueOnce(snapshot(2));
        let refreshParked!: () => void;
        const refreshParkedPromise = new Promise<void>((resolve) => {
          refreshParked = resolve;
        });
        const refreshFiles = vi.fn(
          async (
            _filenames: ReadonlySet<string>,
            _current: PersistedSessionListSnapshot,
            signal: AbortSignal,
          ): Promise<PersistedSessionListSnapshot | undefined> => {
            refreshParked();
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
            });
            return undefined;
          },
        );

        const warm = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await warm.promise;
        await new Promise((r) => setTimeout(r, 70));

        onEvent?.('session-0.jsonl');
        const pendingLookup = cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await refreshParkedPromise;

        cache.invalidate(SCOPE);

        const resolved = await pendingLookup;
        expect(resolved.status).toBe('scan');
        expect((await resolved.promise).sessions).toHaveLength(2);
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('skips caching on darwin when a mid-scan ABA ghost occurs alongside an appended live transcript (R1-2)', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-darwin-aba-inc-'),
      );
      const liveId = '550e8400-e29b-41d4-a716-4466554400aa';
      const ghostId = '550e8400-e29b-41d4-a716-4466554400bb';
      const liveFile = path.join(tempDir, `${liveId}.jsonl`);
      const ghostFile = path.join(tempDir, `${ghostId}.jsonl`);
      fs.writeFileSync(liveFile, '{"step":1}\n');

      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
      });
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
      });
      try {
        let resolveFirstLoader!: (s: PersistedSessionListSnapshot) => void;
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolveFirstLoader = resolve;
              }),
          )
          .mockResolvedValueOnce({
            sessions: [
              {
                sessionId: liveId,
                workspaceCwd: '/repo/a',
                createdAt: '2026-06-01T00:00:00.000Z',
                updatedAt: '2026-06-01T00:01:00.000Z',
                clientCount: 0,
                hasActivePrompt: false,
              },
            ],
            truncated: false,
            scanPages: 1,
            scanDurationMs: 1,
            storageMetaById: new Map([
              [liveId, { mtimeMs: 1, fileName: `${liveId}.jsonl` }],
            ]),
          });
        const refreshFiles = vi.fn(
          async (
            _filenames: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ) => current,
        );

        const first = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        await vi.waitFor(() => expect(resolveFirstLoader).toBeDefined());

        // Mid-scan: create + delete transient ghost AND append live.jsonl.
        fs.writeFileSync(ghostFile, '{"ghost":true}\n');
        fs.unlinkSync(ghostFile);
        fs.appendFileSync(liveFile, '{"step":2}\n');

        // Loader observed the transient ghost before it was unlinked.
        resolveFirstLoader({
          sessions: [
            {
              sessionId: liveId,
              workspaceCwd: '/repo/a',
              createdAt: '2026-06-01T00:00:00.000Z',
              updatedAt: '2026-06-01T00:00:00.000Z',
              clientCount: 0,
              hasActivePrompt: false,
            },
            {
              sessionId: ghostId,
              workspaceCwd: '/repo/a',
              createdAt: '2026-06-01T00:00:00.000Z',
              updatedAt: '2026-06-01T00:00:00.000Z',
              clientCount: 0,
              hasActivePrompt: false,
            },
          ],
          truncated: false,
          scanPages: 1,
          scanDurationMs: 1,
          storageMetaById: new Map([
            [liveId, { mtimeMs: 1, fileName: `${liveId}.jsonl` }],
            [ghostId, { mtimeMs: 2, fileName: `${ghostId}.jsonl` }],
          ]),
        });
        await first.promise;

        // Follow-up must NOT serve the cached ghost as cache_hit.
        const second = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        expect(second.status).toBe('scan');
        const secondSnap = await second.promise;
        expect(secondSnap.sessions.map((s) => s.sessionId)).toEqual([liveId]);
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        cache.clear();
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
        });
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('detects missed .title.json creates during lightweight reconcile without a watcher event (R1-5)', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-inc-missed-title-'),
      );
      const id = '550e8400-e29b-41d4-a716-4466554400cc';
      fs.writeFileSync(path.join(tempDir, `${id}.jsonl`), '{}\n');
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        // Silent watcher that delivers no events.
        watchDirectory: () => ({ close: vi.fn() }),
      });
      try {
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce({
            sessions: [
              {
                sessionId: id,
                workspaceCwd: '/repo/a',
                displayName: 'Old Title',
                createdAt: '2026-06-01T00:00:00.000Z',
                updatedAt: '2026-06-01T00:00:00.000Z',
                clientCount: 0,
                hasActivePrompt: false,
              },
            ],
            truncated: false,
            scanPages: 1,
            scanDurationMs: 1,
            storageMetaById: new Map([
              [id, { mtimeMs: 1, fileName: `${id}.jsonl` }],
            ]),
          });
        const refreshFiles = vi.fn(
          async (
            filenames: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ): Promise<PersistedSessionListSnapshot> => ({
            ...current,
            sessions: [
              {
                ...current.sessions[0]!,
                displayName: filenames.has(`${id}.title.json`)
                  ? 'New Title'
                  : 'Old Title',
              },
            ],
          }),
        );

        const first = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await first.promise;
        await new Promise((r) => setTimeout(r, 70));

        // Silently create <id>.title.json (advances dir mtime, no watcher event).
        fs.writeFileSync(
          path.join(tempDir, `${id}.title.json`),
          JSON.stringify({
            version: 1,
            displayName: 'New Title',
            source: 'manual',
            updatedAt: '2026-06-01T00:01:00.000Z',
          }),
        );

        const second = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(second.status).toBe('cache_hit');
        expect((await second.promise).sessions[0]?.displayName).toBe(
          'New Title',
        );
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).toHaveBeenCalledTimes(1);
        expect([...refreshFiles.mock.calls[0]![0]]).toEqual([
          `${id}.title.json`,
        ]);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('suppresses self-echo .prompt-time.json within ignoreSidecarEchoUntil and invalidates once expired or unset (R1-15)', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-inc-prompt-echo-'),
      );
      let onEvent: ((filename: string | null) => void) | undefined;
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        watchDirectory: (_dir, eventHandler) => {
          onEvent = eventHandler;
          return { close: vi.fn() };
        },
      });
      try {
        const initial = snapshot(2);
        const now = Date.now();
        initial.promptTimesBySessionId = new Map([
          [
            'session-0',
            {
              value: '2026-06-01T00:00:00.000Z',
              persisted: true,
              ignoreSidecarEchoUntil: now + 5_000,
            },
          ],
          [
            'session-1',
            {
              value: '2026-06-01T00:01:00.000Z',
              persisted: true,
              ignoreSidecarEchoUntil: now - 10,
            },
          ],
        ]);
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(initial);
        const first = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles: async () => initial,
        });
        await first.promise;
        await new Promise((r) => setTimeout(r, 70));

        const v0 = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(v0).toBeDefined();

        // Inside window: self-write echo is ignored (keeps entry and sidecarVersion).
        onEvent?.('session-0.prompt-time.json');
        expect(initial.promptTimesBySessionId.has('session-0')).toBe(true);
        const vAfterEcho = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(vAfterEcho?.sidecarVersion).toBe(v0?.sidecarVersion);

        // Expired window: external prompt-time write deletes entry and bumps sidecarVersion.
        onEvent?.('session-1.prompt-time.json');
        expect(initial.promptTimesBySessionId.has('session-1')).toBe(false);
        const vAfterExpired = await cache.peekFreshVersion(SCOPE, tempDir);
        expect(vAfterExpired?.sidecarVersion).not.toBe(v0?.sidecarVersion);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('does not evict a sibling-installed value when dirMissingAtScan recheck resolves late', async () => {
      const tempRoot = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-dir-missing-race-'),
      );
      const missingDir = path.join(tempRoot, 'chats');
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        enableDirectoryFingerprint: true,
        watchDirectory: () => ({ close: vi.fn() }),
      });

      let pauseFirstRecheck!: () => void;
      const firstRecheckPaused = new Promise<void>((resolve) => {
        pauseFirstRecheck = resolve;
      });
      let releaseFirstRecheck!: () => void;
      const firstRecheckGate = new Promise<void>((resolve) => {
        releaseFirstRecheck = resolve;
      });

      const origStat = fsPromises.stat;
      let statSpy: { mockRestore(): void } | undefined;

      try {
        // 1. Initial scan while chats/ does not exist caches dirMissingAtScan=true.
        const emptySnap = snapshot(0);
        const realSnap = snapshot(2);
        const loader = vi
          .fn<() => Promise<PersistedSessionListSnapshot>>()
          .mockResolvedValueOnce(emptySnap)
          .mockResolvedValueOnce(realSnap)
          .mockResolvedValueOnce(snapshot(99));

        const initial = await cache.lookup(SCOPE, loader, {
          watchDir: missingDir,
          trustHealthyWatcher: true,
          refreshFiles: async (_files, current) => current,
        });
        expect((await initial.promise).sessions).toHaveLength(0);
        expect(loader).toHaveBeenCalledTimes(1);

        // 2. Directory appears on disk.
        fs.mkdirSync(missingDir, { recursive: true });
        fs.writeFileSync(
          path.join(missingDir, '00000000-0000-4000-8000-000000000001.jsonl'),
          '{}\n',
        );

        // 3. Intercept the first post-creation stat(missingDir) from waiter A so
        // waiter B runs to completion and installs `realSnap` while waiter A is
        // still awaiting `isExistingDirectoryAsync`.
        let intercepted = false;
        statSpy = vi
          .spyOn(fsPromises, 'stat')
          .mockImplementation(async (targetPath, ...rest) => {
            const result = await origStat(targetPath, ...rest);
            if (!intercepted && String(targetPath) === missingDir) {
              intercepted = true;
              pauseFirstRecheck();
              await firstRecheckGate;
            }
            return result;
          });

        const waiterA = cache.lookup(SCOPE, loader, {
          watchDir: missingDir,
          trustHealthyWatcher: true,
          refreshFiles: async (_files, current) => current,
        });
        await firstRecheckPaused;

        // Waiter B sees missingDir exists, evicts emptySnap, scans, and installs realSnap.
        const waiterB = await cache.lookup(SCOPE, loader, {
          watchDir: missingDir,
          trustHealthyWatcher: true,
          refreshFiles: async (_files, current) => current,
        });
        expect((await waiterB.promise).sessions).toHaveLength(2);
        expect(loader).toHaveBeenCalledTimes(2);

        // Release waiter A: it must see `slot.value !== value`, loop to hit
        // `realSnap`, and NOT evict `realSnap` or trigger a third scan.
        releaseFirstRecheck();
        const resolvedA = await waiterA;
        expect((await resolvedA.promise).sessions).toHaveLength(2);
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        releaseFirstRecheck();
        statSpy?.mockRestore();
        cache.clear();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === 'darwin')(
      'reconcile preserves a healthy watched incremental snapshot, marks sessionIds dirty, and discovers new files without a full rescan',
      async () => {
        const tempRoot = fs.mkdtempSync(
          path.join(tmpdir(), 'qwen-cache-reconcile-'),
        );
        const chatsDir = path.join(tempRoot, 'chats');
        fs.mkdirSync(chatsDir, { recursive: true });
        const sidA = '550e8400-e29b-41d4-a716-446655440301';
        const sidB = '550e8400-e29b-41d4-a716-446655440302';
        fs.writeFileSync(path.join(chatsDir, `${sidA}.jsonl`), '{"a":1}\n');

        const onSidecarDirty = vi.fn();
        const cache = new PersistedSessionListCache(2_000, 50_000, {
          watchedTtlMs: 30_000,
          onSidecarDirty,
        });
        const promptTimes = new Map<string, PersistedSessionPromptTimeEntry>([
          [sidA, { value: '2026-08-10T00:00:00.000Z', persisted: true }],
        ]);
        const summaryA = {
          sessionId: sidA,
          workspaceCwd: '/w',
          createdAt: '2026-08-10T00:00:00.000Z',
          clientCount: 0,
          hasActivePrompt: false,
        } as BridgeSessionSummary;
        const initialSnap: PersistedSessionListSnapshot = {
          sessions: [summaryA],
          summaryById: new Map([[sidA, summaryA]]),
          storageMetaById: new Map([
            [sidA, { fileName: `${sidA}.jsonl`, mtimeMs: 1_000 }],
          ]),
          promptTimesBySessionId: promptTimes,
          scanPages: 1,
          truncated: false,
          scanDurationMs: 1,
        };
        const loader = vi.fn(async () => initialSnap);
        const refreshFiles = vi.fn(
          async (
            files: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ) => {
            const nextSummaryById = new Map(current.summaryById);
            const nextMeta = new Map(current.storageMetaById ?? []);
            for (const file of files) {
              const id = file.replace(/\.jsonl$/, '');
              nextSummaryById.set(id, {
                sessionId: id,
                workspaceCwd: '/w',
                createdAt: '2026-08-10T00:00:00.000Z',
                clientCount: 0,
                hasActivePrompt: false,
                displayName: `refreshed:${id}`,
              } as BridgeSessionSummary);
              nextMeta.set(id, { fileName: file, mtimeMs: 2_000 });
            }
            return {
              ...current,
              sessions: [...nextSummaryById.values()],
              summaryById: nextSummaryById,
              storageMetaById: nextMeta,
            };
          },
        );

        try {
          const cold = await cache.lookup(SCOPE, loader, {
            watchDir: chatsDir,
            trustHealthyWatcher: true,
            refreshFiles,
          });
          await cold.promise;
          expect(loader).toHaveBeenCalledTimes(1);
          const beforeVersions = cache.getCurrentVersions(SCOPE);
          expect(beforeVersions?.hasHealthyWatcher).toBe(true);

          // Add a brand-new transcript on disk AND reconcile with live sidA.
          fs.writeFileSync(path.join(chatsDir, `${sidB}.jsonl`), '{"b":1}\n');
          cache.reconcile(SCOPE, { sessionIds: [sidA] });

          expect(onSidecarDirty).toHaveBeenCalledWith(initialSnap, sidA);
          expect(promptTimes.has(sidA)).toBe(false);
          expect(cache.getCurrentVersions(SCOPE)).toBeUndefined();

          const next = await cache.lookup(SCOPE, loader, {
            watchDir: chatsDir,
            trustHealthyWatcher: true,
            refreshFiles,
          });
          const snap = await next.promise;
          // Must NOT trigger a full loader rescan; incremental refresh covers both.
          expect(loader).toHaveBeenCalledTimes(1);
          expect(refreshFiles).toHaveBeenCalledTimes(1);
          const refreshedSet = refreshFiles.mock.calls[0]?.[0];
          expect(refreshedSet?.has(`${sidA}.jsonl`)).toBe(true);
          expect(refreshedSet?.has(`${sidB}.jsonl`)).toBe(true);
          expect(snap.summaryById?.get(sidA)?.displayName).toBe(
            `refreshed:${sidA}`,
          );
          expect(snap.summaryById?.get(sidB)?.displayName).toBe(
            `refreshed:${sidB}`,
          );
          const afterVersions = cache.getCurrentVersions(SCOPE);
          expect(afterVersions?.sidecarVersion).toBeGreaterThan(
            beforeVersions!.sidecarVersion,
          );
        } finally {
          cache.clear();
          fs.rmSync(tempRoot, { recursive: true, force: true });
        }
      },
    );

    it('reconcile falls back to full slot invalidation when unwatched (R1-10)', async () => {
      const unwatched = new PersistedSessionListCache(2_000, 50_000);
      const snap1 = snapshot(1);
      const snap2 = snapshot(2);
      const unwatchedLoader = vi
        .fn()
        .mockResolvedValueOnce(snap1)
        .mockResolvedValueOnce(snap2);
      await (
        await unwatched.lookup(SCOPE, unwatchedLoader)
      ).promise;
      unwatched.reconcile(SCOPE, { sessionIds: ['s1'] });
      const afterUnwatched = await (
        await unwatched.lookup(SCOPE, unwatchedLoader)
      ).promise;
      expect(afterUnwatched).toBe(snap2);
      expect(unwatchedLoader).toHaveBeenCalledTimes(2);
      unwatched.clear();
    });

    it('reconcile invalidates an in-flight full scan and a warm watched slot with an in-flight incremental refresh (R1-10)', async () => {
      // Cold in-flight full scan cannot install a stale value after reconcile.
      const inflightCache = new PersistedSessionListCache(2_000, 50_000);
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const staleSnap = snapshot(1);
      const freshSnap = snapshot(3);
      const inflightLoader = vi
        .fn()
        .mockImplementationOnce(async () => {
          await firstGate;
          return staleSnap;
        })
        .mockResolvedValueOnce(freshSnap);
      const firstLookup = await inflightCache.lookup(SCOPE, inflightLoader);
      inflightCache.reconcile(SCOPE);
      releaseFirst();
      expect(await firstLookup.promise).toBe(staleSnap);
      expect(
        await (
          await inflightCache.lookup(SCOPE, inflightLoader)
        ).promise,
      ).toBe(freshSnap);
      expect(inflightLoader).toHaveBeenCalledTimes(2);
      inflightCache.clear();

      // Warm watched slot with a committed value + in-flight incremental refresh:
      // only slot.inFlightRefresh triggers full invalidation here.
      const tempRoot = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-reconcile-inflight-refresh-'),
      );
      const chatsDir = path.join(tempRoot, 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      const sidA = '550e8400-e29b-41d4-a716-446655440320';
      fs.writeFileSync(path.join(chatsDir, `${sidA}.jsonl`), '{"a":1}\n');
      let emitWatch!: (name: string | null) => void;
      const warmCache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        shouldInvalidateFilename: isSessionCatalogRelevantFilename,
        watchDirectory: (_dir, onEvent) => {
          emitWatch = onEvent;
          return { close: vi.fn() };
        },
      });
      const warmSnap1 = snapshot(1);
      const warmSnap2 = snapshot(2);
      const warmLoader = vi
        .fn()
        .mockResolvedValueOnce(warmSnap1)
        .mockResolvedValueOnce(warmSnap2);
      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((r) => {
        releaseRefresh = r;
      });
      let refreshEntered!: () => void;
      const refreshEnteredPromise = new Promise<void>((r) => {
        refreshEntered = r;
      });
      const refreshFiles = vi.fn(
        async (
          _files: ReadonlySet<string>,
          current: PersistedSessionListSnapshot,
        ) => {
          refreshEntered();
          await refreshGate;
          return current;
        },
      );
      try {
        await (
          await warmCache.lookup(SCOPE, warmLoader, {
            watchDir: chatsDir,
            trustHealthyWatcher: true,
            refreshFiles,
          })
        ).promise;
        expect(warmCache.getCurrentVersions(SCOPE)?.hasHealthyWatcher).toBe(
          true,
        );

        emitWatch(`${sidA}.jsonl`);
        const pendingLookup = warmCache.lookup(SCOPE, warmLoader, {
          watchDir: chatsDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await refreshEnteredPromise;

        // Reconcile while incremental refresh is in flight invalidates the
        // committed warm slot and forces a fresh full scan on fallback.
        warmCache.reconcile(SCOPE, { sessionIds: [sidA] });
        releaseRefresh();
        const settled = await (await pendingLookup).promise;
        expect(settled).toBe(warmSnap2);
        expect(warmLoader).toHaveBeenCalledTimes(2);
      } finally {
        warmCache.clear();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === 'darwin')(
      'reconcile overflowing >64 sessionIds immediately invalidates while keeping the watcher open (R1-10)',
      async () => {
        const tempRoot = fs.mkdtempSync(
          path.join(tmpdir(), 'qwen-cache-reconcile-overflow-'),
        );
        const chatsDir = path.join(tempRoot, 'chats');
        fs.mkdirSync(chatsDir, { recursive: true });
        const closeSpy = vi.fn();
        const watchDirectory = vi.fn(() => ({ close: closeSpy }));
        const overflowCache = new PersistedSessionListCache(2_000, 50_000, {
          watchedTtlMs: 30_000,
          shouldInvalidateFilename: isSessionCatalogRelevantFilename,
          watchDirectory,
        });
        const overflowLoader = vi.fn(async () => snapshot(1));
        const refreshFiles = vi.fn(
          async (
            _files: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ) => current,
        );
        try {
          await (
            await overflowCache.lookup(SCOPE, overflowLoader, {
              watchDir: chatsDir,
              trustHealthyWatcher: true,
              refreshFiles,
            })
          ).promise;
          expect(overflowLoader).toHaveBeenCalledTimes(1);
          expect(watchDirectory).toHaveBeenCalledTimes(1);
          const manyIds = Array.from(
            { length: 65 },
            (_, i) =>
              `550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`,
          );
          overflowCache.reconcile(SCOPE, { sessionIds: manyIds });
          // Invalidation happens immediately inside reconcile() with
          // keepWatcher: true — so the watcher stays open and is reused on
          // the next lookup instead of closing and downgrading.
          expect(overflowCache.getCurrentVersions(SCOPE)).toBeUndefined();
          expect(closeSpy).not.toHaveBeenCalled();

          const res = await overflowCache.lookup(SCOPE, overflowLoader, {
            watchDir: chatsDir,
            trustHealthyWatcher: true,
            refreshFiles,
          });
          await res.promise;
          expect(res.status).toBe('scan');
          expect(overflowLoader).toHaveBeenCalledTimes(2);
          expect(refreshFiles).not.toHaveBeenCalled();
          expect(closeSpy).not.toHaveBeenCalled();
          expect(watchDirectory).toHaveBeenCalledTimes(1);
          expect(
            overflowCache.getCurrentVersions(SCOPE)?.hasHealthyWatcher,
          ).toBe(true);
        } finally {
          overflowCache.clear();
          fs.rmSync(tempRoot, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === 'darwin')(
      'reconcile landing while lightweight readdir is in flight is not cleared by the stale readdir',
      async () => {
        const tempRoot = fs.mkdtempSync(
          path.join(tmpdir(), 'qwen-cache-reconcile-race-'),
        );
        const chatsDir = path.join(tempRoot, 'chats');
        fs.mkdirSync(chatsDir, { recursive: true });
        const sidA = '550e8400-e29b-41d4-a716-446655440311';
        const sidLate = '550e8400-e29b-41d4-a716-446655440312';
        fs.writeFileSync(path.join(chatsDir, `${sidA}.jsonl`), '{"a":1}\n');

        const cache = new PersistedSessionListCache(2_000, 50_000, {
          watchedTtlMs: 30_000,
        });
        const summaryA = {
          sessionId: sidA,
          workspaceCwd: '/w',
          createdAt: '2026-08-10T00:00:00.000Z',
          clientCount: 0,
          hasActivePrompt: false,
        } as BridgeSessionSummary;
        const initialSnap: PersistedSessionListSnapshot = {
          sessions: [summaryA],
          summaryById: new Map([[sidA, summaryA]]),
          storageMetaById: new Map([
            [sidA, { fileName: `${sidA}.jsonl`, mtimeMs: 1_000 }],
          ]),
          scanPages: 1,
          truncated: false,
          scanDurationMs: 1,
        };
        const loader = vi.fn(async () => initialSnap);
        const refreshFiles = vi.fn(
          async (
            files: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ) => {
            const nextSummaryById = new Map(current.summaryById);
            const nextMeta = new Map(current.storageMetaById ?? []);
            for (const file of files) {
              const id = file.replace(/\.jsonl$/, '');
              nextSummaryById.set(id, {
                sessionId: id,
                workspaceCwd: '/w',
                createdAt: '2026-08-10T00:00:00.000Z',
                clientCount: 0,
                hasActivePrompt: false,
              } as BridgeSessionSummary);
              nextMeta.set(id, { fileName: file, mtimeMs: 2_000 });
            }
            return {
              ...current,
              sessions: [...nextSummaryById.values()],
              summaryById: nextSummaryById,
              storageMetaById: nextMeta,
            };
          },
        );

        let readdirSpy: { mockRestore(): void } | undefined;
        try {
          await (
            await cache.lookup(SCOPE, loader, {
              watchDir: chatsDir,
              trustHealthyWatcher: true,
              refreshFiles,
            })
          ).promise;

          // First reconcile arms pendingDirReconcile. Intercept the first
          // readdir so a second file + reconcile land AFTER the stale directory
          // listing was captured and BEFORE it resolves.
          cache.reconcile(SCOPE);
          const origReaddir = fsPromises.readdir.bind(fsPromises);
          let intercepted = false;
          readdirSpy = vi.spyOn(fsPromises, 'readdir').mockImplementation(((
            dir: Parameters<typeof fsPromises.readdir>[0],
            options?: Parameters<typeof fsPromises.readdir>[1],
          ) =>
            (
              origReaddir as (
                d: Parameters<typeof fsPromises.readdir>[0],
                o?: Parameters<typeof fsPromises.readdir>[1],
              ) => Promise<unknown>
            )(dir, options).then((result) => {
              if (!intercepted && String(dir) === chatsDir) {
                intercepted = true;
                fs.writeFileSync(
                  path.join(chatsDir, `${sidLate}.jsonl`),
                  '{"late":1}\n',
                );
                cache.reconcile(SCOPE);
              }
              return result;
            })) as typeof fsPromises.readdir);

          const next = await (
            await cache.lookup(SCOPE, loader, {
              watchDir: chatsDir,
              trustHealthyWatcher: true,
              refreshFiles,
            })
          ).promise;
          expect(intercepted).toBe(true);
          expect(loader).toHaveBeenCalledTimes(1);
          expect(next.summaryById?.has(sidLate)).toBe(true);
        } finally {
          readdirSpy?.mockRestore();
          cache.clear();
          fs.rmSync(tempRoot, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === 'darwin')(
      'reconcile arms pendingDirReconcile so a same-clock create with no sessionIds and a silent watcher is still discovered',
      async () => {
        const tempRoot = fs.mkdtempSync(
          path.join(tmpdir(), 'qwen-cache-reconcile-r2-'),
        );
        const chatsDir = path.join(tempRoot, 'chats');
        fs.mkdirSync(chatsDir, { recursive: true });
        const sidA = '550e8400-e29b-41d4-a716-446655440321';
        const sidNew = '550e8400-e29b-41d4-a716-446655440322';
        fs.writeFileSync(path.join(chatsDir, `${sidA}.jsonl`), '{"a":1}\n');

        // Inject a silent watcher so no fs.watch event ever arrives.
        const silentWatch: WatchSessionListDirectory = () => ({
          close: vi.fn(),
        });
        const cache = new PersistedSessionListCache(2_000, 50_000, {
          watchedTtlMs: 30_000,
          watchDirectory: silentWatch,
        });
        const summaryA = {
          sessionId: sidA,
          workspaceCwd: '/w',
          createdAt: '2026-08-10T00:00:00.000Z',
          clientCount: 0,
          hasActivePrompt: false,
        } as BridgeSessionSummary;
        const initialSnap: PersistedSessionListSnapshot = {
          sessions: [summaryA],
          summaryById: new Map([[sidA, summaryA]]),
          storageMetaById: new Map([
            [sidA, { fileName: `${sidA}.jsonl`, mtimeMs: 1_000 }],
          ]),
          scanPages: 1,
          truncated: false,
          scanDurationMs: 1,
        };
        const loader = vi.fn(async () => initialSnap);
        const refreshFiles = vi.fn(
          async (
            files: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ) => {
            const nextSummaryById = new Map(current.summaryById);
            const nextMeta = new Map(current.storageMetaById ?? []);
            for (const file of files) {
              const id = file.replace(/\.jsonl$/, '');
              nextSummaryById.set(id, {
                sessionId: id,
                workspaceCwd: '/w',
                createdAt: '2026-08-10T00:00:00.000Z',
                clientCount: 0,
                hasActivePrompt: false,
              } as BridgeSessionSummary);
              nextMeta.set(id, { fileName: file, mtimeMs: 2_000 });
            }
            return {
              ...current,
              sessions: [...nextSummaryById.values()],
              summaryById: nextSummaryById,
              storageMetaById: nextMeta,
            };
          },
        );

        let statSpy: { mockRestore(): void } | undefined;
        try {
          const baselineDirStat = fs.statSync(chatsDir);
          await (
            await cache.lookup(SCOPE, loader, {
              watchDir: chatsDir,
              trustHealthyWatcher: true,
              refreshFiles,
            })
          ).promise;
          // Let coarse FS clock window settle so withinCoarseWindow === false.
          await new Promise((r) => setTimeout(r, 80));

          // Create sidNew.jsonl while freezing stat(chatsDir) to the baseline
          // mtimeMs/ctimeMs (simulating a coarse-clock same-tick create where
          // dirClockChanged === false and withinCoarseWindow === false).
          fs.writeFileSync(path.join(chatsDir, `${sidNew}.jsonl`), '{"n":1}\n');
          const origStat = fsPromises.stat.bind(fsPromises);
          statSpy = vi.spyOn(fsPromises, 'stat').mockImplementation(((
            p: Parameters<typeof fsPromises.stat>[0],
            ...rest: unknown[]
          ) => {
            if (String(p) === chatsDir) {
              return Promise.resolve(baselineDirStat);
            }
            return (origStat as (...args: unknown[]) => Promise<unknown>)(
              p,
              ...rest,
            );
          }) as typeof fsPromises.stat);

          cache.reconcile(SCOPE);
          expect(cache.getCurrentVersions(SCOPE)).toBeUndefined();
          const next = await (
            await cache.lookup(SCOPE, loader, {
              watchDir: chatsDir,
              trustHealthyWatcher: true,
              refreshFiles,
            })
          ).promise;
          expect(loader).toHaveBeenCalledTimes(1);
          expect(refreshFiles).toHaveBeenCalledTimes(1);
          expect(next.summaryById?.has(sidNew)).toBe(true);
          expect(cache.getCurrentVersions(SCOPE)?.hasHealthyWatcher).toBe(true);
        } finally {
          statSpy?.mockRestore();
          cache.clear();
          fs.rmSync(tempRoot, { recursive: true, force: true });
        }
      },
    );

    it('reconcile resolves mixed-case sessionIds against storageMetaById fileName', async () => {
      const tempRoot = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-reconcile-case-'),
      );
      const chatsDir = path.join(tempRoot, 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      const fileLower = '550e8400-e29b-41d4-a716-446655440099.jsonl';
      const headerMixed = '550E8400-e29b-41d4-a716-446655440099';
      fs.writeFileSync(path.join(chatsDir, fileLower), '{"v":1}\n');

      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        shouldInvalidateFilename: isSessionCatalogRelevantFilename,
        watchDirectory: () => ({ close: vi.fn() }),
      });
      const summaryInitial = {
        sessionId: headerMixed,
        workspaceCwd: '/w',
        createdAt: '2026-08-10T00:00:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
      } as BridgeSessionSummary;
      const initialSnap: PersistedSessionListSnapshot = {
        sessions: [summaryInitial],
        summaryById: new Map([[headerMixed, summaryInitial]]),
        storageMetaById: new Map([
          [headerMixed, { fileName: fileLower, mtimeMs: 1_000 }],
        ]),
        scanPages: 1,
        truncated: false,
        scanDurationMs: 1,
      };
      const loader = vi.fn(async () => initialSnap);
      const refreshFiles = vi.fn(
        async (
          _files: ReadonlySet<string>,
          current: PersistedSessionListSnapshot,
        ) => current,
      );

      try {
        await (
          await cache.lookup(SCOPE, loader, {
            watchDir: chatsDir,
            trustHealthyWatcher: true,
            refreshFiles,
          })
        ).promise;

        // Reconcile using an all-uppercase id that differs from BOTH the
        // storageMetaById key casing and the lowercase on-disk filename.
        cache.reconcile(SCOPE, {
          sessionIds: ['550E8400-E29B-41D4-A716-446655440099'],
        });
        await (
          await cache.lookup(SCOPE, loader, {
            watchDir: chatsDir,
            trustHealthyWatcher: true,
            refreshFiles,
          })
        ).promise;
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).toHaveBeenCalledTimes(1);
        expect([...(refreshFiles.mock.calls[0]?.[0] ?? [])]).toEqual([
          fileLower,
        ]);
      } finally {
        cache.clear();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('reconcile rejects empty, path-separator, traversal, and NUL sessionIds (R1-8)', async () => {
      const tempRoot = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-reconcile-filter-'),
      );
      const chatsDir = path.join(tempRoot, 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      const sidA = '550e8400-e29b-41d4-a716-446655440401';
      fs.writeFileSync(path.join(chatsDir, `${sidA}.jsonl`), '{"a":1}\n');
      const onSidecarDirty = vi.fn();
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        shouldInvalidateFilename: isSessionCatalogRelevantFilename,
        watchDirectory: () => ({ close: vi.fn() }),
        onSidecarDirty,
      });
      const initialSnap = snapshot(1);
      const loader = vi.fn(async () => initialSnap);
      const refreshFiles = vi.fn(
        async (
          _files: ReadonlySet<string>,
          current: PersistedSessionListSnapshot,
        ) => current,
      );
      try {
        await (
          await cache.lookup(SCOPE, loader, {
            watchDir: chatsDir,
            trustHealthyWatcher: true,
            refreshFiles,
          })
        ).promise;

        cache.reconcile(SCOPE, {
          sessionIds: ['', 'a/b', 'a\\b', '..escape', 'x\0y'],
        });
        expect(onSidecarDirty).not.toHaveBeenCalled();

        const res = await cache.lookup(SCOPE, loader, {
          watchDir: chatsDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await res.promise;
        expect(res.status).toBe('cache_hit');
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).not.toHaveBeenCalled();
      } finally {
        cache.clear();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('reconcile bumping reconcileEpoch across both readdir attempts falls back to a fresh scan (R1-9)', async () => {
      const tempRoot = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-reconcile-double-epoch-'),
      );
      const chatsDir = path.join(tempRoot, 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      const sidA = '550e8400-e29b-41d4-a716-446655440402';
      fs.writeFileSync(path.join(chatsDir, `${sidA}.jsonl`), '{"a":1}\n');
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        shouldInvalidateFilename: isSessionCatalogRelevantFilename,
        watchDirectory: () => ({ close: vi.fn() }),
      });
      const loader = vi.fn(async () => snapshot(1));
      const refreshFiles = vi.fn(
        async (
          _files: ReadonlySet<string>,
          current: PersistedSessionListSnapshot,
        ) => current,
      );
      let readdirSpy: { mockRestore(): void } | undefined;
      try {
        await (
          await cache.lookup(SCOPE, loader, {
            watchDir: chatsDir,
            trustHealthyWatcher: true,
            refreshFiles,
          })
        ).promise;
        cache.reconcile(SCOPE);

        const origReaddir = fsPromises.readdir;
        let interceptions = 0;
        readdirSpy = vi.spyOn(fsPromises, 'readdir').mockImplementation(((
          target: fs.PathLike,
          ...rest: unknown[]
        ) => {
          const result = origReaddir(
            target,
            ...(rest as [Parameters<typeof fsPromises.readdir>[1]]),
          );
          if (String(target) === chatsDir && interceptions < 2) {
            interceptions += 1;
            return Promise.resolve(result).then((entries) => {
              cache.reconcile(SCOPE);
              return entries;
            });
          }
          return result;
        }) as typeof fsPromises.readdir);

        const res = await cache.lookup(SCOPE, loader, {
          watchDir: chatsDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        await res.promise;
        expect(interceptions).toBe(2);
        expect(res.status).toBe('scan');
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        readdirSpy?.mockRestore();
        cache.clear();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('idle reconcile strictly increments sidecarVersion while leaving contentVersion unchanged (R1-11)', async () => {
      const tempRoot = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-cache-reconcile-version-'),
      );
      const chatsDir = path.join(tempRoot, 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      const sidA = '550e8400-e29b-41d4-a716-446655440403';
      fs.writeFileSync(path.join(chatsDir, `${sidA}.jsonl`), '{"a":1}\n');
      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        shouldInvalidateFilename: isSessionCatalogRelevantFilename,
        watchDirectory: () => ({ close: vi.fn() }),
      });
      const initialSnap = snapshot(1);
      const loader = vi.fn(async () => initialSnap);
      const refreshFiles = vi.fn(
        async (
          _files: ReadonlySet<string>,
          current: PersistedSessionListSnapshot,
        ) => current,
      );
      try {
        await (
          await cache.lookup(SCOPE, loader, {
            watchDir: chatsDir,
            trustHealthyWatcher: true,
            refreshFiles,
          })
        ).promise;
        const beforeVer = cache.getCurrentVersions(SCOPE);
        const beforeSnapContentVer =
          cache.getSnapshotContentVersion(initialSnap);
        expect(beforeVer).toBeDefined();
        expect(beforeSnapContentVer).toBe(beforeVer!.contentVersion);

        // Idle reconcile (no on-disk changes; refreshFiles returns same current).
        cache.reconcile(SCOPE);
        const res = await cache.lookup(SCOPE, loader, {
          watchDir: chatsDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        expect(await res.promise).toBe(initialSnap);
        const afterVer = cache.getCurrentVersions(SCOPE);
        expect(afterVer).toBeDefined();
        expect(afterVer!.sidecarVersion).toBeGreaterThan(
          beforeVer!.sidecarVersion,
        );
        expect(afterVer!.contentVersion).toBe(beforeVer!.contentVersion);
        expect(cache.getSnapshotContentVersion(initialSnap)).toBe(
          beforeSnapContentVer,
        );
      } finally {
        cache.clear();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });
  });
});
