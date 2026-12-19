/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Deliberately NOT mocked: `writeStderrLineSafe` is the thing under test in
// "survives a broken stderr" below, and a mocked stand-in would re-implement the
// very try/catch it is supposed to prove exists. Tests that trigger a stderr
// line spy on `process.stderr.write` instead.

import {
  HistoryReplayer,
  MISSING_TOOL_RESULT_MESSAGE,
} from './history-replayer.js';
import {
  collectHistoryReplayUpdates,
  createReplayCumulativeUsage,
} from './history-replay-page.js';
import type { SessionContext } from './types.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type {
  Config,
  ChatRecord,
  HistoryGap,
  ToolRegistry,
  ToolResultDisplay,
  TodoResultDisplay,
} from '@qwen-code/qwen-code-core';

describe('HistoryReplayer', () => {
  let mockContext: SessionContext;
  let sendUpdateSpy: ReturnType<typeof vi.fn>;
  let setActiveRecordIdSpy: ReturnType<typeof vi.fn>;
  let sentUpdateContexts: Array<{
    activeRecordId: string | null;
    activeRecordTimestamp: string | undefined;
  }>;
  let replayer: HistoryReplayer;

  beforeEach(() => {
    let activeRecordId: string | null = null;
    let activeRecordTimestamp: string | undefined;
    sentUpdateContexts = [];
    sendUpdateSpy = vi.fn().mockResolvedValue(undefined);
    setActiveRecordIdSpy = vi.fn((id: string | null, timestamp?: string) => {
      activeRecordId = id;
      activeRecordTimestamp = timestamp;
    });
    const mockToolRegistry = {
      getTool: vi.fn().mockReturnValue(null),
    } as unknown as ToolRegistry;

    mockContext = {
      sessionId: 'test-session-id',
      config: {
        getToolRegistry: () => mockToolRegistry,
      } as unknown as Config,
      sendUpdate: vi.fn(async (update) => {
        sentUpdateContexts.push({ activeRecordId, activeRecordTimestamp });
        await sendUpdateSpy(update);
      }),
      setActiveRecordId: setActiveRecordIdSpy,
    } as unknown as SessionContext;

    replayer = new HistoryReplayer(mockContext);
  });

  const toEpochMs = (ts: string) => new Date(ts).getTime();
  const replayMeta = (
    record: ChatRecord,
    extra: Record<string, unknown> = {},
  ) => ({
    ...extra,
    timestamp: toEpochMs(record.timestamp),
    qwenTranscript: { sourceRecordIds: [record.uuid] },
  });
  const replayTextMeta = (
    record: ChatRecord,
    segmentOrdinal = 0,
    extra: Record<string, unknown> = {},
  ) => ({
    ...replayMeta(record, extra),
    qwenTranscript: {
      sourceRecordIds: [record.uuid],
      segmentId: `${record.uuid}:${segmentOrdinal}`,
    },
  });
  const sentUpdates = () =>
    sendUpdateSpy.mock.calls.map(
      (call: unknown[]) => call[0] as Record<string, unknown>,
    );

  const createUserRecord = (text: string): ChatRecord => ({
    uuid: 'user-uuid',
    parentUuid: null,
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'user',
    cwd: '/test',
    version: '1.0.0',
    message: {
      role: 'user',
      parts: [{ text }],
    },
  });

  const createAssistantRecord = (
    text: string,
    thought = false,
  ): ChatRecord => ({
    uuid: 'assistant-uuid',
    parentUuid: 'user-uuid',
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'assistant',
    cwd: '/test',
    version: '1.0.0',
    message: {
      role: 'model',
      parts: [{ text, thought }],
    },
  });

  const createToolResultRecord = (
    toolName: string,
    resultDisplay?: ToolResultDisplay,
    hasError = false,
  ): ChatRecord => ({
    uuid: 'tool-uuid',
    parentUuid: 'assistant-uuid',
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'tool_result',
    cwd: '/test',
    version: '1.0.0',
    message: {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: toolName,
            response: { result: 'ok' },
          },
        },
      ],
    },
    toolCallResult: {
      callId: 'call-123',
      responseParts: [],
      resultDisplay,
      error: hasError ? new Error('Tool failed') : undefined,
      errorType: undefined,
    },
  });

  describe('replay', () => {
    it('should replay empty records array', async () => {
      await replayer.replay([]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('keeps an empty busy replay empty', async () => {
      await replayer.replay([], undefined, { finalizeDangling: false });

      expect(sendUpdateSpy).not.toHaveBeenCalled();
      expect(replayer.getPendingToolCalls()).toEqual([]);
    });

    it('should replay records in order', async () => {
      const records = [
        createUserRecord('Hello'),
        createAssistantRecord('Hi there'),
      ];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(sendUpdateSpy.mock.calls[0][0].sessionUpdate).toBe(
        'user_message_chunk',
      );
      expect(sendUpdateSpy.mock.calls[1][0].sessionUpdate).toBe(
        'agent_message_chunk',
      );
    });
  });

  describe('user message replay', () => {
    it('should emit user_message_chunk for user records', async () => {
      const record = createUserRecord('Hello, world!');
      const records = [record];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'Hello, world!' },
        _meta: replayTextMeta(record),
      });
    });

    it('should skip user records without message', async () => {
      const record: ChatRecord = {
        ...createUserRecord('test'),
        message: undefined,
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('should replay mid-turn user messages using display text', async () => {
      const record: ChatRecord = {
        ...createUserRecord(
          '\n[User message received during tool execution]: save logs',
        ),
        subtype: 'mid_turn_user_message',
        systemPayload: { displayText: 'save logs' },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'save logs' },
        _meta: replayTextMeta(record, 0, {
          source: 'mid_turn_message_injected',
          qwenDiscreteMessage: true,
        }),
      });
    });
  });

  describe('assistant message replay', () => {
    it('should emit agent_message_chunk for assistant records', async () => {
      const record = createAssistantRecord('I can help with that.');
      const records = [record];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'I can help with that.' },
        _meta: replayTextMeta(record),
      });
    });

    it('should emit agent_thought_chunk for thought parts', async () => {
      const record = createAssistantRecord('Thinking about this...', true);
      const records = [record];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Thinking about this...' },
        _meta: replayTextMeta(record),
      });
    });

    it('should handle assistant records with multiple parts', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord('First'),
        message: {
          role: 'model',
          parts: [
            { text: 'First part' },
            { text: 'Second part', thought: true },
            { text: 'Third part' },
          ],
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      expect(sendUpdateSpy.mock.calls[0][0]).toEqual({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'First part' },
        _meta: replayTextMeta(record, 0),
      });
      expect(sendUpdateSpy.mock.calls[1][0]).toEqual({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Second part' },
        _meta: replayTextMeta(record, 1),
      });
      expect(sendUpdateSpy.mock.calls[2][0]).toEqual({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Third part' },
        _meta: replayTextMeta(record, 2),
      });
    });
  });

  describe('function call replay', () => {
    const callRecord = (uuid: string, ids: string[]): ChatRecord => ({
      ...createAssistantRecord(''),
      uuid,
      message: {
        role: 'model',
        parts: ids.map((id) => ({
          functionCall: { id, name: 'read_file', args: {} },
        })),
      },
    });
    it('should emit tool_call for function call parts', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'read_file',
                args: { path: '/test.ts' },
              },
            },
          ],
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          sessionUpdate: 'tool_call',
          status: 'in_progress',
          title: 'read_file',
          rawInput: { path: '/test.ts' },
          _meta: replayMeta(record, {
            toolName: 'read_file',
            // #4175 F4 prereq — ToolCallEmitter now stamps provenance
            // on every tool_call / tool_call_update event so the UI can
            // dispatch on builtin / mcp / subagent without string-
            // matching toolName.
            provenance: 'builtin',
          }),
        }),
      );
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          toolCallId: 'qwen-replay-tool:assistant-uuid:0',
          status: 'failed',
        }),
      );
    });

    it('should use function call id as callId when available', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'custom-call-id',
                name: 'read_file',
                args: {},
              },
            },
          ],
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId: 'custom-call-id',
        }),
      );
    });

    it('should fail dangling function calls after replay completes', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-missing',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };

      await replayer.replay([record]);

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call_update',
      ]);
      expect(updates[1]).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-missing',
        status: 'failed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: MISSING_TOOL_RESULT_MESSAGE,
            },
          },
        ],
        _meta: {
          toolName: 'run_shell_command',
          provenance: 'builtin',
          timestamp: toEpochMs(record.timestamp),
        },
      });
      expect(setActiveRecordIdSpy).toHaveBeenCalledWith(
        record.uuid,
        record.timestamp,
      );
      expect(sentUpdateContexts[1]).toEqual({
        activeRecordId: record.uuid,
        activeRecordTimestamp: record.timestamp,
      });
    });

    it('does not fail a skipped ask_user_question dangling call', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-auq',
                name: 'ask_user_question',
                args: {},
              },
            },
          ],
        },
      };

      await replayer.replay([record], undefined, {
        skipFinalizeCallIds: new Set(['call-auq']),
      });

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
      ]);
    });

    it('keeps a dangling call in flight when finalizeDangling is false', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-inflight',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };

      await replayer.replay([record], undefined, { finalizeDangling: false });

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
      ]);
      expect(replayer.getPendingToolCalls()).toEqual([
        expect.objectContaining({ callId: 'call-inflight' }),
      ]);
    });

    it.each([false, true])(
      'finalizes calls without a turn boundary only for idle replay (idle: %s)',
      async (finalizeDangling) => {
        await replayer.replay(
          [
            callRecord('first-call', ['first']),
            createAssistantRecord('continuation without a user record'),
            callRecord('parallel-calls', ['second', 'parallel']),
          ],
          undefined,
          { finalizeDangling },
        );

        expect(
          sentUpdates()
            .filter((update) => update['status'] === 'failed')
            .map((update) => update['toolCallId']),
        ).toEqual(finalizeDangling ? ['first', 'second', 'parallel'] : []);
        expect(
          replayer.getPendingToolCalls().map((pending) => pending.callId),
        ).toEqual(finalizeDangling ? [] : ['first', 'second', 'parallel']);
      },
    );

    it.each([false, true])(
      'finalizes an older call while preserving parallel trailing calls (duplicate ids: %s)',
      async (duplicateIds) => {
        const firstId = 'call-old';
        const secondId = duplicateIds ? firstId : 'call-live';
        await replayer.replay(
          [
            { ...createUserRecord('old turn'), uuid: 'user-old' },
            callRecord('assistant-old', [firstId]),
            { ...createUserRecord('live turn'), uuid: 'user-live' },
            callRecord('assistant-live', [secondId, 'call-parallel']),
            {
              ...createUserRecord('same-turn input'),
              uuid: 'mid-turn',
              subtype: 'mid_turn_user_message',
            },
          ],
          undefined,
          { finalizeDangling: false },
        );

        expect(
          sentUpdates().filter(
            (update) => update['sessionUpdate'] === 'tool_call_update',
          ),
        ).toEqual([
          expect.objectContaining({
            toolCallId: firstId,
            status: 'failed',
          }),
        ]);
        expect(
          replayer.getPendingToolCalls().map((pending) => pending.callId),
        ).toEqual([duplicateIds ? `${firstId}:2` : secondId, 'call-parallel']);
      },
    );

    it('completes a preserved live call when its result arrives later', async () => {
      await replayer.replay(
        [
          callRecord('old-call', ['old']),
          createUserRecord('current turn'),
          callRecord('current-call', ['live', 'parallel']),
        ],
        undefined,
        { finalizeDangling: false },
      );
      const result = createToolResultRecord('read_file', 'live result');
      result.toolCallResult!.callId = 'live';

      await replayer.replayPage([result], {
        pendingToolCalls: replayer.getPendingToolCalls(),
        finalizeDangling: false,
      });

      expect(sentUpdates()).toContainEqual(
        expect.objectContaining({ toolCallId: 'live', status: 'completed' }),
      );
      expect(
        replayer.getPendingToolCalls().map((pending) => pending.callId),
      ).toEqual(['parallel']);
    });

    it('finalizes an old call when the newest user turn has not called a tool', async () => {
      await replayer.replay(
        [callRecord('old-call', ['old']), createUserRecord('new prompt')],
        undefined,
        { finalizeDangling: false },
      );

      expect(sentUpdates()).toContainEqual(
        expect.objectContaining({ toolCallId: 'old', status: 'failed' }),
      );
      expect(replayer.getPendingToolCalls()).toEqual([]);
    });

    it('matches a late result before finalizing calls from an earlier turn', async () => {
      const resultRecord = createToolResultRecord('read_file', 'late result');
      resultRecord.toolCallResult!.callId = 'old';

      await replayer.replay(
        [
          callRecord('old-call', ['old']),
          createUserRecord('new prompt'),
          resultRecord,
        ],
        undefined,
        { finalizeDangling: false },
      );

      const results = sentUpdates().filter(
        (update) => update['sessionUpdate'] === 'tool_call_update',
      );
      expect(results).toEqual([
        expect.objectContaining({ toolCallId: 'old', status: 'completed' }),
      ]);
      expect(replayer.getPendingToolCalls()).toEqual([]);
    });

    it.each([
      'notification',
      'cron',
      'goal_runtime',
      'agent_mention',
      'agent_message',
      'realtime_message',
    ] as const)(
      'does not treat inline %s records as a new replay turn',
      async (subtype) => {
        await replayer.replay(
          [
            createUserRecord('current turn'),
            callRecord('current-call', ['live']),
            { ...createUserRecord('inline message'), uuid: 'inline', subtype },
          ],
          undefined,
          { finalizeDangling: false },
        );

        expect(sentUpdates()).not.toContainEqual(
          expect.objectContaining({ toolCallId: 'live', status: 'failed' }),
        );
        expect(replayer.getPendingToolCalls()).toEqual([
          expect.objectContaining({ callId: 'live' }),
        ]);
      },
    );

    it('keeps pending calls when a busy replay fails before reading their results', async () => {
      const unreadResult = createToolResultRecord('read_file', 'unread result');
      unreadResult.toolCallResult!.callId = 'old';
      sendUpdateSpy.mockImplementation(
        async (update: Record<string, unknown>) => {
          if (update['sessionUpdate'] === 'agent_message_chunk') {
            throw new Error('replay interrupted');
          }
        },
      );

      await expect(
        replayer.replay(
          [
            callRecord('old-call', ['old']),
            createAssistantRecord('unavailable update'),
            createUserRecord('new prompt'),
            unreadResult,
          ],
          undefined,
          { finalizeDangling: false },
        ),
      ).rejects.toThrow('replay interrupted');

      expect(sentUpdates()).not.toContainEqual(
        expect.objectContaining({ toolCallId: 'old', status: 'failed' }),
      );
      expect(replayer.getPendingToolCalls()).toEqual([
        expect.objectContaining({ callId: 'old' }),
      ]);
    });

    it('should carry dangling function calls across replay pages', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-missing',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };

      const firstPage = await replayer.replayPage([record], {
        finalizeDangling: false,
      });
      expect(firstPage.pendingToolCalls).toEqual([
        {
          callId: 'call-missing',
          toolName: 'run_shell_command',
          recordId: record.uuid,
          timestamp: record.timestamp,
        },
      ]);
      expect(sentUpdates().map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
      ]);

      sendUpdateSpy.mockClear();
      sentUpdateContexts = [];
      const lastPage = await replayer.replayPage([], {
        pendingToolCalls: firstPage.pendingToolCalls,
        finalizeDangling: true,
      });

      expect(lastPage.pendingToolCalls).toEqual([]);
      expect(sentUpdates().map((update) => update['sessionUpdate'])).toEqual([
        'tool_call_update',
      ]);
      expect(sentUpdates()[0]).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-missing',
        status: 'failed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: MISSING_TOOL_RESULT_MESSAGE,
            },
          },
        ],
        _meta: {
          toolName: 'run_shell_command',
          provenance: 'builtin',
          timestamp: toEpochMs(record.timestamp),
        },
      });
      expect(sentUpdateContexts[0]).toEqual({
        activeRecordId: record.uuid,
        activeRecordTimestamp: record.timestamp,
      });
    });

    it('should match a pending function call with its result on the next page', async () => {
      const callRecord: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-123',
                name: 'read_file',
                args: { path: '/test.ts' },
              },
            },
          ],
        },
      };
      const firstPage = await replayer.replayPage([callRecord], {
        finalizeDangling: false,
      });

      sendUpdateSpy.mockClear();
      const resultRecord = createToolResultRecord(
        'read_file',
        'File contents here',
      );
      const secondPage = await replayer.replayPage([resultRecord], {
        pendingToolCalls: firstPage.pendingToolCalls,
        finalizeDangling: true,
      });

      expect(secondPage.pendingToolCalls).toEqual([]);
      expect(sentUpdates()).toHaveLength(1);
      expect(sentUpdates()[0]).toMatchObject({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-123',
        status: 'completed',
      });
    });

    it('should expose pending function calls when replayPage throws mid-page', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-started-before-error',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
            { text: 'this send fails' },
          ],
        },
      };
      sendUpdateSpy.mockImplementation(
        async (update: Record<string, unknown>) => {
          if (update['sessionUpdate'] === 'agent_message_chunk') {
            throw new Error('replay failed');
          }
        },
      );

      await expect(
        replayer.replayPage([record], { finalizeDangling: false }),
      ).rejects.toThrow('replay failed');

      expect(replayer.getPendingToolCalls()).toEqual([
        {
          callId: 'call-started-before-error',
          toolName: 'run_shell_command',
          recordId: record.uuid,
          timestamp: record.timestamp,
        },
      ]);
    });

    it('should not guess correlation between synthesized and explicit call ids', async () => {
      const records: ChatRecord[] = [
        {
          ...createAssistantRecord(''),
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  name: 'read_file',
                  args: { path: 'test.ts' },
                },
              },
            ],
          },
        },
        createToolResultRecord('read_file', 'File contents here'),
      ];

      await replayer.replay(records);

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call_update',
        'tool_call_update',
      ]);
      expect(updates[1]).toMatchObject({
        toolCallId: 'call-123',
        status: 'completed',
      });
      expect(updates[2]).toMatchObject({
        toolCallId: 'qwen-replay-tool:assistant-uuid:0',
        status: 'failed',
      });
    });

    it('should fail dangling calls before rethrowing replay errors', async () => {
      const danglingRecord: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-missing',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };
      const failingRecord = createUserRecord('this send fails');
      sendUpdateSpy.mockImplementation(
        async (update: Record<string, unknown>) => {
          if (update['sessionUpdate'] === 'user_message_chunk') {
            throw new Error('replay failed');
          }
        },
      );

      await expect(
        replayer.replay([danglingRecord, failingRecord]),
      ).rejects.toThrow('replay failed');

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'user_message_chunk',
        'tool_call_update',
      ]);
      expect(updates[2]).toMatchObject({
        toolCallId: 'call-missing',
        status: 'failed',
      });
    });

    it('should throw dangling errors and continue failing later dangling calls', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-a',
                name: 'read_file',
                args: { path: 'a.ts' },
              },
            },
            {
              functionCall: {
                id: 'call-b',
                name: 'read_file',
                args: { path: 'b.ts' },
              },
            },
          ],
        },
      };
      sendUpdateSpy.mockImplementation(
        async (update: Record<string, unknown>) => {
          if (
            update['sessionUpdate'] === 'tool_call_update' &&
            update['toolCallId'] === 'call-a'
          ) {
            throw new Error('first synthetic failure failed');
          }
        },
      );

      await expect(replayer.replay([record])).rejects.toThrow(
        'first synthetic failure failed',
      );

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call',
        'tool_call_update',
        'tool_call_update',
      ]);
      expect(updates[2]).toMatchObject({
        toolCallId: 'call-a',
        status: 'failed',
      });
      expect(updates[3]).toMatchObject({
        toolCallId: 'call-b',
        status: 'failed',
      });
    });

    it('should aggregate replay and dangling cleanup errors', async () => {
      const danglingRecord: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-missing',
                name: 'run_shell_command',
                args: { command: 'sleep 10' },
              },
            },
          ],
        },
      };
      const failingRecord = createUserRecord('this send fails');
      sendUpdateSpy.mockImplementation(
        async (update: Record<string, unknown>) => {
          if (update['sessionUpdate'] === 'user_message_chunk') {
            throw new Error('replay failed');
          }
          if (update['sessionUpdate'] === 'tool_call_update') {
            throw new Error('dangling cleanup failed');
          }
        },
      );

      let caughtError: unknown;
      try {
        await replayer.replay([danglingRecord, failingRecord]);
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(AggregateError);
      expect((caughtError as AggregateError).message).toBe(
        'Replay and dangling-cleanup both failed',
      );
      expect(
        (caughtError as AggregateError).errors.map((error) =>
          error instanceof Error ? error.message : String(error),
        ),
      ).toEqual(['replay failed', 'dangling cleanup failed']);
    });

    it('should not fail function calls that have matching tool results', async () => {
      const records: ChatRecord[] = [
        {
          ...createAssistantRecord(''),
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-123',
                  name: 'read_file',
                  args: { path: 'test.ts' },
                },
              },
            ],
          },
        },
        createToolResultRecord('read_file', 'File contents here'),
      ];

      await replayer.replay(records);

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call_update',
      ]);
      expect(updates[1]).toMatchObject({
        toolCallId: 'call-123',
        status: 'completed',
      });
    });

    it('should only fail dangling calls when matched and dangling calls are mixed', async () => {
      const records: ChatRecord[] = [
        {
          ...createAssistantRecord(''),
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-123',
                  name: 'read_file',
                  args: { path: 'test.ts' },
                },
              },
              {
                functionCall: {
                  id: 'call-missing',
                  name: 'run_shell_command',
                  args: { command: 'sleep 10' },
                },
              },
            ],
          },
        },
        createToolResultRecord('read_file', 'File contents here'),
      ];

      await replayer.replay(records);

      const updates = sentUpdates();
      expect(updates.map((update) => update['sessionUpdate'])).toEqual([
        'tool_call',
        'tool_call',
        'tool_call_update',
        'tool_call_update',
      ]);
      expect(updates[2]).toMatchObject({
        toolCallId: 'call-123',
        status: 'completed',
      });
      expect(updates[3]).toMatchObject({
        toolCallId: 'call-missing',
        status: 'failed',
      });
    });

    it('should not track skipped TodoWrite starts as dangling tool calls', async () => {
      const record: ChatRecord = {
        ...createAssistantRecord(''),
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'todo-call',
                name: 'todo_write',
                args: { todos: [] },
              },
            },
          ],
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });
  });

  describe('tool result replay', () => {
    it('should emit tool_call_update for tool result records', async () => {
      const record = createToolResultRecord('read_file', 'File contents here');
      const records = [record];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-123',
        status: 'completed',
        content: [
          {
            type: 'content',
            // Content comes from functionResponse.response (stringified)
            content: { type: 'text', text: '{"result":"ok"}' },
          },
        ],
        // resultDisplay is included as rawOutput
        rawOutput: 'File contents here',
        _meta: replayMeta(record, {
          toolName: 'read_file',
          // #4175 F4 prereq — provenance stamped on update events too.
          provenance: 'builtin',
        }),
      });
    });

    it('preserves vision bridge disclosures on replay', async () => {
      const resultDisplay = {
        type: 'vision_bridge_notice' as const,
        summary: 'Transcribed PDF pages 1-2',
        notice: 'Converted 2 images via qwen3-vl-plus.',
      };
      const record = createToolResultRecord('read_file', resultDisplay);

      await replayer.replay([record]);

      expect(sentUpdates()[0]).toMatchObject({
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: `${resultDisplay.summary}\n${resultDisplay.notice}`,
            },
          },
          {
            type: 'content',
            content: { type: 'text', text: '{"result":"ok"}' },
          },
        ],
      });
    });

    it('should replay structured artifacts persisted by the recorder', async () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'qwen-history-replay-'));
      const sessionId = 'recorded-session';
      const artifacts = [
        {
          kind: 'link' as const,
          title: 'Replay artifact',
          url: 'https://example.com/replayed',
        },
      ];
      try {
        const recorder = new ChatRecordingService(
          {
            getSessionId: () => sessionId,
            getProjectRoot: () => projectDir,
            getCliVersion: () => '1.0.0',
            getResumedSessionData: () => undefined,
            storage: { getProjectDir: () => projectDir },
          } as unknown as Config,
          undefined,
          false,
        );
        const responseParts = [
          {
            functionResponse: {
              name: 'read_file',
              response: { result: 'ok' },
            },
          },
        ];
        recorder.recordToolResult(responseParts, {
          callId: 'call-123',
          status: 'success',
          resultDisplay: 'File contents here',
          responseParts,
          persistedOutputFiles: ['/private/tool-result.txt'],
          artifacts,
        });
        await recorder.flush();

        const jsonl = readFileSync(
          join(projectDir, 'chats', `${sessionId}.jsonl`),
          'utf8',
        );
        expect(jsonl).not.toContain('/private/tool-result.txt');
        const storedRecord = JSON.parse(jsonl.trim()) as ChatRecord;
        expect(storedRecord.toolCallResult?.artifacts).toEqual(artifacts);

        await replayer.replay([storedRecord]);

        expect(sentUpdates()[0]).toMatchObject({
          _meta: {
            artifacts,
          },
        });
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    it('should emit failed status for tool results with errors', async () => {
      const records = [createToolResultRecord('failing_tool', undefined, true)];

      await replayer.replay(records);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          status: 'failed',
        }),
      );
    });

    it('should preserve a stored error status without an error object', async () => {
      const record = createToolResultRecord('run_shell_command');
      record.toolCallResult!.status = 'error';

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          status: 'failed',
        }),
      );
    });

    it('should emit plan update for TodoWriteTool results', async () => {
      const todoDisplay: TodoResultDisplay = {
        type: 'todo_list',
        planId: 'plan-1',
        todos: [
          { id: '1', content: 'Task 1', status: 'pending' },
          {
            id: '2',
            content: 'Task 2',
            status: 'completed',
            blockedBy: ['1'],
          },
        ],
      };
      const record = createToolResultRecord('todo_write', todoDisplay);
      // Override the function response name
      record.message = {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'todo_write',
              response: { result: 'ok' },
            },
          },
        ],
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Task 1',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: '1' } },
          },
          {
            content: 'Task 2',
            priority: 'medium',
            status: 'completed',
            _meta: { qwenTodo: { id: '2', blockedBy: ['1'] } },
          },
        ],
        _meta: {
          ...replayMeta(record, {
            stats: {
              promptTokens: 0,
              cachedTokens: 0,
              candidateTokens: 0,
              apiTimeMs: 0,
            },
          }),
          qwenTranscript: {
            sourceRecordIds: [record.uuid],
            planToolCallId: 'call-123',
          },
          qwenTodoPlan: { id: 'plan-1' },
        },
      });
    });

    it('should synthesize a stable callId when a tool result has no callId', async () => {
      const record: ChatRecord = {
        ...createToolResultRecord('test_tool'),
        uuid: 'fallback-uuid',
        toolCallResult: {
          callId: undefined as unknown as string,
          responseParts: [],
          resultDisplay: 'Result',
          error: undefined,
          errorType: undefined,
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId: 'qwen-replay-tool:fallback-uuid:result',
        }),
      );
    });

    it('should use functionResponse id as callId when toolCallResult.callId is missing', async () => {
      const record: ChatRecord = {
        ...createToolResultRecord('test_tool'),
        uuid: 'fallback-uuid',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'response-call-id',
                name: 'test_tool',
                response: { result: 'ok' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: undefined as unknown as string,
          responseParts: [],
          resultDisplay: 'Result',
          error: undefined,
          errorType: undefined,
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCallId: 'response-call-id',
        }),
      );
    });
  });

  describe('system records', () => {
    it('should skip system records', async () => {
      const systemRecord: ChatRecord = {
        uuid: 'system-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'chat_compression',
        cwd: '/test',
        version: '1.0.0',
      };

      await replayer.replay([systemRecord]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('skips session_model system records', async () => {
      const systemRecord: ChatRecord = {
        uuid: 'system-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'session_model',
        cwd: '/test',
        version: '1.0.0',
        systemPayload: { modelId: 'qwen3-coder-plus', authType: 'openai' },
      };

      await replayer.replay([systemRecord]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('skips session_approval_mode system records', async () => {
      const systemRecord: ChatRecord = {
        uuid: 'system-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'session_approval_mode',
        cwd: '/test',
        version: '1.0.0',
        systemPayload: { mode: ApprovalMode.YOLO },
      };

      await replayer.replay([systemRecord]);

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('preserves slash-command provenance when replaying results', async () => {
      const systemRecord: ChatRecord = {
        uuid: 'system-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'slash_command',
        cwd: '/test',
        version: '1.0.0',
        systemPayload: {
          phase: 'result',
          rawCommand: '/compress-fast',
          outputHistoryItems: [
            { type: 'assistant', text: 'Context compressed.' },
          ],
        },
      };

      await replayer.replay([systemRecord]);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Context compressed.' },
        _meta: replayTextMeta(systemRecord, 0, {
          source: 'slash_command',
        }),
      });
    });
  });

  describe('goal card replay', () => {
    const goalRecord = (
      ...outputHistoryItems: Array<Record<string, unknown>>
    ): ChatRecord =>
      ({
        uuid: 'goal-uuid',
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'slash_command',
        cwd: '/test',
        version: '1.0.0',
        systemPayload: {
          phase: 'result',
          rawCommand: '/goal',
          outputHistoryItems,
        },
      }) as unknown as ChatRecord;

    const goalStatuses = () =>
      sentUpdates()
        .map((u) => u['_meta'] as Record<string, unknown> | undefined)
        .map((meta) => meta?.['goalStatus'])
        .filter(Boolean);

    it('re-emits a persisted goal card as _meta.goalStatus, without the type field', async () => {
      await replayer.replay([
        goalRecord({
          type: 'goal_status',
          kind: 'set',
          condition: 'ship it',
          setAt: 1234,
        }),
      ]);

      expect(goalStatuses()).toEqual([
        { kind: 'set', condition: 'ship it', setAt: 1234 },
      ]);
    });

    it('re-emits terminal goal cards', async () => {
      await replayer.replay([
        goalRecord({
          type: 'goal_status',
          kind: 'achieved',
          condition: 'ship it',
          iterations: 3,
          durationMs: 900,
          lastReason: 'tests pass',
        }),
      ]);

      expect(goalStatuses()).toEqual([
        {
          kind: 'achieved',
          condition: 'ship it',
          iterations: 3,
          durationMs: 900,
          lastReason: 'tests pass',
        },
      ]);
    });

    it('skips per-iteration checking cards so a long TUI goal loop does not flood replay', async () => {
      await replayer.replay([
        goalRecord({ type: 'goal_status', kind: 'set', condition: 'ship it' }),
        goalRecord({
          type: 'goal_status',
          kind: 'checking',
          condition: 'ship it',
          iterations: 1,
        }),
        goalRecord({
          type: 'goal_status',
          kind: 'checking',
          condition: 'ship it',
          iterations: 2,
        }),
      ]);

      expect(goalStatuses()).toEqual([{ kind: 'set', condition: 'ship it' }]);
    });

    it('refuses to replay a goal card whose condition is empty', async () => {
      // A transcript is a file: a corrupted or hand-edited condition would
      // otherwise ride out to every client inside `_meta.goalStatus`.
      await replayer.replay([
        goalRecord({ type: 'goal_status', kind: 'set', condition: '' }),
      ]);

      expect(goalStatuses()).toEqual([]);
      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('replays a goal card far longer than the old 4,000-char cap', async () => {
      // `/goal` accepts any length (#6665); dropping the card here would hide a
      // running goal from every client.
      const condition = 'x'.repeat(10_000);
      await replayer.replay([
        goalRecord({ type: 'goal_status', kind: 'set', condition }),
      ]);

      expect(goalStatuses()).toEqual([{ kind: 'set', condition }]);
    });

    it('does not fall through to the plain-text path for goal cards', async () => {
      await replayer.replay([
        goalRecord({ type: 'goal_status', kind: 'set', condition: 'ship it' }),
      ]);

      expect(sentUpdates()).toHaveLength(1);
      expect(sentUpdates()[0]['content']).toEqual({ type: 'text', text: '' });
    });

    it('still replays non-goal output items as agent text', async () => {
      await replayer.replay([
        goalRecord(
          { type: 'goal_status', kind: 'set', condition: 'ship it' },
          { type: 'assistant', text: 'hello' },
        ),
      ]);

      const texts = sentUpdates()
        .map((u) => (u['content'] as Record<string, unknown>)?.['text'])
        .filter(Boolean);
      expect(texts).toEqual(['hello']);
      expect(goalStatuses()).toHaveLength(1);
    });

    it('survives a broken stderr instead of abandoning the transcript', async () => {
      // The empty-condition card writes a diagnostic. `process.stderr.write`
      // throws on EPIPE (`qwen … | head`, or a daemon whose stderr reader went
      // away), and a raw `writeStderrLine` would take that throw out through the
      // item loop and the record loop, aborting the whole replay: the user loses
      // their transcript because we failed to *complain* about one bad card.
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => {
          throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        });

      const record = goalRecord();
      (
        record as unknown as { systemPayload: Record<string, unknown> }
      ).systemPayload['outputHistoryItems'] = [
        // Trips the diagnostic...
        { type: 'goal_status', kind: 'set', condition: '' },
        // ...and this must still be replayed afterwards.
        { type: 'goal_status', kind: 'set', condition: 'ship it' },
        { type: 'assistant', text: 'hello' },
      ];

      await expect(replayer.replay([record])).resolves.toBeUndefined();

      expect(stderr).toHaveBeenCalled();
      expect(goalStatuses()).toEqual([{ kind: 'set', condition: 'ship it' }]);
      const texts = sentUpdates()
        .map((u) => (u['content'] as Record<string, unknown>)?.['text'])
        .filter(Boolean);
      expect(texts).toEqual(['hello']);

      stderr.mockRestore();
    });

    it('survives a slash_command record whose outputHistoryItems is not an array', async () => {
      const record = goalRecord();
      (
        record as unknown as { systemPayload: Record<string, unknown> }
      ).systemPayload['outputHistoryItems'] = {
        type: 'goal_status',
        kind: 'set',
        condition: 'ship it',
      };

      await expect(replayer.replay([record])).resolves.toBeUndefined();
      expect(goalStatuses()).toEqual([]);
    });

    it('survives null entries and still replays the valid cards after them', async () => {
      const record = goalRecord();
      (
        record as unknown as { systemPayload: Record<string, unknown> }
      ).systemPayload['outputHistoryItems'] = [
        null,
        'not an object',
        { type: 'goal_status', kind: 'set', condition: 'ship it' },
      ];

      await expect(replayer.replay([record])).resolves.toBeUndefined();
      expect(goalStatuses()).toEqual([{ kind: 'set', condition: 'ship it' }]);
    });
  });

  describe('mixed record types', () => {
    it('should handle a complete conversation replay', async () => {
      const records: ChatRecord[] = [
        createUserRecord('Read the file test.ts'),
        {
          ...createAssistantRecord(''),
          message: {
            role: 'model',
            parts: [
              { text: "I'll read that file for you.", thought: true },
              {
                functionCall: {
                  id: 'call-123',
                  name: 'read_file',
                  args: { path: 'test.ts' },
                },
              },
            ],
          },
        },
        createToolResultRecord('read_file', 'export const x = 1;'),
        createAssistantRecord('The file contains a simple export.'),
      ];

      await replayer.replay(records);

      // Verify order and types of updates
      const updateTypes = sendUpdateSpy.mock.calls.map(
        (call: unknown[]) =>
          (call[0] as { sessionUpdate: string }).sessionUpdate,
      );
      expect(updateTypes).toEqual([
        'user_message_chunk',
        'agent_thought_chunk',
        'tool_call',
        'tool_call_update',
        'agent_message_chunk',
      ]);
    });
  });

  describe('usage metadata replay', () => {
    it('should emit usage metadata after assistant message content', async () => {
      const record: ChatRecord = {
        uuid: 'assistant-uuid',
        parentUuid: 'user-uuid',
        sessionId: 'test-session',
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: '/test',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [{ text: 'Hello!' }],
        },
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 50,
          totalTokenCount: 150,
        },
      };

      await replayer.replay([record]);

      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(1, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hello!' },
        _meta: replayTextMeta(record),
      });
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(2, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          timestamp: toEpochMs(record.timestamp),
          qwenTranscript: { sourceRecordIds: [record.uuid] },
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            totalTokens: 150,
          },
        },
      });
    });
  });

  describe('history gaps', () => {
    const userRec = (uuid: string, text: string): ChatRecord =>
      ({
        uuid,
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: '2026-07-05T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
        cwd: '/tmp',
        version: '0',
      }) as unknown as ChatRecord;

    it('emits a history-gap notice before the gap child record', async () => {
      const records = [
        userRec('old', 'older turn'),
        userRec('new', 'newer turn'),
      ];
      const gaps: HistoryGap[] = [
        { childUuid: 'new', missingParentUuid: 'gone' },
      ];

      await replayer.replay(records, gaps);

      const texts = sentUpdates().map((u) => {
        const content = u['content'] as { text?: string } | undefined;
        return content?.text ?? '';
      });
      const gapIdx = texts.findIndex((t) => t.includes('History gap'));
      const newIdx = texts.findIndex((t) => t.includes('newer turn'));
      expect(gapIdx).toBeGreaterThanOrEqual(0);
      expect(newIdx).toBeGreaterThan(gapIdx);
    });

    it('emits no gap notice when there are no gaps', async () => {
      await replayer.replay([userRec('a', 'a turn')]);
      const hasGap = sentUpdates().some((u) => {
        const content = u['content'] as { text?: string } | undefined;
        return (content?.text ?? '').includes('History gap');
      });
      expect(hasGap).toBe(false);
    });
  });

  describe('qwen.session.recordId stamping', () => {
    it('should stamp persisted updates with activeRecordId for user messages', async () => {
      const userRecord = createUserRecord('Hello');
      await replayer.replay([userRecord]);

      expect(setActiveRecordIdSpy).toHaveBeenCalledWith(
        userRecord.uuid,
        userRecord.timestamp,
      );
    });

    it('should stamp persisted updates with activeRecordId for assistant messages', async () => {
      const assistantRecord = createAssistantRecord('Hi there');
      await replayer.replay([assistantRecord]);

      expect(setActiveRecordIdSpy).toHaveBeenCalledWith(
        assistantRecord.uuid,
        assistantRecord.timestamp,
      );
    });
  });
});

