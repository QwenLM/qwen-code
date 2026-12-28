/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  resetDebugLoggingState,
  runWithDebugLogSession,
} from '../utils/debugLogger.js';
import type { ChatRecord } from './chatRecordingService.js';
import type { SessionSourcesSnapshot } from './session-sources.js';
import { SessionService } from './sessionService.js';
import { resolveSessionScanner } from './session-scanner.js';
import { isRustTranscriptSelectDisabled } from './session-transcript-native-select.js';
import {
  SessionTranscriptReader,
  getSessionTranscriptIndexCacheStatsForTest,
  getSessionTranscriptSideRecordCacheStatsForTest,
  getSessionTranscriptTurnProjectionCacheStatsForTest,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptAvailableHeapBudgetForTest,
  setSessionTranscriptMaxIndexEstimateBytesForTest,
  setSessionTranscriptMaxLineBytesForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  setSessionTranscriptReadStreamBytesHookForTest,
  setSessionTranscriptSelectedLineReadHookForTest,
  type TranscriptReadStreamBytesEvent,
} from './session-transcript-reader.js';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const CARD_A = 'gc_aaaaaaaaaaaaaaaaaaaaaa';
const CARD_B = 'gc_bbbbbbbbbbbbbbbbbbbbbb';

const itNative =
  resolveSessionScanner() && !isRustTranscriptSelectDisabled() ? it : it.skip;

function makeSourceSnapshot(
  sessionId: string,
  revision: number,
  url: string,
): SessionSourcesSnapshot {
  const locator = { type: 'url' as const, url };
  const id = crypto
    .createHash('sha256')
    .update(JSON.stringify([sessionId, locator, null]))
    .digest('hex');
  const ts = '2026-12-09T10:00:00.000Z';
  return {
    version: 1,
    revision,
    sources: [
      {
        id,
        kind: 'link',
        title: `Doc ${revision}`,
        locator,
        createdAt: ts,
        updatedAt: ts,
      },
    ],
  };
}

