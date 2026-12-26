/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { content, modelText, userText } from '../test-utils/model-fixtures.js';
import type { ChatRecord } from './chatRecordingService.js';
import { noteColdNativeSelectAccess } from './session-transcript-native-warm.js';
import { getApiHistoryPromptId } from './session-api-history.js';
import { SessionService } from './sessionService.js';
import { setSessionTranscriptMaxIndexBytesForTest } from './session-transcript-compactor.js';
import {
  SessionTranscriptReader,
  clearSessionTranscriptIndexCacheEntriesForTest,
  getSessionTranscriptPersistedIndexCachePathForTest,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptIndexBuildModeHookForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
  setSessionTranscriptMaxLineBytesForTest,
  setSessionTranscriptMaxIndexEstimateBytesForTest,
  type TranscriptIndexBuildModeEvent,
} from './session-transcript-reader.js';

const uuids = (records?: ReadonlyArray<{ uuid: string }>) =>
  records?.map((item) => item.uuid);

/** Total JSON byte length of the given records, as the reader counts them. */
const jsonBytes = (...items: unknown[]) =>
  items.reduce<number>(
    (total, item) => total + Buffer.byteLength(JSON.stringify(item)),
    0,
  );

/** One JSONL line holding the given records glued together. */
const jsonLine = (...items: unknown[]) =>
  items.map((item) => JSON.stringify(item)).join('') + '\n';

