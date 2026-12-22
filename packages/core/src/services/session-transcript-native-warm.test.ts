/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeSessionTranscriptCursor,
  flushPersistedTranscriptIndexWrites,
  getSessionTranscriptIndexCacheStatsForTest,
  getSessionTranscriptPersistedIndexCacheDirForTest,
  getSessionTranscriptPersistedIndexCachePathForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  setSessionTranscriptAvailableHeapBudgetForTest,
  setSessionTranscriptCooperativeReadBudgetForTest,
  setSessionTranscriptIndexBuildCompleteHookForTest,
  setSessionTranscriptIndexBuildModeHookForTest,
  setSessionTranscriptIndexCacheMaxBytesForTest,
  setSessionTranscriptIndexCacheOversizedMaxBytesForTest,
  setSessionTranscriptMaxIndexEstimateBytesForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  type TranscriptIndexBuildModeEvent,
} from './session-transcript-reader.js';
import {
  isRustTranscriptSelectDisabled,
  setNativeTranscriptSelectModeHookForTest,
  type NativeTranscriptSelectModeEvent,
} from './session-transcript-native-select.js';
import {
  flushColdNativeIndexWarmsForTest,
  hasColdNativeSelectAccess,
  noteColdNativeAdmissionRefusal,
  noteColdNativeIndexRefusal,
  noteColdNativeRestoreAndWarm,
  noteColdNativeSelectAccess,
  resetColdNativeSelectWarmStateForTest,
  scheduleColdNativeIndexWarm,
} from './session-transcript-native-warm.js';
import { SessionTranscriptTooLargeError } from './session-transcript-limits.js';
import { resolveSessionScanner } from './session-scanner.js';

