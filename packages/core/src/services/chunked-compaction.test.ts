/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import {
  buildChunkedSnapshotHistory,
  buildChunkNotesDirective,
  buildChunkNotesSystemPrompt,
  CHUNK_NOTES_SYSTEM_PROMPT,
  CHUNK_NOTES_TRUNCATED_MARKER,
  isChunkBoundary,
  salvageTruncatedNotes,
  splitHistoryIntoChunks,
  splitVerbatimTail,
  verbatimTailTokens,
} from './chunked-compaction.js';
import { estimateContentTokens } from './tokenEstimation.js';

/** ~`tokens` estimated tokens of text (4 chars per token). */
const text = (tokens: number) => 'x'.repeat(tokens * 4);
const user = (tokens: number): Content => ({
  role: 'user',
  parts: [{ text: text(tokens) }],
});
const model = (tokens: number): Content => ({
  role: 'model',
  parts: [{ text: text(tokens) }],
});
const call = (name: string): Content => ({
  role: 'model',
  parts: [{ functionCall: { id: name, name, args: {} } }],
});
const result = (name: string, tokens: number): Content => ({
  role: 'user',
  parts: [
    {
      functionResponse: { id: name, name, response: { output: text(tokens) } },
    },
  ],
});

describe('isChunkBoundary', () => {
  it('never separates a tool call from its result', () => {
    const history = [user(10), call('a'), result('a', 10), model(10)];
    expect(isChunkBoundary(history, 1)).toBe(true);
    expect(isChunkBoundary(history, 2)).toBe(false);
    expect(isChunkBoundary(history, 3)).toBe(true);
  });

  it('is false at the ends', () => {
    const history = [user(1), model(1)];
    expect(isChunkBoundary(history, 0)).toBe(false);
    expect(isChunkBoundary(history, 2)).toBe(false);
  });
});

describe('splitHistoryIntoChunks', () => {
  it('packs whole turns up to the chunk size and reproduces the history', () => {
    const history = Array.from({ length: 10 }, (_, i) =>
      i % 2 ? model(3_000) : user(3_000),
    );
    const chunks = splitHistoryIntoChunks(history, 10_000);
    expect(chunks.map((c) => c.length)).toEqual([3, 3, 3, 1]);
    for (const chunk of chunks) {
      expect(estimateContentTokens(chunk)).toBeLessThanOrEqual(10_000);
    }
    expect(chunks.flat()).toEqual(history);
  });

  it('keeps each tool call with its result, even across the size limit', () => {
    const history = [
      user(4_000),
      call('a'),
      result('a', 4_000),
      call('b'),
      result('b', 4_000),
      model(100),
    ];
    const chunks = splitHistoryIntoChunks(history, 6_000);
    expect(chunks.flat()).toEqual(history);
    for (const chunk of chunks) {
      expect(chunk[0].parts?.some((p) => !!p.functionResponse)).toBe(false);
      const last = chunk[chunk.length - 1];
      expect(last.parts?.some((p) => !!p.functionCall)).toBe(false);
    }
  });

  it('leaves an indivisible run larger than the chunk size whole', () => {
    const history = [user(100), call('big'), result('big', 20_000), model(100)];
    const chunks = splitHistoryIntoChunks(history, 5_000);
    expect(chunks.flat()).toEqual(history);
    expect(
      chunks.some((c) => c.includes(history[1]) && c.includes(history[2])),
    ).toBe(true);
  });

  it('returns a single chunk when everything fits', () => {
    const history = [user(10), model(10)];
    expect(splitHistoryIntoChunks(history, 1_000)).toEqual([history]);
  });
});

describe('buildChunkNotesSystemPrompt', () => {
  it('appends user and hook instructions after the base prompt', () => {
    expect(buildChunkNotesSystemPrompt(undefined, '')).toBe(
      CHUNK_NOTES_SYSTEM_PROMPT,
    );
    const prompt = buildChunkNotesSystemPrompt(' keep ports ', 'hook rule');
    expect(prompt.startsWith(CHUNK_NOTES_SYSTEM_PROMPT)).toBe(true);
    expect(prompt).toContain(
      'Additional Instructions:\nkeep ports\n\nhook rule',
    );
  });

  it('forbids softening absolute rules', () => {
    expect(CHUNK_NOTES_SYSTEM_PROMPT).toContain(
      'Never soften an absolute rule',
    );
  });
});

