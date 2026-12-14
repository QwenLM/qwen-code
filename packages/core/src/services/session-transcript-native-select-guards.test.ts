/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeSessionTranscriptSnapshot,
  resetSessionTranscriptIndexCacheForTest,
  SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES,
  SessionTranscriptReader,
  setSessionTranscriptExpandedPageBytesForTest,
  setSessionTranscriptMaxLineBytesForTest,
} from './session-transcript-reader.js';
import {
  isRustTranscriptSelectDisabled,
  setNativeTranscriptSelectModeHookForTest,
  setNativeTranscriptSelectSpawnForTest,
  type NativeTranscriptSelectModeEvent,
} from './session-transcript-native-select.js';
import { resolveSessionScanner } from './session-scanner.js';
import {
  sessionAttributionSidecarPath,
  writeSessionAttributionSidecarAsync,
} from './session-attribution-sidecar.js';
import { persistedTranscriptIndexCachePath } from './session-transcript-index-cache.js';

// Admission, precedence and defensive branches of the native selector. The
// parity suite proves the selected records match; these cases pin the gates
// that decide whether the helper runs at all, so a one-sided edit to a gate
// cannot pass unnoticed.

const warnCalls = vi.hoisted(() => [] as string[]);
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      return {
        ...logger,
        warn: (...args: unknown[]) => {
          warnCalls.push(args.map(String).join(' '));
          logger.warn(...args);
        },
      };
    },
  };
});

type FakeChild = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: () => boolean;
};

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  return child;
}

function asSpawn(
  impl: () => FakeChild,
): typeof import('node:child_process').spawn {
  return impl as unknown as typeof import('node:child_process').spawn;
}

const describeGuards =
  resolveSessionScanner() && !isRustTranscriptSelectDisabled()
    ? describe
    : describe.skip;

