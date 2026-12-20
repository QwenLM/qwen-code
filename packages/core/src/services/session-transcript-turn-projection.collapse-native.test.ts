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
  forEachPrunedTranscriptLine,
  resolveSessionScanner,
  setSessionScannerSpawnForTesting,
  type SessionScannerSpawn,
} from './session-scanner.js';
import { persistedTranscriptTurnProjectionCachePath } from './session-transcript-index-cache.js';
import {
  SessionTranscriptReader,
  clearSessionTranscriptIndexCacheEntriesForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  setSessionTranscriptTurnProjectionModeHookForTest,
  type TurnProjectionModeEvent,
} from './session-transcript-reader.js';
import {
  clearTurnProjectionCache,
  parsePersistedTurnHookProjection,
} from './session-transcript-turn-projection.js';

const SESSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function makeRecord(fields: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: SESSION_ID,
    timestamp: '2026-12-12T00:00:00.000Z',
    ...fields,
  });
}

function makeUiTelemetry(
  uuid: string,
  parentUuid: string,
  seq: number,
): string {
  return makeRecord({
    uuid,
    parentUuid,
    type: 'system',
    subtype: 'ui_telemetry',
    systemPayload: {
      uiEvent: {
        'event.name': 'tool_call',
        prompt_id: 'non-hook',
        seq,
        payload: 'x'.repeat(240),
      },
    },
  });
}

function makeHookRecord(params: {
  uuid: string;
  parentUuid: string;
  promptId: string;
  executionId: string;
  phase: 'started' | 'dispatched' | 'ended';
  sessionId?: string;
  extra?: Record<string, unknown>;
}): string {
  const baseEvent: Record<string, unknown> = {
    'event.name': 'hook_lifecycle',
    v: 1,
    kind: 'hook',
    executionId: params.executionId,
    runtimeId: 'rt-1',
    sessionId: params.sessionId ?? SESSION_ID,
    promptId: params.promptId,
    agentId: null,
    eventName: 'PreToolUse',
    hookType: 'command',
    source: 'user',
    name: 'cmd #1',
    startedAt: 1_700_000_000_000,
    phase: params.phase,
    ...(params.phase === 'dispatched'
      ? { dispatchedAt: 1_700_000_000_010, dispatchDurationMs: 10 }
      : {}),
    ...(params.phase === 'ended'
      ? {
          endedAt: 1_700_000_000_100,
          durationMs: 100,
          outcome: 'success',
          exitCode: 0,
        }
      : {}),
    ...(params.extra ?? {}),
  };
  return makeRecord({
    uuid: params.uuid,
    parentUuid: params.parentUuid,
    type: 'system',
    subtype: 'ui_telemetry',
    systemPayload: { uiEvent: baseEvent },
  });
}

function stripSnapshot<T extends { snapshot: string }>(
  page: T | undefined,
): Omit<T, 'snapshot'> | undefined {
  if (!page) return undefined;
  const { snapshot: _ignored, ...rest } = page;
  return rest;
}

