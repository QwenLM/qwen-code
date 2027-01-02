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
  getSessionTranscriptBuildSemaphoreStatsForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from './session-transcript-reader.js';
import {
  clearTurnProjectionCache,
  putCachedTurnProjection,
  resolveCompactTurnProjectionSnapshot,
} from './session-transcript-turn-projection.js';
import { getTurnProjectionFlightStatsForTest } from './session-transcript-turn-projection-flight.js';
import {
  beginTurnProjectionWarm,
  persistedTranscriptTurnProjectionCachePath,
  setPersistedTranscriptIndexBodyDecodeHookForTest,
  setPersistedTranscriptIndexCacheMinBytesForTest,
  setPersistedTranscriptIndexInspectLockReadHookForTest,
  setPersistedTranscriptIndexLookupEntryHookForTest,
  waitForTurnProjectionWarm,
} from './session-transcript-index-cache.js';

const SESSION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeRecord(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: SESSION_ID,
    timestamp: '2026-12-14T10:00:00.000Z',
    ...overrides,
  });
}

function makeHookEvent(params: {
  uuid: string;
  parentUuid: string;
  promptId: string;
  executionId: string;
  phase: 'started' | 'ended';
}): string {
  return makeRecord({
    uuid: params.uuid,
    parentUuid: params.parentUuid,
    type: 'system',
    subtype: 'ui_telemetry',
    systemPayload: {
      uiEvent: {
        'event.name': 'hook_lifecycle',
        v: 1,
        kind: 'hook',
        sessionId: SESSION_ID,
        promptId: params.promptId,
        runtimeId: 'runtime',
        agentId: null,
        executionId: params.executionId,
        eventName: 'PreToolUse',
        hookType: 'command',
        name: 'guard-hook',
        source: 'project',
        startedAt: 1000,
        phase: params.phase,
        ...(params.phase === 'ended'
          ? { endedAt: 1015, durationMs: 15, outcome: 'success' }
          : {}),
      },
    },
  });
}

function buildMultiTurnHooksTranscript(turnCount: number): {
  content: string;
  promptIds: string[];
  leafUuid: string;
} {
  const lines: string[] = [];
  const promptIds: string[] = [];
  let prev: string | null = null;
  for (let i = 1; i <= turnCount; i += 1) {
    const promptId = `${SESSION_ID}########${i}`;
    promptIds.push(promptId);
    const u = `u-${i}`;
    const hs = `hs-${i}`;
    const he = `he-${i}`;
    const a = `a-${i}`;
    lines.push(
      makeRecord({
        uuid: u,
        parentUuid: prev,
        type: 'user',
        daemonPromptId: promptId,
        message: { role: 'user', parts: [{ text: `turn ${i} prompt` }] },
      }),
      makeHookEvent({
        uuid: hs,
        parentUuid: u,
        promptId,
        executionId: `exec-${i}`,
        phase: 'started',
      }),
      makeHookEvent({
        uuid: he,
        parentUuid: hs,
        promptId,
        executionId: `exec-${i}`,
        phase: 'ended',
      }),
      makeRecord({
        uuid: a,
        parentUuid: he,
        type: 'assistant',
        message: { role: 'model', parts: [{ text: `turn ${i} answer` }] },
      }),
    );
    prev = a;
  }
  return { content: `${lines.join('\n')}\n`, promptIds, leafUuid: prev! };
}

