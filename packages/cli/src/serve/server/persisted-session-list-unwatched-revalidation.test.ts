/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { createServeApp } from '../server.js';
import {
  PersistedSessionListCache,
  isSessionCatalogRelevantFilename,
  type PersistedSessionListScope,
  type PersistedSessionListSnapshot,
} from './persisted-session-list-cache.js';
import type { CatalogDirFingerprint } from './persisted-session-list-cache-fs.js';
import {
  UNWATCHED_HOT_TIER_MAX_FILES,
  UNWATCHED_PINNED_HOT_MAX_FILES,
  captureUnwatchedPageSidecars,
  createUnwatchedFingerprintState,
  recordPinnedHotFile,
  selectHotTierFiles,
  verifyUnwatchedPageSidecars,
} from './persisted-session-list-unwatched-revalidation.js';
import { clearPersistedSessionListCacheForTest } from './session-list.js';
import { clearSessionListEtagCache } from './session-list-etag.js';

const SCOPE: PersistedSessionListScope = {
  runtimeBaseDir: '/runtime/unwatched',
  workspaceCwd: '/workspace/unwatched',
  archiveState: 'active',
};

function makeSummary(
  sessionId: string,
  displayName?: string,
): BridgeSessionSummary {
  return {
    sessionId,
    workspaceCwd: SCOPE.workspaceCwd,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    ...(displayName !== undefined ? { displayName } : {}),
  };
}

function makeSnapshotFromDir(dir: string): PersistedSessionListSnapshot {
  const names = fs
    .readdirSync(dir)
    .filter(
      (name) => name.endsWith('.jsonl') && !name.endsWith('.ledger.jsonl'),
    )
    .sort();
  const sessions: BridgeSessionSummary[] = [];
  const summaryById = new Map<string, BridgeSessionSummary>();
  const storageMetaById = new Map<
    string,
    { mtimeMs: number; fileName: string }
  >();
  for (const name of names) {
    const id = name.slice(0, -'.jsonl'.length);
    const st = fs.statSync(path.join(dir, name));
    const content = fs.readFileSync(path.join(dir, name), 'utf8').trim();
    const titlePath = path.join(dir, `${id}.title.json`);
    const title = fs.existsSync(titlePath)
      ? (
          JSON.parse(fs.readFileSync(titlePath, 'utf8')) as {
            displayName?: string;
          }
        ).displayName
      : content;
    const summary = makeSummary(id, title);
    sessions.push(summary);
    summaryById.set(id, summary);
    storageMetaById.set(id, { mtimeMs: st.mtimeMs, fileName: name });
  }
  return {
    sessions,
    summaryById,
    storageMetaById,
    promptTimesBySessionId: new Map(),
    recencyBySessionId: new Map(),
    truncated: false,
    scanPages: 1,
    scanDurationMs: 5,
  };
}

function makeIncrementalRefresher(dir: string) {
  return vi.fn(
    async (
      filenames: ReadonlySet<string>,
      current: PersistedSessionListSnapshot,
    ): Promise<PersistedSessionListSnapshot> => {
      const nextSummaryById = new Map(current.summaryById);
      const nextStorageMetaById = new Map(current.storageMetaById);
      for (const name of filenames) {
        const id = name.endsWith('.title.json')
          ? name.slice(0, -'.title.json'.length)
          : name.endsWith('.jsonl')
            ? name.slice(0, -'.jsonl'.length)
            : name;
        const jsonlPath = path.join(dir, `${id}.jsonl`);
        if (!fs.existsSync(jsonlPath)) {
          nextSummaryById.delete(id);
          nextStorageMetaById.delete(id);
          continue;
        }
        const st = fs.statSync(jsonlPath);
        const content = fs.readFileSync(jsonlPath, 'utf8').trim();
        const titlePath = path.join(dir, `${id}.title.json`);
        const title = fs.existsSync(titlePath)
          ? (
              JSON.parse(fs.readFileSync(titlePath, 'utf8')) as {
                displayName?: string;
              }
            ).displayName
          : content;
        nextSummaryById.set(id, makeSummary(id, title));
        nextStorageMetaById.set(id, {
          mtimeMs: st.mtimeMs,
          fileName: `${id}.jsonl`,
        });
      }
      return {
        ...current,
        sessions: [...nextSummaryById.values()],
        summaryById: nextSummaryById,
        storageMetaById: nextStorageMetaById,
      };
    },
  );
}

