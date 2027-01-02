/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SERVE_STATUS_EXT_METHODS,
  SESSION_LOAD_UPDATES_METHOD,
} from '@qwen-code/acp-protocol/child/methods.js';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { getSessionTranscriptPath, SYNTHETIC_MODEL } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpServer } from '../qwen-acp-server.js';
import {
  ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
  buildSessionStatsFromMessages,
  clearDiskTranscriptCacheForTest,
  createSessionDataHandlers,
  extractTurnIndexEntries,
  projectRecordsToSessionUpdates,
  SESSION_TRANSCRIPT_MAX_FILE_BYTES,
  SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
  SessionRuntimeStatsTracker,
  type SessionDataFileHistoryManager,
  type SessionDataHost,
} from './session-data.js';

const SESSION_A = '11111111-1111-4111-8111-11111111111a';
const SESSION_B = '22222222-2222-4222-8222-22222222222b';
const TOKEN_SECRET = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');

const tempDirs: string[] = [];
const createdServers: QwenAcpServer[] = [];

afterEach(async () => {
  clearDiskTranscriptCacheForTest();
  while (createdServers.length > 0) await createdServers.pop()?.dispose();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-session-reg-'));
  tempDirs.push(dir);
  return dir;
}

function makeHost(
  dir: string,
  overrides: Partial<SessionDataHost> = {},
): {
  readonly handlers: Map<
    string,
    (
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>
  >;
  readonly persistSessionCheckpoint: ReturnType<typeof vi.fn>;
} {
  const persistSessionCheckpoint = vi.fn(async () => {});
  const tracker = new SessionRuntimeStatsTracker();
  const host: SessionDataHost = {
    isLive: () => false,
    hasActivePrompt: () => false,
    persistSessionCheckpoint,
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
  return {
    handlers: new Map(createSessionDataHandlers(host)),
    persistSessionCheckpoint,
  };
}

describe('SessionRuntimeStatsTracker regressions (R1-1, R1-2, R1-17, R1-41, R1-42, R1-43)', () => {
  it('preserves unrelated/subagent streams & tools on terminal commandLifecycle and anchors pre-stream wait', () => {
    const tracker = new SessionRuntimeStatsTracker();
    tracker.markOpened(SESSION_A, 1_000);
    // Start main command cmd-1 at 1000, message_start at 5000, stop at 5500 -> 500ms stream window (R4-1)
    tracker.onThreadEvent(
      SESSION_A,
      { kind: 'commandLifecycle', state: 'started', commandUuid: 'cmd-1' },
      1_000,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'main-m' } },
        },
      },
      5_000,
    );
    // Subagent stream + tool start during cmd-1
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          parent_tool_use_id: 'sub-1',
          event: { type: 'message_start', message: { model: 'sub-m' } },
        },
      },
      5_100,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'assistant',
          message: {
            model: 'main-m',
            content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }],
          },
        },
      },
      5_200,
    );
    // Unrelated queued command cancelled mid-turn must NOT clear cmd-1 (R1-1)
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'commandLifecycle',
        state: 'cancelled',
        commandUuid: 'cmd-other',
      },
      5_300,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: { type: 'stream_event', event: { type: 'message_stop' } },
      },
      5_500,
    );
    // Main cmd-1 finishes, subagent + tool finish afterward (R1-1)
    tracker.onThreadEvent(
      SESSION_A,
      { kind: 'commandLifecycle', state: 'completed', commandUuid: 'cmd-1' },
      5_600,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          parent_tool_use_id: 'sub-1',
          event: { type: 'message_stop' },
        },
      },
      5_900,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
            ],
          },
        },
      },
      6_200,
    );

    const snap = tracker.snapshot(SESSION_A);
    expect(snap.apiLatencyMsByModel.get('main-m')).toBe(500);
    expect(snap.apiLatencyMsByModel.get('sub-m')).toBe(800);
    expect(snap.toolDurationMsByName.get('Read')).toBe(1_000);

    // markOpened resets state on same-ID reopen (R1-17)
    tracker.markOpened(SESSION_A, 9_000);
    const reopened = tracker.snapshot(SESSION_A);
    expect(reopened.sessionStartTimeMs).toBe(9_000);
    expect(reopened.apiLatencyMsByModel.size).toBe(0);
    expect(reopened.toolDurationMsByName.size).toBe(0);
  });

  it('does not double-count cumulative result duration_api_ms, deduplicates errors, and detects SDK synthetic errors', () => {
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
          event: { type: 'message_start', message: { model: 'qwen-3.5' } },
        },
      },
      1_000,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: { type: 'stream_event', event: { type: 'message_stop' } },
      },
      1_100,
    );
    // Round 2 starts and aborts without message_stop; result has cumulative 400ms (R1-2)
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          event: { type: 'message_start', message: { model: 'qwen-3.5' } },
        },
      },
      1_150,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: { type: 'result', duration_api_ms: 400 },
      },
      1_400,
    );

    // SDK-shaped API error (no isApiErrorMessage, model='<synthetic>') attributed to lastMainModel & deduped (R1-41/R1-43)
    for (let i = 0; i < 2; i++) {
      tracker.onThreadEvent(
        SESSION_A,
        {
          kind: 'threadMessage',
          message: {
            type: 'assistant',
            uuid: `err-${i}`,
            message: { id: 'same-err-id', model: SYNTHETIC_MODEL, content: [] },
          },
        },
        1_500,
      );
    }

    const snap = tracker.snapshot(SESSION_A);
    expect(snap.apiLatencyMsByModel.get('qwen-3.5')).toBe(400);
    expect(snap.apiErrorsByModel.get('qwen-3.5')).toBe(1);
    expect(snap.apiErrorsByModel.has(SYNTHETIC_MODEL)).toBe(false);
  });
});

