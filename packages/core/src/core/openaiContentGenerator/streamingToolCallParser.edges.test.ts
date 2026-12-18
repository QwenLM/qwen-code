/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { StreamingToolCallParser } from './streamingToolCallParser.js';

const toolCall = (
  id: string | undefined,
  name: string,
  args: Record<string, unknown>,
  index: number | undefined,
) => ({ id, name, args, index });

describe('StreamingToolCallParser identity and whitespace edges', () => {
  let parser: StreamingToolCallParser;

  beforeEach(() => {
    parser = new StreamingToolCallParser();
  });

  it('refreshes a stale anonymous name when a new ID adopts an incomplete empty slot', () => {
    parser.addChunk(0, '', undefined, 'old_fn');
    parser.addChunk(0, '', 'call_2', 'new_fn');
    parser.addChunk(0, '{"a":1}');
    expect(parser.getCompletedToolCalls()).toEqual([
      toolCall('call_2', 'new_fn', { a: 1 }, 0),
    ]);
  });

  it('refreshes a stale anonymous name when a new ID adopts an incomplete remapped slot', () => {
    parser.addChunk(0, '{"first":true}', 'call_1', 'fn_1');
    parser.addChunk(0, '{"a":', undefined, 'old_fn');
    parser.addChunk(0, '', 'call_2', 'new_fn');
    parser.addChunk(0, '1}');
    expect(parser.getCompletedToolCalls()).toEqual([
      toolCall('call_1', 'fn_1', { first: true }, 0),
      toolCall('call_2', 'new_fn', { a: 1 }, 1),
    ]);
  });

  it('keeps the first name when a replayed ID meets a completed anonymous call', () => {
    parser.addChunk(0, '{"a":1}', undefined, 'read_file');
    parser.addChunk(0, '', 'call_2', 'shell');
    expect(parser.getCompletedToolCalls()).toEqual([
      toolCall('call_2', 'read_file', { a: 1 }, 0),
    ]);
  });

  it.each([
    '\u00A0',
    '\u000B',
    '\u000C',
    '\uFEFF',
    '\u2003',
    '\u2028',
    '\u200B',
    '\u0085',
  ])(
    'matches single-chunk validation for trailing non-JSON whitespace %j',
    (whitespace) => {
      for (const withId of [false, true]) {
        const single = new StreamingToolCallParser();
        if (withId) {
          single.addChunk(0, `{"ok":true}${whitespace}`, 'call_1', 'fn');
        } else {
          single.addChunk(0, `{"ok":true}${whitespace}`, undefined, 'fn');
        }
        const split = new StreamingToolCallParser();
        if (withId) {
          split.addChunk(0, '{"ok":true}', 'call_1', 'fn');
        } else {
          split.addChunk(0, '{"ok":true}', undefined, 'fn');
        }
        split.addChunk(0, whitespace);
        expect(split.hasInvalidToolCallArguments()).toBe(
          single.hasInvalidToolCallArguments(),
        );
      }
    },
  );

  it('treats an empty id-less chunk as a no-op after an in-string repaired parse', () => {
    const first = parser.addChunk(0, '"abc', undefined, 'fn');
    expect(first).toMatchObject({
      complete: true,
      value: 'abc',
      repaired: true,
    });
    expect(parser.addChunk(0, '')).toEqual({ complete: false });
  });

  it.each([
    '   ',
    '\u00A0',
    '\u000B',
    '\u000C',
    '\uFEFF',
    '\u2003',
    '\u2028',
    '\u200B',
    '\u0085',
  ])(
    'does not create a phantom buffer for a leading id-less whitespace chunk %j',
    (whitespace) => {
      expect(parser.addChunk(0, whitespace)).toEqual({ complete: false });
      expect(parser.getBuffer(0)).toBe('');
      expect(parser.hasNamelessToolCall()).toBe(false);

      parser.addChunk(0, '', 'call_1', 'read_file');
      const done = parser.addChunk(0, '{"a":1}');
      expect(done).toMatchObject({ complete: true, value: { a: 1 } });
      expect(parser.hasInvalidToolCallArguments()).toBe(false);
      expect(parser.getCompletedToolCalls()).toEqual([
        toolCall('call_1', 'read_file', { a: 1 }, 0),
      ]);
    },
  );

  it.each([
    '\u00A0',
    '\u000B',
    '\u000C',
    '\uFEFF',
    '\u2003',
    '\u2028',
    '\u200B',
    '\u0085',
  ])(
    'matches single-chunk validation when non-JSON whitespace %j follows an empty opener',
    (whitespace) => {
      const single = new StreamingToolCallParser();
      single.addChunk(0, `${whitespace}{"a":1}`, 'call_1', 'read_file');

      const split = new StreamingToolCallParser();
      split.addChunk(0, '', 'call_1', 'read_file');
      split.addChunk(0, whitespace);
      split.addChunk(0, '{"a":1}');

      expect(split.hasInvalidToolCallArguments()).toBe(
        single.hasInvalidToolCallArguments(),
      );
      expect(split.getCompletedToolCalls()).toEqual(
        single.getCompletedToolCalls(),
      );
    },
  );
});