describe('session transcript side records (readSessionSources & readGeneratedUiStates)', () => {
  let tmpRoot: string;
  let runtimeDir: string;
  let projectDir: string;
  let foreignProjectDir: string;
  let service: SessionService;
  let foreignService: SessionService;
  let reader: SessionTranscriptReader;
  let transcriptPath: string;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-side-records-'));
    runtimeDir = path.join(tmpRoot, 'runtime');
    projectDir = path.join(tmpRoot, 'workspace');
    foreignProjectDir = path.join(tmpRoot, 'other-workspace');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(foreignProjectDir, { recursive: true });
    service = new SessionService(projectDir, { runtimeBaseDir: runtimeDir });
    foreignService = new SessionService(foreignProjectDir, {
      runtimeBaseDir: runtimeDir,
    });
    reader = new SessionTranscriptReader(projectDir, undefined, runtimeDir);
    const chatsDir = path.join(
      new Storage(projectDir, runtimeDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetSessionTranscriptIndexCacheForTest();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const userRec = (
    uuid: string,
    parentUuid: string | null,
    text = 'hi',
    overrides: Partial<ChatRecord> = {},
  ): ChatRecord =>
    ({
      uuid,
      parentUuid,
      sessionId: SESSION_ID,
      timestamp: '2026-12-09T10:00:00.000Z',
      type: 'user',
      cwd: projectDir,
      version: '0.29.8',
      message: { role: 'user', parts: [{ text }] },
      ...overrides,
    }) as ChatRecord;

  const assistantRec = (
    uuid: string,
    parentUuid: string | null,
    text = 'ok',
    overrides: Partial<ChatRecord> = {},
  ): ChatRecord =>
    ({
      uuid,
      parentUuid,
      sessionId: SESSION_ID,
      timestamp: '2026-12-09T10:00:01.000Z',
      type: 'assistant',
      cwd: projectDir,
      version: '0.29.8',
      model: 'test-model',
      message: { role: 'model', parts: [{ text }] },
      ...overrides,
    }) as ChatRecord;

  const sysRec = (
    uuid: string,
    parentUuid: string | null,
    subtype: string,
    systemPayload: unknown,
    overrides: Partial<ChatRecord> = {},
  ): ChatRecord =>
    ({
      uuid,
      parentUuid,
      sessionId: SESSION_ID,
      timestamp: '2026-12-09T10:00:02.000Z',
      type: 'system',
      subtype,
      cwd: projectDir,
      version: '0.29.8',
      systemPayload,
      ...overrides,
    }) as unknown as ChatRecord;

  async function writeLines(
    entries: ReadonlyArray<ChatRecord | string>,
    targetPath = transcriptPath,
  ): Promise<number> {
    const content =
      entries
        .map((entry) =>
          typeof entry === 'string' ? entry : JSON.stringify(entry),
        )
        .join('\n') + '\n';
    await fs.writeFile(targetPath, content, 'utf8');
    return Buffer.byteLength(content, 'utf8');
  }

  it('reuses warm TranscriptIndex and reads only targeted side-record byte ranges', async () => {
    const bigPad = 'A'.repeat(64 * 1024);
    const records: ChatRecord[] = [];
    let prev: string | null = null;
    for (let i = 0; i < 32; i++) {
      const u = `u-${i}`;
      const a = `a-${i}`;
      records.push(userRec(u, prev, `turn ${i}`));
      records.push(assistantRec(a, u, `reply ${i} ${bigPad}`));
      prev = a;
    }
    const snap1 = makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/1');
    const snap2 = makeSourceSnapshot(SESSION_ID, 2, 'https://example.com/2');
    records.push(sysRec('src-1', prev, 'session_sources_snapshot', snap1));
    records.push(sysRec('src-2', prev, 'session_sources_snapshot', snap2));
    records.push(
      sysRec('gui-1', prev, 'generated_ui_state', {
        version: 1,
        cardId: CARD_A,
        revision: 1,
        value: { step: 1 },
      }),
    );
    const totalBytes = await writeLines(records);
    expect(totalBytes).toBeGreaterThan(2 * 1024 * 1024);

    // Warm the module-level index cache through the legacy restore. Native
    // selection deliberately leaves the index cold, so the warm-index contract
    // pinned here needs the legacy path to establish its precondition.
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'recent', limit: 2, hideInheritedHistory: false },
    });
    vi.unstubAllEnvs();

    const streamed: TranscriptReadStreamBytesEvent[] = [];
    const selectedReads: Array<{ offset: number; length: number }> = [];
    setSessionTranscriptReadStreamBytesHookForTest((ev) => streamed.push(ev));
    setSessionTranscriptSelectedLineReadHookForTest((offset, length) => {
      selectedReads.push({ offset, length });
    });

    const sources = await service.readSessionSources(SESSION_ID);
    expect(sources).toEqual({ sourcesSnapshot: snap2 });
    expect(streamed).toEqual([]);
    // Only firstRecord + latest session_sources_snapshot were pread'd.
    expect(selectedReads).toHaveLength(2);
    const sourcesBytesRead = selectedReads.reduce((s, r) => s + r.length, 0);
    expect(sourcesBytesRead).toBeLessThan(4096);

    selectedReads.length = 0;
    const uiStates = await service.readGeneratedUiStates(SESSION_ID);
    expect(uiStates).toEqual({
      states: new Map([[CARD_A, { revision: 1, value: { step: 1 } }]]),
      maxRevision: 1,
    });
    expect(streamed).toEqual([]);
    // Only firstRecord + the single generated_ui_state line were pread'd.
    expect(selectedReads).toHaveLength(2);
    const uiBytesRead = selectedReads.reduce((s, r) => s + r.length, 0);
    expect(uiBytesRead).toBeLessThan(4096);
  });

  itNative(
    'native cold restore leaves the index cold, so the first side-record read builds it',
    async () => {
      const bigPad = 'A'.repeat(64 * 1024);
      const records: ChatRecord[] = [];
      let prev: string | null = null;
      for (let i = 0; i < 32; i++) {
        const u = `u-${i}`;
        const a = `a-${i}`;
        records.push(userRec(u, prev, `turn ${i}`));
        records.push(assistantRec(a, u, `reply ${i} ${bigPad}`));
        prev = a;
      }
      const snap = makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/1');
      records.push(sysRec('src-1', prev, 'session_sources_snapshot', snap));
      const totalBytes = await writeLines(records);
      expect(totalBytes).toBeGreaterThan(2 * 1024 * 1024);

      const streamed: TranscriptReadStreamBytesEvent[] = [];
      const selectedReads: Array<{ offset: number; length: number }> = [];
      const installHooks = (): void => {
        setSessionTranscriptReadStreamBytesHookForTest((ev) =>
          streamed.push(ev),
        );
        setSessionTranscriptSelectedLineReadHookForTest((offset, length) => {
          selectedReads.push({ offset, length });
        });
      };

      await service.readRestoreProjection(SESSION_ID, {
        replay: { kind: 'recent', limit: 2, hideInheritedHistory: false },
      });
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
      installHooks();

      expect(await service.readSessionSources(SESSION_ID)).toEqual({
        sourcesSnapshot: snap,
      });
      expect(streamed).toHaveLength(1);
      expect(streamed[0]!.bytesRead).toBe(totalBytes);
      expect(selectedReads).toHaveLength(2);
      expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);

      selectedReads.length = 0;
      expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
        states: new Map(),
        maxRevision: 0,
      });
      expect(streamed).toHaveLength(1);
      expect(selectedReads).toHaveLength(1);

      // Control arm: with selection disabled the restore warms the index, so
      // the first side-record read is already targeted.
      resetSessionTranscriptIndexCacheForTest();
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
      await service.readRestoreProjection(SESSION_ID, {
        replay: { kind: 'recent', limit: 2, hideInheritedHistory: false },
      });
      installHooks();
      streamed.length = 0;
      selectedReads.length = 0;
      expect(await service.readSessionSources(SESSION_ID)).toEqual({
        sourcesSnapshot: snap,
      });
      expect(streamed).toEqual([]);
      expect(selectedReads).toHaveLength(2);
      vi.unstubAllEnvs();
    },
  );

  it('reads only firstRecord when no sources or generated-UI records exist', async () => {
    await writeLines([
      userRec('u1', null, 'hello'),
      assistantRec('a1', 'u1', 'B'.repeat(64 * 1024)),
    ]);
    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'recent', limit: 2, hideInheritedHistory: false },
    });

    const selectedReads: Array<{ offset: number; length: number }> = [];
    setSessionTranscriptSelectedLineReadHookForTest((offset, length) => {
      selectedReads.push({ offset, length });
    });

    expect(await service.readSessionSources(SESSION_ID)).toEqual({});
    expect(selectedReads).toHaveLength(1);

    selectedReads.length = 0;
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map(),
      maxRevision: 0,
    });
    expect(selectedReads).toHaveLength(1);
  });

  it.each(['default', 'TypeScript'])(
    'restores a mixed snapshot with the %s transcript reader',
    async (mode) => {
      if (mode === 'TypeScript')
        vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_SELECT', '1');
      const prior = makeSourceSnapshot(
        SESSION_ID,
        1,
        'https://example.com/old',
      );
      const mixed = makeSourceSnapshot(
        SESSION_ID,
        2,
        'https://example.com/new',
      );
      const timestamp = '2026-12-09T10:00:01.000Z';
      const identity = ['remote', 'build', 'tests', 'child'];
      const id = crypto
        .createHash('sha256')
        .update(JSON.stringify([SESSION_ID, identity, null]))
        .digest('hex');
      mixed.version = 2;
      mixed.sources.unshift({
        id,
        kind: 'session',
        title: 'Review',
        locator: {
          type: 'session',
          scope: 'remote',
          daemonLink: 'build',
          workspaceId: 'tests',
          workspaceGeneration: 'current',
          sessionId: 'child',
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      await writeLines([
        userRec('u1', null),
        assistantRec('a1', 'u1'),
        sysRec('src-1', 'a1', 'session_sources_snapshot', prior),
        sysRec('src-2', 'a1', 'session_sources_snapshot', mixed),
      ]);
      expect(await service.readSessionSources(SESSION_ID)).toEqual({
        sourcesSnapshot: mixed,
      });
    },
  );

  it('keeps the last physical segment when two session_sources_snapshot records share a UUID', async () => {
    const snap1 = makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/old');
    const snap2 = makeSourceSnapshot(SESSION_ID, 2, 'https://example.com/new');
    await writeLines([
      userRec('u1', null),
      assistantRec('a1', 'u1'),
      sysRec('dup-src', 'a1', 'session_sources_snapshot', snap1),
      sysRec('dup-src', 'a1', 'session_sources_snapshot', snap2),
    ]);

    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snap2,
    });
  });

  it('handles raw U+2028 and U+2029 inside conversation lines without false corruption', async () => {
    const snap = makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/u2028');
    await writeLines([
      userRec('u1', null, 'line\u2028sep\u2029para'),
      assistantRec('a1', 'u1', 'reply\u2028ok'),
      sysRec('src-1', 'a1', 'session_sources_snapshot', snap),
      sysRec('gui-1', 'a1', 'generated_ui_state', {
        version: 1,
        cardId: CARD_A,
        revision: 3,
        value: 'ok',
      }),
    ]);

    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snap,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map([[CARD_A, { revision: 3, value: 'ok' }]]),
      maxRevision: 3,
    });
  });

  it('retains generated-UI states chained behind side records and handles fragmented matching parents', async () => {
    await writeLines([
      userRec('u1', null),
      assistantRec('a1', 'u1', 'part 1'),
      // Duplicate UUID with identical parentUuid (normal streaming fragment) is valid.
      assistantRec('a1', 'u1', 'part 2'),
      sysRec('art-1', 'a1', 'session_artifact_event', {
        version: 1,
        sessionId: SESSION_ID,
        sequence: 1,
        changes: [],
      }),
      sysRec(
        'src-side',
        'art-1',
        'session_sources_snapshot',
        makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/side'),
      ),
      sysRec('gui-1', 'src-side', 'generated_ui_state', {
        version: 1,
        cardId: CARD_A,
        revision: 2,
        value: 'chained',
      }),
      // Abandoned branch save raises maxRevision but is not restored into states.
      assistantRec('abandoned', 'u1', 'old'),
      sysRec('gui-abandoned', 'abandoned', 'generated_ui_state', {
        version: 1,
        cardId: CARD_B,
        revision: 5,
        value: 'old-branch',
      }),
      // Re-anchor active leaf after a1.
      assistantRec('a2', 'a1', 'next'),
    ]);

    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map([[CARD_A, { revision: 2, value: 'chained' }]]),
      maxRevision: 5,
    });
  });

  it('rejects 2-node parent cycles on the active chain in readGeneratedUiStates', async () => {
    await writeLines([
      userRec('u1', null),
      assistantRec('a1', 'a2'),
      assistantRec('a2', 'a1'),
      sysRec('gui-1', 'a2', 'generated_ui_state', {
        version: 1,
        cardId: CARD_A,
        revision: 1,
        value: 'cycle',
      }),
    ]);

    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
  });

  it('caches incomplete-transcript unavailable outcomes without re-scanning on retries, extends incrementally on append, and recovers on repair', async () => {
    const bigPad = 'Z'.repeat(32 * 1024);
    const validRecords: ChatRecord[] = [
      userRec('u1', null, 'hello'),
      assistantRec('a1', 'u1', bigPad),
      assistantRec('a2', 'a1', bigPad),
      sysRec(
        'src-1',
        'a2',
        'session_sources_snapshot',
        makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/1'),
      ),
      sysRec('gui-1', 'a2', 'generated_ui_state', {
        version: 1,
        cardId: CARD_A,
        revision: 1,
        value: 'v1',
      }),
    ];
    const brokenLine = '{"uuid":"broken","type":"user","message":{"parts":[';
    const corruptSize = await writeLines([...validRecords, brokenLine]);

    const streamed: TranscriptReadStreamBytesEvent[] = [];
    const selectedReads: Array<{ offset: number; length: number }> = [];
    setSessionTranscriptReadStreamBytesHookForTest((ev) => streamed.push(ev));
    setSessionTranscriptSelectedLineReadHookForTest((offset, length) => {
      selectedReads.push({ offset, length });
    });

    // Attempt 1 populates index + unavailable snapshot cache.
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
    expect(getSessionTranscriptSideRecordCacheStatsForTest()).toMatchObject({
      sourcesSize: 1,
      generatedUiSize: 1,
      sourcesHits: 0,
      generatedUiHits: 0,
    });

    // Attempts 2 & 3 on unchanged file must perform ZERO disk streaming and ZERO preads.
    streamed.length = 0;
    selectedReads.length = 0;
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
    expect(streamed).toEqual([]);
    expect(selectedReads).toEqual([]);
    expect(getSessionTranscriptSideRecordCacheStatsForTest()).toMatchObject({
      sourcesHits: 2,
      generatedUiHits: 1,
    });

    // Appending a clean turn extends the cached base index incrementally rather
    // than re-scanning the entire file from offset 0.
    const appendedLine = `${JSON.stringify(assistantRec('a3', 'a2', 'after-corrupt'))}\n`;
    await fs.appendFile(transcriptPath, appendedLine, 'utf8');
    streamed.length = 0;
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(streamed).toHaveLength(1);
    expect(streamed[0]!.startOffset).toBe(corruptSize);
    expect(streamed[0]!.bytesRead).toBe(
      Buffer.byteLength(appendedLine, 'utf8'),
    );

    // Repairing the file invalidates the snapshot key and recovers cleanly.
    const repairedSnap = makeSourceSnapshot(
      SESSION_ID,
      2,
      'https://example.com/repaired',
    );
    await writeLines([
      ...validRecords,
      sysRec('src-2', 'a2', 'session_sources_snapshot', repairedSnap),
    ]);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: repairedSnap,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map([[CARD_A, { revision: 1, value: 'v1' }]]),
      maxRevision: 1,
    });
  });

  it('enforces workspace ownership on cached complete-file unavailable outcomes even after an unvalidated caller warms the cache', async () => {
    await writeLines([
      userRec('u1', null),
      assistantRec('a1', 'missing-parent'),
      sysRec('src-bad', 'a1', 'session_sources_snapshot', {
        version: 99,
        revision: 1,
        sources: [],
      }),
    ]);

    // Caller without validateFirstRecord warms the unavailable cache.
    expect(await reader.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await reader.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });

    // A foreign-workspace reader pointing at the same transcript path MUST still
    // receive the workspace mismatch error (not a cached unavailable bypass).
    const foreignChatsDir = path.join(
      new Storage(foreignProjectDir, runtimeDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(foreignChatsDir, { recursive: true });
    await fs.copyFile(
      transcriptPath,
      path.join(foreignChatsDir, `${SESSION_ID}.jsonl`),
    );

    const foreignReader = new SessionTranscriptReader(
      foreignProjectDir,
      undefined,
      runtimeDir,
    );
    // Warm foreign path without validateFirstRecord first.
    expect(await foreignReader.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await foreignReader.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });

    // Now foreignService (with validateFirstRecord) MUST throw mismatch!
    await expect(foreignService.readSessionSources(SESSION_ID)).rejects.toThrow(
      'Source session workspace does not match',
    );
    await expect(
      foreignService.readGeneratedUiStates(SESSION_ID),
    ).rejects.toThrow('Session workspace does not match');

    // Owning service populates firstRecordOwner into cache and subsequent retries hit cache.
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });

    const selectedReads: Array<{ offset: number; length: number }> = [];
    setSessionTranscriptSelectedLineReadHookForTest((offset, length) => {
      selectedReads.push({ offset, length });
    });
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
    expect(selectedReads).toEqual([]);
    expect(getSessionTranscriptSideRecordCacheStatsForTest()).toMatchObject({
      sourcesHits: 1,
      generatedUiHits: 1,
    });

    // A rejecting validator hitting the SAME cached entry (with firstRecordOwner
    // already populated) MUST still throw workspace mismatch without any pread.
    await expect(
      reader.readSessionSources(SESSION_ID, () => false),
    ).rejects.toThrow('Source session workspace does not match');
    await expect(
      reader.readGeneratedUiStates(SESSION_ID, () => false),
    ).rejects.toThrow('Session workspace does not match');
    expect(selectedReads).toEqual([]);
    expect(getSessionTranscriptSideRecordCacheStatsForTest()).toMatchObject({
      sourcesHits: 2,
      generatedUiHits: 2,
    });
  });

  it('handles missing, empty, whitespace-only, metadata-only, directory, and symlink paths safely', async () => {
    // Missing file -> empty
    expect(await service.readSessionSources(SESSION_ID)).toEqual({});
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map(),
      maxRevision: 0,
    });

    // 0-byte file -> empty
    await fs.writeFile(transcriptPath, '', 'utf8');
    expect(await service.readSessionSources(SESSION_ID)).toEqual({});
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map(),
      maxRevision: 0,
    });

    // Whitespace-only file -> empty
    await fs.writeFile(transcriptPath, '   \n\n  \n', 'utf8');
    expect(await service.readSessionSources(SESSION_ID)).toEqual({});
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map(),
      maxRevision: 0,
    });

    // Metadata-only file (no conversation records -> EmptySessionTranscriptError path)
    const snap = makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/meta');
    await writeLines([
      sysRec('src-meta', null, 'session_sources_snapshot', snap),
      sysRec('gui-meta', null, 'generated_ui_state', {
        version: 1,
        cardId: CARD_A,
        revision: 4,
        value: 'meta',
      }),
    ]);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snap,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map(),
      maxRevision: 4,
    });

    // Metadata-only file with truncated tail caches unavailable on retry.
    await writeLines([
      sysRec('src-meta', null, 'session_sources_snapshot', snap),
      '{"uuid":"cut","type":"system"',
    ]);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
    const metaStreamed: TranscriptReadStreamBytesEvent[] = [];
    setSessionTranscriptReadStreamBytesHookForTest((ev) =>
      metaStreamed.push(ev),
    );
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
    expect(metaStreamed).toEqual([]);
    setSessionTranscriptReadStreamBytesHookForTest(undefined);
    resetSessionTranscriptIndexCacheForTest();

    // Metadata-only file with mismatched sessionId returns unavailable.
    await writeLines([
      sysRec('src-wrong-sid', null, 'session_sources_snapshot', snap, {
        sessionId: '22222222-2222-4222-8222-222222222222',
      }),
    ]);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
    resetSessionTranscriptIndexCacheForTest();

    // Directory at transcriptPath -> unavailable without poisoning cache.
    await fs.unlink(transcriptPath);
    await fs.mkdir(transcriptPath);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
    await fs.rmdir(transcriptPath);

    // Symlink -> unavailable without poisoning cache when replaced by the real file
    const targetFile = path.join(tmpRoot, 'real-target.jsonl');
    await writeLines(
      [
        userRec('u1', null),
        assistantRec('a1', 'u1'),
        sysRec('src-real', 'a1', 'session_sources_snapshot', snap),
      ],
      targetFile,
    );
    await fs.symlink(targetFile, transcriptPath);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
    expect(getSessionTranscriptSideRecordCacheStatsForTest()).toMatchObject({
      sourcesSize: 0,
      generatedUiSize: 0,
    });
    // Replacing symlink with the real target file (same inode/size/mtime) succeeds immediately.
    await fs.unlink(transcriptPath);
    await fs.rename(targetFile, transcriptPath);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snap,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map(),
      maxRevision: 0,
    });
  });

  it('caches non-retryable too-large refusals but never caches retryable heap-pressure refusals', async () => {
    const snap = makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/big');
    await writeLines([
      userRec('u1', null),
      assistantRec('a1', 'u1', 'X'.repeat(4096)),
      sysRec('src-1', 'a1', 'session_sources_snapshot', snap),
    ]);

    // Non-retryable line-too-large refusal gets cached under snapshot signature.
    setSessionTranscriptMaxLineBytesForTest(1024);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(getSessionTranscriptSideRecordCacheStatsForTest().sourcesSize).toBe(
      1,
    );
    const streamed: TranscriptReadStreamBytesEvent[] = [];
    setSessionTranscriptReadStreamBytesHookForTest((ev) => streamed.push(ev));
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(streamed).toEqual([]);
    expect(getSessionTranscriptSideRecordCacheStatsForTest().sourcesHits).toBe(
      1,
    );

    // Reset and test retryable transient heap pressure: MUST NOT cache unavailable.
    resetSessionTranscriptIndexCacheForTest();
    setSessionTranscriptMaxIndexEstimateBytesForTest(64 * 1024 * 1024);
    setSessionTranscriptAvailableHeapBudgetForTest(128);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      unavailable: true,
    });
    expect(getSessionTranscriptSideRecordCacheStatsForTest()).toMatchObject({
      sourcesSize: 0,
      generatedUiSize: 0,
    });

    // Once heap pressure subsides, the exact same unchanged file succeeds!
    setSessionTranscriptAvailableHeapBudgetForTest(undefined);
    setSessionTranscriptMaxIndexEstimateBytesForTest(undefined);
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snap,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map(),
      maxRevision: 0,
    });
  });

  it('retries cleanly once when a new sources snapshot is appended mid-read', async () => {
    const snap1 = makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/v1');
    const snap2 = makeSourceSnapshot(SESSION_ID, 2, 'https://example.com/v2');
    await writeLines([
      userRec('u1', null),
      assistantRec('a1', 'u1'),
      sysRec('src-1', 'a1', 'session_sources_snapshot', snap1),
    ]);
    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'recent', limit: 2, hideInheritedHistory: false },
    });

    let appended = false;
    setSessionTranscriptSelectedLineReadHookForTest(async () => {
      if (appended) return;
      appended = true;
      await fs.appendFile(
        transcriptPath,
        `${JSON.stringify(sysRec('src-2', 'a1', 'session_sources_snapshot', snap2))}\n`,
        'utf8',
      );
    });

    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snap2,
    });
  });

  it('enforces workspace ownership on the metadata-only streaming fallback', async () => {
    const snap = makeSourceSnapshot(
      SESSION_ID,
      1,
      'https://example.com/meta-owner',
    );
    await writeLines([
      sysRec('src-meta', null, 'session_sources_snapshot', snap),
      sysRec('gui-meta', null, 'generated_ui_state', {
        version: 1,
        cardId: CARD_A,
        revision: 4,
        value: { view: 'meta' },
      }),
    ]);

    // Positive control: owning workspace restores via the metadata-only
    // streaming path without populating the conversation transcript index.
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snap,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map(),
      maxRevision: 4,
    });
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);

    // Copy the exact metadata-only file (first record cwd = projectDir) into
    // the foreign workspace's chats dir and verify both endpoints reject.
    const foreignChatsDir = path.join(
      new Storage(foreignProjectDir, runtimeDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(foreignChatsDir, { recursive: true });
    await fs.copyFile(
      transcriptPath,
      path.join(foreignChatsDir, `${SESSION_ID}.jsonl`),
    );

    await expect(foreignService.readSessionSources(SESSION_ID)).rejects.toThrow(
      'Source session workspace does not match',
    );
    await expect(
      foreignService.readGeneratedUiStates(SESSION_ID),
    ).rejects.toThrow('Session workspace does not match');
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
  });

  it('handles raw U+2028 and U+2029 inside metadata-only streaming fallback payloads', async () => {
    const baseSnap = makeSourceSnapshot(
      SESSION_ID,
      3,
      'https://example.com/meta-u2028',
    );
    const snapWithUnicodeSeparators: SessionSourcesSnapshot = {
      ...baseSnap,
      sources: baseSnap.sources.map((source) => ({
        ...source,
        title: 'Meta\u2028Line\u2029Sep',
      })),
    };
    await writeLines([
      sysRec(
        'src-meta-u2028',
        null,
        'session_sources_snapshot',
        snapWithUnicodeSeparators,
      ),
      sysRec('gui-meta-u2028', null, 'generated_ui_state', {
        version: 1,
        cardId: CARD_A,
        revision: 6,
        value: { text: 'a\u2028b\u2029c' },
      }),
    ]);

    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snapWithUnicodeSeparators,
    });
    expect(await service.readGeneratedUiStates(SESSION_ID)).toEqual({
      states: new Map(),
      maxRevision: 6,
    });
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(0);
  });

  it('logs unexpected errors from targeted side-record reads without poisoning the negative cache', async () => {
    const snap = makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/io');
    await writeLines([
      userRec('u1', null),
      assistantRec('a1', 'u1'),
      sysRec('src-1', 'a1', 'session_sources_snapshot', snap),
    ]);
    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'recent', limit: 2, hideInheritedHistory: false },
    });

    const prevDebugLogEnv = process.env['QWEN_DEBUG_LOG_FILE'];
    const prevRuntimeBaseDir = Storage.getRuntimeBaseDir();
    const diagSessionId = '22222222-2222-4222-8222-222222222222';
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    Storage.setRuntimeBaseDir(runtimeDir);
    resetDebugLoggingState();
    try {
      let shouldThrow = true;
      setSessionTranscriptSelectedLineReadHookForTest(() => {
        if (shouldThrow) {
          throw new Error('simulated EIO during targeted read');
        }
      });

      const result = await runWithDebugLogSession(
        { getSessionId: () => diagSessionId },
        () => service.readSessionSources(SESSION_ID),
      );
      expect(result).toEqual({ sourcesUnavailable: true });
      expect(getSessionTranscriptSideRecordCacheStatsForTest()).toMatchObject({
        sourcesSize: 0,
      });

      const logPath = Storage.getDebugLogPath(diagSessionId);
      await vi.waitFor(async () => {
        const content = await fs.readFile(logPath, 'utf8');
        expect(content).toContain(
          'unexpected error reading targeted side-record segment',
        );
        expect(content).toContain('simulated EIO during targeted read');
      });

      shouldThrow = false;
      expect(await service.readSessionSources(SESSION_ID)).toEqual({
        sourcesSnapshot: snap,
      });
    } finally {
      resetDebugLoggingState();
      Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
      if (prevDebugLogEnv === undefined) {
        delete process.env['QWEN_DEBUG_LOG_FILE'];
      } else {
        process.env['QWEN_DEBUG_LOG_FILE'] = prevDebugLogEnv;
      }
    }
  });

  it('deduplicates first-record and side-record preads when the first physical record is a sources snapshot', async () => {
    const snap = makeSourceSnapshot(
      SESSION_ID,
      1,
      'https://example.com/first-rec',
    );
    await writeLines([
      sysRec('first-src', null, 'session_sources_snapshot', snap),
      userRec('u1', null, 'hello'),
      assistantRec('a1', 'u1', 'reply'),
    ]);
    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'recent', limit: 2, hideInheritedHistory: false },
    });

    const selectedReads: Array<{ offset: number; length: number }> = [];
    setSessionTranscriptSelectedLineReadHookForTest((offset, length) => {
      selectedReads.push({ offset, length });
    });

    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snap,
    });
    expect(selectedReads).toHaveLength(1);

    const foreignChatsDir = path.join(
      new Storage(foreignProjectDir, runtimeDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(foreignChatsDir, { recursive: true });
    await fs.copyFile(
      transcriptPath,
      path.join(foreignChatsDir, `${SESSION_ID}.jsonl`),
    );
    await expect(foreignService.readSessionSources(SESSION_ID)).rejects.toThrow(
      'Source session workspace does not match',
    );
  });

  it('invalidates index, turn-projection, and negative caches on a same-inode same-size in-place rewrite', async () => {
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(1);
    const snap1 = makeSourceSnapshot(SESSION_ID, 1, 'https://example.com/1111');
    const snap2 = makeSourceSnapshot(SESSION_ID, 2, 'https://example.com/2222');
    const badSnap = { ...snap1, version: 9 };
    const contentBad =
      [
        JSON.stringify(userRec('u1', null, 'prompt-alpha')),
        JSON.stringify(assistantRec('a1', 'u1', 'reply-1')),
        JSON.stringify(sysRec('s1', 'a1', 'session_sources_snapshot', badSnap)),
      ].join('\n') + '\n';
    const contentGood =
      [
        JSON.stringify(userRec('u1', null, 'prompt-bravo')),
        JSON.stringify(assistantRec('a1', 'u1', 'reply-2')),
        JSON.stringify(sysRec('s1', 'a1', 'session_sources_snapshot', snap2)),
      ].join('\n') + '\n';
    expect(Buffer.byteLength(contentBad, 'utf8')).toBe(
      Buffer.byteLength(contentGood, 'utf8'),
    );

    await fs.writeFile(transcriptPath, contentBad, 'utf8');
    const stBefore = await fs.stat(transcriptPath);

    // Warm all three caches sharing makeTranscriptSnapshotCacheKey:
    // turn-projection cache, index cache, and side-record negative cache.
    const turnsBefore = await reader.readTurnIndexPage(SESSION_ID);
    expect(turnsBefore.turns[0]?.label).toContain('prompt-alpha');
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesUnavailable: true,
    });
    expect(getSessionTranscriptTurnProjectionCacheStatsForTest().entries).toBe(
      1,
    );
    expect(getSessionTranscriptIndexCacheStatsForTest().entries).toBe(1);
    expect(getSessionTranscriptSideRecordCacheStatsForTest()).toMatchObject({
      sourcesSize: 1,
      sourcesHits: 1,
    });

    // Overwrite in place preserving inode and byte length, bumping mtime by 2s.
    const handle = await fs.open(transcriptPath, 'r+');
    try {
      const buf = Buffer.from(contentGood, 'utf8');
      await handle.write(buf, 0, buf.length, 0);
    } finally {
      await handle.close();
    }
    const bumped = new Date(stBefore.mtimeMs + 2000);
    await fs.utimes(transcriptPath, bumped, bumped);
    const stAfter = await fs.stat(transcriptPath);
    expect(stAfter.ino).toBe(stBefore.ino);
    expect(stAfter.size).toBe(stBefore.size);

    const turnsAfter = await reader.readTurnIndexPage(SESSION_ID);
    expect(turnsAfter.turns[0]?.label).toContain('prompt-bravo');
    expect(await service.readSessionSources(SESSION_ID)).toEqual({
      sourcesSnapshot: snap2,
    });
  });
});
