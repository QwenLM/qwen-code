/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionLocation } from '@qwen-code/qwen-code-core';
import { SessionIdCaseConflictError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { clearSettingsCacheForTesting } from '../config/settings-cache.js';
import {
  clearChatsDirIndexCacheForTesting,
  createSessionRestoreDiagnosticProfiler,
  loadSessionSettingsForRestore,
  resolvePersistedSessionIdForRestoreCached,
  SLOW_ACP_SESSION_RESTORE_THRESHOLD_MS,
  type RestoreSessionLookupService,
} from './session-load-helpers.js';

const SESSION_A = '11111111-2222-4333-8444-555555555555';
const SESSION_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('session-load-helpers', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    clearChatsDirIndexCacheForTesting();
    clearSettingsCacheForTesting();
  });

  afterEach(() => {
    clearChatsDirIndexCacheForTesting();
    clearSettingsCacheForTesting();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('loadSessionSettingsForRestore', () => {
    it('reuses cached settings for the same workspace and invalidates immediately when settings.json changes', () => {
      const workspace = makeTempDir('qwen-s6-settings-');
      const qwenDir = path.join(workspace, '.qwen');
      const settingsPath = path.join(qwenDir, 'settings.json');
      fs.mkdirSync(qwenDir, { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ $version: 4, model: { name: 'model-v1' } }),
        'utf8',
      );

      const first = loadSessionSettingsForRestore(
        workspace,
        path.join(workspace, '.'),
      );
      const second = loadSessionSettingsForRestore(workspace, workspace);
      expect(second).toBe(first);
      expect(second.workspace.settings.model?.name).toBe('model-v1');

      // Mutate settings.json with a distinct content size + mtime to ensure
      // deterministic invalidation.
      const nextTime = new Date(Date.now() + 2_000);
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ $version: 4, model: { name: 'model-v2-updated' } }),
        'utf8',
      );
      fs.utimesSync(settingsPath, nextTime, nextTime);

      const third = loadSessionSettingsForRestore(workspace, workspace);
      expect(third).not.toBe(first);
      expect(third.workspace.settings.model?.name).toBe('model-v2-updated');
    });

    it('keeps foreign workspace .env isolated when loadDir differs from daemonRoot', () => {
      const daemonRoot = makeTempDir('qwen-s6-daemon-root-');
      const foreignDir = makeTempDir('qwen-s6-foreign-');
      const envKey = 'QWEN_S6_FOREIGN_ISOLATION_TEST_VAR';
      delete process.env[envKey];
      fs.writeFileSync(
        path.join(foreignDir, '.env'),
        `${envKey}=should_not_leak\n`,
        'utf8',
      );

      try {
        loadSessionSettingsForRestore(daemonRoot, foreignDir);
        expect(process.env[envKey]).toBeUndefined();
      } finally {
        delete process.env[envKey];
      }
    });

    it('delegates symlinked loadDir to full loadSessionSettings and resolves workspace settings', () => {
      const daemonRoot = makeTempDir('qwen-s6-symlink-root-');
      const linkParent = makeTempDir('qwen-s6-symlink-parent-');
      const linkPath = path.join(linkParent, 'ws-link');
      fs.mkdirSync(path.join(daemonRoot, '.qwen'), { recursive: true });
      fs.writeFileSync(
        path.join(daemonRoot, '.qwen', 'settings.json'),
        JSON.stringify({ $version: 4, model: { name: 'symlink-model' } }),
        'utf8',
      );
      fs.symlinkSync(daemonRoot, linkPath, 'dir');

      const loaded = loadSessionSettingsForRestore(daemonRoot, linkPath);
      expect(loaded.workspace.settings.model?.name).toBe('symlink-model');
    });

    it('skips realpathSync.native on the same-path fast path while symlinked loadDir still delegates', () => {
      const workspace = makeTempDir('qwen-s6-fast-path-');
      fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
      fs.writeFileSync(
        path.join(workspace, '.qwen', 'settings.json'),
        JSON.stringify({ $version: 4, model: { name: 'fast-path-model' } }),
        'utf8',
      );
      const nativeSpy = vi.spyOn(fs.realpathSync, 'native');

      const same = loadSessionSettingsForRestore(
        workspace,
        path.join(workspace, '.'),
      );
      expect(same.workspace.settings.model?.name).toBe('fast-path-model');
      expect(nativeSpy).not.toHaveBeenCalled();

      const linkParent = makeTempDir('qwen-s6-fast-path-link-');
      const linkPath = path.join(linkParent, 'ws-link');
      fs.symlinkSync(workspace, linkPath, 'dir');
      loadSessionSettingsForRestore(workspace, linkPath);
      expect(nativeSpy).toHaveBeenCalled();
    });
  });

  describe('resolvePersistedSessionIdForRestoreCached', () => {
    function makeChatsLayout() {
      const root = makeTempDir('qwen-s6-chats-');
      const activeDir = path.join(root, 'chats');
      const archivedDir = path.join(activeDir, 'archive');
      fs.mkdirSync(archivedDir, { recursive: true });
      return { activeDir, archivedDir };
    }

    function createLookupService(
      activeDir: string,
      archivedDir: string,
      getSessionLocation: (id: string) => Promise<SessionLocation>,
      findSessionIdIgnoringCase = vi.fn(async () => undefined),
    ): RestoreSessionLookupService {
      return {
        getChatsDirForArchiveState: (state) =>
          state === 'archived' ? archivedDir : activeDir,
        getSessionLocation,
        findSessionIdIgnoringCase,
      };
    }

    // Valid SESSION_FILE_PATTERN names (32 hex chars + .jsonl), distinct per
    // seed, for simulating large directory listings without real files.
    function makeSessionFileNames(count: number, seed = 0): string[] {
      const names: string[] = [];
      for (let i = 0; i < count; i++) {
        names.push(
          `${(seed * 1_000_000 + i).toString(16).padStart(32, '0')}.jsonl`,
        );
      }
      return names;
    }

    it('caches settled chats directory listings and avoids repeated readdir scans', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(activeDir, `${SESSION_B}.jsonl`), '{}\n');

      // Advance logical clock past the 50ms racily-clean settling window.
      const settledNow = () => Date.now() + 5_000;
      const readdirSpy = vi.spyOn(fs.promises, 'readdir');
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(
        async (_service: RestoreSessionLookupService, id: string) => id,
      );
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      const first = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(first).toBe(SESSION_A);
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(getSessionLocation).toHaveBeenCalledWith(SESSION_A);
      // Cold miss reads active + archived once.
      expect(readdirSpy).toHaveBeenCalledTimes(2);

      // Second lookup for a different session in the same settled directory
      // hits the directory index cache without another readdir.
      const second = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_B.toUpperCase(),
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(second).toBe(SESSION_B);
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(getSessionLocation).toHaveBeenCalledWith(SESSION_B);
      expect(readdirSpy).toHaveBeenCalledTimes(2);
    });

    it('falls back to authoritative resolver when directory was modified inside racily-clean window', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');

      const st = fs.statSync(activeDir);
      const freshNow = () => Math.max(st.mtimeMs, st.ctimeMs) + 10;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(
        async (_service: RestoreSessionLookupService, id: string) => id,
      );
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      const result = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_A,
        fallbackResolve,
        { nowMs: freshNow },
      );
      expect(result).toBe(SESSION_A);
      expect(fallbackResolve).toHaveBeenCalledOnce();
      expect(getSessionLocation).not.toHaveBeenCalled();
    });

    it('re-reads directory when mtime/contents change after a new session file is added', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');

      const settledNow = () => Date.now() + 10_000;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(async () => undefined);
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );

      // Add SESSION_B and bump activeDir mtime so the cached signature changes.
      fs.writeFileSync(path.join(activeDir, `${SESSION_B}.jsonl`), '{}\n');
      const bumped = new Date(Date.now() + 2_000);
      fs.utimesSync(activeDir, bumped, bumped);

      const readdirSpy = vi.spyOn(fs.promises, 'readdir');
      const result = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_B,
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(result).toBe(SESSION_B);
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(readdirSpy).toHaveBeenCalledTimes(1);
    });

    it('falls back on missing session, active+archived conflict, and unreadable getSessionLocation', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(archivedDir, `${SESSION_A}.jsonl`), '{}\n');
      fs.writeFileSync(path.join(activeDir, `${SESSION_B}.jsonl`), '{}\n');

      const settledNow = () => Date.now() + 5_000;
      const getSessionLocation = vi.fn(async () => undefined);
      const fallbackResolve = vi.fn(
        async (_service: RestoreSessionLookupService, id: string) =>
          `fallback:${id}`,
      );
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      // Active + archived conflict -> fallback
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          SESSION_A,
          fallbackResolve,
          { nowMs: settledNow },
        ),
      ).resolves.toBe(`fallback:${SESSION_A}`);

      // Unreadable / undefined location -> fallback
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          SESSION_B,
          fallbackResolve,
          { nowMs: settledNow },
        ),
      ).resolves.toBe(`fallback:${SESSION_B}`);

      // Unknown session id (miss) -> fallback
      const missingId = '99999999-9999-4999-8999-999999999999';
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          missingId,
          fallbackResolve,
          { nowMs: settledNow },
        ),
      ).resolves.toBe(`fallback:${missingId}`);
      expect(fallbackResolve).toHaveBeenCalledTimes(3);
    });

    it('falls back immediately for partial mock services without directory helpers', async () => {
      const fallbackResolve = vi.fn(async () => SESSION_A);
      const partialMock: RestoreSessionLookupService = {
        findSessionIdIgnoringCase: vi.fn(async () => SESSION_A),
      };

      await expect(
        resolvePersistedSessionIdForRestoreCached(
          partialMock,
          SESSION_A,
          fallbackResolve,
        ),
      ).resolves.toBe(SESSION_A);
      expect(fallbackResolve).toHaveBeenCalledOnce();
    });

    it('falls back on same-directory case-spelling twins and preserves default conflict resolution', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      const lowerPath = path.join(
        activeDir,
        `${SESSION_B.toLowerCase()}.jsonl`,
      );
      const upperPath = path.join(
        activeDir,
        `${SESSION_B.toUpperCase()}.jsonl`,
      );
      fs.writeFileSync(lowerPath, '{}\n');
      fs.writeFileSync(upperPath, '{}\n');
      // Only assert twin-file behavior on case-sensitive filesystems where both entries exist.
      if (
        fs.readdirSync(activeDir).filter((n) => n.endsWith('.jsonl')).length < 2
      ) {
        return;
      }

      const settledNow = () => Date.now() + 5_000;
      const getSessionLocation = vi.fn(async () => 'active' as const);

      const exactMatchService = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
        vi.fn(async () => {
          throw new SessionIdCaseConflictError(
            SESSION_B.toLowerCase(),
            SESSION_B.toLowerCase(),
            'case_conflict',
          );
        }),
      );
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          exactMatchService,
          SESSION_B.toLowerCase(),
          undefined,
          { nowMs: settledNow },
        ),
      ).resolves.toBe(SESSION_B.toLowerCase());
      expect(getSessionLocation).not.toHaveBeenCalled();

      const ambiguousService = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
        vi.fn(async () => {
          throw new SessionIdCaseConflictError(
            SESSION_B.toLowerCase(),
            undefined,
            'case_conflict',
          );
        }),
      );
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          ambiguousService,
          SESSION_B.toLowerCase(),
          undefined,
          { nowMs: settledNow },
        ),
      ).rejects.toMatchObject({
        code: -32603,
        data: {
          errorKind: 'session_conflict',
          sessionId: SESSION_B.toLowerCase(),
        },
      });
    });

    it('evicts the least-recently-used directory entry once the 32-entry LRU cap is exceeded', async () => {
      const settledNow = () => Date.now() + 5_000;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(async () => undefined);
      const dirs: Array<{ activeDir: string; archivedDir: string }> = [];

      // Create 33 distinct workspaces whose archive dir does not exist (missing),
      // so each workspace occupies exactly 1 LRU entry for its active chats dir.
      for (let i = 0; i < 33; i++) {
        const root = makeTempDir(`qwen-s6-lru-${i}-`);
        const activeDir = path.join(root, 'chats');
        const archivedDir = path.join(activeDir, 'archive');
        fs.mkdirSync(activeDir, { recursive: true });
        fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
        dirs.push({ activeDir, archivedDir });
      }

      // Populate entries 0..31 (fills the 32-entry LRU).
      for (let i = 0; i < 32; i++) {
        const service = createLookupService(
          dirs[i]!.activeDir,
          dirs[i]!.archivedDir,
          getSessionLocation,
        );
        await expect(
          resolvePersistedSessionIdForRestoreCached(
            service,
            SESSION_A,
            fallbackResolve,
            { nowMs: settledNow },
          ),
        ).resolves.toBe(SESSION_A);
      }

      // Touch entry 0 so entry 1 becomes the LRU victim.
      await resolvePersistedSessionIdForRestoreCached(
        createLookupService(
          dirs[0]!.activeDir,
          dirs[0]!.archivedDir,
          getSessionLocation,
        ),
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );

      // Insert entry 32 -> evicts entry 1, keeps entry 0.
      await resolvePersistedSessionIdForRestoreCached(
        createLookupService(
          dirs[32]!.activeDir,
          dirs[32]!.archivedDir,
          getSessionLocation,
        ),
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );

      const readdirSpy = vi.spyOn(fs.promises, 'readdir');
      // Entry 0 was recently refreshed -> cache hit (0 readdir).
      await resolvePersistedSessionIdForRestoreCached(
        createLookupService(
          dirs[0]!.activeDir,
          dirs[0]!.archivedDir,
          getSessionLocation,
        ),
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(readdirSpy).toHaveBeenCalledTimes(0);

      // Entry 1 was evicted -> cache miss (1 readdir).
      await resolvePersistedSessionIdForRestoreCached(
        createLookupService(
          dirs[1]!.activeDir,
          dirs[1]!.archivedDir,
          getSessionLocation,
        ),
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(readdirSpy).toHaveBeenCalledTimes(1);
    });

    it('evicts least-recently-used entries by retained-byte budget before the 32-entry cap', async () => {
      const settledNow = () => Date.now() + 5_000;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(async () => undefined);
      // 20 dirs × 4001 files ≈ 848.7 KiB each: ~16.97 MiB total exceeds the
      // 16 MiB shared byte budget while the entry count stays under 32.
      const syntheticNamesByDir = new Map<string, string[]>();
      const dirs: string[] = [];
      for (let i = 0; i < 20; i++) {
        const root = makeTempDir(`qwen-s6-byte-lru-${i}-`);
        const activeDir = path.join(root, 'chats');
        fs.mkdirSync(activeDir, { recursive: true });
        dirs.push(activeDir);
        syntheticNamesByDir.set(activeDir, [
          ...makeSessionFileNames(4000, i),
          `${SESSION_A}.jsonl`,
        ]);
      }
      const realReaddir = fs.promises.readdir.bind(fs.promises);
      const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation(((
        target: fs.PathLike,
        options?: unknown,
      ) => {
        const names = syntheticNamesByDir.get(String(target));
        if (names) return Promise.resolve(names);
        return realReaddir(target, options as never);
      }) as typeof fs.promises.readdir);

      const lookup = (activeDir: string) =>
        resolvePersistedSessionIdForRestoreCached(
          createLookupService(
            activeDir,
            path.join(activeDir, 'archive'),
            getSessionLocation,
          ),
          SESSION_A,
          fallbackResolve,
          { nowMs: settledNow },
        );

      for (const dir of dirs) {
        await expect(lookup(dir)).resolves.toBe(SESSION_A);
      }
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(readdirSpy).toHaveBeenCalledTimes(20);

      // The byte budget evicted dir 0 (LRU) even though only 20 of 32 entry
      // slots are used: revisiting it re-reads, the newest dir stays cached.
      await expect(lookup(dirs[0]!)).resolves.toBe(SESSION_A);
      expect(readdirSpy).toHaveBeenCalledTimes(21);
      await expect(lookup(dirs[19]!)).resolves.toBe(SESSION_A);
      expect(readdirSpy).toHaveBeenCalledTimes(21);
    });

    it('serves a single directory above the oversized byte budget uncached', async () => {
      const { activeDir, archivedDir } = makeChatsLayout();
      // ~320k valid session filenames estimate to ~67.8 MiB, above the 64 MiB
      // oversized cap. Simulated via readdir so the test does not create 320k
      // real files; the directory itself is real and stat-validated.
      const names = [...makeSessionFileNames(320_000), `${SESSION_A}.jsonl`];
      const realReaddir = fs.promises.readdir.bind(fs.promises);
      const readdirSpy = vi
        .spyOn(fs.promises, 'readdir')
        .mockImplementation(((target: fs.PathLike, options?: unknown) =>
          String(target) === activeDir
            ? Promise.resolve(names)
            : realReaddir(
                target,
                options as never,
              )) as typeof fs.promises.readdir);
      const settledNow = () => Date.now() + 5_000;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(async () => undefined);
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          SESSION_A,
          fallbackResolve,
          { nowMs: settledNow },
        ),
      ).resolves.toBe(SESSION_A);
      expect(fallbackResolve).not.toHaveBeenCalled();
      // active + archived read once; the oversized active index is not cached.
      expect(readdirSpy).toHaveBeenCalledTimes(2);

      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          SESSION_A,
          fallbackResolve,
          { nowMs: settledNow },
        ),
      ).resolves.toBe(SESSION_A);
      expect(fallbackResolve).not.toHaveBeenCalled();
      // Only the oversized active dir re-reads; the empty archive stays cached.
      expect(readdirSpy).toHaveBeenCalledTimes(3);
    });

    it('evicts older entries when a realistically large directory is indexed and keeps lookups correct', async () => {
      const settledNow = () => Date.now() + 5_000;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(async () => undefined);

      // Filler: one synthetic ~14.8 MiB index occupies most of the budget.
      const fillerRoot = makeTempDir('qwen-s6-byte-filler-');
      const fillerDir = path.join(fillerRoot, 'chats');
      fs.mkdirSync(fillerDir, { recursive: true });
      const fillerNames = [
        ...makeSessionFileNames(70_000, 99),
        `${SESSION_A}.jsonl`,
      ];
      // Realistic large dir: 20k real session files (~4.2 MiB estimated).
      const bigRoot = makeTempDir('qwen-s6-byte-big-');
      const bigDir = path.join(bigRoot, 'chats');
      fs.mkdirSync(bigDir, { recursive: true });
      const bigNames = makeSessionFileNames(20_000, 7);
      for (const name of bigNames) {
        fs.writeFileSync(path.join(bigDir, name), '');
      }
      const targetId = bigNames[0]!.slice(0, -'.jsonl'.length);

      const realReaddir = fs.promises.readdir.bind(fs.promises);
      const readdirSpy = vi
        .spyOn(fs.promises, 'readdir')
        .mockImplementation(((target: fs.PathLike, options?: unknown) =>
          String(target) === fillerDir
            ? Promise.resolve(fillerNames)
            : realReaddir(
                target,
                options as never,
              )) as typeof fs.promises.readdir);

      const lookup = (activeDir: string, id: string) =>
        resolvePersistedSessionIdForRestoreCached(
          createLookupService(
            activeDir,
            path.join(activeDir, 'archive'),
            getSessionLocation,
          ),
          id,
          fallbackResolve,
          { nowMs: settledNow },
        );

      await expect(lookup(fillerDir, SESSION_A)).resolves.toBe(SESSION_A);
      expect(readdirSpy).toHaveBeenCalledTimes(1);

      // Inserting the 20k-file index pushes the total past 16 MiB and evicts
      // the filler even though only 2 of 32 entry slots are used.
      await expect(lookup(bigDir, targetId)).resolves.toBe(targetId);
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(getSessionLocation).toHaveBeenCalledWith(targetId);
      expect(readdirSpy).toHaveBeenCalledTimes(2);

      // The large dir stays cached; the evicted filler re-reads.
      await expect(lookup(bigDir, targetId)).resolves.toBe(targetId);
      expect(readdirSpy).toHaveBeenCalledTimes(2);
      await expect(lookup(fillerDir, SESSION_A)).resolves.toBe(SESSION_A);
      expect(readdirSpy).toHaveBeenCalledTimes(3);
    }, 60_000);

    it('distrusts a cached index when a post-fill mutation collides with the coarse directory tick', async () => {
      const root = makeTempDir('qwen-s6-racy-tick-');
      const activeDir = path.join(root, 'chats');
      const archivedDir = path.join(activeDir, 'archive'); // intentionally missing
      fs.mkdirSync(activeDir, { recursive: true });
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');

      // Simulate a 1s-granularity volume: utimes pins mtime to the coarse tick
      // S.000 and the stat mock reports ctime on the same tick, so a post-fill
      // mutation at S.980 leaves the cached signature unchanged.
      const coarseTickMs = Math.floor(Date.now() / 1000) * 1000;
      const coarseDate = new Date(coarseTickMs);
      fs.utimesSync(activeDir, coarseDate, coarseDate);
      const realStat = fs.promises.stat as (
        target: fs.PathLike,
      ) => Promise<fs.Stats>;
      vi.spyOn(fs.promises, 'stat').mockImplementation((async (
        target: fs.PathLike,
      ) => {
        const st = await realStat(target);
        if (String(target) === activeDir) st.ctimeMs = coarseTickMs;
        return st;
      }) as typeof fs.promises.stat);

      let fakeNow = coarseTickMs + 950;
      const nowMs = () => fakeNow;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(
        async (_service: RestoreSessionLookupService, id: string) =>
          `fallback:${id}`,
      );
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      // Fill at S.950: 950ms past the reported tick passes the 50ms fence.
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          SESSION_A,
          fallbackResolve,
          { nowMs },
        ),
      ).resolves.toBe(SESSION_A);
      expect(fallbackResolve).not.toHaveBeenCalled();

      // Mutation after the fill reports the same coarse tick: sig unchanged.
      fs.writeFileSync(path.join(activeDir, `${SESSION_B}.jsonl`), '{}\n');
      fs.utimesSync(activeDir, coarseDate, coarseDate);
      fakeNow = coarseTickMs + 1050;

      const readdirSpy = vi.spyOn(fs.promises, 'readdir');
      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          SESSION_B,
          fallbackResolve,
          { nowMs },
        ),
      ).resolves.toBe(SESSION_B);
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(getSessionLocation).toHaveBeenCalledWith(SESSION_B);
      expect(readdirSpy).toHaveBeenCalledTimes(1);
    });

    it('evicts the cached directory index on a non-ENOENT stat error so the next lookup rebuilds', async () => {
      if (process.platform === 'win32') return;
      const root = makeTempDir('qwen-s6-non-enoent-');
      const parent = path.join(root, 'parent');
      const activeDir = path.join(parent, 'chats');
      const archivedDir = path.join(activeDir, 'archive');
      fs.mkdirSync(archivedDir, { recursive: true });
      fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');

      const settledNow = () => Date.now() + 5_000;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(
        async (_service: RestoreSessionLookupService, id: string) =>
          `fallback:${id}`,
      );
      const service = createLookupService(
        activeDir,
        archivedDir,
        getSessionLocation,
      );

      const first = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(first).toBe(SESSION_A);
      expect(fallbackResolve).not.toHaveBeenCalled();

      // Turn an ancestor into a symlink loop so stat fails with ELOOP (a
      // non-ENOENT error) without touching the cached directory's
      // mtime/ctime/inode.
      const moved = `${parent}-moved`;
      fs.renameSync(parent, moved);
      fs.symlinkSync(parent, parent);
      const errored = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(errored).toBe(`fallback:${SESSION_A}`);
      expect(fallbackResolve).toHaveBeenCalledOnce();

      // Restore the original directory (same inode and signature): the evicted
      // cache must force a rebuild instead of serving the stale entry.
      fs.unlinkSync(parent);
      fs.renameSync(moved, parent);
      const readdirSpy = vi.spyOn(fs.promises, 'readdir');
      const rebuilt = await resolvePersistedSessionIdForRestoreCached(
        service,
        SESSION_A,
        fallbackResolve,
        { nowMs: settledNow },
      );
      expect(rebuilt).toBe(SESSION_A);
      expect(readdirSpy).toHaveBeenCalledTimes(2);
    });

    it('falls back cleanly when chats path is not a directory or is unreadable', async () => {
      const root = makeTempDir('qwen-s6-non-dir-');
      const notADir = path.join(root, 'chats');
      const archivedDir = path.join(root, 'archive');
      fs.writeFileSync(notADir, 'not-a-directory');

      const settledNow = () => Date.now() + 5_000;
      const getSessionLocation = vi.fn(async () => 'active' as const);
      const fallbackResolve = vi.fn(async () => 'fallback-ok');
      const service = createLookupService(
        notADir,
        archivedDir,
        getSessionLocation,
      );

      await expect(
        resolvePersistedSessionIdForRestoreCached(
          service,
          SESSION_A,
          fallbackResolve,
          { nowMs: settledNow },
        ),
      ).resolves.toBe('fallback-ok');
      expect(fallbackResolve).toHaveBeenCalledOnce();
      expect(getSessionLocation).not.toHaveBeenCalled();

      // Verify unreadable directory (EACCES) also clears cache and falls back (non-root POSIX).
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const { activeDir, archivedDir: unreadableArchived } =
          makeChatsLayout();
        fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
        fs.chmodSync(activeDir, 0o000);
        try {
          const fallbackUnreadable = vi.fn(async () => 'unreadable-fallback');
          const unreadableService = createLookupService(
            activeDir,
            unreadableArchived,
            getSessionLocation,
          );
          await expect(
            resolvePersistedSessionIdForRestoreCached(
              unreadableService,
              SESSION_A,
              fallbackUnreadable,
              { nowMs: settledNow },
            ),
          ).resolves.toBe('unreadable-fallback');
          expect(fallbackUnreadable).toHaveBeenCalledOnce();
        } finally {
          fs.chmodSync(activeDir, 0o700);
        }
      }
    });
  });

  describe('createSessionRestoreDiagnosticProfiler', () => {
    it('stays silent below the 500ms default threshold', () => {
      let now = 1_000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const writeStderr = vi.fn();
      const onSlowSummary = vi.fn();

      const profiler = createSessionRestoreDiagnosticProfiler(
        undefined,
        'load',
        { writeStderr, onSlowSummary },
      );
      profiler.setSessionId(SESSION_A);
      profiler.timeSync('settings_load', () => {
        now += 15;
      });
      now += SLOW_ACP_SESSION_RESTORE_THRESHOLD_MS - 16; // total = 499ms
      profiler.finish();

      expect(writeStderr).not.toHaveBeenCalled();
      expect(onSlowSummary).not.toHaveBeenCalled();
    });

    it('emits a single compact stage-breakdown line when total duration meets or exceeds 500ms', async () => {
      let now = 5_000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const writeStderr = vi.fn();
      const spanAttributes = new Map<string, string | number | boolean>();
      const span = {
        setAttribute: (name: string, value: string | number | boolean) => {
          spanAttributes.set(name, value);
        },
      };

      const profiler = createSessionRestoreDiagnosticProfiler(span, 'load', {
        writeStderr,
      });
      profiler.setSessionId(SESSION_A);
      profiler.timeSync('settings_load', () => {
        now += 12.5;
      });
      await profiler.time('existence_check', async () => {
        now += 25;
      });
      await profiler.time('config_setup', async () => {
        now += 310;
      });
      await profiler.time('restore_session_model', async () => {
        await profiler.time('auth', async () => {
          now += 90;
        });
      });
      await profiler.time('session_register', async () => {
        await profiler.time('history_replay', async () => {
          now += 85;
        });
        profiler.timeSync('response_build', () => {
          now += 7.5;
        });
      });

      profiler.finish();
      // Calling finish() a second time must be idempotent.
      profiler.finish();

      expect(writeStderr).toHaveBeenCalledTimes(1);
      const line = writeStderr.mock.calls[0]![0] as string;
      expect(line).not.toContain('\n');
      expect(line).toContain('[ACP] Slow session_restore[load]');
      expect(line).toContain('status=ok');
      expect(line).toContain(`sessionId=${SESSION_A}`);
      expect(line).toContain('settings_load=12.5ms');
      expect(line).toContain('existence_check=25.0ms');
      expect(line).toContain('config_setup=310.0ms');
      expect(line).toContain('restore_session_model=90.0ms');
      expect(line).toContain('auth=90.0ms');
      expect(line).toContain('history_replay=85.0ms');
      expect(line).toContain('response_build=7.5ms');
      expect(
        spanAttributes.get('qwen-code.daemon.session_restore.total_ms'),
      ).toBe(530);
    });

    it('tags resume action and failed stage when a slow restore fails', async () => {
      let now = 10_000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const writeStderr = vi.fn();

      const profiler = createSessionRestoreDiagnosticProfiler(
        undefined,
        'resume',
        { writeStderr },
      );
      await expect(
        profiler.time('config_setup', async () => {
          now += 620;
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      profiler.finish();

      expect(writeStderr).toHaveBeenCalledTimes(1);
      const line = writeStderr.mock.calls[0]![0] as string;
      expect(line).toContain('[ACP] Slow session_restore[resume]');
      expect(line).toContain('failed=config_setup');
      expect(line).toContain('config_setup=620.0ms');
      expect(line).not.toContain('boom');
    });
  });
});
