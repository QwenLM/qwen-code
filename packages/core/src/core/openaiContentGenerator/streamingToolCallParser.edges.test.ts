/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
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
    expect(parser.hasConflictingToolCallIdentity()).toBe(false);
    expect(parser.getCompletedToolCalls()).toEqual([
      toolCall('call_2', 'new_fn', { a: 1 }, 0),
    ]);
  });

  it('refreshes a stale anonymous name identically when the adopting chunk also carries args', () => {
    parser.addChunk(0, '', undefined, 'old_fn');
    parser.addChunk(0, '{"a":1}', 'call_2', 'new_fn');
    expect(parser.hasConflictingToolCallIdentity()).toBe(false);
    expect(parser.getCompletedToolCalls()).toEqual([
      toolCall('call_2', 'new_fn', { a: 1 }, 0),
    ]);
  });

  it('keeps the original name on an id-less name-only delta for an incomplete call', () => {
    parser.addChunk(0, '{"a":', 'call_1', 'fn1');
    parser.addChunk(0, '', undefined, 'fn2');
    parser.addChunk(0, '1}');
    expect(parser.getCompletedToolCalls()).toEqual([
      toolCall('call_1', 'fn1', { a: 1 }, 0),
    ]);
  });

  it('refreshes an anonymous name when the existing non-empty buffer is malformed JSON', () => {
    parser.addChunk(0, 'not-json', undefined, 'old_fn');
    parser.addChunk(0, '', 'call_2', 'new_fn');
    expect(parser.getToolCallMeta(0)).toEqual({ id: 'call_2', name: 'new_fn' });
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
    ' ',
    '\u00A0',
    '\u000B',
    '\u000C',
    '\uFEFF',
    '\u2003',
    '\u2028',
    '\u200B',
    '\u200C',
    '\u200D',
    '\u2060',
    '\u0085',
  ])(
    'ignores post-completion whitespace-like replay %j without degrading args',
    (whitespace) => {
      // Split replay with known ID matches joined replay and preserves args.
      const splitReplay = new StreamingToolCallParser();
      splitReplay.addChunk(0, '{"cmd":"ls"}', 'call_1', 'shell');
      splitReplay.addChunk(0, whitespace, 'call_1');

      const joinedReplay = new StreamingToolCallParser();
      joinedReplay.addChunk(0, '{"cmd":"ls"}', 'call_1', 'shell');
      joinedReplay.addChunk(0, `{"cmd":"ls"}${whitespace}`, 'call_1');

      expect(splitReplay.hasInvalidToolCallArguments()).toBe(false);
      expect(splitReplay.getCompletedToolCalls()).toEqual([
        toolCall('call_1', 'shell', { cmd: 'ls' }, 0),
      ]);
      expect(splitReplay.getCompletedToolCalls()).toEqual(
        joinedReplay.getCompletedToolCalls(),
      );
      expect(splitReplay.hasInvalidToolCallArguments()).toBe(
        joinedReplay.hasInvalidToolCallArguments(),
      );

      // Id-less whitespace-like delta at a completed slot must not poison it
      // or hijack a subsequent fragment meant for an incomplete sibling call.
      const crossCall = new StreamingToolCallParser();
      crossCall.addChunk(0, '{"a":1}', 'call_0', 'toolA');
      crossCall.addChunk(1, '{"b":', 'call_1', 'toolB');
      crossCall.addChunk(0, whitespace);
      crossCall.addChunk(0, '"ok"}');
      expect(crossCall.hasInvalidToolCallArguments()).toBe(false);
      expect(crossCall.getCompletedToolCalls()).toEqual([
        toolCall('call_0', 'toolA', { a: 1 }, 0),
        toolCall('call_1', 'toolB', { b: 'ok' }, 1),
      ]);

      // Same protection when the completed slot sits behind a collision remap.
      const remappedCrossCall = new StreamingToolCallParser();
      remappedCrossCall.addChunk(0, '{"first":true}', 'call_0', 'toolA');
      remappedCrossCall.addChunk(0, '{"second":true}', 'call_1', 'toolB');
      remappedCrossCall.addChunk(2, '{"third":', 'call_2', 'toolC');
      remappedCrossCall.addChunk(0, whitespace);
      remappedCrossCall.addChunk(0, '"ok"}');
      expect(remappedCrossCall.hasInvalidToolCallArguments()).toBe(false);
      expect(remappedCrossCall.getCompletedToolCalls()).toEqual([
        toolCall('call_0', 'toolA', { first: true }, 0),
        toolCall('call_1', 'toolB', { second: true }, 1),
        toolCall('call_2', 'toolC', { third: 'ok' }, 2),
      ]);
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

  it('skips JSON.parse on id-only keep-alive deltas after a slot is initialized', () => {
    parser.addChunk(0, '{"a":1}', undefined, 'read_file');
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      parser.addChunk(0, '', 'call_keepalive');
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
    expect(parser.getCompletedToolCalls()).toEqual([
      toolCall('call_keepalive', 'read_file', { a: 1 }, 0),
    ]);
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
    '\u200C',
    '\u200D',
    '\u2060',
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
    ' ',
    '\u00A0',
    '\u000B',
    '\u000C',
    '\uFEFF',
    '\u2003',
    '\u2028',
    '\u200B',
    '\u200C',
    '\u200D',
    '\u2060',
    '\u0085',
  ])(
    'ignores id-less whitespace %j after an empty no-arg opener and preserves in-string chunks',
    (whitespace) => {
      parser.addChunk(0, '', 'call_1', 'ping');
      expect(parser.addChunk(0, whitespace)).toEqual({ complete: false });
      expect(parser.getBuffer(0)).toBe('');
      expect(parser.hasInvalidToolCallArguments()).toBe(false);
      expect(parser.getCompletedToolCalls()).toEqual([
        toolCall('call_1', 'ping', {}, 0),
      ]);

      // Inside a JSON string literal (even after collision remap), split must
      // match single-chunk byte-for-byte.
      const single = new StreamingToolCallParser();
      single.addChunk(0, '{"first":true}', 'call_0', 'fn_0');
      single.addChunk(0, `{"text":"a${whitespace}b"}`, 'call_1', 'fn_1');

      const split = new StreamingToolCallParser();
      split.addChunk(0, '{"first":true}', 'call_0', 'fn_0');
      split.addChunk(0, '{"text":"a', 'call_1', 'fn_1');
      split.addChunk(0, whitespace);
      split.addChunk(0, 'b"}');

      expect(split.getBuffer(1)).toBe(single.getBuffer(1));
      expect(split.hasInvalidToolCallArguments()).toBe(
        single.hasInvalidToolCallArguments(),
      );
      expect(split.getCompletedToolCalls()).toEqual(
        single.getCompletedToolCalls(),
      );
    },
  );
});