describe('Projection & transcript regressions (R1-4, R1-5, R1-8, R1-44..R1-55)', () => {
  it('deduplicates colliding toolCallIds, classifies built-in kinds, bounds display text, gates image MIME, and projects errors/thoughts', () => {
    const hugeOutput = '"\\\n\x01'.repeat(20_000);
    const updates = projectRecordsToSessionUpdates(
      [
        {
          uuid: 'u-1',
          parentUuid: null,
          sessionId: SESSION_A,
          timestamp: '2026-04-01T10:00:00.000Z',
          type: 'user',
          cwd: '/repo',
          version: '1.0.0',
          message: {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'application/pdf', data: 'PDF' } },
              { inlineData: { mimeType: 'image/png', data: 'PNG' } },
            ],
          },
        },
        {
          uuid: 'a-1',
          parentUuid: 'u-1',
          sessionId: SESSION_A,
          timestamp: '2026-04-01T10:00:01.000Z',
          type: 'assistant',
          cwd: '/repo',
          version: '1.0.0',
          message: {
            role: 'model',
            parts: [
              { thought: true, text: 'reasoning' },
              {
                functionCall: { id: 'call_0', name: 'NotebookEdit', args: {} },
              },
              { functionCall: { name: 'Delete', args: {} } },
              { functionCall: { name: 'Delete', args: {} } },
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
            callId: 'call_0',
            status: 'success',
            resultDisplay: hugeOutput,
          },
        },
        {
          uuid: 'a-2',
          parentUuid: 'tr-1',
          sessionId: SESSION_A,
          timestamp: '2026-04-01T10:00:03.000Z',
          type: 'assistant',
          cwd: '/repo',
          version: '1.0.0',
          message: {
            role: 'model',
            parts: [{ functionCall: { id: 'call_0', name: 'Read', args: {} } }],
          },
        },
        {
          uuid: 'tr-2',
          parentUuid: 'a-2',
          sessionId: SESSION_A,
          timestamp: '2026-04-01T10:00:04.000Z',
          type: 'tool_result',
          cwd: '/repo',
          version: '1.0.0',
          toolCallResult: {
            callId: 'call_0',
            status: 'error',
            error: { message: 'boom' },
          },
        },
      ],
      { finalizeDangling: false },
    ) as unknown as Array<Record<string, unknown>>;

    // Non-image inlineData skipped (R1-48)
    const userImgs = updates.filter(
      (u) => u['sessionUpdate'] === 'user_message_chunk',
    );
    expect(userImgs).toHaveLength(1);
    expect(userImgs[0]!['content']).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
    });

    // Thought chunk emitted (R1-49)
    expect(
      updates.some(
        (u) =>
          u['sessionUpdate'] === 'agent_thought_chunk' &&
          (u['content'] as { text?: string })?.text === 'reasoning',
      ),
    ).toBe(true);

    // Distinct toolCallIds for colliding call_0 and id-less Delete calls (R1-4)
    const calls = updates.filter((u) => u['sessionUpdate'] === 'tool_call');
    expect(calls.map((c) => c['toolCallId'])).toEqual([
      'call_0',
      'a-1:Delete:2',
      'a-1:Delete:3',
      'call_0:2',
    ]);
    // Built-in kinds (R1-47)
    expect(calls[0]!['kind']).toBe('edit');
    expect(calls[1]!['kind']).toBe('delete');

    // Bounded display text measured by JSON-encoded bytes (R1-5/R2-9) and error tool_result (R1-49)
    const toolUpdates = updates.filter(
      (u) => u['sessionUpdate'] === 'tool_call_update',
    );
    expect(toolUpdates[0]!['toolCallId']).toBe('call_0');
    const boundedText = toolUpdates[0]!['rawOutput'] as string;
    expect(
      Buffer.byteLength(JSON.stringify(boundedText), 'utf8'),
    ).toBeLessThanOrEqual(ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET);
    expect(boundedText).toContain('truncated for ACP transport');
    expect(toolUpdates[1]).toMatchObject({
      toolCallId: 'call_0:2',
      status: 'failed',
      rawOutput: 'boom',
    });
  });

  it('suppresses nextCursor/hasMore on partial transcripts, preserves loadUpdates partial metadata, flushes only on backward, caches parses, rejects mixed sessions, and caps 4 MiB pages', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, `${SESSION_A}.jsonl`);
    const u1 = {
      type: 'user',
      uuid: 'u-1',
      parentUuid: null,
      sessionId: SESSION_A,
      cwd: dir,
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: 'first' },
    };
    const u2 = {
      type: 'user',
      uuid: 'u-2',
      parentUuid: 'u-1',
      sessionId: SESSION_A,
      cwd: dir,
      timestamp: '2026-04-01T10:00:01.000Z',
      message: { role: 'user', content: 'second' },
    };

    // 1. Truncated trailing line -> partial:true with hasMore:false & no nextCursor (R1-8/R1-51)
    await writeFile(
      filePath,
      `${JSON.stringify(u1)}\n${JSON.stringify(u2)}\n{"type":"assistant","uuid":`,
    );
    const { handlers, persistSessionCheckpoint } = makeHost(dir, {
      isLive: () => true,
    });
    const transcript = handlers.get(
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
    )!;
    const loadUpdates = handlers.get(SESSION_LOAD_UPDATES_METHOD)!;

    const partialPage = (await transcript({
      sessionId: SESSION_A,
      limit: 1,
    })) as Record<string, unknown>;
    expect(partialPage['partial']).toBe(true);
    expect(partialPage['hasMore']).toBe(false);
    expect(partialPage['nextCursor']).toBeUndefined();
    expect(partialPage['replayError']).toBeTypeOf('string');
    // Forward first page did NOT flush (R1-50)
    expect(persistSessionCheckpoint).not.toHaveBeenCalled();

    // Backward first page DOES flush (R1-50)
    await transcript({ sessionId: SESSION_A, direction: 'backward', limit: 1 });
    expect(persistSessionCheckpoint).toHaveBeenCalledTimes(1);

    // Cache hit avoids re-parsing unchanged disk transcript (R1-45)
    const parseSpy = vi.spyOn(JSON, 'parse');
    await transcript({ sessionId: SESSION_A, limit: 1 });
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();

    // Single truncated first line in loadUpdates preserves partial/replayError (R1-55)
    await writeFile(filePath, '{"type":"user","uuid":');
    const emptyPartial = (await loadUpdates({
      sessionId: SESSION_A,
    })) as Record<string, unknown>;
    expect(emptyPartial['updates']).toEqual([]);
    expect(emptyPartial['partial']).toBe(true);
    expect(emptyPartial['replayError']).toBeTypeOf('string');

    // Mixed-session JSONL rejected with -32010 (R1-46)
    await writeFile(
      filePath,
      `${JSON.stringify(u1)}\n${JSON.stringify({ ...u2, sessionId: SESSION_B })}\n`,
    );
    await expect(transcript({ sessionId: SESSION_A })).rejects.toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });

    // Two >2.5 MiB records split across 4 MiB page cap with nextCursor (R1-44)
    const big = 'a'.repeat(Math.floor(SESSION_TRANSCRIPT_MAX_PAGE_BYTES * 0.6));
    await writeFile(
      filePath,
      [
        { ...u1, message: { role: 'user', content: big } },
        { ...u2, message: { role: 'user', content: big } },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );
    const capped = (await transcript({
      sessionId: SESSION_A,
      limit: 10,
    })) as { events: unknown[]; hasMore: boolean; nextCursor?: string };
    expect(capped.events).toHaveLength(1);
    expect(capped.hasMore).toBe(true);
    expect(capped.nextCursor).toBeTypeOf('string');
    // Follow cursor to pin slice.end resume index (R2-17)
    const capped2 = (await transcript({
      sessionId: SESSION_A,
      cursor: capped.nextCursor,
      limit: 10,
    })) as {
      events: Array<{ data: Record<string, unknown> }>;
      hasMore: boolean;
    };
    expect(capped2.events).toHaveLength(1);
    expect(capped2.events[0]?.data['messageId']).toBe('u-2');
    expect(capped2.hasMore).toBe(false);
  });

  it('unwraps XML command tags and truncates surrogate pairs safely in turn labels (R1-52, R1-53)', () => {
    const emojiPrompt = `${'a'.repeat(158)}😀bc`;
    const turns = extractTurnIndexEntries([
      {
        uuid: 'cmd-1',
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:00.000Z',
        type: 'user',
        cwd: '/repo',
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [
            {
              text: '<command-message>review</command-message>\n<command-name>/review</command-name>',
            },
          ],
        },
      },
      {
        uuid: 'emo-1',
        parentUuid: 'cmd-1',
        sessionId: SESSION_A,
        timestamp: '2026-04-01T10:00:01.000Z',
        type: 'user',
        cwd: '/repo',
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: emojiPrompt }] },
      },
    ]);
    expect(turns[0]!.label).toBe('/review');
    expect(turns[1]!.label.isWellFormed()).toBe(true);
    expect(turns[1]!.label).toBe(`${'a'.repeat(158)}😀…`);

    const imgTurns = extractTurnIndexEntries([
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
    expect(imgTurns[0]?.label).toBe('[Image]');
  });
});

