/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SERVE_STATUS_EXT_METHODS,
  SESSION_LOAD_UPDATES_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import { SYNTHETIC_MODEL } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSessionStatsFromMessages,
  clearDiskTranscriptCacheForTest,
  createSessionDataHandlers,
  getDiskTranscriptCacheBytesForTest,
  MAX_DISK_TRANSCRIPT_CACHE_BYTES,
  SessionRuntimeStatsTracker,
  type SessionDataFileHistoryManager,
  type SessionDataHost,
} from './session-data.js';

const SESSION_A = '11111111-1111-4111-8111-11111111111a';
const SESSION_B = '22222222-2222-4222-8222-22222222222b';
const TOKEN_SECRET = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');

const tempDirs: string[] = [];

afterEach(async () => {
  clearDiskTranscriptCacheForTest();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

async function makeTempDir(prefix = 'qwen-r2-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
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
    isTurnRunning: () => false,
    persistSessionCheckpoint: vi.fn(async () => {}),
    getLiveMessages: () => [],
    getSessionWorkspaceCwd: () => dir,
    getSessionProjectRoot: () => dir,
    getDefaultWorkspaceCwd: () => dir,
    getSessionTranscriptPath: (root, id) => path.join(root, `${id}.jsonl`),
    getFileHistoryManager: () => undefined,
    getSessionRuntimeStats: (id) => tracker.snapshot(id),
    tokenSecret: TOKEN_SECRET,
    ...overrides,
  };
  return new Map(createSessionDataHandlers(host));
}

describe('R2 review regressions', () => {
  it('subtracts request_start-based API window from result duration_api_ms without dropping round-2 latency (R1-2)', () => {
    const tracker = new SessionRuntimeStatsTracker();
    tracker.markOpened(SESSION_A, 1_000);
    tracker.onThreadEvent(
      SESSION_A,
      { kind: 'commandLifecycle', state: 'started', commandUuid: 'c1' },
      1_000,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'm1' } },
        },
      },
      5_000,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: { type: 'stream_event', event: { type: 'message_stop' } },
      },
      5_500,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'm1' } },
        },
      },
      5_600,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: { type: 'result', duration_api_ms: 1_200 },
      },
      6_300,
    );
    expect(tracker.snapshot(SESSION_A).apiLatencyMsByModel.get('m1')).toBe(
      1_200,
    );

    // Ordinary single-round turn (message_stop followed by result) also reconciles duration_api_ms (R4-1).
    tracker.markOpened(SESSION_A, 10_000);
    tracker.onThreadEvent(
      SESSION_A,
      { kind: 'commandLifecycle', state: 'started', commandUuid: 'c2' },
      10_000,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'm1' } },
        },
      },
      14_000,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: { type: 'stream_event', event: { type: 'message_stop' } },
      },
      14_500,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: { type: 'result', duration_api_ms: 1_200 },
      },
      14_600,
    );
    expect(tracker.snapshot(SESSION_A).apiLatencyMsByModel.get('m1')).toBe(
      1_200,
    );
  });

  it('keeps colliding toolCallIds distinct across paginated transcript pages (R2-1)', async () => {
    const dir = await makeTempDir();
    const base = { sessionId: SESSION_A, cwd: dir, version: '1.0.0' };
    const entries = [
      {
        ...base,
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: null,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: {
          id: 'm-1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_0', name: 'Read', input: {} },
          ],
        },
      },
      {
        ...base,
        type: 'user',
        uuid: 'tr-1',
        parentUuid: 'a-1',
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_0', content: 'r1' },
          ],
        },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a-2',
        parentUuid: 'tr-1',
        timestamp: '2026-04-01T10:00:02.000Z',
        message: {
          id: 'm-2',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_0', name: 'Read', input: {} },
          ],
        },
      },
      {
        ...base,
        type: 'user',
        uuid: 'tr-2',
        parentUuid: 'a-2',
        timestamp: '2026-04-01T10:00:03.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_0', content: 'r2' },
          ],
        },
      },
    ];
    await writeFile(
      path.join(dir, `${SESSION_A}.jsonl`),
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
    const transcript = makeHost(dir).get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!;
    const p1 = (await transcript({ sessionId: SESSION_A, limit: 2 })) as {
      events: Array<{ data: Record<string, unknown> }>;
      nextCursor: string;
    };
    const p2 = (await transcript({
      sessionId: SESSION_A,
      cursor: p1.nextCursor,
      limit: 2,
    })) as { events: Array<{ data: Record<string, unknown> }> };

    const p1Ids = p1.events
      .filter((e) => e.data['sessionUpdate'] === 'tool_call')
      .map((e) => e.data['toolCallId']);
    const p2Ids = p2.events
      .filter((e) => e.data['sessionUpdate'] === 'tool_call')
      .map((e) => e.data['toolCallId']);
    const p2UpdateIds = p2.events
      .filter((e) => e.data['sessionUpdate'] === 'tool_call_update')
      .map((e) => e.data['toolCallId']);
    expect(p1Ids).toEqual(['call_0']);
    expect(p2Ids).toEqual(['call_0:2']);
    expect(p2UpdateIds).toEqual(['call_0:2']);
  });

  it('suppresses dangling finalization while an autonomous turn is running via isTurnRunning (R2-2)', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, `${SESSION_A}.jsonl`),
      [
        {
          sessionId: SESSION_A,
          cwd: dir,
          type: 'user',
          uuid: 'u-1',
          parentUuid: null,
          timestamp: '2026-04-01T10:00:00.000Z',
          message: { role: 'user', content: 'goal' },
        },
        {
          sessionId: SESSION_A,
          cwd: dir,
          type: 'assistant',
          uuid: 'a-1',
          parentUuid: 'u-1',
          timestamp: '2026-04-01T10:00:01.000Z',
          message: {
            id: 'm-1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: {} }],
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );
    const handlers = makeHost(dir, {
      isLive: () => true,
      hasActivePrompt: () => false,
      isTurnRunning: () => true,
    });
    const replay = (await handlers.get(SESSION_LOAD_UPDATES_METHOD)!({
      sessionId: SESSION_A,
    })) as { updates: Array<Record<string, unknown>> };
    expect(
      replay.updates.some((u) => u['sessionUpdate'] === 'tool_call_update'),
    ).toBe(false);
  });

  it('reports earliest message timestamp on reopened sessions, reconciles model-switch errors by id, handles all-error sessions, and counts toolDenialKind rejections (R2-4, R2-5, R2-6, R2-11)', () => {
    const reopenMs = Date.parse('2026-04-05T10:00:00.000Z');
    const tracker = new SessionRuntimeStatsTracker();
    tracker.markOpened(SESSION_A, reopenMs);
    // Switch from A -> B; B fails mid-stream with <synthetic> error id 'err-b'
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'B' } },
        },
      },
      reopenMs + 100,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'assistant',
          uuid: 'err-b',
          message: { id: 'err-b', model: SYNTHETIC_MODEL, content: [] },
        },
      },
      reopenMs + 200,
    );

    const stats = buildSessionStatsFromMessages({
      sessionId: SESSION_A,
      workspaceCwd: '/repo',
      messages: [
        {
          type: 'user',
          uuid: 'u-old',
          timestamp: '2026-04-01T10:00:00.000Z',
          message: { role: 'user', content: 'old prompt' },
        },
        {
          type: 'assistant',
          uuid: 'a-1',
          timestamp: '2026-04-01T10:00:01.000Z',
          message: {
            id: 'm-a',
            role: 'assistant',
            model: 'A',
            content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: {} }],
          },
        },
        {
          type: 'user',
          uuid: 'tr-deny',
          toolDenialKind: 'user-rejected',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'b1',
                content: 'rejected',
                is_error: true,
              },
            ],
          },
        },
        {
          type: 'assistant',
          uuid: 'err-b',
          isApiErrorMessage: true,
          message: {
            id: 'err-b',
            role: 'assistant',
            model: SYNTHETIC_MODEL,
            content: [],
          },
        },
      ],
      runtimeStats: tracker.snapshot(SESSION_A),
      now: reopenMs + 1_000,
    }) as {
      sessionStartTimeMs: number;
      models: Record<
        string,
        { api: { totalRequests: number; totalErrors: number } }
      >;
      tools: { byName: Record<string, { decisions: { reject: number } }> };
    };

    // Reopened session uses earlier message timestamp (R2-4)
    expect(stats.sessionStartTimeMs).toBe(
      Date.parse('2026-04-01T10:00:00.000Z'),
    );
    // Model A has 0 errors, Model B has 1 error (no double-count, R2-5)
    expect(stats.models['A']!.api).toMatchObject({
      totalRequests: 1,
      totalErrors: 0,
    });
    expect(stats.models['B']!.api).toMatchObject({
      totalRequests: 1,
      totalErrors: 1,
    });
    // User-rejected Bash increments decisions.reject (R2-6)
    expect(stats.tools.byName['Bash']!.decisions.reject).toBe(1);

    // Session whose every request fails still reports 1 request / 1 error (R2-11)
    const allFailTracker = new SessionRuntimeStatsTracker();
    allFailTracker.onThreadEvent(
      SESSION_B,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'only-m' } },
        },
      },
      1_000,
    );
    allFailTracker.onThreadEvent(
      SESSION_B,
      {
        kind: 'threadMessage',
        message: {
          type: 'assistant',
          uuid: 'only-err',
          message: { id: 'only-err', model: SYNTHETIC_MODEL, content: [] },
        },
      },
      1_100,
    );
    const allFail = buildSessionStatsFromMessages({
      sessionId: SESSION_B,
      workspaceCwd: '/repo',
      messages: [
        {
          type: 'assistant',
          uuid: 'only-err',
          isApiErrorMessage: true,
          message: {
            id: 'only-err',
            role: 'assistant',
            model: SYNTHETIC_MODEL,
            content: [],
          },
        },
      ],
      runtimeStats: allFailTracker.snapshot(SESSION_B),
      now: 1_200,
    }) as {
      models: Record<
        string,
        { api: { totalRequests: number; totalErrors: number } }
      >;
    };
    expect(allFail.models['only-m']!.api).toMatchObject({
      totalRequests: 1,
      totalErrors: 1,
    });
  });

  it('propagates disk errors in stats, persists workspace HMAC keys, bounds getDiffStats concurrency, enforces root precedence, and caps cache bytes (R2-7, R2-8, R2-12, R2-13, R1-23)', async () => {
    // 1. Foreign-session JSONL rejects -32010 in handleSessionStats (R2-7)
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, `${SESSION_A}.jsonl`),
      JSON.stringify({
        type: 'user',
        uuid: 'u-foreign',
        parentUuid: null,
        sessionId: SESSION_B,
        cwd: dir,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'foreign' },
      }) + '\n',
    );
    const statsHandler = makeHost(dir, { isLive: () => true }).get(
      SERVE_STATUS_EXT_METHODS.sessionStats,
    )!;
    await expect(statsHandler({ sessionId: SESSION_A })).rejects.toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });

    // 2. Persisted workspace HMAC key lets tokens survive handler recreation without tokenSecret (R2-8)
    const keyDir = await makeTempDir();
    await writeFile(
      path.join(keyDir, `${SESSION_A}.jsonl`),
      JSON.stringify({
        type: 'user',
        uuid: 'u-1',
        parentUuid: null,
        sessionId: SESSION_A,
        cwd: keyDir,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'hello' },
      }) + '\n',
    );
    const h1 = makeHost(keyDir, { tokenSecret: undefined });
    const issued = (await h1.get(SERVE_STATUS_EXT_METHODS.sessionTurnIndex)!({
      sessionId: SESSION_A,
    })) as { snapshot: string };
    clearDiskTranscriptCacheForTest();
    const h2 = makeHost(keyDir, { tokenSecret: undefined });
    expect(
      await h2.get(SERVE_STATUS_EXT_METHODS.sessionTurnIndex)!({
        sessionId: SESSION_A,
        snapshot: issued.snapshot,
        start: 0,
        limit: 1,
      }),
    ).toMatchObject({ totalTurns: 1 });

    // 3. Bounded getDiffStats concurrency <= 4 (R2-12)
    let inFlight = 0;
    let peak = 0;
    const snaps = Array.from({ length: 12 }, (_, i) => ({
      messageId: `p-${i}`,
      timestamp: new Date(1_000 + i),
    }));
    const fh: SessionDataFileHistoryManager = {
      getSnapshots: () => snaps,
      getDiffStats: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return { filesChanged: ['a.ts'], insertions: 1, deletions: 0 };
      },
    };
    await makeHost(await makeTempDir(), {
      isLive: () => true,
      getFileHistoryManager: () => fh,
    }).get(SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots)!({
      sessionId: SESSION_A,
    });
    expect(peak).toBeLessThanOrEqual(4);

    // 4. Genuine root precedence chain: live projectRoot > requestedCwd > workspaceCwd > defaultCwd (R1-23)
    const rootProject = await makeTempDir('proj-');
    const rootReq = await makeTempDir('req-');
    const rootDefault = await makeTempDir('def-');
    const writeMarker = (d: string, text: string) =>
      writeFile(
        path.join(d, `${SESSION_A}.jsonl`),
        JSON.stringify({
          type: 'user',
          uuid: 'u-1',
          parentUuid: null,
          sessionId: SESSION_A,
          cwd: d,
          timestamp: '2026-04-01T10:00:00.000Z',
          message: { role: 'user', content: text },
        }) + '\n',
      );
    await Promise.all([
      writeMarker(rootProject, 'from-project-root'),
      writeMarker(rootReq, 'from-requested-cwd'),
      writeMarker(rootDefault, 'from-default-cwd'),
    ]);
    const liveHandlers = makeHost(rootDefault, {
      isLive: () => true,
      getSessionProjectRoot: () => rootProject,
      getSessionWorkspaceCwd: () => rootDefault,
      getDefaultWorkspaceCwd: () => rootDefault,
    });
    const liveRes = (await liveHandlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!({ sessionId: SESSION_A, cwd: rootReq })) as {
      events: Array<{ data: { content?: { text?: string } } }>;
    };
    expect(liveRes.events[0]?.data.content?.text).toBe('from-project-root');

    const offHandlers = makeHost(rootDefault, {
      isLive: () => false,
      getSessionProjectRoot: () => rootProject,
      getDefaultWorkspaceCwd: () => rootDefault,
    });
    const offReq = (await offHandlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!({ sessionId: SESSION_A, cwd: rootReq })) as {
      events: Array<{ data: { content?: { text?: string } } }>;
    };
    expect(offReq.events[0]?.data.content?.text).toBe('from-requested-cwd');
    const offDef = (await offHandlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!({ sessionId: SESSION_A })) as {
      events: Array<{ data: { content?: { text?: string } } }>;
    };
    expect(offDef.events[0]?.data.content?.text).toBe('from-default-cwd');

    // 5. Disk cache respects byte bound (R2-13)
    expect(getDiskTranscriptCacheBytesForTest()).toBeLessThanOrEqual(
      MAX_DISK_TRANSCRIPT_CACHE_BYTES,
    );
  });

  it('awaits persistSessionCheckpoint on flushOnly for live sessions and skips non-live (R1-25, R2-15)', async () => {
    const dir = await makeTempDir();
    let releaseFlush!: () => void;
    const flushPromise = new Promise<void>((r) => {
      releaseFlush = r;
    });
    const flushSpy = vi.fn(() => flushPromise);
    const handler = makeHost(dir, {
      isLive: (id) => id === SESSION_A,
      persistSessionCheckpoint: flushSpy,
    }).get(SERVE_STATUS_EXT_METHODS.sessionTranscript)!;

    let settled = false;
    const pending = Promise.resolve(
      handler({
        sessionId: SESSION_A.toUpperCase(),
        direction: 'backward',
        limit: 1,
        flushOnly: true,
      }),
    ).then((res) => {
      settled = true;
      return res;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseFlush();
    const result = await pending;
    expect(flushSpy).toHaveBeenCalledWith(SESSION_A);
    expect(result).toEqual({
      v: 1,
      sessionId: SESSION_A,
      events: [],
      hasMore: false,
    });

    flushSpy.mockClear();
    expect(await handler({ sessionId: SESSION_B, flushOnly: true })).toEqual({
      v: 1,
      sessionId: SESSION_B,
      events: [],
      hasMore: false,
    });
    expect(flushSpy).not.toHaveBeenCalled();
  });

  it('enforces the 65,536-byte JSON budget for lone UTF-16 surrogates and exact boundaries', async () => {
    const dir = await makeTempDir('surrogate-');
    const mkEntry = (idx: number, text: string) => [
      JSON.stringify({
        type: 'assistant',
        uuid: `a-${idx}`,
        parentUuid: idx === 1 ? null : `tr-${idx - 1}`,
        sessionId: SESSION_A,
        cwd: dir,
        timestamp: `2026-04-01T10:00:0${idx}.000Z`,
        message: {
          id: `m-${idx}`,
          role: 'assistant',
          model: 'qwen-3.5',
          content: [
            { type: 'tool_use', id: `c-${idx}`, name: 'Bash', input: {} },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: `tr-${idx}`,
        parentUuid: `a-${idx}`,
        sessionId: SESSION_A,
        cwd: dir,
        timestamp: `2026-04-01T10:00:0${idx}.500Z`,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: `c-${idx}`,
              content: text,
            },
          ],
        },
      }),
    ];

    const loneSurrogates = '\ud800'.repeat(30_000);
    const exactFit = 'a'.repeat(65_534);
    const oneOver = 'a'.repeat(65_535);
    await writeFile(
      path.join(dir, `${SESSION_A}.jsonl`),
      [
        ...mkEntry(1, loneSurrogates),
        ...mkEntry(2, exactFit),
        ...mkEntry(3, oneOver),
      ].join('\n') + '\n',
    );

    const res = (await makeHost(dir).get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!({ sessionId: SESSION_A, limit: 20 })) as {
      events: Array<{
        data: {
          sessionUpdate?: string;
          toolCallId?: string;
          rawOutput?: string;
        };
      }>;
    };
    const updates = res.events
      .map((e) => e.data)
      .filter((d) => d.sessionUpdate === 'tool_call_update');
    expect(updates).toHaveLength(3);

    const loneOut = updates[0]!.rawOutput!;
    expect(
      Buffer.byteLength(JSON.stringify(loneOut), 'utf8'),
    ).toBeLessThanOrEqual(65_536);
    expect(loneOut).toContain('truncated');

    const fitOut = updates[1]!.rawOutput!;
    expect(fitOut).toBe(exactFit);
    expect(Buffer.byteLength(JSON.stringify(fitOut), 'utf8')).toBe(65_536);

    const overOut = updates[2]!.rawOutput!;
    expect(
      Buffer.byteLength(JSON.stringify(overOut), 'utf8'),
    ).toBeLessThanOrEqual(65_536);
    expect(overOut).toContain('truncated');
  });

  it('flushes a live checkpoint before resolving a beforeRecordId anchor (R2-14)', async () => {
    const dir = await makeTempDir('before-anchor-');
    const filePath = path.join(dir, `${SESSION_A}.jsonl`);
    const turn1 = JSON.stringify({
      type: 'user',
      uuid: 'u-1',
      parentUuid: null,
      sessionId: SESSION_A,
      cwd: dir,
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: 'first turn' },
    });
    const turn2 = JSON.stringify({
      type: 'user',
      uuid: 'u-2',
      parentUuid: 'u-1',
      sessionId: SESSION_A,
      cwd: dir,
      timestamp: '2026-04-01T10:00:05.000Z',
      message: { role: 'user', content: 'second turn' },
    });
    await writeFile(filePath, `${turn1}\n`);

    const flushSpy = vi.fn(async () => {
      await writeFile(filePath, `${turn1}\n${turn2}\n`);
    });
    const handler = makeHost(dir, {
      isLive: (id) => id === SESSION_A,
      persistSessionCheckpoint: flushSpy,
    }).get(SERVE_STATUS_EXT_METHODS.sessionTranscript)!;

    const res = (await handler({
      sessionId: SESSION_A,
      beforeRecordId: 'u-2',
      limit: 5,
    })) as {
      events: Array<{ data: { content?: { text?: string } } }>;
      hasMore: boolean;
    };
    expect(flushSpy).toHaveBeenCalledWith(SESSION_A);
    expect(res.events).toHaveLength(1);
    expect(res.events[0]?.data.content?.text).toBe('first turn');
    expect(res.hasMore).toBe(false);
  });
});
