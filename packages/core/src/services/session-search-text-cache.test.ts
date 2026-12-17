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
import { PassThrough } from 'node:stream';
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
  resetSessionSearchTextCacheForTesting,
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
      // Ensure ambient disable env vars never mask the native track, and zero
      // thresholds so small fixtures exercise the real helper binary.
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
      vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '0');
      resetSessionScannerCacheForTesting();
      // Tests that assert builder scheduling opt back in explicitly so
      // background builds never race synchronous `buildCache()` calls.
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
      vi.useRealTimers();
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
      oversize: number;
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

    const search = async (
      query: string,
      options?: Parameters<SessionService['searchSessionContent']>[1],
    ) => (await service.searchSessionContent(query, options)).hits;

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

    it('answers cold search from legacy matcher, schedules one throttled build, and deduplicates in-flight builds', async () => {
      seedThreeSessions();
      setSessionSearchTextBuildForTesting(true);

      const builderChildren: Array<
        EventEmitter & {
          kill: ReturnType<typeof vi.fn>;
          unref: ReturnType<typeof vi.fn>;
        }
      > = [];
      const realSpawn: SessionSearchSpawn = spawn;
      setSessionSearchSpawnForTesting(((
        cmd: string,
        args: readonly string[],
        opts: Parameters<SessionSearchSpawn>[2],
      ) => {
        spawnArgs.push([...args]);
        if (args[0] === 'build-search-text') {
          const fake = Object.assign(new EventEmitter(), {
            kill: vi.fn(),
            unref: vi.fn(),
            killed: false,
            exitCode: null,
            signalCode: null,
          });
          builderChildren.push(fake);
          return fake as unknown as ReturnType<SessionSearchSpawn>;
        }
        return realSpawn(cmd, args, opts);
      }) as SessionSearchSpawn);

      const cold = await search('needle');
      expect(cold.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(spawnArgs[0][0]).toBe('search-sessions-text');
      expect(builderChildren).toHaveLength(1);
      expect(builderChildren[0].unref).toHaveBeenCalledTimes(1);

      // Inside the 60s throttle window, a second search must not start another build.
      await search('needle');
      expect(builderChildren).toHaveLength(1);

      // Even after the throttle window elapses, an in-flight build still
      // deduplicates concurrent triggers until it settles.
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockReturnValue(Date.now() + 120_000);
      await search('needle');
      expect(builderChildren).toHaveLength(1);

      // Once the in-flight child closes, a new search past the throttle starts
      // the next build.
      builderChildren[0].emit('close', 0, null);
      await search('needle');
      expect(builderChildren).toHaveLength(2);
      builderChildren[1].emit('close', 0, null);
      nowSpy.mockRestore();

      setSessionSearchTextBuildForTesting(false);
      expect(await jsReference('needle')).toEqual(cold);
    });

    it('unrefs the build deadline, kills a stalled build at it, and frees the in-flight slot', async () => {
      seedThreeSessions();
      setSessionSearchTextBuildForTesting(true);

      const builderChildren: Array<
        EventEmitter & {
          kill: ReturnType<typeof vi.fn>;
          unref: ReturnType<typeof vi.fn>;
        }
      > = [];
      const buildSpawnOpts: Array<{
        detached?: boolean;
        stdio?: unknown;
      }> = [];
      const realSpawn: SessionSearchSpawn = spawn;
      setSessionSearchSpawnForTesting(((
        cmd: string,
        args: readonly string[],
        opts: Parameters<SessionSearchSpawn>[2],
      ) => {
        spawnArgs.push([...args]);
        if (args[0] === 'build-search-text') {
          buildSpawnOpts.push(opts as { detached?: boolean });
          const fake = Object.assign(new EventEmitter(), {
            kill: vi.fn(),
            unref: vi.fn(),
            killed: false,
            exitCode: null,
            signalCode: null,
          });
          builderChildren.push(fake);
          return fake as unknown as ReturnType<SessionSearchSpawn>;
        }
        return realSpawn(cmd, args, opts);
      }) as SessionSearchSpawn);

      // Capture the deadline timer instead of waiting on wall clock: the abort
      // must be triggered by the code under test, and the timer's own unref is
      // what keeps a one-shot CLI from being held open by a background build.
      const realSetTimeout = globalThis.setTimeout;
      let fireDeadline: (() => void) | undefined;
      const deadlineUnref = vi.fn();
      const setTimeoutSpy = vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation(((
          handler: TimerHandler,
          timeout?: number,
          ...rest: unknown[]
        ) => {
          const timer = (
            realSetTimeout as unknown as (...a: unknown[]) => NodeJS.Timeout
          )(handler, timeout, ...rest);
          if (timeout === SESSION_SEARCH_TEXT_BUILD_DEADLINE_MS) {
            fireDeadline = handler as () => void;
            const originalUnref = timer.unref.bind(timer);
            deadlineUnref.mockImplementation(() => originalUnref());
            (timer as unknown as { unref: () => void }).unref = deadlineUnref;
          }
          return timer;
        }) as unknown as typeof globalThis.setTimeout);

      try {
        await search('needle');
        expect(builderChildren).toHaveLength(1);
        // Pin the invariant the comment and both design docs state: the builder
        // is unref'd but NOT spawn-detached. Adding `detached: true` to the build
        // spawn would move it into its own process group so Ctrl-C no longer
        // reaches it. stdio stays 'ignore', which is what makes child.unref()
        // sufficient; a live pipe would hold the event loop open regardless.
        expect(buildSpawnOpts).toHaveLength(1);
        expect(buildSpawnOpts[0].detached ?? false).toBe(false);
        expect(buildSpawnOpts[0].stdio).toEqual(['ignore', 'ignore', 'ignore']);
        expect(deadlineUnref).toHaveBeenCalledTimes(1);
        expect(fireDeadline).toBeTypeOf('function');

        // This child never closes on its own, so only the deadline can free the
        // slot. Without release() in the abort listener the cache would never
        // warm again for the lifetime of the process. Do not emit 'close' here:
        // the close listener also releases, which would mask the mutation.
        fireDeadline?.();
        expect(builderChildren[0].kill).toHaveBeenCalledWith('SIGTERM');

        const baseNow = Date.now();
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 120_000);
        try {
          await search('needle');
          expect(builderChildren).toHaveLength(2);
          // A late `close` from the timed-out child must not release the
          // replacement build's in-flight slot.
          builderChildren[0].emit('close', null, 'SIGTERM');
          nowSpy.mockReturnValue(baseNow + 240_000);
          await search('needle');
          expect(builderChildren).toHaveLength(2);
          builderChildren[1].emit('close', 0, null);
        } finally {
          nowSpy.mockRestore();
        }
      } finally {
        setTimeoutSpy.mockRestore();
        setSessionSearchTextBuildForTesting(false);
      }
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
      const exact = new Date(1_700_000_000_000);
      fs.utimesSync(rawPath, exact, exact);
      buildCache();

      // Identity unchanged but bytes no longer contain the needle. TypeScript
      // confirmation must reject the stale offset rather than return a false hit.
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

    it('rebuilds on truncation, inode swap, sub-second mtime change, and same-length prefix rewrite', async () => {
      seedThreeSessions();
      expect(buildCache().built).toBe(3);
      const a = SID(1);
      const b = SID(2);
      const aPath = path.join(chatsDir(), `${a}.jsonl`);
      const bPath = path.join(chatsDir(), `${b}.jsonl`);
      const aOriginal = fs.readFileSync(aPath, 'utf8');
      const bOriginal = fs.readFileSync(bPath, 'utf8');

      // 1. Truncation drops session 2's trailing match and forces a rebuild.
      fs.truncateSync(bPath, Math.floor(bOriginal.length / 2));
      const truncBuild = buildCache();
      expect(truncBuild.built).toBe(1);
      expect((await search('needle')).map((h) => h.sessionId)).toEqual([a]);
      fs.writeFileSync(bPath, bOriginal);
      const bTime = new Date('2026-12-02T00:00:00Z');
      fs.utimesSync(bPath, bTime, bTime);
      expect(buildCache().built).toBe(1);

      // 2. Inode swap keeping the EXACT same byte size and exact same
      // nanosecond mtime (different content): pins the `h.ino == i` guard.
      const exactMs = Date.UTC(2026, 11, 4, 0, 0, 0);
      const exactTs = new Date(exactMs);
      fs.utimesSync(aPath, exactTs, exactTs);
      expect(buildCache().built).toBe(1);
      const sameLenNoNeedle = aOriginal.replace(
        'hello NEEDLE world',
        'hello ABSENT world',
      );
      expect(Buffer.byteLength(sameLenNoNeedle)).toBe(
        Buffer.byteLength(aOriginal),
      );
      const swapTmp = `${aPath}.swap`;
      fs.writeFileSync(swapTmp, sameLenNoNeedle, 'utf8');
      fs.utimesSync(swapTmp, exactTs, exactTs);
      fs.renameSync(swapTmp, aPath);
      expect((await search('needle')).map((h) => h.sessionId)).toEqual([b]);
      expect(buildCache().built).toBe(1);

      // 3. Same dev, same inode, same byte length, same mtime seconds — only
      // sub-second nanoseconds change: pins the `mtime_nanos` guard.
      const subSecTs = new Date(exactMs + 250);
      fs.writeFileSync(aPath, aOriginal, 'utf8');
      fs.utimesSync(aPath, subSecTs, subSecTs);
      expect((await search('needle')).map((h) => h.sessionId)).toEqual([a, b]);
      expect(buildCache().built).toBe(1);

      // 4. Same-length in-place prefix rewrite + growth: `ends_with_line_break`
      // at cachedSize is TRUE, so ONLY the SHA-256 prefix hash rejects Append
      // and forces a full rebuild (`extracted === newSize`).
      const beforeRewriteSize = fs.statSync(aPath).size;
      const appendedLine = `${textRecord(a, 'u9', 'fresh NEEDLE line')}\n`;
      const forgedBody = sameLenNoNeedle + appendedLine;
      expect(Buffer.byteLength(sameLenNoNeedle)).toBe(beforeRewriteSize);
      fs.writeFileSync(aPath, forgedBody, 'utf8');
      fs.utimesSync(
        aPath,
        new Date(subSecTs.getTime() + 5000),
        new Date(subSecTs.getTime() + 5000),
      );
      const forgedBuild = buildCache();
      expect(forgedBuild.built).toBe(1);
      expect(forgedBuild.extracted).toBe(Buffer.byteLength(forgedBody));
      const hits = await search('needle');
      expect(hits.map((h) => h.sessionId)).toEqual([a, b]);
      expect(hits[0].snippet).toContain('fresh NEEDLE line');
      expect(await jsReference('needle')).toEqual(hits);
    });

    it('recovers and repairs a corrupt sidecar and never writes through a planted symlink', async () => {
      seedThreeSessions();
      buildCache();
      const victim = path.join(cacheDir(), `${SID(2)}.qst`);
      const corruptBytes = Buffer.from(fs.readFileSync(victim));
      corruptBytes[Math.floor(corruptBytes.length / 2)] ^= 0xff;
      fs.writeFileSync(victim, corruptBytes);

      const repaired = buildCache();
      expect(repaired.built).toBe(1);
      expect(fs.readFileSync(victim).equals(corruptBytes)).toBe(false);
      // Confirm the repaired sidecar is actually valid and hit on warm search.
      const repairedIno = fs.statSync(victim).ino;
      expect((await search('needle')).map((h) => h.sessionId)).toEqual([
        SID(1),
        SID(2),
      ]);
      expect(fs.statSync(victim).ino).toBe(repairedIno);

      const transcript = path.join(chatsDir(), `${SID(1)}.jsonl`);
      const transcriptBefore = fs.readFileSync(transcript);
      const planted = path.join(cacheDir(), `${SID(1)}.qst`);
      fs.rmSync(planted);
      fs.symlinkSync(transcript, planted);
      expect(buildCache().built).toBe(1);
      expect((await search('needle')).map((h) => h.sessionId)).toEqual([
        SID(1),
        SID(2),
      ]);
      expect(fs.readFileSync(transcript)).toEqual(transcriptBefore);
      expect(fs.lstatSync(planted).isSymbolicLink()).toBe(false);
    });

    it('matches the JavaScript reader on CJK, sigma, Kelvin sign, displayText and hookContext', async () => {
      const s = SID(7);
      const hookBody = 'hook secret NEEDLE';
      const lines = [
        textRecord(s, 'u1', '中文搜索 needle 混合'),
        textRecord(s, 'u2', 'ΣΤΟς final sigma'),
        // Actual Unicode KELVIN SIGN U+212A (folds to 'k').
        textRecord(s, 'u3', 'İstanbul Kelvin \u212A'),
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
        'kelvin \u212a',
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

    it('resumes bounded builds across invocations until coverage passes the legacy 200-file ceiling', async () => {
      const total = 250;
      const targetIndex = 230;
      let sampleSize = 0;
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
        sampleSize = Math.max(sampleSize, Buffer.byteLength(body));
      }

      // Cold: raw-scan budget is 200, so rank 230 is not reached yet.
      expect(await search('deep needle')).toEqual([]);

      // Multi-round bounded builds (each budget fits ~100 files, NOT all 250):
      // pins R1-1 — already-current files consume zero budget so subsequent
      // builds continue where the previous budget stopped.
      const budget = sampleSize * 100;
      const r1 = buildCache(['--max-bytes', String(budget)]);
      expect(r1.built).toBeGreaterThanOrEqual(80);
      expect(r1.built).toBeLessThan(total);
      const r2 = buildCache(['--max-bytes', String(budget)]);
      expect(r2.built).toBeGreaterThanOrEqual(80);
      const r3 = buildCache(['--max-bytes', String(budget)]);
      expect(r1.built + r2.built + r3.built).toBe(total);
      expect(buildCache(['--max-bytes', String(budget)]).built).toBe(0);

      // Warm: cached files cost no raw budget, so rank 230 is now found.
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

    it('disables only search-sessions-text on exit code 2 without retiring legacy search-sessions', async () => {
      seedThreeSessions();
      setSessionSearchTextBuildForTesting(true);
      const realSpawn: SessionSearchSpawn = spawn;
      setSessionSearchSpawnForTesting(((
        cmd: string,
        args: readonly string[],
        opts: Parameters<SessionSearchSpawn>[2],
      ) => {
        spawnArgs.push([...args]);
        if (args[0] === 'search-sessions-text') {
          // Simulate an older helper binary that rejects the new subcommand with exit 2.
          const fake = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: vi.fn(),
            unref: vi.fn(),
            killed: false,
            exitCode: 2,
            signalCode: null,
          });
          queueMicrotask(() => {
            fake.stdout.end();
            fake.emit('close', 2, null);
          });
          return fake as unknown as ReturnType<SessionSearchSpawn>;
        }
        return realSpawn(cmd, args, opts);
      }) as SessionSearchSpawn);

      const first = await search('needle');
      expect(first.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(spawnArgs.map((a) => a[0])).toEqual([
        'search-sessions-text',
        'search-sessions',
      ]);

      // Second search must go straight to legacy search-sessions (NOT JS
      // fallback, NOT search-sessions-text, and NO build-search-text).
      spawnArgs = [];
      const second = await search('needle');
      expect(second.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      expect(spawnArgs.map((a) => a[0])).toEqual(['search-sessions']);
    });

    it('falls straight through to JS on a non-exit-2 text failure without spawning legacy search-sessions twice', async () => {
      seedThreeSessions();
      setSessionSearchSpawnForTesting(((
        _cmd: string,
        args: readonly string[],
      ) => {
        spawnArgs.push([...args]);
        const fake = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: vi.fn(),
          unref: vi.fn(),
          killed: false,
          exitCode: 1,
          signalCode: null,
        });
        queueMicrotask(() => {
          fake.stdout.end();
          fake.emit('close', 1, null);
        });
        return fake as unknown as ReturnType<SessionSearchSpawn>;
      }) as SessionSearchSpawn);

      const hits = await search('needle');
      expect(hits.map((h) => h.sessionId)).toEqual([SID(1), SID(2)]);
      // Must spawn ONLY once (`search-sessions-text`), never double-spawning
      // legacy `search-sessions` on the same request.
      expect(spawnArgs.map((a) => a[0])).toEqual(['search-sessions-text']);
    });

    it('bounds raw-scan slots and build byte budget and reports single-file oversize', async () => {
      for (let i = 0; i < 40; i++) {
        const sid = SID(3000 + i);
        writeSession(
          sid,
          `${textRecord(sid, 'u1', `budget NEEDLE ${String(i).padStart(2, '0')}`)}\n`,
          new Date(Date.UTC(2026, 11, 1, 0, 0, 40 - i)),
        );
      }
      const hits = await search('budget needle', { maxResults: 40 });
      expect(hits).toHaveLength(40);
      const args = spawnArgs[0];
      expect(args[args.indexOf('--max-raw-files') + 1]).toBe('200');
      expect(args[args.indexOf('--max-files') + 1]).toBe('40');

      // Budget equal to 1 file builds 1 on run 1 and 1 more on run 2 (R1-1).
      const one = fs.statSync(path.join(chatsDir(), `${SID(3000)}.jsonl`)).size;
      const r1 = buildCache(['--max-bytes', String(one)]);
      expect(r1.built).toBe(1);
      expect(r1.oversize).toBe(0);
      const r2 = buildCache(['--max-bytes', String(one)]);
      expect(r2.built).toBe(1);
      expect(cacheEntries()).toHaveLength(2);

      // Budget strictly smaller than a single file reports oversize (R1-7).
      const tiny = buildCache(['--max-bytes', String(one - 1)]);
      expect(tiny.built).toBe(0);
      expect(tiny.oversize).toBe(38);
    });

    it('cancels an in-flight search cleanly on AbortSignal without scheduling a build', async () => {
      seedThreeSessions();
      setSessionSearchTextBuildForTesting(true);
      const controller = new AbortController();
      let killed = false;
      const realSpawn: SessionSearchSpawn = spawn;

      setSessionSearchSpawnForTesting(((
        cmd: string,
        args: readonly string[],
        opts: Parameters<SessionSearchSpawn>[2],
      ) => {
        spawnArgs.push([...args]);
        if (args[0] === 'search-sessions-text') {
          const stdout = new PassThrough();
          const fake = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout,
            stderr: new PassThrough(),
            kill: vi.fn(() => {
              killed = true;
              stdout.end();
              fake.emit('close', null, 'SIGTERM');
              return true;
            }),
            unref: vi.fn(),
            killed: false,
            exitCode: null,
            signalCode: null,
          });
          // Emit header, then abort while the search stream is actively in flight.
          queueMicrotask(() => {
            stdout.write('{"version":1,"type":"header"}\n');
            setTimeout(() => {
              controller.abort(new DOMException('cancelled', 'AbortError'));
            }, 5);
          });
          return fake as unknown as ReturnType<SessionSearchSpawn>;
        }
        return realSpawn(cmd, args, opts);
      }) as SessionSearchSpawn);

      await expect(
        search('needle', { signal: controller.signal }),
      ).rejects.toThrow();
      expect(killed).toBe(true);
      expect(spawnArgs.some((a) => a[0] === 'build-search-text')).toBe(false);
      expect(cacheEntries()).toEqual([]);
    });

    it('forwards bounded threads and per-hit streaming on the projection-cache path', async () => {
      seedThreeSessions();
      buildCache();
      const streamed: string[] = [];
      const hits = await search('needle', {
        threads: 4,
        onHit: (hit) => streamed.push(hit.sessionId),
      });
      // The cache arm must carry the same bounded-worker and streaming
      // contract as the raw arm; dropping either silently disables progress
      // visibility and bounded disk parallelism for warm searches.
      expect(spawnArgs[0][0]).toBe('search-sessions-text');
      const threadsIdx = spawnArgs[0].indexOf('--threads');
      expect(threadsIdx).toBeGreaterThan(-1);
      expect(spawnArgs[0][threadsIdx + 1]).toBe('4');
      expect(streamed.length).toBeGreaterThan(0);
      expect(streamed).toEqual(hits.map((h) => h.sessionId));
    });
  },
);