function makeTranscriptLines(sessionId: string, count: number): string[] {
  const lines: string[] = [];
  let parent: string | null = null;
  for (let i = 0; i < count; i += 1) {
    const uuid = `r-${String(i).padStart(4, '0')}`;
    const isUser = i % 2 === 0;
    lines.push(
      JSON.stringify({
        uuid,
        parentUuid: parent,
        sessionId,
        timestamp: `2026-06-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        type: isUser ? 'user' : 'assistant',
        message: {
          role: isUser ? 'user' : 'model',
          parts: [
            { text: `${isUser ? 'prompt' : 'reply'}-${i} ${'x'.repeat(256)}` },
          ],
        },
      }),
    );
    parent = uuid;
  }
  return lines;
}

describe('session-transcript-native-warm scheduler', () => {
  afterEach(() => {
    resetColdNativeSelectWarmStateForTest();
  });

  it('tracks cold native select access by file identity and expires after ttl', () => {
    const idA = { dev: 1, ino: 100 };
    const idB = { dev: 1, ino: 101 };
    expect(hasColdNativeSelectAccess('/tmp/a.jsonl', idA, 1000)).toBe(false);

    noteColdNativeSelectAccess('/tmp/a.jsonl', idA, 5000, 1000);
    expect(hasColdNativeSelectAccess('/tmp/a.jsonl', idA, 1000)).toBe(true);
    expect(hasColdNativeSelectAccess('/tmp/a.jsonl', idA, 5999)).toBe(true);
    expect(hasColdNativeSelectAccess('/tmp/a.jsonl', idB, 1000)).toBe(false);
    expect(hasColdNativeSelectAccess('/tmp/a.jsonl', idA, 6000)).toBe(false);
  });

  it('stops diverting reads from native select once an index build was refused', () => {
    const id = { dev: 1, ino: 200 };
    const file = '/tmp/refused.jsonl';
    const refused = new SessionTranscriptTooLargeError('refused', 4096, 1024, {
      dimension: 'index',
      measuredBytes: 2048,
    });
    noteColdNativeSelectAccess(file, id, 5000, 1000);
    expect(hasColdNativeSelectAccess(file, id, 1500)).toBe(true);

    noteColdNativeIndexRefusal(new Error('unrelated'), file, id);
    expect(hasColdNativeSelectAccess(file, id, 1500)).toBe(true);

    noteColdNativeIndexRefusal(refused, file, id);
    expect(hasColdNativeSelectAccess(file, id, 1500)).toBe(false);

    noteColdNativeSelectAccess(file, id, 5000, 1500);
    expect(hasColdNativeSelectAccess(file, id, 1600)).toBe(false);

    resetColdNativeSelectWarmStateForTest();
    noteColdNativeSelectAccess(file, id, 5000, 1000);
    expect(hasColdNativeSelectAccess(file, id, 1500)).toBe(true);
  });

  it('suppresses diversion permanently for oversized admission refusal and temporarily for class-full refusal', async () => {
    const idPerm = { dev: 1, ino: 201 };
    const filePerm = '/tmp/admission-oversized.jsonl';
    noteColdNativeSelectAccess(filePerm, idPerm, 5000, 1000);
    noteColdNativeAdmissionRefusal(filePerm, idPerm, { permanent: true });
    expect(hasColdNativeSelectAccess(filePerm, idPerm, 1500)).toBe(false);
    noteColdNativeSelectAccess(filePerm, idPerm, 5000, 1500);
    expect(hasColdNativeSelectAccess(filePerm, idPerm, 1600)).toBe(false);

    let warmed = 0;
    noteColdNativeRestoreAndWarm(
      {
        filePath: filePerm,
        fileIdentity: idPerm,
        snapshotSize: 4096,
        lastUpdated: '2026-06-01T00:00:00.000Z',
        allowPersistedIndexCache: false,
      },
      5000,
      async () => {
        warmed += 1;
      },
    );
    await flushColdNativeIndexWarmsForTest();
    expect(warmed).toBe(0);

    const idTemp = { dev: 1, ino: 202 };
    const fileTemp = '/tmp/admission-class-full.jsonl';
    noteColdNativeSelectAccess(fileTemp, idTemp, 5000, 1000);
    noteColdNativeAdmissionRefusal(fileTemp, idTemp, {
      permanent: false,
      ttlMs: 3000,
      now: 1500,
    });
    expect(hasColdNativeSelectAccess(fileTemp, idTemp, 2000)).toBe(false);
    noteColdNativeSelectAccess(fileTemp, idTemp, 5000, 2000);
    expect(hasColdNativeSelectAccess(fileTemp, idTemp, 4499)).toBe(false);
    // Once the class-full cooldown expires, the session can arm diversion again.
    expect(hasColdNativeSelectAccess(fileTemp, idTemp, 4500)).toBe(true);
  });

  it('serializes background warms to one active task at a time', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const completed: string[] = [];

    for (const name of ['a', 'b', 'c']) {
      scheduleColdNativeIndexWarm({
        filePath: `/tmp/${name}.jsonl`,
        fileIdentity: { dev: 1, ino: name.charCodeAt(0) },
        snapshotSize: 4096,
        lastUpdated: '2026-06-01T00:00:00.000Z',
        runtimeBaseDir: '/tmp/runtime',
        allowPersistedIndexCache: true,
        run: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          completed.push(name);
          inFlight -= 1;
        },
      });
    }

    await flushColdNativeIndexWarmsForTest();
    expect(maxInFlight).toBe(1);
    expect(completed).toEqual(['a', 'b', 'c']);
  });

  it('aborts an active warm when a newer snapshot arrives for the same file', async () => {
    let firstAborted = false;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];

    scheduleColdNativeIndexWarm({
      filePath: '/tmp/same.jsonl',
      fileIdentity: { dev: 1, ino: 10 },
      snapshotSize: 1000,
      lastUpdated: '2026-06-01T00:00:00.000Z',
      runtimeBaseDir: '/tmp/runtime',
      allowPersistedIndexCache: true,
      run: async (signal) => {
        order.push('first:start');
        releaseFirst();
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              firstAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        order.push('first:end');
      },
    });

    await firstStarted;

    scheduleColdNativeIndexWarm({
      filePath: '/tmp/same.jsonl',
      fileIdentity: { dev: 1, ino: 10 },
      snapshotSize: 2000,
      lastUpdated: '2026-06-01T00:00:01.000Z',
      runtimeBaseDir: '/tmp/runtime',
      allowPersistedIndexCache: true,
      run: async () => {
        order.push('second:run');
      },
    });

    await flushColdNativeIndexWarmsForTest();
    expect(firstAborted).toBe(true);
    expect(order).toEqual(['first:start', 'first:end', 'second:run']);
  });

  it('cancels queued warms and aborts active warm on reset', async () => {
    let activeAborted = false;
    let queuedRan = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    scheduleColdNativeIndexWarm({
      filePath: '/tmp/active.jsonl',
      fileIdentity: { dev: 1, ino: 20 },
      snapshotSize: 1000,
      lastUpdated: '2026-06-01T00:00:00.000Z',
      runtimeBaseDir: '/tmp/runtime',
      allowPersistedIndexCache: true,
      run: async (signal) => {
        markStarted();
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              activeAborted = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    });
    scheduleColdNativeIndexWarm({
      filePath: '/tmp/queued.jsonl',
      fileIdentity: { dev: 1, ino: 21 },
      snapshotSize: 1000,
      lastUpdated: '2026-06-01T00:00:00.000Z',
      runtimeBaseDir: '/tmp/runtime',
      allowPersistedIndexCache: true,
      run: async () => {
        queuedRan = true;
      },
    });

    await started;
    resetColdNativeSelectWarmStateForTest();
    await flushColdNativeIndexWarmsForTest();

    expect(activeAborted).toBe(true);
    expect(queuedRan).toBe(false);
  });
});

describe.skipIf(!resolveSessionScanner() || isRustTranscriptSelectDisabled())(
  'SessionTranscriptReader native select index caching (#21840)',
  () => {
    let tmpRoot: string;
    let workspaceDir: string;
    let runtimeDir: string;
    let reader: SessionTranscriptReader;

    beforeEach(async () => {
      resetSessionTranscriptIndexCacheForTest();
      tmpRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-native-warm-21840-'),
      );
      workspaceDir = path.join(tmpRoot, 'ws');
      runtimeDir = path.join(tmpRoot, 'runtime');
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(runtimeDir, { recursive: true });
      reader = new SessionTranscriptReader(workspaceDir, undefined, runtimeDir);
      vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
      setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);
    });

    afterEach(async () => {
      setNativeTranscriptSelectModeHookForTest(undefined);
      setSessionTranscriptIndexBuildModeHookForTest(undefined);
      vi.unstubAllEnvs();
      resetSessionTranscriptIndexCacheForTest();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    async function writeTranscript(
      sessionId: string,
      lines: readonly string[],
    ): Promise<string> {
      const filePath = reader.getSessionFilePath(sessionId);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
      return filePath;
    }

    it('warms indexCache and persists .v4.json after cold readRestoreProjection so subsequent readPage calls skip cold native scans', async () => {
      const sid = '21840000-0000-4000-8000-000000000001';
      const filePath = await writeTranscript(sid, makeTranscriptLines(sid, 40));

      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));

      const restore = await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      expect(restore?.replay?.records).toHaveLength(6);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ op: 'restore', mode: 'rust' });

      await flushColdNativeIndexWarmsForTest();
      await flushPersistedTranscriptIndexWrites();

      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
      const cachePath = getSessionTranscriptPersistedIndexCachePathForTest(
        runtimeDir,
        filePath,
      );
      await expect(fs.stat(cachePath)).resolves.toBeDefined();

      events.length = 0;
      let page = await reader.readPage(sid, {
        beforeRecordId: restore!.replay!.anchorRecordId,
        limit: 6,
      });
      expect(page.records).toHaveLength(6);
      for (let i = 0; i < 4; i += 1) {
        const cursor = encodeSessionTranscriptCursor(
          page.nextCursorState!,
          workspaceDir,
        );
        page = await reader.readPage(sid, { cursor, limit: 6 });
        expect(page.records).toHaveLength(6);
      }

      expect(events).toEqual([]);
    });

    it('advertises the active build and releases its marker even if indexing fails', async () => {
      const sid = '21840000-0000-4000-8000-000000000099';
      await writeTranscript(sid, makeTranscriptLines(sid, 40));
      const cacheDir =
        getSessionTranscriptPersistedIndexCacheDirForTest(runtimeDir);
      const markers = async () =>
        (await fs.readdir(cacheDir)).filter((name) =>
          name.endsWith('.warm.lock'),
        );
      let active: string[] = [];
      setSessionTranscriptIndexBuildCompleteHookForTest(async () => {
        active = await markers();
        throw new Error('simulated build failure');
      });
      await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      await flushColdNativeIndexWarmsForTest();
      expect(active).toHaveLength(1);
      expect(active[0]).not.toContain(sid);
      expect(await markers()).toEqual([]);
    });

    it('never repeats cold native page scans when readPage runs immediately after cold readRestoreProjection', async () => {
      const sid = '21840000-0000-4000-8000-000000000002';
      const filePath = await writeTranscript(sid, makeTranscriptLines(sid, 30));

      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));

      const restore = await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      expect(events.map((e) => `${e.op}:${e.mode}`)).toEqual(['restore:rust']);

      // Call readPage immediately without waiting for the background warm timer.
      let page = await reader.readPage(sid, {
        beforeRecordId: restore!.replay!.anchorRecordId,
        limit: 6,
      });
      expect(page.records).toHaveLength(6);
      for (let i = 0; i < 2; i += 1) {
        const cursor = encodeSessionTranscriptCursor(
          page.nextCursorState!,
          workspaceDir,
        );
        page = await reader.readPage(sid, { cursor, limit: 6 });
        expect(page.records).toHaveLength(6);
      }

      await flushColdNativeIndexWarmsForTest();
      await flushPersistedTranscriptIndexWrites();

      expect(events.map((e) => `${e.op}:${e.mode}`)).toEqual(['restore:rust']);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
      await expect(
        fs.stat(
          getSessionTranscriptPersistedIndexCachePathForTest(
            runtimeDir,
            filePath,
          ),
        ),
      ).resolves.toBeDefined();
    });

    it('keeps a single cold readPage index-free, then caches on the second readPage for subsequent pages', async () => {
      const sid = '21840000-0000-4000-8000-000000000003';
      const filePath = await writeTranscript(sid, makeTranscriptLines(sid, 30));
      const cachePath = getSessionTranscriptPersistedIndexCachePathForTest(
        runtimeDir,
        filePath,
      );

      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));

      const page1 = await reader.readPage(sid, {
        direction: 'backward',
        limit: 6,
      });
      expect(page1.records).toHaveLength(6);
      expect(events.map((e) => `${e.op}:${e.mode}`)).toEqual(['page:rust']);
      expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
        entries: 0,
        byteSize: 0,
      });
      await expect(fs.stat(cachePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      const page2 = await reader.readPage(sid, {
        cursor: encodeSessionTranscriptCursor(
          page1.nextCursorState!,
          workspaceDir,
        ),
        limit: 6,
      });
      expect(page2.records).toHaveLength(6);
      await flushPersistedTranscriptIndexWrites();
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
      await expect(fs.stat(cachePath)).resolves.toBeDefined();

      const page3 = await reader.readPage(sid, {
        cursor: encodeSessionTranscriptCursor(
          page2.nextCursorState!,
          workspaceDir,
        ),
        limit: 6,
      });
      expect(page3.records).toHaveLength(6);
      expect(events.map((e) => `${e.op}:${e.mode}`)).toEqual(['page:rust']);
    });

    it('respects allowPersistedIndexCache=false during background warm', async () => {
      const sid = '21840000-0000-4000-8000-000000000004';
      const untrustedReader = new SessionTranscriptReader(
        workspaceDir,
        undefined,
        runtimeDir,
        { allowPersistedIndexCache: false },
      );
      const filePath = await writeTranscript(sid, makeTranscriptLines(sid, 20));
      const cachePath = getSessionTranscriptPersistedIndexCachePathForTest(
        runtimeDir,
        filePath,
      );

      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));

      await untrustedReader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      await flushColdNativeIndexWarmsForTest();
      await flushPersistedTranscriptIndexWrites();

      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
      await expect(fs.stat(cachePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      events.length = 0;
      const page = await untrustedReader.readPage(sid, {
        direction: 'backward',
        limit: 6,
      });
      expect(page.records).toHaveLength(6);
      expect(events).toEqual([]);
    });

    it('incrementally extends the warmed index after a new record is appended', async () => {
      const sid = '21840000-0000-4000-8000-000000000005';
      const filePath = await writeTranscript(sid, makeTranscriptLines(sid, 20));

      await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      await flushColdNativeIndexWarmsForTest();

      const buildModes: TranscriptIndexBuildModeEvent[] = [];
      const nativeEvents: NativeTranscriptSelectModeEvent[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((e) => buildModes.push(e));
      setNativeTranscriptSelectModeHookForTest((e) => nativeEvents.push(e));

      await fs.appendFile(
        filePath,
        `${JSON.stringify({
          uuid: 'r-appended',
          parentUuid: 'r-0019',
          sessionId: sid,
          timestamp: '2026-06-01T01:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'new message' }] },
        })}\n`,
        'utf8',
      );

      const page = await reader.readPage(sid, {
        direction: 'backward',
        limit: 4,
      });
      expect(page.records.at(-1)?.uuid).toBe('r-appended');
      expect(nativeEvents).toEqual([]);
      expect(buildModes).toEqual([
        expect.objectContaining({
          filePath,
          mode: 'incremental',
        }),
      ]);
    });

    it('resumes native paging after an appended index exceeds the cache budget', async () => {
      const sid = '21840000-0000-4000-8000-000000000017';
      const lines = makeTranscriptLines(sid, 64);
      const filePath = await writeTranscript(sid, lines.slice(0, 24));
      await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      await flushColdNativeIndexWarmsForTest();
      const { byteSize } = getSessionTranscriptIndexCacheStatsForTest();
      setSessionTranscriptIndexCacheMaxBytesForTest(byteSize);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(byteSize);
      await fs.appendFile(filePath, lines.slice(24).join('\n') + '\n');

      const builds: TranscriptIndexBuildModeEvent[] = [];
      const selects: NativeTranscriptSelectModeEvent[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((e) => builds.push(e));
      setNativeTranscriptSelectModeHookForTest((e) => selects.push(e));

      const page = await reader.readPage(sid, {
        direction: 'backward',
        limit: 6,
      });
      const next = await reader.readPage(sid, {
        cursor: encodeSessionTranscriptCursor(
          page.nextCursorState!,
          workspaceDir,
        ),
        limit: 6,
      });
      expect(next.records.at(-1)?.uuid).toBe('r-0057');
      expect(builds.map((e) => e.mode)).toEqual(['incremental']);
      expect(selects).toHaveLength(1);
    });

    it('caches repeated pages again after transient heap pressure clears', async () => {
      const sid = '21840000-0000-4000-8000-000000000009';
      await writeTranscript(sid, makeTranscriptLines(sid, 30));
      await reader.readPage(sid, { limit: 6 });

      setSessionTranscriptAvailableHeapBudgetForTest(1024);
      await expect(reader.readPage(sid, { limit: 6 })).rejects.toMatchObject({
        dimension: 'index',
        retryable: true,
      });

      setSessionTranscriptAvailableHeapBudgetForTest(undefined);
      await reader.readPage(sid, { limit: 6 });
      await reader.readPage(sid, { limit: 6 });
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
    });

    it('keeps serving repeated cold page reads when the index build exceeds its hard budget', async () => {
      const sid = '21840000-0000-4000-8000-000000000006';
      await writeTranscript(sid, makeTranscriptLines(sid, 30));

      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));
      setSessionTranscriptMaxIndexEstimateBytesForTest(1024);

      const page1 = await reader.readPage(sid, {
        direction: 'backward',
        limit: 6,
      });
      expect(page1.records).toHaveLength(6);
      const page2 = await reader.readPage(sid, {
        cursor: encodeSessionTranscriptCursor(
          page1.nextCursorState!,
          workspaceDir,
        ),
        limit: 6,
      });
      expect(page2.records).toHaveLength(6);
      const page3 = await reader.readPage(sid, {
        cursor: encodeSessionTranscriptCursor(
          page2.nextCursorState!,
          workspaceDir,
        ),
        limit: 6,
      });
      expect(page3.records).toHaveLength(6);

      expect(events.map((e) => e.op)).toEqual(['page', 'page', 'page']);
      expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
        entries: 0,
        byteSize: 0,
      });
    });

    it('keeps native paging available after a background warm is refused by the index budget', async () => {
      const sid = '21840000-0000-4000-8000-000000000007';
      await writeTranscript(sid, makeTranscriptLines(sid, 30));

      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));
      setSessionTranscriptMaxIndexEstimateBytesForTest(1024);

      const restore = await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      expect(restore?.replay?.records).toHaveLength(6);
      await flushColdNativeIndexWarmsForTest();

      const page = await reader.readPage(sid, {
        direction: 'backward',
        limit: 6,
      });
      expect(page.records).toHaveLength(6);

      expect(events.map((e) => e.op)).toEqual(['restore', 'page']);
      expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
        entries: 0,
        byteSize: 0,
      });
    });

    it('recovers readPage natively when a joined pending warm for a refused identity exceeds the hard budget', async () => {
      const sid = '21840000-0000-4000-8000-000000000012';
      const filePath = await writeTranscript(sid, makeTranscriptLines(sid, 80));
      setSessionTranscriptMaxIndexEstimateBytesForTest(4096);

      const first = await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      expect(first?.replay?.records).toHaveLength(6);
      await flushColdNativeIndexWarmsForTest();

      const stats = await fs.stat(filePath);
      const identity = { dev: stats.dev, ino: stats.ino };
      expect(hasColdNativeSelectAccess(filePath, identity)).toBe(false);

      let releaseBuild!: () => void;
      const buildGate = new Promise<void>((resolve) => {
        releaseBuild = resolve;
      });
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      setSessionTranscriptCooperativeReadBudgetForTest(1, 0, async () => {
        markStarted();
        await buildGate;
      });

      let warmError: unknown;
      scheduleColdNativeIndexWarm({
        filePath,
        fileIdentity: identity,
        snapshotSize: stats.size,
        lastUpdated: new Date(stats.mtimeMs).toISOString(),
        allowPersistedIndexCache: false,
        run: async (signal) => {
          try {
            await reader.readPage(sid, {
              validateFirstRecord: () => true,
              limit: 6,
              signal,
            });
          } catch (error) {
            warmError = error;
            throw error;
          }
        },
      });

      await Promise.race([
        started,
        new Promise<void>((resolve) => setTimeout(resolve, 5000)),
      ]);
      const pagePromise = reader.readPage(sid, {
        direction: 'backward',
        limit: 6,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      releaseBuild();
      const page = await pagePromise;
      await flushColdNativeIndexWarmsForTest();

      expect(warmError).toBeInstanceOf(SessionTranscriptTooLargeError);
      expect(page.records).toHaveLength(6);
    });

    it('recovers a diverted restore natively after a cold page read when the index exceeds its hard budget', async () => {
      const sid = '21840000-0000-4000-8000-000000000009';
      const filePath = await writeTranscript(sid, makeTranscriptLines(sid, 30));
      const stats = await fs.stat(filePath);
      const identity = { dev: stats.dev, ino: stats.ino };

      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));
      setSessionTranscriptMaxIndexEstimateBytesForTest(1024);

      const page = await reader.readPage(sid, {
        direction: 'backward',
        limit: 6,
      });
      expect(page.records).toHaveLength(6);
      expect(hasColdNativeSelectAccess(filePath, identity)).toBe(true);

      // Diverted by the cold page access marker: index build exceeds hard
      // budget, clears the marker, and falls back once to native restore.
      const restore = await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      expect(restore?.replay?.records).toHaveLength(6);
      expect(hasColdNativeSelectAccess(filePath, identity)).toBe(false);

      // A second restore also succeeds cleanly without pinning or caching.
      const restore2 = await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      expect(restore2?.replay?.records).toHaveLength(6);
      await flushColdNativeIndexWarmsForTest();

      expect(events.map((e) => e.op)).toEqual(['page', 'restore', 'restore']);
      expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
        entries: 0,
        byteSize: 0,
      });
    });

    it('recovers a restore that joins an in-flight warm refused by the index hard budget', async () => {
      const sid = '21840000-0000-4000-8000-000000000010';
      await writeTranscript(sid, makeTranscriptLines(sid, 30));

      const events: NativeTranscriptSelectModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => events.push(e));
      setSessionTranscriptMaxIndexEstimateBytesForTest(1024);

      const first = await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      expect(first?.replay?.records).toHaveLength(6);

      // Immediately start a second restore before flushing the background warm
      // so it joins the pending warm entry that exceeds the hard budget.
      const second = await reader.readRestoreProjection(sid, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      expect(second?.replay?.records).toHaveLength(6);
      await flushColdNativeIndexWarmsForTest();

      expect(events.map((e) => e.op)).toEqual(['restore', 'restore']);
      expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
        entries: 0,
        byteSize: 0,
      });
    });

    it('unpins a diverted read from the index path once the build was refused', async () => {
      const sid = '21840000-0000-4000-8000-000000000008';
      const filePath = await writeTranscript(sid, makeTranscriptLines(sid, 30));
      const stats = await fs.stat(filePath);
      const identity = { dev: stats.dev, ino: stats.ino };
      noteColdNativeSelectAccess(filePath, identity, 5 * 60 * 1000);
      expect(hasColdNativeSelectAccess(filePath, identity)).toBe(true);
      setSessionTranscriptMaxIndexEstimateBytesForTest(1024);

      // Served natively where the helper runs and refused where it does not;
      // either way the read must not stay pinned to an index it cannot build.
      await reader.readPage(sid, { limit: 6 }).catch(() => undefined);

      expect(hasColdNativeSelectAccess(filePath, identity)).toBe(false);
    });

    it('stops diverting and skips persisting .v4.json when memory cache admission rejects an oversized index', async () => {
      const sidTrusted = '21840000-0000-4000-8000-000000000013';
      const sidUntrusted = '21840000-0000-4000-8000-000000000014';
      const trustedPath = await writeTranscript(
        sidTrusted,
        makeTranscriptLines(sidTrusted, 30),
      );
      const untrustedPath = await writeTranscript(
        sidUntrusted,
        makeTranscriptLines(sidUntrusted, 30),
      );
      const trustedCachePath =
        getSessionTranscriptPersistedIndexCachePathForTest(
          runtimeDir,
          trustedPath,
        );
      const untrustedReader = new SessionTranscriptReader(
        workspaceDir,
        undefined,
        runtimeDir,
        { allowPersistedIndexCache: false },
      );

      setSessionTranscriptIndexCacheMaxBytesForTest(1);
      setSessionTranscriptIndexCacheOversizedMaxBytesForTest(1);

      const selectEvents: NativeTranscriptSelectModeEvent[] = [];
      const buildEvents: TranscriptIndexBuildModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => selectEvents.push(e));
      setSessionTranscriptIndexBuildModeHookForTest((e) => buildEvents.push(e));

      for (const [targetReader, sid, filePath] of [
        [reader, sidTrusted, trustedPath],
        [untrustedReader, sidUntrusted, untrustedPath],
      ] as const) {
        selectEvents.length = 0;
        buildEvents.length = 0;

        const p1 = await targetReader.readPage(sid, {
          direction: 'backward',
          limit: 6,
        });
        const p2 = await targetReader.readPage(sid, {
          cursor: encodeSessionTranscriptCursor(
            p1.nextCursorState!,
            workspaceDir,
          ),
          limit: 6,
        });
        const p3 = await targetReader.readPage(sid, {
          cursor: encodeSessionTranscriptCursor(
            p2.nextCursorState!,
            workspaceDir,
          ),
          limit: 6,
        });
        const p4 = await targetReader.readPage(sid, {
          cursor: encodeSessionTranscriptCursor(
            p3.nextCursorState!,
            workspaceDir,
          ),
          limit: 6,
        });
        await flushPersistedTranscriptIndexWrites();

        expect(p1.records).toHaveLength(6);
        expect(p2.records).toHaveLength(6);
        expect(p3.records).toHaveLength(6);
        expect(p4.records).toHaveLength(6);
        expect(buildEvents.map((e) => e.mode)).toEqual(['full']);
        expect(selectEvents.map((e) => `${e.op}:${e.mode}`)).toEqual([
          'page:rust',
          'page:rust',
          'page:rust',
        ]);
        expect(getSessionTranscriptIndexCacheStatsForTest()).toEqual({
          entries: 0,
          byteSize: 0,
        });
        const stats = await fs.stat(filePath);
        expect(
          hasColdNativeSelectAccess(filePath, {
            dev: stats.dev,
            ino: stats.ino,
          }),
        ).toBe(false);
      }

      await expect(fs.stat(trustedCachePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('clears diversion and skips persisting when shared memory class is temporarily full', async () => {
      const sidFiller = '21840000-0000-4000-8000-000000000015';
      const sidTarget = '21840000-0000-4000-8000-000000000016';
      await writeTranscript(sidFiller, makeTranscriptLines(sidFiller, 24));
      const targetPath = await writeTranscript(
        sidTarget,
        makeTranscriptLines(sidTarget, 24),
      );
      const targetCachePath =
        getSessionTranscriptPersistedIndexCachePathForTest(
          runtimeDir,
          targetPath,
        );

      // Warm filler into the shared class, then set shared budget tight enough
      // that target fits alone (<= sharedBudget) but not alongside filler.
      await reader.readRestoreProjection(sidFiller, {
        replay: { kind: 'recent', limit: 6, hideInheritedHistory: false },
      });
      await flushColdNativeIndexWarmsForTest();
      const fillerStats = getSessionTranscriptIndexCacheStatsForTest();
      expect(fillerStats.entries).toBe(1);
      setSessionTranscriptIndexCacheMaxBytesForTest(
        Math.floor(fillerStats.byteSize * 1.5),
      );

      const selectEvents: NativeTranscriptSelectModeEvent[] = [];
      const buildEvents: TranscriptIndexBuildModeEvent[] = [];
      setNativeTranscriptSelectModeHookForTest((e) => selectEvents.push(e));
      setSessionTranscriptIndexBuildModeHookForTest((e) => buildEvents.push(e));

      const p1 = await reader.readPage(sidTarget, {
        direction: 'backward',
        limit: 6,
      });
      const p2 = await reader.readPage(sidTarget, {
        cursor: encodeSessionTranscriptCursor(
          p1.nextCursorState!,
          workspaceDir,
        ),
        limit: 6,
      });
      const p3 = await reader.readPage(sidTarget, {
        cursor: encodeSessionTranscriptCursor(
          p2.nextCursorState!,
          workspaceDir,
        ),
        limit: 6,
      });
      await flushPersistedTranscriptIndexWrites();

      expect(p1.records).toHaveLength(6);
      expect(p2.records).toHaveLength(6);
      expect(p3.records).toHaveLength(6);
      expect(buildEvents.map((e) => e.mode)).toEqual(['full']);
      expect(selectEvents.map((e) => `${e.op}:${e.mode}`)).toEqual([
        'page:rust',
        'page:rust',
      ]);
      await expect(fs.stat(targetCachePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
  },
);
