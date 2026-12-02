/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  MOD_MAX_BYTES,
  type ModSessionMessage,
} from '@qwen-code/qwen-code-core/mods/types.js';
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
