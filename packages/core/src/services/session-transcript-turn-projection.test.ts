/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import { MANAGED_SESSION_HEADER_SUBTYPE } from '../managed-runtime/managed-session-records.js';
import {
  clearSessionTranscriptIndexCacheEntriesForTest,
  getSessionTranscriptIndexCacheStatsForTest,
  getSessionTranscriptPersistedIndexCachePathForTest,
  getSessionTranscriptTurnProjectionCachePathForTest,
  getSessionTranscriptTurnProjectionCacheStatsForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  SessionTranscriptSnapshotUnavailableError,
  setSessionTranscriptIndexBuildModeHookForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from './session-transcript-reader.js';
import {
  parsePersistedTurnHookProjection,
  serializePersistedTurnHookProjection,
  type CompactTurnHookProjection,
} from './session-transcript-turn-projection.js';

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
      name: 'duplicate UUID fragment caught by Bloom filter',
      append: () => [
        makeRecord({
          uuid: 'a1',
          parentUuid: 'u1',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'Extra fragment' }] },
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
      expectedError: Error,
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
          chunkSize: 1024,
          totalLength: 2048,
          fullChunkHashes: Buffer.alloc(64, 0xab),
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
  });
});
