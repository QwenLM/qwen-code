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
  getSessionTranscriptPersistedIndexCachePathForTest,
  getSessionTranscriptTurnProjectionCacheStatsForTest,
  resetSessionTranscriptIndexCacheForTest,
  SessionTranscriptReader,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
  setSessionTranscriptAvailableHeapBudgetForTest,
  setSessionTranscriptIndexBuildCompleteHookForTest,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from './session-transcript-reader.js';
import {
  clearTurnProjectionCache,
  parsePersistedTurnHookProjection,
} from './session-transcript-turn-projection.js';
import { promptUuidBloomMayContain } from './session-prompt-time-sidecar.js';
import {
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

  it('handles root metadata and rejects cross-pass exact duplicate UUIDs', async () => {
    if (!resolveSessionScanner()) return;
    const firstUuid = 'b9cefe20-0a19-415f-948e-cdd8dd712fa8';
    const seedUuids = [
      firstUuid,
      ...Array.from({ length: 6424 }, (_, i) => `bloom-seed-${i}`),
    ];
    // Cold admission consults the exact deltaSeenUuids set, not a Bloom; any
    // fresh UUID exercises it. The Bloom false-positive witness lives on the
    // incremental pass below, against the persisted Bloom.
    const secondUuid = 'fresh-second-prompt';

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
        uuid: secondUuid,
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

    // The cold-rebuilt Bloom must retain non-turn physical UUIDs so a later
    // cross-pass duplicate (rewind/crash replay) fails closed to dense rebuild.
    const duplicateUuid = seedUuids[1]!;
    const persistedRaw = await fs.readFile(
      persistedTranscriptTurnProjectionCachePath(runtimeDir, filePath),
      'utf8',
    );
    const persisted = parsePersistedTurnHookProjection(persistedRaw, filePath);
    expect(persisted?.appendState?.uuidBloom).toBeDefined();
    expect(
      promptUuidBloomMayContain(
        persisted!.appendState!.uuidBloom!,
        duplicateUuid,
      ),
    ).toBe(true);

    clearTurnProjectionCache();
    clearSessionTranscriptIndexCacheEntriesForTest();
    await fs.appendFile(
      filePath,
      `${makeRecord({
        uuid: duplicateUuid,
        parentUuid: secondUuid,
        type: 'assistant',
        message: { role: 'model', parts: [{ text: '' }] },
      })}\n`,
      'utf8',
    );
    events.length = 0;
    const duplicatePage =
      await newTrustedReader().readTurnIndexPage(SESSION_ID);
    expect(events.map((event) => event.mode)).toEqual(['fallback']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);

    await forceDenseOracle();
    const densePage =
      await newDenseOracleReader().readTurnIndexPage(SESSION_ID);
    expect(duplicatePage).toEqual(densePage);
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

  it('persists and extends root-metadata-only cold transcripts without invalid anchor metadata', async () => {
    if (!resolveSessionScanner()) return;
    const baseLines = [
      makeRecord({
        uuid: 'meta-root',
        parentUuid: null,
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType: 'session' },
      }),
      makeRecord({
        uuid: 'meta-title',
        parentUuid: 'meta-root',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { title: 'Only metadata so far' },
      }),
    ];
    await fs.writeFile(filePath, `${baseLines.join('\n')}\n`, 'utf8');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    const reader = newTrustedReader();
    const coldPage = await reader.readTurnIndexPage(SESSION_ID);
    expect(coldPage.totalTurns).toBe(0);
    expect(events.map((event) => event.mode)).toEqual(['compact_cold']);

    const persistedRaw = await fs.readFile(
      persistedTranscriptTurnProjectionCachePath(runtimeDir, filePath),
      'utf8',
    );
    const persisted = parsePersistedTurnHookProjection(persistedRaw, filePath);
    expect(persisted).toBeDefined();
    expect(persisted?.anchorBaseLeafUuid).toBeUndefined();
    expect(persisted?.anchorDepth).toBeUndefined();
    expect(persisted?.leafUuid).toBe('meta-title');

    clearTurnProjectionCache();
    clearSessionTranscriptIndexCacheEntriesForTest();
    events.length = 0;
    const diskPage = await reader.readTurnIndexPage(SESSION_ID);
    expect(diskPage).toEqual(coldPage);
    expect(events.map((event) => event.mode)).toEqual(['disk_hit']);

    await fs.appendFile(
      filePath,
      `${makeRecord({
        uuid: 'u-after-meta',
        parentUuid: 'meta-title',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'first real prompt' }] },
      })}\n`,
      'utf8',
    );
    events.length = 0;
    const extendedPage = await reader.readTurnIndexPage(SESSION_ID);
    expect(extendedPage.totalTurns).toBe(1);
    expect(events.map((event) => event.mode)).toEqual(['incremental']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    await forceDenseOracle();
    const oraclePage =
      await newDenseOracleReader().readTurnIndexPage(SESSION_ID);
    expect(extendedPage).toEqual(oraclePage);
  });

  it('keeps user systemPayload parity even when subtype matches a system subtype or message is null', async () => {
    if (!resolveSessionScanner()) return;
    await fs.writeFile(
      filePath,
      `${[
        makeRecord({
          uuid: 'u-sys-sub',
          parentUuid: null,
          type: 'user',
          subtype: 'session_source',
          message: null,
          systemPayload: {
            displayText: 'visible via displayText',
            hookContext: 'ctx',
            sourceType: 'side_task',
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    );
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    const nativePage = await newTrustedReader().readTurnIndexPage(SESSION_ID);
    expect(events.map((event) => event.mode)).toEqual(['compact_cold']);
    expect(nativePage.totalTurns).toBe(1);
    expect(nativePage.turns[0]?.label).toBe('visible via displayText');

    await forceDenseOracle();
    expect(nativePage).toEqual(
      await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
    );
  });

  it('falls back to dense build without running JS cold compact when Rust is disabled', async () => {
    await fs.writeFile(
      filePath,
      `${makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      })}\n`,
      'utf8',
    );
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
    expect(page.totalTurns).toBe(1);
    expect(events.map((event) => event.mode)).toEqual(['fallback']);
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
  });

  it('aborts the native helper immediately when cold construction fails closed on an early batch', async () => {
    if (!resolveSessionScanner()) return;
    const forkedLine = makeRecord({
      uuid: 'forked-u1',
      parentUuid: null,
      type: 'user',
      forkedFrom: { sessionId: 'other', recordId: 'prev' },
      message: { role: 'user', parts: [{ text: 'inherited prompt' }] },
    });
    const payload = `${forkedLine}\n`;
    await fs.writeFile(filePath, payload, 'utf8');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

    const killSignals: string[] = [];
    let spawnCount = 0;
    setSessionScannerSpawnForTesting(((
      _bin: string,
      args?: readonly string[],
    ) => {
      spawnCount += 1;
      const isCompact =
        Array.isArray(args) && args.includes('--compact-turn-projection');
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
      if (isCompact) {
        queueMicrotask(() => {
          child.stdout.write(
            `${JSON.stringify({ version: 1, bytesRead: Buffer.byteLength(payload), endsWithNewline: true, projection: 'compact-turn-v1' })}\n`,
          );
          // Emit the failing batch and intentionally leave stdout open to prove
          // fail-closed aborts the child instead of waiting for EOF.
          child.stdout.write(
            `0\t0\t${JSON.stringify([[0, Buffer.byteLength(forkedLine), JSON.parse(forkedLine)]])}\n`,
          );
        });
      } else {
        queueMicrotask(() => {
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 1, null);
        });
      }
      return child;
    }) as unknown as SessionScannerSpawn);

    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
    expect(spawnCount).toBeGreaterThanOrEqual(1);
    expect(killSignals).toContain('SIGTERM');
    expect(events.map((event) => event.mode)).toEqual(['fallback']);
    expect(page.totalTurns).toBe(1);
    expect(page.turns[0]?.turnId).toBe('forked-u1');
  });

  it('enforces the heap budget ceiling during cold compact construction', async () => {
    if (!resolveSessionScanner()) return;
    await fs.writeFile(
      filePath,
      `${makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'budget test' }] },
      })}\n`,
      'utf8',
    );
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    setSessionTranscriptAvailableHeapBudgetForTest(128);
    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    await expect(
      newTrustedReader().readTurnIndexPage(SESSION_ID),
    ).rejects.toBeInstanceOf(SessionTranscriptTooLargeError);
    expect(events).toEqual([]);
  });

  it('rejects admission when the file is replaced between cold compact completion and cache publish', async () => {
    if (!resolveSessionScanner()) return;
    await fs.writeFile(
      filePath,
      `${makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'before swap' }] },
      })}\n`,
      'utf8',
    );
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');

    setSessionTranscriptIndexBuildCompleteHookForTest(async (builtPath) => {
      const tmpSwap = `${builtPath}.swap`;
      await fs.writeFile(
        tmpSwap,
        `${makeRecord({
          uuid: 'u2',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'after swap' }] },
        })}\n`,
        'utf8',
      );
      await fs.rename(tmpSwap, builtPath);
    });

    await expect(
      newTrustedReader().readTurnIndexPage(SESSION_ID),
    ).rejects.toBeInstanceOf(SessionTranscriptSnapshotUnavailableError);
    expect(getSessionTranscriptTurnProjectionCacheStatsForTest().entries).toBe(
      0,
    );
    await expect(
      fs.stat(persistedTranscriptTurnProjectionCachePath(runtimeDir, filePath)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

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

  it('declines the cold compact attempt without a native scan for sibling metadata re-anchors sharing one parent', async () => {
    if (!resolveSessionScanner()) return;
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
          systemPayload: { title: 't1' },
        }),
        makeRecord({
          uuid: 'm2',
          parentUuid: 'm1',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 't2' },
        }),
        makeRecord({
          uuid: 'm3',
          parentUuid: 'm1',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'session' },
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
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
    await forceDenseOracle();
    expect(page).toEqual(
      await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
    );
  });

  it('declines the cold compact attempt without a native scan for a re-anchor whose parent is a non-conversation record', async () => {
    if (!resolveSessionScanner()) return;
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
          uuid: 'art1',
          parentUuid: 'a1',
          type: 'system',
          subtype: 'session_artifact_event',
        }),
        makeRecord({
          uuid: 'art2',
          parentUuid: 'art1',
          type: 'system',
          subtype: 'session_artifact_event',
        }),
        makeRecord({
          uuid: 'm1',
          parentUuid: 'art2',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 't1' },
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
  });

  it('fails closed on a cold metadata root followed by a null-parent conversation root', async () => {
    if (!resolveSessionScanner()) return;
    await fs.writeFile(
      filePath,
      `${[
        makeRecord({
          uuid: 'meta-root',
          parentUuid: null,
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'session' },
        }),
        makeRecord({
          uuid: 'conv-root',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'second root' }] },
        }),
      ].join('\n')}\n`,
      'utf8',
    );
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
    expect(events.map((event) => event.mode)).toEqual(['fallback']);
    await forceDenseOracle();
    expect(page).toEqual(
      await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
    );
  });

  it('rejects a cold projection whose estimate exceeds the index-build ceiling even when heap growth is zero', async () => {
    if (!resolveSessionScanner()) return;
    await fs.writeFile(
      filePath,
      `${makeRecord({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'estimate ceiling' }] },
      })}\n`,
      'utf8',
    );
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    const memorySpy = vi.spyOn(process, 'memoryUsage').mockReturnValue({
      rss: 0,
      heapTotal: 0,
      heapUsed: 1_000_000,
      external: 0,
      arrayBuffers: 0,
    });
    try {
      setSessionTranscriptAvailableHeapBudgetForTest(1024);
      await expect(
        newTrustedReader().readTurnIndexPage(SESSION_ID),
      ).rejects.toBeInstanceOf(SessionTranscriptTooLargeError);
    } finally {
      memorySpy.mockRestore();
    }
  });

  it.each([
    {
      name: 'system session_source side_task',
      record: {
        uuid: 'side-task-root',
        parentUuid: null,
        type: 'system',
        subtype: 'session_source',
        systemPayload: { sourceType: 'side_task' },
      },
    },
    {
      name: 'system deletedTelemetryPromptIds',
      record: {
        uuid: 'deletion-root',
        parentUuid: null,
        type: 'system',
        subtype: 'custom_title',
        deletedTelemetryPromptIds: ['prompt-1'],
      },
    },
  ])('fails closed on cold $name', async ({ record }) => {
    if (!resolveSessionScanner()) return;
    await fs.writeFile(filePath, `${makeRecord(record)}\n`, 'utf8');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    const events: TurnProjectionModeEvent[] = [];
    setSessionTranscriptTurnProjectionModeHookForTest((event) =>
      events.push(event),
    );
    await newTrustedReader().readTurnIndexPage(SESSION_ID);
    expect(events.map((event) => event.mode)).toEqual(['fallback']);
  });

  it('rejects an incremental append whose fresh UUID is a persisted-Bloom false positive', async () => {
    if (!resolveSessionScanner()) return;
    const firstUuid = 'b9cefe20-0a19-415f-948e-cdd8dd712fa8';
    const seedUuids = [
      firstUuid,
      ...Array.from({ length: 6424 }, (_, i) => `bloom-seed-${i}`),
    ];
    const secondUuid = 'fresh-second-prompt';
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
        uuid: secondUuid,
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
    await newTrustedReader().readTurnIndexPage(SESSION_ID);
    expect(events.map((event) => event.mode)).toEqual(['compact_cold']);

    const persistedRaw = await fs.readFile(
      persistedTranscriptTurnProjectionCachePath(runtimeDir, filePath),
      'utf8',
    );
    const persisted = parsePersistedTurnHookProjection(persistedRaw, filePath);
    const persistedBloom = persisted?.appendState?.uuidBloom;
    expect(persistedBloom).toBeDefined();
    // Deterministic persisted-Bloom false positive for this exact seed set
    // (32 KiB / k=7); verified offline against the production Bloom builder.
    const falsePositiveUuid = 'bloom-false-positive-1158230';
    expect(seedUuids).not.toContain(falsePositiveUuid);
    expect(falsePositiveUuid).not.toBe(secondUuid);
    expect(promptUuidBloomMayContain(persistedBloom!, falsePositiveUuid)).toBe(
      true,
    );

    clearTurnProjectionCache();
    clearSessionTranscriptIndexCacheEntriesForTest();
    await fs.appendFile(
      filePath,
      `${makeRecord({
        uuid: falsePositiveUuid,
        parentUuid: secondUuid,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'false positive append' }] },
      })}\n`,
      'utf8',
    );
    events.length = 0;
    const page = await newTrustedReader().readTurnIndexPage(SESSION_ID);
    expect(events.map((event) => event.mode)).toEqual(['fallback']);
    await forceDenseOracle();
    expect(page).toEqual(
      await newDenseOracleReader().readTurnIndexPage(SESSION_ID),
    );
  });
});
