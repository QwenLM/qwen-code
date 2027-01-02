/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  clearSessionTelemetrySidecarCacheForTest,
  getSessionTelemetrySidecarCacheStatsForTest,
  sessionTelemetrySidecarPath,
} from './session-telemetry-sidecar.js';
import {
  getPendingPersistedTranscriptWriteCountForTest,
  setPersistedTranscriptWriteDebounceMsForTest,
} from './session-transcript-persist-scheduler.js';
import {
  packUuidSet,
  unpackUuidSet,
} from './session-transcript-projection-telemetry-filter.js';
import { readProjectedHookTurn } from './session-transcript-telemetry.js';
import { getCachedTurnProjection } from './session-transcript-turn-projection.js';
import {
  clearSessionTranscriptIndexCacheEntriesForTest,
  configureSessionTranscriptIndexCacheLimits,
  flushPersistedTranscriptIndexWrites,
  getSessionTranscriptIndexCacheStatsForTest,
  getSessionTranscriptPersistedIndexCachePathForTest,
  getSessionTranscriptTurnProjectionCachePathForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  setSessionTranscriptIndexBuildModeHookForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from './session-transcript-reader.js';
import { computeEnvelopeIntegritySha256 } from './session-transcript-index-cache.js';

const SESSION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeRecord(overrides: Record<string, unknown>): ChatRecord {
  return {
    sessionId: SESSION_ID,
    timestamp: '2026-12-18T10:00:00.000Z',
    cwd: '/project',
    version: '0.30.6',
    ...overrides,
  } as ChatRecord;
}

function makeSidecarHook(params: {
  uuid: string;
  parentUuid: string | null;
  promptId: string;
  executionId: string;
  startedAt?: number;
}): ChatRecord {
  const startedAt = params.startedAt ?? 1000;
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
        executionId: params.executionId,
        runtimeId: 'rt-1',
        sessionId: SESSION_ID,
        promptId: params.promptId,
        agentId: null,
        eventName: 'PreToolUse',
        hookType: 'command',
        source: 'project',
        name: 'check',
        startedAt,
        phase: 'ended',
        endedAt: startedAt + 15,
        durationMs: 15,
        outcome: 'success',
      },
    },
  });
}

