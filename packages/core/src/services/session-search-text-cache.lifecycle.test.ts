/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
} from './session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  searchSessionContentInDir,
  setSessionSearchSpawnForTesting,
  setSessionSearchTextBuildForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';
import {
  pruneSessionSearchTextCache,
  resetSessionSearchTextCacheForTesting,
  resolveSessionSearchTextCacheDir,
  sessionSearchTextCacheDir,
  SESSION_SEARCH_TEXT_BUILD_DEADLINE_MS,
} from './session-search-text-cache.js';
import { SessionService } from './sessionService.js';

function detectLocalScannerIgnoringDisableEnv(): boolean {
  const prev = process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
  delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
  resetSessionScannerCacheForTesting();
  try {
    return resolveSessionScanner() !== undefined;
  } finally {
    if (prev === undefined)
      delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    else process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = prev;
    resetSessionScannerCacheForTesting();
  }
}

const hasLocalScanner = detectLocalScannerIgnoringDisableEnv();

describe.skipIf(!hasLocalScanner)(
  'session-search text projection cache lifecycle & security',
  () => {
    let tmpRoot: string;
    let runtimeBaseDir: string;
    let cwd: string;
    let service: SessionService;
    let spawnArgs: string[][];

    const SID = (n: number) =>
      `660e8400-e29b-41d4-a716-${String(n).padStart(12, '0')}`;

    beforeAll(() => {
      tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'session-search-text-lc-'),
      );
    });

    afterAll(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    beforeEach(() => {
      runtimeBaseDir = fs.mkdtempSync(path.join(tmpRoot, 'rt-'));
      cwd = path.join(runtimeBaseDir, 'workspace');
      fs.mkdirSync(cwd, { recursive: true });
      service = new SessionService(cwd, { runtimeBaseDir });
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '0');
      resetSessionScannerCacheForTesting();
      setSessionSearchTextBuildForTesting(false);
      spawnArgs = [];
      const realSpawn: SessionSearchSpawn = spawn;
      setSessionSearchSpawnForTesting(((
        cmd: string,
        args: readonly string[],
        opts: Parameters<SessionSearchSpawn>[2],
      ) => {
        spawnArgs.push([...args]);
        return realSpawn(cmd, args, opts);
      }) as SessionSearchSpawn);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      resetSessionScannerCacheForTesting();
      resetSessionSearchScannerForTesting();
      resetSessionSearchTextCacheForTesting();
      resetSessionSearchTextBuildForTesting();
    });

    function chatsDir(): string {
      type Privates = { getChatsDirForState: (s: 'active') => string };
      const dir = (service as unknown as Privates).getChatsDirForState(
        'active',
      );
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }

    function cacheDir(): string {
      return sessionSearchTextCacheDir(runtimeBaseDir, chatsDir());
    }

    function textRecord(
      sessionId: string,
      uuid: string,
      text: string,
      type: 'user' | 'assistant' = 'user',
    ): string {
      const rec: ChatRecord = {
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-11T00:00:00.000Z',
        type,
        cwd,
        version: 'test',
        uuid,
        message: {
          role: type === 'user' ? 'user' : 'model',
          parts: [{ text }],
        },
      };
      return JSON.stringify(rec);
    }

    function writeSession(
      sessionId: string,
      body: string,
      mtime?: Date,
    ): string {
      const filePath = path.join(chatsDir(), `${sessionId}.jsonl`);
      fs.writeFileSync(filePath, body, 'utf8');
      if (mtime) fs.utimesSync(filePath, mtime, mtime);
      return filePath;
    }

    function cacheEntries(): string[] {
      try {
        return fs
          .readdirSync(cacheDir())
          .filter((f) => f.endsWith('.qst'))
          .sort();
      } catch {
        return [];
      }
    }

    function buildCache(): void {
      fs.mkdirSync(cacheDir(), { recursive: true });
      execFileSync(resolveSessionScanner()!, [
        'build-search-text',
        chatsDir(),
        '--text-cache-dir',
        cacheDir(),
        '--max-files',
        '1000',
      ]);
    }

    function seedThreeSessions(): void {
      const a = SID(1);
      const b = SID(2);
      const c = SID(3);
      writeSession(
        a,
        `${textRecord(a, 'u1', 'hello NEEDLE world')}\n`,
        new Date('2026-12-03T00:00:00Z'),
      );
      writeSession(
        b,
        `${textRecord(b, 'a1', 'final NEEDLE here', 'assistant')}\n`,
        new Date('2026-12-02T00:00:00Z'),
      );
      writeSession(
        c,
        `${textRecord(c, 'u1', 'nothing to see')}\n`,
        new Date('2026-12-01T00:00:00Z'),
      );
    }

    const search = async (
      query: string,
      options?: Parameters<SessionService['searchSessionContent']>[1],
    ) => (await service.searchSessionContent(query, options)).hits;

    it.skipIf(process.platform === 'win32')(
      'refuses symlinked cache directories and realpath escapes',
      async () => {
        const outside = fs.mkdtempSync(path.join(tmpRoot, 'outside-'));
        const chats = chatsDir();

        // 1. Top-level `cache` is a symlink pointing outside runtimeBaseDir.
        const rt1 = fs.mkdtempSync(path.join(tmpRoot, 'rt-sym1-'));
        fs.symlinkSync(outside, path.join(rt1, 'cache'));
        expect(
          await resolveSessionSearchTextCacheDir(rt1, chats, {
            allowWrite: true,
          }),
        ).toBeUndefined();

        // 2. `cache/search-text` is a symlink pointing outside runtimeBaseDir,
        // and inside `outside` lies a real directory matching the hashed leaf:
        // under `allowWrite: false`, `lstat(leaf)` sees a real directory, so
        // ONLY the realpath containment check rejects this escape.
        const rt2 = fs.mkdtempSync(path.join(tmpRoot, 'rt-sym2-'));
        const expectedLeaf = path.basename(
          sessionSearchTextCacheDir(rt2, chats),
        );
        fs.mkdirSync(path.join(outside, expectedLeaf), { recursive: true });
        fs.mkdirSync(path.join(rt2, 'cache'), { recursive: true });
        fs.symlinkSync(outside, path.join(rt2, 'cache', 'search-text'));
        expect(
          await resolveSessionSearchTextCacheDir(rt2, chats, {
            allowWrite: false,
          }),
        ).toBeUndefined();
        expect(
          await resolveSessionSearchTextCacheDir(rt2, chats, {
            allowWrite: true,
          }),
        ).toBeUndefined();

        // 3. Leaf directory itself is a symlink or a regular file.
        const rt3 = fs.mkdtempSync(path.join(tmpRoot, 'rt-sym3-'));
        const leafPath = sessionSearchTextCacheDir(rt3, chats);
        fs.mkdirSync(path.dirname(leafPath), { recursive: true });
        fs.symlinkSync(outside, leafPath);
        expect(
          await resolveSessionSearchTextCacheDir(rt3, chats, {
            allowWrite: false,
          }),
        ).toBeUndefined();
        expect(
          await resolveSessionSearchTextCacheDir(rt3, chats, {
            allowWrite: true,
          }),
        ).toBeUndefined();

        fs.rmSync(leafPath);
        fs.writeFileSync(leafPath, 'not a dir');
        expect(
          await resolveSessionSearchTextCacheDir(rt3, chats, {
            allowWrite: true,
          }),
        ).toBeUndefined();
      },
    );

    it('never creates or writes a cache on a read-only runtime (with trusted control)', async () => {
      seedThreeSessions();
      buildCache();
      const entries = cacheEntries();
      const inodes = entries.map(
        (f) => fs.statSync(path.join(cacheDir(), f)).ino,
      );

      // Enable the background builder so the negative assertion is non-vacuous.
      setSessionSearchTextBuildForTesting(true);
      const realSpawn: SessionSearchSpawn = spawn;
      const builderSpawns: string[][] = [];
      setSessionSearchSpawnForTesting(((
        cmd: string,
        args: readonly string[],
        opts: Parameters<SessionSearchSpawn>[2],
      ) => {
        spawnArgs.push([...args]);
        if (args[0] === 'build-search-text') {
          builderSpawns.push([...args]);
          const fake = Object.assign(new EventEmitter(), {
            kill: vi.fn(),
            unref: vi.fn(),
            killed: false,
            exitCode: 0,
            signalCode: null,
          });
          queueMicrotask(() => fake.emit('close', 0, null));
          return fake as unknown as ReturnType<SessionSearchSpawn>;
        }
        return realSpawn(cmd, args, opts);
      }) as SessionSearchSpawn);

      spawnArgs = [];
      const readOnly = await search('needle', { allowSidecarWrite: false });
      expect(readOnly.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      // Pin the read half of the read-only contract: an existing valid cache
      // must still be searched through the text subcommand. Without this, a
      // regression that returned no cache dir for allowWrite:false would fall
      // back to legacy and every other assertion here would still pass.
      expect(spawnArgs[0]?.[0]).toBe('search-sessions-text');
      expect(spawnArgs.map((a) => a[0])).not.toContain('search-sessions');
      expect(builderSpawns).toHaveLength(0);
      expect(
        entries.map((f) => fs.statSync(path.join(cacheDir(), f)).ino),
      ).toEqual(inodes);

      // A read-only runtime with no cache directory must not create one.
      fs.rmSync(cacheDir(), { recursive: true, force: true });
      spawnArgs = [];
      const coldReadOnly = await search('needle', { allowSidecarWrite: false });
      expect(coldReadOnly.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(fs.existsSync(cacheDir())).toBe(false);
      expect(builderSpawns).toHaveLength(0);
      expect(spawnArgs.at(-1)?.[0]).toBe('search-sessions');

      // Trusted control in the same test proves builder spawning is armed.
      const trusted = await search('needle', { allowSidecarWrite: true });
      expect(trusted.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(fs.existsSync(cacheDir())).toBe(true);
      expect(builderSpawns).toHaveLength(1);
    });

    it('prunes ENOENT orphans, preserves entries on EACCES, sweeps aged .tmp, and evicts oldest transcripts first by count and bytes', async () => {
      seedThreeSessions();
      buildCache();
      expect(cacheEntries()).toHaveLength(3);

      // 1. Orphan pruning removes missing-transcript sidecars (ENOENT) and is throttled.
      fs.rmSync(path.join(chatsDir(), `${SID(3)}.jsonl`));
      resetSessionSearchTextCacheForTesting();
      await pruneSessionSearchTextCache(chatsDir(), cacheDir());
      expect(cacheEntries()).toEqual([`${SID(1)}.qst`, `${SID(2)}.qst`]);

      fs.writeFileSync(path.join(cacheDir(), `${SID(9)}.qst`), 'stale');
      await pruneSessionSearchTextCache(chatsDir(), cacheDir());
      expect(cacheEntries()).toContain(`${SID(9)}.qst`);
      resetSessionSearchTextCacheForTesting();
      await pruneSessionSearchTextCache(chatsDir(), cacheDir());
      expect(cacheEntries()).not.toContain(`${SID(9)}.qst`);

      // 2. Transient EACCES on chatsDir must NOT wipe valid sidecars (R1-8).
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        fs.chmodSync(chatsDir(), 0o000);
        try {
          resetSessionSearchTextCacheForTesting();
          await pruneSessionSearchTextCache(chatsDir(), cacheDir());
          expect(cacheEntries()).toEqual([`${SID(1)}.qst`, `${SID(2)}.qst`]);
        } finally {
          fs.chmodSync(chatsDir(), 0o700);
        }
      }

      // 3. Stranded `.tmp` sweep removes files older than the build deadline
      // while leaving a fresh `.tmp` and live `.qst` files untouched (R1-4).
      const agedTmp = path.join(cacheDir(), `.${SID(1)}-12345-0.tmp`);
      const freshTmp = path.join(cacheDir(), `.${SID(2)}-12345-1.tmp`);
      fs.writeFileSync(agedTmp, 'stranded');
      fs.writeFileSync(freshTmp, 'in-flight');
      const oldTime = new Date(
        Date.now() - SESSION_SEARCH_TEXT_BUILD_DEADLINE_MS - 60_000,
      );
      fs.utimesSync(agedTmp, oldTime, oldTime);
      resetSessionSearchTextCacheForTesting();
      await pruneSessionSearchTextCache(chatsDir(), cacheDir());
      expect(fs.existsSync(agedTmp)).toBe(false);
      expect(fs.existsSync(freshTmp)).toBe(true);
      expect(cacheEntries()).toEqual([`${SID(1)}.qst`, `${SID(2)}.qst`]);
      fs.rmSync(freshTmp);

      // 4. Cap eviction sorts by TRANSCRIPT mtime, not sidecar write time
      // (R1-3 & R1-10): seed real transcripts for 5 sessions, give the NEWEST
      // transcript the OLDEST sidecar mtime (mirroring newest-first build
      // order), then assert count-cap and byte-cap eviction both keep the
      // newest transcripts and drop the oldest.
      const rtEvict = fs.mkdtempSync(path.join(tmpRoot, 'rt-evict-'));
      const evictChats = path.join(rtEvict, 'chats');
      const evictCache = path.join(rtEvict, 'cache');
      fs.mkdirSync(evictChats, { recursive: true });
      fs.mkdirSync(evictCache, { recursive: true });
      const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
      for (let rank = 0; rank < 5; rank++) {
        // rank 0 = newest transcript, rank 4 = oldest transcript.
        const sid = SID(5000 + rank);
        const tPath = path.join(evictChats, `${sid}.jsonl`);
        const sPath = path.join(evictCache, `${sid}.qst`);
        fs.writeFileSync(tPath, 't');
        fs.writeFileSync(sPath, Buffer.alloc(100, 0x61));
        const transcriptTime = new Date(baseMs + (5 - rank) * 60_000);
        // Deliberately invert sidecar write time (newest transcript written first).
        const sidecarTime = new Date(baseMs + rank * 60_000);
        fs.utimesSync(tPath, transcriptTime, transcriptTime);
        fs.utimesSync(sPath, sidecarTime, sidecarTime);
      }

      // Count cap = 3 => keep ranks 0, 1, 2 (newest transcripts), drop 3, 4.
      resetSessionSearchTextCacheForTesting();
      await pruneSessionSearchTextCache(evictChats, evictCache, undefined, {
        maxFiles: 3,
        maxTotalBytes: 10_000,
      });
      expect(fs.readdirSync(evictCache).sort()).toEqual([
        `${SID(5000)}.qst`,
        `${SID(5001)}.qst`,
        `${SID(5002)}.qst`,
      ]);

      // Byte cap = 200 (each sidecar is 100 B) => keep ranks 0, 1, drop rank 2.
      resetSessionSearchTextCacheForTesting();
      await pruneSessionSearchTextCache(evictChats, evictCache, undefined, {
        maxFiles: 100,
        maxTotalBytes: 200,
      });
      expect(fs.readdirSync(evictCache).sort()).toEqual([
        `${SID(5000)}.qst`,
        `${SID(5001)}.qst`,
      ]);
    });

    it('isolates caches across distinct runtimeBaseDirs even for the same chatsDir', async () => {
      seedThreeSessions();
      buildCache();
      const primaryEntries = cacheEntries();
      const primaryInodes = primaryEntries.map(
        (f) => fs.statSync(path.join(cacheDir(), f)).ino,
      );

      // Pass the EXACT SAME `chatsDir()` with a second `runtimeBaseDir`: if
      // `runtimeBaseDir` were ignored, both would map to the same directory.
      const otherBase = fs.mkdtempSync(path.join(tmpRoot, 'other-rt-'));
      const otherDir = sessionSearchTextCacheDir(otherBase, chatsDir());
      expect(otherDir).not.toBe(cacheDir());

      const hits = (
        await searchSessionContentInDir({
          chatsDir: chatsDir(),
          query: 'needle',
          belongsToProject: async () => true,
          runtimeBaseDir: otherBase,
        })
      ).hits;
      expect(hits.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(fs.existsSync(otherDir)).toBe(true);

      // Build into `otherBase`'s cache and assert primary's cache is untouched.
      execFileSync(resolveSessionScanner()!, [
        'build-search-text',
        chatsDir(),
        '--text-cache-dir',
        otherDir,
        '--max-files',
        '100',
      ]);
      expect(
        fs.readdirSync(otherDir).filter((f) => f.endsWith('.qst')),
      ).toHaveLength(3);
      expect(cacheEntries()).toEqual(primaryEntries);
      expect(
        primaryEntries.map((f) => fs.statSync(path.join(cacheDir(), f)).ino),
      ).toEqual(primaryInodes);
    });
  },
);
