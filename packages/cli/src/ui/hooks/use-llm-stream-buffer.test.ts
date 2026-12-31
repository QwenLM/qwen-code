/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ThoughtSummary } from '@qwen-code/qwen-code-core';
import { createStreamEventBuffer } from './use-llm-stream-buffer.js';

describe('createStreamEventBuffer (smooth pacing)', () => {
  const originalEnv = process.env['QWEN_STREAM_SMOOTH'];

  afterEach(() => {
    vi.useRealTimers();
    if (originalEnv === undefined) {
      delete process.env['QWEN_STREAM_SMOOTH'];
    } else {
      process.env['QWEN_STREAM_SMOOTH'] = originalEnv;
    }
  });

  it('emits leading slice immediately and drains remainder across 16ms frames', () => {
    process.env['QWEN_STREAM_SMOOTH'] = '1';
    vi.useFakeTimers();

    const emitted: string[] = [];
    const buf = createStreamEventBuffer({
      throttleMs: 17,
      onContent: (text) => emitted.push(text),
      onImage: () => {},
      onThought: () => {},
    });

    const burst =
      'The smooth stream buffer delivers leading output immediately and paces the remainder smoothly.';
    buf.enqueueContent(burst);
    buf.schedule();

    // Leading emit is synchronous (0ms TTFT) and partial.
    expect(emitted.length).toBe(1);
    expect(emitted[0].length).toBeGreaterThan(0);
    expect(emitted[0].length).toBeLessThan(burst.length);

    vi.advanceTimersByTime(600);
    expect(emitted.length).toBeGreaterThan(3);
    expect(emitted.join('')).toBe(burst);
  });

  it('flushes buffered remainder synchronously on boundary and leaves no trailing timer', () => {
    process.env['QWEN_STREAM_SMOOTH'] = '1';
    vi.useFakeTimers();

    const emitted: string[] = [];
    const buf = createStreamEventBuffer({
      throttleMs: 17,
      onContent: (text) => emitted.push(text),
      onImage: () => {},
      onThought: () => {},
    });

    const burst =
      'Boundary flush must emit every remaining character right now.';
    buf.enqueueContent(burst);
    buf.schedule();
    expect(emitted.join('')).not.toBe(burst);

    buf.flush();
    expect(emitted.join('')).toBe(burst);
    const countAfterFlush = emitted.length;

    vi.advanceTimersByTime(500);
    expect(emitted.length).toBe(countAfterFlush);
  });

  it('flushes full buffered thoughts while discarding failed-attempt content on retry', () => {
    process.env['QWEN_STREAM_SMOOTH'] = '1';
    vi.useFakeTimers();

    const contents: string[] = [];
    const thoughts: ThoughtSummary[] = [];
    const buf = createStreamEventBuffer({
      throttleMs: 17,
      onContent: (text) => contents.push(text),
      onImage: () => {},
      onThought: (thought) => thoughts.push(thought),
    });

    buf.enqueueThought({
      subject: 'Planning',
      description: 'reasoning before retry that spans multiple frames',
    });
    buf.schedule();

    // Only a paced prefix was emitted synchronously; tail is still buffered.
    expect(thoughts.length).toBe(1);
    expect(thoughts[0].subject).toBe('Planning');
    expect(thoughts[0].description.length).toBeLessThan(
      'reasoning before retry that spans multiple frames'.length,
    );

    // Queue some failed-attempt content before retry arrives.
    buf.enqueueContent('partial failed content');
    buf.flushThoughtsAndDiscard();

    expect(thoughts.map((t) => t.description).join('')).toBe(
      'reasoning before retry that spans multiple frames',
    );
    expect(contents).toEqual([]);

    // No further emissions after discard.
    const thoughtCount = thoughts.length;
    vi.advanceTimersByTime(500);
    expect(thoughts.length).toBe(thoughtCount);
    expect(contents).toEqual([]);
  });

  it('cancels pending paced timers cleanly on discard', () => {
    process.env['QWEN_STREAM_SMOOTH'] = '1';
    vi.useFakeTimers();

    const emitted: string[] = [];
    const buf = createStreamEventBuffer({
      throttleMs: 17,
      onContent: (text) => emitted.push(text),
      onImage: () => {},
      onThought: () => {},
    });

    buf.enqueueContent('discardable paced text burst that spans many frames');
    buf.schedule();
    const afterLeading = emitted.length;

    buf.discard();
    vi.advanceTimersByTime(500);
    expect(emitted.length).toBe(afterLeading);
  });
});