describe('collectHistoryReplayUpdates restore skip', () => {
  const AUQ_ARGS = {
    questions: [
      {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'Polling', description: 'Poll the API' },
          { label: 'Webhook', description: 'Use a webhook' },
        ],
      },
    ],
  };

  const danglingRecord = (): ChatRecord => ({
    uuid: 'assistant-auq',
    parentUuid: 'user-uuid',
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'assistant',
    cwd: '/test',
    version: '1.0.0',
    message: {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-auq',
            name: 'ask_user_question',
            args: AUQ_ARGS,
          },
        },
      ],
    },
  });

  it('skips finalize from the transcript tail when chat is not initialized', async () => {
    const config = {
      getRestoreAskUserQuestion: () => true,
      getLlmClient: () => ({ isInitialized: () => false }),
    } as unknown as Config;

    const replay = await collectHistoryReplayUpdates({
      sessionId: 'test-session',
      config,
      records: [danglingRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
    });

    expect(replay.updates.map((update) => update.sessionUpdate)).toEqual([
      'tool_call',
    ]);
  });

  it('finalizes when restore skip is suppressed', async () => {
    const config = {
      getRestoreAskUserQuestion: () => true,
      getLlmClient: () => ({ isInitialized: () => false }),
    } as unknown as Config;

    const replay = await collectHistoryReplayUpdates({
      sessionId: 'test-session',
      config,
      records: [danglingRecord()],
      cumulativeUsage: createReplayCumulativeUsage(),
      suppressRestoreAskUserQuestion: true,
    });

    expect(replay.updates.map((update) => update.sessionUpdate)).toEqual([
      'tool_call',
      'tool_call_update',
    ]);
  });
});

