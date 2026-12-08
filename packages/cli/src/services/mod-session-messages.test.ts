/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  MOD_MAX_BYTES,
  type ModSessionMessage,
} from '@qwen-code/qwen-code-core/mods/types.js';
import { markTypedPrompt } from '@qwen-code/qwen-code-core/utils/typed-prompt.js';
import { transcriptRows } from './mod-session-messages.js';

const record = (
  uuid: string,
  type: ChatRecord['type'],
  parts: Part[] | undefined,
  subtype?: string,
) =>
  ({
    uuid,
    type,
    ...(subtype && { subtype }),
    ...(parts && {
      message: { role: type === 'assistant' ? 'model' : 'user', parts },
    }),
  }) as unknown as ChatRecord;

const transcript = [
  record('u1', 'user', [{ text: 'Read ' }, { text: 'the file' }]),
  record('s1', 'system', undefined, 'ui_telemetry'),
  record('a1', 'assistant', [
    { text: 'thinking it over', thought: true },
    { text: 'Reading it.' },
    { functionCall: { id: 'call-1', name: 'read_file', args: { path: 'a' } } },
    { functionCall: { id: 'call-2', name: 'read_file', args: { path: 'b' } } },
  ]),
  record('t1', 'tool_result', [
    {
      functionResponse: {
        id: 'call-1',
        name: 'read_file',
        response: { output: 'alpha' },
      },
    },
  ]),
  record('t2', 'tool_result', [
    {
      functionResponse: {
        id: 'call-2',
        name: 'read_file',
        response: { error: 'no such file' },
      },
    },
  ]),
  record('a2', 'assistant', [{ text: 'Done.' }]),
  record('r1', 'user', [{ text: 'live audio' }], 'realtime_message'),
];

