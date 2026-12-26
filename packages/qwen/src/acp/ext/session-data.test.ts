/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SESSION_LOAD_UPDATES_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpServer } from '../qwen-acp-server.js';
import {
  buildSessionStatsFromMessages,
  createSessionDataHandlers,
  extractTurnIndexEntries,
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
const createdServers: QwenAcpServer[] = [];

afterEach(async () => {
  while (createdServers.length > 0) await createdServers.pop()?.dispose();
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
    getSessionWorkspaceCwd: () => '/repo',
    getSessionProjectRoot: () => '/repo',
    getDefaultWorkspaceCwd: () => '/repo',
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
  it('supports flushOnly fast path for live sessions', async () => {
    const dir = await makeTempDir();
    const { handlers, persistSessionCheckpoint } = makeHost(dir, {
      isLive: (id) => id === SESSION_A,
    });
    const handler = handlers.get(SERVE_STATUS_EXT_METHODS.sessionTranscript)!;

    const result = await handler({
      sessionId: SESSION_A.toUpperCase(),
      direction: 'backward',
      limit: 1,
      flushOnly: true,
    });

    expect(persistSessionCheckpoint).toHaveBeenCalledWith(SESSION_A);
    expect(result).toEqual({
      v: 1,
      sessionId: SESSION_A,
      events: [],
      hasMore: false,
    });
  });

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

    // beforeRecordId
    const beforeP2 = (await transcript({
      sessionId: SESSION_A,
      beforeRecordId: 'prompt-2',
      limit: 10,
    })) as unknown as TranscriptPage;
    expect(beforeP2.hasMore).toBe(false);
    expect(
      beforeP2.events.every((e) => e.data['messageId'] !== 'prompt-2'),
    ).toBe(true);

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

    // Stale snapshot after file changes -> -32010
    await writeFile(
      filePath,
      [
        ...makeHarnessEntries(),
        {
          sessionId: SESSION_A,
          cwd: '/repo',
          type: 'user',
          uuid: 'prompt-3',
          parentUuid: 'a-3',
          timestamp: '2026-04-01T10:02:00.000Z',
          message: { role: 'user', content: 'Third turn' },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );
    await expect(
      transcript({
        sessionId: SESSION_A,
        cursor: page1.nextCursor,
      }),
    ).rejects.toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });
  });

  it('rejects invalid params, tampered cursors, and missing offline transcripts', async () => {
    const dir = await makeTempDir();
    const { handlers } = makeHost(dir);
    const transcript = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!;

    await expect(transcript({ sessionId: 'bad' })).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      transcript({
        sessionId: SESSION_A,
        cursor: 'abc.def',
        direction: 'backward',
      }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      transcript({
        sessionId: SESSION_A,
        cursor: 'tampered.signature',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_cursor' },
    });
    await expect(
      transcript({
        sessionId: SESSION_A,
        limit: 9999,
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_limit' },
    });
    await expect(transcript({ sessionId: SESSION_A })).rejects.toMatchObject({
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
  });

  it('uses [Image] fallback label for image-only user turns', () => {
    const turns = extractTurnIndexEntries([
      {
        uuid: 'img-turn',
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:00.000Z',
        type: 'user',
        cwd: '/repo',
        version: '1.0.0',
        daemonPromptId: 'img-turn',
        message: {
          role: 'user',
          parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
        },
      },
    ]);
    expect(turns).toEqual([
      {
        ordinal: 0,
        turnId: 'img-turn',
        kind: 'prompt',
        promptId: 'img-turn',
        timestamp: '2026-04-01T10:00:00.000Z',
        label: '[Image]',
      },
    ]);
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
              { lines: [' ctx', '-old1', '+new1', '+new2', '+++ b/a.ts'] },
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
      files: { totalLinesAdded: 2, totalLinesRemoved: 1 },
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
      promptCount: 0,
      models: {},
      tools: { totalCalls: 0 },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });
  });
});

describe('qwen/session/loadUpdates', () => {
  it('returns empty updates for missing offline session and suppresses dangling finalization during active turns', async () => {
    const dir = await makeTempDir();
    const { handlers: offlineHandlers } = makeHost(dir);
    const loadOffline = offlineHandlers.get(SESSION_LOAD_UPDATES_METHOD)!;
    expect(await loadOffline({ sessionId: SESSION_A })).toEqual({
      updates: [],
    });

    // Write a transcript with a dangling tool_call (no tool_result yet)
    await writeFile(
      path.join(dir, `${SESSION_A}.jsonl`),
      makeHarnessEntries()
        .slice(0, 2)
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );

    // Active prompt: dangling tool_call must NOT be finalized as failed
    const { handlers: activeHandlers } = makeHost(dir, {
      isLive: () => true,
      hasActivePrompt: () => true,
    });
    const activeReplay = (await activeHandlers.get(
      SESSION_LOAD_UPDATES_METHOD,
    )!({
      sessionId: SESSION_A,
    })) as { updates: Array<Record<string, unknown>> };
    expect(
      activeReplay.updates.some(
        (u) => u['sessionUpdate'] === 'tool_call_update',
      ),
    ).toBe(false);

    // Idle session: dangling tool_call IS finalized as failed
    const { handlers: idleHandlers } = makeHost(dir, {
      isLive: () => true,
      hasActivePrompt: () => false,
    });
    const idleReplay = (await idleHandlers.get(SESSION_LOAD_UPDATES_METHOD)!({
      sessionId: SESSION_A,
    })) as {
      updates: Array<Record<string, unknown>>;
      startTime?: string;
      lastUpdated?: string;
    };
    expect(idleReplay.startTime).toBe('2026-04-01T10:00:00.000Z');
    expect(idleReplay.lastUpdated).toBeTypeOf('string');
    expect(
      idleReplay.updates.some(
        (u) =>
          u['sessionUpdate'] === 'tool_call_update' &&
          u['toolCallId'] === 'call-1' &&
          u['status'] === 'failed',
      ),
    ).toBe(true);
  });

  it('projects usage metadata frames from assistant records', () => {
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
          message: { role: 'model', parts: [{ text: 'Hello' }] },
          usageMetadata: {
            promptTokenCount: 50,
            candidatesTokenCount: 15,
            cachedContentTokenCount: 10,
            totalTokenCount: 65,
          },
        },
      ],
      { finalizeDangling: true },
    );
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        usage: {
          inputTokens: 50,
          outputTokens: 15,
          cachedReadTokens: 10,
          totalTokens: 65,
        },
      },
    });
  });
});