describe('session-transcript-turn-projection single-flight, fallback memo, and split-boundary preflight', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let runtimeDir: string;
  let filePath: string;
  let prevRuntimeDir: string | undefined;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-turn-flight-test-'));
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
    vi.unstubAllEnvs();
    setSessionScannerSpawnForTesting(undefined);
    setPersistedTranscriptIndexLookupEntryHookForTest(undefined);
    setPersistedTranscriptIndexBodyDecodeHookForTest(undefined);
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

  async function createWarmTarget() {
    await fs.writeFile(filePath, buildMultiTurnHooksTranscript(4).content);
    const st = await fs.stat(filePath);
    return {
      runtimeBaseDir: runtimeDir,
      filePath,
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize: st.size,
      lastUpdated: new Date(st.mtimeMs).toISOString(),
    };
  }

  it('joins publication before taking a permit, then validates and reuses the disk projection', async () => {
    const target = await createWarmTarget();
    const reader = newTrustedReader();
    const expected = await reader.readTurnIndexPage(SESSION_ID);
    clearSessionTranscriptIndexCacheEntriesForTest();
    const projection = persistedTranscriptTurnProjectionCachePath(
      runtimeDir,
      filePath,
    );
    const staged = path.join(tmpDir, 'staged');
    await fs.rename(projection, staged);
    const finish = await beginTurnProjectionWarm(target);
    expect(finish).toBeDefined();
    const inspected = createDeferred();
    setPersistedTranscriptIndexInspectLockReadHookForTest(() =>
      inspected.resolve(),
    );
    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => events.push(e));
    const page = reader.readTurnIndexPage(SESSION_ID);
    await inspected.promise;
    expect(getSessionTranscriptBuildSemaphoreStatsForTest().active).toBe(0);
    await fs.rename(staged, projection);
    await finish!();
    expect(await page).toEqual(expected);
    expect(events.map((e) => e.mode)).toEqual(['disk_hit']);
  });

  it('does not wait on a different runtime, rewrite, append or replacement', async () => {
    const target = await createWarmTarget();
    const finish = await beginTurnProjectionWarm(target);
    expect(finish).toBeDefined();
    const inspect = vi.fn();
    setPersistedTranscriptIndexInspectLockReadHookForTest(inspect);
    for (const change of [
      { runtimeBaseDir: tmpDir },
      { lastUpdated: new Date(0).toISOString() },
      { snapshotSize: target.snapshotSize + 1 },
      {
        fileIdentity: {
          ...target.fileIdentity,
          ino: target.fileIdentity.ino + 1,
        },
      },
    ]) {
      await waitForTurnProjectionWarm(
        { ...target, ...change },
        new AbortController().signal,
      );
    }
    expect(inspect).not.toHaveBeenCalled();
    await finish!();
  });

  it('detaches a cancelled reader without releasing the producer marker and falls back after a failed warm', async () => {
    const target = await createWarmTarget();
    const finish = await beginTurnProjectionWarm(target);
    expect(finish).toBeDefined();
    const ctrl = new AbortController();
    const inspected = createDeferred();
    setPersistedTranscriptIndexInspectLockReadHookForTest(() =>
      inspected.resolve(),
    );
    const reader = newTrustedReader();
    const pending = reader.readTurnIndexPage(SESSION_ID, {
      signal: ctrl.signal,
    });
    await inspected.promise;
    ctrl.abort();
    await expect(pending).rejects.toBe(ctrl.signal.reason);
    expect(await beginTurnProjectionWarm(target)).toBeUndefined();
    const retry = createDeferred();
    setPersistedTranscriptIndexInspectLockReadHookForTest(() =>
      retry.resolve(),
    );
    const page = reader.readTurnIndexPage(SESSION_ID);
    await retry.promise;
    await finish!();
    expect((await page).totalTurns).toBe(4);
  });

  it('bounds a live wait and leaves stale markers to cache maintenance', async () => {
    const target = await createWarmTarget();
    const finish = await beginTurnProjectionWarm(target);
    expect(finish).toBeDefined();
    const signal = new AbortController().signal;
    let marker = '';
    setPersistedTranscriptIndexInspectLockReadHookForTest((file) => {
      marker = file;
    });
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => {
      clock += 7000;
      return clock;
    });
    try {
      await waitForTurnProjectionWarm(target, signal);
      expect(marker).toBeTruthy();
      expect(now.mock.calls.length).toBeGreaterThan(1);
    } finally {
      now.mockRestore();
    }
    await fs.utimes(marker, 0, 0);
    const inspect = vi.fn();
    setPersistedTranscriptIndexInspectLockReadHookForTest(inspect);
    await waitForTurnProjectionWarm(target, signal);
    expect(inspect).not.toHaveBeenCalled();
    await finish!();
  });

  it('keeps a frozen cursor off the live wait path', async () => {
    const target = await createWarmTarget();
    const reader = newTrustedReader();
    const { snapshot } = await reader.readTurnIndexPage(SESSION_ID, {
      limit: 1,
    });
    clearSessionTranscriptIndexCacheEntriesForTest();
    const finish = await beginTurnProjectionWarm(target);
    expect(finish).toBeDefined();
    const inspect = vi.fn();
    setPersistedTranscriptIndexInspectLockReadHookForTest(inspect);
    const page = await reader.readTurnIndexPage(SESSION_ID, {
      snapshot,
      start: 0,
      limit: 1,
    });
    expect(page.turns[0]?.ordinal).toBe(0);
    expect(inspect).not.toHaveBeenCalled();
    await finish!();
  });

  it.skipIf(!resolveSessionScanner())(
    'deduplicates 6 concurrent cold readTurnHooksPage requests into a single native scan and disk probe',
    async () => {
      const { content, promptIds } = buildMultiTurnHooksTranscript(6);
      await fs.writeFile(filePath, content, 'utf8');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

      let compactSpawns = 0;
      setSessionScannerSpawnForTesting(((
        binary: string,
        args?: readonly string[],
        options?: Parameters<typeof spawn>[2],
      ) => {
        if (args?.includes('--compact-turn-projection')) compactSpawns += 1;
        return spawn(binary, args ?? [], options ?? {});
      }) as unknown as SessionScannerSpawn);

      let diskLookups = 0;
      setPersistedTranscriptIndexLookupEntryHookForTest(() => {
        diskLookups += 1;
      });

      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) => events.push(e));

      const pages = await Promise.all(
        promptIds.map((promptId) =>
          newTrustedReader().readTurnHooksPage(SESSION_ID, promptId, {
            limit: 1,
          }),
        ),
      );

      expect(compactSpawns).toBe(1);
      expect(diskLookups).toBe(1);
      expect(events.map((e) => e.mode)).toEqual(['compact_cold']);
      expect(getTurnProjectionFlightStatsForTest().inFlight).toBe(0);
      for (let i = 0; i < promptIds.length; i += 1) {
        expect(pages[i]).toMatchObject({
          promptId: promptIds[i],
          totalExecutions: 1,
          coverage: 'recorded',
        });
      }
    },
  );

  it('coalesces 6 concurrent disk-cached turn-hook lookups into a single semaphore permit and a single persisted body decode', async () => {
    const { content } = buildMultiTurnHooksTranscript(6);
    await fs.writeFile(filePath, content, 'utf8');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

    // Warm persisted `.v4.proj.json`, then clear in-memory caches.
    await newTrustedReader().readTurnIndexPage(SESSION_ID);
    clearTurnProjectionCache();
    clearSessionTranscriptIndexCacheEntriesForTest();

    const st = await fs.stat(filePath);
    const fileIdentity = { dev: st.dev, ino: st.ino };
    const lastUpdated = new Date(st.mtimeMs).toISOString();

    let permitCalls = 0;
    const permitGate = createDeferred<void>();
    const permitEntered = createDeferred<void>();
    let lookupCalls = 0;
    let bodyDecodes = 0;
    setPersistedTranscriptIndexLookupEntryHookForTest(() => {
      lookupCalls += 1;
    });
    setPersistedTranscriptIndexBodyDecodeHookForTest(() => {
      bodyDecodes += 1;
    });

    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => events.push(e));

    const invoke = () =>
      resolveCompactTurnProjectionSnapshot({
        sessionId: SESSION_ID,
        filePath,
        fileIdentity,
        snapshotSize: st.size,
        maxSnapshotBytes: 1024 * 1024 * 1024,
        lastUpdated,
        isFrozen: false,
        runtimeBaseDir: runtimeDir,
        allowPersistedIndexCache: true,
        maxLineBytes: 32 * 1024 * 1024,
        acquireBuildPermit: async () => {
          permitCalls += 1;
          permitEntered.resolve();
          await permitGate.promise;
          return () => {};
        },
        computeHeapBudgets: () => ({
          maxIndexBuildBytes: 256 * 1024 * 1024,
          maxHeapGrowthBytes: 256 * 1024 * 1024,
          transientHeapPressure: false,
        }),
        createTooLargeError: (m, l, r) =>
          new SessionTranscriptTooLargeError(SESSION_ID, st.size, l, {
            dimension: 'index',
            measuredBytes: m,
            retryable: r,
          }),
        hasSnapshotSignature: async () => true,
        createSnapshotUnavailableError: () =>
          new SessionTranscriptSnapshotUnavailableError(SESSION_ID),
        forEachLineInRange: async () => ({ bytesRead: 0, lastByte: -1 }),
        afterUnit: async () => {},
        onProjectionBuildComplete: async () => {},
      });

    const first = invoke();
    await permitEntered.promise;
    // While the single flight waits on the build semaphore, 5 sibling callers
    // join the same flight instead of acquiring additional permits or decoding.
    const rest = [invoke(), invoke(), invoke(), invoke(), invoke()];
    expect(permitCalls).toBe(1);
    expect(bodyDecodes).toBe(0);

    permitGate.resolve();
    const results = await Promise.all([first, ...rest]);

    expect(permitCalls).toBe(1);
    expect(lookupCalls).toBe(1);
    expect(bodyDecodes).toBe(1);
    expect(events.map((e) => e.mode)).toEqual(['disk_hit']);
    expect(getTurnProjectionFlightStatsForTest().inFlight).toBe(0);
    for (const proj of results) {
      expect(proj?.navigationTurns).toHaveLength(6);
    }
  });

  it('validates expectedLeafUuid per frozen caller on a shared in-flight disk lookup without poisoning sibling callers', async () => {
    const { content, leafUuid } = buildMultiTurnHooksTranscript(2);
    await fs.writeFile(filePath, content, 'utf8');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

    await newTrustedReader().readTurnIndexPage(SESSION_ID);
    clearTurnProjectionCache();
    clearSessionTranscriptIndexCacheEntriesForTest();

    const st = await fs.stat(filePath);
    const decodeEntered = createDeferred<void>();
    const releaseDecode = createDeferred<void>();
    let lookupCalls = 0;
    setPersistedTranscriptIndexLookupEntryHookForTest(() => {
      lookupCalls += 1;
    });
    setPersistedTranscriptIndexBodyDecodeHookForTest(async () => {
      decodeEntered.resolve();
      await releaseDecode.promise;
    });

    const baseArgs = {
      sessionId: SESSION_ID,
      filePath,
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize: st.size,
      maxSnapshotBytes: 1024 * 1024 * 1024,
      lastUpdated: new Date(st.mtimeMs).toISOString(),
      isFrozen: true,
      runtimeBaseDir: runtimeDir,
      allowPersistedIndexCache: true,
      maxLineBytes: 32 * 1024 * 1024,
      acquireBuildPermit: async () => () => {},
      computeHeapBudgets: () => ({
        maxIndexBuildBytes: 256 * 1024 * 1024,
        maxHeapGrowthBytes: 256 * 1024 * 1024,
        transientHeapPressure: false,
      }),
      createTooLargeError: (m: number, l: number, r: boolean) =>
        new SessionTranscriptTooLargeError(SESSION_ID, st.size, l, {
          dimension: 'index',
          measuredBytes: m,
          retryable: r,
        }),
      hasSnapshotSignature: async () => true,
      createSnapshotUnavailableError: () =>
        new SessionTranscriptSnapshotUnavailableError(SESSION_ID),
      forEachLineInRange: async () => ({ bytesRead: 0, lastByte: -1 }),
      afterUnit: async () => {},
      onProjectionBuildComplete: async () => {},
    };

    const staleCaller = resolveCompactTurnProjectionSnapshot({
      ...baseArgs,
      expectedLeafUuid: 'stale-leaf-uuid',
    });
    await decodeEntered.promise;
    const validCaller = resolveCompactTurnProjectionSnapshot({
      ...baseArgs,
      expectedLeafUuid: leafUuid,
    });
    releaseDecode.resolve();

    await expect(staleCaller).rejects.toBeInstanceOf(
      SessionTranscriptSnapshotUnavailableError,
    );
    const validProjection = await validCaller;
    expect(validProjection?.leafUuid).toBe(leafUuid);
    expect(lookupCalls).toBe(1);
  });

  it('detaches a single aborted waiter without killing the shared flight, and aborts the flight once all waiters abort', async () => {
    const { content } = buildMultiTurnHooksTranscript(2);
    await fs.writeFile(filePath, content, 'utf8');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

    const st = await fs.stat(filePath);
    const permitEntered = createDeferred<void>();
    const releasePermit = createDeferred<void>();
    let underlyingAborted = false;

    const makeCall = (signal: AbortSignal) =>
      resolveCompactTurnProjectionSnapshot({
        sessionId: SESSION_ID,
        filePath,
        fileIdentity: { dev: st.dev, ino: st.ino },
        snapshotSize: st.size,
        maxSnapshotBytes: 1024 * 1024 * 1024,
        lastUpdated: new Date(st.mtimeMs).toISOString(),
        isFrozen: false,
        runtimeBaseDir: runtimeDir,
        allowPersistedIndexCache: false,
        maxLineBytes: 32 * 1024 * 1024,
        signal,
        acquireBuildPermit: async (taskSignal) => {
          permitEntered.resolve();
          taskSignal?.addEventListener(
            'abort',
            () => {
              underlyingAborted = true;
            },
            { once: true },
          );
          await releasePermit.promise;
          taskSignal?.throwIfAborted();
          return () => {};
        },
        computeHeapBudgets: () => ({
          maxIndexBuildBytes: 256 * 1024 * 1024,
          maxHeapGrowthBytes: 256 * 1024 * 1024,
          transientHeapPressure: false,
        }),
        createTooLargeError: (m, l, r) =>
          new SessionTranscriptTooLargeError(SESSION_ID, st.size, l, {
            dimension: 'index',
            measuredBytes: m,
            retryable: r,
          }),
        hasSnapshotSignature: async () => true,
        createSnapshotUnavailableError: () =>
          new SessionTranscriptSnapshotUnavailableError(SESSION_ID),
        forEachLineInRange: async () => ({ bytesRead: 0, lastByte: -1 }),
        afterUnit: async () => {},
        onProjectionBuildComplete: async () => {},
      });

    // Case 1: One of two waiters aborts -> underlying task keeps running for sibling.
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = makeCall(ctrlA.signal);
    await permitEntered.promise;
    const pB = makeCall(ctrlB.signal);
    ctrlA.abort();
    await expect(pA).rejects.toThrow();
    expect(underlyingAborted).toBe(false);
    releasePermit.resolve();
    const resB = await pB;
    expect(resB?.navigationTurns).toHaveLength(2);

    // Case 2: All waiters abort -> underlying native helper receives SIGTERM.
    clearTurnProjectionCache();
    const killSignals: string[] = [];
    const childSpawned = createDeferred<void>();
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
        child.stdout.end();
        child.stderr.end();
        queueMicrotask(() => child.emit('close', null, sig));
        return true;
      };
      if (args?.includes('--compact-turn-projection')) {
        childSpawned.resolve();
      }
      return child;
    }) as unknown as SessionScannerSpawn);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const r1 = newTrustedReader().readTurnHooksPage(
      SESSION_ID,
      `${SESSION_ID}########1`,
      { signal: c1.signal },
    );
    const r2 = newTrustedReader().readTurnHooksPage(
      SESSION_ID,
      `${SESSION_ID}########2`,
      { signal: c2.signal },
    );
    await childSpawned.promise;
    c1.abort();
    await expect(r1).rejects.toThrow();
    expect(killSignals).toEqual([]);
    c2.abort();
    await expect(r2).rejects.toThrow();
    expect(killSignals).toContain('SIGTERM');
    expect(getTurnProjectionFlightStatsForTest().inFlight).toBe(0);
  });

  it.skipIf(!resolveSessionScanner())(
    'coalesces concurrent fallback calls, memoizes staggered fallback requests, and invalidates memo on putCachedTurnProjection',
    async () => {
      // Transcript with an early rewind marker -> deterministic cold fallback.
      const pad = 'r'.repeat(1400);
      const records = [
        makeRecord({
          uuid: 'rw-u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'root' }] },
        }),
        makeRecord({
          uuid: 'rw-mark',
          parentUuid: 'rw-u1',
          type: 'system',
          subtype: 'rewind',
          systemPayload: { truncatedCount: 0 },
        }),
      ];
      let prev = 'rw-mark';
      for (let i = 0; i < 220; i += 1) {
        const id = `rw-a-${i}`;
        records.push(
          makeRecord({
            uuid: id,
            parentUuid: prev,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: pad }] },
          }),
        );
        prev = id;
      }
      await fs.writeFile(filePath, `${records.join('\n')}\n`, 'utf8');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

      const st = await fs.stat(filePath);
      const fileIdentity = { dev: st.dev, ino: st.ino };
      const lastUpdated = new Date(st.mtimeMs).toISOString();

      let permitCalls = 0;
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) => events.push(e));

      const invoke = () =>
        resolveCompactTurnProjectionSnapshot({
          sessionId: SESSION_ID,
          filePath,
          fileIdentity,
          snapshotSize: st.size,
          maxSnapshotBytes: 1024 * 1024 * 1024,
          lastUpdated,
          isFrozen: false,
          runtimeBaseDir: runtimeDir,
          allowPersistedIndexCache: true,
          maxLineBytes: 32 * 1024 * 1024,
          acquireBuildPermit: async () => {
            permitCalls += 1;
            return () => {};
          },
          computeHeapBudgets: () => ({
            maxIndexBuildBytes: 256 * 1024 * 1024,
            maxHeapGrowthBytes: 256 * 1024 * 1024,
            transientHeapPressure: false,
          }),
          createTooLargeError: (m, l, r) =>
            new SessionTranscriptTooLargeError(SESSION_ID, st.size, l, {
              dimension: 'index',
              measuredBytes: m,
              retryable: r,
            }),
          hasSnapshotSignature: async () => true,
          createSnapshotUnavailableError: () =>
            new SessionTranscriptSnapshotUnavailableError(SESSION_ID),
          forEachLineInRange: async () => ({ bytesRead: 0, lastByte: -1 }),
          afterUnit: async () => {},
          onProjectionBuildComplete: async () => {},
        });

      // 4 concurrent callers -> 1 permit acquired, all resolve to undefined.
      const concurrent = await Promise.all([
        invoke(),
        invoke(),
        invoke(),
        invoke(),
      ]);
      expect(concurrent).toEqual([undefined, undefined, undefined, undefined]);
      expect(permitCalls).toBe(1);
      expect(getTurnProjectionFlightStatsForTest().fallbackMemo).toBe(1);

      // Staggered 5th caller while dense build is still running -> hits
      // fallback memo with 0 additional permits or disk scans.
      const staggered = await invoke();
      expect(staggered).toBeUndefined();
      expect(permitCalls).toBe(1);
      expect(events.map((e) => e.mode)).toEqual(['fallback', 'fallback']);

      // Healing the projection clears the fallback memo and serves memory_hit.
      putCachedTurnProjection({
        filePath,
        fileIdentity,
        snapshotSize: st.size,
        lastUpdated,
        startTime: lastUpdated,
        leafUuid: prev,
        sourceReadComplete: true,
        hasGaps: false,
        hasManagedHeader: false,
        replayLength: 1,
        physicalRecordCount: records.length,
        navigationTurns: [],
        turnPromptIds: new Set(),
        hookRecordsByPromptId: new Map(),
      });
      expect(getTurnProjectionFlightStatsForTest().fallbackMemo).toBe(0);
      const afterHeal = await invoke();
      expect(afterHeal?.leafUuid).toBe(prev);
      expect(permitCalls).toBe(1);
      expect(events[events.length - 1]?.mode).toBe('memory_hit');
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'detects a fail-closed rewind marker split directly across the 4 MiB reusable buffer boundary',
    async () => {
      const CHUNK = 4 * 1024 * 1024;
      const u1 = makeRecord({
        uuid: 'sp-u1',
        parentUuid: null,
        type: 'user',
        promptId: `${SESSION_ID}########1`,
        daemonPromptId: `${SESSION_ID}########1`,
        message: { role: 'user', parts: [{ text: 'root prompt' }] },
      });
      // Pad assistant lines until the next rewind record's `"subtype":"rewind"`
      // literal straddles byte offset 4 MiB exactly.
      const lines: string[] = [u1];
      let bytes = Buffer.byteLength(`${u1}\n`);
      let prev = 'sp-u1';
      let idx = 0;
      const fillerPayload = 'p'.repeat(65_000);
      while (bytes + 66_000 < CHUNK) {
        const id = `sp-a-${idx++}`;
        const line = makeRecord({
          uuid: id,
          parentUuid: prev,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: fillerPayload }] },
        });
        lines.push(line);
        bytes += Buffer.byteLength(`${line}\n`);
        prev = id;
      }

      const rewindLine = makeRecord({
        uuid: 'sp-rw',
        parentUuid: 'sp-u1',
        type: 'system',
        subtype: 'rewind',
        systemPayload: { truncatedCount: 1 },
      });
      const markerPosInLine = Buffer.from(rewindLine, 'utf8').indexOf(
        '"subtype":"rewind"',
      );
      expect(markerPosInLine).toBeGreaterThan(0);

      // Compute exact filler text length so byte offset CHUNK lands right in
      // the middle of `"subtype":"rewind"` (after `"subtype":"`).
      const targetLineStart = CHUNK - markerPosInLine - 10;
      const baseAlignLine = makeRecord({
        uuid: 'sp-align',
        parentUuid: prev,
        type: 'assistant',
        message: { role: 'model', parts: [{ text: '' }] },
      });
      const neededPad =
        targetLineStart - bytes - Buffer.byteLength(`${baseAlignLine}\n`);
      expect(neededPad).toBeGreaterThan(0);
      const alignLine = makeRecord({
        uuid: 'sp-align',
        parentUuid: prev,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ text: 'z'.repeat(neededPad) }],
        },
      });
      lines.push(alignLine);
      bytes += Buffer.byteLength(`${alignLine}\n`);

      const markerAbsoluteStart = bytes + markerPosInLine;
      expect(markerAbsoluteStart).toBeLessThan(CHUNK);
      expect(markerAbsoluteStart + '"subtype":"rewind"'.length).toBeGreaterThan(
        CHUNK,
      );
      lines.push(rewindLine);
      prev = 'sp-rw';

      // Add >256 KiB linear tail so coldTailSupportsCompact passes and the
      // split marker check is load-bearing.
      const tailPad = 't'.repeat(2000);
      for (let i = 0; i < 160; i += 1) {
        const id = `sp-tail-${i}`;
        lines.push(
          makeRecord({
            uuid: id,
            parentUuid: prev,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: tailPad }] },
          }),
        );
        prev = id;
      }

      await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

      let compactSpawns = 0;
      setSessionScannerSpawnForTesting(((
        binary: string,
        args?: readonly string[],
        options?: Parameters<typeof spawn>[2],
      ) => {
        if (args?.includes('--compact-turn-projection')) compactSpawns += 1;
        return spawn(binary, args ?? [], options ?? {});
      }) as unknown as SessionScannerSpawn);

      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) => events.push(e));

      const page = await newTrustedReader().readTurnHooksPage(
        SESSION_ID,
        `${SESSION_ID}########1`,
      );
      expect(page).toBeDefined();
      expect(events.map((e) => e.mode)).toEqual(['fallback']);
      expect(compactSpawns).toBe(0);
    },
  );
});
