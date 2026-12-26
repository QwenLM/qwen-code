/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
  SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES,
  SessionRuntimeStatsTracker,
  type SessionDataFileHistoryManager,
  type SessionDataHost,
} from './session-data.js';

const SESSION_A = '11111111-1111-4111-8111-11111111111a';
const TOKEN_SECRET = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');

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
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-session-edge-'));
  tempDirs.push(dir);
  return dir;
}

function makeHost(
  dir: string,
  overrides: Partial<SessionDataHost> = {},
): Map<
  string,
  (
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>
> {
  const tracker = new SessionRuntimeStatsTracker();
  const host: SessionDataHost = {
    isLive: () => false,
    hasActivePrompt: () => false,
    persistSessionCheckpoint: vi.fn(async () => {}),
    getLiveMessages: () => [],
    getSessionWorkspaceCwd: () => dir,
    getSessionProjectRoot: () => dir,
    getDefaultWorkspaceCwd: () => dir,
    getSessionTranscriptPath: (projectRoot, sessionId) =>
      path.join(projectRoot, `${sessionId}.jsonl`),
    getFileHistoryManager: () => undefined,
    getSessionRuntimeStats: (sessionId) => tracker.snapshot(sessionId),
    tokenSecret: TOKEN_SECRET,
    ...overrides,
  };
  return new Map(createSessionDataHandlers(host));
}

describe('session-data edge cases and regressions', () => {
  it('rejects symlinked transcript files with -32010 instead of reading target', async () => {
    const dir = await makeTempDir();
    const secretFile = path.join(dir, 'outside-secret.jsonl');
    await writeFile(
      secretFile,
      JSON.stringify({
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        sessionId: SESSION_A,
        cwd: dir,
        version: '1.0.0',
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'top-secret' },
      }) + '\n',
    );
    await symlink(secretFile, path.join(dir, `${SESSION_A}.jsonl`));

    const handlers = makeHost(dir);
    const getTranscript = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!;
    await expect(getTranscript({ sessionId: SESSION_A })).rejects.toMatchObject(
      {
        code: -32010,
        data: { errorKind: 'transcript_snapshot_unavailable' },
      },
    );
  });

  it('does not falsely mark a tool call as failed when backward pagination splits tool_use and tool_result', async () => {
    const dir = await makeTempDir();
    const base = {
      sessionId: SESSION_A,
      cwd: dir,
      version: '1.0.0',
    };
    const entries = [
      {
        ...base,
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'run tool' },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'u-1',
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          id: 'msg-1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call-split',
              name: 'Read',
              input: { file_path: 'a.ts' },
            },
          ],
        },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a-2',
        parentUuid: 'a-1',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          id: 'msg-2',
          role: 'assistant',
          content: [{ type: 'text', text: 'still reading' }],
        },
      },
      {
        ...base,
        type: 'user',
        uuid: 'tr-1',
        parentUuid: 'a-2',
        timestamp: '2026-04-01T10:00:03.000Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-split',
              content: 'ok-content',
            },
          ],
        },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a-3',
        parentUuid: 'tr-1',
        timestamp: '2026-04-01T10:00:04.000Z',
        message: {
          id: 'msg-3',
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
        },
      },
    ];
    await writeFile(
      path.join(dir, `${SESSION_A}.jsonl`),
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );

    const handlers = makeHost(dir);
    const getTranscript = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!;

    // Page 1 (newest 2 records): tr-1 + a-3
    const page1 = (await getTranscript({
      sessionId: SESSION_A,
      direction: 'backward',
      limit: 2,
    })) as {
      events: Array<{ data: Record<string, unknown> }>;
      nextCursor?: string;
      hasMore: boolean;
    };
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTypeOf('string');

    // Page 2 (older records): u-1, a-1 (tool_use call-split), a-2
    const page2 = (await getTranscript({
      sessionId: SESSION_A,
      cursor: page1.nextCursor,
      limit: 3,
    })) as {
      events: Array<{ data: Record<string, unknown> }>;
      hasMore: boolean;
    };
    const updates2 = page2.events.map((e) => e.data);
    expect(
      updates2.some(
        (u) =>
          u['sessionUpdate'] === 'tool_call' &&
          u['toolCallId'] === 'call-split',
      ),
    ).toBe(true);
    expect(
      updates2.some(
        (u) =>
          u['sessionUpdate'] === 'tool_call_update' &&
          u['toolCallId'] === 'call-split' &&
          u['status'] === 'failed',
      ),
    ).toBe(false);
  });

  it('isolates concurrent subagent stream timings from main stream in SessionRuntimeStatsTracker', () => {
    const tracker = new SessionRuntimeStatsTracker();
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'main-model' } },
        },
      },
      1_000,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          parent_tool_use_id: 'subagent-1',
          event: { type: 'message_start', message: { model: 'sub-model' } },
        },
      },
      1_100,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          parent_tool_use_id: 'subagent-1',
          event: { type: 'message_stop' },
        },
      },
      1_250,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_stop' },
        },
      },
      1_600,
    );

    const snapshot = tracker.snapshot(SESSION_A);
    expect(snapshot.apiLatencyMsByModel.get('main-model')).toBe(600);
    expect(snapshot.apiLatencyMsByModel.get('sub-model')).toBe(150);
  });

  it('keeps totalRequests >= totalErrors when unpersisted runtime API errors exceed persisted errors', () => {
    const tracker = new SessionRuntimeStatsTracker();
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'assistant',
          uuid: 'err-1',
          isApiErrorMessage: true,
          message: { id: 'err-msg-1', model: 'qwen-3.5', content: [] },
        },
      },
      1_000,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'assistant',
          uuid: 'err-2',
          isApiErrorMessage: true,
          message: { id: 'err-msg-2', model: 'qwen-3.5', content: [] },
        },
      },
      1_100,
    );

    const stats = buildSessionStatsFromMessages({
      sessionId: SESSION_A,
      workspaceCwd: '/repo',
      messages: [
        {
          type: 'assistant',
          uuid: 'ok-1',
          timestamp: '2026-04-01T10:00:00.000Z',
          message: {
            id: 'ok-msg-1',
            role: 'assistant',
            model: 'qwen-3.5',
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{ type: 'text', text: 'ok' }],
          },
        },
      ],
      runtimeStats: tracker.snapshot(SESSION_A),
      now: 2_000,
    });

    const models = stats['models'] as Record<
      string,
      { api: { totalRequests: number; totalErrors: number } }
    >;
    expect(models['qwen-3.5']!.api.totalErrors).toBe(2);
    expect(models['qwen-3.5']!.api.totalRequests).toBe(3);
  });

  it('preserves earlier in-memory turns when a later message carries an unknown parentUuid', async () => {
    const dir = await makeTempDir();
    const liveMessages = [
      {
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'first prompt' },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'u-1',
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          id: 'm-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'first reply' }],
        },
      },
      {
        type: 'user',
        uuid: 'u-2',
        parentUuid: 'missing-transient-uuid',
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:02.000Z',
        message: { role: 'user', content: 'second prompt' },
      },
    ];
    const handlers = makeHost(dir, {
      isLive: () => true,
      getLiveMessages: () => liveMessages,
    });
    const getTurnIndex = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
    )!;
    const result = (await getTurnIndex({
      sessionId: SESSION_A,
      limit: 10,
    })) as { totalTurns: number; turns: Array<{ promptId: string }> };

    expect(result.totalTurns).toBe(2);
    expect(result.turns.map((t) => t.promptId)).toEqual(['u-1', 'u-2']);
  });

  it('excludes synthetic interrupt messages from stats.promptCount and rewind_snapshots turnIndex', async () => {
    const dir = await makeTempDir();
    const liveMessages = [
      {
        type: 'user',
        uuid: 'p-1',
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'turn zero' },
      },
      {
        type: 'user',
        uuid: 'int-1',
        parentUuid: 'p-1',
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user]' }],
        },
      },
      {
        type: 'user',
        uuid: 'int-2',
        parentUuid: 'int-1',
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          role: 'user',
          content: '[Request interrupted by user for tool use]',
        },
      },
      {
        type: 'user',
        uuid: 'p-2',
        parentUuid: 'int-2',
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:03.000Z',
        message: { role: 'user', content: 'turn one' },
      },
    ];
    const fileHistory: SessionDataFileHistoryManager = {
      getSnapshots: () => [
        { messageId: 'p-1', timestamp: new Date('2026-04-01T10:00:00.000Z') },
        { messageId: 'p-2', timestamp: new Date('2026-04-01T10:00:03.000Z') },
      ],
      getDiffStats: async () => ({
        filesChanged: ['a.ts'],
        insertions: 1,
        deletions: 0,
      }),
    };
    const handlers = makeHost(dir, {
      isLive: () => true,
      getLiveMessages: () => liveMessages,
      getFileHistoryManager: () => fileHistory,
    });

    const stats = (await handlers.get(SERVE_STATUS_EXT_METHODS.sessionStats)!({
      sessionId: SESSION_A,
    })) as { promptCount: number };
    expect(stats.promptCount).toBe(2);

    const rewind = (await handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
    )!({
      sessionId: SESSION_A,
    })) as { snapshots: Array<{ promptId: string; turnIndex: number }> };
    expect(
      rewind.snapshots.map((s) => ({
        promptId: s.promptId,
        turnIndex: s.turnIndex,
      })),
    ).toEqual([
      { promptId: 'p-1', turnIndex: 0 },
      { promptId: 'p-2', turnIndex: 1 },
    ]);
  });

  it('rejects an oversized single transcript record with -32012 transcript_page_too_large', async () => {
    const dir = await makeTempDir();
    const hugeText = 'x'.repeat(
      SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES + 1024,
    );
    const handlers = makeHost(dir, {
      isLive: () => true,
      getLiveMessages: () => [
        {
          type: 'user',
          uuid: 'huge-1',
          parentUuid: null,
          sessionId: SESSION_A,
          timestamp: '2026-04-01T10:00:00.000Z',
          message: { role: 'user', content: hugeText },
        },
      ],
    });
    const getTranscript = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!;
    await expect(getTranscript({ sessionId: SESSION_A })).rejects.toMatchObject(
      {
        code: -32012,
        data: { errorKind: 'transcript_page_too_large' },
      },
    );
  });
});

describe('QwenAcpServer Class-E wiring', () => {
  it('wires all 5 Class-E methods and leaves session/message_groups returning -32601', async () => {
    const dir = await makeTempDir();
    const liveMessages = [
      {
        sessionId: SESSION_A,
        cwd: '/repo',
        version: '1.0.0',
        type: 'user',
        uuid: 'prompt-1',
        parentUuid: null,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'Inspect the file' },
      },
      {
        sessionId: SESSION_A,
        cwd: '/repo',
        version: '1.0.0',
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'prompt-1',
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          id: 'msg-1',
          role: 'assistant',
          model: 'qwen-3.5',
          content: [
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
        sessionId: SESSION_A,
        cwd: '/repo',
        version: '1.0.0',
        type: 'user',
        uuid: 'tr-1',
        parentUuid: 'a-1',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call-1', content: 'hello' },
          ],
        },
      },
      {
        sessionId: SESSION_A,
        cwd: '/repo',
        version: '1.0.0',
        type: 'user',
        uuid: 'prompt-2',
        parentUuid: 'tr-1',
        timestamp: '2026-04-01T10:01:00.000Z',
        message: { role: 'user', content: 'Summarize' },
      },
    ];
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
