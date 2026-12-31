/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import stripAnsi from 'strip-ansi';
import {
  ColorDiff,
  ColorFile,
  MAX_DIFF_LINE_LENGTH,
  truncateDiffLine,
  clearHighlightCache,
  type Hunk,
} from './color-diff.js';

describe('color-diff rendering guards', () => {
  beforeEach(() => {
    clearHighlightCache();
  });

  describe('truncateDiffLine', () => {
    it('returns lines within maxLength unchanged', () => {
      const exact = 'a'.repeat(MAX_DIFF_LINE_LENGTH);
      expect(truncateDiffLine(exact)).toEqual({
        code: exact,
        truncatedChars: 0,
      });
    });

    it('truncates lines exceeding maxLength and reports truncatedChars', () => {
      const longLine = 'x'.repeat(MAX_DIFF_LINE_LENGTH + 500);
      const result = truncateDiffLine(longLine);
      expect(result.code.length).toBe(MAX_DIFF_LINE_LENGTH);
      expect(result.truncatedChars).toBe(500);
    });

    it('does not split UTF-16 surrogate pairs at the boundary', () => {
      // Place a surrogate pair (length 2) straddling the cut boundary at index 9..10
      const line = 'a'.repeat(9) + '🚀' + 'b'.repeat(5);
      const result = truncateDiffLine(line, 10);
      expect(result.code).toBe('a'.repeat(9));
      expect(result.truncatedChars).toBe(7);
      // Verify no lone high surrogate at end
      const lastCharCode = result.code.charCodeAt(result.code.length - 1);
      expect(lastCharCode < 0xd800 || lastCharCode > 0xdbff).toBe(true);
    });
  });

  describe('pre-truncation and linear wrap on huge lines', () => {
    it('bounds 200KB single-line ColorFile rendering with truncation suffix', () => {
      const hugeLine = JSON.stringify({ payload: 'a'.repeat(200_000) });
      const start = performance.now();
      const lines = new ColorFile(hugeLine, 'huge.json').render(
        'dark',
        80,
        false,
      );
      const elapsedMs = performance.now() - start;

      expect(lines).not.toBeNull();
      const plain = stripAnsi(lines!.join(''));
      expect(plain).toContain(`[+${hugeLine.length - MAX_DIFF_LINE_LENGTH} chars]`);
      // Was ~8.8s before fix; guard against quadratic regression without CI flakiness
      expect(elapsedMs).toBeLessThan(2000);
    });

    it('bounds 200KB single-line ColorDiff rendering and word-diff spikes', () => {
      const oldLine = Array.from({ length: 5000 }, (_, i) => `old${i}`).join(
        ' ',
      );
      const newLine = Array.from({ length: 5000 }, (_, i) => `new${i}`).join(
        ' ',
      );
      const hunk: Hunk = {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: [`-${oldLine}`, `+${newLine}`],
      };

      const start = performance.now();
      const lines = new ColorDiff(hunk, null, 'data.txt').render(
        'dark',
        80,
        false,
      );
      const elapsedMs = performance.now() - start;

      expect(lines).not.toBeNull();
      const plain = stripAnsi(lines!.join('\n'));
      expect(plain).toContain('old0');
      expect(plain).toContain('new0');
      expect(plain).toContain('chars]');
      expect(elapsedMs).toBeLessThan(2000);
    });

    it('degrades highlighting cleanly when quadratic budget is exceeded across many long lines', () => {
      // 30 lines of 1800 chars each (~30 * 3.24M = 97M > 16M budget)
      const longLine = `const v = "${'k'.repeat(1780)}";`;
      const code = Array.from({ length: 30 }, () => longLine).join('\n');

      const start = performance.now();
      const lines = new ColorFile(code, 'bundle.js').render('dark', 100, false);
      const elapsedMs = performance.now() - start;

      expect(lines).not.toBeNull();
      expect(lines!.length).toBeGreaterThanOrEqual(30);
      expect(elapsedMs).toBeLessThan(2000);
    });
  });

  describe('Unicode and theme cache correctness', () => {
    it('wraps CJK and emoji lines cleanly without splitting graphemes', () => {
      const hunk: Hunk = {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: ['+你好世界测试👨‍👩‍👧‍👦继续文本'],
      };
      const lines = new ColorDiff(hunk, null, 'notes.txt').render(
        'dark',
        16,
        false,
      );
      expect(lines).not.toBeNull();
      const joined = stripAnsi(lines!.join(''));
      expect(joined).toContain('你好');
      expect(joined).toContain('👨‍👩‍👧‍👦');
      expect(joined).toContain('继续文本');
    });

    it('does not corrupt cached highlight tokens across ANSI dim and dark renders', () => {
      const hunk: Hunk = {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: [' const answer = 42;'],
      };
      const first = new ColorDiff(hunk, null, 'a.ts').render('ansi', 80, false);
      const second = new ColorDiff(hunk, null, 'a.ts').render(
        'dark',
        80,
        false,
      );
      const third = new ColorDiff(hunk, null, 'a.ts').render('dark', 80, false);

      expect(first).not.toBeNull();
      expect(second).toEqual(third);
      expect(stripAnsi(second!.join(''))).toContain('const answer = 42;');
    });
  });
});
