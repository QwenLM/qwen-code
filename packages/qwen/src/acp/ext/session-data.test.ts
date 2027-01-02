/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { appendFile, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSessionStatsFromMessages,
  createSessionDataHandlers,
  projectRecordsToSessionUpdates,
  SessionRuntimeStatsTracker,
  type SessionDataFileHistoryManager,
  type SessionDataHost,
} from './session-data.js';

const SESSION_A = '11111111-1111-4111-8111-11111111111a';
const SESSION_B = '22222222-2222-4222-8222-22222222222b';
const TOKEN_SECRET = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');

interface TurnIndexPage {
  v?: number;
  sessionId?: string;
  snapshot: string;
  totalTurns?: number;
  start: number;
  turns: Array<Record<string, unknown>>;
}

interface TranscriptPage {
  v?: number;
  sessionId?: string;
  events: Array<{ data: Record<string, unknown> }>;
  nextCursor?: string;
  hasMore: boolean;
  targetRecordId?: string;
  hasOlder?: boolean;
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-session-data-'));
  tempDirs.push(dir);
  return dir;
}

function makeHarnessEntries(sessionId = SESSION_A) {
  const base = {
    sessionId,
    cwd: '/repo',
    version: '1.0.0',
    userType: 'external',
  };
  return [
    {
      ...base,
      type: 'user',
      uuid: 'prompt-1',
      parentUuid: null,
      timestamp: '2026-04-01T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect the file' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
          },
        ],
      },
    },
    {
      ...base,
      type: 'assistant',
      uuid: 'a-1',
      parentUuid: 'prompt-1',
      timestamp: '2026-04-01T10:00:01.000Z',
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'qwen-3.5',
        usage: {
          input_tokens: 120,
          output_tokens: 45,
          cache_read_input_tokens: 20,
        },
        content: [
          { type: 'thinking', thinking: 'Checking file first' },
          {
            type: 'tool_use',
            id: 'call-1',
            name: 'Read',
            input: { file_path: 'README.md' },
          },
        ],
      },
    },
    {
      ...base,
      type: 'user',
      uuid: 'tr-1',
      parentUuid: 'a-1',
      timestamp: '2026-04-01T10:00:02.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call-1',
            content: 'File contents here',
          },
        ],
      },
    },
    {
      ...base,
      type: 'assistant',
      uuid: 'a-2',
      parentUuid: 'tr-1',
      timestamp: '2026-04-01T10:00:03.000Z',
      message: {
        id: 'msg-2',
        role: 'assistant',
        model: 'qwen-3.5',
        usage: { input_tokens: 200, output_tokens: 60 },
        content: [{ type: 'text', text: 'Done reading README.' }],
      },
    },
    {
      ...base,
      type: 'user',
      uuid: 'prompt-2',
      parentUuid: 'a-2',
      timestamp: '2026-04-01T10:01:00.000Z',
      message: { role: 'user', content: 'Update the greeting' },
    },
    {
      ...base,
      type: 'assistant',
      uuid: 'a-3',
      parentUuid: 'prompt-2',
      timestamp: '2026-04-01T10:01:01.000Z',
      message: {
        id: 'msg-3',
        role: 'assistant',
        model: 'qwen-3.5',
        usage: { input_tokens: 260, output_tokens: 30 },
        content: [{ type: 'text', text: 'Updated greeting.' }],
      },
    },
  ];
}

