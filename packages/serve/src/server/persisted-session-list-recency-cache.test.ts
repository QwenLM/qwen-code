/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeSessionSummary } from '../acp-session-bridge.js';
import {
  PersistedSessionListCache,
  type PersistedSessionListRefreshFiles,
  type PersistedSessionListScope,
  type PersistedSessionListSnapshot,
} from './persisted-session-list-cache.js';

const SCOPE: PersistedSessionListScope = {
  runtimeBaseDir: '/rt',
  workspaceCwd: '/repo',
  archiveState: 'active',
};
const rows = [
  { sessionId: 's-0', updatedAt: '2026-06-01T02:00:00.000Z' },
  { sessionId: 's-1', updatedAt: '2026-06-01T02:01:00.000Z' },
] as BridgeSessionSummary[];

function initialSnapshot(): PersistedSessionListSnapshot {
  return {
    sessions: rows,
    truncated: false,
    scanPages: 1,
    scanDurationMs: 0,
    summaryById: new Map(rows.map((row) => [row.sessionId, row])),
    storageMetaById: new Map(),
    promptTimesBySessionId: new Map(),
    recencyBySessionId: new Map([
      ['s-0', { value: '2026-06-01T00:00:00.000Z', persisted: true }],
      ['s-1', { value: '2026-06-01T00:01:00.000Z', persisted: true }],
    ]),
  };
}

