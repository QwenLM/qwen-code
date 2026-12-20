/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeSessionSummary } from '../acp-session-bridge.js';
import {
  PersistedSessionListCache,
  type PersistedSessionListScope,
  type PersistedSessionListSnapshot,
  type WatchSessionListDirectory,
} from './persisted-session-list-cache.js';

function makeSummary(id: string, mtimeMs: number): BridgeSessionSummary {
  const iso = new Date(mtimeMs).toISOString();
  return {
    sessionId: id,
    workspaceCwd: '/workspace',
    createdAt: iso,
    updatedAt: iso,
    clientCount: 0,
    hasActivePrompt: false,
  };
}

function makeFakeWatcher() {
  let closed = false;
  let onErrorCb: ((err: Error) => void) | undefined;
  let onEventCb: ((filename: string | null) => void) | undefined;
  const watchDirectory: WatchSessionListDirectory = (
    _dir,
    onEvent,
    onError,
  ) => {
    closed = false;
    onEventCb = onEvent;
    onErrorCb = onError;
    return {
      close: () => {
        closed = true;
      },
    };
  };
  return {
    watchDirectory,
    isClosed: () => closed,
    emit: (filename: string | null) => onEventCb?.(filename),
    emitError: (err: Error) => onErrorCb?.(err),
  };
}

const SCOPE: PersistedSessionListScope = {
  runtimeBaseDir: '/runtime',
  workspaceCwd: '/workspace',
  archiveState: 'active',
};

