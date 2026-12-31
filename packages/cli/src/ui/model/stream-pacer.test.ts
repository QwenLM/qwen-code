/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createStreamPacer,
  shouldUseSmoothStreamPacing,
  snapPacedIndex,
} from './stream-pacer.js';

describe('stream-pacer', () => {
  it('smoothly spreads bursty arrivals across multiple 16ms frames', () => {
    const pacer = createStreamPacer(16);
    const burst =
      'Hello world! This is a bursty SSE chunk that should glide smoothly across frames instead of jumping all at once.';
    pacer.noteArrival(burst.length, 100);

    let remaining = burst;
    const slices: string[] = [];
    let now = 100;
    while (remaining.length > 0 && slices.length < 200) {
      const { emit, rest } = pacer.takeSlice(remaining, now);
      expect(emit.length).toBeGreaterThan(0);
      slices.push(emit);
      remaining = rest;
      now += 16;
    }

    expect(remaining).toBe('');
    expect(slices.join('')).toBe(burst);
    // Should spread across several frames rather than dumping in 1 frame.
    expect(slices.length).toBeGreaterThanOrEqual(4);
    expect(slices[0].length).toBeLessThan(burst.length);
  });

  it('catches up proportionally when a large backlog arrives', () => {
    const pacer = createStreamPacer(16);
    const bigBurst = 'x'.repeat(1200);
    pacer.noteArrival(bigBurst.length, 0);

    const { emit, rest } = pacer.takeSlice(bigBurst, 16);
    // Proportional catch-up should emit a meaningful portion so lag stays bounded.
    expect(emit.length).toBeGreaterThan(100);
    expect(emit.length + rest.length).toBe(bigBurst.length);
  });

  it('never splits extended grapheme clusters at any interior code-unit boundary', () => {
    const clusters = [
      '😀', // surrogate pair
      '👨‍👩‍👧‍👦', // multi-ZWJ family emoji (including cuts immediately after U+200D)
      '👍🏽', // skin-tone modifier
      '🇺🇸', // regional indicator flag
      '1️⃣', // keycap sequence
      'e\u0301', // combining acute accent
      'कि', // Devanagari consonant + vowel sign
      'بّ', // Arabic letter + shadda
      '\r\n', // CRLF
    ];

    for (const cluster of clusters) {
      const text = `${cluster}Z`;
      for (let cut = 1; cut < cluster.length; cut++) {
        expect(snapPacedIndex(text, cut)).toBe(cluster.length);
      }
    }
  });

  it('never splits CSI (semicolon & colon), OSC (BEL & ST), charset, or 2-byte ESC sequences', () => {
    const sequences = [
      '\x1b[38;5;208m', // semicolon CSI
      '\x1b[38:2:255:0:0m', // colon CSI
      '\x1b]8;;https://example.com\x07', // OSC terminated by BEL
      '\x1b]8;;https://example.com\x1b\\', // OSC terminated by ST
      '\x1b(B', // ESC charset designator
      '\x1b7', // 2-byte ESC save cursor
    ];

    for (const seq of sequences) {
      const text = `${seq}ok`;
      for (let cut = 1; cut < seq.length; cut++) {
        expect(snapPacedIndex(text, cut)).toBe(seq.length);
      }
    }
  });

  it('respects TTY, CI, NO_COLOR, VITEST, and QWEN_STREAM_SMOOTH env gates', () => {
    expect(shouldUseSmoothStreamPacing({}, true)).toBe(true);
    expect(shouldUseSmoothStreamPacing({}, false)).toBe(false);
    expect(shouldUseSmoothStreamPacing({ CI: '1' }, true)).toBe(false);
    expect(shouldUseSmoothStreamPacing({ NO_COLOR: '1' }, true)).toBe(false);
    expect(shouldUseSmoothStreamPacing({ VITEST: 'true' }, true)).toBe(false);
    expect(shouldUseSmoothStreamPacing({ QWEN_STREAM_SMOOTH: '0' }, true)).toBe(
      false,
    );
    expect(
      shouldUseSmoothStreamPacing({ CI: '1', QWEN_STREAM_SMOOTH: '1' }, false),
    ).toBe(true);
  });
});