describe('session transcript S2: hook projection fast path & debounced persistence', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let runtimeDir: string;
  let chatsDir: string;
  let filePath: string;
  let sidecarPath: string;
  let prevRuntimeDir: string | undefined;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-s2-hooks-'));
    workspaceDir = path.join(tmpDir, 'ws');
    runtimeDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
    prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;

    const storage = new Storage(workspaceDir, runtimeDir);
    chatsDir = path.join(storage.getProjectDir(), 'chats');
    await fs.mkdir(chatsDir, { recursive: true });
    filePath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
    sidecarPath = sessionTelemetrySidecarPath(chatsDir, SESSION_ID);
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

  function newTrustedReader(): SessionTranscriptReader {
    return new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: true,
    });
  }

  function newOracleReader(): SessionTranscriptReader {
    return new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: false,
    });
  }

  it('serves sidecar hook_lifecycle turns from compact projection with 0 loadFullIndex calls, exact deletion/abandoned filtering, and sidecar-aware caching', async () => {
    const promptLive = `${SESSION_ID}########1`;
    const promptDeleted = `${SESSION_ID}########2`;

    const records: ChatRecord[] = [
      makeRecord({
        uuid: '11111111-1111-4111-8111-111111111111',
        parentUuid: null,
        type: 'user',
        promptId: promptLive,
        message: { role: 'user', parts: [{ text: 'first' }] },
      }),
      makeRecord({
        uuid: '22222222-2222-4222-8222-222222222222',
        parentUuid: '11111111-1111-4111-8111-111111111111',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'answer-1' }] },
      }),
      // Abandoned branch record (not on active chain once del-1 branches off assistant).
      makeRecord({
        uuid: '33333333-3333-4333-8333-333333333333',
        parentUuid: '22222222-2222-4222-8222-222222222222',
        type: 'user',
        promptId: promptDeleted,
        message: { role: 'user', parts: [{ text: 'abandoned prompt' }] },
      }),
      makeRecord({
        uuid: '44444444-4444-4444-8444-444444444444',
        parentUuid: '22222222-2222-4222-8222-222222222222',
        type: 'system',
        deletedTelemetryPromptIds: [promptDeleted],
      }),
    ];
    await fs.writeFile(
      filePath,
      `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );
    await fs.writeFile(
      sidecarPath,
      `${[
        makeSidecarHook({
          uuid: 'hk-live',
          parentUuid: '22222222-2222-4222-8222-222222222222',
          promptId: promptLive,
          executionId: 'exec-live',
        }),
        makeSidecarHook({
          uuid: 'hk-abandoned-branch',
          parentUuid: '33333333-3333-4333-8333-333333333333',
          promptId: promptLive,
          executionId: 'exec-abandoned-branch',
        }),
        makeSidecarHook({
          uuid: 'hk-abandoned-missing',
          parentUuid: 'rewound-leaf-missing',
          promptId: promptLive,
          executionId: 'exec-abandoned-missing',
        }),
        makeSidecarHook({
          uuid: 'hk-deleted',
          parentUuid: '22222222-2222-4222-8222-222222222222',
          promptId: promptDeleted,
          executionId: 'exec-deleted',
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );

    // Warm persisted .v4.proj.json, then clear in-memory caches to simulate a
    // cold-memory daemon serving hooks from .v4.proj.json.
    await newTrustedReader().readTurnIndexPage(SESSION_ID);
    clearSessionTranscriptIndexCacheEntriesForTest();
    clearSessionTelemetrySidecarCacheForTest();

    const buildModes: string[] = [];
    const projModes: TurnProjectionModeEvent[] = [];
    setSessionTranscriptIndexBuildModeHookForTest((e) =>
      buildModes.push(e.mode),
    );
    setSessionTranscriptTurnProjectionModeHookForTest((e) => projModes.push(e));

    const reader = newTrustedReader();
    const liveHooks = await reader.readTurnHooksPage(SESSION_ID, promptLive);
    expect(liveHooks?.executions.map((e) => e.event.executionId)).toEqual([
      'exec-live',
    ]);
    // 0 full index builds and 0 indexCache entries allocated!
    expect(buildModes).toEqual([]);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
    expect(projModes.map((e) => e.mode)).toEqual(['disk_hit']);

    // Deleted prompt is filtered with 0 full index builds too.
    const deletedHooks = await reader.readTurnHooksPage(
      SESSION_ID,
      promptDeleted,
    );
    expect(deletedHooks?.executions ?? []).toEqual([]);
    expect(buildModes).toEqual([]);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    // Exact parity against full-index oracle.
    const oracleLive = await newOracleReader().readTurnHooksPage(
      SESSION_ID,
      promptLive,
    );
    expect(liveHooks?.executions).toEqual(oracleLive?.executions);

    // Second read with unchanged sidecar hits the projection's hookTurns cache
    // without touching the sidecar file again.
    const statsBeforeRepeat = getSessionTelemetrySidecarCacheStatsForTest();
    const repeatHooks = await reader.readTurnHooksPage(SESSION_ID, promptLive);
    expect(repeatHooks?.executions.map((e) => e.event.executionId)).toEqual([
      'exec-live',
    ]);
    const statsAfterRepeat = getSessionTelemetrySidecarCacheStatsForTest();
    expect(statsAfterRepeat.hits).toBe(statsBeforeRepeat.hits);
    expect(statsAfterRepeat.bytesReadTotal).toBe(
      statsBeforeRepeat.bytesReadTotal,
    );

    // Appending a new sidecar hook invalidates the cached hook turn via sidecar
    // stat signature and still takes 0 full index builds.
    await fs.appendFile(
      sidecarPath,
      `${JSON.stringify(
        makeSidecarHook({
          uuid: 'hk-live-2',
          parentUuid: '44444444-4444-4444-8444-444444444444',
          promptId: promptLive,
          executionId: 'exec-live-2',
          startedAt: 2000,
        }),
      )}\n`,
      'utf8',
    );
    const updatedHooks = await reader.readTurnHooksPage(SESSION_ID, promptLive);
    expect(updatedHooks?.executions.map((e) => e.event.executionId)).toEqual([
      'exec-live',
      'exec-live-2',
    ]);
    expect(buildModes).toEqual([]);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
  });

  it('drops sidecar hooks anchored on bypassed custom_title metadata re-anchors across JS incremental appends with 0 full index builds', async () => {
    const prompt1 = `${SESSION_ID}########1`;
    const prompt2 = `${SESSION_ID}########2`;
    await fs.writeFile(
      filePath,
      `${[
        makeRecord({
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          promptId: prompt1,
          message: { role: 'user', parts: [{ text: 'first' }] },
        }),
        makeRecord({
          uuid: 'a1',
          parentUuid: 'u1',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'reply-1' }] },
        }),
        makeRecord({
          uuid: 'title-bypassed',
          parentUuid: 'a1',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 'Initial Title' },
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );

    const reader = newTrustedReader();
    await reader.readTurnIndexPage(SESSION_ID);

    // Append turn 2 branching from `a1`, which bypasses `title-bypassed`.
    await fs.appendFile(
      filePath,
      `${[
        makeRecord({
          uuid: 'u2',
          parentUuid: 'a1',
          type: 'user',
          promptId: prompt2,
          message: { role: 'user', parts: [{ text: 'second' }] },
        }),
        makeRecord({
          uuid: 'a2',
          parentUuid: 'u2',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'reply-2' }] },
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );
    await fs.writeFile(
      sidecarPath,
      `${[
        makeSidecarHook({
          uuid: 'hk-on-bypassed-title',
          parentUuid: 'title-bypassed',
          promptId: prompt2,
          executionId: 'exec-bypassed-title',
        }),
        makeSidecarHook({
          uuid: 'hk-on-active-a2',
          parentUuid: 'a2',
          promptId: prompt2,
          executionId: 'exec-active-a2',
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );

    clearSessionTranscriptIndexCacheEntriesForTest();
    const projModes: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => projModes.push(e));

    const hooks = await reader.readTurnHooksPage(SESSION_ID, prompt2);
    expect(hooks?.executions.map((e) => e.event.executionId)).toEqual([
      'exec-active-a2',
    ]);
    expect(projModes.map((e) => e.mode)).toEqual(['incremental']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    // Re-load projection from disk (hookTurns cache empty) and invoke
    // readProjectedHookTurn directly to prove loadFullIndex is called 0 times
    // on a cache-miss sidecar filter pass and that disk_hit parses ad === 0.
    clearSessionTranscriptIndexCacheEntriesForTest();
    projModes.length = 0;
    await reader.readTurnIndexPage(SESSION_ID);
    expect(projModes.map((e) => e.mode)).toEqual(['disk_hit']);
    const stat = await fs.stat(filePath);
    const cachedProjection = getCachedTurnProjection({
      filePath,
      fileIdentity: { dev: stat.dev, ino: stat.ino },
      snapshotSize: stat.size,
      lastUpdated: new Date(stat.mtimeMs).toISOString(),
    });
    expect(cachedProjection).toBeDefined();
    const loadFullIndex = vi.fn(async () => {
      throw new Error('loadFullIndex must not be called');
    });
    const directTurn = await readProjectedHookTurn(
      new Storage(workspaceDir, runtimeDir),
      SESSION_ID,
      cachedProjection!,
      prompt2,
      () => 512,
      async () => {},
      loadFullIndex,
    );
    expect(loadFullIndex).toHaveBeenCalledTimes(0);
    expect(directTurn?.executions.map((e) => e.event.executionId)).toEqual([
      'exec-active-a2',
    ]);
  });

  it('safely falls back to loadFullIndex when reading a legacy .v4.proj.json without telemetryFilter metadata', async () => {
    const promptLive = `${SESSION_ID}########1`;
    const promptDeleted = `${SESSION_ID}########2`;
    await fs.writeFile(
      filePath,
      `${[
        makeRecord({
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          promptId: promptLive,
          message: { role: 'user', parts: [{ text: 'first' }] },
        }),
        makeRecord({
          uuid: 'a1',
          parentUuid: 'u1',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'reply-1' }] },
        }),
        makeRecord({
          uuid: 'del-1',
          parentUuid: 'a1',
          type: 'system',
          deletedTelemetryPromptIds: [promptDeleted],
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );
    await fs.writeFile(
      sidecarPath,
      `${[
        makeSidecarHook({
          uuid: 'hk-del',
          parentUuid: 'a1',
          promptId: promptDeleted,
          executionId: 'exec-deleted-legacy',
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );

    const reader = newTrustedReader();
    await reader.readTurnIndexPage(SESSION_ID);

    // Strip `tf` from the persisted .v4.proj.json and re-sign header sha256 to
    // simulate a legacy persisted projection written by an older version.
    const projPath = getSessionTranscriptTurnProjectionCachePathForTest(
      runtimeDir,
      filePath,
    );
    const raw = await fs.readFile(projPath, 'utf8');
    const [rawHeader, rawBody] = raw.trimEnd().split('\n');
    const headerObj = JSON.parse(rawHeader!) as Record<string, unknown>;
    const bodyObj = JSON.parse(rawBody!) as Record<string, unknown>;
    expect(bodyObj['tf']).toBeDefined();
    delete bodyObj['tf'];
    const strippedBody = JSON.stringify(bodyObj);
    headerObj['sha256'] = computeEnvelopeIntegritySha256(
      {
        filePath,
        fileIdentity: {
          dev: (headerObj['id'] as [number, number])[0],
          ino: (headerObj['id'] as [number, number])[1],
        },
        snapshotSize: headerObj['sz'] as number,
        lastUpdated: headerObj['lu'] as string,
        estimatedIndexBytes: headerObj['est'] as number,
      },
      strippedBody,
    );
    await fs.writeFile(
      projPath,
      `${JSON.stringify(headerObj)}\n${strippedBody}\n`,
      'utf8',
    );

    clearSessionTranscriptIndexCacheEntriesForTest();
    const hooks = await reader.readTurnHooksPage(SESSION_ID, promptDeleted);
    // Must fall back to fullIndex and still filter out the deleted prompt hook.
    expect(hooks?.executions ?? []).toEqual([]);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
  });

  it('coalesces and debounces persisted index & projection writes without blocking reads and retains the latest snapshot on flush', async () => {
    configureSessionTranscriptIndexCacheLimits({
      persistedWriteDebounceMs: 250,
    });
    await fs.writeFile(
      filePath,
      `${[
        makeRecord({
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'turn 1' }] },
        }),
        makeRecord({
          uuid: 'a1',
          parentUuid: 'u1',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'reply 1' }] },
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );

    const reader = newTrustedReader();
    const indexCachePath = getSessionTranscriptPersistedIndexCachePathForTest(
      runtimeDir,
      filePath,
    );
    const projCachePath = getSessionTranscriptTurnProjectionCachePathForTest(
      runtimeDir,
      filePath,
    );

    // Burst of 4 rapid incremental updates + reads while debounce window is open.
    await reader.readPage(SESSION_ID, { limit: 10 });
    expect(getPendingPersistedTranscriptWriteCountForTest()).toBe(2);
    // Files have not blocked the read response yet.
    await expect(fs.stat(indexCachePath)).rejects.toThrow();

    let prevUuid = 'a1';
    for (let turn = 2; turn <= 4; turn += 1) {
      const u = `u${turn}`;
      const a = `a${turn}`;
      await fs.appendFile(
        filePath,
        `${[
          makeRecord({
            uuid: u,
            parentUuid: prevUuid,
            type: 'user',
            message: { role: 'user', parts: [{ text: `turn ${turn}` }] },
          }),
          makeRecord({
            uuid: a,
            parentUuid: u,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: `reply ${turn}` }] },
          }),
        ]
          .map((r) => JSON.stringify(r))
          .join('\n')}\n`,
        'utf8',
      );
      prevUuid = a;
      const page = await reader.readPage(SESSION_ID, { limit: 20 });
      expect(page.records).toHaveLength(turn * 2);
    }

    // All 4 updates coalesced into 1 pending index + 1 pending projection slot.
    expect(getPendingPersistedTranscriptWriteCountForTest()).toBe(2);

    // Explicit flush writes the final snapshot immediately.
    await flushPersistedTranscriptIndexWrites();
    expect(getPendingPersistedTranscriptWriteCountForTest()).toBe(0);
    expect((await fs.stat(indexCachePath)).isFile()).toBe(true);
    expect((await fs.stat(projCachePath)).isFile()).toBe(true);

    // Cold-memory verification: persisted projection holds all 4 turns as an exact disk_hit.
    clearSessionTranscriptIndexCacheEntriesForTest();
    const modes: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => modes.push(e));
    const turns = await reader.readTurnIndexPage(SESSION_ID);
    expect(turns.totalTurns).toBe(4);
    expect(modes.map((e) => e.mode)).toEqual(['disk_hit']);
  });

  it('degrades silently when debounced background persistence encounters a write failure', async () => {
    setPersistedTranscriptWriteDebounceMsForTest(20);
    await fs.writeFile(
      filePath,
      `${[
        makeRecord({
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
        }),
        makeRecord({
          uuid: 'a1',
          parentUuid: 'u1',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'world' }] },
        }),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );

    // Place a regular file where the cache directory should be so mkdir fails.
    const cacheParent = path.join(runtimeDir, 'cache');
    await fs.writeFile(cacheParent, 'not-a-dir', 'utf8');

    const reader = newTrustedReader();
    const page = await reader.readPage(SESSION_ID, { limit: 10 });
    expect(page.records).toHaveLength(2);
    await expect(
      flushPersistedTranscriptIndexWrites(),
    ).resolves.toBeUndefined();
  });

  it('round-trips mixed standard and non-standard UUIDs losslessly through packUuidSet / unpackUuidSet', () => {
    const input = new Set([
      '11111111-1111-4111-8111-111111111111',
      'abcdef01-2345-6789-abcd-ef0123456789',
      'legacy-short-id',
      'unicode-节点-42',
    ]);
    const packed = packUuidSet(input);
    const unpacked = unpackUuidSet(packed);
    expect(unpacked).toEqual(input);
  });

  it('replaces a larger pending debounced snapshot when the same inode is truncated in place with a newer mtime', async () => {
    configureSessionTranscriptIndexCacheLimits({
      persistedWriteDebounceMs: 250,
    });
    const threeTurns = [
      makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'turn 1' }] },
      }),
      makeRecord({
        uuid: 'a1',
        parentUuid: 'u1',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'reply 1' }] },
      }),
      makeRecord({
        uuid: 'u2',
        parentUuid: 'a1',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'turn 2' }] },
      }),
      makeRecord({
        uuid: 'a2',
        parentUuid: 'u2',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'reply 2' }] },
      }),
      makeRecord({
        uuid: 'u3',
        parentUuid: 'a2',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'turn 3' }] },
      }),
      makeRecord({
        uuid: 'a3',
        parentUuid: 'u3',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'reply 3' }] },
      }),
    ];
    await fs.writeFile(
      filePath,
      `${threeTurns.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );

    const reader = newTrustedReader();
    expect(
      (await reader.readPage(SESSION_ID, { limit: 20 })).records,
    ).toHaveLength(6);
    const statBefore = await fs.stat(filePath);

    // Truncate in place on the SAME inode to 1 turn with a strictly newer mtime.
    const fh = await fs.open(filePath, 'r+');
    try {
      await fh.truncate(0);
      await fh.writeFile(
        `${threeTurns
          .slice(0, 2)
          .map((r) => JSON.stringify(r))
          .join('\n')}\n`,
        'utf8',
      );
    } finally {
      await fh.close();
    }
    const futureSec = statBefore.mtimeMs / 1000 + 5;
    await fs.utimes(filePath, futureSec, futureSec);
    const statAfter = await fs.stat(filePath);
    expect(statAfter.ino).toBe(statBefore.ino);
    expect(statAfter.size).toBeLessThan(statBefore.size);

    expect(
      (await reader.readPage(SESSION_ID, { limit: 20 })).records,
    ).toHaveLength(2);
    await flushPersistedTranscriptIndexWrites();

    // Cold-memory load must hit the truncated 1-turn snapshot directly on disk.
    clearSessionTranscriptIndexCacheEntriesForTest();
    const modes: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((e) => modes.push(e));
    const turns = await reader.readTurnIndexPage(SESSION_ID);
    expect(turns.totalTurns).toBe(1);
    expect(modes.map((e) => e.mode)).toEqual(['disk_hit']);
  });
});