describe('buildChunkNotesDirective', () => {
  it('asks for concise notes only after a capped attempt', () => {
    expect(buildChunkNotesDirective(0, 3)).toBe(
      'That was segment 1 of 3 of the conversation (oldest first). ' +
        'Write the notes for this segment now. Output only the notes.',
    );
    expect(buildChunkNotesDirective(1, 3, true)).toContain(
      'never repeat a line',
    );
  });
});

describe('salvageTruncatedNotes', () => {
  it('keeps each distinct line once, in order, and marks the cut', () => {
    const looped =
      '- fixed gateway.rs\n\n- port 4170\n' +
      '- port 4170\n  - port 4170\n\n\n\n- fixed gateway.rs\n- open: tests';
    expect(salvageTruncatedNotes(looped)).toBe(
      '- fixed gateway.rs\n\n- port 4170\n\n- open: tests\n' +
        CHUNK_NOTES_TRUNCATED_MARKER,
    );
  });

  it('cuts a phrase looped inside a line but keeps digits and layout', () => {
    const looped =
      '- Key: ' +
      'Key'.repeat(400) +
      '\n' +
      '- seq=1000000000000\n' +
      '        indented\n' +
      '----------------';
    expect(salvageTruncatedNotes(looped)).toBe(
      '- Key: Key\n- seq=1000000000000\n        indented\n' +
        '----------------\n' +
        CHUNK_NOTES_TRUNCATED_MARKER,
    );
  });
});

describe('splitVerbatimTail', () => {
  it('keeps the longest suffix of whole turns that fits', () => {
    const history = [user(5_000), model(5_000), user(3_000), model(3_000)];
    const { head, tail } = splitVerbatimTail(history, 7_000);
    expect(tail).toEqual(history.slice(2));
    expect([...head, ...tail]).toEqual(history);
  });

  it('never splits a tool call from its result', () => {
    const history = [user(100), call('a'), result('a', 3_000), model(100)];
    const { tail } = splitVerbatimTail(history, 2_000);
    expect(tail).toEqual(history.slice(3));
  });

  it('is empty when the last turn alone is over budget', () => {
    const history = [user(100), model(10_000)];
    expect(splitVerbatimTail(history, 1_000)).toEqual({
      head: history,
      tail: [],
    });
  });

  it('caps the budget at 20K tokens', () => {
    expect(verbatimTailTokens(100_000)).toBe(20_000);
    expect(verbatimTailTokens(40_000)).toBe(10_000);
  });
});

describe('buildChunkedSnapshotHistory', () => {
  it("puts every chunk's notes first, then the verbatim tail", () => {
    const tail = [user(5), model(5)];
    const history = buildChunkedSnapshotHistory(['first', 'second'], tail);
    const preamble = history[0].parts?.[0]?.text ?? '';
    expect(history[0].role).toBe('user');
    expect(preamble).toContain('2 consecutive segments');
    expect(preamble).toContain('authoritative record');
    expect(preamble.indexOf('<segment_notes index="1">\nfirst')).toBeLessThan(
      preamble.indexOf('<segment_notes index="2">\nsecond'),
    );
    expect(history[1].role).toBe('model');
    expect(history.slice(2)).toEqual(tail);
  });

  it('skips the acknowledgement when the tail opens with the model', () => {
    const tail = [model(5), user(5)];
    const history = buildChunkedSnapshotHistory(['only'], tail);
    expect(history.map((c) => c.role)).toEqual(['user', 'model', 'user']);
    expect(history.slice(1)).toEqual(tail);
  });

  it('ends on the acknowledgement when there is no tail', () => {
    const history = buildChunkedSnapshotHistory(['only'], []);
    expect(history.map((c) => c.role)).toEqual(['user', 'model']);
    expect(history[0].parts?.[0]?.text).not.toContain('follow verbatim');
  });
});
