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
  STREAM_PACER_FRAME_MS,
} from './stream-pacer.js';

describe('stream-pacer', () => {
  it('drains a network burst smoothly across multiple 60fps frames without losing characters', () => {
    const pacer = createStreamPacer(STREAM_PACER_FRAME_MS);
    const burst =
      '这是一段模拟上游代理突发返回的一整段中文文本内容，测试丝滑流式输出效果。';
    let now = 1000;
    pacer.noteArrival(burst.length, now);

    const emitted: string[] = [];
    let rest = burst;
    while (rest.length > 0) {
      const step = pacer.takeSlice(rest, now);
      expect(step.emit.length).toBeGreaterThan(0);
      emitted.push(step.emit);
      rest = step.rest;
      now += STREAM_PACER_FRAME_MS;
    }

    // Should spread across multiple frames rather than dumping in 1 frame.
    expect(emitted.length).toBeGreaterThanOrEqual(4);
    expect(emitted.join('')).toBe(burst);
  });

  it('accelerates proportionally on large backlogs so fast models never lag behind', () => {
    const pacer = createStreamPacer(STREAM_PACER_FRAME_MS);
    const hugeBurst = 'a'.repeat(400);
    pacer.noteArrival(hugeBurst.length, 1000);

    const first = pacer.takeSlice(hugeBurst, 1000);
    // Large backlog (~400 chars) drains fast (~50+ chars on frame 1), not fixed 1-2 chars.
    expect(first.emit.length).toBeGreaterThanOrEqual(40);
    expect(first.emit.length).toBeLessThan(hugeBurst.length);
  });

  it('never splits UTF-16 surrogate pairs, ZWJ emoji sequences, CRLF, or ANSI CSI escapes', () => {
    // Rocket emoji is a surrogate pair (length 2).
    const emoji = '🚀ok';
    expect(snapPacedIndex(emoji, 1)).toBe(2);
    expect(emoji.slice(0, snapPacedIndex(emoji, 1))).toBe('🚀');

    // Family/ZWJ emoji stays whole.
    const zwj = '👩\u200d💻done';
    expect(zwj.slice(0, snapPacedIndex(zwj, 1))).toBe('👩\u200d💻');

    // CRLF never tears.
    const crlf = 'a\r\nb';
    expect(snapPacedIndex(crlf, 2)).toBe(3);

    // ANSI CSI escape never tears mid-sequence.
    const ansi = '\x1b[38;2;139;124;246mhi';
    expect(snapPacedIndex(ansi, 4)).toBe('\x1b[38;2;139;124;246m'.length);
  });

  it('respects TTY, CI, VITEST, NO_COLOR, and QWEN_STREAM_SMOOTH overrides', () => {
    expect(shouldUseSmoothStreamPacing({}, true)).toBe(true);
    expect(shouldUseSmoothStreamPacing({}, false)).toBe(false);
    expect(shouldUseSmoothStreamPacing({ CI: '1' }, true)).toBe(false);
    expect(shouldUseSmoothStreamPacing({ VITEST: 'true' }, true)).toBe(false);
    expect(shouldUseSmoothStreamPacing({ NO_COLOR: '1' }, true)).toBe(false);
    expect(shouldUseSmoothStreamPacing({ QWEN_STREAM_SMOOTH: '0' }, true)).toBe(
      false,
    );
    expect(
      shouldUseSmoothStreamPacing(
        { CI: '1', VITEST: 'true', QWEN_STREAM_SMOOTH: '1' },
        false,
      ),
    ).toBe(true);
  });
});