describe('HistoryReplayer timing frames', () => {
  const SESSION_ID = 'timing-session';
  const TIMESTAMP = '2026-07-14T00:00:06.544Z';

  function telemetryRecord(): ChatRecord {
    return {
      uuid: 'telemetry-record',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: TIMESTAMP,
      type: 'system',
      subtype: 'ui_telemetry',
      cwd: '/workspace',
      version: '1.0.0',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': TIMESTAMP,
          response_id: 'chatcmpl-abc',
          model: 'qwen3.8-max',
          duration_ms: 6544,
          ttft_ms: 2344,
          prompt_id: `${SESSION_ID}########0`,
        },
      },
    } as unknown as ChatRecord;
  }

  function timingsFrom(updates: Array<Record<string, unknown>>) {
    return updates
      .map(
        (update) =>
          (update as { _meta?: { timing?: Record<string, unknown> } })._meta
            ?.timing,
      )
      .filter(Boolean);
  }

  function makeReplayer() {
    const sent: Array<Record<string, unknown>> = [];
    const context = {
      sessionId: SESSION_ID,
      config: {
        getToolRegistry: () => ({ getTool: vi.fn().mockReturnValue(null) }),
      } as unknown as Config,
      sendUpdate: vi.fn(async (update: Record<string, unknown>) => {
        sent.push(update);
      }),
      setActiveRecordId: vi.fn(),
    } as unknown as SessionContext;
    return { replayer: new HistoryReplayer(context), sent };
  }

  it('emits a timing frame when a page opts in', async () => {
    const { replayer, sent } = makeReplayer();

    await replayer.replayPage([telemetryRecord()], { includeTiming: true });

    expect(timingsFrom(sent)).toEqual([
      {
        kind: 'request',
        status: 'ok',
        durationMs: 6544,
        ttftMs: 2344,
        startedAt: Date.parse(TIMESTAMP) - 6544,
        responseId: 'chatcmpl-abc',
        promptId: `${SESSION_ID}########0`,
        model: 'qwen3.8-max',
      },
    ]);
  });

  it('emits nothing for a page that does not opt in', async () => {
    const { replayer, sent } = makeReplayer();

    await replayer.replayPage([telemetryRecord()]);

    expect(sent).toEqual([]);
  });

  it('emits nothing on the bulk replay path', async () => {
    // The bulk path runs against a fixed update cap, so timing stays off
    // there even though the same records flow through it.
    const { replayer, sent } = makeReplayer();

    await replayer.replay([telemetryRecord()]);

    expect(sent).toEqual([]);
  });

  it('leaves the bulk path update count unchanged by telemetry records', async () => {
    const assistant = {
      uuid: 'assistant-record',
      parentUuid: 'telemetry-record',
      sessionId: SESSION_ID,
      timestamp: TIMESTAMP,
      type: 'assistant',
      cwd: '/workspace',
      version: '1.0.0',
      message: { role: 'model', parts: [{ text: 'answer' }] },
    } as unknown as ChatRecord;

    const withTelemetry = makeReplayer();
    await withTelemetry.replayer.replay([telemetryRecord(), assistant]);
    const withoutTelemetry = makeReplayer();
    await withoutTelemetry.replayer.replay([assistant]);

    expect(withTelemetry.sent).toEqual(withoutTelemetry.sent);
  });
});
