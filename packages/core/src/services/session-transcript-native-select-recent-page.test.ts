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
  flushPersistedTranscriptIndexWrites,
  resetSessionTranscriptIndexCacheForTest,
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
  SessionTranscriptReader,
} from './session-transcript-reader.js';
import {
  isRustTranscriptSelectDisabled,
  setNativeTranscriptSelectModeHookForTest,
  type NativeTranscriptSelectModeEvent,
} from './session-transcript-native-select.js';
import { flushColdNativeIndexWarmsForTest } from './session-transcript-native-warm.js';
import { resolveSessionScanner } from './session-scanner.js';
import { persistedTranscriptIndexCachePath } from './session-transcript-index-cache.js';

describe.runIf(resolveSessionScanner() && !isRustTranscriptSelectDisabled())(
  'native recent page selection cache',
  () => {
    const sessionId = '77777777-7777-4777-8777-0000000000ab';
    const opts = {
      direction: 'backward' as const,
      limit: 6,
      maxBytes: SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
    };
    const replay = {
      kind: 'recent' as const,
      limit: opts.limit,
      hideInheritedHistory: false,
    };
    let runtimeDir: string;
    let filePath: string;
    let cachePath: string;
    const reader = (allowPersistedIndexCache = true) =>
      new SessionTranscriptReader(runtimeDir, undefined, runtimeDir, {
        allowPersistedIndexCache,
      });

    function record(i: number) {
      const user = i % 2 === 0;
      return (
        JSON.stringify({
          uuid: 'r' + i,
          parentUuid: i === 0 ? null : 'r' + (i - 1),
          sessionId,
          timestamp: '2026-06-01T00:00:00.000Z',
          type: user ? 'user' : 'assistant',
          message: {
            role: user ? 'user' : 'model',
            parts: [{ text: i + ' ' + 'x'.repeat(40_000) }],
          },
        }) + '\n'
      );
    }

    beforeEach(async () => {
      vi.stubEnv('QWEN_CODE_SERVE', '1');
      resetSessionTranscriptIndexCacheForTest();
      runtimeDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-recent-page-'),
      );
      filePath = reader().getSessionFilePath(sessionId);
      cachePath = persistedTranscriptIndexCachePath(
        runtimeDir,
        filePath,
        '.page',
      );
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(
        filePath,
        Array.from({ length: 64 }, (_, i) => record(i)).join(''),
      );
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      resetSessionTranscriptIndexCacheForTest();
      await fs.rm(runtimeDir, { recursive: true, force: true });
    });

    async function observe<T>(fn: () => Promise<T>) {
      // The first page is read by a separate Serve process before the
      // restore process has finished building its full index.
      resetSessionTranscriptIndexCacheForTest();
      const modes: Array<NativeTranscriptSelectModeEvent['mode']> = [];
      setNativeTranscriptSelectModeHookForTest((event) =>
        modes.push(event.mode),
      );
      try {
        return { value: await fn(), modes };
      } finally {
        setNativeTranscriptSelectModeHookForTest(undefined);
      }
    }

    it('reuses the exact tail across readers and honors changes to the file or request', async () => {
      const expected = await reader(false).readPage(sessionId, opts);
      resetSessionTranscriptIndexCacheForTest();
      await reader().readRestoreProjection(sessionId, { replay });
      const cached = await observe(() => reader().readPage(sessionId, opts));
      expect(cached.modes).toEqual(['cache']);
      expect(cached.value).toEqual(expected);
      expect(await fs.readFile(cachePath, 'utf8')).not.toContain(
        'x'.repeat(64),
      );
      for (const read of [
        () => reader(false).readPage(sessionId, opts),
        () => reader().readPage(sessionId, { ...opts, limit: 4 }),
        () => reader().readPage(sessionId, { ...opts, maxBytes: 100_000 }),
        () => reader().readPage(sessionId, { ...opts, beforeRecordId: 'r60' }),
      ]) {
        expect((await observe(read)).modes).toEqual(['rust']);
      }
      await fs.appendFile(filePath, record(64));
      const updated = await observe(() => reader().readPage(sessionId, opts));
      expect(updated.modes).toEqual(['rust']);
      expect(updated.value.records.at(-1)?.uuid).toBe('r64');
    });

    it('retires the temporary selection once the full index is available', async () => {
      await reader().readRestoreProjection(sessionId, { replay });
      await flushColdNativeIndexWarmsForTest();
      await flushPersistedTranscriptIndexWrites();
      await expect(fs.stat(cachePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(
        fs.stat(persistedTranscriptIndexCachePath(runtimeDir, filePath)),
      ).resolves.toBeDefined();
      const page = await observe(() => reader().readPage(sessionId, opts));
      expect(page.modes).toEqual([]);
      expect(page.value.records.at(-1)?.uuid).toBe('r63');
    });

    it('skips filtered and untrusted restores and ignores damaged cache entries', async () => {
      await reader(false).readRestoreProjection(sessionId, { replay });
      resetSessionTranscriptIndexCacheForTest();
      await reader().readRestoreProjection(sessionId, {
        replay: { ...replay, hideInheritedHistory: true },
      });
      resetSessionTranscriptIndexCacheForTest();
      await expect(fs.stat(cachePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await reader().readRestoreProjection(sessionId, { replay });
      resetSessionTranscriptIndexCacheForTest();
      await fs.appendFile(cachePath, 'broken');
      const page = await observe(() => reader().readPage(sessionId, opts));
      expect(page.modes).toEqual(['rust']);
      expect(page.value.records.at(-1)?.uuid).toBe('r63');
    });

    it('invalidates an equal-size rewrite and honors the disk cache opt-out', async () => {
      await reader().readRestoreProjection(sessionId, { replay });
      vi.stubEnv('QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE', '1');
      expect(
        (await observe(() => reader().readPage(sessionId, opts))).modes,
      ).toEqual(['rust']);
      vi.unstubAllEnvs();
      await fs.writeFile(
        filePath,
        (await fs.readFile(filePath, 'utf8')).replace('"r63"', '"new"'),
      );
      await fs.utimes(filePath, 1700000000, 1700000000);
      const fresh = await observe(() => reader().readPage(sessionId, opts));
      expect(fresh.modes).toEqual(['rust']);
      expect(fresh.value.records.at(-1)?.uuid).toBe('new');
    });
  },
);