function withDarwinPlatform<T>(fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: 'darwin',
    configurable: true,
  });
  return fn().finally(() => {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  clearPersistedSessionListCacheForTest();
  clearSessionListEtagCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('persisted-session-list-unwatched-revalidation helpers', () => {
  it('selects all files for small dirs and top-K newest + companion titles for large dirs, with LRU cap on pinned hot files', () => {
    const smallFiles = new Map(
      Array.from({ length: 10 }, (_, i) => [
        `s-${i}.jsonl`,
        { ino: i, size: 10, mtimeMs: 1_000 + i, ctimeMs: 1_000 + i },
      ]),
    );
    const smallFp: CatalogDirFingerprint = {
      dirDev: 1,
      dirIno: 2,
      dirMtimeMs: 1_000,
      dirCtimeMs: 1_000,
      clockTickSettled: true,
      relevantFiles: smallFiles,
    };
    expect(selectHotTierFiles(smallFp)).toHaveLength(10);

    const largeFiles = new Map<
      string,
      { ino: number; size: number; mtimeMs: number; ctimeMs: number }
    >();
    for (let i = 0; i < 150; i += 1) {
      largeFiles.set(`s-${i}.jsonl`, {
        ino: i + 1,
        size: 100,
        mtimeMs: 10_000 + i * 10,
        ctimeMs: 10_000 + i * 10,
      });
    }
    // Companion title for newest session s-149 has an old mtime; must still be paired.
    largeFiles.set('s-149.title.json', {
      ino: 999,
      size: 20,
      mtimeMs: 100,
      ctimeMs: 100,
    });
    const largeFp: CatalogDirFingerprint = {
      dirDev: 1,
      dirIno: 2,
      dirMtimeMs: 20_000,
      dirCtimeMs: 20_000,
      clockTickSettled: true,
      relevantFiles: largeFiles,
    };
    const hot = new Set(selectHotTierFiles(largeFp));
    expect(hot.size).toBe(UNWATCHED_HOT_TIER_MAX_FILES + 1);
    expect(hot.has('s-149.jsonl')).toBe(true);
    expect(hot.has('s-149.title.json')).toBe(true);
    expect(hot.has('s-86.jsonl')).toBe(true);
    expect(hot.has('s-0.jsonl')).toBe(false);

    const state = createUnwatchedFingerprintState(largeFp);
    for (let i = 0; i < UNWATCHED_PINNED_HOT_MAX_FILES + 10; i += 1) {
      recordPinnedHotFile(state, `pin-${i}.jsonl`);
    }
    expect(state.pinnedHotFiles.size).toBe(UNWATCHED_PINNED_HOT_MAX_FILES);
    expect(state.pinnedHotFiles.has('pin-0.jsonl')).toBe(false);
    expect(
      state.pinnedHotFiles.has(
        `pin-${UNWATCHED_PINNED_HOT_MAX_FILES + 9}.jsonl`,
      ),
    ).toBe(true);
  });

  it('captures settled existing page sidecars and detects in-place mutations while failing closed on unsettled or unsafe IDs', async () => {
    const tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-unwatched-sc-'));
    try {
      const ledgerPath = path.join(tempDir, 's1.ledger.jsonl');
      const artifactPath = path.join(tempDir, 's1.artifacts.json');
      fs.writeFileSync(ledgerPath, '{"v":1}\n');
      fs.writeFileSync(artifactPath, '{"version":1,"artifactCount":1}');

      // Unsettled (< 50ms old) fails closed to undefined.
      expect(
        await captureUnwatchedPageSidecars(tempDir, 'active', ['s1'], 50),
      ).toBeUndefined();

      // Unsafe sessionId fails closed even after timestamps settle.
      await sleepMs(75);
      expect(
        await captureUnwatchedPageSidecars(
          tempDir,
          'active',
          ['../escape'],
          50,
        ),
      ).toBeUndefined();

      // Settled sidecars capture only existing files (2 of 7).
      const captured = await captureUnwatchedPageSidecars(
        tempDir,
        'active',
        ['s1', 's2'],
        50,
      );
      expect(captured).toBeDefined();
      expect(captured).toHaveLength(2);
      expect(await verifyUnwatchedPageSidecars(captured!)).toBe(true);

      // In-place append without changing directory mtime invalidates immediately.
      const dirBefore = fs.statSync(tempDir);
      const beforeAppendMs = Date.now();
      fs.appendFileSync(ledgerPath, '{"v":2}\n');
      const dirAfter = fs.statSync(tempDir);
      expect(dirAfter.mtimeMs).toBe(dirBefore.mtimeMs);
      expect(await verifyUnwatchedPageSidecars(captured!)).toBe(false);

      // Mid-request TOCTOU guard: even after waiting > 50ms, passing a
      // referenceNowMs captured BEFORE the in-place append must fail closed.
      await sleepMs(75);
      expect(
        await captureUnwatchedPageSidecars(
          tempDir,
          'active',
          ['s1'],
          50,
          undefined,
          beforeAppendMs,
        ),
      ).toBeUndefined();
      // Once referenceNowMs is past the settled write, capture succeeds again.
      expect(
        await captureUnwatchedPageSidecars(
          tempDir,
          'active',
          ['s1'],
          50,
          undefined,
          Date.now(),
        ),
      ).toHaveLength(2);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('PersistedSessionListCache unwatched tiered revalidation & in-place renewal', () => {
  it('uses hot-tier lstat (not full-dir lstat) past 2s, renews in place past 30s without cold scan, and evicts after idle ceiling', async () => {
    await withDarwinPlatform(async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-unwatched-large-'),
      );
      const writeNow = Date.now();
      for (let i = 0; i < 140; i += 1) {
        const filePath = path.join(
          tempDir,
          `s-${String(i).padStart(3, '0')}.jsonl`,
        );
        fs.writeFileSync(filePath, `v1-${i}\n`);
        // Spread mtimes in the past; newest is s-139.
        const ts = new Date(writeNow - (200 - i) * 1_000);
        fs.utimesSync(filePath, ts, ts);
      }
      // Advance simulated wall clock past kernel ctime + 50ms coarse FS tick.
      const baseEpoch = Date.now() + 1_000;
      let fakeNow = baseEpoch;
      vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchedIdleEvictMs: 120_000,
        shouldInvalidateFilename: isSessionCatalogRelevantFilename,
      });
      const loader = vi.fn(async () => makeSnapshotFromDir(tempDir));
      const refreshFiles = makeIncrementalRefresher(tempDir);

      try {
        // Cold scan installs unwatched renewable snapshot.
        const cold = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        expect(cold.status).toBe('scan');
        const coldSnap = await cold.promise;
        coldSnap.promptTimesBySessionId?.set('s-139', {
          value: '2026-06-01T00:00:00.000Z',
          persisted: true,
        });
        expect(loader).toHaveBeenCalledTimes(1);
        expect(cache.getCurrentVersions(SCOPE)?.fingerprintBacked).toBe(true);
        expect(cache.getCurrentVersions(SCOPE)?.hasHealthyWatcher).toBe(false);

        const lstatSpy = vi.spyOn(fsPromises, 'lstat');

        // At 10s (past 2s ttlMs, inside 30s): hot-tier peek verifies <= 64 files
        // instead of all 140, and returns fingerprintVerified: true.
        fakeNow = baseEpoch + 10_000;
        const peek10s = await cache.peekFreshVersion(
          SCOPE,
          tempDir,
          undefined,
          ['s-139', 's-138'],
        );
        expect(peek10s?.fingerprintVerified).toBe(true);
        expect(peek10s?.hasHealthyWatcher).toBe(false);
        expect(lstatSpy.mock.calls.length).toBeGreaterThan(0);
        expect(lstatSpy.mock.calls.length).toBeLessThanOrEqual(
          UNWATCHED_HOT_TIER_MAX_FILES,
        );

        // At 11s (< 2s since last hot probe): page-1 focus needs 0 lstats.
        lstatSpy.mockClear();
        fakeNow = baseEpoch + 11_000;
        const peek11s = await cache.peekFreshVersion(
          SCOPE,
          tempDir,
          undefined,
          ['s-139'],
        );
        expect(peek11s?.fingerprintVerified).toBe(true);
        expect(lstatSpy).not.toHaveBeenCalled();

        // At 35s (crosses 30s watchedTtlMs): renews in place without cold scan
        // and preserves secondary caches.
        fakeNow = baseEpoch + 35_000;
        const peek35s = await cache.peekFreshVersion(
          SCOPE,
          tempDir,
          undefined,
          ['s-139'],
        );
        expect(peek35s?.fingerprintVerified).toBe(true);
        expect(peek35s?.recordedAt).toBe(baseEpoch + 35_000);
        expect(loader).toHaveBeenCalledTimes(1);

        // Lookup at 75s (crosses second 30s window) still renews in place.
        fakeNow = baseEpoch + 75_000;
        const hit75s = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        expect(hit75s.status).toBe('cache_hit');
        const snap75s = await hit75s.promise;
        expect(snap75s).toBe(coldSnap);
        expect(snap75s.promptTimesBySessionId?.get('s-139')?.value).toBe(
          '2026-06-01T00:00:00.000Z',
        );
        expect(loader).toHaveBeenCalledTimes(1);

        // Past idle eviction ceiling (75s + 125s = 200s): slot evicts and rescans.
        fakeNow = baseEpoch + 200_000;
        expect(await cache.peekFreshVersion(SCOPE, tempDir)).toBeUndefined();
        const afterIdle = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        expect(afterIdle.status).toBe('scan');
        await afterIdle.promise;
        expect(loader).toHaveBeenCalledTimes(2);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('detects hot-tier in-place .jsonl append at 2s via incremental refresh and cold-tier in-place append via focus or 30s fallback with zero cold scans', async () => {
    await withDarwinPlatform(async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-unwatched-append-'),
      );
      const writeNow = Date.now();
      for (let i = 0; i < 120; i += 1) {
        const filePath = path.join(
          tempDir,
          `s-${String(i).padStart(3, '0')}.jsonl`,
        );
        fs.writeFileSync(filePath, `v1-${i}\n`);
        const ts = new Date(writeNow - (200 - i) * 1_000);
        fs.utimesSync(filePath, ts, ts);
      }
      const baseEpoch = Date.now() + 1_000;
      let fakeNow = baseEpoch;
      vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      const onPromptTimeDirty = vi.fn();

      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchedIdleEvictMs: 300_000,
        shouldInvalidateFilename: isSessionCatalogRelevantFilename,
        onPromptTimeDirty,
      });
      const loader = vi.fn(async () => makeSnapshotFromDir(tempDir));
      const refreshFiles = makeIncrementalRefresher(tempDir);

      try {
        await (
          await cache.lookup(SCOPE, loader, {
            watchDir: tempDir,
            refreshFiles,
          })
        ).promise;
        expect(loader).toHaveBeenCalledTimes(1);

        // 1. Hot-tier file (s-119) appended in place without changing dir mtime.
        const hotPath = path.join(tempDir, 's-119.jsonl');
        const dirBeforeHot = fs.statSync(tempDir);
        fs.appendFileSync(hotPath, 'v2-hot\n');
        // Backdate file mtime relative to fakeNow+5000 so it is settled after refresh.
        const hotTs = new Date(baseEpoch + 4_000);
        fs.utimesSync(hotPath, hotTs, hotTs);
        expect(fs.statSync(tempDir).mtimeMs).toBe(dirBeforeHot.mtimeMs);

        fakeNow = baseEpoch + 5_000;
        expect(
          await cache.peekFreshVersion(SCOPE, tempDir, undefined, ['s-119']),
        ).toBeUndefined();
        expect(onPromptTimeDirty).toHaveBeenCalledWith(
          SCOPE,
          's-119',
          'transcript',
        );

        const afterHot = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        expect(afterHot.status).toBe('cache_hit');
        const snapAfterHot = await afterHot.promise;
        expect(snapAfterHot.summaryById?.get('s-119')?.displayName).toContain(
          'v2-hot',
        );
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).toHaveBeenCalledTimes(1);
        expect([...(refreshFiles.mock.calls[0]?.[0] ?? [])]).toEqual([
          's-119.jsonl',
        ]);

        // 2. Cold-tier file (s-000, rank 120) appended in place:
        //    detected immediately if in focusSessionIds (deep page).
        const coldFocusPath = path.join(tempDir, 's-000.jsonl');
        fs.appendFileSync(coldFocusPath, 'v2-focus\n');
        const coldFocusTs = new Date(baseEpoch + 5_500);
        fs.utimesSync(coldFocusPath, coldFocusTs, coldFocusTs);

        fakeNow = baseEpoch + 6_000;
        expect(
          await cache.peekFreshVersion(SCOPE, tempDir, undefined, ['s-000']),
        ).toBeUndefined();
        const afterColdFocus = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        const snapAfterColdFocus = await afterColdFocus.promise;
        expect(
          snapAfterColdFocus.summaryById?.get('s-000')?.displayName,
        ).toContain('v2-focus');
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).toHaveBeenCalledTimes(2);

        // 3. Cold-tier file (s-005) NOT in focusSessionIds:
        //    caught at the 30s cold fallback via incremental refresh (still 0 cold scans).
        const coldHiddenPath = path.join(tempDir, 's-005.jsonl');
        fs.appendFileSync(coldHiddenPath, 'v2-cold30s\n');
        const coldHiddenTs = new Date(baseEpoch + 10_000);
        fs.utimesSync(coldHiddenPath, coldHiddenTs, coldHiddenTs);

        fakeNow = baseEpoch + 35_000;
        expect(
          await cache.peekFreshVersion(SCOPE, tempDir, undefined, ['s-119']),
        ).toBeUndefined();
        const afterCold30s = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        expect(afterCold30s.status).toBe('cache_hit');
        const snapAfterCold30s = await afterCold30s.promise;
        expect(
          snapAfterCold30s.summaryById?.get('s-005')?.displayName,
        ).toContain('v2-cold30s');
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).toHaveBeenCalledTimes(3);
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('handles unwatched reconcile() incrementally without cold rescanning and falls back on double reconcileEpoch races', async () => {
    await withDarwinPlatform(async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-unwatched-reconcile-'),
      );
      for (let i = 0; i < 80; i += 1) {
        fs.writeFileSync(path.join(tempDir, `s-${i}.jsonl`), `init-${i}\n`);
      }
      const baseEpoch = Date.now() + 1_000;
      const fakeNow = baseEpoch;
      vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
      const onSidecarDirty = vi.fn();

      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchedIdleEvictMs: 300_000,
        shouldInvalidateFilename: isSessionCatalogRelevantFilename,
        onSidecarDirty,
      });
      const loader = vi.fn(async () => makeSnapshotFromDir(tempDir));
      const refreshFiles = makeIncrementalRefresher(tempDir);

      try {
        const initialSnap = await (
          await cache.lookup(SCOPE, loader, {
            watchDir: tempDir,
            refreshFiles,
          })
        ).promise;
        initialSnap.promptTimesBySessionId?.set('s-3', {
          value: '2026-06-01T00:00:00.000Z',
          persisted: true,
        });
        initialSnap.recencyBySessionId?.set('s-3', {
          value: '2026-06-01T00:00:00.000Z',
          persisted: true,
        });
        const vBefore = cache.getCurrentVersions(SCOPE);
        expect(vBefore?.fingerprintBacked).toBe(true);

        // Append s-3 in place + reconcile([s-3]).
        const s3Path = path.join(tempDir, 's-3.jsonl');
        fs.appendFileSync(s3Path, 'after-turn\n');
        const ts = new Date(baseEpoch - 5_000);
        fs.utimesSync(s3Path, ts, ts);
        cache.reconcile(SCOPE, { sessionIds: ['s-3'] });

        expect(onSidecarDirty).toHaveBeenCalledWith(initialSnap, 's-3');
        expect(initialSnap.promptTimesBySessionId?.has('s-3')).toBe(false);
        expect(initialSnap.recencyBySessionId?.has('s-3')).toBe(false);
        expect(cache.getCurrentVersions(SCOPE)).toBeUndefined();
        expect(await cache.peekFreshVersion(SCOPE, tempDir)).toBeUndefined();

        const lstatSpy = vi.spyOn(fsPromises, 'lstat');
        const next = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        expect(next.status).toBe('cache_hit');
        const nextSnap = await next.promise;
        expect(nextSnap.summaryById?.get('s-3')?.displayName).toContain(
          'after-turn',
        );
        // Zero cold scans, only s-3.jsonl refreshed, tiny lstat count (pre+post on 1 file).
        expect(loader).toHaveBeenCalledTimes(1);
        expect(refreshFiles).toHaveBeenCalledTimes(1);
        expect([...(refreshFiles.mock.calls[0]?.[0] ?? [])]).toEqual([
          's-3.jsonl',
        ]);
        expect(lstatSpy.mock.calls.length).toBeLessThanOrEqual(4);
        lstatSpy.mockRestore();

        // Reconciling a live-only session not yet flushed to disk must keep
        // clockTickSettled intact so subsequent peekFreshVersion stays armed.
        cache.reconcile(SCOPE, { sessionIds: ['live-only-not-flushed'] });
        const afterLiveOnly = await cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles,
        });
        expect(afterLiveOnly.status).toBe('cache_hit');
        await afterLiveOnly.promise;
        expect(loader).toHaveBeenCalledTimes(1);
        expect(
          (await cache.peekFreshVersion(SCOPE, tempDir))?.fingerprintVerified,
        ).toBe(true);

        // Double reconcileEpoch race across readdir attempts falls back to fresh scan.
        cache.reconcile(SCOPE);
        const origReaddir = fsPromises.readdir;
        let bumps = 0;
        const readdirSpy = vi.spyOn(fsPromises, 'readdir').mockImplementation(((
          target: fs.PathLike,
          ...rest: unknown[]
        ) => {
          const out = origReaddir(
            target,
            ...(rest as [Parameters<typeof fsPromises.readdir>[1]]),
          );
          if (String(target) === tempDir && bumps < 2) {
            bumps += 1;
            return Promise.resolve(out).then((entries) => {
              cache.reconcile(SCOPE);
              return entries;
            });
          }
          return out;
        }) as typeof fsPromises.readdir);
        try {
          const fallback = await cache.lookup(SCOPE, loader, {
            watchDir: tempDir,
            refreshFiles,
          });
          expect(fallback.status).toBe('scan');
          await fallback.promise;
          expect(loader).toHaveBeenCalledTimes(2);
        } finally {
          readdirSpy.mockRestore();
        }
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('coalesces concurrent hot-tier probes, isolates single-waiter abort, and fails closed on clock rollback & dir replacement', async () => {
    await withDarwinPlatform(async () => {
      const tempDir = fs.mkdtempSync(
        path.join(tmpdir(), 'qwen-unwatched-race-'),
      );
      for (let i = 0; i < 10; i += 1) {
        fs.writeFileSync(path.join(tempDir, `s-${i}.jsonl`), `line-${i}\n`);
      }
      const baseEpoch = Date.now() + 1_000;
      let fakeNow = baseEpoch;
      vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

      const cache = new PersistedSessionListCache(2_000, 50_000, {
        watchedTtlMs: 30_000,
        watchedIdleEvictMs: 300_000,
        shouldInvalidateFilename: isSessionCatalogRelevantFilename,
      });
      const loader = vi.fn(async () => makeSnapshotFromDir(tempDir));
      const refreshFiles = makeIncrementalRefresher(tempDir);

      try {
        await (
          await cache.lookup(SCOPE, loader, {
            watchDir: tempDir,
            refreshFiles,
          })
        ).promise;

        // Pause lstat on first hot probe so 3 concurrent peekFreshVersion callers coalesce.
        fakeNow = baseEpoch + 5_000;
        let releaseGate!: () => void;
        const gate = new Promise<void>((r) => {
          releaseGate = r;
        });
        const origLstat = fsPromises.lstat;
        let lstatCalls = 0;
        const lstatSpy = vi
          .spyOn(fsPromises, 'lstat')
          .mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
            lstatCalls += 1;
            await gate;
            return origLstat(
              p,
              ...(rest as [Parameters<typeof fsPromises.lstat>[1]]),
            );
          }) as typeof fsPromises.lstat);

        const abortLeader = new AbortController();
        const reason = new Error('leader aborted');
        const p1 = cache.peekFreshVersion(SCOPE, tempDir, abortLeader.signal);
        const p2 = cache.peekFreshVersion(SCOPE, tempDir);
        const p3 = cache.peekFreshVersion(SCOPE, tempDir);

        // Give microtasks a tick so the single-flight probe starts, then abort p1.
        await new Promise((r) => setTimeout(r, 15));
        abortLeader.abort(reason);
        await expect(p1).rejects.toBe(reason);

        releaseGate();
        const [r2, r3] = await Promise.all([p2, p3]);
        expect(r2?.fingerprintVerified).toBe(true);
        expect(r3?.fingerprintVerified).toBe(true);
        // Only ONE pass over the 10 files (not 30 calls).
        expect(lstatCalls).toBe(10);
        lstatSpy.mockRestore();

        // Clock rollback fails closed (peekFreshVersion returns undefined).
        fakeNow = baseEpoch - 5_000;
        expect(await cache.peekFreshVersion(SCOPE, tempDir)).toBeUndefined();

        // Concurrent in-flight incremental refresh + new file create:
        // caller 2 entering tryFingerprintIncrementalRefresh must wait for
        // caller 1's refresh and still return the newly created file.
        fakeNow = baseEpoch + 6_000;
        fs.appendFileSync(path.join(tempDir, 's-0.jsonl'), 'mid-race\n');
        let releaseFirstRefresh!: () => void;
        let firstRefreshEntered!: () => void;
        const firstRefreshEnteredPromise = new Promise<void>((r) => {
          firstRefreshEntered = r;
        });
        const firstRefreshGate = new Promise<void>((r) => {
          releaseFirstRefresh = r;
        });
        let slowFirst = true;
        const gatedRefresher = vi.fn(
          async (
            files: ReadonlySet<string>,
            current: PersistedSessionListSnapshot,
          ) => {
            if (slowFirst) {
              slowFirst = false;
              firstRefreshEntered();
              await firstRefreshGate;
            }
            return refreshFiles(files, current);
          },
        );
        cache.reconcile(SCOPE, { sessionIds: ['s-0'] });
        const lookup1Promise = cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles: gatedRefresher,
        });
        await firstRefreshEnteredPromise;

        // While lookup1 is paused inside refreshFiles(s-0.jsonl), create s-new.jsonl
        // and let lookup2 finish stat/revalidation/capture before releasing lookup1
        // so lookup2 deterministically collides with lookup1's inFlightRefresh.
        fs.writeFileSync(path.join(tempDir, 's-new.jsonl'), 'brand-new\n');
        const lookup2Promise = cache.lookup(SCOPE, loader, {
          watchDir: tempDir,
          refreshFiles: gatedRefresher,
        });
        await sleepMs(40);
        releaseFirstRefresh();
        const [res1, res2] = await Promise.all([
          lookup1Promise,
          lookup2Promise,
        ]);
        await res1.promise;
        const snap2 = await res2.promise;
        expect(snap2.summaryById?.has('s-new')).toBe(true);
        expect(snap2.summaryById?.get('s-0')?.displayName).toContain(
          'mid-race',
        );
        expect(loader).toHaveBeenCalledTimes(1);

        // Restore clock, then replace directory inode -> immediate full scan.
        fakeNow = baseEpoch + 8_000;
        const moved = `${tempDir}-moved`;
        fs.renameSync(tempDir, moved);
        fs.mkdirSync(tempDir);
        try {
          expect(await cache.peekFreshVersion(SCOPE, tempDir)).toBeUndefined();
          const replaced = await cache.lookup(SCOPE, loader, {
            watchDir: tempDir,
            refreshFiles,
          });
          expect(replaced.status).toBe('scan');
          await replaced.promise;
          expect(loader).toHaveBeenCalledTimes(2);
        } finally {
          fs.rmSync(moved, { recursive: true, force: true });
        }
      } finally {
        cache.clear();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});

describe('HTTP fast-304 ETag past 2s and 30s on darwin unwatched mode', () => {
  it('serves pre-scan fast 304 across 2.5s, 10s, and 35s for GET /sessions and POST /sessions/catalog, and immediately invalidates on external create or sidecar write', async () => {
    await withDarwinPlatform(async () => {
      const tmpRoot = await fsPromises.mkdtemp(
        path.join(tmpdir(), 'qwen-unwatched-http-'),
      );
      const workspaceCwd = path.join(tmpRoot, 'workspace');
      const runtimeBaseDir = path.join(tmpRoot, 'runtime');
      await fsPromises.mkdir(workspaceCwd, { recursive: true });
      const prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      process.env['QWEN_RUNTIME_DIR'] = runtimeBaseDir;

      const chatsDir = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      await fsPromises.mkdir(chatsDir, { recursive: true });
      const sessionA = '550e8400-e29b-41d4-a716-446655440901';
      const sessionB = '550e8400-e29b-41d4-a716-446655440902';
      const writeJsonl = async (id: string, text: string) => {
        await fsPromises.writeFile(
          path.join(chatsDir, `${id}.jsonl`),
          `${JSON.stringify({
            uuid: `${id}-u1`,
            parentUuid: null,
            sessionId: id,
            timestamp: '2026-06-01T00:00:00.000Z',
            type: 'user',
            message: { role: 'user', parts: [{ text }] },
            cwd: workspaceCwd,
          })}\n`,
        );
      };
      await writeJsonl(sessionA, 'alpha');
      await writeJsonl(sessionB, 'beta');
      // Pre-create settled ledger sidecar on sessionA.
      const ledgerPath = path.join(chatsDir, `${sessionA}.ledger.jsonl`);
      await fsPromises.writeFile(
        ledgerPath,
        `${JSON.stringify({ v: 1, promptId: 'p1', terminal: 'completed', at: 1 })}\n`,
      );
      await sleepMs(75);

      const bridge = {
        listWorkspaceSessions: vi.fn(() => []),
        getSessionCatalogVersion: vi.fn(() => ({ generation: 1, revision: 0 })),
        getSessionSummary: vi.fn((id: string) => {
          throw new SessionNotFoundError(id);
        }),
      } as unknown as AcpSessionBridge;

      const port = 43219;
      const token = 'unwatched-http-token';
      const app = createServeApp(
        {
          port,
          hostname: '127.0.0.1',
          workspace: workspaceCwd,
          token,
          mode: 'http-bridge',
        },
        undefined,
        {
          bridge,
          boundWorkspace: workspaceCwd,
          primaryWorkspaceTrusted: true,
        },
      );
      const auth = (req: request.Test) =>
        req
          .set('Host', `127.0.0.1:${port}`)
          .set('Authorization', `Bearer ${token}`);

      const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
      const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
      const getUrl = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;

      try {
        // Warm up & settle lazy prompt-time sidecar write on real clock first.
        const initial = await auth(request(app).get(getUrl)).expect(200);
        const etag = initial.headers['etag'] as string;
        expect(etag).toBeTruthy();
        expect(listSpy).toHaveBeenCalledTimes(1);

        // Wait past 50ms settle window so first conditional request reconciles
        // lazy sidecar mtime and arms tracked unwatched sidecar stamps.
        await sleepMs(75);
        await auth(request(app).get(getUrl))
          .set('If-None-Match', etag)
          .expect(304);

        const initialCatalog = await auth(
          request(app).post('/sessions/catalog'),
        )
          .send({
            workspaces: [{ workspace: workspaceCwd }],
            options: { view: 'organized', size: 20 },
          })
          .expect(200);
        const catalogEtag = initialCatalog.body.workspaces[0]?.etag as string;
        expect(catalogEtag).toBeTruthy();

        const baseNow = Date.now();
        let fakeNow = baseNow;
        vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

        listSpy.mockClear();
        lookupSpy.mockClear();

        // 2.5s, 10s, and 35s (crosses 30s!) MUST all hit fast-304 with 0 lookups & 0 cold scans.
        for (const offsetMs of [2_700, 12_700, 36_000]) {
          fakeNow = baseNow + offsetMs;
          await auth(request(app).get(getUrl))
            .set('If-None-Match', etag)
            .expect(304);

          const batch = await auth(request(app).post('/sessions/catalog'))
            .send({
              workspaces: [{ workspace: workspaceCwd, etag: catalogEtag }],
              options: { view: 'organized', size: 20 },
            })
            .expect(200);
          expect(batch.body.workspaces[0]).toMatchObject({
            workspace: workspaceCwd,
            ok: true,
            status: 304,
            notModified: true,
            etag: catalogEtag,
          });
        }
        expect(lookupSpy).not.toHaveBeenCalled();
        expect(listSpy).not.toHaveBeenCalled();

        // In-place .ledger.jsonl append (dir mtime unchanged) invalidates fast 304 immediately.
        const dirBefore = fs.statSync(chatsDir);
        await fsPromises.appendFile(
          ledgerPath,
          `${JSON.stringify({ v: 1, promptId: 'p2', state: 'in_flight', at: 2 })}\n`,
        );
        expect(fs.statSync(chatsDir).mtimeMs).toBe(dirBefore.mtimeMs);

        fakeNow = baseNow + 36_500;
        const afterLedger = await auth(request(app).get(getUrl))
          .set('If-None-Match', etag)
          .expect(200);
        expect(afterLedger.headers['etag']).not.toBe(etag);
        expect(
          afterLedger.body.sessions.find(
            (s: BridgeSessionSummary) => s.sessionId === sessionA,
          )?.needsContinuation,
        ).toBe(true);
        // Zero cold transcript rescans even on sidecar invalidation.
        expect(listSpy).not.toHaveBeenCalled();

        // Atomic .artifacts.json write invalidates immediately.
        const etag2 = afterLedger.headers['etag'] as string;
        const artifactSidecar = sessionArtifactSummarySidecarPath(
          chatsDir,
          sessionB,
        );
        expect(writeSessionArtifactSummarySidecar(artifactSidecar, 7)).toBe(
          true,
        );
        const afterArtifact = await auth(request(app).get(getUrl))
          .set('If-None-Match', etag2)
          .expect(200);
        expect(
          afterArtifact.body.sessions.find(
            (s: BridgeSessionSummary) => s.sessionId === sessionB,
          )?.artifactCount,
        ).toBe(7);
        expect(listSpy).not.toHaveBeenCalled();

        // External new .jsonl creation invalidates immediately via incremental refresh.
        const etag3 = afterArtifact.headers['etag'] as string;
        const sessionC = '550e8400-e29b-41d4-a716-446655440903';
        await writeJsonl(sessionC, 'gamma');
        const afterCreate = await auth(request(app).get(getUrl))
          .set('If-None-Match', etag3)
          .expect(200);
        expect(
          afterCreate.body.sessions.some(
            (s: BridgeSessionSummary) => s.sessionId === sessionC,
          ),
        ).toBe(true);
        expect(listSpy).not.toHaveBeenCalled();
      } finally {
        if (prevRuntimeDir === undefined) {
          delete process.env['QWEN_RUNTIME_DIR'];
        } else {
          process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
        }
        await fsPromises.rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });
});
