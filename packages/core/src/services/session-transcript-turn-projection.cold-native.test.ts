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
import { resolveSessionScanner } from './session-scanner.js';
import {
  getSessionTranscriptIndexCacheStatsForTest,
  getSessionTranscriptPersistedIndexCachePathForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  SessionTranscriptTooLargeError,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from './session-transcript-reader.js';
import { buildProjectionUuidBloom } from './session-transcript-turn-projection.js';
import { promptUuidBloomMayContain } from './session-prompt-time-sidecar.js';
import { setPersistedTranscriptIndexCacheMinBytesForTest } from './session-transcript-index-cache.js';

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
        promptId: `${SESSION_ID}########1`,
        runtimeId: 'runtime',
        agentId: null,
        executionId: params.executionId,
        eventName: 'MessageDisplay',
        hookType: 'command',
        name: 'pre-tool-hook',
        source: 'project',
        startedAt: 1000,
        phase: params.phase,
        ...(params.phase === 'ended'
          ? { endedAt: 1025, durationMs: 25, outcome: 'success' }
          : {}),
      },
    },
  });
}

describe('session-transcript-turn-projection cold native construction', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let runtimeDir: string;
  let filePath: string;
  let prevRuntimeDir: string | undefined;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-cold-turn-test-'));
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

  it('handles root metadata and rejects only exact duplicate UUIDs', async () => {
    if (!resolveSessionScanner()) return;
    const firstUuid = 'b9cefe20-0a19-415f-948e-cdd8dd712fa8';
    const seedUuids = [
      firstUuid,
      ...Array.from({ length: 6424 }, (_, i) => `bloom-seed-${i}`),
    ];
    const bloom = buildProjectionUuidBloom(seedUuids, 0)!;
    let collidingUuid: string | undefined;
    for (let i = 0; i < 100_000; i += 1) {
      const candidate = `bloom-candidate-${i}`;
      if (promptUuidBloomMayContain(bloom, candidate)) {
        collidingUuid = candidate;
        break;
      }
    }
    expect(collidingUuid).toBeDefined();
    expect(seedUuids).not.toContain(collidingUuid);

    const records = [
      makeRecord({
        uuid: 'cold-root-metadata',
        parentUuid: null,
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType: 'session' },
      }),
      makeRecord({
        uuid: firstUuid,
        parentUuid: 'cold-root-metadata',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'first prompt' }] },
      }),
    ];
    let parentUuid = firstUuid;
    for (const uuid of seedUuids.slice(1)) {
      records.push(
        makeRecord({
          uuid,
          parentUuid,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: '' }] },
        }),
      );
      parentUuid = uuid;
    }
    records.push(
      makeRecord({
        uuid: collidingUuid,
        parentUuid,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'second prompt' }] },
      }),
    );
    await fs.writeFile(filePath, `${records.join('\n')}\n`, 'utf8');

    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    const nativePage = await newTrustedReader().readTurnIndexPage(SESSION_ID);
    expect(nativePage.totalTurns).toBe(2);
    expect(events.map((event) => event.mode)).toEqual(['compact_cold']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
    await expect(
      fs.stat(
        getSessionTranscriptPersistedIndexCachePathForTest(
          runtimeDir,
          filePath,
        ),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    await forceDenseOracle();
    const densePage =
      await newDenseOracleReader().readTurnIndexPage(SESSION_ID);
    expect(nativePage).toEqual(densePage);
  });

  it('preserves cold turn_result and hook_lifecycle pages exactly', async () => {
    if (!resolveSessionScanner()) return;
    const promptId = `${SESSION_ID}########1`;
    const records = [
      makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        promptId,
        message: { role: 'user', parts: [{ text: 'run checked command' }] },
      }),
      makeHookEvent({
        uuid: 'hook-start',
        parentUuid: 'u1',
        executionId: 'exec-1',
        phase: 'started',
      }),
      makeHookEvent({
        uuid: 'hook-end',
        parentUuid: 'hook-start',
        executionId: 'exec-1',
        phase: 'ended',
      }),
      makeRecord({
        uuid: 'a1',
        parentUuid: 'hook-end',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'completed' }] },
      }),
      makeRecord({
        uuid: 'result-1',
        parentUuid: 'a1',
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'result-prompt',
          state: 'completed',
          endedAt: 2000,
        },
      }),
    ];
    await fs.writeFile(filePath, `${records.join('\n')}\n`, 'utf8');

    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    const reader = newTrustedReader();
    const nativePage = await reader.readTurnIndexPage(SESSION_ID);
    const nativeHooks = await reader.readTurnHooksPage(SESSION_ID, promptId);
    expect(nativePage.turns[0]?.promptId).toBe('result-prompt');
    expect(nativeHooks?.totalExecutions).toBe(1);
    expect(events.map((event) => event.mode)).toContain('compact_cold');

    await forceDenseOracle();
    const oracle = newDenseOracleReader();
    expect(nativePage).toEqual(await oracle.readTurnIndexPage(SESSION_ID));
    expect(nativeHooks).toEqual(
      await oracle.readTurnHooksPage(SESSION_ID, promptId),
    );
  });

  it('preserves the dense snapshot ceiling for cold construction', async () => {
    await fs.writeFile(filePath, '{}\n', 'utf8');
    await fs.truncate(filePath, 1024 * 1024 * 1024 + 1);
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    await expect(
      newTrustedReader().readTurnIndexPage(SESSION_ID),
    ).rejects.toBeInstanceOf(SessionTranscriptTooLargeError);
    expect(events.map((event) => event.mode)).toEqual(['fallback']);
  });
});
