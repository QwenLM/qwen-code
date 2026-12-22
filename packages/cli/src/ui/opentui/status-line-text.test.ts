/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { RGBA } from '@opentui/core';
import { splitStyledText, statusLineStyledText } from './status-line-text.js';

describe('splitStyledText', () => {
  it('splits ANSI status text at visible offsets without losing the tier style', () => {
    const value =
      '\u001b[31mqwen3-coder-plus \u001b[38;2;0;255;0mhigh\u001b[0m · extra';
    const visible = 'qwen3-coder-plus high · extra';
    const start = visible.indexOf('high');
    const [before, effort, after] = splitStyledText(
      statusLineStyledText(value, { dim: false }),
      start,
      start + 'high'.length,
    );

    const text = (styled: { chunks: Array<{ text: string }> }) =>
      styled.chunks.map((chunk) => chunk.text).join('');

    expect(text(before)).toBe('qwen3-coder-plus ');
    expect(text(effort)).toBe('high');
    expect(text(after)).toBe(' · extra');
    expect(effort.chunks[0]?.fg?.equals(RGBA.fromInts(0, 255, 0))).toBe(true);
  });

  it('splits one styled chunk at a visible boundary and keeps its style', () => {
    const value = '\u001b[38;2;0;255;0mqwen3-coder-plus high\u001b[0m';
    const visible = 'qwen3-coder-plus high';
    const start = visible.indexOf('high');
    const [before, effort, after] = splitStyledText(
      statusLineStyledText(value, { dim: false }),
      start,
      start + 'high'.length,
    );

    const text = (styled: { chunks: Array<{ text: string }> }) =>
      styled.chunks.map((chunk) => chunk.text).join('');

    expect(text(before)).toBe('qwen3-coder-plus ');
    expect(text(effort)).toBe('high');
    expect(text(after)).toBe('');
    expect(effort.chunks[0]?.fg?.equals(RGBA.fromInts(0, 255, 0))).toBe(true);
  });
});