describe('Session transcript window', () => {
  let runtimeDir: string;
  let workspaceDir: string;
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';
  const NONE = { replay: { kind: 'none' } } as const;
  const svc = () =>
    new SessionService(workspaceDir, { runtimeBaseDir: runtimeDir });
  const newReader = () => new SessionTranscriptReader(workspaceDir);
  const readPage = () => newReader().readPage(sessionId);
  const turnIndex = () => newReader().readTurnIndexPage(sessionId);
  const coldProjection = () =>
    newReader().readRestoreProjection(sessionId, NONE);
  beforeEach(async () => {
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-window-'));
    workspaceDir = path.join(runtimeDir, 'workspace');
    await fs.mkdir(workspaceDir);
    Storage.setRuntimeBaseDir(runtimeDir, workspaceDir);
  });
  afterEach(async () => {
    setSessionTranscriptMaxIndexBytesForTest(undefined);
    resetSessionTranscriptIndexCacheForTest();
    Storage.setRuntimeBaseDir(null);
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });
  async function writeRecords(records: ChatRecord[]) {
    const file = newReader().getSessionFilePath(sessionId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, records.map((r) => jsonLine(r)).join(''));
    return file;
  }
  const appendRecords = (filePath: string, ...records: ChatRecord[]) =>
    fs.appendFile(filePath, records.map((item) => jsonLine(item)).join(''));

  const RECORD_BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
  let recordSeq = 0;
  function record(
    uuid: string,
    parentUuid: string | null,
    text: string,
    targetSessionId = sessionId,
  ): ChatRecord {
    return {
      uuid,
      parentUuid,
      sessionId: targetSessionId,
      timestamp: new Date(RECORD_BASE_MS + recordSeq++ * 1000).toISOString(),
      type: uuid.startsWith('a') ? 'assistant' : 'user',
      provenance: uuid.startsWith('a') ? 'assistant_output' : 'real_user',
      cwd: workspaceDir,
      version: '1.0.0',
      message: {
        role: uuid.startsWith('a') ? 'model' : 'user',
        parts: [{ text }],
      },
    };
  }

  /** u1, a1, u2, a2, ... each the child of the one before, with these texts. */
  function chain(...texts: string[]): ChatRecord[] {
    const id = (i: number) => `${i % 2 ? 'a' : 'u'}${Math.floor(i / 2) + 1}`;
    return texts.map((text, i) => record(id(i), i ? id(i - 1) : null, text));
  }

  function sys(
    uuid: string,
    parentUuid: string | null,
    subtype: string,
    systemPayload?: unknown,
    extra: Partial<ChatRecord> = {},
  ): ChatRecord {
    return {
      ...record(uuid, parentUuid, ''),
      type: 'system',
      subtype,
      message: undefined,
      ...extra,
      ...(systemPayload !== undefined ? { systemPayload } : {}),
    } as ChatRecord;
  }

  const branchCheckpoint = (uuid: string) =>
    sys(uuid, 'a1', 'branch_checkpoint', {
      v: 1,
      startExclusiveRecordUuid: null,
      assistantRecordUuid: 'a1',
    });

  async function restoredAndLive(service: SessionService) {
    const restored = await service.readRestoreProjection(sessionId, NONE);
    const live = await service.readLiveRestoreProjection(sessionId, NONE);
    return [restored?.runtime, live] as const;
  }

  it('rejects an over-cap snapshot when no line starts within the cap', async () => {
    const filePath = await writeRecords([record('u1', null, 'x'.repeat(4096))]);
    const { size } = await fs.stat(filePath);
    setSessionTranscriptMaxIndexBytesForTest(1024);
    await expect(readPage()).rejects.toMatchObject({
      name: 'SessionTranscriptTooLargeError',
      sessionId,
      snapshotSize: size,
      maxBytes: 1024,
    });
  });

  describe('over-cap transcripts', () => {
    /** Writes `records` and caps the index at the lines of the last `count`. */
    async function writeOverCap(records: ChatRecord[], count: number) {
      await writeRecords(records);
      const window = records.slice(-count);
      setSessionTranscriptMaxIndexBytesForTest(
        jsonBytes(...window) + window.length,
      );
    }

    it('indexes the last window and marks where it starts', async () => {
      await writeOverCap(chain('one', 'reply one', 'two', 'reply two'), 2);
      const cut = {
        childUuid: 'u2',
        missingParentUuid: 'a1',
        reason: 'transcript_window',
      };
      const page = await readPage();
      expect(uuids(page.records)).toEqual(['u2', 'a2']);
      expect(page.gaps).toEqual([cut]);
      const turns = await turnIndex();
      expect(turns.turns.map((turn) => turn.turnId)).toEqual(['u2']);
      expect(turns).not.toHaveProperty('gaps');
    });

    it('does not retry an over-cap index refusal after a prior native read', async () => {
      const reader = newReader();
      const file = await writeRecords(chain('one', 'reply one'));
      noteColdNativeSelectAccess(file, await fs.stat(file), 60_000);
      const tail = [record('u2', 'a1', 'two'), record('a2', 'u2', 'reply')];
      await appendRecords(file, ...tail);
      setSessionTranscriptMaxIndexBytesForTest(
        jsonBytes(...tail) + tail.length,
      );
      setSessionTranscriptMaxIndexEstimateBytesForTest(128);

      const page = vi.spyOn(reader, 'readPage');
      await expect(reader.readPage(sessionId)).rejects.toMatchObject({
        name: 'SessionTranscriptTooLargeError',
        dimension: 'index',
      });
      expect(page).toHaveBeenCalledTimes(1);
    });

    it('does not serve a cached window as complete persisted session state', async () => {
      await writeOverCap(chain('one', 'reply one', 'two', 'reply two'), 2);
      expect((await readPage()).gaps[0]?.reason).toBe('transcript_window');

      await expect(
        svc().readPersistedSessionGoal(sessionId),
      ).rejects.toMatchObject({
        name: 'SessionTranscriptTooLargeError',
        dimension: 'snapshot',
      });
    });

    it('keeps windowed reads separate from persisted complete indexes', async () => {
      setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);
      const records = chain('one', 'reply one', 'two', 'reply two');
      const file = await writeRecords(records);
      const cacheFile = getSessionTranscriptPersistedIndexCachePathForTest(
        runtimeDir,
        file,
      );
      const reader = newReader();
      const full = await reader.readPage(sessionId, { limit: 4 });
      expect(uuids(full.records)).toEqual(['u1', 'a1', 'u2', 'a2']);
      const persisted = await fs.readFile(cacheFile);

      const tail = records.slice(-2);
      setSessionTranscriptMaxIndexBytesForTest(
        jsonBytes(...tail) + tail.length,
      );
      clearSessionTranscriptIndexCacheEntriesForTest();
      const partial = await reader.readPage(sessionId, { limit: 4 });
      expect(uuids(partial.records)).toEqual(['u2', 'a2']);
      expect(partial.gaps[0]?.reason).toBe('transcript_window');
      expect(await fs.readFile(cacheFile)).toEqual(persisted);

      await fs.unlink(cacheFile);
      clearSessionTranscriptIndexCacheEntriesForTest();
      const rebuilt = await reader.readPage(sessionId, { limit: 4 });
      expect(uuids(rebuilt.records)).toEqual(['u2', 'a2']);
      await expect(fs.stat(cacheFile)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('moves the window on append and keeps frozen turn snapshots readable', async () => {
      const [u1, a1, u2, a2, u3, a3] = chain(
        'one',
        'reply one',
        'two',
        'reply two',
        'six',
        'reply six',
      );
      const file = await writeRecords([u1!, a1!]);
      setSessionTranscriptMaxIndexBytesForTest(
        Buffer.byteLength(jsonLine(u2!) + jsonLine(a2!)),
      );
      const builds: TranscriptIndexBuildModeEvent[] = [];
      setSessionTranscriptIndexBuildModeHookForTest((event) =>
        builds.push(event),
      );
      const reader = newReader();
      const first = await reader.readTurnIndexPage(sessionId);
      expect(first.turns.map((turn) => turn.turnId)).toEqual(['u1']);
      expect(builds.at(-1)).toMatchObject({ mode: 'full', startOffset: 0 });

      await appendRecords(file, u2!, a2!);
      const second = await reader.readTurnIndexPage(sessionId);
      expect(second.turns.map((turn) => turn.turnId)).toEqual(['u2']);
      expect(builds.at(-1)).toMatchObject({
        mode: 'full',
        startOffset: Buffer.byteLength(jsonLine(u1!) + jsonLine(a1!)),
      });
      expect((await readPage()).gaps).toEqual([
        {
          childUuid: 'u2',
          missingParentUuid: 'a1',
          reason: 'transcript_window',
        },
      ]);

      await appendRecords(file, u3!, a3!);
      const latest = await reader.readTurnIndexPage(sessionId);
      expect(latest.turns.map((turn) => turn.turnId)).toEqual(['u3']);
      expect(builds.at(-1)).toMatchObject({
        mode: 'full',
        startOffset: Buffer.byteLength(
          jsonLine(u1!) + jsonLine(a1!) + jsonLine(u2!) + jsonLine(a2!),
        ),
      });
      expect(
        (
          await reader.readTurnIndexPage(sessionId, {
            snapshot: first.snapshot,
          })
        ).turns.map((turn) => turn.turnId),
      ).toEqual(['u1']);
      expect(
        (
          await reader.readTurnIndexPage(sessionId, {
            snapshot: second.snapshot,
          })
        ).turns.map((turn) => turn.turnId),
      ).toEqual(['u2']);
    });

    it('keeps a parent missing from the whole file a storage gap', async () => {
      await writeOverCap(
        [
          record('u1', null, 'one'),
          record('a1', 'u1', 'reply one'),
          record('u2', 'lost', 'two'),
          record('a2', 'u2', 'reply two'),
        ],
        2,
      );
      expect((await readPage()).gaps).toEqual([
        { childUuid: 'u2', missingParentUuid: 'lost' },
      ]);
    });

    it('restores settings recorded only before the window', async () => {
      const sourcesSnapshot = { version: 1, revision: 1, sources: [] };
      const records = [
        sys('source', null, 'session_source', {
          sourceType: 'daemon',
          sourceId: 'cron-controller',
        }),
        sys('model', 'source', 'session_model', {
          modelId: 'qwen3-coder-plus',
          authType: 'openai',
        }),
        sys('workflow', 'model', 'session_workflow_mode', { enabled: true }),
        sys('memory', 'workflow', 'session_automatic_memory', {
          policy: 'off',
        }),
        record('u1', 'memory', 'one'),
        { ...record('a1', 'u1', 'reply one'), model: 'old-model' },
        sys('sources', 'a1', 'session_sources_snapshot', sourcesSnapshot),
        ...Array.from({ length: 4 }, (_, index) =>
          record(`old-${index}`, 'a1', 'x'.repeat(2048)),
        ),
        record('u2', 'a1', 'two'),
        record('a2', 'u2', 'reply two'),
      ];
      await writeRecords(records);
      setSessionTranscriptMaxIndexBytesForTest(4096);
      const validated: string[] = [];
      const projection = await newReader().readRestoreProjection(
        sessionId,
        NONE,
        {
          validateFirstRecord: (first) => {
            validated.push(first.uuid);
            return true;
          },
        },
      );
      expect(validated).toEqual(['source']);
      expect(projection?.startTime).toBe(records[0]!.timestamp);
      expect(projection?.runtime.historyGaps).toEqual([
        {
          childUuid: 'u2',
          missingParentUuid: 'a1',
          reason: 'transcript_window',
        },
      ]);
      expect(
        projection?.runtime.apiHistory.map(({ role, parts }) => ({
          role,
          parts,
        })),
      ).toEqual([userText('two'), modelText('reply two')]);
      expect(projection?.runtime.recording).toMatchObject({
        sourceType: 'daemon',
        sourceId: 'cron-controller',
        sessionModel: { modelId: 'qwen3-coder-plus', authType: 'openai' },
        sessionWorkflowMode: { enabled: true },
        sessionAutomaticMemory: { policy: 'off' },
        lastAssistantModel: 'old-model',
      });
      const [restored, live] = await restoredAndLive(svc());
      expect(restored?.sourcesSnapshot).toEqual(sourcesSnapshot);
      expect(live?.sourcesSnapshot).toEqual(sourcesSnapshot);
      await expect(newReader().readSessionSources(sessionId)).resolves.toEqual({
        sourcesUnavailable: true,
      });
    });

    it('preserves deletion IDs across a window cut without reusing deleted turns', async () => {
      const deleted = `${sessionId}########3`;
      const records: ChatRecord[] = [
        record('u1', null, 'before'),
        {
          ...record('deleted', 'u1', ''),
          type: 'system',
          message: undefined,
          promptId: deleted,
          deletedTelemetryPromptIds: [deleted, 'shared'],
          deletedTelemetryAgentLaunchIds: ['old-launch', 'shared-launch'],
        },
        sys('rewind', 'u1', 'rewind', { truncatedCount: 0 }),
        {
          ...record('recent', 'rewind', ''),
          type: 'system',
          message: undefined,
          deletedTelemetryPromptIds: ['shared', 'recent'],
          deletedTelemetryAgentLaunchIds: ['shared-launch', 'new-launch'],
        },
        record('u2', 'recent', 'after'),
        record('a2', 'u2', 'answer'),
      ];
      await writeOverCap(records, 3);
      const restored = await coldProjection();
      expect(restored?.runtime.initialTurn).toBe(3);
      expect(restored?.runtime.recording.deletedTelemetryPromptIds).toEqual([
        deleted,
        'shared',
        'recent',
      ]);
      expect(
        restored?.runtime.recording.deletedTelemetryAgentLaunchIds,
      ).toEqual(['old-launch', 'shared-launch', 'new-launch']);
    });

    it('bounds deletion IDs retained from the prefix', async () => {
      await writeOverCap(
        [
          record('u1', null, 'before'),
          ...Array.from({ length: 24 }, (_, i) => ({
            ...record(`deleted-${i}`, 'u1', ''),
            type: 'system' as const,
            message: undefined,
            deletedTelemetryPromptIds: [`deleted-prompt-${i}`],
          })),
          record('u2', 'u1', 'after'),
          record('a2', 'u2', 'answer'),
        ],
        2,
      );
      await expect(coldProjection()).rejects.toMatchObject({
        name: 'SessionTranscriptTooLargeError',
      });
    });

    it('lets a setting the window records again win over the prefix', async () => {
      await writeOverCap(
        [
          sys('model-old', null, 'session_model', {
            modelId: 'old-model',
            authType: 'openai',
          }),
          record('u1', 'model-old', 'one'),
          record('a1', 'u1', 'reply one'),
          sys('model-new', 'a1', 'session_model', {
            modelId: 'new-model',
            authType: 'openai',
          }),
          record('u2', 'model-new', 'two'),
          record('a2', 'u2', 'reply two'),
        ],
        3,
      );
      expect((await coldProjection())?.runtime.recording.sessionModel).toEqual({
        modelId: 'new-model',
        authType: 'openai',
      });
    });

    it('reads a record the window cuts through in full', async () => {
      const parts = ['part one', 'part two', 'part three'];
      await writeOverCap(
        [
          ...parts.map((text) => record('u1', null, text)),
          record('a1', 'u1', 'reply'),
        ],
        3,
      );
      const page = await readPage();
      expect(uuids(page.records)).toEqual(['u1', 'a1']);
      expect(page.records[0]?.message?.parts).toEqual(
        parts.map((text) => ({ text })),
      );
      expect(page.gaps).toEqual([]);
    });

    it.each([
      {
        name: 'visible text before the cut',
        prefixText: 'visible answer',
        windowText: '',
        shadowed: false,
      },
      {
        name: 'visible text after the cut',
        prefixText: '',
        windowText: 'visible answer',
        shadowed: false,
      },
      {
        name: 'shadowed checkpoint',
        prefixText: 'visible answer',
        windowText: 'more text',
        shadowed: true,
      },
    ])(
      'keeps branch checkpoint parity for $name',
      async ({ prefixText, windowText, shadowed }) => {
        const checkpoint = branchCheckpoint('checkpoint');
        const expected = shadowed ? undefined : { a1: checkpoint.uuid };
        const prefix = chain('prompt', prefixText);
        if (shadowed) {
          prefix.push({
            ...checkpoint,
            subtype: undefined,
            systemPayload: undefined,
          });
        }
        const window = [
          {
            ...record('a1', 'u1', ''),
            message: windowText ? modelText(windowText) : content('model'),
          },
          checkpoint,
          record('u2', 'checkpoint', 'next prompt'),
        ];
        await writeRecords([...prefix, ...window]);
        const full = await readPage();
        expect(full.branchPointsByAssistantUuid).toEqual(expected);

        clearSessionTranscriptIndexCacheEntriesForTest();
        setSessionTranscriptMaxIndexBytesForTest(
          jsonBytes(...window) + window.length,
        );
        const windowed = await readPage();
        expect(windowed.gaps).toEqual([
          {
            childUuid: 'a1',
            missingParentUuid: 'u1',
            reason: 'transcript_window',
          },
        ]);
        expect(
          windowed.records.find(({ uuid }) => uuid === 'a1')?.message,
        ).toEqual(full.records.find(({ uuid }) => uuid === 'a1')?.message);
        expect(windowed.branchPointsByAssistantUuid).toEqual(expected);
      },
    );

    it.each([
      { name: 'text', tail: userText('last part') },
      { name: 'empty', tail: content('user') },
      {
        name: 'PDF',
        tail: content('user', {
          inlineData: { mimeType: 'application/pdf', data: 'JVBERg==' },
        }),
      },
    ])(
      'preserves first-fragment identity with a $name tail',
      async ({ tail }) => {
        const promptId = `${sessionId}########42`;
        await writeRecords([
          {
            ...record('u1', null, 'first part'),
            promptId,
            daemonPromptId: 'daemon-prompt-42',
          },
          ...Array.from({ length: 4 }, (_, index) =>
            record(`old-${index}`, 'u1', 'x'.repeat(2048)),
          ),
          { ...record('u1', null, ''), message: tail },
          record('a1', 'u1', 'reply'),
        ]);
        setSessionTranscriptMaxIndexBytesForTest(4096);

        const projection = await coldProjection();
        expect(projection?.runtime.initialTurn).toBe(42);
        expect(projection?.runtime.recording.turnPromptIds).toEqual([promptId]);
        expect(projection?.runtime.recording.turnDaemonPromptIds).toEqual([
          'daemon-prompt-42',
        ]);
        expect(projection?.runtime.apiHistory[0]?.parts).toEqual([
          { text: 'first part' },
          ...(tail.parts ?? []),
        ]);
        expect(getApiHistoryPromptId(projection!.runtime.apiHistory[0]!)).toBe(
          promptId,
        );
        expect((await turnIndex()).turns[0]).toMatchObject({
          turnId: 'u1',
          promptId: 'daemon-prompt-42',
        });
      },
    );

    it('preserves first-fragment display suppression across the window', async () => {
      await writeRecords([
        {
          ...record('u1', null, 'internal context'),
          systemPayload: { displayText: '', hookContext: 'internal context' },
        },
        ...Array.from({ length: 4 }, (_, index) =>
          record(`old-${index}`, 'u1', 'x'.repeat(2048)),
        ),
        record('u1', null, 'later text'),
        record('a1', 'u1', 'reply'),
      ]);
      setSessionTranscriptMaxIndexBytesForTest(4096);

      expect((await turnIndex()).turns).toEqual([]);
    });

    it.each([true, false])(
      'uses the first-fragment parent when the parent is present: %s',
      async (parentPresent) => {
        await writeRecords([
          ...(parentPresent ? chain('old prompt', 'old reply') : []),
          record('u42', 'a1', 'first part'),
          ...Array.from({ length: 4 }, (_, index) =>
            record(`old-${index}`, null, 'x'.repeat(2048)),
          ),
          record('u42', null, 'last part'),
          record('a42', 'u42', 'reply'),
        ]);
        setSessionTranscriptMaxIndexBytesForTest(4096);

        const expectedGap = {
          childUuid: 'u42',
          missingParentUuid: 'a1',
          ...(parentPresent ? { reason: 'transcript_window' } : {}),
        };
        expect((await readPage()).gaps).toEqual([expectedGap]);
        expect((await coldProjection())?.runtime.historyGaps).toEqual([
          expectedGap,
        ]);
      },
    );

    it('rejects a cut logical record whose fragments exceed the cap together', async () => {
      await writeRecords([
        ...Array.from({ length: 3 }, () =>
          record('u1', null, 'x'.repeat(1200)),
        ),
        record('a1', 'u1', 'reply'),
      ]);
      setSessionTranscriptMaxIndexBytesForTest(3500);

      await expect(readPage()).rejects.toMatchObject({
        name: 'SessionTranscriptTooLargeError',
        sessionId,
        maxBytes: 3500,
      });
      await expect(coldProjection()).rejects.toMatchObject({
        name: 'SessionTranscriptTooLargeError',
      });
    });

    it('bounds the total prefix fragments of individually small cut records', async () => {
      const ids = Array.from({ length: 12 }, (_, index) => `u${index}`);
      await writeRecords([
        ...ids.map((uuid) => record(uuid, null, 'x'.repeat(600))),
        ...Array.from({ length: 4 }, (_, index) =>
          record(`old-${index}`, null, 'x'.repeat(2048)),
        ),
        ...ids.map((uuid) => record(uuid, null, 'last part')),
      ]);
      setSessionTranscriptMaxIndexBytesForTest(8192);

      await expect(readPage()).rejects.toMatchObject({
        name: 'SessionTranscriptTooLargeError',
        maxBytes: 8192,
      });
    });

    it('releases the prefix budget of replaced settings', async () => {
      await writeRecords([
        record('u1', null, 'one'),
        ...Array.from({ length: 20 }, (_, index) =>
          sys(`model-${index}`, 'u1', 'session_model', {
            modelId: `model-${index}`,
            authType: 'openai',
          }),
        ),
        ...Array.from({ length: 4 }, (_, index) =>
          record(`old-${index}`, 'u1', 'x'.repeat(2048)),
        ),
        record('u2', 'model-19', 'two'),
        record('a2', 'u2', 'reply'),
      ]);
      setSessionTranscriptMaxIndexBytesForTest(4096);

      expect((await coldProjection())?.runtime.recording.sessionModel).toEqual({
        modelId: 'model-19',
        authType: 'openai',
      });
    });

    it('rejects a prefix line longer than the cap without reading it whole', async () => {
      await writeOverCap(
        [
          record('u1', null, 'x'.repeat(4096)),
          record('a1', 'u1', 'reply one'),
          record('u2', 'a1', 'two'),
          record('a2', 'u2', 'reply two'),
        ],
        2,
      );
      await expect(readPage()).rejects.toMatchObject({
        name: 'SessionTranscriptPageTooLargeError',
      });
    });

    it('keeps only the metadata of a first record restore does not need', async () => {
      await writeOverCap(
        [
          record('u1', null, 'x'.repeat(2000)),
          record('a1', 'u1', 'reply one'),
          ...Array.from({ length: 20 }, (_, index) =>
            record(`u${index + 2}`, index ? `u${index + 1}` : 'a1', 'turn'),
          ),
        ],
        20,
      );
      const validated: ChatRecord[] = [];
      await newReader().readRestoreProjection(sessionId, NONE, {
        validateFirstRecord: (first) => {
          validated.push(first);
          return true;
        },
      });
      expect(validated).toHaveLength(1);
      expect(validated[0]).toMatchObject({
        uuid: 'u1',
        sessionId,
        cwd: workspaceDir,
      });
      expect(validated[0]?.message).toBeUndefined();
    });

    it('still rejects a window that holds no conversation', async () => {
      await writeOverCap(
        [
          ...chain('one', 'reply one'),
          sys('sources-1', 'a1', 'session_sources_snapshot', {
            version: 1,
            revision: 1,
            sources: [],
          }),
          sys('sources-2', 'a1', 'session_sources_snapshot', {
            version: 1,
            revision: 2,
            sources: [],
          }),
        ],
        2,
      );
      await expect(readPage()).rejects.toMatchObject({
        name: 'SessionTranscriptTooLargeError',
      });
    });
  });

  it.each(['page', 'turns'])(
    'allows %s to heal after a read-only restore cached a window',
    async (operation) => {
      const cap = 8192;
      const records = chain('before', 'old answer');
      let parent = 'a1';
      for (let i = 0; i < 5; i++) {
        const snapshot = sys('snap' + i, parent, 'attribution_snapshot', {
          snapshot: { type: 'attribution-snapshot', pad: 'x'.repeat(2048) },
        });
        records.push(snapshot);
        parent = snapshot.uuid;
      }
      records.push(record('u2', parent, 'recent'), record('a2', 'u2', 'last'));
      const file = await writeRecords(records);
      const raw = await fs.readFile(file);
      expect(raw.length).toBeGreaterThan(cap);
      setSessionTranscriptMaxIndexBytesForTest(cap);
      const reader = newReader();
      const replay = {
        kind: 'recent',
        limit: 10,
        hideInheritedHistory: false,
      } as const;
      const cold = await reader.readRestoreProjection(sessionId, { replay });
      const live = await reader.readLiveRestoreProjection(sessionId, {
        replay,
      });
      for (const restored of [cold, live]) {
        expect(uuids(restored?.replay?.records)).toEqual([
          'snap2',
          'snap3',
          'snap4',
          'u2',
          'a2',
        ]);
        expect(restored?.replay?.gaps[0]?.reason).toBe('transcript_window');
      }
      expect(await fs.readFile(file)).toEqual(raw);
      if (operation === 'page') {
        expect(uuids((await readPage()).records)).toEqual([
          'u1',
          'a1',
          'u2',
          'a2',
        ]);
      } else {
        expect((await turnIndex()).turns.map((t) => t.turnId)).toEqual([
          'u1',
          'u2',
        ]);
      }
      expect((await fs.stat(file)).size).toBeLessThan(cap);
      expect((await coldProjection())?.runtime.historyGaps ?? []).toEqual([]);
    },
  );

  it('keeps the line limit distinct from the snapshot cap', async () => {
    const file = await writeRecords(
      chain('x'.repeat(4096), 'old', 'new', 'ok'),
    );
    setSessionTranscriptMaxIndexBytesForTest(2048);
    setSessionTranscriptMaxLineBytesForTest(1024);
    const original = await fs.readFile(file);
    await expect(readPage()).rejects.toMatchObject({
      name: 'SessionTranscriptPageTooLargeError',
      maxBytes: 1024,
    });
    expect(await fs.readFile(file)).toEqual(original);
  });
});
