/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { MANAGED_SESSION_HEADER_SUBTYPE } from '../managed-runtime/managed-session-records.js';
import {
  resolveSessionScanner,
  resetSessionScannerCacheForTesting,
  setSessionScannerSpawnForTesting,
  type SessionScannerSpawn,
} from './session-scanner.js';
import {
  clearSessionTranscriptIndexCacheEntriesForTest,
  getSessionTranscriptIndexCacheStatsForTest,
  getSessionTranscriptPersistedIndexCachePathForTest,
  getSessionTranscriptTurnProjectionCachePathForTest,
  getSessionTranscriptTurnProjectionCacheStatsForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
  setSessionTranscriptAvailableHeapBudgetForTest,
  setSessionTranscriptIndexBuildModeHookForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from './session-transcript-reader.js';
import { setPersistedTranscriptIndexBodyDecodeHookForTest } from './session-transcript-index-cache.js';
import {
  buildProjectionUuidBloom,
  clearTurnProjectionCache,
  decodeProjectionUuidBloom,
  encodeProjectionUuidBloom,
  parsePersistedTurnHookProjection,
  PROJECTION_UUID_BLOOM_MAX_ITEMS,
  putCachedTurnProjection,
  serializePersistedTurnHookProjection,
  type CompactTurnHookProjection,
} from './session-transcript-turn-projection.js';
import { PREFIX_CHUNK_SIZE } from './session-transcript-prefix-hash.js';
import { promptUuidBloomMayContain } from './session-prompt-time-sidecar.js';

const SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeRecord(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: SESSION_ID,
    timestamp: '2026-12-09T10:00:00.000Z',
    ...overrides,
  });
}

function makeHookEvent(params: {
  uuid: string;
  parentUuid: string;
  promptId: string;
  executionId: string;
  phase: 'started' | 'ended';
  startedAt: number;
  outcome?: 'success' | 'error';
  timestamp?: string;
}): string {
  return makeRecord({
    uuid: params.uuid,
    parentUuid: params.parentUuid,
    timestamp: params.timestamp ?? '2026-12-09T10:00:02.000Z',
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
        eventName: 'MessageDisplay',
        hookType: 'command',
        name: 'pre-tool-hook',
        source: 'project',
        startedAt: params.startedAt,
        phase: params.phase,
        ...(params.phase === 'ended'
          ? {
              endedAt: params.startedAt + 25,
              durationMs: 25,
              outcome: params.outcome ?? 'success',
            }
          : {}),
      },
    },
  });
}