describe('QwenAcpServer Class-E wiring', () => {
  it('wires all 5 Class-E methods and leaves session/message_groups returning -32601', async () => {
    const dir = await makeTempDir();
    const liveMessages = makeHarnessEntries();
    const fileHistory: SessionDataFileHistoryManager = {
      getSnapshots: () => [
        {
          messageId: 'prompt-1',
          timestamp: new Date('2026-04-01T10:00:00.000Z'),
        },
      ],
      getDiffStats: async () => ({
        filesChanged: ['README.md'],
        insertions: 3,
        deletions: 1,
      }),
    };
    const session = {
      persistSessionCheckpoint: vi.fn(async () => {}),
      peekQueryRunner: () => ({ getMessages: () => liveMessages }),
      requireConfig: () => ({
        getWorkingDir: () => dir,
        getTargetDir: () => dir,
        getSessionArtifactProjectRoot: () => dir,
        getFileHistoryManager: () => fileHistory,
      }),
    };
    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      isLive: (id: string) => id === SESSION_A,
      get: (id: string) => (id === SESSION_A ? session : undefined),
      requireSession: () => session,
      getActiveSessionIds: () => [SESSION_A],
      close: vi.fn(async () => {}),
      shutdown: vi.fn(async () => {}),
    };
    const server = new QwenAcpServer(
      {
        argv: {},
        connection: { extNotification: vi.fn(), sessionUpdate: vi.fn() },
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      { parentCapability: undefined, toolGuardInstalled: false },
    );
    createdServers.push(server);

    expect(
      await server.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: SESSION_A,
        flushOnly: true,
      }),
    ).toEqual({ v: 1, sessionId: SESSION_A, events: [], hasMore: false });

    expect(
      await server.extMethod(SERVE_STATUS_EXT_METHODS.sessionTurnIndex, {
        sessionId: SESSION_A,
      }),
    ).toMatchObject({ v: 1, sessionId: SESSION_A, totalTurns: 2 });

    expect(
      await server.extMethod(SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots, {
        sessionId: SESSION_A,
      }),
    ).toMatchObject({
      snapshots: [
        {
          promptId: 'prompt-1',
          daemonPromptId: 'prompt-1',
          turnIndex: 0,
          diffStats: { filesChanged: 1, insertions: 3, deletions: 1 },
        },
      ],
    });

    expect(
      await server.extMethod(SERVE_STATUS_EXT_METHODS.sessionStats, {
        sessionId: SESSION_A,
      }),
    ).toMatchObject({
      v: 1,
      sessionId: SESSION_A,
      promptCount: 2,
      tools: { totalCalls: 1, totalSuccess: 1, totalFail: 0 },
    });

    expect(
      await server.extMethod(SESSION_LOAD_UPDATES_METHOD, {
        sessionId: SESSION_A,
      }),
    ).toMatchObject({
      updates: expect.arrayContaining([
        expect.objectContaining({
          sessionUpdate: 'user_message_chunk',
          messageId: 'prompt-1',
        }),
      ]),
    });

    await expect(
      server.extMethod(SERVE_STATUS_EXT_METHODS.sessionMessageGroups, {
        sessionId: SESSION_A,
      }),
    ).rejects.toMatchObject({ code: -32601 });
  });
});
