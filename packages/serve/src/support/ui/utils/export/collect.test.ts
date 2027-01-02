/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type {
  ChatRecord,
  Config,
  GoalRecord,
  GoalStateCause,
} from '@qwen-code/qwen-code-core';
import { CompressionStatus } from '@qwen-code/qwen-code-core';
import { collectSessionData, SessionMetadataAccumulator } from './collect.js';
import { toJson } from './formatters/json.js';
import { toJsonl } from './formatters/jsonl.js';
import { toMarkdown } from './formatters/markdown.js';
import type { ExportConfig, ExportMetadata } from './types.js';

describe('collectSessionData', () => {
  const config = {
    getToolRegistry: vi.fn().mockReturnValue({
      getTool: vi.fn().mockReturnValue(null),
    }),
  } as unknown as Config;

  it('keeps nested writes out of direct-call file statistics', async () => {
    const base = {
      sessionId: 'session-1',
      timestamp: '2026-08-16T00:00:00.000Z',
      cwd: '/workspace',
      version: 'test',
    };
    const records: ChatRecord[] = [
      {
        ...base,
        uuid: 'calls',
        parentUuid: null,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'direct',
                name: 'write_file',
                args: { file_path: '/workspace/direct.txt' },
              },
            },
          ],
        },
      },
      ...['nested-1', 'nested-2', 'direct'].map(
        (id, index): ChatRecord => ({
          ...base,
          uuid: id,
          parentUuid: index === 0 ? 'calls' : `nested-${index}`,
          type: 'tool_result',
          ...(id !== 'direct'
            ? { subtype: 'code_mode_tool_result' as const }
            : {}),
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id,
                  name: 'write_file',
                  response: { output: 'written' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: id,
            resultDisplay: {
              fileName: `${id}.txt`,
              fileDiff: '@@ -0,0 +1,2 @@\n+one\n+two',
              originalContent: null,
              newContent: 'one\ntwo',
            },
          },
        }),
      ),
    ];
    const data = await collectSessionData(
      {
        sessionId: base.sessionId,
        startTime: base.timestamp,
        messages: records,
      },
      config,
    );
    expect(data.metadata).toMatchObject({
      filesWritten: 1,
      linesAdded: 2,
      linesRemoved: 0,
      uniqueFiles: ['/workspace/direct.txt'],
    });
  });

  it('keeps oversized canonical tool results lossless in offline export', async () => {
    const source = `head-${'x'.repeat(499_999)}-tail`;
    const records: ChatRecord[] = [
      {
        uuid: 'assistant-large',
        parentUuid: null,
        sessionId: 'session-large',
        timestamp: '2026-08-03T00:00:00.000Z',
        type: 'assistant',
        cwd: '/workspace',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-large',
                name: 'read_file',
                args: { path: '/workspace/large.txt' },
              },
            },
          ],
        },
      },
      {
        uuid: 'tool-large',
        parentUuid: 'assistant-large',
        sessionId: 'session-large',
        timestamp: '2026-08-03T00:00:01.000Z',
        type: 'tool_result',
        cwd: '/workspace',
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-large',
                name: 'read_file',
                response: { output: source },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'call-large',
          responseParts: [],
          resultDisplay: source,
        },
      },
    ];

    const data = await collectSessionData(
      {
        sessionId: 'session-large',
        startTime: '2026-08-03T00:00:00.000Z',
        messages: records,
      },
      config,
    );
    const toolCall = data.messages.find(
      (message) => message.type === 'tool_call',
    );
    const exportedText = (
      toolCall?.toolCall?.content?.[0] as
        | { content?: { text?: string } }
        | undefined
    )?.content?.text;

    expect(exportedText?.length).toBe(source.length);
    expect(
      createHash('sha256')
        .update(exportedText ?? '')
        .digest('hex'),
    ).toBe(createHash('sha256').update(source).digest('hex'));
  });

  it('skips line-count fallback for truncated saved-session previews', async () => {
    const records: ChatRecord[] = [
      {
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: 'session-1',
        timestamp: '2025-01-01T00:00:00.000Z',
        type: 'assistant',
        cwd: '',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'edit_file',
                args: { file_path: '/test/file.ts' },
              },
            },
          ],
        },
      },
      {
        uuid: 'tool-1',
        parentUuid: 'assistant-1',
        sessionId: 'session-1',
        timestamp: '2025-01-01T00:00:01.000Z',
        type: 'tool_result',
        cwd: '',
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'edit_file',
                response: { output: 'ok' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: {
            fileName: 'file.ts',
            fileDiff:
              '--- file.ts\n+++ file.ts\n@@ -1,2 +1,2 @@\n-old\n-preview\n+new\n+preview',
            originalContent: 'old\npreview',
            newContent: 'new\npreview',
            truncatedForSession: true,
          },
        },
      },
    ];

    const data = await collectSessionData(
      {
        sessionId: 'session-1',
        startTime: '2025-01-01T00:00:00.000Z',
        messages: records,
      },
      config,
    );

    expect(data.metadata?.filesWritten).toBe(1);
    expect(data.metadata?.uniqueFiles).toEqual(['/test/file.ts']);
    expect(data.metadata?.linesAdded).toBe(0);
    expect(data.metadata?.linesRemoved).toBe(0);
  });

  it('accepts the minimal daemon export config shape', async () => {
    const minimalConfig: ExportConfig = {
      getChannel: () => 'web-shell',
    };

    const data = await collectSessionData(
      {
        sessionId: 'session-minimal',
        startTime: '2025-01-01T00:00:00.000Z',
        messages: [
          {
            uuid: 'user-1',
            parentUuid: null,
            sessionId: 'session-minimal',
            timestamp: '2025-01-01T00:00:00.000Z',
            type: 'user',
            cwd: '',
            version: '1.0.0',
            message: {
              role: 'user',
              parts: [{ text: 'hello' }],
            },
          },
        ],
      },
      minimalConfig,
    );

    expect(data.metadata?.channel).toBe('web-shell');
    expect(data.messages[0]?.message?.parts?.[0]?.text).toBe('hello');
  });

  // The batch export and the daemon's streaming export must agree.
  describe.each<
    [string, (messages: ChatRecord[]) => Promise<ExportMetadata | undefined>]
  >([
    [
      'batch',
      async (messages) =>
        (
          await collectSessionData(
            {
              sessionId: 'session-usage',
              startTime: '2025-01-01T00:00:00.000Z',
              messages,
            },
            { getChannel: () => 'cli' },
          )
        ).metadata,
    ],
    [
      'streaming',
      async (messages) => {
        const accumulator = new SessionMetadataAccumulator(
          'session-usage',
          '2025-01-01T00:00:00.000Z',
          { getChannel: () => 'cli' },
        );
        for (const message of messages) accumulator.add(message);
        return accumulator.finish();
      },
    ],
  ])('context usage (%s export)', (_name, exportUsage) => {
    const reply = (
      uuid: string,
      usageMetadata: Record<string, number>,
      contextWindowSize?: number,
    ): ChatRecord =>
      ({
        uuid,
        parentUuid: null,
        sessionId: 'session-usage',
        timestamp: '2025-01-01T00:00:00.000Z',
        type: 'assistant',
        cwd: '',
        version: '1.0.0',
        message: { role: 'model', parts: [{ text: 'done' }] },
        usageMetadata,
        ...(contextWindowSize !== undefined ? { contextWindowSize } : {}),
      }) as ChatRecord;

    const compression = (newTokenCount: number): ChatRecord =>
      ({
        uuid: 'compression',
        parentUuid: null,
        sessionId: 'session-usage',
        timestamp: '2025-01-01T00:00:00.000Z',
        type: 'system',
        subtype: 'chat_compression',
        cwd: '',
        version: '1.0.0',
        systemPayload: {
          info: {
            originalTokenCount: 180_000,
            newTokenCount,
            compressionStatus: CompressionStatus.COMPRESSED,
          },
          compressedHistory: [],
        },
      }) as ChatRecord;

    it('measures it by the prompt size, not the turn total', async () => {
      const metadata = await exportUsage([
        reply(
          'a1',
          {
            promptTokenCount: 50_000,
            candidatesTokenCount: 30_000,
            totalTokenCount: 80_000,
          },
          100_000,
        ),
      ]);

      expect(metadata?.contextUsagePercent).toBe(50);
      expect(metadata?.totalTokens).toBe(80_000);
    });

    it('falls back to the turn total when the prompt size is missing', async () => {
      const metadata = await exportUsage([
        reply('a1', { totalTokenCount: 80_000 }, 100_000),
      ]);

      expect(metadata?.contextUsagePercent).toBe(80);
    });

    it('falls back to the turn total when the prompt size was recorded as 0', async () => {
      const metadata = await exportUsage([
        reply('a1', { promptTokenCount: 0, totalTokenCount: 80_000 }, 100_000),
      ]);

      expect(metadata?.contextUsagePercent).toBe(80);
    });

    it('uses the last reply and sums every reply into the total', async () => {
      const metadata = await exportUsage([
        reply(
          'a1',
          { promptTokenCount: 40_000, totalTokenCount: 45_000 },
          100_000,
        ),
        reply(
          'a2',
          { promptTokenCount: 87_000, totalTokenCount: 96_000 },
          100_000,
        ),
      ]);

      expect(metadata?.contextUsagePercent).toBe(87);
      expect(metadata?.totalTokens).toBe(141_000);
    });

    it('keeps the last reading when a later reply reports no usage', async () => {
      const metadata = await exportUsage([
        reply(
          'a1',
          { promptTokenCount: 50_000, totalTokenCount: 60_000 },
          100_000,
        ),
        reply('a2', { promptTokenCount: 0, totalTokenCount: 0 }, 100_000),
      ]);

      expect(metadata?.contextUsagePercent).toBe(50);
    });

    it('keeps the last reading when a later reply has no window', async () => {
      const metadata = await exportUsage([
        reply(
          'a1',
          { promptTokenCount: 50_000, totalTokenCount: 60_000 },
          100_000,
        ),
        reply('a2', { promptTokenCount: 90_000, totalTokenCount: 95_000 }),
      ]);

      expect(metadata?.contextUsagePercent).toBe(50);
      expect(metadata?.contextWindowSize).toBe(100_000);
    });

    it('uses the compressed size after a compression', async () => {
      const metadata = await exportUsage([
        reply(
          'a1',
          { promptTokenCount: 180_000, totalTokenCount: 185_000 },
          200_000,
        ),
        compression(30_000),
      ]);

      expect(metadata?.contextUsagePercent).toBe(15);
      expect(metadata?.contextWindowSize).toBe(200_000);
      // The compressed size changes the context reading, not the total spent.
      expect(metadata?.totalTokens).toBe(185_000);
    });

    it('keeps the last reading when a compression reports no size', async () => {
      const metadata = await exportUsage([
        reply(
          'a1',
          { promptTokenCount: 50_000, totalTokenCount: 60_000 },
          100_000,
        ),
        compression(0),
        compression(Number.NaN),
      ]);

      expect(metadata?.contextUsagePercent).toBe(50);
    });

    it('uses the next reply after a compression', async () => {
      const metadata = await exportUsage([
        reply(
          'a1',
          { promptTokenCount: 180_000, totalTokenCount: 185_000 },
          200_000,
        ),
        compression(30_000),
        reply(
          'a2',
          { promptTokenCount: 150_000, totalTokenCount: 152_000 },
          200_000,
        ),
      ]);

      expect(metadata?.contextUsagePercent).toBe(75);
    });
  });

  it('exports a session whose transcript ends on an active goal', async () => {
    // The daemon export config is a Proxy that throws on any method it does not
    // implement, and it implements none of the /goal trust gates. Anything the
    // replayer asks of `config` beyond that shape takes the whole export down.
    const minimalConfig: ExportConfig = { getChannel: () => 'daemon' };

    const data = await collectSessionData(
      {
        sessionId: 'session-goal',
        startTime: '2025-01-01T00:00:00.000Z',
        messages: [
          {
            uuid: 'goal-1',
            parentUuid: null,
            sessionId: 'session-goal',
            timestamp: '2025-01-01T00:00:00.000Z',
            type: 'system',
            subtype: 'slash_command',
            cwd: '',
            version: '1.0.0',
            systemPayload: {
              phase: 'result',
              rawCommand: '/goal',
              outputHistoryItems: [
                { type: 'goal_status', kind: 'set', condition: 'ship it' },
              ],
            },
          } as unknown as ChatRecord,
        ],
      },
      minimalConfig,
    );

    expect(data.metadata?.channel).toBe('daemon');
  });

  describe('goal_state records', () => {
    const GOAL: GoalRecord = {
      goalId: 'goal-1',
      revision: 1,
      objective: 'ship it',
      status: 'active',
      evidenceCursor: { recordId: 'user-1' },
      turnCount: 0,
      activeTimeMs: 0,
      tokensUsed: 0,
      createdAt: 100,
      updatedAt: 100,
    };

    function base(uuid: string, second: number) {
      return {
        uuid,
        parentUuid: null,
        sessionId: 'session-goal-state',
        timestamp: `2026-09-17T00:00:0${second}.000Z`,
        cwd: '',
        version: '1.0.0',
      };
    }

    function goalState(
      uuid: string,
      second: number,
      cause: GoalStateCause,
      goal: GoalRecord | null,
    ): ChatRecord {
      return {
        ...base(uuid, second),
        type: 'system',
        subtype: 'goal_state',
        systemPayload: {
          v: 2,
          cause,
          snapshot: { v: 2, activity: 'idle', goal },
        },
      } as unknown as ChatRecord;
    }

    function text(uuid: string, second: number, type: 'user' | 'assistant') {
      return {
        ...base(uuid, second),
        type,
        message: {
          role: type === 'user' ? 'user' : 'model',
          parts: [{ text: `${type} ${uuid}` }],
        },
      } as unknown as ChatRecord;
    }

    const turned: GoalRecord = { ...GOAL, turnCount: 1, updatedAt: 200 };
    const rejected: GoalRecord = {
      ...turned,
      updatedAt: 300,
      lastReason: 'npm test output is missing',
    };

    it('writes every Goal transition in record order, bookkeeping included', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-goal-state',
          startTime: '2026-09-17T00:00:00.000Z',
          messages: [
            text('user-1', 0, 'user'),
            goalState('goal-create', 1, 'create', GOAL),
            text('assistant-1', 2, 'assistant'),
            goalState('goal-turn', 3, 'turn_finished', turned),
            // Replay hides this one: same snapshot, checkpoint cause.
            goalState('goal-checkpoint', 4, 'checkpoint', turned),
            goalState('goal-reject', 5, 'verifier_reject', rejected),
            text('assistant-2', 6, 'assistant'),
          ],
        },
        config,
      );

      expect(
        data.messages.map((message) => [
          message.type,
          message.goalState?.cause ??
            message.message?.parts?.map((part) => part.text).join(' | '),
        ]),
      ).toEqual([
        // The replayed `/goal …` line joins the user message before it, and
        // the transition it caused follows both.
        ['user', 'user user-1 | /goal ship it'],
        ['system', 'create'],
        ['assistant', 'assistant assistant-1'],
        ['system', 'turn_finished'],
        ['system', 'checkpoint'],
        ['system', 'verifier_reject'],
        ['assistant', 'assistant assistant-2'],
      ]);

      // One uuid, one entry: the text replayed from the transition's own
      // record keeps that record's timestamp but not its uuid, so a record
      // reference in a snapshot resolves to the transition alone.
      const uuids = data.messages.map((message) => message.uuid);
      expect(new Set(uuids).size).toBe(uuids.length);
      expect(data.messages[0]).toMatchObject({
        uuid: 'user-1',
        type: 'user',
        timestamp: '2026-09-17T00:00:01.000Z',
      });
      expect(data.messages[1]).toMatchObject({
        uuid: 'goal-create',
        goalState: { v: 2, cause: 'create' },
      });

      const assistant = data.messages.find((message) =>
        message.message?.parts?.some(
          (part) => part.text === 'assistant assistant-1',
        ),
      );
      expect(assistant).toMatchObject({
        uuid: 'assistant-1',
        timestamp: '2026-09-17T00:00:02.000Z',
      });

      const reject = data.messages.find(
        (message) => message.goalState?.cause === 'verifier_reject',
      );
      expect(reject).toMatchObject({
        uuid: 'goal-reject',
        timestamp: '2026-09-17T00:00:05.000Z',
        message: {
          role: 'system',
          parts: [
            {
              text: 'Goal verifier_reject (active, turn 1): npm test output is missing',
            },
          ],
        },
        goalState: { snapshot: { v: 2, goal: rejected } },
      });
    });

    it('writes a transition that is the last record of the session', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-goal-state',
          startTime: '2026-09-17T00:00:00.000Z',
          messages: [
            text('user-1', 0, 'user'),
            goalState('goal-create', 1, 'create', GOAL),
            goalState('goal-clear', 2, 'clear', null),
          ],
        },
        config,
      );

      expect(data.messages.at(-1)).toMatchObject({
        type: 'system',
        message: { parts: [{ text: 'Goal clear' }] },
        goalState: { cause: 'clear', snapshot: { goal: null } },
      });
      const clearLine = data.messages.find((message) =>
        message.message?.parts?.some((part) => part.text === '/goal clear'),
      );
      expect(clearLine).toMatchObject({
        timestamp: '2026-09-17T00:00:02.000Z',
      });
      expect(clearLine?.uuid).not.toBe('goal-clear');
      const uuids = data.messages.map((message) => message.uuid);
      expect(new Set(uuids).size).toBe(uuids.length);
      const lines = toJsonl(data)
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(
        lines.filter((line) => line.goalState).map((line) => line.uuid),
      ).toEqual(['goal-create', 'goal-clear']);
    });

    it('carries the whole journaled payload, blocked audit included', async () => {
      const audited = goalState('goal-turn', 1, 'turn_finished', turned);
      const blockedAudit = {
        fingerprint: 'external\nregistry is down',
        count: 2,
        turnIds: ['turn-1', 'turn-2'],
      };
      (audited.systemPayload as unknown as Record<string, unknown>)[
        'blockedAudit'
      ] = blockedAudit;

      const data = await collectSessionData(
        {
          sessionId: 'session-goal-state',
          startTime: '2026-09-17T00:00:00.000Z',
          messages: [text('user-1', 0, 'user'), audited],
        },
        config,
      );

      expect(data.messages.at(-1)?.goalState).toEqual({
        v: 2,
        cause: 'turn_finished',
        snapshot: { v: 2, activity: 'idle', goal: turned },
        blockedAudit,
      });
    });

    it('leaves out a goal_state record it cannot parse', async () => {
      const malformed = {
        ...goalState('goal-bad', 1, 'create', GOAL),
        systemPayload: { v: 2, cause: 'create' },
      } as unknown as ChatRecord;

      const data = await collectSessionData(
        {
          sessionId: 'session-goal-state',
          startTime: '2026-09-17T00:00:00.000Z',
          messages: [text('user-1', 0, 'user'), malformed],
        },
        config,
      );

      expect(data.messages.map((message) => message.type)).toEqual(['user']);
    });
  });

  it('keeps every exported message on its source record identity', async () => {
    const records: ChatRecord[] = [
      {
        uuid: 'user-1',
        parentUuid: null,
        sessionId: 'session-identity',
        timestamp: '2026-09-17T15:52:44.524Z',
        type: 'user',
        cwd: '',
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'first question' }] },
      },
      {
        uuid: 'assistant-1',
        parentUuid: 'user-1',
        sessionId: 'session-identity',
        timestamp: '2026-09-17T15:52:48.291Z',
        type: 'assistant',
        cwd: '',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [
            { text: 'thinking about it', thought: true },
            { text: 'first answer' },
          ],
        },
      },
      {
        uuid: 'user-2',
        parentUuid: 'assistant-1',
        sessionId: 'session-identity',
        timestamp: '2026-09-17T15:53:10.000Z',
        type: 'user',
        cwd: '',
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'second question' }] },
      },
      {
        uuid: 'assistant-2',
        parentUuid: 'user-2',
        sessionId: 'session-identity',
        timestamp: '2026-09-17T15:53:14.500Z',
        type: 'assistant',
        cwd: '',
        version: '1.0.0',
        message: { role: 'model', parts: [{ text: 'second answer' }] },
      },
    ];

    const data = await collectSessionData(
      {
        sessionId: 'session-identity',
        startTime: '2026-09-17T15:52:44.524Z',
        messages: records,
      },
      config,
    );

    // Identity is a provenance invariant: a message's uuid/timestamp identify
    // the record it came from. A single record may legitimately yield several
    // messages (its thought and text parts), so uuid is not unique per message.
    expect(
      data.messages.map((message) => [
        message.message?.role,
        message.uuid,
        message.timestamp,
      ]),
    ).toEqual([
      ['user', 'user-1', '2026-09-17T15:52:44.524Z'],
      ['thinking', 'assistant-1', '2026-09-17T15:52:48.291Z'],
      ['assistant', 'assistant-1', '2026-09-17T15:52:48.291Z'],
      ['user', 'user-2', '2026-09-17T15:53:10.000Z'],
      ['assistant', 'assistant-2', '2026-09-17T15:53:14.500Z'],
    ]);
  });

  it('merges the text chunks of one record into a single message', async () => {
    const records: ChatRecord[] = [
      {
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: 'session-chunks',
        timestamp: '2026-09-17T15:52:48.291Z',
        type: 'assistant',
        cwd: '',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [{ text: 'first chunk ' }, { text: 'second chunk' }],
        },
      },
    ];

    const data = await collectSessionData(
      {
        sessionId: 'session-chunks',
        startTime: '2026-09-17T15:52:48.291Z',
        messages: records,
      },
      config,
    );

    expect(data.messages).toHaveLength(1);
    expect(data.messages[0]?.uuid).toBe('assistant-1');
    expect(data.messages[0]?.timestamp).toBe('2026-09-17T15:52:48.291Z');
    expect(
      data.messages[0]?.message?.parts?.map((part) => part.text).join(''),
    ).toBe('first chunk second chunk');
  });

  describe('session agent replies', () => {
    const base = {
      sessionId: 'session-agents',
      cwd: '',
      version: '1.0.0',
    };
    const agentReply = (
      uuid: string,
      parentUuid: string,
      name: string,
      displayText: string,
    ): ChatRecord =>
      ({
        ...base,
        uuid,
        parentUuid,
        timestamp: '2026-10-06T10:00:02.000Z',
        type: 'user',
        subtype: 'agent_message',
        provenance: 'external_agent',
        message: {
          role: 'user',
          parts: [{ text: `<agent_message>${displayText}</agent_message>` }],
        },
        systemPayload: {
          displayText,
          author: { agentId: `id-${name}`, name },
          runId: `run-${uuid}`,
          status: 'completed',
        },
        agentId: `id-${name}`,
        agentName: name,
      }) as unknown as ChatRecord;
    const records: ChatRecord[] = [
      {
        ...base,
        uuid: 'user-1',
        parentUuid: null,
        timestamp: '2026-10-06T10:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Plan the release' }] },
      },
      {
        ...base,
        uuid: 'assistant-1',
        parentUuid: 'user-1',
        timestamp: '2026-10-06T10:00:01.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Main answer.' }] },
      },
      agentReply('agent-1', 'assistant-1', 'claude-B', 'Looks good.'),
      agentReply('agent-2', 'agent-1', 'codex-C', 'One nit.'),
    ];

    it('keeps each agent reply its own message, with its agent as author', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-agents',
          startTime: '2026-10-06T10:00:00.000Z',
          messages: records,
        },
        config,
      );

      expect(
        data.messages.map((message) => [
          message.type,
          message.author?.name,
          message.message?.parts?.map((part) => part.text).join(''),
        ]),
      ).toEqual([
        ['user', undefined, 'Plan the release'],
        ['assistant', undefined, 'Main answer.'],
        ['assistant', 'claude-B', 'Looks good.'],
        ['assistant', 'codex-C', 'One nit.'],
      ]);
    });

    it('prints the agent name in Markdown and carries it in JSON', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-agents',
          startTime: '2026-10-06T10:00:00.000Z',
          messages: records,
        },
        config,
      );

      const markdown = toMarkdown(data);
      expect(markdown).toContain(
        '## Assistant\n\n**claude-B**:\n\nLooks good.',
      );
      expect(markdown).toContain('## Assistant\n\n**codex-C**:\n\nOne nit.');
      expect(markdown).toContain('## Assistant\n\nMain answer.');

      const json = JSON.parse(toJson(data)) as {
        messages: Array<{ author?: { name: string } }>;
      };
      expect(json.messages.map((message) => message.author?.name)).toEqual([
        undefined,
        undefined,
        'claude-B',
        'codex-C',
      ]);
    });

    it('escapes Markdown in an agent name', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-agents',
          startTime: '2026-10-06T10:00:00.000Z',
          messages: [agentReply('agent-x', 'none', 'a*b_<c>', 'Hi.')],
        },
        config,
      );
      expect(toMarkdown(data)).toContain('**a\\*b\\_&lt;c>**:');
    });
  });

  it('replays tool calls when daemon export config has no tool registry', async () => {
    const minimalConfig: ExportConfig = {};

    const data = await collectSessionData(
      {
        sessionId: 'session-minimal-tool',
        startTime: '2025-01-01T00:00:00.000Z',
        messages: [
          {
            uuid: 'assistant-tool-1',
            parentUuid: null,
            sessionId: 'session-minimal-tool',
            timestamp: '2025-01-01T00:00:00.000Z',
            type: 'assistant',
            cwd: '',
            version: '1.0.0',
            message: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call-minimal',
                    name: 'shell',
                    args: { command: 'pwd' },
                  },
                },
              ],
            },
          },
        ],
      },
      minimalConfig,
    );

    const toolCall = data.messages.find(
      (message) => message.type === 'tool_call',
    );
    expect(toolCall?.toolCall).toMatchObject({
      toolCallId: 'call-minimal',
      title: 'shell',
      status: 'failed',
    });
  });
});
