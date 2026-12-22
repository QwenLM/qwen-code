/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  resolveSessionScanner,
  setSessionScannerSpawnForTesting,
  type SessionScannerSpawn,
} from './session-scanner.js';
import {
  getSessionTranscriptIndexCacheStatsForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from './session-transcript-reader.js';
import {
  persistedTranscriptIndexCachePath,
  persistedTranscriptTurnProjectionCachePath,
  setPersistedTranscriptIndexCacheMinBytesForTest,
} from './session-transcript-index-cache.js';

const SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeRecord(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: SESSION_ID,
    timestamp: '2026-12-09T10:00:00.000Z',
    ...overrides,
  });
}

describe('session-transcript-turn-projection cold preflight telemetry tombstones', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let runtimeDir: string;
  let filePath: string;
  let prevRuntimeDir: string | undefined;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    setPersistedTranscriptIndexCacheMinBytesForTest(0);
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-cold-preflight-telemetry-test-'),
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
    vi.unstubAllEnvs();
    setSessionScannerSpawnForTesting(undefined);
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

  // Builds a transcript whose tail carries `telemetry` followed by a real user
  // turn, so parity compares projected content rather than a lone root turn.
  // `pad` records push the file past the 256 KiB tail window when requested.
  function buildTailTranscript(
    telemetry: Record<string, unknown>,
    { padded }: { padded: boolean },
  ): string {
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
    const assistants = padded ? 220 : 0;
    for (let i = 0; i < assistants; i += 1) {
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
        uuid: 'dt-telemetry',
        parentUuid,
        type: 'system',
        subtype: 'ui_telemetry',
        ...telemetry,
      }),
      // ui_telemetry is absent from NON_CONVERSATION_RECORD_SUBTYPES, so it
      // counts as a conversation record and advances the active leaf; the
      // following turn must chain onto the telemetry record itself.
      makeRecord({
        uuid: 'dt-u2',
        parentUuid: 'dt-telemetry',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'prompt after telemetry' }] },
      }),
    );
    return `${records.join('\n')}\n`;
  }

  // Field names are spelled out instead of iterating TELEMETRY_DELETION_FIELDS:
  // dropping a field from that production constant must leave this case present
  // and red, not silently remove the case.
  it
    .skipIf(!resolveSessionScanner())
    .each(['deletedTelemetryPromptIds', 'deletedTelemetryAgentLaunchIds'])(
    'declines the cold compact attempt without a native scan for a tail %s tombstone',
    async (field) => {
      const payload = buildTailTranscript(
        { [field]: [`${SESSION_ID}########1`] },
        { padded: true },
      );
      expect(Buffer.byteLength(payload)).toBeGreaterThan(256 * 1024);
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

  it.skipIf(!resolveSessionScanner()).each([
    { name: 'whole-file window', padded: false },
    { name: 'partial tail window', padded: true },
  ])(
    'admits empty deletedTelemetry arrays in the $name and still projects the following turn',
    async ({ padded }) => {
      const payload = buildTailTranscript(
        {
          deletedTelemetryPromptIds: [],
          deletedTelemetryAgentLaunchIds: [],
        },
        { padded },
      );
      if (padded) {
        expect(Buffer.byteLength(payload)).toBeGreaterThan(256 * 1024);
      } else {
        expect(Buffer.byteLength(payload)).toBeLessThan(256 * 1024);
      }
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
      expect(page.totalTurns).toBe(2);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
      const exists = (p: string): Promise<boolean> =>
        fs.stat(p).then(
          () => true,
          () => false,
        );
      expect(
        await exists(persistedTranscriptIndexCachePath(runtimeDir, filePath)),
      ).toBe(false);
      expect(
        await exists(
          persistedTranscriptTurnProjectionCachePath(runtimeDir, filePath),
        ),
      ).toBe(true);
      await forceDenseOracle();
      expect(page).toEqual(
        await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
      );
    },
  );
});
