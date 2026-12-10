/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeAll,
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { wrapUserPromptSubmitContext } from '../utils/transcript-records.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
} from './session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  setSessionSearchSpawnForTesting,
  setSessionSearchTextBuildForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';
import {
  pruneSessionSearchTextCache,
  resetSessionSearchTextCacheForTesting,
  sessionSearchTextCacheDir,
  SESSION_SEARCH_TEXT_CACHE_MAX_FILES,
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
  'session-search text projection cache',
  () => {
    let tmpRoot: string;
    let runtimeBaseDir: string;
    let cwd: string;
    let service: SessionService;
    let spawnArgs: string[][];

    const SID = (n: number) =>
      `660e8400-e29b-41d4-a716-${String(n).padStart(12, '0')}`;

    beforeAll(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-search-text-'));
    });

    afterAll(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    beforeEach(() => {
      runtimeBaseDir = fs.mkdtempSync(path.join(tmpRoot, 'rt-'));
      cwd = path.join(runtimeBaseDir, 'workspace');
      fs.mkdirSync(cwd, { recursive: true });
      service = new SessionService(cwd, { runtimeBaseDir });
      // Small fixtures must still reach the native track, otherwise every
      // cache assertion below would silently exercise the JS reader instead.
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '0');
      // The detached builder would race the explicit buildCache() calls below.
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

    function record(
      sessionId: string,
      overrides: Partial<ChatRecord> & { uuid: string },
    ): ChatRecord {
      return {
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-11T00:00:00.000Z',
        type: 'user',
        cwd,
        version: 'test',
        ...overrides,
      };
    }

    function textRecord(
      sessionId: string,
      uuid: string,
      text: string,
      type: 'user' | 'assistant' = 'user',
    ): string {
      return JSON.stringify(
        record(sessionId, {
          uuid,
          type,
          message: {
            role: type === 'user' ? 'user' : 'model',
            parts: [{ text }],
          },
        }),
      );
    }

    function noise(sessionId: string, count: number, width = 400): string {
      const lines: string[] = [];
      for (let i = 0; i < count; i++) {
        lines.push(
          JSON.stringify(
            record(sessionId, {
              uuid: `noise-${i}`,
              type: 'tool_result',
              message: { role: 'user', parts: [{ text: 'x'.repeat(width) }] },
            }),
          ),
        );
      }
      return lines.join('\n');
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

    /** Runs the background builder synchronously so assertions are deterministic. */
    function buildCache(extra: string[] = []): {
      built: number;
      bytes: number;
      extracted: number;
    } {
      // TypeScript owns cache-directory creation; the helper only writes into it.
      fs.mkdirSync(cacheDir(), { recursive: true });
      const out = execFileSync(
        resolveSessionScanner()!,
        [
          'build-search-text',
          chatsDir(),
          '--text-cache-dir',
          cacheDir(),
          '--max-files',
          '1000',
          ...extra,
        ],
        { encoding: 'utf8' },
      );
      return JSON.parse(out.trim().split('\n').at(-1)!);
    }

    const search = (
      query: string,
      options?: Parameters<SessionService['searchSessionContent']>[1],
    ) => service.searchSessionContent(query, options);

    /** Forces the authoritative JavaScript reader, used as the parity oracle. */
    async function jsReference(
      query: string,
      options?: Parameters<SessionService['searchSessionContent']>[1],
    ) {
      const prev = process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
      process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = '1';
      resetSessionScannerCacheForTesting();
      try {
        return await search(query, options);
      } finally {
        if (prev === undefined)
          delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
        else process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = prev;
        resetSessionScannerCacheForTesting();
      }
    }

    function seedThreeSessions(): void {
      const a = SID(1);
      const b = SID(2);
      const c = SID(3);
      writeSession(
        a,
        `${textRecord(a, 'u1', 'hello NEEDLE world')}\n${noise(a, 40)}\n`,
        new Date('2026-12-03T00:00:00Z'),
      );
      writeSession(
        b,
        `${noise(b, 40)}\n${textRecord(b, 'a1', 'final NEEDLE here', 'assistant')}\n`,
        new Date('2026-12-02T00:00:00Z'),
      );
      writeSession(
        c,
        `${textRecord(c, 'u1', 'nothing to see')}\n${noise(c, 10)}\n`,
        new Date('2026-12-01T00:00:00Z'),
      );
    }

    it('answers a cold search from the legacy matcher and schedules a background build', async () => {
      seedThreeSessions();
      setSessionSearchTextBuildForTesting(true);
      const cold = await search('needle');
      expect(cold.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(spawnArgs[0][0]).toBe('search-sessions-text');
      // The search itself never writes; the detached builder owns construction.
      expect(spawnArgs.some((a) => a[0] === 'build-search-text')).toBe(true);
      setSessionSearchTextBuildForTesting(false);
      expect(await jsReference('needle')).toEqual(cold);
    });

    it('searches a current projection without rewriting it', async () => {
      seedThreeSessions();
      const expected = await jsReference('needle');
      expect(buildCache().built).toBe(3);
      expect(cacheEntries()).toHaveLength(3);

      // A rebuild or an append replaces the sidecar through rename, so a stable
      // inode proves the search took the projection-hit path.
      const inodes = cacheEntries().map(
        (f) => fs.statSync(path.join(cacheDir(), f)).ino,
      );
      spawnArgs = [];
      const warm = await search('needle');
      expect(warm).toEqual(expected);
      expect(spawnArgs[0][0]).toBe('search-sessions-text');
      expect(
        cacheEntries().map((f) => fs.statSync(path.join(cacheDir(), f)).ino),
      ).toEqual(inodes);
    });

    it('rejects a stale cached candidate against the real transcript', async () => {
      seedThreeSessions();
      buildCache();
      const rawPath = path.join(chatsDir(), `${SID(1)}.jsonl`);
      const before = fs.readFileSync(rawPath);
      // Pin mtime to an exact millisecond boundary so it can be restored with
      // identical nanoseconds; the identity check compares nanosecond precision.
      const exact = new Date(1_700_000_000_000);
      fs.utimesSync(rawPath, exact, exact);
      buildCache();

      // Identity unchanged but the bytes no longer contain the needle. The
      // projection still proposes the old offset; TypeScript's confirmation must
      // reject it rather than report a false positive.
      fs.writeFileSync(rawPath, Buffer.alloc(before.length, 0x41));
      fs.utimesSync(rawPath, exact, exact);
      const stale = await search('needle');
      expect(stale.map((h) => h.sessionId)).toEqual([SID(2)]);

      fs.writeFileSync(rawPath, before);
      fs.utimesSync(rawPath, exact, exact);
      const restored = await search('needle');
      expect(restored.map((h) => h.sessionId).sort()).toEqual(
        [SID(1), SID(2)].sort(),
      );
      expect(await jsReference('needle')).toEqual(restored);
    });

    it('extends the projection on append and reuses the already-cached entries', async () => {
      seedThreeSessions();
      buildCache();
      const c = SID(3);
      const filePath = path.join(chatsDir(), `${c}.jsonl`);
      const cachedSize = fs.statSync(filePath).size;
      const sidecar = path.join(cacheDir(), `${c}.qst`);
      const sidecarBefore = fs.statSync(sidecar).size;

      fs.appendFileSync(
        filePath,
        `${textRecord(c, 'u2', 'appended NEEDLE tail')}\n`,
      );
      const result = buildCache();
      // Only the appended region is parsed; the prefix is re-hashed, not parsed.
      expect(result.extracted).toBeLessThan(cachedSize);
      expect(result.built).toBe(1);
      expect(fs.statSync(sidecar).size).toBeGreaterThan(sidecarBefore);

      const hits = await search('needle');
      expect(hits.map((h) => h.sessionId)).toEqual([SID(3), SID(1), SID(2)]);
      expect(hits[0].snippet).toContain('appended NEEDLE tail');
      expect(await jsReference('needle')).toEqual(hits);
    });

    it('rebuilds after truncation, replacement, and an in-place prefix rewrite', async () => {
      seedThreeSessions();
      buildCache();
      const a = SID(1);
      const b = SID(2);
      const filePath = path.join(chatsDir(), `${a}.jsonl`);
      const original = fs.readFileSync(filePath, 'utf8');

      // Truncation drops session 2's trailing match.
      const bPath = path.join(chatsDir(), `${b}.jsonl`);
      const bOriginal = fs.readFileSync(bPath, 'utf8');
      fs.truncateSync(bPath, Math.floor(bOriginal.length / 2));
      buildCache();
      expect((await search('needle')).map((h) => h.sessionId)).toEqual([a]);
      fs.writeFileSync(bPath, bOriginal);

      // Replacement through a new inode with identical bytes must still rebuild.
      const tmp = `${filePath}.swap`;
      fs.writeFileSync(tmp, original);
      fs.renameSync(tmp, filePath);
      buildCache();
      expect((await search('needle')).map((h) => h.sessionId)).toEqual([a, b]);

      // An in-place rewrite of the prefix that also grows the file must not be
      // mistaken for an append: the old needle is gone, the new one is found.
      const stat = fs.statSync(filePath);
      const rewritten = original.replace(
        'hello NEEDLE world',
        'hello gone world',
      );
      fs.writeFileSync(filePath, rewritten);
      fs.utimesSync(filePath, stat.atime, new Date(stat.mtimeMs + 5000));
      fs.appendFileSync(
        filePath,
        `${textRecord(a, 'u9', 'fresh NEEDLE line')}\n`,
      );
      buildCache();
      const hits = await search('needle');
      expect(hits.map((h) => h.sessionId)).toEqual([a, b]);
      expect(hits[0].snippet).toContain('fresh NEEDLE line');
      expect(await jsReference('needle')).toEqual(hits);
    });

    it('recovers from a corrupt sidecar and never writes through a planted symlink', async () => {
      seedThreeSessions();
      buildCache();
      const victim = path.join(cacheDir(), `${SID(2)}.qst`);
      const bytes = fs.readFileSync(victim);
      bytes[Math.floor(bytes.length / 2)] ^= 0xff;
      fs.writeFileSync(victim, bytes);
      buildCache();
      expect((await search('needle')).map((h) => h.sessionId)).toEqual([
        SID(1),
        SID(2),
      ]);

      const transcript = path.join(chatsDir(), `${SID(1)}.jsonl`);
      const transcriptBefore = fs.readFileSync(transcript);
      const planted = path.join(cacheDir(), `${SID(1)}.qst`);
      fs.rmSync(planted);
      fs.symlinkSync(transcript, planted);
      buildCache();
      expect((await search('needle')).map((h) => h.sessionId)).toEqual([
        SID(1),
        SID(2),
      ]);
      expect(fs.readFileSync(transcript)).toEqual(transcriptBefore);
      expect(fs.lstatSync(planted).isSymbolicLink()).toBe(false);
    });

    it('never creates or writes a cache on a read-only runtime', async () => {
      seedThreeSessions();
      buildCache();
      const entries = cacheEntries();
      const inodes = entries.map(
        (f) => fs.statSync(path.join(cacheDir(), f)).ino,
      );

      spawnArgs = [];
      const readOnly = await search('needle', { allowSidecarWrite: false });
      expect(readOnly.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(spawnArgs.some((a) => a[0] === 'build-search-text')).toBe(false);
      expect(
        entries.map((f) => fs.statSync(path.join(cacheDir(), f)).ino),
      ).toEqual(inodes);

      // A read-only runtime with no cache directory must not create one.
      fs.rmSync(cacheDir(), { recursive: true, force: true });
      spawnArgs = [];
      const coldReadOnly = await search('needle', { allowSidecarWrite: false });
      expect(coldReadOnly.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(fs.existsSync(cacheDir())).toBe(false);
      expect(spawnArgs.some((a) => a[0] === 'build-search-text')).toBe(false);
      expect(spawnArgs.at(-1)?.[0]).toBe('search-sessions');
    });

    it('matches the JavaScript reader on CJK, sigma, displayText and hookContext', async () => {
      const s = SID(7);
      const hookBody = 'hook secret NEEDLE';
      const lines = [
        textRecord(s, 'u1', '中文搜索 needle 混合'),
        textRecord(s, 'u2', 'ΣΤΟς final sigma'),
        textRecord(s, 'u3', 'İstanbul Kelvin K'),
        JSON.stringify(
          record(s, {
            uuid: 'u4',
            type: 'user',
            message: {
              role: 'user',
              parts: [
                { text: 'visible prompt needle' },
                { text: wrapUserPromptSubmitContext(hookBody) },
              ],
            },
          }),
        ),
        JSON.stringify(
          record(s, {
            uuid: 'u5',
            type: 'user',
            systemPayload: {
              hookContext: 'ctx',
              displayText: 'projected display needle',
            },
            message: { role: 'user', parts: [{ text: 'hidden raw needle' }] },
          }),
        ),
        JSON.stringify(
          record(s, {
            uuid: 'u6',
            type: 'user',
            subtype: 'slash_command',
            message: { role: 'user', parts: [{ text: 'subtype needle' }] },
          }),
        ),
        textRecord(s, 'a1', 'assistant  reply   needle', 'assistant'),
      ];
      writeSession(s, `${lines.join('\n')}\n`);
      buildCache();

      for (const query of [
        '中文搜索',
        'στος',
        'ΣΤΟΣ',
        'istanbul',
        'kelvin k',
        'visible prompt',
        'hook secret',
        'projected display',
        'hidden raw',
        'subtype needle',
        'assistant reply needle',
        'absent-token',
      ]) {
        const cached = await search(query);
        const reference = await jsReference(query);
        expect(cached, `query=${query}`).toEqual(reference);
      }
    });

    it('prunes sidecars whose transcript is gone and evicts beyond the caps', async () => {
      seedThreeSessions();
      buildCache();
      expect(cacheEntries()).toHaveLength(3);
      fs.rmSync(path.join(chatsDir(), `${SID(3)}.jsonl`));
      resetSessionSearchTextCacheForTesting();
      await pruneSessionSearchTextCache(chatsDir(), cacheDir());
      expect(cacheEntries()).toEqual([`${SID(1)}.qst`, `${SID(2)}.qst`]);

      // Orphan pruning is throttled: a second call inside the window is a no-op.
      fs.writeFileSync(path.join(cacheDir(), `${SID(9)}.qst`), 'stale');
      await pruneSessionSearchTextCache(chatsDir(), cacheDir());
      expect(cacheEntries()).toContain(`${SID(9)}.qst`);
      resetSessionSearchTextCacheForTesting();
      await pruneSessionSearchTextCache(chatsDir(), cacheDir());
      expect(cacheEntries()).not.toContain(`${SID(9)}.qst`);

      // Beyond the entry cap the oldest entries are evicted first.
      const base = Date.now();
      for (let i = 0; i < SESSION_SEARCH_TEXT_CACHE_MAX_FILES + 4; i++) {
        const p = path.join(cacheDir(), `${SID(1000 + i)}.qst`);
        fs.writeFileSync(p, 'x');
        const t = new Date(base + i * 1000);
        fs.utimesSync(p, t, t);
      }
      resetSessionSearchTextCacheForTesting();
      await pruneSessionSearchTextCache(chatsDir(), cacheDir());
      const left = cacheEntries();
      expect(left.length).toBeLessThanOrEqual(
        SESSION_SEARCH_TEXT_CACHE_MAX_FILES,
      );
      expect(left).not.toContain(`${SID(1000)}.qst`);
    });

    it('reaches sessions past the legacy 200-file ceiling once they are cached', async () => {
      const total = 250;
      const targetIndex = 230;
      for (let i = 0; i < total; i++) {
        const sid = SID(2000 + i);
        const body =
          i === targetIndex
            ? `${textRecord(sid, 'u1', 'deep NEEDLE beyond the ceiling')}\n`
            : `${textRecord(sid, 'u1', `filler ${i}`)}\n${noise(sid, 2, 64)}\n`;
        writeSession(
          sid,
          body,
          new Date(Date.UTC(2026, 11, 1, 0, 0, total - i)),
        );
      }

      // Cold: the raw-scan budget is the legacy 200, so the deep session is not
      // reached yet — the worst case stays exactly today's work.
      expect(await search('deep needle')).toEqual([]);

      buildCache();
      const warm = await search('deep needle');
      expect(warm.map((h) => h.sessionId)).toEqual([SID(2000 + targetIndex)]);
      expect(warm[0].snippet).toContain('deep NEEDLE beyond the ceiling');
    }, 60_000);

    it('honors an explicit maxFiles even when every session is cached', async () => {
      seedThreeSessions();
      buildCache();
      expect(cacheEntries()).toHaveLength(3);
      expect(
        (await search('needle', { maxFiles: 1 })).map((h) => h.sessionId),
      ).toEqual([SID(1)]);
      expect(
        (await search('needle', { maxFiles: 0 })).map((h) => h.sessionId),
      ).toEqual([SID(1)]);
      expect(await search('needle', { maxFiles: Number.NaN })).toEqual([]);
    });

    it('falls back to the legacy subcommand when the cache is disabled', async () => {
      seedThreeSessions();
      vi.stubEnv('QWEN_DISABLE_SESSION_SEARCH_TEXT_CACHE', '1');
      const hits = await search('needle');
      expect(hits.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(spawnArgs[0][0]).toBe('search-sessions');
      expect(fs.existsSync(cacheDir())).toBe(false);
    });

    it('bounds the raw-scan budget and the background build byte budget', async () => {
      for (let i = 0; i < 40; i++) {
        const sid = SID(3000 + i);
        writeSession(
          sid,
          `${textRecord(sid, 'u1', `budget NEEDLE ${i}`)}\n`,
          new Date(Date.UTC(2026, 11, 1, 0, 0, 40 - i)),
        );
      }
      const hits = await search('budget needle', { maxResults: 40 });
      expect(hits).toHaveLength(40);
      const args = spawnArgs[0];
      expect(args[args.indexOf('--max-raw-files') + 1]).toBe('200');
      expect(args[args.indexOf('--max-files') + 1]).toBe('40');

      // A tiny byte budget must leave most files unbuilt rather than overshoot.
      const one = fs.statSync(path.join(chatsDir(), `${SID(3000)}.jsonl`)).size;
      const result = buildCache(['--max-bytes', String(one)]);
      expect(result.built).toBe(1);
      expect(cacheEntries()).toHaveLength(1);
    });

    it('aborts mid-search without creating a cache', async () => {
      seedThreeSessions();
      const controller = new AbortController();
      controller.abort(new DOMException('cancelled', 'AbortError'));
      await expect(
        search('needle', { signal: controller.signal }),
      ).rejects.toThrow();
      expect(cacheEntries()).toEqual([]);
    });

    it('does not let a secondary runtime write into the primary cache', async () => {
      seedThreeSessions();
      buildCache();
      const primaryEntries = cacheEntries();
      const primaryInodes = primaryEntries.map(
        (f) => fs.statSync(path.join(cacheDir(), f)).ino,
      );

      const otherBase = fs.mkdtempSync(path.join(tmpRoot, 'other-'));
      const otherService = new SessionService(cwd, {
        runtimeBaseDir: otherBase,
      });
      type Privates = { getChatsDirForState: (s: 'active') => string };
      const otherChats = (
        otherService as unknown as Privates
      ).getChatsDirForState('active');
      fs.mkdirSync(otherChats, { recursive: true });
      for (const name of fs.readdirSync(chatsDir())) {
        const from = path.join(chatsDir(), name);
        const to = path.join(otherChats, name);
        fs.copyFileSync(from, to);
        const st = fs.statSync(from);
        fs.utimesSync(to, st.atime, st.mtime);
      }
      const otherHits = await otherService.searchSessionContent('needle');
      expect(otherHits.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      const otherDir = sessionSearchTextCacheDir(otherBase, otherChats);
      expect(otherDir).not.toBe(cacheDir());
      expect(cacheEntries()).toEqual(primaryEntries);
      expect(
        primaryEntries.map((f) => fs.statSync(path.join(cacheDir(), f)).ino),
      ).toEqual(primaryInodes);
    });
  },
);