function makeHost(
  dir: string,
  overrides: Partial<SessionDataHost> = {},
): {
  readonly host: SessionDataHost;
  readonly handlers: Map<
    string,
    (
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>
  >;
  readonly persistSessionCheckpoint: ReturnType<typeof vi.fn>;
} {
  const persistSessionCheckpoint = vi.fn(async () => {});
  const host: SessionDataHost = {
    isLive: () => false,
    hasActivePrompt: () => false,
    persistSessionCheckpoint,
    getLiveMessages: () => [],
    getSessionWorkspaceCwd: () => '/workspace-cwd',
    getSessionProjectRoot: () => '/project-root',
    getDefaultWorkspaceCwd: () => '/default-cwd',
    getSessionTranscriptPath: (_projectRoot, sessionId) =>
      path.join(dir, `${sessionId}.jsonl`),
    getFileHistoryManager: () => undefined,
    getSessionRuntimeStats: () => ({
      apiLatencyMsByModel: new Map(),
      apiErrorsByModel: new Map(),
      toolDurationMsByName: new Map(),
    }),
    tokenSecret: TOKEN_SECRET,
    ...overrides,
  };
  return {
    host,
    handlers: new Map(createSessionDataHandlers(host)),
    persistSessionCheckpoint,
  };
}

describe('qwen/status/session/transcript', () => {
  it('paginates forward, backward, beforeRecordId, and atRecordId + snapshot', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, `${SESSION_A}.jsonl`);
    await writeFile(
      filePath,
      makeHarnessEntries()
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );

    const { handlers } = makeHost(dir);
    const transcript = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!;
    const turnIndex = handlers.get(SERVE_STATUS_EXT_METHODS.sessionTurnIndex)!;

    // Forward pagination
    const page1 = (await transcript({
      sessionId: SESSION_A,
      limit: 2,
    })) as unknown as TranscriptPage;
    expect(page1.v).toBe(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTypeOf('string');
    const firstUser = page1.events[0]?.data;
    expect(firstUser).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      messageId: 'prompt-1',
      content: { type: 'text', text: 'Inspect the file' },
      _meta: {
        promptId: 'prompt-1',
        [META_KEYS.recordId]: 'prompt-1',
        [META_KEYS.transcript]: { sourceRecordIds: ['prompt-1'] },
      },
    });
    expect(page1.events[1]?.data).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    });

    const page2 = (await transcript({
      sessionId: SESSION_A,
      cursor: page1.nextCursor,
      limit: 10,
    })) as unknown as TranscriptPage;
    expect(page2.hasMore).toBe(false);
    const page1Ids = new Set(
      page1.events.map(
        (e) =>
          (e.data['_meta'] as Record<string, unknown>)?.[META_KEYS.recordId],
      ),
    );
    const page2Ids = page2.events.map(
      (e) => (e.data['_meta'] as Record<string, unknown>)?.[META_KEYS.recordId],
    );
    expect(page1Ids).toEqual(new Set(['prompt-1', 'a-1']));
    expect(page2Ids.every((id) => !page1Ids.has(id))).toBe(true);
    expect(
      page2.events.some(
        (e) =>
          e.data['sessionUpdate'] === 'tool_call_update' &&
          e.data['toolCallId'] === 'call-1' &&
          e.data['status'] === 'completed',
      ),
    ).toBe(true);

    // Backward pagination
    const newest = (await transcript({
      sessionId: SESSION_A,
      direction: 'backward',
      limit: 2,
    })) as unknown as TranscriptPage;
    expect(newest.hasMore).toBe(true);
    expect(newest.events[0]?.data).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      messageId: 'prompt-2',
    });

    const older = (await transcript({
      sessionId: SESSION_A,
      cursor: newest.nextCursor,
      limit: 10,
    })) as unknown as TranscriptPage;
    expect(older.hasMore).toBe(false);
    expect(older.events[0]?.data).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      messageId: 'prompt-1',
    });

    // beforeRecordId (non-empty, includes prompt-1, and small-limit hasMore)
    const beforeP2 = (await transcript({
      sessionId: SESSION_A,
      beforeRecordId: 'prompt-2',
      limit: 10,
    })) as unknown as TranscriptPage;
    expect(beforeP2.hasMore).toBe(false);
    expect(beforeP2.events.length).toBeGreaterThan(0);
    expect(
      beforeP2.events.some((e) => e.data['messageId'] === 'prompt-1'),
    ).toBe(true);
    expect(
      beforeP2.events.every((e) => e.data['messageId'] !== 'prompt-2'),
    ).toBe(true);
    const beforeP2Small = (await transcript({
      sessionId: SESSION_A,
      beforeRecordId: 'prompt-2',
      limit: 1,
    })) as unknown as TranscriptPage;
    expect(beforeP2Small.hasMore).toBe(true);

    // atRecordId + snapshot from turn_index
    const idx = (await turnIndex({ sessionId: SESSION_A })) as {
      snapshot: string;
    };
    const anchored = (await transcript({
      sessionId: SESSION_A,
      snapshot: idx.snapshot,
      atRecordId: 'prompt-2',
      limit: 10,
    })) as unknown as TranscriptPage;
    expect(anchored.targetRecordId).toBe('prompt-2');
    expect(anchored.hasOlder).toBe(true);
    expect(anchored.events[0]?.data).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      messageId: 'prompt-2',
    });

    // Pure append keeps issued cursor and snapshot valid (R1-3)
    await appendFile(
      filePath,
      JSON.stringify({
        sessionId: SESSION_A,
        cwd: '/repo',
        type: 'user',
        uuid: 'prompt-3',
        parentUuid: 'a-3',
        timestamp: '2026-04-01T10:02:00.000Z',
        message: { role: 'user', content: 'Third turn' },
      }) + '\n',
    );
    const afterAppend = (await transcript({
      sessionId: SESSION_A,
      cursor: page1.nextCursor,
    })) as unknown as TranscriptPage;
    expect(
      afterAppend.events.some((e) => e.data['messageId'] === 'prompt-3'),
    ).toBe(true);
    const idxAfterAppend = (await turnIndex({
      sessionId: SESSION_A,
      snapshot: idx.snapshot,
      start: 0,
      limit: 1,
    })) as unknown as TurnIndexPage;
    expect(idxAfterAppend.totalTurns).toBe(3);

    // Cross-session snapshot rejected with -32602 (R1-28)
    await expect(
      turnIndex({ sessionId: SESSION_B, snapshot: idx.snapshot }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_cursor' },
    });

    // Stale snapshot after shrink/rewrite -> -32010 on both cursor and snapshot
    const shrunk =
      makeHarnessEntries()
        .slice(0, 2)
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n';
    await writeFile(filePath, shrunk);
    await utimes(
      filePath,
      new Date(Date.now() + 5_000),
      new Date(Date.now() + 5_000),
    );
    await expect(
      transcript({ sessionId: SESSION_A, cursor: page1.nextCursor }),
    ).rejects.toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });
    await expect(
      transcript({
        sessionId: SESSION_A,
        snapshot: idx.snapshot,
        atRecordId: 'prompt-2',
      }),
    ).rejects.toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });
    await expect(
      turnIndex({ sessionId: SESSION_A, snapshot: idx.snapshot }),
    ).rejects.toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });

    // Missing transcript with issued cursor/snapshot -> -32010 (R1-31)
    await rm(filePath);
    await expect(
      transcript({ sessionId: SESSION_A, cursor: page1.nextCursor }),
    ).rejects.toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });
    await expect(
      turnIndex({ sessionId: SESSION_A, snapshot: idx.snapshot }),
    ).rejects.toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });
  });

  it('rejects invalid params, tampered cursors, and missing offline transcripts', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, `${SESSION_A}.jsonl`);
    await writeFile(
      filePath,
      makeHarnessEntries()
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );
    const { handlers } = makeHost(dir);
    const transcript = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!;
    const turnIndex = handlers.get(SERVE_STATUS_EXT_METHODS.sessionTurnIndex)!;

    const validPage = (await transcript({
      sessionId: SESSION_A,
      limit: 1,
    })) as unknown as TranscriptPage;
    const validIdx = (await turnIndex({ sessionId: SESSION_A })) as {
      snapshot: string;
    };
    const [body, sig] = validPage.nextCursor!.split('.') as [string, string];
    const sameLenTampered = `${body}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;

    await expect(transcript({ sessionId: 'bad' })).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      transcript({ sessionId: SESSION_A, cursor: 'abc.def' }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_cursor' },
    });
    await expect(
      transcript({ sessionId: SESSION_A, cursor: sameLenTampered }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_cursor' },
    });
    // Cross-kind tokens rejected (R2-16)
    await expect(
      transcript({ sessionId: SESSION_A, cursor: validIdx.snapshot }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_cursor' },
    });
    await expect(
      transcript({
        sessionId: SESSION_A,
        snapshot: validPage.nextCursor,
        atRecordId: 'prompt-1',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_cursor' },
    });
    await expect(
      transcript({ sessionId: SESSION_A, atRecordId: 'prompt-1' }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      transcript({ sessionId: SESSION_A, snapshot: validIdx.snapshot }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      transcript({
        sessionId: SESSION_A,
        cursor: validPage.nextCursor,
        atRecordId: 'prompt-1',
      }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      transcript({ sessionId: SESSION_A, direction: 'forward' }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      transcript({
        sessionId: SESSION_A,
        snapshot: validIdx.snapshot,
        atRecordId: 'missing-anchor',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_turn_anchor' },
    });
    await expect(
      transcript({ sessionId: SESSION_A, beforeRecordId: 'missing-anchor' }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_turn_anchor' },
    });
    await expect(
      transcript({ sessionId: SESSION_A, limit: 9999 }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_limit' },
    });
    await expect(transcript({ sessionId: SESSION_B })).rejects.toMatchObject({
      code: -32002,
    });
  });

  it('falls back to live in-memory runner messages when disk file does not exist yet', async () => {
    const dir = await makeTempDir();
    const liveMessages = makeHarnessEntries().map(
      ({ parentUuid: _p, ...rest }) => rest,
    );
    const { handlers } = makeHost(dir, {
      isLive: (id) => id === SESSION_A,
      getLiveMessages: () => liveMessages,
    });
    const transcript = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!;

    const page = (await transcript({ sessionId: SESSION_A })) as {
      events: Array<{ data: Record<string, unknown> }>;
      hasMore: boolean;
    };
    expect(page.hasMore).toBe(false);
    expect(page.events[0]?.data).toMatchObject({
      sessionUpdate: 'user_message_chunk',
      messageId: 'prompt-1',
    });
    expect(
      page.events.some(
        (e) =>
          e.data['sessionUpdate'] === 'agent_message_chunk' &&
          (e.data['content'] as { text?: string })?.text ===
            'Updated greeting.',
      ),
    ).toBe(true);
  });
});

describe('qwen/status/session/turn_index', () => {
  it('returns aligned promptIds, assistant detail previews, and snapshot pagination', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, `${SESSION_A}.jsonl`),
      makeHarnessEntries()
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );
    const { handlers } = makeHost(dir);
    const turnIndex = handlers.get(SERVE_STATUS_EXT_METHODS.sessionTurnIndex)!;

    const tailPage = (await turnIndex({
      sessionId: SESSION_A,
      limit: 1,
    })) as unknown as TurnIndexPage;
    expect(tailPage.v).toBe(1);
    expect(tailPage.totalTurns).toBe(2);
    expect(tailPage.start).toBe(1);
    expect(tailPage.turns).toEqual([
      {
        ordinal: 1,
        turnId: 'prompt-2',
        kind: 'prompt',
        promptId: 'prompt-2',
        timestamp: '2026-04-01T10:01:00.000Z',
        label: 'Update the greeting',
        detail: 'Updated greeting.',
      },
    ]);

    const firstPage = (await turnIndex({
      sessionId: SESSION_A,
      snapshot: tailPage.snapshot,
      start: 0,
      limit: 1,
    })) as unknown as TurnIndexPage;
    expect(firstPage.snapshot).toBe(tailPage.snapshot);
    expect(firstPage.start).toBe(0);
    expect(firstPage.turns).toEqual([
      {
        ordinal: 0,
        turnId: 'prompt-1',
        kind: 'prompt',
        promptId: 'prompt-1',
        timestamp: '2026-04-01T10:00:00.000Z',
        label: 'Inspect the file',
        detail: 'Done reading README.',
      },
    ]);

    await expect(
      turnIndex({ sessionId: SESSION_A, start: 1 }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      turnIndex({ sessionId: SESSION_A, limit: 0 }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      turnIndex({ sessionId: SESSION_A, limit: 9999 }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      turnIndex({ sessionId: SESSION_A, snapshot: '', start: 0 }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      turnIndex({
        sessionId: SESSION_A,
        snapshot: tailPage.snapshot,
        start: -1,
      }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      turnIndex({
        sessionId: SESSION_A,
        snapshot: tailPage.snapshot,
        start: 1.5,
      }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      turnIndex({
        sessionId: SESSION_A,
        snapshot: tailPage.snapshot,
        start: 9,
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });
});

describe('qwen/status/session/rewind_snapshots', () => {
  it('aligns promptId and daemonPromptId with messageId, filters orphans, and projects diffStats', async () => {
    const dir = await makeTempDir();
    const t1 = new Date('2026-04-01T10:00:00.000Z');
    const t2 = new Date('2026-04-01T10:01:00.000Z');
    const fileHistory: SessionDataFileHistoryManager = {
      getSnapshots: () => [
        {
          messageId: 'prompt-1',
          timestamp: new Date('2026-04-01T09:59:59.000Z'),
        },
        { messageId: 'prompt-1', timestamp: t1 },
        { messageId: 'orphan-snap', timestamp: t1 },
        { messageId: 'prompt-2', timestamp: t2 },
      ],
      getDiffStats: vi.fn(async (id: string) =>
        id === 'prompt-1'
          ? { filesChanged: ['a.ts', 'b.ts'], insertions: 10, deletions: 3 }
          : { filesChanged: ['a.ts'], insertions: 2, deletions: 1 },
      ),
    };
    const { handlers } = makeHost(dir, {
      isLive: (id) => id === SESSION_A,
      getLiveMessages: () => makeHarnessEntries(),
      getFileHistoryManager: () => fileHistory,
    });
    const rewindSnapshots = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
    )!;

    const result = await rewindSnapshots({ sessionId: SESSION_A });
    expect(result).toEqual({
      snapshots: [
        {
          promptId: 'prompt-1',
          daemonPromptId: 'prompt-1',
          turnIndex: 0,
          timestamp: t1.toISOString(),
          diffStats: { filesChanged: 2, insertions: 10, deletions: 3 },
        },
        {
          promptId: 'prompt-2',
          daemonPromptId: 'prompt-2',
          turnIndex: 1,
          timestamp: t2.toISOString(),
          diffStats: { filesChanged: 1, insertions: 2, deletions: 1 },
        },
      ],
    });
  });

  it('rejects non-live sessions and returns empty array without file history manager', async () => {
    const dir = await makeTempDir();
    const { handlers } = makeHost(dir, {
      isLive: (id) => id === SESSION_A,
    });
    const rewindSnapshots = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
    )!;

    expect(await rewindSnapshots({ sessionId: SESSION_A })).toEqual({
      snapshots: [],
    });
    await expect(
      rewindSnapshots({ sessionId: SESSION_B }),
    ).rejects.toMatchObject({ code: -32602 });

    // Non-first surviving snapshot retains its global turnIndex (R1-33) and
    // getDiffStats rejection propagates like legacy (R1-34).
    const secondOnlyHistory: SessionDataFileHistoryManager = {
      getSnapshots: () => [
        {
          messageId: 'prompt-2',
          timestamp: new Date('2026-04-01T10:01:00.000Z'),
        },
      ],
      getDiffStats: vi.fn(async () => ({
        filesChanged: ['b.ts'],
        insertions: 1,
        deletions: 0,
      })),
    };
    const { handlers: h2 } = makeHost(dir, {
      isLive: (id) => id === SESSION_A,
      getLiveMessages: () => makeHarnessEntries(),
      getFileHistoryManager: () => secondOnlyHistory,
    });
    expect(
      await h2.get(SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots)!({
        sessionId: SESSION_A,
      }),
    ).toMatchObject({
      snapshots: [{ promptId: 'prompt-2', turnIndex: 1 }],
    });

    const failingHistory: SessionDataFileHistoryManager = {
      getSnapshots: () => [
        {
          messageId: 'prompt-1',
          timestamp: new Date('2026-04-01T10:00:00.000Z'),
        },
      ],
      getDiffStats: vi.fn(async () => {
        throw new Error('git diff failed');
      }),
    };
    const { handlers: hFail } = makeHost(dir, {
      isLive: (id) => id === SESSION_A,
      getLiveMessages: () => makeHarnessEntries(),
      getFileHistoryManager: () => failingHistory,
    });
    await expect(
      hFail.get(SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots)!({
        sessionId: SESSION_A,
      }),
    ).rejects.toThrow('git diff failed');
  });
});

describe('qwen/status/session/stats', () => {
  it('computes per-session metrics, deduplicates multi-block responses, and isolates sessions', () => {
    const tracker = new SessionRuntimeStatsTracker();
    tracker.markOpened(SESSION_A, 1_000);
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'qwen-3.5' } },
        },
      },
      1_100,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: { type: 'stream_event', event: { type: 'message_stop' } },
      },
      1_450,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'assistant',
          message: {
            id: 'm1',
            model: 'qwen-3.5',
            content: [{ type: 'tool_use', id: 'c1', name: 'Edit' }],
          },
        },
      },
      1_500,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'c1', content: 'ok' },
            ],
          },
        },
      },
      1_700,
    );

    const messagesA = [
      {
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'Edit file and use skill' },
      },
      // Two assistant messages sharing response id 'm1' (thinking + tool_use)
      {
        type: 'assistant',
        uuid: 'a1-think',
        message: {
          id: 'm1',
          model: 'qwen-3.5',
          usage: { input_tokens: 100, output_tokens: 10 },
          content: [{ type: 'thinking', thinking: 'hmm' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a1-tools',
        message: {
          id: 'm1',
          model: 'qwen-3.5',
          usage: {
            input_tokens: 100,
            output_tokens: 40,
            cache_read_input_tokens: 25,
          },
          content: [
            { type: 'tool_use', id: 'c1', name: 'Edit', input: {} },
            {
              type: 'tool_use',
              id: 'c2',
              name: 'Skill',
              input: { skill: 'review' },
            },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'tr1',
        toolUseResult: [
          {
            structuredPatch: [
              {
                lines: [
                  ' ctx',
                  '-old1',
                  '----',
                  '+new1',
                  '+new2',
                  '+++ b/a.ts',
                ],
              },
            ],
          },
          undefined,
        ],
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'c1', content: 'edited' },
            {
              type: 'tool_result',
              tool_use_id: 'c2',
              content: 'failed',
              is_error: true,
            },
          ],
        },
      },
    ];

    const statsA = buildSessionStatsFromMessages({
      sessionId: SESSION_A,
      workspaceCwd: '/repo',
      messages: messagesA,
      runtimeStats: tracker.snapshot(SESSION_A),
      now: 2_500,
    });
    expect(statsA).toEqual({
      v: 1,
      sessionId: SESSION_A,
      workspaceCwd: '/repo',
      sessionStartTimeMs: 1_000,
      durationMs: 1_500,
      promptCount: 1,
      models: {
        'qwen-3.5': {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 350 },
          tokens: {
            prompt: 100,
            candidates: 40,
            total: 140,
            cached: 25,
            thoughts: 0,
          },
        },
      },
      sources: [],
      tools: {
        totalCalls: 2,
        totalSuccess: 1,
        totalFail: 1,
        totalDurationMs: 200,
        byName: {
          Edit: {
            count: 1,
            success: 1,
            fail: 0,
            durationMs: 200,
            decisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
          },
          Skill: {
            count: 1,
            success: 0,
            fail: 1,
            durationMs: 0,
            decisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
          },
        },
      },
      files: { totalLinesAdded: 3, totalLinesRemoved: 2 },
      skills: {
        totalCalls: 1,
        totalSuccess: 0,
        totalFail: 1,
        byName: { review: { count: 1, success: 0, fail: 1 } },
      },
    });

    // Session B stays completely isolated from Session A
    const statsB = buildSessionStatsFromMessages({
      sessionId: SESSION_B,
      workspaceCwd: '/repo',
      messages: [],
      runtimeStats: tracker.snapshot(SESSION_B),
      now: 2_500,
    });
    expect(statsB).toMatchObject({
      sessionId: SESSION_B,
      sessionStartTimeMs: 2_500,
      durationMs: 0,
      promptCount: 0,
      models: {},
      tools: { totalCalls: 0, totalDurationMs: 0 },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });
  });

  it('projects locations and structured fileDiff rawOutput for completed Write and Edit tool calls', () => {
    const unifiedDiff = '@@ -1,1 +1,1 @@\n-fixture-581\n+edited-901\n';
    const updates = projectRecordsToSessionUpdates(
      [
        {
          uuid: 'a-1',
          parentUuid: null,
          sessionId: SESSION_A,
          timestamp: '2026-04-01T10:00:01.000Z',
          type: 'assistant',
          cwd: '/repo',
          version: '1.0.0',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-edit-1',
                  name: 'Edit',
                  args: {
                    file_path: '/repo/input.txt',
                    old_string: 'fixture-581',
                    new_string: 'edited-901',
                  },
                },
              },
              {
                functionCall: {
                  id: 'call-edit-fallback',
                  name: 'Edit',
                  args: {
                    file_path: '/repo/fallback.txt',
                    old_string: 'before',
                    new_string: 'after',
                  },
                },
              },
              {
                functionCall: {
                  id: 'call-edit-err',
                  name: 'Edit',
                  args: {
                    file_path: '/repo/err.txt',
                    old_string: 'missing',
                    new_string: 'after',
                  },
                },
              },
            ],
          },
        },
        {
          uuid: 'tr-1',
          parentUuid: 'a-1',
          sessionId: SESSION_A,
          timestamp: '2026-04-01T10:00:02.000Z',
          type: 'tool_result',
          cwd: '/repo',
          version: '1.0.0',
          toolCallResult: {
            callId: 'call-edit-1',
            status: 'success',
            resultDisplay: 'Successfully modified file: /repo/input.txt',
            fileDiff: unifiedDiff,
            filePath: '/repo/input.txt',
          },
        },
        {
          uuid: 'tr-2',
          parentUuid: 'tr-1',
          sessionId: SESSION_A,
          timestamp: '2026-04-01T10:00:03.000Z',
          type: 'tool_result',
          cwd: '/repo',
          version: '1.0.0',
          toolCallResult: {
            callId: 'call-edit-fallback',
            status: 'success',
            resultDisplay: 'Successfully modified file: /repo/fallback.txt',
          },
        },
        {
          uuid: 'tr-3',
          parentUuid: 'tr-2',
          sessionId: SESSION_A,
          timestamp: '2026-04-01T10:00:04.000Z',
          type: 'tool_result',
          cwd: '/repo',
          version: '1.0.0',
          toolCallResult: {
            callId: 'call-edit-err',
            status: 'error',
            resultDisplay: 'String not found',
            fileDiff: unifiedDiff,
            filePath: '/repo/err.txt',
          },
        },
      ],
      { finalizeDangling: false },
    );

    const editCall = updates.find(
      (u) =>
        u.sessionUpdate === 'tool_call' &&
        (u as Record<string, unknown>)['toolCallId'] === 'call-edit-1',
    ) as Record<string, unknown>;
    expect(editCall['locations']).toEqual([{ path: '/repo/input.txt' }]);
    expect(editCall['kind']).toBe('edit');

    const editUpdate = updates.find(
      (u) =>
        u.sessionUpdate === 'tool_call_update' &&
        (u as Record<string, unknown>)['toolCallId'] === 'call-edit-1',
    ) as Record<string, unknown>;
    expect(editUpdate['rawOutput']).toEqual({
      fileName: '/repo/input.txt',
      fileDiff: unifiedDiff,
      returnDisplay: 'Successfully modified file: /repo/input.txt',
    });

    const fallbackUpdate = updates.find(
      (u) =>
        u.sessionUpdate === 'tool_call_update' &&
        (u as Record<string, unknown>)['toolCallId'] === 'call-edit-fallback',
    ) as Record<string, unknown>;
    expect(fallbackUpdate['content']).toEqual([
      {
        type: 'diff',
        path: '/repo/fallback.txt',
        oldText: 'before',
        newText: 'after',
      },
      {
        type: 'content',
        content: {
          type: 'text',
          text: 'Successfully modified file: /repo/fallback.txt',
        },
      },
    ]);

    const errUpdate = updates.find(
      (u) =>
        u.sessionUpdate === 'tool_call_update' &&
        (u as Record<string, unknown>)['toolCallId'] === 'call-edit-err',
    ) as Record<string, unknown>;
    expect(errUpdate['status']).toBe('failed');
    expect(errUpdate['rawOutput']).toBe('String not found');
  });
});
