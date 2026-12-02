/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { assertModDepth } from '@qwen-code/qwen-code-core/mods/dispatch.js';
import {
  MOD_MAX_BYTES,
  MOD_MAX_DEPTH,
  type ModSessionMessage,
} from '@qwen-code/qwen-code-core/mods/types.js';
import { wrapUserPromptSubmitContext } from '@qwen-code/qwen-code-core/utils/transcript-records.js';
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
  record('u1', 'user', [{ text: 'Read the file' }]),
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
  record(
    'g1',
    'user',
    [{ text: 'internal Goal continuation' }],
    'goal_runtime',
  ),
  record('r1', 'user', [{ text: 'live audio' }], 'realtime_message'),
];

describe('transcriptRows', () => {
  it('uses live names for aliases and recognized deferred envelopes', () => {
    const direct = { name: 'replace', args: { file_path: 'a' } };
    const wrapper = (name: string, args: string) => ({
      name: 'tool_call',
      args: { name, arguments: args },
    });
    const wrapped = wrapper('FIXTURE', '{"key":1}');
    const unknown = wrapper('missing', '{}');
    const visible = wrapper('edit', '{}');
    const invalid = wrapper('fixture', 'bad json');
    const calls = [direct, wrapped, unknown, visible, invalid];
    const rows = transcriptRows(
      [
        record(
          'a',
          'assistant',
          calls.map((call, index) => ({
            functionCall: { ...call, id: String(index) },
          })),
        ),
      ],
      {},
      () => ({
        getAllToolNames: () => ['edit', 'fixture'],
        isDeferredAndHidden: (name) => name === 'fixture',
      }),
    ) as ModSessionMessage[];
    expect(rows[0]!.toolUses).toEqual(
      [
        { ...direct, name: 'edit' },
        { name: 'fixture', args: { key: 1 } },
        unknown,
        visible,
        invalid,
      ].map((call, index) => ({
        tool_use_id: String(index),
        tool: call.name,
        input: call.args,
      })),
    );
  });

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

  it('reads the submitted user text, including empty and multipart prompts', () => {
    const input = 'Read @notes.txt';
    const expanded = [
      { text: input },
      { text: 'file contents' },
      { text: wrapUserPromptSubmitContext('hook context') },
    ];
    const user = record('u', 'user', expanded);
    const rows = transcriptRows(
      [
        {
          ...user,
          systemPayload: { displayText: input, hookContext: 'hook context' },
        },
        { ...user, systemPayload: { displayText: '', hookContext: '' } },
        {
          ...record('m', 'user', [{ text: 'Read ' }, { text: 'the file' }]),
          systemPayload: {
            displayText: 'Read the file',
            displayTextIsSubmitted: true,
            hookContext: '',
          },
        },
        // ACP records a plain user's prompt before it expands the request.
        record('acp', 'user', [{ text: input }]),
      ],
      {},
    );
    expect(rows).toEqual(
      [input, '', 'Read the file', input].map((text) => ({
        role: 'user',
        text,
        toolUses: [],
      })),
    );
  });

  it('keeps legacy row cursors without passing model-only content to Mods', () => {
    const tagged = { text: wrapUserPromptSubmitContext('hook context') };
    const parts = [
      { text: 'Read @notes.txt' },
      { text: 'file contents' },
      { text: wrapUserPromptSubmitContext('literal file contents') },
    ];
    const oldPrompt = record('expanded', 'user', parts);
    const rows = transcriptRows(
      [
        record('tagged', 'user', [{ text: 'hello' }, tagged]),
        record('only-hook', 'user', [tagged]),
        oldPrompt,
        record('bare', 'user', [
          { text: 'hello' },
          { text: 'old unmarked context' },
        ]),
        {
          ...record('pre-hook', 'user', [...parts, tagged]),
          systemPayload: {
            displayText: parts.map((part) => part.text).join(''),
            hookContext: 'hook context',
          },
        },
      ],
      { last: 5 },
    );
    expect(rows).toEqual(
      [
        ['tagged', 'hello'],
        ['only-hook', ''],
        ['expanded', ''],
        ['bare', ''],
        ['pre-hook', ''],
      ].map(([uuid, text]) => ({ role: 'user', text, uuid, toolUses: [] })),
    );
  });

  it('keeps a literal hook-context tag when it was submitted by the user', () => {
    const text = wrapUserPromptSubmitContext('typed by the user');
    const user = {
      ...record('u', 'user', [{ text }]),
      systemPayload: {
        displayText: text,
        displayTextIsSubmitted: true as const,
        hookContext: '',
      },
    };
    const midTurn = {
      ...record('m', 'user', [{ text }], 'mid_turn_user_message'),
      systemPayload: { displayText: text },
    };
    expect(transcriptRows([user, midTurn], {})).toEqual([
      { role: 'user', text, toolUses: [] },
      { role: 'user', text, toolUses: [] },
    ]);
  });

  it('keeps old SDK rows without disclosing serialized attachments', () => {
    const image = '{"type":"image","source":{"type":"base64","data":"Zm9v"}}';
    const text = `Describe it\n${image}`;
    const user = record('mixed', 'user', [{ text }]);
    const rows = transcriptRows(
      [
        user,
        record('image', 'user', [{ text: image }]),
        {
          ...user,
          uuid: 'old-display',
          systemPayload: {
            displayText: text,
            displayTextIsSubmitted: true,
            hookContext: '',
          },
        },
        {
          ...user,
          uuid: 'literal',
          systemPayload: {
            displayText: text,
            displayTextSource: 'submitted-text',
            hookContext: '',
          },
        },
      ],
      { last: 4 },
    );
    expect(rows).toEqual(
      [
        ['mixed', ''],
        ['image', ''],
        ['old-display', ''],
        ['literal', text],
      ].map(([uuid, text]) => ({ uuid, role: 'user', text, toolUses: [] })),
    );
  });

  it('omits the inner tool result when Code Mode only returns its summary', () => {
    const result = (uuid: string, output: string, subtype?: string) =>
      record(
        uuid,
        'tool_result',
        [{ functionResponse: { id: uuid, response: { output } } }],
        subtype,
      );
    const rows = transcriptRows(
      [
        result('inner', 'unpublished contents', 'code_mode_tool_result'),
        result('exec', 'summary'),
      ],
      { last: 2 },
    );
    expect(rows).toEqual([
      {
        uuid: 'exec',
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [{ tool_use_id: 'exec', text: 'summary', isError: false }],
      },
    ]);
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
    expect(transcriptRows(transcript, { after: 'g1' })).toEqual({
      deny: 'No row g1 to read on from.',
    });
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

  it('fits deeply nested tool input and keeps its cursor usable', () => {
    let nested: unknown = 'leaf';
    for (let level = 0; level < MOD_MAX_DEPTH; level++) nested = [nested];
    const records = [
      record('start', 'user', [{ text: 'go' }]),
      record('call', 'assistant', [
        { functionCall: { id: 'c', name: 'edit', args: { nested } } },
      ]),
      record('end', 'assistant', [{ text: 'done' }]),
    ];
    const rows = transcriptRows(records, {
      after: 'start',
    }) as ModSessionMessage[];
    expect(rows.map((row) => row.uuid)).toEqual(['call', 'end']);
    expect(rows[0]?.toolUses[0]?.tool_use_id).toBe('c');
    const reply = JSON.stringify({ value: { value: rows } });
    expect(reply).toContain('nested value omitted');
    expect(() => assertModDepth(reply, 'Mod reply')).not.toThrow();
    expect(transcriptRows(records, { after: rows[0]!.uuid })).toEqual(
      rows.slice(1),
    );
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