describe('PersistedSessionListCache healthy-watcher soft revalidation and idle eviction', () => {
  let dir: string;
  let now: number;
  let clockSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-soft-refresh-'));
    now = 1_700_000_000_000;
    clockSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(async () => {
    clockSpy.mockRestore();
    vi.useRealTimers();
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function writeTranscriptFile(
    id: string,
    mtimeMs: number,
    payload = 'hello\n',
  ): Promise<void> {
    const filePath = path.join(dir, `${id}.jsonl`);
    await fs.writeFile(filePath, payload);
    const sec = mtimeMs / 1000;
    await fs.utimes(filePath, sec, sec);
  }

  function buildSnapshot(
    ids: Array<{ id: string; mtimeMs: number }>,
  ): PersistedSessionListSnapshot {
    const sessions = ids.map(({ id, mtimeMs }) => makeSummary(id, mtimeMs));
    return {
      sessions,
      truncated: false,
      scanPages: 1,
      scanDurationMs: 1,
      storageMetaById: new Map(
        ids.map(({ id, mtimeMs }) => [
          id,
          { fileName: `${id}.jsonl`, mtimeMs },
        ]),
      ),
      promptTimesBySessionId: new Map(
        ids.map(({ id, mtimeMs }) => [
          id,
          { value: new Date(mtimeMs).toISOString(), persisted: true },
        ]),
      ),
      recencyBySessionId: new Map(
        ids.map(({ id, mtimeMs }) => [
          id,
          { value: new Date(mtimeMs).toISOString(), persisted: true },
        ]),
      ),
    };
  }

  it('preserves snapshot identity, prompt/recency maps, WeakMap sidecars, and peekFreshVersion past 30s without cold rescans', async () => {
    const idA = '550e8400-e29b-41d4-a716-446655440101';
    const fileMtime = now - 60_000;
    await writeTranscriptFile(idA, fileMtime);

    const watcher = makeFakeWatcher();
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      watchedIdleEvictMs: 300_000,
      watchDirectory: watcher.watchDirectory,
    });

    const rowSidecars = new WeakMap<BridgeSessionSummary, string>();
    const loader = vi.fn(async () => {
      const snap = buildSnapshot([{ id: idA, mtimeMs: fileMtime }]);
      rowSidecars.set(snap.sessions[0]!, 'cached-sidecar');
      return snap;
    });
    const refreshFiles = vi.fn(
      async (
        _dirty: ReadonlySet<string>,
        prev: PersistedSessionListSnapshot,
      ) => ({
        snapshot: prev,
      }),
    );

    const first = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    expect(first.status).toBe('scan');
    const snap1 = await first.promise;
    expect(loader).toHaveBeenCalledTimes(1);

    // Jump past watchedTtlMs (30s) repeatedly while staying below idle eviction (300s).
    for (const stepMs of [31_000, 62_000, 95_000]) {
      now += stepMs;
      // Past watchedTtlMs the servable snapshot stays available during the
      // background soft revalidation instead of dropping to undefined.
      expect(await cache.peekFreshVersion(SCOPE, dir)).toBeDefined();

      const hit = await cache.lookup(SCOPE, loader, {
        watchDir: dir,
        trustHealthyWatcher: true,
        refreshFiles,
      });
      expect(hit.status).toBe('cache_hit');
      const snapAfter = await hit.promise;
      expect(snapAfter).toBe(snap1);
      expect(snapAfter.promptTimesBySessionId?.get(idA)?.value).toBe(
        new Date(fileMtime).toISOString(),
      );
      expect(snapAfter.recencyBySessionId?.get(idA)?.value).toBe(
        new Date(fileMtime).toISOString(),
      );
      expect(rowSidecars.get(snapAfter.sessions[0]!)).toBe('cached-sidecar');
      expect(await cache.peekFreshVersion(SCOPE, dir)).toBeDefined();
    }

    expect(loader).toHaveBeenCalledTimes(1);
    expect(refreshFiles).not.toHaveBeenCalled();
    expect(watcher.isClosed()).toBe(false);
    cache.clear();
  });

  it('detects silently missed creates and in-place writes at the 30s soft checkpoint via incremental refresh only', async () => {
    const idA = '550e8400-e29b-41d4-a716-446655440201';
    const idB = '550e8400-e29b-41d4-a716-446655440202';
    const baseMtime = now - 60_000;
    await writeTranscriptFile(idA, baseMtime);

    const watcher = makeFakeWatcher();
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      watchedIdleEvictMs: 300_000,
      watchDirectory: watcher.watchDirectory,
    });

    const rowSidecars = new WeakMap<BridgeSessionSummary, string>();
    const loader = vi.fn(async () => {
      const snap = buildSnapshot([{ id: idA, mtimeMs: baseMtime }]);
      rowSidecars.set(snap.sessions[0]!, 'preserved-A');
      return snap;
    });
    const refreshFiles = vi.fn(
      async (
        dirtyFilenames: ReadonlySet<string>,
        prev: PersistedSessionListSnapshot,
      ) => {
        const nextSessions = [...prev.sessions];
        const nextMeta = new Map(prev.storageMetaById);
        for (const name of dirtyFilenames) {
          if (name === `${idB}.jsonl`) {
            nextSessions.push(makeSummary(idB, now));
            nextMeta.set(idB, { fileName: name, mtimeMs: now });
          }
        }
        return {
          snapshot: {
            ...prev,
            sessions: nextSessions,
            storageMetaById: nextMeta,
          },
        };
      },
    );

    const first = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    const snap1 = await first.promise;

    // Silently create idB.jsonl without emitting any watcher event.
    now += 31_000;
    await writeTranscriptFile(idB, now);

    // Fire two concurrent lookups at the 30s boundary: soft revalidation +
    // incremental refresh must single-flight and preserve idA's object & sidecar.
    const [r1, r2] = await Promise.all([
      cache.lookup(SCOPE, loader, {
        watchDir: dir,
        trustHealthyWatcher: true,
        refreshFiles,
      }),
      cache.lookup(SCOPE, loader, {
        watchDir: dir,
        trustHealthyWatcher: true,
        refreshFiles,
      }),
    ]);
    expect(r1.status).toBe('cache_hit');
    expect(r2.status).toBe('cache_hit');
    const updated = await r1.promise;
    expect(updated.sessions.map((s) => s.sessionId)).toEqual([idA, idB]);
    expect(updated.sessions[0]).toBe(snap1.sessions[0]);
    expect(rowSidecars.get(updated.sessions[0]!)).toBe('preserved-A');
    expect(loader).toHaveBeenCalledTimes(1);
    expect(refreshFiles).toHaveBeenCalledTimes(1);
    expect([...refreshFiles.mock.calls[0]![0]]).toEqual([`${idB}.jsonl`]);
    cache.clear();
  });

  it('keeps the servable version during a background soft revalidation and applies drift afterward', async () => {
    const idA = '550e8400-e29b-41d4-a716-446655440251';
    const baseMtime = now - 60_000;
    const nextMtime = baseMtime + 20_000;
    await writeTranscriptFile(idA, baseMtime);

    const watcher = makeFakeWatcher();
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      watchedIdleEvictMs: 300_000,
      watchDirectory: watcher.watchDirectory,
    });
    const loader = vi.fn(async () =>
      buildSnapshot([{ id: idA, mtimeMs: baseMtime }]),
    );
    const refreshFiles = vi.fn(
      async (
        dirtyFilenames: ReadonlySet<string>,
        prev: PersistedSessionListSnapshot,
      ) => {
        const nextSessions = prev.sessions.map((session) =>
          dirtyFilenames.has(`${session.sessionId}.jsonl`)
            ? makeSummary(idA, nextMtime)
            : session,
        );
        const nextMeta = new Map(prev.storageMetaById);
        nextMeta.set(idA, { fileName: `${idA}.jsonl`, mtimeMs: nextMtime });
        return {
          snapshot: {
            ...prev,
            sessions: nextSessions,
            storageMetaById: nextMeta,
          },
        };
      },
    );
    const first = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    await first.promise;

    // Silently overwrite the existing transcript in place (directory mtime
    // stays unchanged), then cross the soft TTL.
    now += 31_000;
    await writeTranscriptFile(idA, nextMtime, 'changed\n');

    // The first conditional request past the TTL still sees a servable version
    // and only kicks off the dir probe in the background.
    expect(await cache.peekFreshVersion(SCOPE, dir)).toBeDefined();
    expect(loader).toHaveBeenCalledTimes(1);

    await vi.waitFor(async () => {
      expect(await cache.peekFreshVersion(SCOPE, dir)).toBeUndefined();
    });

    const hit = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    expect(hit.status).toBe('cache_hit');
    const updated = await hit.promise;
    expect(updated.sessions[0]!.updatedAt).toBe(
      new Date(nextMtime).toISOString(),
    );
    expect(loader).toHaveBeenCalledTimes(1);
    expect(refreshFiles).toHaveBeenCalledTimes(1);
    expect([...refreshFiles.mock.calls[0]![0]]).toEqual([`${idA}.jsonl`]);
    cache.clear();
  });

  it('fails closed on watcher error and evicts + closes watcher after watchedIdleEvictMs of inactivity', async () => {
    clockSpy.mockRestore();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const idA = '550e8400-e29b-41d4-a716-446655440301';
    const fileMtime = now - 60_000;
    await writeTranscriptFile(idA, fileMtime);

    const watcher = makeFakeWatcher();
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      watchedIdleEvictMs: 300_000,
      watchDirectory: watcher.watchDirectory,
    });
    const loader = vi.fn(async () =>
      buildSnapshot([{ id: idA, mtimeMs: fileMtime }]),
    );
    const refreshFiles = vi.fn(
      async (
        _dirty: ReadonlySet<string>,
        prev: PersistedSessionListSnapshot,
      ) => ({
        snapshot: prev,
      }),
    );

    const first = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    await first.promise;

    // Watcher error after 5s must immediately disable softWatchedMode and expire
    // at short ttlMs (2s).
    await vi.advanceTimersByTimeAsync(5_000);
    watcher.emitError(new Error('ENOSPC'));
    const afterErr = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    expect(afterErr.status).toBe('scan');
    await afterErr.promise;
    expect(loader).toHaveBeenCalledTimes(2);

    // Idle eviction timer fires after 300s of inactivity and closes the watcher.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(watcher.isClosed()).toBe(true);

    const afterIdle = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    expect(afterIdle.status).toBe('scan');
    await afterIdle.promise;
    expect(loader).toHaveBeenCalledTimes(3);
    cache.clear();
  });

  it('evicts on the read path when the idle ceiling is crossed without the expiry timer firing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const idA = '550e8400-e29b-41d4-a716-446655440401';
    const fileMtime = now - 60_000;
    await writeTranscriptFile(idA, fileMtime);

    const watcher = makeFakeWatcher();
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      watchedIdleEvictMs: 300_000,
      watchDirectory: watcher.watchDirectory,
    });
    const loader = vi.fn(async () =>
      buildSnapshot([{ id: idA, mtimeMs: fileMtime }]),
    );
    const refreshFiles = vi.fn(
      async (
        _dirty: ReadonlySet<string>,
        prev: PersistedSessionListSnapshot,
      ) => ({
        snapshot: prev,
      }),
    );

    const first = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    expect(first.status).toBe('scan');
    await first.promise;
    expect(loader).toHaveBeenCalledTimes(1);

    // Advance the wall clock past watchedIdleEvictMs without running the
    // expiry timer, so only the lookup-path hard-expiry guard can evict.
    vi.setSystemTime(now + 300_001);
    const afterIdle = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    expect(afterIdle.status).toBe('scan');
    await afterIdle.promise;
    expect(loader).toHaveBeenCalledTimes(2);
    cache.clear();
  });

  it('reschedules the idle eviction timer while reads keep the snapshot active', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const idA = '550e8400-e29b-41d4-a716-446655440402';
    const fileMtime = now - 60_000;
    await writeTranscriptFile(idA, fileMtime);

    const watcher = makeFakeWatcher();
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      watchedIdleEvictMs: 300_000,
      watchDirectory: watcher.watchDirectory,
    });
    const loader = vi.fn(async () =>
      buildSnapshot([{ id: idA, mtimeMs: fileMtime }]),
    );
    const refreshFiles = vi.fn(
      async (
        _dirty: ReadonlySet<string>,
        prev: PersistedSessionListSnapshot,
      ) => ({
        snapshot: prev,
      }),
    );

    const first = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    await first.promise;
    expect(loader).toHaveBeenCalledTimes(1);

    // Read before the 5-minute idle ceiling so the timer re-arms from this access.
    await vi.advanceTimersByTimeAsync(200_000);
    const mid = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    expect(mid.status).toBe('cache_hit');
    await mid.promise;

    // 400 s after creation but only 200 s after last access: still alive.
    await vi.advanceTimersByTimeAsync(200_000);
    expect(watcher.isClosed()).toBe(false);
    expect(loader).toHaveBeenCalledTimes(1);

    // Past the re-armed 300 s idle window the timer evicts and closes the watcher.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(watcher.isClosed()).toBe(true);
    cache.clear();
  });

  it('keeps the cache slot healthy when a foreground caller aborts while background soft revalidation is in flight', async () => {
    const idA = '550e8400-e29b-41d4-a716-446655440399';
    const fileMtime = now - 60_000;
    await writeTranscriptFile(idA, fileMtime);

    const watcher = makeFakeWatcher();
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      watchedIdleEvictMs: 300_000,
      watchDirectory: watcher.watchDirectory,
    });
    const loader = vi.fn(async () =>
      buildSnapshot([{ id: idA, mtimeMs: fileMtime }]),
    );
    const refreshFiles = vi.fn(
      async (
        _dirty: ReadonlySet<string>,
        prev: PersistedSessionListSnapshot,
      ) => ({
        snapshot: prev,
      }),
    );

    const first = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    await first.promise;

    // Cross watchedTtlMs while holding the background dir-probe open so the
    // foreground caller genuinely joins the in-flight probe and then aborts.
    let releaseReaddir!: () => void;
    const readdirGate = new Promise<void>((resolve) => {
      releaseReaddir = resolve;
    });
    const origReaddir = fs.readdir.bind(fs);
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation((async (
      ...args: Parameters<typeof fs.readdir>
    ) => {
      await readdirGate;
      return origReaddir(...args);
    }) as typeof fs.readdir);

    now += 31_000;
    expect(await cache.peekFreshVersion(SCOPE, dir)).toBeDefined();

    // A foreground lookup that joins the in-flight soft revalidation and aborts
    // must not cancel the background probe or evict the cached slot.
    const ac = new AbortController();
    const fgPromise = cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
      signal: ac.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    ac.abort();
    await expect(fgPromise).rejects.toThrow();

    releaseReaddir();
    readdirSpy.mockRestore();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const after = await cache.lookup(SCOPE, loader, {
      watchDir: dir,
      trustHealthyWatcher: true,
      refreshFiles,
    });
    expect(after.status).toBe('cache_hit');
    await after.promise;
    expect(loader).toHaveBeenCalledTimes(1);
    cache.clear();
  });
});