describe('transcriptRows', () => {
  it('reads each message the history is built from, tool results paired', () => {
    expect(transcriptRows(transcript, {})).toEqual([
      { role: 'user', text: 'Read the file', toolUses: [] },
      {
        role: 'assistant',
        text: 'Reading it.',
        toolUses: [
          {
            tool_use_id: 'call-1',
            tool: 'read_file',
            input: { path: 'a' },
            text: 'alpha',
          },
          {
            tool_use_id: 'call-2',
            tool: 'read_file',
            input: { path: 'b' },
            text: 'no such file',
            isError: true,
          },
        ],
      },
      {
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [{ tool_use_id: 'call-1', text: 'alpha', isError: false }],
      },
      {
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [
          { tool_use_id: 'call-2', text: 'no such file', isError: true },
        ],
      },
      { role: 'assistant', text: 'Done.', toolUses: [] },
    ]);
  });

  it('does not let a pending ACP background notification displace the last message', () => {
    const assistant = record('a1', 'assistant', [
      { text: 'The note is ready.' },
    ]);
    const notification: ChatRecord = {
      ...record(
        'n1',
        'user',
        [{ text: 'A background task finished.' }],
        'notification',
      ),
      provenance: 'system',
      notificationAwaitingDelivery: true,
      systemPayload: {
        displayText: 'Background task finished',
        backgroundTask: { taskId: 'notes', status: 'completed', kind: 'agent' },
      },
    };

    expect(transcriptRows([assistant, notification], { last: 1 })).toEqual([
      {
        role: 'assistant',
        text: 'The note is ready.',
        toolUses: [],
        uuid: 'a1',
      },
    ]);
    const laterReply = record('a2', 'assistant', [{ text: 'One more note.' }]);
    const delivery: ChatRecord = {
      ...record('n2', 'system', undefined, 'background_notification_delivery'),
      systemPayload: { taskId: 'notes' },
    };
    expect(
      transcriptRows([assistant, notification, laterReply, delivery], {
        after: 'a2',
      }),
    ).toEqual([
      {
        role: 'user',
        text: 'A background task finished.',
        toolUses: [],
        uuid: 'n2',
      },
    ]);
  });

  it.each([
    { status: 'error', error: undefined },
    { status: 'success', error: new Error('Mod returned an error result.') },
  ] as const)(
    'keeps the recorded failure for an output-only tool result with status $status',
    ({ status, error }) => {
      const toolResult = (
        callId: string,
        output: string,
        status: 'error' | 'success',
        error?: Error,
      ) => ({
        ...record(`result-${callId}`, 'tool_result', [
          {
            functionResponse: {
              id: callId,
              name: 'read_file',
              response: { output },
            },
          },
        ]),
        toolCallResult: { callId, status, error },
      });
      const failed = toolResult(
        'call-1',
        'Mod reported a failure',
        status,
        error,
      );
      const succeeded = toolResult('call-2', 'The next read worked', 'success');

      expect(transcriptRows([transcript[2]!, failed, succeeded], {})).toEqual([
        expect.objectContaining({
          role: 'assistant',
          toolUses: [
            {
              tool_use_id: 'call-1',
              tool: 'read_file',
              input: { path: 'a' },
              text: 'Mod reported a failure',
              isError: true,
            },
            {
              tool_use_id: 'call-2',
              tool: 'read_file',
              input: { path: 'b' },
              text: 'The next read worked',
            },
          ],
        }),
        {
          role: 'user',
          text: '',
          toolUses: [],
          toolResults: [
            {
              tool_use_id: 'call-1',
              text: 'Mod reported a failure',
              isError: true,
            },
          ],
        },
        {
          role: 'user',
          text: '',
          toolUses: [],
          toolResults: [
            {
              tool_use_id: 'call-2',
              text: 'The next read worked',
              isError: false,
            },
          ],
        },
      ]);
    },
  );

  it.each([false, true])(
    'keeps a completed ACP slash command only when sentToModel is true (%s)',
    (sentToModel) => {
      const records: ChatRecord[] = [
        record('answer', 'assistant', [{ text: 'The previous model answer.' }]),
        {
          ...record('docs-input', 'user', [{ text: '/docs' }]),
          parentUuid: 'answer',
        },
        {
          ...record('docs-result', 'system', undefined, 'slash_command'),
          parentUuid: 'docs-input',
          systemPayload: {
            phase: 'result',
            rawCommand: '/docs',
            ...(sentToModel && { sentToModel }),
            outputHistoryItems: [
              { type: 'assistant', text: 'Qwen Code documentation' },
            ],
          },
        },
      ];

      expect(transcriptRows(records, { last: 1 })).toEqual([
        sentToModel
          ? { role: 'user', text: '/docs', toolUses: [], uuid: 'docs-input' }
          : {
              role: 'assistant',
              text: 'The previous model answer.',
              toolUses: [],
              uuid: 'answer',
            },
      ]);
    },
  );

  it('omits a completed ACP slash command whose input carries the typed-prompt mark', () => {
    const records: ChatRecord[] = [
      record('answer', 'assistant', [{ text: 'The previous model answer.' }]),
      {
        ...record('docs-input', 'user', [markTypedPrompt({ text: '/docs' })]),
        parentUuid: 'answer',
      },
      {
        ...record('docs-result', 'system', undefined, 'slash_command'),
        parentUuid: 'docs-input',
        systemPayload: {
          phase: 'result',
          rawCommand: '/docs',
          outputHistoryItems: [
            { type: 'assistant', text: 'Qwen Code documentation' },
          ],
        },
      },
    ];

    expect(transcriptRows(records, { last: 1 })).toEqual([
      {
        role: 'assistant',
        text: 'The previous model answer.',
        toolUses: [],
        uuid: 'answer',
      },
    ]);
  });

  it('preserves a clear input without a matching local result', () => {
    const input = {
      ...record('clear-input', 'user', [{ text: '/clear' }]),
      promptId: 'clear-prompt',
    };
    const unrelatedResult = {
      ...record('clear-result', 'system', undefined, 'session_clear'),
      promptId: 'other-prompt',
    };

    expect(transcriptRows([input, unrelatedResult], { last: 1 })).toEqual([
      { role: 'user', text: '/clear', toolUses: [], uuid: 'clear-input' },
    ]);
  });

  it('omits an ACP /compress command that writes a compression record before its result', () => {
    const promptId = '00000000-0000-4000-8000-000000000001';
    const answerId = '00000000-0000-4000-8000-000000000002';
    const commandId = '00000000-0000-4000-8000-000000000003';
    const compressionId = '00000000-0000-4000-8000-000000000004';
    const resultId = '00000000-0000-4000-8000-000000000005';
    const records: ChatRecord[] = [
      {
        ...record(promptId, 'user', [{ text: 'What does the note say?' }]),
        parentUuid: null,
      },
      {
        ...record(answerId, 'assistant', [
          { text: 'The picnic starts at noon.' },
        ]),
        parentUuid: promptId,
      },
      {
        ...record(commandId, 'user', [{ text: '/compress' }]),
        parentUuid: answerId,
      },
      {
        ...record(compressionId, 'system', undefined, 'chat_compression'),
        parentUuid: commandId,
        systemPayload: {
          info: {
            originalTokenCount: 100,
            newTokenCount: 20,
            compressionStatus: CompressionStatus.COMPRESSED,
          },
          compressedHistory: [
            {
              role: 'model',
              parts: [{ text: 'Summary of the conversation.' }],
            },
          ],
        },
      },
      {
        ...record(resultId, 'system', undefined, 'slash_command'),
        parentUuid: compressionId,
        systemPayload: {
          phase: 'result',
          rawCommand: '/compress',
          outputHistoryItems: [
            { type: 'assistant', text: 'Context compressed (100 -> 20).' },
          ],
        },
      },
    ];

    expect(transcriptRows(records, { last: 2 })).toEqual([
      {
        role: 'user',
        text: 'What does the note say?',
        toolUses: [],
        uuid: promptId,
      },
      {
        role: 'assistant',
        text: 'The picnic starts at noon.',
        toolUses: [],
        uuid: answerId,
      },
    ]);
  });

  it('keeps the outer Code Mode result and omits internal tool results', () => {
    const records = [
      record('u1', 'user', [{ text: 'Check the note.' }]),
      record('a1', 'assistant', [
        { text: 'I will check.' },
        { functionCall: { id: 'outer', name: 'exec', args: {} } },
      ]),
      record(
        'internal',
        'tool_result',
        [
          {
            functionResponse: {
              id: 'nested',
              name: 'read_file',
              response: { output: 'full note' },
            },
          },
        ],
        'code_mode_tool_result',
      ),
      record('outer-result', 'tool_result', [
        {
          functionResponse: {
            id: 'outer',
            name: 'exec',
            response: { output: 'note is present' },
          },
        },
      ]),
      record('a2', 'assistant', [{ text: 'The note is present.' }]),
    ];

    expect(transcriptRows(records, { last: 5 })).toEqual([
      { role: 'user', text: 'Check the note.', toolUses: [], uuid: 'u1' },
      {
        role: 'assistant',
        text: 'I will check.',
        toolUses: [
          {
            tool_use_id: 'outer',
            tool: 'exec',
            input: {},
            text: 'note is present',
          },
        ],
        uuid: 'a1',
      },
      {
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [
          { tool_use_id: 'outer', text: 'note is present', isError: false },
        ],
        uuid: 'outer-result',
      },
      {
        role: 'assistant',
        text: 'The note is present.',
        toolUses: [],
        uuid: 'a2',
      },
    ]);
  });

  it('leaves a call unanswered until its result is recorded', () => {
    const rows = transcriptRows(transcript.slice(0, 3), {});
    expect(rows).toEqual([
      expect.objectContaining({ role: 'user' }),
      expect.objectContaining({
        toolUses: [
          { tool_use_id: 'call-1', tool: 'read_file', input: { path: 'a' } },
          { tool_use_id: 'call-2', tool: 'read_file', input: { path: 'b' } },
        ],
      }),
    ]);
  });

  it.each(['before', 'after'] as const)(
    'omits a legacy @file expansion recorded %s the prompt text',
    (position) => {
      const prompt = [{ text: 'Check the note ' }, { text: '@note.txt' }];
      const attachment = [
        { text: '\n--- Content from referenced files ---' },
        { text: '\nContent from note.txt:\n' },
        { text: 'The picnic starts at noon.' },
        { text: '\n--- End of content ---' },
      ];
      const parts =
        position === 'before'
          ? [...attachment, ...prompt]
          : [...prompt, ...attachment];

      expect(
        transcriptRows([record('prompt', 'user', parts)], { last: 1 }),
      ).toEqual([
        {
          role: 'user',
          text: 'Check the note @note.txt',
          toolUses: [],
          uuid: 'prompt',
        },
      ]);
    },
  );

  it('preserves a literal file heading outside an attachment block', () => {
    const heading = '\n--- Content from referenced files ---';
    const parts = [{ text: heading }, { text: '\nExample prompt' }];
    expect(transcriptRows([record('prompt', 'user', parts)], {})).toEqual([
      { role: 'user', text: heading + '\nExample prompt', toolUses: [] },
    ]);
  });

  it('keeps a legacy ACP File section already present in the displayed input', () => {
    const prompt = 'Review @file:///draft.txt';
    const body =
      'File: file:///draft.txt\nAdd an example to the introduction.\n';
    const parts = [{ text: prompt }, { text: body }];
    const message = {
      ...record('user', 'user', parts, 'mid_turn_user_message'),
      systemPayload: { displayText: `${prompt}\n${body}`.trim() },
    };

    expect(transcriptRows([message], {})).toEqual([
      { role: 'user', text: prompt + body, toolUses: [] },
    ]);
  });

  it('keeps quoted file delimiters and their body in an old ACP transcript', () => {
    const parts = [
      { text: 'Explain this example.' },
      { text: '\n--- Content from referenced files ---' },
      { text: '\nThe picnic starts at noon.' },
      { text: '\n--- End of content ---' },
    ];
    const message: ChatRecord = {
      ...record('user', 'user', parts, 'mid_turn_user_message'),
      systemPayload: {
        displayText: parts
          .map(({ text }) => text)
          .join('\n')
          .trim(),
      },
    };

    expect(transcriptRows([message], {})).toEqual([
      {
        role: 'user',
        text: parts.map(({ text }) => text).join(''),
        toolUses: [],
      },
    ]);
  });

  it('still omits referenced file expansion in a marked ACP input', () => {
    const prompt = 'Review @notes.txt';
    const parts = [
      { text: prompt },
      { text: '\n--- Content from referenced files ---' },
      { text: '\nContent from notes.txt:\n' },
      { text: 'The picnic starts at noon.' },
      { text: '\n--- End of content ---' },
    ];
    const message = {
      ...record('user', 'user', parts, 'mid_turn_user_message'),
      systemPayload: {
        displayText: prompt,
        hasInlineTextAttachment: false,
        hasReferencedFileExpansion: true,
      },
    };

    expect(transcriptRows([message], {})).toEqual([
      { role: 'user', text: prompt, toolUses: [] },
    ]);
    expect(
      transcriptRows(
        [{ ...message, systemPayload: { displayText: prompt } }],
        {},
      ),
    ).toEqual([{ role: 'user', text: prompt, toolUses: [] }]);
  });

  it('gives uuids on ranged reads and reads on from a row', () => {
    const last = transcriptRows(transcript, { last: 2 });
    expect(last).toEqual([
      expect.objectContaining({ uuid: 't2' }),
      expect.objectContaining({ uuid: 'a2', text: 'Done.' }),
    ]);
    expect(transcriptRows(transcript, { after: 'a1' })).toEqual([
      expect.objectContaining({ uuid: 't1' }),
      expect.objectContaining({ uuid: 't2' }),
      expect.objectContaining({ uuid: 'a2' }),
    ]);
    expect(transcriptRows(transcript, { after: 'a2' })).toEqual([]);
    expect(transcriptRows(transcript, { after: 's1' })).toEqual({
      deny: 'No row s1 to read on from.',
    });
    expect(transcriptRows([], {})).toEqual([]);
  });

  it('cuts long strings and keeps the rows that fit one message', () => {
    const long = 'x'.repeat(20_000);
    const records = Array.from({ length: 60 }, (_, i) =>
      record(`u${i}`, 'user', [{ text: `${i} ${long}` }]),
    );
    const newest = transcriptRows(records, {}) as Array<{ text: string }>;
    expect(newest.at(-1)!.text).toBe(
      `59 ${'x'.repeat(8189)}… (11811 more characters)`,
    );
    expect(Buffer.byteLength(JSON.stringify(newest))).toBeLessThan(
      MOD_MAX_BYTES,
    );
    expect(newest.length).toBeLessThan(60);
    expect(newest.at(0)!.text.startsWith(`${60 - newest.length} `)).toBe(true);
    // A follower reads on from the oldest, skipping nothing.
    const after = transcriptRows(records, { after: 'u0' }) as Array<{
      uuid: string;
    }>;
    expect(after.map((row) => row.uuid)).toEqual(
      Array.from({ length: after.length }, (_, i) => `u${i + 1}`),
    );
    expect(after.length).toBeGreaterThan(20);
  });

  it('answers a row too large on its own, cut harder', () => {
    const wide = '中'.repeat(8_000);
    const records = [
      record('u1', 'user', [{ text: 'go' }]),
      record('a1', 'assistant', [
        { text: wide },
        ...Array.from({ length: 40 }, (_, i) => ({
          functionCall: {
            id: `c${i}`,
            name: 'write_file',
            args: { content: wide, lines: [i, i + 1] },
          },
        })),
      ]),
    ];
    for (const range of [{}, { last: 1 }, { after: 'u1' }]) {
      const rows = transcriptRows(records, range) as ModSessionMessage[];
      expect(rows.at(-1)!.toolUses).toHaveLength(40);
      expect(rows.at(-1)!.toolUses[0]!.input).toEqual({
        content: `${'中'.repeat(1024)}… (6976 more characters)`,
        lines: [0, 1],
      });
      expect(Buffer.byteLength(JSON.stringify(rows))).toBeLessThan(
        MOD_MAX_BYTES,
      );
    }
    // Where no cut of its strings fits, the row keeps its role and text.
    const numbers = record('a2', 'assistant', [
      { text: 'big' },
      {
        functionCall: {
          id: 'c',
          name: 'tool',
          args: { values: Array(200_000).fill(1) },
        },
      },
    ]);
    expect(transcriptRows([numbers], { last: 1 })).toEqual([
      { role: 'assistant', text: 'big', toolUses: [], uuid: 'a2' },
    ]);
  });
});