describeGuards('session-transcript-native-select admission and guards', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let runtimeDir: string;
  let reader: SessionTranscriptReader;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    warnCalls.length = 0;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'w9-guards-'));
    workspaceDir = path.join(tmpRoot, 'ws');
    runtimeDir = path.join(tmpRoot, 'rt');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
    reader = new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: false,
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetSessionTranscriptIndexCacheForTest();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function writeRecords(
    sessionId: string,
    records: ReadonlyArray<Record<string, unknown>>,
  ): Promise<string> {
    const filePath = reader.getSessionFilePath(sessionId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    return filePath;
  }

  function chain(
    sessionId: string,
    count: number,
    padBytes: number,
  ): Array<Record<string, unknown>> {
    const records: Array<Record<string, unknown>> = [];
    let parent: string | null = null;
    const pad = 'x'.repeat(padBytes);
    for (let i = 0; i < count; i += 1) {
      const user = i % 2 === 0;
      const uuid = `r${i}`;
      records.push({
        uuid,
        parentUuid: parent,
        sessionId,
        timestamp: '2026-06-01T00:00:00.000Z',
        type: user ? 'user' : 'assistant',
        message: {
          role: user ? 'user' : 'model',
          parts: [{ text: `${i} ${pad}` }],
        },
      });
      parent = uuid;
    }
    return records;
  }

  async function observe<T>(
    fn: () => Promise<T>,
  ): Promise<{ value: T; events: NativeTranscriptSelectModeEvent[] }> {
    const events: NativeTranscriptSelectModeEvent[] = [];
    setNativeTranscriptSelectModeHookForTest((event) => events.push(event));
    try {
      return { value: await fn(), events };
    } finally {
      setNativeTranscriptSelectModeHookForTest(undefined);
    }
  }

  function spawnPayload(payload: string): void {
    setNativeTranscriptSelectSpawnForTest(
      asSpawn(() => {
        const child = fakeChild();
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from(payload));
          child.emit('close', 0);
        });
        return child;
      }),
    );
  }

  function pageOkPayload(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      version: 1,
      status: 'ok',
      leafUuid: 'r3',
      startTime: null,
      gaps: [],
      replayCount: 0,
      pageStartPosition: 0,
      nextPosition: 0,
      hasMore: false,
      pageUuids: ['r3'],
      goalStateBeforeUuid: null,
      branchPoints: [],
      segments: [['r3', [[0, 16]]]],
      ...overrides,
    });
  }

  function restoreOkPayload(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      version: 1,
      status: 'ok',
      firstRecordUuid: 'r0',
      leafUuid: 'r3',
      startTime: null,
      firstRecordTimestamp: null,
      gaps: [],
      compressionSelected: false,
      executionEngine: {
        status: 'verified',
        engine: 'legacy',
        recorded: false,
      },
      deletedTelemetry: {},
      turnState: {
        initialTurn: 0,
        turnParentUuids: [],
        turnPromptIds: [],
        turnDaemonPromptIds: [],
        backgroundNotificationTaskIds: [],
      },
      roles: rolesWith(),
      runtimeSelected: [['r0', 1, [[0, 16]]]],
      extraSegments: [],
      stats: { recordCount: 4, runtimeCount: 1, replayCount: 0 },
      ...overrides,
    });
  }

  function rolesWith(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      tokenUuid: null,
      attributionUuid: null,
      parentSessionUuid: null,
      sessionSourceUuid: null,
      lastAssistantUuid: null,
      sourcesUuid: null,
      goalUuids: [],
      replayGoalUuids: [],
      artifactUuids: [],
      ...overrides,
    };
  }

  function replayWith(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      uuids: [],
      hasMore: false,
      nextPosition: 0,
      goalStateBeforeUuid: null,
      branchPoints: [],
      ...overrides,
    };
  }

  async function smallFixture(sessionId: string): Promise<{
    size: number;
    firstRecordSegment: [number, number];
  }> {
    const records = chain(sessionId, 4, 1024);
    const filePath = await writeRecords(sessionId, records);
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    setSessionTranscriptMaxLineBytesForTest(4096);
    return {
      size: (await fs.stat(filePath)).size,
      firstRecordSegment: [0, Buffer.byteLength(JSON.stringify(records[0]))],
    };
  }

  it('admits the helper at the default 2 MiB threshold and not below it', async () => {
    const smallId = '77777777-7777-4777-8777-000000000001';
    const largeId = '77777777-7777-4777-8777-000000000002';
    // No QWEN_TRANSCRIPT_SELECT_MIN_BYTES override: the production default decides.
    const smallPath = await writeRecords(smallId, chain(smallId, 40, 1024));
    const largePath = await writeRecords(largeId, chain(largeId, 60, 40_000));
    expect((await fs.stat(smallPath)).size).toBeLessThan(2 * 1024 * 1024);
    expect((await fs.stat(largePath)).size).toBeGreaterThan(2 * 1024 * 1024);

    const small = await observe(() => reader.readPage(smallId, { limit: 5 }));
    expect(small.events).toEqual([]);
    expect(small.value.records).toHaveLength(5);

    const large = await observe(() => reader.readPage(largeId, { limit: 5 }));
    expect(large.events.map((event) => event.mode)).toEqual(['rust']);
    expect(large.value.records).toHaveLength(5);
  });

  it('defers prompt reconciliation to the reader that can produce a verdict', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000003';
    await writeRecords(sessionId, chain(sessionId, 6, 2048));
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    const target = {
      v: 1 as const,
      promptId: `${sessionId}########1`,
      at: 1,
      latestOtherTerminalAt: 0,
      wedgedOtherTerminal: false,
    };
    const { events } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'none' },
        promptReconciliation: target,
      }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('prompt_reconciliation');
  });

  it('honours maxBytes when slicing a page', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000004';
    await writeRecords(sessionId, chain(sessionId, 8, 4096));
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    const budgeted = await observe(() =>
      reader.readPage(sessionId, {
        direction: 'backward',
        limit: 8,
        maxBytes: 5_000,
      }),
    );
    expect(budgeted.events.map((event) => event.mode)).toEqual(['rust']);
    expect(budgeted.value.records.length).toBeLessThan(8);
    expect(budgeted.value.records.length).toBeGreaterThan(0);

    resetSessionTranscriptIndexCacheForTest();
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
    const legacy = await reader.readPage(sessionId, {
      direction: 'backward',
      limit: 8,
      maxBytes: 5_000,
    });
    expect(budgeted.value.records.map((record) => record.uuid)).toEqual(
      legacy.records.map((record) => record.uuid),
    );
  });

  it('bounds anchored turn expansion by the expansion byte budget', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000005';
    const records = chain(sessionId, 8, 8192);
    // r4 must be a realtime navigation record, not a replay page start: a
    // plain user record is itself a page boundary, so the selector would
    // early-return at the anchor and never consult the expansion budget.
    records[4]!['subtype'] = 'realtime_message';
    await writeRecords(sessionId, records);
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    const filePath = reader.getSessionFilePath(sessionId);
    const stats = await fs.stat(filePath);
    const snapshot = encodeSessionTranscriptSnapshot(
      {
        v: 1,
        kind: 'turn_index',
        sessionId,
        fileIdentity: { dev: stats.dev, ino: stats.ino },
        snapshotSize: stats.size,
        leafUuid: 'r7',
        startTime: '2026-06-01T00:00:00.000Z',
        lastUpdated: new Date(stats.mtimeMs).toISOString(),
      },
      workspaceDir,
    );
    // The nearest replay boundary before the realtime anchor r4 is the
    // assistant record r3; a tiny expansion budget must keep the page at
    // the anchor instead of pulling r3's turn in.
    setSessionTranscriptExpandedPageBytesForTest(64);
    const anchored = await observe(() =>
      reader.readPage(sessionId, {
        atRecordId: 'r4',
        snapshot,
        limit: 2,
      }),
    );
    setSessionTranscriptExpandedPageBytesForTest(
      SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES,
    );
    expect(anchored.events.map((event) => event.mode)).toEqual(['rust']);
    expect(anchored.value.records.map((record) => record.uuid)).toEqual([
      'r4',
      'r5',
    ]);
    expect(anchored.value.targetRecordId).toBe('r4');

    // Accept path: with the default budget the same anchor expands to the
    // preceding assistant turn, and the legacy track selects the same page.
    resetSessionTranscriptIndexCacheForTest();
    const expanded = await observe(() =>
      reader.readPage(sessionId, {
        atRecordId: 'r4',
        snapshot,
        limit: 2,
      }),
    );
    expect(expanded.events.map((event) => event.mode)).toEqual(['rust']);
    expect(expanded.value.records.map((record) => record.uuid)).toEqual([
      'r3',
      'r4',
      'r5',
    ]);

    resetSessionTranscriptIndexCacheForTest();
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
    const legacy = await reader.readPage(sessionId, {
      atRecordId: 'r4',
      snapshot,
      limit: 2,
    });
    expect(legacy.records.map((record) => record.uuid)).toEqual(
      expanded.value.records.map((record) => record.uuid),
    );
  });

  it('falls back when the helper payload version is not 1', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000006';
    await writeRecords(sessionId, chain(sessionId, 4, 1024));
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    setNativeTranscriptSelectSpawnForTest(
      asSpawn(() => {
        const child = fakeChild();
        queueMicrotask(() => {
          child.stdout.emit(
            'data',
            Buffer.from(JSON.stringify({ version: 2, status: 'ok' })),
          );
          child.emit('close', 0);
        });
        return child;
      }),
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_json_shape');
    expect(value.records).toHaveLength(4);
  });

  it('falls back when helper stdout exceeds the cap', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000007';
    await writeRecords(sessionId, chain(sessionId, 4, 1024));
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    setNativeTranscriptSelectSpawnForTest(
      asSpawn(() => {
        const child = fakeChild();
        queueMicrotask(() => {
          const chunk = Buffer.alloc(4 * 1024 * 1024, 0x20);
          for (let i = 0; i < 9; i += 1) child.stdout.emit('data', chunk);
          child.emit('close', 0);
        });
        return child;
      }),
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('stdout_cap');
    expect(value.records).toHaveLength(4);
  });

  it('stops respawning a helper that rejected the subcommand', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000008';
    await writeRecords(sessionId, chain(sessionId, 4, 1024));
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    let spawns = 0;
    setNativeTranscriptSelectSpawnForTest(
      asSpawn(() => {
        spawns += 1;
        const child = fakeChild();
        queueMicrotask(() => child.emit('close', 2));
        return child;
      }),
    );
    const first = await observe(() => reader.readPage(sessionId, { limit: 5 }));
    expect(first.events[0]?.reason).toBe('unsupported_subcommand');
    expect(spawns).toBe(1);
    // A different cold session: the first read's legacy fallback warmed only
    // its own index, so only the denylist can prevent a second spawn here.
    const otherId = '77777777-7777-4777-8777-00000000000b';
    await writeRecords(otherId, chain(otherId, 4, 1024));
    const second = await observe(() => reader.readPage(otherId, { limit: 5 }));
    expect(second.value.records).toHaveLength(4);
    expect(spawns).toBe(1);
  });

  it('prefers an extendable in-memory base over a fresh native selection', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000009';
    const records = chain(sessionId, 6, 2048);
    const filePath = await writeRecords(sessionId, records);
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
    await reader.readPage(sessionId, { limit: 5 });

    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '');
    await fs.appendFile(
      filePath,
      JSON.stringify({
        uuid: 'appended',
        parentUuid: 'r5',
        sessionId,
        timestamp: '2026-06-01T00:00:01.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'tail' }] },
      }) + '\n',
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { direction: 'backward', limit: 3 }),
    );
    expect(events).toEqual([]);
    expect(value.records.at(-1)?.uuid).toBe('appended');
  });

  it('prefers an existing on-disk index over a fresh native selection', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000000a';
    // Above PERSISTED_INDEX_CACHE_MIN_SNAPSHOT_BYTES so the on-disk lookup runs.
    const filePath = await writeRecords(
      sessionId,
      chain(sessionId, 40, 40_000),
    );
    const trusted = new SessionTranscriptReader(
      workspaceDir,
      undefined,
      runtimeDir,
    );
    const cachePath = persistedTranscriptIndexCachePath(runtimeDir, filePath);
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, '{}');
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    const { events } = await observe(() =>
      trusted.readPage(sessionId, { limit: 5 }).catch(() => undefined),
    );
    expect(events).toEqual([]);
  });

  it('bounds concurrent preads by bytes as well as by count', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000000c';
    // 12 records of 4 MiB: the count bound alone would keep all 12 in flight,
    // while the 32 MiB byte bound admits only 8 at a time.
    const filePath = await writeRecords(
      sessionId,
      chain(sessionId, 12, 4 * 1024 * 1024),
    );
    const probe = await fs.open(filePath, 'r');
    const handleProto = Object.getPrototypeOf(probe) as {
      read: (...args: unknown[]) => Promise<unknown>;
    };
    await probe.close();
    const originalRead = handleProto.read;
    let inFlight = 0;
    let maxInFlight = 0;
    const spy = vi
      .spyOn(handleProto, 'read')
      .mockImplementation(async function (this: unknown, ...args: unknown[]) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          return await originalRead.apply(this, args);
        } finally {
          inFlight -= 1;
        }
      });
    try {
      const { events } = await observe(() =>
        reader.readRestoreProjection(sessionId, {
          replay: { kind: 'recent', limit: 50, hideInheritedHistory: false },
        }),
      );
      expect(events.map((event) => event.mode)).toEqual(['rust']);
    } finally {
      spy.mockRestore();
    }
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
  });

  it('bounds concurrent preads by count when the records are small', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000000d';
    // 40 records of 64 KiB stay far below the 32 MiB byte bound, so only the
    // count bound can bind here; the byte-bound case above cannot observe it.
    const filePath = await writeRecords(
      sessionId,
      chain(sessionId, 40, 64 * 1024),
    );
    const probe = await fs.open(filePath, 'r');
    const handleProto = Object.getPrototypeOf(probe) as {
      read: (...args: unknown[]) => Promise<unknown>;
    };
    await probe.close();
    const originalRead = handleProto.read;
    let inFlight = 0;
    let maxInFlight = 0;
    const spy = vi
      .spyOn(handleProto, 'read')
      .mockImplementation(async function (this: unknown, ...args: unknown[]) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => setImmediate(resolve));
        try {
          return await originalRead.apply(this, args);
        } finally {
          inFlight -= 1;
        }
      });
    try {
      const { events } = await observe(() =>
        reader.readRestoreProjection(sessionId, {
          replay: { kind: 'recent', limit: 50, hideInheritedHistory: false },
        }),
      );
      expect(events.map((event) => event.mode)).toEqual(['rust']);
    } finally {
      spy.mockRestore();
    }
    expect(maxInFlight).toBe(16);
  });

  it('prefers the attribution sidecar on the native restore path', async () => {
    const sidecarSnapshot = {
      type: 'attribution-snapshot' as const,
      surface: 'cli',
      fileStates: {},
      promptCount: 7,
      promptCountAtLastCommit: 3,
    };
    const staleJsonlSnapshot = { ...sidecarSnapshot, promptCount: 9 };
    const opts = {
      replay: {
        kind: 'recent' as const,
        limit: 5,
        hideInheritedHistory: false,
      },
    };

    for (const withJsonlRecord of [false, true]) {
      const sessionId = withJsonlRecord
        ? '77777777-7777-4777-8777-00000000000e'
        : '77777777-7777-4777-8777-00000000000f';
      const records = chain(sessionId, 60, 40000);
      if (withJsonlRecord) {
        records.push({
          uuid: 'attr-jsonl',
          parentUuid: 'r59',
          sessionId,
          timestamp: '2026-06-01T00:00:00.000Z',
          type: 'system',
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: staleJsonlSnapshot },
        });
      }
      const filePath = await writeRecords(sessionId, records);
      await writeSessionAttributionSidecarAsync(
        sessionAttributionSidecarPath(path.dirname(filePath), sessionId),
        sidecarSnapshot,
      );

      resetSessionTranscriptIndexCacheForTest();
      const native = await observe(() =>
        reader.readRestoreProjection(sessionId, opts),
      );
      expect(native.events.map((event) => event.mode)).toEqual(['rust']);
      expect(native.value?.runtime.attributionSnapshot).toEqual(
        sidecarSnapshot,
      );

      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
      const legacy = await observe(() =>
        reader.readRestoreProjection(sessionId, opts),
      );
      // Prove this leg really ran the legacy track: if the kill switch ever
      // stops reaching the reader, both legs go native and the parity claim
      // this cell exists to pin would silently evaporate.
      expect(legacy.events.some((event) => event.mode === 'rust')).toBe(false);
      expect(legacy.value?.runtime.attributionSnapshot).toEqual(
        sidecarSnapshot,
      );
      vi.unstubAllEnvs();
    }
  });

  const boundsCells: Array<[string, unknown]> = [
    ['offset-past-snapshot', [['r3', [[10_000_000, 16]]]]],
    ['length-over-max-line', [['r3', [[0, 8192]]]]],
    ['empty-segment-list', [['r3', []]]],
    ['zero-length', [['r3', [[0, 0]]]]],
  ];
  for (const [name, segments] of boundsCells) {
    it(`falls back when helper segments are ${name}`, async () => {
      const sessionId = '77777777-7777-4777-8777-000000000010';
      await smallFixture(sessionId);
      spawnPayload(pageOkPayload({ segments }));
      const { events, value } = await observe(() =>
        reader.readPage(sessionId, { limit: 5 }),
      );
      expect(events[0]?.mode).toBe('fallback');
      expect(events[0]?.reason).toBe('invalid_page_payload');
      expect(value.records.length).toBeGreaterThan(0);
    });
  }
  for (const [name, segments] of boundsCells) {
    it(`falls back when restore helper segments are ${name}`, async () => {
      const sessionId = '77777777-7777-4777-8777-000000000011';
      await smallFixture(sessionId);
      spawnPayload(restoreOkPayload({ extraSegments: segments }));
      const { events, value } = await observe(() =>
        reader.readRestoreProjection(sessionId, {
          replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
        }),
      );
      expect(events[0]?.mode).toBe('fallback');
      expect(events[0]?.reason).toBe('invalid_restore_payload');
      expect(value?.runtime).toBeDefined();
    });
  }

  it('falls back when pageUuids have no segment entries', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000012';
    await smallFixture(sessionId);
    spawnPayload(
      pageOkPayload({
        pageUuids: ['r3', 'r4'],
        segments: [],
        hasMore: true,
        nextPosition: 6,
      }),
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when goalStateBeforeUuid has no segment entry', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000013';
    await smallFixture(sessionId);
    spawnPayload(pageOkPayload({ goalStateBeforeUuid: 'r2' }));
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when offset plus length overruns the snapshot', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000014';
    const { size } = await smallFixture(sessionId);
    spawnPayload(pageOkPayload({ segments: [['r3', [[size - 8, 16]]]] }));
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when a referenced restore UUID has no segment entry', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000015';
    await smallFixture(sessionId);
    spawnPayload(restoreOkPayload({ runtimeSelected: [], extraSegments: [] }));
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('falls back when a runtimeSelected segment is out of bounds', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000016';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r3', 1, [[10_000_000, 16]]]],
        extraSegments: [['r0', [firstRecordSegment]]],
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('logs the fallback reason when the helper exits non-zero', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000017';
    await smallFixture(sessionId);
    setNativeTranscriptSelectSpawnForTest(
      asSpawn(() => {
        const child = fakeChild();
        queueMicrotask(() => {
          child.emit('close', 1);
        });
        return child;
      }),
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('exit_1');
    expect(value.records.length).toBeGreaterThan(0);
    expect(
      warnCalls.some(
        (message) =>
          message.includes('select-transcript-page') &&
          message.includes('exit_1'),
      ),
    ).toBe(true);
  });

  it('falls back when a segment exceeds maxLineBytes but fits the snapshot', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000018';
    const { size } = await smallFixture(sessionId);
    // length > maxLineBytes (4096) yet offset + length <= snapshotSize, so the
    // maxLineBytes clause is the sole rejecting condition.
    const length = size - 100;
    expect(length).toBeGreaterThan(4096);
    spawnPayload(pageOkPayload({ segments: [['r3', [[0, length]]]] }));
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when a replay UUID is present only outside runtimeSelected', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000019';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        extraSegments: [['rep1', [[0, 16]]]],
        roles: rolesWith({ replay: replayWith({ uuids: ['rep1'] }) }),
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  for (const key of [
    'tokenUuid',
    'attributionUuid',
    'parentSessionUuid',
    'sessionSourceUuid',
    'lastAssistantUuid',
  ]) {
    it(`falls back when ${key} is present only outside runtimeSelected`, async () => {
      const sessionId = '77777777-7777-4777-8777-00000000001f';
      const { firstRecordSegment } = await smallFixture(sessionId);
      spawnPayload(
        restoreOkPayload({
          runtimeSelected: [['r0', 1, [firstRecordSegment]]],
          extraSegments: [['p1', [[0, 16]]]],
          roles: rolesWith({ [key]: 'p1' }),
        }),
      );
      const { events, value } = await observe(() =>
        reader.readRestoreProjection(sessionId, {
          replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
        }),
      );
      expect(events[0]?.mode).toBe('fallback');
      expect(events[0]?.reason).toBe('invalid_restore_payload');
      expect(value?.runtime).toBeDefined();
    });
  }

  it('falls back when sourcesUuid has no segment entry', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000002e';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        roles: rolesWith({ sourcesUuid: 's1' }),
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('falls back when page goalStateBeforeUuid is outside segments', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000001a';
    await smallFixture(sessionId);
    spawnPayload(
      pageOkPayload({
        goalStateBeforeUuid: 'goal1',
        segments: [['r3', [[0, 16]]]],
        extraSegments: [['goal1', [[0, 16]]]],
      }),
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when an artifact UUID has no segment entry', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000001b';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        roles: rolesWith({ artifactUuids: ['art1'] }),
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('falls back when a goal UUID has no segment entry', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000020';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        roles: rolesWith({ goalUuids: ['g1'] }),
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('falls back when a replayGoal UUID has no segment entry', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000021';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        roles: rolesWith({ replayGoalUuids: ['rg1'] }),
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('falls back when replay goalStateBeforeUuid has no segment entry', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000001c';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        roles: rolesWith({
          replay: replayWith({ goalStateBeforeUuid: 'gs1' }),
        }),
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('logs the fallback reason when spawn throws synchronously', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000001d';
    await smallFixture(sessionId);
    setNativeTranscriptSelectSpawnForTest(
      asSpawn(() => {
        throw new Error('synthetic synchronous spawn failure');
      }),
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('spawn_error');
    expect(value.records.length).toBeGreaterThan(0);
    expect(
      warnCalls.some(
        (message) =>
          message.includes('select-transcript-page') &&
          message.includes('synthetic synchronous spawn failure'),
      ),
    ).toBe(true);
  });

  it('does not warn for the permanent no_binary fallback state', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000001e';
    await smallFixture(sessionId);
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '/nonexistent/qwen-session-scan');
    warnCalls.length = 0;
    const first = await observe(() => reader.readPage(sessionId, { limit: 5 }));
    resetSessionTranscriptIndexCacheForTest();
    const second = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(first.events[0]?.reason).toBe('no_binary');
    expect(second.events[0]?.reason).toBe('no_binary');
    expect(first.value.records.length).toBeGreaterThan(0);
    expect(second.value.records.length).toBeGreaterThan(0);
    expect(warnCalls.some((message) => message.includes('no_binary'))).toBe(
      false,
    );
  });

  it('falls back when a page payload carries a malformed extraSegments tuple', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000022';
    await smallFixture(sessionId);
    spawnPayload(pageOkPayload({ extraSegments: [['x', [[0]]]] }));
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when a page payload carries a short runtimeSelected tuple', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000023';
    await smallFixture(sessionId);
    spawnPayload(pageOkPayload({ runtimeSelected: [['x', 1, [[1024]]]] }));
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when a restore goal UUID is carried only by segments', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000024';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        segments: [['g1', [[0, 16]]]],
        roles: rolesWith({ goalUuids: ['g1'] }),
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('falls back when a replayGoal UUID is not among goalUuids', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000025';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        extraSegments: [['rg1', [[0, 16]]]],
        roles: rolesWith({ goalUuids: [], replayGoalUuids: ['rg1'] }),
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('falls back when replay goalStateBeforeUuid is not among goalUuids', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000026';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        extraSegments: [['gs1', [[0, 16]]]],
        roles: rolesWith({
          goalUuids: [],
          replay: replayWith({ goalStateBeforeUuid: 'gs1' }),
        }),
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });

  it('falls back when the page payload omits the requested anchor', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000027';
    const records = chain(sessionId, 8, 1024);
    records[4]!['subtype'] = 'realtime_message';
    await writeRecords(sessionId, records);
    vi.stubEnv('QWEN_TRANSCRIPT_SELECT_MIN_BYTES', '0');
    setSessionTranscriptMaxLineBytesForTest(4096);
    const filePath = reader.getSessionFilePath(sessionId);
    const stats = await fs.stat(filePath);
    const snapshot = encodeSessionTranscriptSnapshot(
      {
        v: 1,
        kind: 'turn_index',
        sessionId,
        fileIdentity: { dev: stats.dev, ino: stats.ino },
        snapshotSize: stats.size,
        leafUuid: 'r7',
        startTime: '2026-06-01T00:00:00.000Z',
        lastUpdated: new Date(stats.mtimeMs).toISOString(),
      },
      workspaceDir,
    );
    // The payload names r5 but omits the requested anchor r4.
    spawnPayload(
      pageOkPayload({ pageUuids: ['r5'], segments: [['r5', [[0, 16]]]] }),
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { atRecordId: 'r4', snapshot, limit: 2 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when pageUuids repeats a UUID', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000028';
    await smallFixture(sessionId);
    spawnPayload(pageOkPayload({ pageUuids: ['r3', 'r3'] }));
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when a UUID carries duplicate segment tuples', async () => {
    const sessionId = '77777777-7777-4777-8777-000000000029';
    await smallFixture(sessionId);
    spawnPayload(
      pageOkPayload({
        segments: [
          [
            'r3',
            [
              [0, 16],
              [0, 16],
              [0, 16],
            ],
          ],
        ],
      }),
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when a pageUuids entry is carried only by extraSegments', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000002a';
    await smallFixture(sessionId);
    spawnPayload(
      pageOkPayload({
        pageUuids: ['r3'],
        segments: [],
        extraSegments: [['r3', [[0, 16]]]],
      }),
    );
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('logs the helper retirement once across two cold reads', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000002b';
    await smallFixture(sessionId);
    let spawnCalls = 0;
    setNativeTranscriptSelectSpawnForTest(
      asSpawn(() => {
        spawnCalls += 1;
        const child = fakeChild();
        queueMicrotask(() => {
          child.emit('close', 2);
        });
        return child;
      }),
    );
    warnCalls.length = 0;
    const first = await observe(() => reader.readPage(sessionId, { limit: 5 }));
    expect(first.events[0]?.reason).toBe('unsupported_subcommand');
    resetSessionTranscriptIndexCacheForTest();
    await reader.readPage(sessionId, { limit: 5 }).catch(() => {});
    // The retired helper is never re-spawned and the retirement is logged once.
    expect(spawnCalls).toBe(1);
    expect(
      warnCalls.filter((message) =>
        message.includes('retired the session-scan helper'),
      ).length,
    ).toBe(1);
    // The permanent retirement reasons must not also emit a per-request
    // fallback warn (pins unsupported_subcommand/no_binary in the filter).
    expect(
      warnCalls.filter((message) =>
        message.includes('fell back to the legacy reader'),
      ).length,
    ).toBe(0);
  });

  it('falls back when a page payload carries a null extraSegments element', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000002c';
    await smallFixture(sessionId);
    spawnPayload(pageOkPayload({ extraSegments: [['x', [null]]] }));
    const { events, value } = await observe(() =>
      reader.readPage(sessionId, { limit: 5 }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_page_payload');
    expect(value.records.length).toBeGreaterThan(0);
  });

  it('falls back when a restore payload carries a malformed segments tuple', async () => {
    const sessionId = '77777777-7777-4777-8777-00000000002d';
    const { firstRecordSegment } = await smallFixture(sessionId);
    spawnPayload(
      restoreOkPayload({
        runtimeSelected: [['r0', 1, [firstRecordSegment]]],
        segments: [['x', [null]]],
      }),
    );
    const { events, value } = await observe(() =>
      reader.readRestoreProjection(sessionId, {
        replay: { kind: 'recent', limit: 5, hideInheritedHistory: false },
      }),
    );
    expect(events[0]?.mode).toBe('fallback');
    expect(events[0]?.reason).toBe('invalid_restore_payload');
    expect(value?.runtime).toBeDefined();
  });
});
