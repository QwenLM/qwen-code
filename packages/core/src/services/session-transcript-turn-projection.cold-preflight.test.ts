/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  resolveSessionScanner,
  setSessionScannerSpawnForTesting,
  type SessionScannerSpawn,
} from './session-scanner.js';
import {
  clearSessionTranscriptIndexCacheEntriesForTest,
  getSessionTranscriptIndexCacheStatsForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  SessionTranscriptTooLargeError,
  setSessionTranscriptAvailableHeapBudgetForTest,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from './session-transcript-reader.js';
import {
  clearTurnProjectionCache,
  parsePersistedTurnHookProjection,
} from './session-transcript-turn-projection.js';
import {
  persistedTranscriptTurnProjectionCachePath,
  setPersistedTranscriptIndexCacheMinBytesForTest,
} from './session-transcript-index-cache.js';

const SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// Models legal short reads (network / FUSE-backed workspaces) for every
// fs/promises open in this test's module graph; cap 0 delegates untouched.
const shortReadState = vi.hoisted(() => ({ cap: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (shortReadState.cap <= 0) return handle;
      const realRead = handle.read.bind(handle);
      handle.read = ((
        buffer: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: number,
      ) =>
        realRead(
          buffer,
          offset,
          Math.min(length, shortReadState.cap),
          position,
        )) as typeof handle.read;
      return handle;
    },
  };
});

function makeRecord(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: SESSION_ID,
    timestamp: '2026-12-09T10:00:00.000Z',
    ...overrides,
  });
}