describe('persisted session recency cache invalidation', () => {
  const tempDirs: string[] = [];
  const caches: PersistedSessionListCache[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const cache of caches.splice(0)) cache.clear();
    for (const dir of tempDirs.splice(0))
      fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(initial: PersistedSessionListSnapshot) {
    let onEvent: (filename: string | null) => void = () => {};
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      enableDirectoryFingerprint: true,
      watchDirectory: (_dir, emit) => {
        onEvent = emit;
        return { close: vi.fn() };
      },
    });
    caches.push(cache);
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-recency-cache-'),
    );
    tempDirs.push(tempDir);
    const loader = vi.fn(async () => initial);
    const refreshFiles = vi.fn<PersistedSessionListRefreshFiles>(
      async (_files, current) => current,
    );
    let initialLoad = true;
    return {
      cache,
      initial,
      tempDir,
      loader,
      refreshFiles,
      emit: (filename: string) => onEvent(filename),
      async lookup() {
        const result = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          trustHealthyWatcher: true,
          refreshFiles,
        });
        if (!initialLoad && result.status !== 'cache_hit') {
          throw new Error(`expected cache_hit, got ${result.status}`);
        }
        initialLoad = false;
        await result.promise;
      },
    };
  }

  it('evicts only the named recency entry and incrementally refreshes its transcript', async () => {
    const h = setup(initialSnapshot());
    const lstat = vi.spyOn(fsPromises, 'lstat');
    await h.lookup();

    h.emit('s-0.recency.json');
    expect(h.initial.recencyBySessionId?.has('s-0')).toBe(false);
    expect(h.initial.recencyBySessionId?.has('s-1')).toBe(true);
    await h.lookup();
    expect(h.loader).toHaveBeenCalledOnce();
    expect(h.refreshFiles).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();

    h.emit('s-1.jsonl');
    expect(h.initial.recencyBySessionId?.has('s-1')).toBe(false);
    await h.lookup();
    expect(h.refreshFiles).toHaveBeenCalledOnce();
    expect([...h.refreshFiles.mock.calls[0]![0]]).toEqual(['s-1.jsonl']);
    expect(h.loader).toHaveBeenCalledOnce();
    expect(lstat.mock.calls.every(([file]) => file !== h.tempDir)).toBe(true);
  });

  it('evicts on a transcript event even inside an armed echo window', async () => {
    const initial = initialSnapshot();
    initial.recencyBySessionId = new Map([
      [
        's-1',
        {
          value: '2026-06-01T00:01:00.000Z',
          persisted: true,
          ignoreSidecarEchoUntil: Date.now() + 5_000,
        },
      ],
    ]);
    const h = setup(initial);
    await h.lookup();
    await new Promise((resolve) => setTimeout(resolve, 70));
    const version = (await h.cache.peekFreshVersion(SCOPE, h.tempDir))
      ?.sidecarVersion;
    expect(version).toBeDefined();
    h.emit('s-1.jsonl');
    expect(initial.recencyBySessionId?.has('s-1')).toBe(false);
    expect(
      (await h.cache.peekFreshVersion(SCOPE, h.tempDir))?.sidecarVersion,
    ).not.toBe(version);
  });

  it('suppresses only an active recency self-write echo', async () => {
    const now = Date.now();
    const initial = initialSnapshot();
    initial.recencyBySessionId = new Map([
      [
        's-0',
        {
          value: '2026-06-01T00:00:00.000Z',
          persisted: true,
          ignoreSidecarEchoUntil: now + 5_000,
        },
      ],
      [
        's-1',
        {
          value: '2026-06-01T00:01:00.000Z',
          persisted: true,
          ignoreSidecarEchoUntil: now - 10,
        },
      ],
    ]);
    const h = setup(initial);
    await h.lookup();
    await new Promise((resolve) => setTimeout(resolve, 70));
    const version = (await h.cache.peekFreshVersion(SCOPE, h.tempDir))
      ?.sidecarVersion;
    expect(version).toBeDefined();
    h.emit('s-0.recency.json');
    expect(initial.recencyBySessionId?.has('s-0')).toBe(true);
    expect(
      (await h.cache.peekFreshVersion(SCOPE, h.tempDir))?.sidecarVersion,
    ).toBe(version);
    h.emit('s-1.recency.json');
    expect(initial.recencyBySessionId?.has('s-1')).toBe(false);
    expect(
      (await h.cache.peekFreshVersion(SCOPE, h.tempDir))?.sidecarVersion,
    ).not.toBe(version);
  });

  it('evicts all case-twin recency entries on non-exact casing and bumps in-flight epoch', async () => {
    const initial = initialSnapshot();
    initial.recencyBySessionId = new Map([
      ['aa-1', { value: '2026-06-01T00:00:00.000Z', persisted: true }],
      ['AA-1', { value: '2026-06-01T00:01:00.000Z', persisted: true }],
      ['s-1', { value: '2026-06-01T00:02:00.000Z', persisted: true }],
    ]);
    const inFlight = { count: 1, epoch: 0 };
    initial.recencyInFlight = new Map([['aa-1', inFlight]]);
    const h = setup(initial);
    await h.lookup();

    h.emit('Aa-1.recency.json');
    expect(initial.recencyBySessionId.has('aa-1')).toBe(false);
    expect(initial.recencyBySessionId.has('AA-1')).toBe(false);
    expect(initial.recencyBySessionId.has('s-1')).toBe(true);
    expect(inFlight.epoch).toBe(1);
  });

  it('evicts case twins even when the exact-cased key is present', async () => {
    const initial = initialSnapshot();
    initial.recencyBySessionId = new Map([
      ['Aa-1', { value: '2026-06-01T00:00:00.000Z', persisted: true }],
      ['aA-1', { value: '2026-06-01T00:01:00.000Z', persisted: true }],
      ['aa-1', { value: '2026-06-01T00:02:00.000Z', persisted: true }],
      ['other', { value: '2026-06-01T00:03:00.000Z', persisted: true }],
    ]);
    const inFlight = { count: 1, epoch: 0 };
    initial.recencyInFlight = new Map([['aa-1', inFlight]]);
    const h = setup(initial);
    await h.lookup();

    h.emit('Aa-1.recency.json');
    expect(initial.recencyBySessionId.has('Aa-1')).toBe(false);
    expect(initial.recencyBySessionId.has('aA-1')).toBe(false);
    expect(initial.recencyBySessionId.has('aa-1')).toBe(false);
    expect(initial.recencyBySessionId.has('other')).toBe(true);
    expect(inFlight.epoch).toBe(1);
  });

  it('reconcile evicts the named recency entry and bumps its in-flight epoch', async () => {
    const initial = initialSnapshot();
    const inFlight = { count: 1, epoch: 0 };
    initial.recencyInFlight = new Map([['s-0', inFlight]]);
    const h = setup(initial);
    await h.lookup();

    h.cache.reconcile(SCOPE, { sessionIds: ['s-0'] });
    expect(initial.recencyBySessionId?.has('s-0')).toBe(false);
    expect(initial.recencyBySessionId?.has('s-1')).toBe(true);
    expect(inFlight.epoch).toBe(1);
  });
});