describe('session-transcript-turn-projection', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let runtimeDir: string;
  let chatsDir: string;
  let filePath: string;
  let prevRuntimeDir: string | undefined;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-turn-proj-test-'));
    workspaceDir = path.join(tmpDir, 'ws');
    runtimeDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
    prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;

    const storage = new Storage(workspaceDir);
    chatsDir = path.join(storage.getProjectDir(), 'chats');
    await fs.mkdir(chatsDir, { recursive: true });
    filePath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
  });

  afterEach(async () => {
    setPersistedTranscriptIndexBodyDecodeHookForTest(undefined);
    setSessionScannerSpawnForTesting(undefined);
    resetSessionScannerCacheForTesting();
    vi.unstubAllEnvs();
    resetSessionTranscriptIndexCacheForTest();
    if (prevRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function writeLines(lines: string[]): Promise<void> {
    await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  }

  async function appendLines(lines: string[]): Promise<void> {
    await fs.appendFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  }

  function newTrustedReader(): SessionTranscriptReader {
    return new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: true,
    });
  }

  function newColdOracleReader(): SessionTranscriptReader {
    return new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: false,
    });
  }

  it('recovers chapter boundaries from a legacy persisted projection with no navigation times', async () => {
    const first = '2026-12-07T00:00:00.000Z';
    const second = '2026-12-08T00:00:00.000Z';
    await writeLines([
      makeRecord({
        uuid: 'u1',
        parentUuid: null,
        timestamp: first,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'First' }] },
      }),
      makeRecord({
        uuid: 'u2',
        parentUuid: 'u1',
        timestamp: second,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Second' }] },
      }),
    ]);
    const reader = newTrustedReader();
    await reader.readTurnIndexPage(SESSION_ID);
    const projectionPath = getSessionTranscriptTurnProjectionCachePathForTest(
      runtimeDir,
      filePath,
    );
    const projection = parsePersistedTurnHookProjection(
      await fs.readFile(projectionPath, 'utf8'),
      filePath,
    );
    expect(projection?.navigationTurns.map((turn) => turn.timestamp)).toEqual([
      first,
      second,
    ]);
    await fs.writeFile(
      projectionPath,
      serializePersistedTurnHookProjection({
        ...projection!,
        navigationTurns: projection!.navigationTurns.map((turn) => ({
          ...turn,
          timestamp: undefined,
        })),
      }),
    );
    clearSessionTranscriptIndexCacheEntriesForTest();
    const modes: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      modes.push(event),
    );

    const page = await reader.readTurnIndexPage(SESSION_ID, {
      limit: 1,
      chapterTimeZone: 'UTC',
    });
    expect(modes).toContainEqual(expect.objectContaining({ mode: 'disk_hit' }));
    expect(page.turns.map((turn) => turn.turnId)).toEqual(['u2']);
    expect(page.chapters).toMatchObject([
      {
        start: 0,
        endExclusive: 1,
        firstTurnId: 'u1',
        startTime: first,
        closed: true,
      },
      {
        start: 1,
        endExclusive: 2,
        firstTurnId: 'u2',
        startTime: second,
        closed: false,
      },
    ]);
  });

  it('serves turn-index and turn-hooks from .v4.proj.json without hydrating full indexCache and extends append-only across turns, hooks, realtime, scheduled, and turn_result records with exact parity', async () => {
    const prompt1Id = `${SESSION_ID}########1`;
    const prompt3Id = `${SESSION_ID}########3`;
    await writeLines([
      makeRecord({
        uuid: 'u1',
        parentUuid: null,
        timestamp: '2026-12-09T10:00:00.000Z',
        type: 'user',
        promptId: prompt1Id,
        daemonPromptId: 'dp-1',
        message: { role: 'user', parts: [{ text: 'First prompt' }] },
      }),
      makeHookEvent({
        uuid: 'hk1-start',
        parentUuid: 'u1',
        promptId: prompt1Id,
        executionId: 'exec-1',
        phase: 'started',
        startedAt: 1000,
      }),
      makeHookEvent({
        uuid: 'hk1-end',
        parentUuid: 'hk1-start',
        promptId: prompt1Id,
        executionId: 'exec-1',
        phase: 'ended',
        startedAt: 1000,
      }),
      makeRecord({
        uuid: 'a1',
        parentUuid: 'hk1-end',
        timestamp: '2026-12-09T10:00:03.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'First reply' }] },
      }),
      makeRecord({
        uuid: 'u2',
        parentUuid: 'a1',
        timestamp: '2026-12-09T10:00:05.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Open turn without reply' }] },
      }),
    ]);

    const reader = newTrustedReader();
    // Cold build populates both .v4.json and .v4.proj.json.
    const coldTurns = await reader.readTurnIndexPage(SESSION_ID);
    expect(coldTurns.totalTurns).toBe(2);

    const fullCachePath = getSessionTranscriptPersistedIndexCachePathForTest(
      runtimeDir,
      filePath,
    );
    const projCachePath = getSessionTranscriptTurnProjectionCachePathForTest(
      runtimeDir,
      filePath,
    );
    const fullStatBefore = await fs.stat(fullCachePath);
    const projStatBefore = await fs.stat(projCachePath);
    expect(fullStatBefore.isFile()).toBe(true);
    expect(projStatBefore.isFile()).toBe(true);

    // 1. Cold-memory / warm-disk readTurnIndexPage hits .v4.proj.json directly
    // without allocating any full TranscriptIndex in indexCache.
    clearSessionTranscriptIndexCacheEntriesForTest();
    const projEvents: TurnProjectionModeEvent[] = [];
    const buildModes: string[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      projEvents.push(e),
    );
    setSessionTranscriptIndexBuildModeHookForTest((e) =>
      buildModes.push(e.mode),
    );

    const diskTurns = await reader.readTurnIndexPage(SESSION_ID);
    expect(diskTurns).toEqual(coldTurns);
    expect(projEvents.map((e) => e.mode)).toEqual(['disk_hit']);
    expect(buildModes).toEqual([]);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
    expect(getSessionTranscriptTurnProjectionCacheStatsForTest().entries).toBe(
      1,
    );

    // 2. Subsequent readTurnHooksPage hits warm turnProjectionCache (memory_hit)
    // with zero full index allocations.
    projEvents.length = 0;
    const hooks1 = await reader.readTurnHooksPage(SESSION_ID, prompt1Id);
    expect(hooks1?.totalExecutions).toBe(1);
    expect(hooks1?.coverage).toBe('recorded');
    expect(projEvents.map((e) => e.mode)).toEqual(['memory_hit']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    // Turn u2 has no hooks -> 'unrecorded'; unknown prompt -> undefined.
    const u2HistoryId = diskTurns.turns[1]!.historyPromptId!;
    const hooksU2 = await reader.readTurnHooksPage(SESSION_ID, u2HistoryId);
    expect(hooksU2?.coverage).toBe('unrecorded');
    expect(hooksU2?.totalExecutions).toBe(0);
    expect(
      await reader.readTurnHooksPage(SESSION_ID, 'non-existent-prompt'),
    ).toBeUndefined();

    // 3. Append reply to u2 (mutating a turn that started before S1!), a
    // turn_result binding promptId onto u2, a non-conversation custom_title,
    // a realtime turn + realtime assistant reply, a scheduled cron turn, and a
    // new prompt with hook_lifecycle events.
    await appendLines([
      makeRecord({
        uuid: 'a2',
        parentUuid: 'u2',
        timestamp: '2026-12-09T10:00:06.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Reply for open u2' }] },
      }),
      makeRecord({
        uuid: 'tr2',
        parentUuid: 'a2',
        timestamp: '2026-12-09T10:00:07.000Z',
        type: 'system',
        subtype: 'turn_result',
        systemPayload: { promptId: 'tr-prompt-2', status: 'completed' },
      }),
      makeRecord({
        uuid: 'meta-title',
        parentUuid: 'tr2',
        timestamp: '2026-12-09T10:00:08.000Z',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { title: 'Chained title' },
      }),
      makeRecord({
        uuid: 'side-sources',
        parentUuid: null,
        timestamp: '2026-12-09T10:00:08.500Z',
        type: 'system',
        subtype: 'session_sources_snapshot',
        systemPayload: { v: 1, sources: [] },
      }),
      makeRecord({
        uuid: 'rt1',
        parentUuid: 'meta-title',
        timestamp: '2026-12-09T10:00:09.000Z',
        type: 'user',
        subtype: 'realtime_message',
        message: { role: 'user', parts: [{ text: 'Live voice turn' }] },
      }),
      makeRecord({
        uuid: 'rt1-a',
        parentUuid: 'rt1',
        timestamp: '2026-12-09T10:00:10.000Z',
        type: 'assistant',
        subtype: 'realtime_message',
        message: { role: 'model', parts: [{ text: 'Live voice reply' }] },
      }),
      makeRecord({
        uuid: 'cron1',
        parentUuid: 'rt1-a',
        timestamp: '2026-12-09T10:00:11.000Z',
        type: 'user',
        subtype: 'cron',
        systemPayload: { displayText: 'Scheduled check' },
        message: { role: 'user', parts: [{ text: 'Scheduled check' }] },
      }),
      makeRecord({
        uuid: 'u3',
        parentUuid: 'cron1',
        timestamp: '2026-12-09T10:00:12.000Z',
        type: 'user',
        promptId: prompt3Id,
        daemonPromptId: 'dp-3',
        message: { role: 'user', parts: [{ text: 'Third prompt' }] },
      }),
      makeHookEvent({
        uuid: 'hk3-start',
        parentUuid: 'u3',
        promptId: prompt3Id,
        executionId: 'exec-3',
        phase: 'started',
        startedAt: 3000,
      }),
      makeHookEvent({
        uuid: 'hk3-end',
        parentUuid: 'hk3-start',
        promptId: prompt3Id,
        executionId: 'exec-3',
        phase: 'ended',
        startedAt: 3000,
      }),
    ]);

    // Clear memory cache to exercise cross-process disk prefix extension.
    clearSessionTranscriptIndexCacheEntriesForTest();
    projEvents.length = 0;
    buildModes.length = 0;

    const extendedTurns = await reader.readTurnIndexPage(SESSION_ID);
    expect(projEvents.map((e) => e.mode)).toEqual(['incremental']);
    expect(buildModes).toEqual(['incremental']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    // .v4.proj.json was updated while .v4.json remained untouched at S1!
    const fullStatAfter = await fs.stat(fullCachePath);
    expect(fullStatAfter.mtimeMs).toBe(fullStatBefore.mtimeMs);
    expect(fullStatAfter.size).toBe(fullStatBefore.size);

    const extendedHooks3 = await reader.readTurnHooksPage(
      SESSION_ID,
      prompt3Id,
    );
    expect(extendedHooks3?.totalExecutions).toBe(1);
    expect(extendedHooks3?.coverage).toBe('recorded');

    // Verify frozen snapshot pagination works against the compact projection.
    const paged = await reader.readTurnIndexPage(SESSION_ID, {
      snapshot: extendedTurns.snapshot,
      start: 1,
      limit: 2,
    });
    expect(paged.turns).toEqual(extendedTurns.turns.slice(1, 3));

    // Exact bit-for-bit parity against a fresh cold full rebuild.
    clearSessionTranscriptIndexCacheEntriesForTest();
    const oracleReader = newColdOracleReader();
    const oracleTurns = await oracleReader.readTurnIndexPage(SESSION_ID);
    const oracleHooks1 = await oracleReader.readTurnHooksPage(
      SESSION_ID,
      prompt1Id,
    );
    const oracleHooks3 = await oracleReader.readTurnHooksPage(
      SESSION_ID,
      prompt3Id,
    );
    expect(extendedTurns).toEqual(oracleTurns);
    expect(extendedHooks3).toEqual(oracleHooks3);
    expect(hooks1?.executions).toEqual(oracleHooks1?.executions);
    expect(hooks1?.summary).toEqual(oracleHooks1?.summary);

    // Next full readPage extends .v4.json cleanly from S1 -> S2 via chunk_only!
    clearSessionTranscriptIndexCacheEntriesForTest();
    buildModes.length = 0;
    const fullPage = await reader.readPage(SESSION_ID, { limit: 10 });
    expect(fullPage.records.length).toBeGreaterThan(0);
    expect(buildModes).toEqual(['incremental']);
  });

  it.each([
    {
      name: 'non-linear rewind/fork (parentUuid !== currentLeaf)',
      append: () => [
        makeRecord({
          uuid: 'u-fork',
          parentUuid: 'u1',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Forked from u1' }] },
        }),
      ],
      expectedTurns: 2,
    },
    {
      name: 'duplicate UUID fragment caught by Bloom filter (parent matches leaf)',
      append: () => [
        makeRecord({
          uuid: 'u1',
          parentUuid: 'a1',
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'Duplicate UUID on leaf' }],
          },
        }),
      ],
      expectedTurns: 1,
    },
    {
      name: 'malformed JSON line flips sourceReadComplete to false',
      append: () => ['{malformed-json-line'],
      expectedTurns: 1,
    },
    {
      name: 'foreign sessionId record',
      append: () => [
        makeRecord({
          uuid: 'u-foreign',
          parentUuid: 'a1',
          sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'Foreign session' }] },
        }),
      ],
      expectedError: SessionTranscriptSnapshotUnavailableError,
    },
    {
      name: 'side_task session_source record',
      append: () => [
        makeRecord({
          uuid: 'src-side',
          parentUuid: 'a1',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'side_task' },
        }),
      ],
      expectedTurns: 0,
    },
    {
      name: 'deleted_telemetry system record',
      append: () => [
        makeRecord({
          uuid: 'del-1',
          parentUuid: 'a1',
          type: 'system',
          subtype: 'ui_telemetry',
          deletedTelemetryPromptIds: [`${SESSION_ID}########1`],
        }),
      ],
      expectedTurns: 1,
    },
    {
      name: 'managed_session_header record',
      append: () => [
        makeRecord({
          uuid: 'mng-hdr',
          parentUuid: null,
          type: 'system',
          subtype: MANAGED_SESSION_HEADER_SUBTYPE,
          systemPayload: { version: 1, sessionId: SESSION_ID },
        }),
      ],
      expectedError: SessionTranscriptSnapshotUnavailableError,
    },
  ])(
    'fails closed to full index build on $name and preserves exact parity',
    async ({ append, expectedTurns, expectedError }) => {
      await writeLines([
        makeRecord({
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          daemonPromptId: 'dp-1',
          message: { role: 'user', parts: [{ text: 'Base prompt' }] },
        }),
        makeRecord({
          uuid: 'a1',
          parentUuid: 'u1',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'Base reply' }] },
        }),
      ]);

      const reader = newTrustedReader();
      await reader.readTurnIndexPage(SESSION_ID);
      await appendLines(append());

      clearSessionTranscriptIndexCacheEntriesForTest();
      const projEvents: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) =>
        projEvents.push(e),
      );

      if (expectedError) {
        await expect(
          reader.readTurnIndexPage(SESSION_ID),
        ).rejects.toBeInstanceOf(expectedError);
        expect(projEvents.map((e) => e.mode)).toEqual(['fallback']);
        clearSessionTranscriptIndexCacheEntriesForTest();
        await expect(
          newColdOracleReader().readTurnIndexPage(SESSION_ID),
        ).rejects.toBeInstanceOf(expectedError);
        return;
      }

      const result = await reader.readTurnIndexPage(SESSION_ID);
      expect(projEvents.map((e) => e.mode)).toEqual(['fallback']);
      expect(result.totalTurns).toBe(expectedTurns);

      clearSessionTranscriptIndexCacheEntriesForTest();
      const oracle = await newColdOracleReader().readTurnIndexPage(SESSION_ID);
      expect(result).toEqual(oracle);
    },
  );

  it('fails closed on equal-length in-place prefix tampering followed by append', async () => {
    const initial = [
      makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'ORIGINAL_TEXT_0001' }] },
      }),
      makeRecord({
        uuid: 'a1',
        parentUuid: 'u1',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Original reply' }] },
      }),
    ];
    await writeLines(initial);

    const reader = newTrustedReader();
    const first = await reader.readTurnIndexPage(SESSION_ID);
    expect(first.turns[0]?.label).toBe('ORIGINAL_TEXT_0001');

    // Equal-length prefix tamper + append while preserving inode.
    const tampered = initial[0]!.replace(
      'ORIGINAL_TEXT_0001',
      'TAMPERED_TEXT_9999',
    );
    const appended = makeRecord({
      uuid: 'u2',
      parentUuid: 'a1',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'Second turn' }] },
    });
    const fh = await fs.open(filePath, 'r+');
    try {
      const payload = Buffer.from(
        `${[tampered, initial[1]!, appended].join('\n')}\n`,
        'utf8',
      );
      await fh.write(payload, 0, payload.length, 0);
    } finally {
      await fh.close();
    }

    const projEvents: TurnProjectionModeEvent[] = [];
    const buildModes: string[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      projEvents.push(e),
    );
    setSessionTranscriptIndexBuildModeHookForTest((e) =>
      buildModes.push(e.mode),
    );

    const after = await reader.readTurnIndexPage(SESSION_ID);
    expect(projEvents.map((e) => e.mode)).toEqual(['fallback']);
    expect(buildModes).toEqual(['full']);
    expect(after.totalTurns).toBe(2);
    expect(after.turns[0]?.label).toBe('TAMPERED_TEXT_9999');
  });

  it('self-heals a corrupted .v4.proj.json from an intact .v4.json so subsequent reads hit disk_hit', async () => {
    await writeLines([
      makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Heal me' }] },
      }),
    ]);

    const reader = newTrustedReader();
    await reader.readTurnIndexPage(SESSION_ID);

    const projCachePath = getSessionTranscriptTurnProjectionCachePathForTest(
      runtimeDir,
      filePath,
    );
    await fs.writeFile(projCachePath, '{corrupt-proj', 'utf8');
    clearSessionTranscriptIndexCacheEntriesForTest();

    const projEvents: TurnProjectionModeEvent[] = [];
    const buildModes: string[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      projEvents.push(e),
    );
    setSessionTranscriptIndexBuildModeHookForTest((e) =>
      buildModes.push(e.mode),
    );

    // Fallback hits valid .v4.json (0 builds) and rewrites healed .v4.proj.json.
    const res1 = await reader.readTurnIndexPage(SESSION_ID);
    expect(res1.turns[0]?.label).toBe('Heal me');
    expect(projEvents.map((e) => e.mode)).toEqual(['fallback']);
    expect(buildModes).toEqual([]);

    // Next cold-memory read hits the healed .v4.proj.json directly.
    clearSessionTranscriptIndexCacheEntriesForTest();
    projEvents.length = 0;
    const res2 = await reader.readTurnIndexPage(SESSION_ID);
    expect(res2).toEqual(res1);
    expect(projEvents.map((e) => e.mode)).toEqual(['disk_hit']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a symlink swap on a cached compact projection even when 0 turns exist',
    async () => {
      await writeLines([
        makeRecord({
          uuid: 'meta-only',
          parentUuid: null,
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'interactive' },
        }),
      ]);
      const reader = newTrustedReader();
      const first = await reader.readTurnIndexPage(SESSION_ID);
      expect(first.totalTurns).toBe(0);

      // Move real file aside and replace path with a symlink to it (same inode).
      const movedPath = path.join(chatsDir, 'moved-target.jsonl');
      await fs.rename(filePath, movedPath);
      await fs.symlink(movedPath, filePath);

      await expect(reader.readTurnIndexPage(SESSION_ID)).rejects.toBeInstanceOf(
        SessionTranscriptSnapshotUnavailableError,
      );
    },
  );

  it('fails closed when extending a 0-conversation-record base with the first conversation turn', async () => {
    await writeLines([
      makeRecord({
        uuid: 'side-only',
        parentUuid: null,
        type: 'system',
        subtype: 'session_sources_snapshot',
        systemPayload: { v: 1, sources: [] },
      }),
    ]);

    const reader = newTrustedReader();
    const first = await reader.readTurnIndexPage(SESSION_ID);
    expect(first.totalTurns).toBe(0);

    await appendLines([
      makeRecord({
        uuid: 'u1',
        parentUuid: 'side-only',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'First real turn' }] },
      }),
    ]);

    clearSessionTranscriptIndexCacheEntriesForTest();
    const projEvents: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      projEvents.push(e),
    );
    const second = await reader.readTurnIndexPage(SESSION_ID);
    expect(projEvents.map((e) => e.mode)).toEqual(['fallback']);
    expect(second.totalTurns).toBe(1);
    expect(second.turns[0]?.label).toBe('First real turn');

    clearSessionTranscriptIndexCacheEntriesForTest();
    const oracle = await newColdOracleReader().readTurnIndexPage(SESSION_ID);
    expect(second).toEqual(oracle);
  });

  it('rejects malformed or tampered serialized compact turn projections', () => {
    const valid: CompactTurnHookProjection = {
      filePath,
      fileIdentity: { dev: 1, ino: 2 },
      snapshotSize: 2048,
      lastUpdated: '2026-12-09T10:00:00.000Z',
      startTime: '2026-12-09T10:00:00.000Z',
      rawStartTime: '2026-12-09T10:00:00.000Z',
      leafUuid: 'a1',
      sourceReadComplete: true,
      hasGaps: false,
      hasManagedHeader: false,
      replayLength: 2,
      physicalRecordCount: 2,
      navigationTurns: [
        {
          turnId: 'u1',
          replayPosition: 0,
          kind: 'prompt',
          promptId: 'dp-1',
          historyPromptId: 'dp-1',
          finalAssistantRecordId: 'a1',
          turnSegments: [
            { offset: 0, length: 100, sequence: 0, fragmentIndex: 0 },
          ],
          finalAssistantSegments: [
            { offset: 101, length: 120, sequence: 1, fragmentIndex: 0 },
          ],
        },
      ],
      currentPromptTurnIndex: 0,
      turnPromptIds: new Set(['dp-1']),
      hookRecordsByPromptId: new Map([
        [
          'dp-1',
          [
            {
              uuid: 'hk1',
              segments: [
                { offset: 222, length: 80, sequence: 2, fragmentIndex: 0 },
              ],
            },
          ],
        ],
      ]),
      appendState: {
        endsWithNewline: true,
        prefixSha256: 'a'.repeat(64),
        chunkDigest: {
          chunkSize: PREFIX_CHUNK_SIZE,
          totalLength: 2048,
          fullChunkHashes: Buffer.alloc(0),
          chunkRoot: 'c'.repeat(64),
        },
      },
    };

    const raw = serializePersistedTurnHookProjection(valid);
    const parsed = parsePersistedTurnHookProjection(raw, filePath);
    expect(parsed).toEqual(valid);

    // Wrong path rejected.
    expect(
      parsePersistedTurnHookProjection(raw, `${filePath}.other`),
    ).toBeUndefined();

    // Tampered body rejected by SHA-256.
    const [hdr, body] = raw.trimEnd().split('\n');
    expect(
      parsePersistedTurnHookProjection(
        `${hdr}\n${body!.replace('dp-1', 'dp-9')}\n`,
        filePath,
      ),
    ).toBeUndefined();

    // Out-of-bounds segment rejected even if SHA-256 were bypassed.
    const badSegProj: CompactTurnHookProjection = {
      ...valid,
      navigationTurns: [
        {
          ...valid.navigationTurns[0]!,
          turnSegments: [
            { offset: 2000, length: 100, sequence: 0, fragmentIndex: 0 },
          ],
        },
      ],
    };
    const badRaw = serializePersistedTurnHookProjection(badSegProj);
    expect(parsePersistedTurnHookProjection(badRaw, filePath)).toBeUndefined();

    // Defense-in-depth: putCachedTurnProjection refuses Managed projections.
    const managedProj: CompactTurnHookProjection = {
      ...valid,
      hasManagedHeader: true,
    };
    putCachedTurnProjection(managedProj);
    expect(getSessionTranscriptTurnProjectionCacheStatsForTest().entries).toBe(
      0,
    );
  });

  it('keeps large 2,000-record linear appends on the incremental projection fast path without Bloom FP cliffs and supports >120k distinct UUIDs up to 1,000,000', async () => {
    // 1. 2,000-record linear append on a 10-turn base stays incremental (Verify F1).
    const baseLines: string[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 10; i++) {
      const uid = `u-base-${i}`;
      const aid = `a-base-${i}`;
      baseLines.push(
        makeRecord({
          uuid: uid,
          parentUuid: prev,
          type: 'user',
          message: { role: 'user', parts: [{ text: `turn ${i}` }] },
        }),
        makeRecord({
          uuid: aid,
          parentUuid: uid,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: `reply ${i}` }] },
        }),
      );
      prev = aid;
    }
    await writeLines(baseLines);
    const reader = newTrustedReader();
    const initial = await reader.readTurnIndexPage(SESSION_ID);
    expect(initial.totalTurns).toBe(10);

    const deltaLines: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const id = `tel-delta-${i}`;
      deltaLines.push(
        makeRecord({
          uuid: id,
          parentUuid: prev,
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: { 'event.name': 'request_lifecycle', seq: i },
          },
        }),
      );
      prev = id;
    }
    deltaLines.push(
      makeRecord({
        uuid: 'u-after-2000',
        parentUuid: prev,
        type: 'user',
        message: {
          role: 'user',
          parts: [{ text: 'turn after 2000 telemetry' }],
        },
      }),
    );
    await appendLines(deltaLines);

    clearSessionTranscriptIndexCacheEntriesForTest();
    const projEvents: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      projEvents.push(e),
    );
    const after = await reader.readTurnIndexPage(SESSION_ID);
    expect(projEvents.map((e) => e.mode)).toEqual(['incremental']);
    expect(after.totalTurns).toBe(11);
    expect(after.turns[10]?.label).toBe('turn after 2000 telemetry');
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    // 2. Projection Bloom supports >120k items (up to PROJECTION_UUID_BLOOM_MAX_ITEMS)
    // with 0 false negatives across every member, pins hashes === 14 at decode,
    // and fails closed above the 1,000,000 ceiling.
    const count = 150_000;
    function* genUuids(n: number) {
      for (let i = 0; i < n; i++) yield `uuid-${i}`;
    }
    const bigBloom = buildProjectionUuidBloom(genUuids(count), count);
    expect(bigBloom).toBeDefined();
    expect(bigBloom!.count).toBe(count);
    const encoded = encodeProjectionUuidBloom(bigBloom!);
    expect(encoded).toBeDefined();
    const decoded = decodeProjectionUuidBloom(encoded);
    expect(decoded).toEqual(bigBloom);
    for (const uuid of genUuids(count)) {
      if (!promptUuidBloomMayContain(decoded!, uuid)) {
        throw new Error(`Unexpected Bloom false negative for ${uuid}`);
      }
    }
    expect(
      decodeProjectionUuidBloom({ ...encoded!, hashes: 13 }),
    ).toBeUndefined();
    expect(
      decodeProjectionUuidBloom({ ...encoded!, hashes: 15 }),
    ).toBeUndefined();
    expect(
      buildProjectionUuidBloom([], PROJECTION_UUID_BLOOM_MAX_ITEMS + 1),
    ).toBeUndefined();
  });

  it('rejects with SessionTranscriptTooLargeError before body decode when intact authenticated header.est exceeds heap budget, while falling back on tampered header.est', async () => {
    // Write enough turns so the in-memory projection estimate (header.est)
    // naturally exceeds the on-disk .v4.proj.json size, allowing us to set a
    // heap budget strictly between st.size and header.est.
    const lines: string[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 40; i++) {
      const uid = `bud-u-${i}`;
      const aid = `bud-a-${i}`;
      lines.push(
        makeRecord({
          uuid: uid,
          parentUuid: prev,
          type: 'user',
          daemonPromptId: `bud-dp-${i}`,
          message: { role: 'user', parts: [{ text: `Budget prompt ${i}` }] },
        }),
        makeRecord({
          uuid: aid,
          parentUuid: uid,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: `Budget reply ${i}` }] },
        }),
      );
      prev = aid;
    }
    await writeLines(lines);

    const reader = newTrustedReader();
    await reader.readTurnIndexPage(SESSION_ID);

    const projPath = getSessionTranscriptTurnProjectionCachePathForTest(
      runtimeDir,
      filePath,
    );
    const raw = await fs.readFile(projPath, 'utf8');
    const projStat = await fs.stat(projPath);
    const [hdrLine, bodyLine] = raw.trimEnd().split('\n');
    const hdr = JSON.parse(hdrLine!) as Record<string, unknown>;
    const intactEst = hdr['est'] as number;
    expect(intactEst).toBeGreaterThan(projStat.size);

    // 1. Positive budget_exceeded -> SessionTranscriptTooLargeError gate:
    // intact authenticated envelope with heap budget between file size and
    // intact header.est must reject before decoding body JSON and without
    // falling back to full index build.
    clearSessionTranscriptIndexCacheEntriesForTest();
    const budgetBetweenSizeAndEst = Math.floor((projStat.size + intactEst) / 2);
    expect(budgetBetweenSizeAndEst).toBeGreaterThan(projStat.size);
    expect(budgetBetweenSizeAndEst).toBeLessThan(intactEst);
    setSessionTranscriptAvailableHeapBudgetForTest(budgetBetweenSizeAndEst);
    let bodyDecodes = 0;
    setPersistedTranscriptIndexBodyDecodeHookForTest(() => {
      bodyDecodes += 1;
    });
    const budgetEvents: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      budgetEvents.push(e),
    );
    await expect(reader.readTurnIndexPage(SESSION_ID)).rejects.toThrow(
      SessionTranscriptTooLargeError,
    );
    expect(bodyDecodes).toBe(0);
    expect(budgetEvents).toEqual([]);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
    setPersistedTranscriptIndexBodyDecodeHookForTest(undefined);

    // 2. Tampered header.est (invalid envelope SHA-256) must fail SHA-256 first
    // and fall back cleanly instead of throwing 413.
    hdr['est'] = 999_999_999;
    await fs.writeFile(
      projPath,
      `${JSON.stringify(hdr)}\n${bodyLine}\n`,
      'utf8',
    );

    clearSessionTranscriptIndexCacheEntriesForTest();
    setSessionTranscriptAvailableHeapBudgetForTest(64 * 1024 * 1024);
    const projEvents: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      projEvents.push(e),
    );
    const healed = await reader.readTurnIndexPage(SESSION_ID, { limit: 100 });
    expect(projEvents.map((e) => e.mode)).toEqual(['fallback']);
    expect(healed.totalTurns).toBe(40);
    expect(healed.turns[0]?.label).toBe('Budget prompt 0');
  });

  it('evicts superseded shorter snapshots of the same live file identity without displacing sibling sessions', async () => {
    const siblingSid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const siblingPath = path.join(chatsDir, `${siblingSid}.jsonl`);
    await fs.writeFile(
      siblingPath,
      `${JSON.stringify({
        uuid: 'sib-u1',
        parentUuid: null,
        sessionId: siblingSid,
        timestamp: '2026-12-09T10:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Sibling session prompt' }] },
      })}\n`,
      'utf8',
    );

    await writeLines([
      makeRecord({
        uuid: 's-u0',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Primary prompt 0' }] },
      }),
    ]);

    const reader = newTrustedReader();
    await reader.readTurnIndexPage(siblingSid);
    await reader.readTurnIndexPage(SESSION_ID);
    expect(getSessionTranscriptTurnProjectionCacheStatsForTest().entries).toBe(
      2,
    );

    // Five sequential appends on SESSION_ID bound retention to two snapshots per
    // file identity (newest + newest shorter, so a backward frozen cursor keeps
    // its projection), i.e. 3 entries total with the sibling.
    let prev = 's-u0';
    let frozenCursor: string | undefined;
    for (let i = 1; i <= 5; i++) {
      const uid = `s-u${i}`;
      await appendLines([
        makeRecord({
          uuid: uid,
          parentUuid: prev,
          type: 'user',
          message: { role: 'user', parts: [{ text: `Primary prompt ${i}` }] },
        }),
      ]);
      prev = uid;
      const page = await reader.readTurnIndexPage(SESSION_ID);
      expect(page.totalTurns).toBe(i + 1);
      expect(
        getSessionTranscriptTurnProjectionCacheStatsForTest().entries,
      ).toBe(3);
      if (i === 4) frozenCursor = page.snapshot;
    }

    // The snapshot admitted just before the newest one must still serve a frozen
    // backward page from memory rather than falling back to a full rebuild.
    expect(frozenCursor).toBeDefined();
    const frozenEvents: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      frozenEvents.push(e),
    );
    const frozenPage = await reader.readTurnIndexPage(SESSION_ID, {
      snapshot: frozenCursor,
      start: 0,
    });
    setSessionTranscriptTurnProjectionModeHookForTest(undefined);
    expect(frozenPage.totalTurns).toBe(5);
    expect(frozenEvents.map((e) => e.mode)).toEqual(['memory_hit']);

    // Sibling session remains warm in turnProjectionCache even if full indexCache
    // had never cached it on a fresh cold-memory read: prove by warming sibling
    // via disk_hit after clearing caches, then running appends on SESSION_ID.
    clearSessionTranscriptIndexCacheEntriesForTest();
    await reader.readTurnIndexPage(siblingSid);
    await reader.readTurnIndexPage(SESSION_ID);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
    expect(getSessionTranscriptTurnProjectionCacheStatsForTest().entries).toBe(
      2,
    );

    await appendLines([
      makeRecord({
        uuid: 's-u6',
        parentUuid: prev,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Primary prompt 6' }] },
      }),
    ]);
    await reader.readTurnIndexPage(SESSION_ID);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
    expect(getSessionTranscriptTurnProjectionCacheStatsForTest().entries).toBe(
      3,
    );

    const sibEvents: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => sibEvents.push(e));
    const sibPage = await reader.readTurnIndexPage(siblingSid);
    expect(sibPage.turns[0]?.label).toBe('Sibling session prompt');
    expect(sibEvents.map((e) => e.mode)).toEqual(['memory_hit']);
  });

  it('rejects malformed abl/ad anchor metadata pairs in parsePersistedTurnHookProjection', async () => {
    await writeLines([
      makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Anchor bounds prompt' }] },
      }),
      makeRecord({
        uuid: 'title-end',
        parentUuid: 'u1',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { title: 'Titled' },
      }),
    ]);
    const reader = newTrustedReader();
    await reader.readTurnIndexPage(SESSION_ID);

    const projPath = getSessionTranscriptTurnProjectionCachePathForTest(
      runtimeDir,
      filePath,
    );
    const validRaw = await fs.readFile(projPath, 'utf8');
    const validParsed = parsePersistedTurnHookProjection(validRaw, filePath);
    expect(validParsed?.anchorBaseLeafUuid).toBe('u1');
    expect(validParsed?.anchorDepth).toBe(1);

    const [hdrLine, bodyLine] = validRaw.trimEnd().split('\n');
    const baseHdr = JSON.parse(hdrLine!) as Record<string, unknown>;
    const baseBody = JSON.parse(bodyLine!) as Record<string, unknown>;
    const { createHash } = await import('node:crypto');
    const reseal = (mutatedBody: Record<string, unknown>): string => {
      const nb = JSON.stringify(mutatedBody);
      const canon = JSON.stringify({
        v: baseHdr['v'],
        fp: baseHdr['fp'],
        id: baseHdr['id'],
        sz: baseHdr['sz'],
        lu: baseHdr['lu'],
        est: baseHdr['est'],
      });
      const nh = {
        ...baseHdr,
        sha256: createHash('sha256')
          .update(`${canon}\n${nb}`, 'utf8')
          .digest('hex'),
      };
      return `${JSON.stringify(nh)}\n${nb}\n`;
    };

    const invalidCases: Array<Record<string, unknown>> = [
      // abl === leaf
      { ...baseBody, abl: baseBody['leaf'], ad: 1 },
      // ad < 1
      { ...baseBody, abl: 'u1', ad: 0 },
      // ad >= replayLength
      { ...baseBody, abl: 'u1', ad: baseBody['rl'] },
      // abl present without ad
      (() => {
        const copy = { ...baseBody };
        delete copy['ad'];
        return copy;
      })(),
      // ad present without abl
      (() => {
        const copy = { ...baseBody };
        delete copy['abl'];
        return copy;
      })(),
    ];
    for (const badBody of invalidCases) {
      expect(
        parsePersistedTurnHookProjection(reseal(badBody), filePath),
      ).toBeUndefined();
    }
  });

  it('stays incremental across sibling and chained custom_title/session_source metadata re-anchors with exact replayPosition parity (R1-4)', async () => {
    await writeLines([
      makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        daemonPromptId: 'dp-1',
        message: { role: 'user', parts: [{ text: 'First prompt' }] },
      }),
      makeRecord({
        uuid: 'a1',
        parentUuid: 'u1',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'First reply' }] },
      }),
    ]);

    const reader = newTrustedReader();
    await reader.readTurnIndexPage(SESSION_ID);

    // 1. Single delta spanning a real chatRecordingService sibling re-anchor
    // (updateActiveTail=false -> custom_title and next user both parent on a1).
    await appendLines([
      makeRecord({
        uuid: 'title-1',
        parentUuid: 'a1',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { title: 'Titled session' },
      }),
      makeRecord({
        uuid: 'u2',
        parentUuid: 'a1',
        type: 'user',
        daemonPromptId: 'dp-2',
        message: {
          role: 'user',
          parts: [{ text: 'Second prompt after sibling anchor' }],
        },
      }),
      makeRecord({
        uuid: 'a2',
        parentUuid: 'u2',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Second reply' }] },
      }),
    ]);

    clearSessionTranscriptIndexCacheEntriesForTest();
    const events1: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => events1.push(e));
    const page1 = await reader.readTurnIndexPage(SESSION_ID);
    expect(events1.map((e) => e.mode)).toEqual(['incremental']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    clearSessionTranscriptIndexCacheEntriesForTest();
    const cold1 = await newColdOracleReader().readTurnIndexPage(SESSION_ID);
    expect(page1).toEqual(cold1);
    const projPath = getSessionTranscriptTurnProjectionCachePathForTest(
      runtimeDir,
      filePath,
    );
    // title-1 dropped off the active chain, so u2 sits at replayPosition 2 (not 3).
    const parsed1 = parsePersistedTurnHookProjection(
      await fs.readFile(projPath, 'utf8'),
      filePath,
    );
    expect(parsed1?.navigationTurns.map((t) => t.replayPosition)).toEqual([
      0, 2,
    ]);

    // 2. Poll ending ON a sibling metadata re-anchor persists abl/ad to .v4.proj.json,
    // then a fresh reader appends a sibling user turn parented on pre-anchor a2.
    await appendLines([
      makeRecord({
        uuid: 'src-2',
        parentUuid: 'a2',
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType: 'interactive' },
      }),
    ]);
    clearSessionTranscriptIndexCacheEntriesForTest();
    const events2: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => events2.push(e));
    const page2 = await reader.readTurnIndexPage(SESSION_ID);
    expect(events2.map((e) => e.mode)).toEqual(['incremental']);
    expect(page2.totalTurns).toBe(2);
    const parsed2 = parsePersistedTurnHookProjection(
      await fs.readFile(projPath, 'utf8'),
      filePath,
    );
    expect(parsed2?.leafUuid).toBe('src-2');
    expect(parsed2?.anchorBaseLeafUuid).toBe('a2');
    expect(parsed2?.anchorDepth).toBe(1);

    // Force fresh disk load from .v4.proj.json (carrying abl='a2', ad=1) before appending u3.
    await appendLines([
      makeRecord({
        uuid: 'u3',
        parentUuid: 'a2',
        type: 'user',
        daemonPromptId: 'dp-3',
        message: {
          role: 'user',
          parts: [{ text: 'Third prompt across persisted anchor' }],
        },
      }),
    ]);
    clearSessionTranscriptIndexCacheEntriesForTest();
    const events3: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => events3.push(e));
    const page3 = await reader.readTurnIndexPage(SESSION_ID);
    expect(events3.map((e) => e.mode)).toEqual(['incremental']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    clearSessionTranscriptIndexCacheEntriesForTest();
    const cold3 = await newColdOracleReader().readTurnIndexPage(SESSION_ID);
    expect(page3).toEqual(cold3);
    const parsed3 = parsePersistedTurnHookProjection(
      await fs.readFile(projPath, 'utf8'),
      filePath,
    );
    expect(parsed3?.navigationTurns.map((t) => t.replayPosition)).toEqual([
      0, 2, 4,
    ]);

    // 3. Chained metadata re-anchor (u4 chains off title-3) stays incremental with exact position.
    await appendLines([
      makeRecord({
        uuid: 'title-3',
        parentUuid: 'u3',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { title: 'Chained title' },
      }),
      makeRecord({
        uuid: 'u4',
        parentUuid: 'title-3',
        type: 'user',
        daemonPromptId: 'dp-4',
        message: { role: 'user', parts: [{ text: 'Chained after title-3' }] },
      }),
    ]);
    clearSessionTranscriptIndexCacheEntriesForTest();
    const events4: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => events4.push(e));
    const page4 = await reader.readTurnIndexPage(SESSION_ID);
    expect(events4.map((e) => e.mode)).toEqual(['incremental']);
    clearSessionTranscriptIndexCacheEntriesForTest();
    const cold4 = await newColdOracleReader().readTurnIndexPage(SESSION_ID);
    expect(page4).toEqual(cold4);
    const parsed4 = parsePersistedTurnHookProjection(
      await fs.readFile(projPath, 'utf8'),
      filePath,
    );
    expect(parsed4?.navigationTurns.map((t) => t.replayPosition)).toEqual([
      0, 2, 4, 6,
    ]);
  });

  it('exercises the Rust append branch and resets delta accumulators cleanly on mid-stream Rust failure (R1-8)', async () => {
    // Base >= 16x delta so a mid-stream Rust failure takes the JS incremental
    // reset path (`acc = createDeltaAcc()`) rather than returning undefined.
    const baseRecords: string[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 20; i++) {
      const uuid = `base-${i}`;
      baseRecords.push(
        makeRecord({
          uuid,
          parentUuid: prev,
          type: i % 2 === 0 ? 'user' : 'assistant',
          message: {
            role: i % 2 === 0 ? 'user' : 'model',
            parts: [{ text: `base-${i}-${'x'.repeat(240)}` }],
          },
        }),
      );
      prev = uuid;
    }
    await writeLines(baseRecords);

    const reader = newTrustedReader();
    await reader.readTurnIndexPage(SESSION_ID);

    const hasScanner = resolveSessionScanner() !== undefined;
    if (hasScanner) {
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1');
      await appendLines([
        makeRecord({
          uuid: 'rust-u1',
          parentUuid: prev,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'rust delta prompt' }] },
        }),
      ]);
      prev = 'rust-u1';

      clearSessionTranscriptIndexCacheEntriesForTest();
      const rustEvents: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) =>
        rustEvents.push(e),
      );
      const rustPage = await reader.readTurnIndexPage(SESSION_ID);
      expect(rustEvents.map((e) => e.mode)).toEqual(['incremental']);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

      clearSessionTranscriptIndexCacheEntriesForTest();
      const coldRust =
        await newColdOracleReader().readTurnIndexPage(SESSION_ID);
      expect(rustPage).toEqual(coldRust);
    }

    // Mid-stream Rust crash after emitting delta line 1: JS fallback must reset
    // `acc` via createDeltaAcc() so deltaSeenUuids does not trip on line 1.
    const baseSizeBeforeCrash = (await fs.stat(filePath)).size;
    const crashLine1 = makeRecord({
      uuid: 'crash-u1',
      parentUuid: prev,
      type: 'user',
      message: { role: 'user', parts: [{ text: 'after rust crash 1' }] },
    });
    const crashLine2 = makeRecord({
      uuid: 'crash-a1',
      parentUuid: 'crash-u1',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'after rust crash 2' }] },
    });
    const deltaPayload = `${crashLine1}\n${crashLine2}\n`;
    await appendLines([crashLine1, crashLine2]);

    // Targets that ship no session-scan binary (win32, x64-darwin) never reach
    // the Rust pass, so the injected crash cannot exercise the accumulator
    // reset there. Skip this leg explicitly instead of asserting a plain-JS
    // outcome that would stay green with the reset deleted.
    if (!hasScanner) return;

    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1');
    let spawnCalls = 0;
    setSessionScannerSpawnForTesting((() => {
      spawnCalls += 1;
      const proc = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => true;
      queueMicrotask(() => {
        proc.stdout.write(
          `${JSON.stringify({ version: 1, bytesRead: Buffer.byteLength(deltaPayload), endsWithNewline: true, projection: 'compact-turn-v2' })}\n`,
        );
        proc.stdout.write(
          `#proj\t${JSON.stringify({
            version: 1,
            status: 'ok',
            startTimeCandidates: [],
            baseLeaf: 'crash-u1',
            anchorLeaf: null,
            anchorDepth: 0,
            baseReplayLength: 22,
            replayLength: 22,
            physicalRecordCount: 22,
            deltaPhysicalCount: 1,
            events: [
              [
                'u',
                baseSizeBeforeCrash,
                Buffer.byteLength(crashLine1),
                21,
                21,
                JSON.parse(crashLine1),
              ],
            ],
            hooks: [],
            bloom: null,
          })}\n`,
        );
        proc.stdout.end();
        proc.stderr.end();
        proc.emit('close', 1, null);
      });
      return proc;
    }) as unknown as SessionScannerSpawn);

    clearSessionTranscriptIndexCacheEntriesForTest();
    const crashEvents: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      crashEvents.push(e),
    );
    const recoveredPage = await reader.readTurnIndexPage(SESSION_ID);
    setSessionScannerSpawnForTesting(undefined);

    expect(spawnCalls).toBeGreaterThan(0);
    expect(crashEvents.map((e) => e.mode)).toEqual(['incremental']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
    clearSessionTranscriptIndexCacheEntriesForTest();
    const coldCrash = await newColdOracleReader().readTurnIndexPage(SESSION_ID);
    expect(recoveredPage).toEqual(coldCrash);
  });

  it('activates .v4.proj.json under the real default 1 MiB persisted-index gate for >1 MiB transcripts (R1-11)', async () => {
    // Restore the real default 1 MiB persisted-index gate (do NOT force 0).
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(undefined);

    const lines: string[] = [];
    let prev: string | null = null;
    const chunkText = 'p'.repeat(4096);
    for (let i = 0; i < 300; i++) {
      const uuid = `big-${i}`;
      lines.push(
        makeRecord({
          uuid,
          parentUuid: prev,
          type: i % 2 === 0 ? 'user' : 'assistant',
          message: {
            role: i % 2 === 0 ? 'user' : 'model',
            parts: [{ text: `turn-${i}-${chunkText}` }],
          },
        }),
      );
      prev = uuid;
    }
    await writeLines(lines);
    const stat1 = await fs.stat(filePath);
    expect(stat1.size).toBeGreaterThan(1024 * 1024);

    // Cold trusted read writes .v4.proj.json under the real 1 MiB threshold.
    const reader1 = newTrustedReader();
    const initial = await reader1.readTurnIndexPage(SESSION_ID, { limit: 10 });
    expect(initial.totalTurns).toBe(150);

    const projPath = getSessionTranscriptTurnProjectionCachePathForTest(
      runtimeDir,
      filePath,
    );
    expect((await fs.stat(projPath)).size).toBeGreaterThan(0);

    // Fresh reader serves disk_hit with 0 full indexCache entries.
    clearSessionTranscriptIndexCacheEntriesForTest();
    const diskEvents: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) =>
      diskEvents.push(e),
    );
    const reader2 = newTrustedReader();
    const fromDisk = await reader2.readTurnIndexPage(SESSION_ID, { limit: 10 });
    expect(diskEvents.map((e) => e.mode)).toEqual(['disk_hit']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
    expect(fromDisk).toEqual(initial);

    // Append a new turn and verify incremental extension with 0 indexCache entries.
    await appendLines([
      makeRecord({
        uuid: 'big-append-u',
        parentUuid: prev,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'over 1MiB appended turn' }] },
      }),
    ]);
    clearSessionTranscriptIndexCacheEntriesForTest();
    const incEvents: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => incEvents.push(e));
    const afterAppend = await reader2.readTurnIndexPage(SESSION_ID, {
      limit: 10,
    });
    expect(incEvents.map((e) => e.mode)).toEqual(['incremental']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
    expect(afterAppend.totalTurns).toBe(151);

    clearSessionTranscriptIndexCacheEntriesForTest();
    const coldAfter = await newColdOracleReader().readTurnIndexPage(
      SESSION_ID,
      {
        limit: 10,
      },
    );
    expect(afterAppend).toEqual(coldAfter);
  });

  it('bounds per-identity retention for mid-write snapshots with no appendState, keeping the newest and the newest extendable', () => {
    const identity = { dev: 7, ino: 4242 };
    const mk = (
      size: number,
      extendable: boolean,
    ): CompactTurnHookProjection => ({
      filePath,
      fileIdentity: identity,
      snapshotSize: size,
      lastUpdated: new Date(1700000000000 + size).toISOString(),
      startTime: '2026-12-09T10:00:00.000Z',
      leafUuid: `leaf-${size}`,
      sourceReadComplete: true,
      hasGaps: false,
      hasManagedHeader: false,
      replayLength: 1,
      physicalRecordCount: 1,
      navigationTurns: [],
      turnPromptIds: new Set<string>(),
      hookRecordsByPromptId: new Map(),
      ...(extendable
        ? {
            appendState: {
              endsWithNewline: true,
              prefixSha256: 'a'.repeat(64),
              uuidBloom: {
                buffer: Buffer.alloc(1024),
                hashes: 14,
                count: 1,
              },
            },
          }
        : {}),
    });

    // An extendable base at 100, then a non-extendable mid-write read at 150.
    putCachedTurnProjection(mk(100, true));
    putCachedTurnProjection(mk(150, false));
    // Ten further mid-write polls at growing sizes must not accumulate: the
    // sweep runs even though none of them can extend anything.
    for (let size = 200; size <= 650; size += 50) {
      putCachedTurnProjection(mk(size, false));
    }
    // Bounded at three: the just-admitted 650, the newest shorter snapshot (600,
    // for a backward frozen cursor) and the newest extendable one (100).
    expect(getSessionTranscriptTurnProjectionCacheStatsForTest().entries).toBe(
      3,
    );
  });

  it('truncates navigation labels on code-point boundaries, never mid-surrogate', async () => {
    // The label limit is 160 code points. Astral characters make UTF-16 slicing
    // and code-point slicing disagree, so these fixtures pin the walk itself
    // rather than the incidental ASCII case.
    const cases: Array<{ text: string; expected: string }> = [
      // Exactly 160 code points (161 UTF-16 units): kept whole.
      { text: '😀' + 'a'.repeat(159), expected: '😀' + 'a'.repeat(159) },
      // 161 code points, astral lead: first 159 code points + ellipsis.
      {
        text: '😀' + 'a'.repeat(160),
        expected: '😀' + 'a'.repeat(158) + '…',
      },
      // 161 code points whose 160th is astral: cut before it, no lone surrogate.
      {
        text: 'a'.repeat(159) + '😀' + 'b',
        expected: 'a'.repeat(159) + '…',
      },
    ];

    for (const [index, { text, expected }] of cases.entries()) {
      const sid = `dddddddd-dddd-4ddd-8ddd-${String(index).padStart(12, '0')}`;
      const file = path.join(chatsDir, `${sid}.jsonl`);
      await fs.writeFile(
        file,
        `${makeRecord({
          uuid: `label-u-${index}`,
          parentUuid: null,
          sessionId: sid,
          type: 'user',
          message: { role: 'user', parts: [{ text }] },
        })}\n`,
        'utf8',
      );
      const page = await newTrustedReader().readTurnIndexPage(sid);
      expect(page.turns[0]?.label).toBe(expected);
      expect(page.turns[0]?.label).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/,
      );
    }
  });

  it.skipIf(!resolveSessionScanner())(
    'keeps the #19341 large-delta dense fallback when no scanner helper resolves',
    async () => {
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
      await writeLines([
        makeRecord({
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'base prompt' }] },
        }),
      ]);
      const reader = newTrustedReader();
      const events: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((event) =>
        events.push(event),
      );
      const basePage = await reader.readTurnIndexPage(SESSION_ID);
      expect(basePage.totalTurns).toBe(1);
      expect(events.map((event) => event.mode)).toEqual(['compact_cold']);
      const baseSize = (await fs.stat(filePath)).size;

      // Released x64-darwin / x64-win32 builds ship no scanner binary: the
      // large-delta rule must still steer a dominating delta to dense rebuild
      // instead of the memory-holding JS extension path.
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', path.join(tmpDir, 'missing-scanner'));
      resetSessionScannerCacheForTesting();
      clearTurnProjectionCache();
      clearSessionTranscriptIndexCacheEntriesForTest();

      await appendLines(
        Array.from({ length: 40 }, (_, i) =>
          makeRecord({
            uuid: `ld-${i}`,
            parentUuid: i === 0 ? 'u1' : `ld-${i - 1}`,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'z'.repeat(1024) }] },
          }),
        ),
      );
      const deltaBytes = (await fs.stat(filePath)).size - baseSize;
      expect(deltaBytes).toBeGreaterThan(baseSize * 16);
      events.length = 0;
      const page = await reader.readTurnIndexPage(SESSION_ID);
      expect(events.map((event) => event.mode)).toEqual(['fallback']);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);

      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1073741824');
      expect(page).toEqual(
        await newColdOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );
});