describe('Compaction, stats shapes, and disk wiring regressions (R1-9..R1-16, R1-21, R1-56)', () => {
  it('counts Write create, compact persisted edits, synthetic API errors, responseGroupId, runtime-only buckets, and ignores hidden/whitespace prompts', () => {
    const tracker = new SessionRuntimeStatsTracker();
    tracker.markOpened(SESSION_A, 1_000);
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'stream_event',
          parent_tool_use_id: 'sub-x',
          event: { type: 'message_start', message: { model: 'qwen-fast' } },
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
          parent_tool_use_id: 'sub-x',
          event: { type: 'message_stop' },
        },
      },
      1_350,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'assistant',
          message: {
            model: 'qwen-3.5',
            content: [
              { type: 'tool_use', id: 'wf1', name: 'WebFetch', input: {} },
            ],
          },
        },
      },
      1_400,
    );
    tracker.onThreadEvent(
      SESSION_A,
      {
        kind: 'threadMessage',
        message: {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'wf1', content: 'ok' },
            ],
          },
        },
      },
      1_700,
    );

    const lines100 = Array.from({ length: 100 }, (_, i) => `line ${i}`).join(
      '\n',
    );
    const stats = buildSessionStatsFromMessages({
      sessionId: SESSION_A,
      workspaceCwd: '/repo',
      messages: [
        {
          type: 'user',
          uuid: 'u-1',
          message: { role: 'user', content: 'real prompt' },
        },
        // Whitespace-only array & transcript-only message must not count (R1-56)
        {
          type: 'user',
          uuid: 'u-ws',
          message: { role: 'user', content: [{ type: 'text', text: '   ' }] },
        },
        {
          type: 'user',
          uuid: 'u-hidden',
          isVisibleInTranscriptOnly: true,
          message: { role: 'user', content: 'hidden' },
        },
        // Multi-block Gemini response with empty id sharing responseGroupId (R1-14)
        {
          type: 'assistant',
          uuid: 'g-1',
          responseGroupId: 'rg-1',
          message: {
            id: '',
            role: 'assistant',
            model: 'qwen-3.5',
            content: [{ type: 'thinking', thinking: 'hmm' }],
          },
        },
        {
          type: 'assistant',
          uuid: 'g-2',
          responseGroupId: 'rg-1',
          message: {
            id: '',
            role: 'assistant',
            model: 'qwen-3.5',
            usage: { input_tokens: 20, output_tokens: 10 },
            content: [{ type: 'text', text: 'ans' }],
          },
        },
        // Persisted API error with '<synthetic>' model attributed to real model (R1-13)
        {
          type: 'assistant',
          uuid: 'e-1',
          isApiErrorMessage: true,
          message: {
            id: 'err-id',
            role: 'assistant',
            model: SYNTHETIC_MODEL,
            content: [{ type: 'text', text: 'rate limited' }],
          },
        },
        // Write create result (R1-10) + compact persisted edit (R1-12)
        {
          type: 'user',
          uuid: 'tr-create',
          toolUseResult: {
            type: 'create',
            content: lines100,
            structuredPatch: [],
            originalFile: null,
          },
          message: { role: 'user', content: [] },
        },
        {
          type: 'user',
          uuid: 'tr-compact',
          toolUseResult: {
            success: true,
            file_path: '/repo/a.ts',
            additions: 3,
            deletions: 1,
          },
          message: { role: 'user', content: [] },
        },
      ],
      runtimeStats: tracker.snapshot(SESSION_A),
      now: 2_000,
    }) as {
      promptCount: number;
      models: Record<
        string,
        {
          api: {
            totalRequests: number;
            totalErrors: number;
            totalLatencyMs: number;
          };
        }
      >;
      tools: {
        totalDurationMs: number;
        byName: Record<string, { durationMs: number }>;
      };
      files: { totalLinesAdded: number; totalLinesRemoved: number };
    };

    expect(stats.promptCount).toBe(1);
    expect(stats.models[SYNTHETIC_MODEL]).toBeUndefined();
    expect(stats.models['qwen-3.5']!.api).toMatchObject({
      totalRequests: 2,
      totalErrors: 1,
    });
    // Runtime-only model & tool buckets preserved (R1-15)
    expect(stats.models['qwen-fast']!.api.totalLatencyMs).toBe(250);
    expect(stats.tools.byName['WebFetch']!.durationMs).toBe(300);
    expect(stats.tools.totalDurationMs).toBe(300);
    expect(stats.files).toEqual({ totalLinesAdded: 103, totalLinesRemoved: 1 });
  });

  it('preserves pre-compaction rewind snapshots and stats from disk transcript and reads disk path via QwenAcpServer wiring', async () => {
    const dir = await makeTempDir();
    const diskEntries = [
      {
        type: 'user',
        uuid: 'p-1',
        parentUuid: null,
        sessionId: SESSION_A,
        cwd: dir,
        timestamp: '2026-04-01T10:00:00.000Z',
        message: { role: 'user', content: 'pre-compact prompt' },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        parentUuid: 'p-1',
        sessionId: SESSION_A,
        cwd: dir,
        timestamp: '2026-04-01T10:00:01.000Z',
        message: {
          id: 'm-1',
          role: 'assistant',
          model: 'qwen-3.5',
          usage: { input_tokens: 100, output_tokens: 40 },
          content: [{ type: 'text', text: 'pre-compact answer' }],
        },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-1',
        parentUuid: null,
        logicalParentUuid: 'a-1',
        sessionId: SESSION_A,
        cwd: dir,
        timestamp: '2026-04-01T10:00:02.000Z',
      },
      {
        type: 'user',
        uuid: 'p-2',
        parentUuid: 'cb-1',
        sessionId: SESSION_A,
        cwd: dir,
        timestamp: '2026-04-01T10:00:03.000Z',
        message: { role: 'user', content: 'post-compact prompt' },
      },
    ];
    // Write to the real QwenAcpServer resolved transcript path (R1-21)
    const serverTranscriptPath = getSessionTranscriptPath(dir, SESSION_A);
    await mkdir(path.dirname(serverTranscriptPath), { recursive: true });
    await writeFile(
      serverTranscriptPath,
      diskEntries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );

    // Live runner only holds post-compaction tail [p-2]
    const postCompactLive = [diskEntries[3]!];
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
    const session = {
      persistSessionCheckpoint: vi.fn(async () => {}),
      peekQueryRunner: () => ({ getMessages: () => postCompactLive }),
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

    // Rewind snapshots keep both pre- and post-compaction snapshots with global turnIndex (R1-9)
    const rewind = (await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
      { sessionId: SESSION_A },
    )) as { snapshots: Array<{ promptId: string; turnIndex: number }> };
    expect(
      rewind.snapshots.map((s) => ({
        promptId: s.promptId,
        turnIndex: s.turnIndex,
      })),
    ).toEqual([
      { promptId: 'p-1', turnIndex: 0 },
      { promptId: 'p-2', turnIndex: 1 },
    ]);

    // Stats include pre-compaction tokens & prompts from disk transcript (R1-16)
    const stats = (await server.extMethod(
      SERVE_STATUS_EXT_METHODS.sessionStats,
      { sessionId: SESSION_A },
    )) as {
      promptCount: number;
      models: Record<string, { tokens: { total: number } }>;
    };
    expect(stats.promptCount).toBe(2);
    expect(stats.models['qwen-3.5']!.tokens.total).toBe(140);

    // Turn index reads disk transcript (2 turns, not 1 from postCompactLive) (R1-21)
    expect(
      await server.extMethod(SERVE_STATUS_EXT_METHODS.sessionTurnIndex, {
        sessionId: SESSION_A,
      }),
    ).toMatchObject({ totalTurns: 2 });

    // Sparse file exceeding 256 MiB rejected with -32011 transcript_too_large (R1-44)
    const oversizedPath = getSessionTranscriptPath(dir, SESSION_B);
    await writeFile(oversizedPath, '');
    await truncate(oversizedPath, SESSION_TRANSCRIPT_MAX_FILE_BYTES + 1);
    await expect(
      server.extMethod(SERVE_STATUS_EXT_METHODS.sessionTranscript, {
        sessionId: SESSION_B,
        cwd: dir,
      }),
    ).rejects.toMatchObject({
      code: -32011,
      data: { errorKind: 'transcript_too_large' },
    });
  });
});