describe('session-transcript-turn-projection cold preflight and guard witnesses', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let runtimeDir: string;
  let filePath: string;
  let prevRuntimeDir: string | undefined;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-cold-preflight-test-'),
    );
    workspaceDir = path.join(tmpDir, 'ws');
    runtimeDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
    prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    const chatsDir = path.join(
      new Storage(workspaceDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    filePath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
  });

  afterEach(async () => {
    shortReadState.cap = 0;
    vi.unstubAllEnvs();
    setSessionScannerSpawnForTesting(undefined);
    setSessionTranscriptAvailableHeapBudgetForTest(undefined);
    resetSessionTranscriptIndexCacheForTest();
    if (prevRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function newTrustedReader(): SessionTranscriptReader {
    return new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: true,
    });
  }

  function newDenseOracleReader(): SessionTranscriptReader {
    return new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: false,
    });
  }

  async function forceDenseOracle(): Promise<void> {
    resetSessionTranscriptIndexCacheForTest();
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1073741824');
  }

  function countCompactSpawns(): { compactSpawns: () => number } {
    let compact = 0;
    setSessionScannerSpawnForTesting(((
      binary: string,
      args?: readonly string[],
      options?: Parameters<typeof spawn>[2],
    ) => {
      if (args?.includes('--compact-turn-projection')) compact += 1;
      return spawn(binary, args ?? [], options ?? {});
    }) as unknown as SessionScannerSpawn);
    return { compactSpawns: () => compact };
  }

  it.skipIf(!resolveSessionScanner())(
    'declines the cold compact attempt without a native scan for a rewind marker earlier than the tail window',
    async () => {
      const pad = 'x'.repeat(1400);
      const records = [
        makeRecord({
          uuid: 'rw-u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'root prompt' }] },
        }),
      ];
      let parentUuid = 'rw-u1';
      for (let i = 0; i < 20; i += 1) {
        const uuid = `rw-pre-${i}`;
        records.push(
          makeRecord({
            uuid,
            parentUuid,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: pad }] },
          }),
        );
        parentUuid = uuid;
      }
      // /rewind shape: the rewind record chains onto the root anchor while the
      // abandoned branch stays physical, and the tail continues linearly.
      records.push(
        makeRecord({
          uuid: 'rw-rewind',
          parentUuid: 'rw-u1',
          type: 'system',
          subtype: 'rewind',
          systemPayload: { truncatedCount: 20 },
        }),
      );
      parentUuid = 'rw-rewind';
      for (let i = 0; i < 380; i += 1) {
        const uuid = `rw-post-${i}`;
        records.push(
          makeRecord({
            uuid,
            parentUuid,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: pad }] },
          }),
        );
        parentUuid = uuid;
      }
      const payload = `${records.join('\n')}\n`;
      expect(Buffer.byteLength(payload)).toBeGreaterThan(512 * 1024);
      await fs.writeFile(filePath, payload, 'utf8');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const counter = countCompactSpawns();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['fallback']);
      expect(counter.compactSpawns()).toBe(0);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
      await forceDenseOracle();
      expect(page).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'declines the cold compact attempt without a native scan when the final record branches off an earlier ancestor',
    async () => {
      await fs.writeFile(
        filePath,
        `${[
          makeRecord({
            uuid: 'br-u1',
            parentUuid: null,
            type: 'user',
            message: { role: 'user', parts: [{ text: 'prompt' }] },
          }),
          makeRecord({
            uuid: 'br-a1',
            parentUuid: 'br-u1',
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'reply' }] },
          }),
          makeRecord({
            uuid: 'br-a2',
            parentUuid: 'br-u1',
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'sibling branch' }] },
          }),
        ].join('\n')}\n`,
        'utf8',
      );
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const counter = countCompactSpawns();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['fallback']);
      expect(counter.compactSpawns()).toBe(0);
      await forceDenseOracle();
      expect(page).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'fills the preflight window across short reads so a divergent tail is still declined',
    async () => {
      const pad = 'y'.repeat(1400);
      const records = [
        makeRecord({
          uuid: 'sr-u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'prompt' }] },
        }),
      ];
      let parentUuid = 'sr-u1';
      for (let i = 0; i < 260; i += 1) {
        const uuid = `sr-a-${i}`;
        records.push(
          makeRecord({
            uuid,
            parentUuid,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: pad }] },
          }),
        );
        parentUuid = uuid;
      }
      records.push(
        makeRecord({
          uuid: 'sr-m1',
          parentUuid,
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 't1' },
        }),
        makeRecord({
          uuid: 'sr-m2',
          parentUuid: 'sr-m1',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 't2' },
        }),
        makeRecord({
          uuid: 'sr-m3',
          parentUuid: 'sr-m1',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'session' },
        }),
      );
      const payload = `${records.join('\n')}\n`;
      expect(Buffer.byteLength(payload)).toBeGreaterThan(256 * 1024);
      await fs.writeFile(filePath, payload, 'utf8');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

      // Every read returns at most 200,000 bytes, so a single-read window
      // loses its tail — exactly where the divergent cluster lives.
      shortReadState.cap = 200_000;
      const counter = countCompactSpawns();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      let page:
        | Awaited<ReturnType<SessionTranscriptReader['readTurnIndexPage']>>
        | undefined;
      try {
        page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
        expect(events.map((event) => event.mode)).toEqual(['fallback']);
        expect(counter.compactSpawns()).toBe(0);
      } finally {
        shortReadState.cap = 0;
      }
      await forceDenseOracle();
      expect(page).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'rejects cold construction from the in-loop heap-growth sample before the scan completes',
    async () => {
      await fs.writeFile(
        filePath,
        `${makeRecord({
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'heap sample' }] },
        })}\n`,
        'utf8',
      );
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      setSessionTranscriptAvailableHeapBudgetForTest(1024 * 1024);
      const H0 = 1_000_000;
      const OVER = 2 * 1024 * 1024;
      let memoryCalls = 0;
      let spawnMark = -1;
      // The first sample after the compact spawn is the in-loop growth sample
      // (record 1); the final post-scan sample must never be reached.
      const memorySpy = vi
        .spyOn(process, 'memoryUsage')
        .mockImplementation(() => {
          memoryCalls += 1;
          return {
            rss: 0,
            heapTotal: 0,
            heapUsed: memoryCalls === spawnMark + 1 ? H0 + OVER : H0,
            external: 0,
            arrayBuffers: 0,
          };
        });
      // The in-loop guard must abort the helper mid-scan: a fake child keeps
      // stdout open after the first batch, so "scan never completed" is
      // witnessed by SIGTERM rather than by the error alone (the post-scan
      // guard throws the same error class when the in-loop guard is absent).
      const killSignals: string[] = [];
      let killed = false;
      const line = makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'heap sample' }] },
      });
      setSessionScannerSpawnForTesting(((
        _bin: string,
        args?: readonly string[],
      ) => {
        const child = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: (sig?: string) => boolean;
          unref: () => void;
        };
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.unref = () => undefined;
        child.kill = (sig = 'SIGTERM') => {
          killSignals.push(sig);
          killed = true;
          child.stdout.end();
          child.stderr.end();
          queueMicrotask(() => child.emit('close', null, sig));
          return true;
        };
        if (args?.includes('--compact-turn-projection')) {
          spawnMark = memoryCalls;
          queueMicrotask(() => {
            child.stdout.write(
              `${JSON.stringify({ version: 1, bytesRead: Buffer.byteLength(line) + 1, endsWithNewline: true, projection: 'compact-turn-v1' })}\n`,
            );
            child.stdout.write(
              `0\t0\t${JSON.stringify([[0, Buffer.byteLength(line), JSON.parse(line)]])}\n`,
            );
          });
          const timer = setTimeout(() => {
            if (!killed) {
              child.stdout.end();
              child.stderr.end();
              child.emit('close', 0, null);
            }
          }, 1000);
          timer.unref();
        } else {
          queueMicrotask(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit('close', 1, null);
          });
        }
        return child;
      }) as unknown as SessionScannerSpawn);
      let error: unknown;
      try {
        await newTrustedReader()
          .readTurnIndexPage(SESSION_ID)
          .then(
            () => undefined,
            (rejected) => {
              error = rejected;
            },
          );
      } finally {
        memorySpy.mockRestore();
      }
      expect(error).toBeInstanceOf(SessionTranscriptTooLargeError);
      expect((error as SessionTranscriptTooLargeError).measuredBytes).toBe(
        OVER,
      );
      expect(killSignals).toContain('SIGTERM');
      expect(memoryCalls).toBe(spawnMark + 1);
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'rejects cold construction from the post-scan heap-growth sample after the estimate passes',
    async () => {
      await fs.writeFile(
        filePath,
        `${makeRecord({
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'heap sample' }] },
        })}\n`,
        'utf8',
      );
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      setSessionTranscriptAvailableHeapBudgetForTest(1024 * 1024);
      const H0 = 1_000_000;
      const OVER = 2 * 1024 * 1024;
      let memoryCalls = 0;
      let spawnMark = -1;
      // In-loop sample (spawnMark+1) stays at baseline so the scan completes and
      // the estimate guard passes; only the final sample (spawnMark+2) breaches.
      const memorySpy = vi
        .spyOn(process, 'memoryUsage')
        .mockImplementation(() => {
          memoryCalls += 1;
          return {
            rss: 0,
            heapTotal: 0,
            heapUsed: memoryCalls === spawnMark + 2 ? H0 + OVER : H0,
            external: 0,
            arrayBuffers: 0,
          };
        });
      setSessionScannerSpawnForTesting(((
        binary: string,
        args?: readonly string[],
        options?: Parameters<typeof spawn>[2],
      ) => {
        if (args?.includes('--compact-turn-projection')) {
          spawnMark = memoryCalls;
        }
        return spawn(binary, args ?? [], options ?? {});
      }) as unknown as SessionScannerSpawn);
      let error: unknown;
      try {
        await newTrustedReader()
          .readTurnIndexPage(SESSION_ID)
          .then(
            () => undefined,
            (rejected) => {
              error = rejected;
            },
          );
      } finally {
        memorySpy.mockRestore();
      }
      expect(error).toBeInstanceOf(SessionTranscriptTooLargeError);
      expect((error as SessionTranscriptTooLargeError).measuredBytes).toBe(
        OVER,
      );
      expect(memoryCalls).toBe(spawnMark + 2);
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'propagates a parent abort to the native helper mid-scan',
    async () => {
      const line = makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'abort bridge' }] },
      });
      const payload = `${line}\n`;
      await fs.writeFile(filePath, payload, 'utf8');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const controller = new AbortController();
      const killSignals: string[] = [];
      let killed = false;
      let spawnedResolve!: () => void;
      let batchResolve!: () => void;
      const spawned = new Promise<void>((resolve) => {
        spawnedResolve = resolve;
      });
      const batchWritten = new Promise<void>((resolve) => {
        batchResolve = resolve;
      });
      setSessionScannerSpawnForTesting(((
        _bin: string,
        args?: readonly string[],
      ) => {
        const child = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: (sig?: string) => boolean;
          unref: () => void;
        };
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.unref = () => undefined;
        child.kill = (sig = 'SIGTERM') => {
          killSignals.push(sig);
          killed = true;
          child.stdout.end();
          child.stderr.end();
          queueMicrotask(() => child.emit('close', null, sig));
          return true;
        };
        if (args?.includes('--compact-turn-projection')) {
          spawnedResolve();
          queueMicrotask(() => {
            child.stdout.write(
              `${JSON.stringify({ version: 1, bytesRead: Buffer.byteLength(payload), endsWithNewline: true, projection: 'compact-turn-v1' })}\n`,
            );
            child.stdout.write(
              `0\t0\t${JSON.stringify([[0, Buffer.byteLength(line), JSON.parse(line)]])}\n`,
            );
            batchResolve();
          });
          // Without the parent→pass abort bridge the helper would keep scanning;
          // model EOF so a broken bridge fails the SIGTERM assertion instead of
          // hanging the test.
          const timer = setTimeout(() => {
            if (!killed) {
              child.stdout.end();
              child.stderr.end();
              child.emit('close', 0, null);
            }
          }, 1000);
          timer.unref();
        } else {
          queueMicrotask(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit('close', 1, null);
          });
        }
        return child;
      }) as unknown as SessionScannerSpawn);
      const pagePromise = newTrustedReader().readTurnIndexPage(SESSION_ID, {
        signal: controller.signal,
      });
      await spawned;
      await batchWritten;
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
      await expect(pagePromise).rejects.toThrow();
      expect(killSignals).toContain('SIGTERM');
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'persists the cold anchor over conversation records and extends from the pre-anchor base leaf',
    async () => {
      await fs.writeFile(
        filePath,
        `${[
          makeRecord({
            uuid: 'u1',
            parentUuid: null,
            type: 'user',
            message: { role: 'user', parts: [{ text: 'prompt' }] },
          }),
          makeRecord({
            uuid: 'a1',
            parentUuid: 'u1',
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'reply' }] },
          }),
          makeRecord({
            uuid: 'm1',
            parentUuid: 'a1',
            type: 'system',
            subtype: 'custom_title',
            systemPayload: { title: 'renamed' },
          }),
        ].join('\n')}\n`,
        'utf8',
      );
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const reader = newTrustedReader();
      await reader.readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['compact_cold']);

      const persistedRaw = await fs.readFile(
        persistedTranscriptTurnProjectionCachePath(runtimeDir, filePath),
        'utf8',
      );
      const persisted = parsePersistedTurnHookProjection(
        persistedRaw,
        filePath,
      );
      expect(persisted?.anchorBaseLeafUuid).toBe('a1');
      expect(persisted?.anchorDepth).toBe(1);
      expect(persisted?.leafUuid).toBe('m1');

      clearTurnProjectionCache();
      clearSessionTranscriptIndexCacheEntriesForTest();
      // updateActiveTail=false sibling shape: the next prompt chains onto the
      // pre-anchor base leaf, which only the persisted anchor can admit.
      await fs.appendFile(
        filePath,
        `${makeRecord({
          uuid: 'u2',
          parentUuid: 'a1',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'prompt after rename' }] },
        })}\n`,
        'utf8',
      );
      events.length = 0;
      const extendedPage = await reader.readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['incremental']);
      await forceDenseOracle();
      expect(extendedPage).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );
  it.skipIf(!resolveSessionScanner())(
    'admits sibling re-anchors sharing a pre-window base leaf at the tail boundary',
    async () => {
      const pad = 's'.repeat(1400);
      const pre: string[] = [
        makeRecord({
          uuid: 'sb-u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'root' }] },
        }),
      ];
      let parentUuid = 'sb-u1';
      for (let i = 0; i < 34; i += 1) {
        const uuid = i === 33 ? 'sb-b' : `sb-p-${i}`;
        pre.push(
          makeRecord({
            uuid,
            parentUuid,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: pad }] },
          }),
        );
        parentUuid = uuid;
      }
      // The tail window must start inside the oversized custom_title so the
      // first complete window record is the session_source sibling sharing the
      // pre-window base leaf 'sb-b' — the real-corpus shape a first-record seed
      // misreads as a divergence.
      const tail: string[] = [
        makeRecord({
          uuid: 'sb-m1',
          parentUuid: 'sb-b',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 't'.repeat(4096) },
        }),
        makeRecord({
          uuid: 'sb-m2',
          parentUuid: 'sb-b',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'session' },
        }),
      ];
      parentUuid = 'sb-b';
      let tailBytes = Buffer.byteLength(`${tail.join('\n')}\n`);
      for (let i = 0; tailBytes < 262144 + 1024; i += 1) {
        const uuid = `sb-c-${i}`;
        const line = makeRecord({
          uuid,
          parentUuid,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: pad }] },
        });
        tail.push(line);
        parentUuid = uuid;
        tailBytes += Buffer.byteLength(line) + 1;
      }
      const payload = `${[...pre, ...tail].join('\n')}\n`;
      await fs.writeFile(filePath, payload, 'utf8');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const counter = countCompactSpawns();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['compact_cold']);
      expect(counter.compactSpawns()).toBe(1);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
      await forceDenseOracle();
      expect(page).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'declines the cold compact attempt without a native scan for a forkedFrom marker earlier than the tail window',
    async () => {
      const pad = 'f'.repeat(1400);
      const records = [
        makeRecord({
          uuid: 'fk-u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'root prompt' }] },
        }),
      ];
      let parentUuid = 'fk-u1';
      for (let i = 0; i < 20; i += 1) {
        const uuid = `fk-pre-${i}`;
        records.push(
          makeRecord({
            uuid,
            parentUuid,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: pad }] },
          }),
        );
        parentUuid = uuid;
      }
      records.push(
        makeRecord({
          uuid: 'fk-mark',
          parentUuid,
          type: 'user',
          forkedFrom: { sessionId: 'source-session', messageUuid: 'orig-1' },
          message: { role: 'user', parts: [{ text: 'copied from fork' }] },
        }),
      );
      parentUuid = 'fk-mark';
      for (let i = 0; i < 380; i += 1) {
        const uuid = `fk-post-${i}`;
        records.push(
          makeRecord({
            uuid,
            parentUuid,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: pad }] },
          }),
        );
        parentUuid = uuid;
      }
      const payload = `${records.join('\n')}\n`;
      expect(Buffer.byteLength(payload)).toBeGreaterThan(512 * 1024);
      await fs.writeFile(filePath, payload, 'utf8');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const counter = countCompactSpawns();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['fallback']);
      expect(counter.compactSpawns()).toBe(0);
      await forceDenseOracle();
      expect(page).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'declines the cold compact attempt without a native scan for a mid-window non-rewind branch followed by a linear tail',
    async () => {
      await fs.writeFile(
        filePath,
        `${[
          makeRecord({
            uuid: 'mw-u1',
            parentUuid: null,
            type: 'user',
            message: { role: 'user', parts: [{ text: 'prompt' }] },
          }),
          makeRecord({
            uuid: 'mw-a1',
            parentUuid: 'mw-u1',
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'abandoned reply' }] },
          }),
          makeRecord({
            uuid: 'mw-a2',
            parentUuid: 'mw-u1',
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'branched reply' }] },
          }),
          makeRecord({
            uuid: 'mw-a3',
            parentUuid: 'mw-a2',
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: 'linear tail after branch' }],
            },
          }),
        ].join('\n')}\n`,
        'utf8',
      );
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const counter = countCompactSpawns();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['fallback']);
      expect(counter.compactSpawns()).toBe(0);
      await forceDenseOracle();
      expect(page).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'declines the cold compact attempt without a native scan for a tail deletedTelemetryPromptIds tombstone',
    async () => {
      const pad = 'd'.repeat(1400);
      const records = [
        makeRecord({
          uuid: 'dt-u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'root prompt' }] },
        }),
      ];
      let parentUuid = 'dt-u1';
      for (let i = 0; i < 220; i += 1) {
        const uuid = `dt-a-${i}`;
        records.push(
          makeRecord({
            uuid,
            parentUuid,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: pad }] },
          }),
        );
        parentUuid = uuid;
      }
      records.push(
        makeRecord({
          uuid: 'dt-tombstone',
          parentUuid,
          type: 'system',
          subtype: 'ui_telemetry',
          deletedTelemetryPromptIds: [`${SESSION_ID}########1`],
        }),
      );
      await fs.writeFile(filePath, `${records.join('\n')}\n`, 'utf8');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const counter = countCompactSpawns();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['fallback']);
      expect(counter.compactSpawns()).toBe(0);
      await forceDenseOracle();
      expect(page).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'admits a cold transcript with empty deletedTelemetry arrays in the tail window',
    async () => {
      await fs.writeFile(
        filePath,
        `${[
          makeRecord({
            uuid: 'dte-u1',
            parentUuid: null,
            type: 'user',
            message: { role: 'user', parts: [{ text: 'root prompt' }] },
          }),
          makeRecord({
            uuid: 'dte-empty',
            parentUuid: 'dte-u1',
            type: 'system',
            subtype: 'ui_telemetry',
            deletedTelemetryPromptIds: [],
            deletedTelemetryAgentLaunchIds: [],
          }),
        ].join('\n')}\n`,
        'utf8',
      );
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const counter = countCompactSpawns();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['compact_cold']);
      expect(counter.compactSpawns()).toBe(1);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
      await forceDenseOracle();
      expect(page).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'keeps warm incremental extension serving under tight heap budget while cold construction still rejects',
    async () => {
      await fs.writeFile(
        filePath,
        `${makeRecord({
          uuid: 'w-u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'first prompt' }] },
        })}\n`,
        'utf8',
      );
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      const reader = newTrustedReader();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const initial = await reader.readTurnIndexPage(SESSION_ID);
      expect(initial.totalTurns).toBe(1);
      expect(events.map((event) => event.mode)).toEqual(['compact_cold']);

      // Simulate transient heap pressure below the projection estimate after
      // the warm projection is already resident in memory: warm extension must
      // keep serving instead of throwing 413.
      setSessionTranscriptAvailableHeapBudgetForTest(1024);
      await fs.appendFile(
        filePath,
        `${makeRecord({
          uuid: 'w-u2',
          parentUuid: 'w-u1',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'warm append' }] },
        })}\n`,
        'utf8',
      );
      events.length = 0;
      const extended = await reader.readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['incremental']);
      expect(extended.totalTurns).toBe(2);
    },
  );
});