describe('session-transcript-turn-projection native Rust collapse (compact-turn-v2)', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let runtimeDir: string;
  let filePath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-turn-collapse-'));
    workspaceDir = path.join(tmpDir, 'workspace');
    runtimeDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '0');
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);
    clearSessionTranscriptIndexCacheEntriesForTest();
    clearTurnProjectionCache();

    const chatsDir = path.join(
      new Storage(workspaceDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    filePath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
  });

  afterEach(async () => {
    setSessionScannerSpawnForTesting(undefined);
    setSessionTranscriptTurnProjectionModeHookForTest(undefined);
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(undefined);
    clearSessionTranscriptIndexCacheEntriesForTest();
    clearTurnProjectionCache();
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const newReader = () =>
    new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: true,
    });

  const newDenseOracle = () =>
    new SessionTranscriptReader(workspaceDir, undefined, runtimeDir, {
      allowPersistedIndexCache: false,
    });

  const captureNativeSpawns = () => {
    const captured: Array<{ args: string[]; stdout: string }> = [];
    setSessionScannerSpawnForTesting(((
      bin: string,
      args?: readonly string[],
      opts?: Parameters<typeof spawn>[2],
    ) => {
      const child = spawn(bin, args ?? [], opts ?? {});
      const entry = { args: [...(args ?? [])], stdout: '' };
      captured.push(entry);
      child.stdout?.on('data', (chunk: Buffer | string) => {
        entry.stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      });
      return child;
    }) as unknown as SessionScannerSpawn);
    return captured;
  };

  it.skipIf(!resolveSessionScanner())(
    'collapses linear pass-through chains in Rust with exact dense + Bloom parity',
    async () => {
      const lines: string[] = [];
      lines.push(
        makeRecord({
          uuid: 'u-1',
          parentUuid: null,
          type: 'user',
          daemonPromptId: 'dp-1',
          message: { role: 'user', parts: [{ text: 'first prompt' }] },
        }),
      );
      let prev = 'u-1';
      for (let i = 0; i < 400; i += 1) {
        const id = `tel-${i}`;
        lines.push(makeUiTelemetry(id, prev, i));
        prev = id;
      }
      lines.push(
        makeRecord({
          uuid: 'notif-1',
          parentUuid: prev,
          type: 'user',
          subtype: 'notification',
          message: { role: 'user', parts: [{ text: 'background done' }] },
        }),
      );
      prev = 'notif-1';
      for (let i = 0; i < 10; i += 1) {
        const id = `asst-mid-${i}`;
        lines.push(
          makeRecord({
            uuid: id,
            parentUuid: prev,
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: `intermediate reply ${i}` }],
            },
          }),
        );
        prev = id;
      }
      lines.push(
        makeRecord({
          uuid: 'asst-thought',
          parentUuid: prev,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ text: 'hidden reasoning', thought: true }],
          },
        }),
      );
      // Sibling metadata re-anchors sharing baseLeaf `asst-thought`
      lines.push(
        makeRecord({
          uuid: 'ct-1',
          parentUuid: 'asst-thought',
          type: 'system',
          subtype: 'custom_title',
          systemPayload: { title: 'Collapsed Session' },
        }),
        makeRecord({
          uuid: 'ss-1',
          parentUuid: 'asst-thought',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'cli' },
        }),
        makeRecord({
          uuid: 'tr-1',
          parentUuid: 'asst-thought',
          type: 'system',
          subtype: 'turn_result',
          systemPayload: {
            promptId: 'dp-1',
            state: 'completed',
            endedAt: 1_700_000_001_000,
            resultText: 'R'.repeat(4096),
          },
        }),
        makeRecord({
          uuid: 'u-2',
          parentUuid: 'tr-1',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'second prompt' }] },
        }),
        makeRecord({
          uuid: 'asst-final',
          parentUuid: 'u-2',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'final answer' }] },
        }),
      );
      await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');

      const spawns = captureNativeSpawns();
      const modes: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) => modes.push(e));

      const page = await newReader().readTurnIndexPage(SESSION_ID);
      expect(modes.map((m) => m.mode)).toEqual(['compact_cold']);
      expect(spawns).toHaveLength(1);
      expect(spawns[0]!.args).toContain('--compact-turn-projection');
      expect(spawns[0]!.args).toContain('--collapse-turn-projection');
      expect(spawns[0]!.args).toContain('--expected-session-id');

      const outLines = spawns[0]!.stdout.trimEnd().split('\n');
      expect(outLines).toHaveLength(3);
      expect(JSON.parse(outLines[0]!).projection).toBe('compact-turn-v2');
      expect(outLines[1]!.startsWith('#proj\t')).toBe(true);
      expect(outLines[2]!.startsWith('#hash\t')).toBe(true);

      const projPayload = JSON.parse(outLines[1]!.slice('#proj\t'.length));
      expect(projPayload.status).toBe('ok');
      expect(projPayload.physicalRecordCount).toBe(lines.length);
      // Only u-1, final assistant asst-mid-9, tr-1, u-2, asst-final survive (5 events out of 418 records!)
      expect(projPayload.events).toHaveLength(5);
      expect(outLines[1]!).not.toContain('tel-0');
      expect(outLines[1]!).not.toContain('asst-mid-0');
      expect(outLines[1]!).not.toContain('notif-1');
      expect(outLines[1]!).not.toContain('RRRRRR');

      // Compare against dense JS oracle (Rust disabled)
      const projPath = persistedTranscriptTurnProjectionCachePath(
        runtimeDir,
        filePath,
      );
      const persistedNative = parsePersistedTurnHookProjection(
        await fs.readFile(projPath, 'utf8'),
        filePath,
      );
      expect(persistedNative).toBeDefined();

      setSessionScannerSpawnForTesting(undefined);
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();
      await fs.rm(projPath, { force: true });
      const oraclePage = await newReader().readTurnIndexPage(SESSION_ID);
      const persistedOracle = parsePersistedTurnHookProjection(
        await fs.readFile(projPath, 'utf8'),
        filePath,
      );

      expect(stripSnapshot(page)).toEqual(stripSnapshot(oraclePage));
      expect(persistedNative!.navigationTurns).toEqual(
        persistedOracle!.navigationTurns,
      );
      expect(persistedNative!.replayLength).toBe(persistedOracle!.replayLength);
      expect(persistedNative!.physicalRecordCount).toBe(
        persistedOracle!.physicalRecordCount,
      );
      expect(
        Buffer.compare(
          persistedNative!.appendState!.uuidBloom!.buffer,
          persistedOracle!.appendState!.uuidBloom!.buffer,
        ),
      ).toBe(0);
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'fails closed without mis-collapsing when a fork branches off a ui_telemetry node',
    async () => {
      // Put the fork well ahead of the 256 KiB tail window so preflight admits
      // it and Rust's turn_projection reducer itself catches the branch.
      const lines: string[] = [
        makeRecord({
          uuid: 'u-root',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'root' }] },
        }),
        makeUiTelemetry('t-branch-point', 'u-root', 1),
        makeUiTelemetry('t-abandoned', 't-branch-point', 2),
        // Non-rewind branch off the pass-through ui_telemetry node!
        makeRecord({
          uuid: 'u-forked',
          parentUuid: 't-branch-point',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'branched turn' }] },
        }),
      ];
      let prev = 'u-forked';
      for (let i = 0; i < 900; i += 1) {
        const id = `t-tail-${i}`;
        lines.push(makeUiTelemetry(id, prev, i + 10));
        prev = id;
      }
      await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');

      const spawns = captureNativeSpawns();
      const modes: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) => modes.push(e));

      const page = await newReader().readTurnIndexPage(SESSION_ID);
      expect(modes.map((m) => m.mode)).toEqual(['fallback']);
      const collapseSpawn = spawns.find((s) =>
        s.args.includes('--collapse-turn-projection'),
      );
      expect(collapseSpawn).toBeDefined();
      expect(collapseSpawn!.stdout).toContain('"status":"fallback"');

      setSessionScannerSpawnForTesting(undefined);
      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();
      const oracle = await newDenseOracle().readTurnIndexPage(SESSION_ID);
      expect(stripSnapshot(page)).toEqual(stripSnapshot(oracle));
      expect(page!.totalTurns).toBe(2);
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'extends incrementally off a collapsed ui_telemetry leaf using delta_bits Bloom and packed hooks',
    async () => {
      const baseLines = [
        makeRecord({
          uuid: 'u-1',
          parentUuid: null,
          type: 'user',
          daemonPromptId: 'p-1',
          message: { role: 'user', parts: [{ text: 'initial turn' }] },
        }),
        makeHookRecord({
          uuid: '11111111-2222-4333-8444-555555555501',
          parentUuid: 'u-1',
          promptId: 'p-1',
          executionId: 'e-1',
          phase: 'started',
        }),
        makeUiTelemetry(
          't-leaf-collapsed',
          '11111111-2222-4333-8444-555555555501',
          1,
        ),
      ];
      await fs.writeFile(filePath, `${baseLines.join('\n')}\n`, 'utf8');

      const reader = newReader();
      const initial = await reader.readTurnIndexPage(SESSION_ID);
      expect(initial!.totalTurns).toBe(1);

      // Append referencing the previously collapsed `t-leaf-collapsed` node,
      // with both a canonical lowercase RFC4122 hook UUID (tag 0) and a custom
      // non-UUID hook id (tag 1), plus foreign-session & invalid hooks ignored.
      const deltaLines = [
        makeUiTelemetry('t-delta-1', 't-leaf-collapsed', 2),
        makeHookRecord({
          uuid: 'hook-custom-uppercase-ID',
          parentUuid: 't-delta-1',
          promptId: 'p-1',
          executionId: 'e-1',
          phase: 'ended',
        }),
        makeHookRecord({
          uuid: '11111111-2222-4333-8444-555555555502',
          parentUuid: 'hook-custom-uppercase-ID',
          promptId: 'p-1',
          executionId: 'e-foreign',
          phase: 'started',
          sessionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        }),
        makeHookRecord({
          uuid: '11111111-2222-4333-8444-555555555503',
          parentUuid: '11111111-2222-4333-8444-555555555502',
          promptId: 'p-1',
          executionId: 'e-bad-exit',
          phase: 'ended',
          extra: { exitCode: 1.5 },
        }),
        makeRecord({
          uuid: 'u-2',
          parentUuid: '11111111-2222-4333-8444-555555555503',
          type: 'user',
          daemonPromptId: 'p-2',
          message: { role: 'user', parts: [{ text: 'second turn' }] },
        }),
        makeRecord({
          uuid: 'a-2',
          parentUuid: 'u-2',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'second reply' }] },
        }),
      ];
      await fs.appendFile(filePath, `${deltaLines.join('\n')}\n`, 'utf8');

      const spawns = captureNativeSpawns();
      const modes: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) => modes.push(e));
      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();

      const updated = await reader.readTurnIndexPage(SESSION_ID);
      expect(modes.map((m) => m.mode)).toEqual(['incremental']);
      expect(spawns).toHaveLength(1);
      expect(spawns[0]!.args).toContain('--initial-state-stdin');
      const projLine = spawns[0]!.stdout
        .trimEnd()
        .split('\n')
        .find((l) => l.startsWith('#proj\t'))!;
      const projObj = JSON.parse(projLine.slice('#proj\t'.length));
      expect(projObj.bloom.mode).toBe('delta_bits');
      expect(projObj.bloom.count).toBe(baseLines.length + deltaLines.length);

      const hooksPage = await reader.readTurnHooksPage(SESSION_ID, 'p-1');
      setSessionScannerSpawnForTesting(undefined);

      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();
      const oracle = newDenseOracle();
      const oraclePage = await oracle.readTurnIndexPage(SESSION_ID);
      const oracleHooks = await oracle.readTurnHooksPage(SESSION_ID, 'p-1');
      expect(stripSnapshot(updated)).toEqual(stripSnapshot(oraclePage));
      expect(stripSnapshot(hooksPage)).toEqual(stripSnapshot(oracleHooks));
      expect(hooksPage!.totalExecutions).toBe(1);
      expect(hooksPage!.executions[0]!.status).toBe('success');

      // A further append reusing the collapsed base UUID `t-leaf-collapsed`
      // must fail closed via baseBloom inside Rust.
      await fs.appendFile(
        filePath,
        `${makeUiTelemetry('t-leaf-collapsed', 'a-2', 99)}\n`,
        'utf8',
      );
      const dupModes: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) =>
        dupModes.push(e),
      );
      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();
      const afterDup = await reader.readTurnIndexPage(SESSION_ID);
      expect(dupModes.map((m) => m.mode)).toEqual(['fallback']);
      expect(stripSnapshot(afterDup)).toEqual(
        stripSnapshot(await newDenseOracle().readTurnIndexPage(SESSION_ID)),
      );
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'fails closed on managed header, malformed dirty lines, and oversized lines while tolerating missing trailing newline',
    async () => {
      // 1) Managed session header
      await fs.writeFile(
        filePath,
        `${[
          makeRecord({
            uuid: 'm-1',
            parentUuid: null,
            type: 'system',
            subtype: 'managed_session_header_v1',
          }),
          makeRecord({
            uuid: 'u-1',
            parentUuid: null,
            type: 'user',
            message: { role: 'user', parts: [{ text: 'managed prompt' }] },
          }),
        ].join('\n')}\n`,
        'utf8',
      );
      const managedSpawns = captureNativeSpawns();
      const managedModes: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) =>
        managedModes.push(e),
      );
      await expect(newReader().readTurnIndexPage(SESSION_ID)).rejects.toThrow(
        /Transcript snapshot is unavailable/,
      );
      expect(managedModes.map((m) => m.mode)).toEqual(['fallback']);
      const managedCollapse = managedSpawns.find((s) =>
        s.args.includes('--collapse-turn-projection'),
      );
      expect(managedCollapse?.stdout).toContain('"status":"fallback"');
      setSessionScannerSpawnForTesting(undefined);
      await expect(
        newDenseOracle().readTurnIndexPage(SESSION_ID),
      ).rejects.toThrow(/Transcript snapshot is unavailable/);

      // 2) Dirty/truncated JSON line mid-file
      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();
      await fs.rm(
        persistedTranscriptTurnProjectionCachePath(runtimeDir, filePath),
        { force: true },
      );
      await fs.writeFile(
        filePath,
        `${makeRecord({
          uuid: 'u-1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'before dirty' }] },
        })}\n{"uuid":"broken\n${makeRecord({
          uuid: 'u-2',
          parentUuid: 'u-1',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'after dirty' }] },
        })}\n`,
        'utf8',
      );
      const dirtyModes: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) =>
        dirtyModes.push(e),
      );
      const dirtyPage = await newReader().readTurnIndexPage(SESSION_ID);
      expect(dirtyModes.map((m) => m.mode)).toEqual(['fallback']);
      expect(stripSnapshot(dirtyPage)).toEqual(
        stripSnapshot(await newDenseOracle().readTurnIndexPage(SESSION_ID)),
      );

      // 3) Missing trailing newline stays compact_cold with bloom omitted
      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();
      await fs.rm(
        persistedTranscriptTurnProjectionCachePath(runtimeDir, filePath),
        { force: true },
      );
      await fs.writeFile(
        filePath,
        makeRecord({
          uuid: 'u-no-nl',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'no newline tail' }] },
        }),
        'utf8',
      );
      const noNlSpawns = captureNativeSpawns();
      const noNlModes: TurnProjectionModeEvent[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) =>
        noNlModes.push(e),
      );
      const noNlPage = await newReader().readTurnIndexPage(SESSION_ID);
      expect(noNlModes.map((m) => m.mode)).toEqual(['compact_cold']);
      expect(noNlSpawns[0]!.stdout).toContain('"endsWithNewline":false');
      expect(noNlSpawns[0]!.stdout).toContain('"bloom":null');
      setSessionScannerSpawnForTesting(undefined);
      expect(stripSnapshot(noNlPage)).toEqual(
        stripSnapshot(await newDenseOracle().readTurnIndexPage(SESSION_ID)),
      );

      // 4) Oversized line fails closed via EXIT_CODE_LINE_TOO_LARGE
      const longLine = `${makeRecord({
        uuid: 'u-big',
        parentUuid: null,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Z'.repeat(2048) }] },
      })}\n`;
      await fs.writeFile(filePath, longLine, 'utf8');
      await expect(
        forEachPrunedTranscriptLine(
          filePath,
          {
            startOffset: 0,
            endOffset: Buffer.byteLength(longLine),
            maxLineBytes: 512,
            compactTurnProjection: true,
            collapseTurnProjection: true,
            expectedSessionId: SESSION_ID,
            emitHash: true,
            chunkOnly: true,
            onCollapsedProjection: () => undefined,
          },
          () => undefined,
        ),
      ).rejects.toMatchObject({
        name: 'RustTranscriptLineTooLargeError',
        measuredBytes: Buffer.byteLength(longLine) - 1,
      });
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'rebuilds an append branching from a collapsed internal parent',
    async () => {
      const root = makeRecord({
        uuid: 'root',
        parentUuid: null,
        type: 'user',
        message: { parts: [{ text: 'root' }] },
      });
      const abandoned = makeRecord({
        uuid: 'old',
        parentUuid: 'internal',
        type: 'user',
        message: { parts: [{ text: 'abandoned' }] },
      });
      await fs.writeFile(
        filePath,
        [root, makeUiTelemetry('internal', 'root', 1), abandoned, ''].join(
          '\n',
        ),
      );
      const reader = newReader();
      expect((await reader.readTurnIndexPage(SESSION_ID)).totalTurns).toBe(2);
      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();
      const spawns = captureNativeSpawns();
      await fs.appendFile(
        filePath,
        makeRecord({
          uuid: 'new',
          parentUuid: 'internal',
          type: 'user',
          message: { parts: [{ text: 'replacement' }] },
        }) + '\n',
      );
      const page = await reader.readTurnIndexPage(SESSION_ID);
      expect(
        spawns.find((s) => s.args.includes('--initial-state-stdin'))?.stdout,
      ).toContain('"status":"fallback"');
      expect(page.turns.map((t) => t.turnId)).toEqual(['root', 'new']);
      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
      expect(page).toEqual(
        await newDenseOracle().readTurnIndexPage(SESSION_ID),
      );
    },
  );

  it
    .skipIf(!resolveSessionScanner())
    .each([
      'control',
      'assistant offset',
      'assistant sequence',
      'anchor sum',
      'empty leaf',
      'delta bytes',
      'user span',
      'user position',
      'user length',
      'hook offset',
      'hook span',
      'hook min',
      'hook max',
      'assistant uuid reuse',
      'hook uuid reuse',
      'hook span reuse',
      'duplicate position',
      'anchor suffix position',
      'span reuse',
      'managed user',
      'forked user',
      'duplicate user',
      'base duplicate',
      'shrunk replay',
      'early position',
      'physical count',
      'offset floor',
      'sequence floor',
      'replay length',
      'anchor depth',
      'hook sequence',
      'Bloom bit',
      'explicit fallback',
    ])(
    'checks %s on a native append before accepting its state',
    async (scenario) => {
      const user = (uuid: string, parentUuid: string | null) =>
        makeRecord({
          uuid,
          parentUuid,
          type: 'user',
          message: { parts: [{ text: uuid }] },
        });
      const pad = scenario === 'explicit fallback' ? 'x'.repeat(65536) : '';
      const base =
        user('root', null) +
        '\n' +
        makeRecord({
          uuid: 'leaf',
          parentUuid: 'root',
          type: 'tool_result',
          pad,
        }) +
        '\n';
      await fs.writeFile(filePath, base);
      const reader = newReader();
      await reader.readTurnIndexPage(SESSION_ID);
      const hook = { promptId: 'p', executionId: 'e' };
      const delta = [
        user('next', 'leaf'),
        makeHookRecord({
          ...hook,
          uuid: 'h1',
          parentUuid: 'next',
          phase: 'started',
        }),
        makeHookRecord({
          ...hook,
          uuid: 'h2',
          parentUuid: 'h1',
          phase: 'ended',
        }),
        makeRecord({
          uuid: 'reply',
          parentUuid: 'h2',
          type: 'assistant',
          message: { parts: [{ text: 'answer' }] },
        }),
        // Pass-through tail: occupies a record span no event claims, so forged
        // events can reuse a free span without tripping the overlap check.
        makeRecord({ uuid: 'tail', parentUuid: 'reply', type: 'tool_result' }),
        '',
      ].join('\n');
      await fs.appendFile(filePath, delta);
      clearSessionTranscriptIndexCacheEntriesForTest();
      clearTurnProjectionCache();
      const modes: string[] = [];
      setSessionTranscriptTurnProjectionModeHookForTest((e) =>
        modes.push(e.mode),
      );
      let frames = 0;
      setSessionScannerSpawnForTesting(((
        bin: string,
        args: readonly string[],
        opts: Parameters<typeof spawn>[2],
      ) => {
        const child = spawn(bin, args, opts);
        if (!args.includes('--initial-state-stdin')) return child;
        const source = child.stdout!;
        const output = new PassThrough();
        let text = '';
        source.setEncoding('utf8').on('data', (chunk) => {
          text += chunk;
        });
        source.on('end', () => {
          const [header, frame, hash] = text.split('\n');
          const p = JSON.parse(frame!.slice(6));
          expect(p.status).toBe('ok');
          expect(p.bloom.mode).toBe('delta_bits');
          expect(p.events[0].slice(0, 2)).toEqual([
            'u',
            Buffer.byteLength(base),
          ]);
          expect(p.events[1][0]).toBe('a');
          const size = Buffer.byteLength(base) + Buffer.byteLength(delta);
          const floor = Buffer.byteLength(base);
          frames++;
          switch (scenario) {
            case 'assistant offset':
              p.events[1][1] = floor - 1;
              break;
            case 'assistant sequence':
              p.events[1][3] = 1;
              break;
            case 'anchor sum':
              p.baseReplayLength--;
              break;
            case 'empty leaf':
              p.baseLeaf = '';
              break;
            case 'delta bytes':
              p.deltaPhysicalCount = Buffer.byteLength(delta) + 1;
              p.physicalRecordCount = p.bloom.count = p.deltaPhysicalCount + 2;
              break;
            case 'user span':
              p.events[0][2] = size - floor + 1;
              break;
            case 'user position':
              p.events[0][4] = p.replayLength;
              break;
            case 'user length':
              p.events[0][2] = 0;
              break;
            case 'hook offset':
            case 'hook span':
            case 'hook min':
            case 'hook max': {
              const offset =
                scenario === 'hook offset'
                  ? floor - 1
                  : scenario === 'hook span'
                    ? size
                    : floor;
              const seq =
                scenario === 'hook min'
                  ? 1
                  : scenario === 'hook max'
                    ? p.physicalRecordCount
                    : 2;
              expect(offset).toBeLessThan(16384);
              p.hooks[0][1] = Buffer.from([
                1,
                2,
                104,
                49,
                (offset & 127) | 128,
                offset >> 7,
                1,
                seq,
              ]).toString('base64');
              break;
            }
            case 'hook span reuse': {
              // Stay inside the decoder's bounds so the hook span, not a
              // bounds rejection, is what reaches the overlap check.
              const varint = (n: number) => {
                const out: number[] = [];
                do {
                  let byte = n & 127;
                  n >>>= 7;
                  if (n) byte |= 128;
                  out.push(byte);
                } while (n);
                return out;
              };
              p.hooks[0][1] = Buffer.from([
                1,
                2,
                104,
                49,
                ...varint(p.events[0][1]),
                ...varint(p.events[0][2]),
                2,
              ]).toString('base64');
              break;
            }
            case 'assistant uuid reuse':
              p.events[0][5].uuid = p.events[1][4];
              break;
            case 'hook uuid reuse':
              p.events[0][5].uuid = 'h1';
              break;
            case 'duplicate position':
            case 'span reuse': {
              const tailLine = makeRecord({
                uuid: 'tail',
                parentUuid: 'reply',
                type: 'tool_result',
              });
              const clone = [...p.events[0]];
              clone[5] = JSON.parse(user('forged', 'reply'));
              clone[3] = p.physicalRecordCount - 1;
              if (scenario === 'span reuse') {
                clone[4] = p.events[0][4] + 1;
              } else {
                clone[1] = size - 1 - Buffer.byteLength(tailLine);
                clone[2] = Buffer.byteLength(tailLine);
              }
              p.events.push(clone);
              break;
            }
            case 'anchor suffix position':
              p.anchorLeaf = 'h2';
              p.anchorDepth = 1;
              p.baseReplayLength = p.replayLength - 1;
              p.events[0][4] = p.baseReplayLength;
              break;
            case 'managed user':
              p.events[0][5].subtype = 'managed_session_header_v1';
              break;
            case 'forked user':
              p.events[0][5].forkedFrom = null;
              break;
            case 'duplicate user':
              p.events.push(p.events[0]);
              break;
            case 'base duplicate':
              p.events[0][5].uuid = 'root';
              break;
            case 'shrunk replay':
              p.baseReplayLength = p.replayLength = 1;
              p.events = [];
              break;
            case 'early position':
              p.events[0][4] = 1;
              break;
            case 'physical count':
              p.physicalRecordCount++;
              break;
            case 'offset floor':
              p.events[0][1]--;
              break;
            case 'sequence floor':
              p.events[0][3]--;
              break;
            case 'replay length':
              p.baseReplayLength = p.replayLength = p.physicalRecordCount + 1;
              break;
            case 'anchor depth':
              p.anchorLeaf = 'unexpected';
              break;
            case 'hook sequence': {
              const packed = Buffer.from(p.hooks[0][1], 'base64');
              expect(packed.at(-1)).toBe(1);
              packed[packed.length - 1] = 0;
              p.hooks[0][1] = packed.toString('base64');
              break;
            }
            case 'Bloom bit':
              p.bloom.bits = Buffer.from([0x80, 0x80, 0x08]).toString('base64');
              break;
            case 'explicit fallback':
              output.end(
                `${header}\n#proj\t{"version":1,"status":"fallback"}\n`,
              );
              return;
            default:
              break;
          }
          output.end(`${header}\n#proj\t${JSON.stringify(p)}\n${hash}\n`);
        });
        return Object.assign(child, { stdout: output });
      }) as SessionScannerSpawn);
      const page = await reader.readTurnIndexPage(SESSION_ID);
      expect(frames).toBe(1);
      expect(modes).toEqual([
        scenario === 'control' ? 'incremental' : 'fallback',
      ]);
      expect(page.turns.map((t) => t.turnId)).toEqual(['root', 'next']);
    },
  );

  it.skipIf(!resolveSessionScanner())(
    'rejects mismatched projection headers and stray frames in collapsed protocol mode',
    async () => {
      const fakeSpawn = (stdoutText: string): SessionScannerSpawn =>
        (() => {
          const child = new EventEmitter() as EventEmitter & {
            stdout: PassThrough;
            stderr: PassThrough;
            kill: () => boolean;
            unref: () => void;
          };
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.kill = () => true;
          child.unref = () => undefined;
          queueMicrotask(() => {
            child.stdout.end(stdoutText);
            child.stderr.end();
            child.emit('close', 0, null);
          });
          return child;
        }) as unknown as SessionScannerSpawn;

      const header = JSON.stringify({
        version: 1,
        bytesRead: 10,
        endsWithNewline: true,
        projection: 'compact-turn-v2',
      });
      const badPayloads = [
        `${header}\n#proj\t{"version":2,"status":"fallback"}\n`,
        `${header}\n#proj\t{"version":1,"status":"unknown"}\n`,
        // Legacy compact-turn-v1 header must be rejected when collapse mode is requested
        `${JSON.stringify({ version: 1, bytesRead: 10, endsWithNewline: true, projection: 'compact-turn-v1' })}\n#proj\t{"version":1,"status":"fallback"}\n`,
        // Stray record line in collapsed mode
        `${JSON.stringify({ version: 1, bytesRead: 10, endsWithNewline: true, projection: 'compact-turn-v2' })}\n0\t0\t[]\n`,
        // Trailing #hash after fallback
        `${JSON.stringify({ version: 1, bytesRead: 10, endsWithNewline: true, projection: 'compact-turn-v2' })}\n#proj\t{"version":1,"status":"fallback"}\n#hash\t{"version":1,"linearOmitted":true,"chunkSize":1048576,"deltaFullChunkHashes":"","tailMidstate":"","snapshotStable":true}\n`,
        // Missing #proj frame
        `${JSON.stringify({ version: 1, bytesRead: 10, endsWithNewline: true, projection: 'compact-turn-v2' })}\n`,
      ];

      for (const payload of badPayloads) {
        setSessionScannerSpawnForTesting(fakeSpawn(payload));
        const meta = await forEachPrunedTranscriptLine(
          filePath,
          {
            startOffset: 0,
            endOffset: 10,
            maxLineBytes: 1024,
            compactTurnProjection: true,
            collapseTurnProjection: true,
            expectedSessionId: SESSION_ID,
            emitHash: true,
            chunkOnly: true,
            onCollapsedProjection: () => undefined,
          },
          () => undefined,
        );
        expect(meta).toBeUndefined();
      }
    },
  );
});
