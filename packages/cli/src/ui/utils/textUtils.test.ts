/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  TEXT_CACHE_MAX_ENTRIES,
  __getTextUtilsCacheSizes,
  clearStringWidthCache,
  clipToWidth,
  clipToWidthFromEnd,
  getCachedStringWidth,
  sanitizeFilenameForDisplay,
  sanitizeMultilineForDisplay,
  sanitizeSensitiveText,
  sanitizeTerminalLine,
  sliceTextByVisualHeight,
  toCodePoints,
  truncateToWidth,
} from './textUtils.js';

describe('textUtils', () => {
  describe('sliceTextByVisualHeight', () => {
    it('returns the original text when maxHeight is undefined', () => {
      const sliced = sliceTextByVisualHeight('a\nb\nc', undefined, 10);
      expect(sliced).toEqual({ text: 'a\nb\nc', hiddenLinesCount: 0 });
    });

    it('keeps the tail when overflowing from the top (default)', () => {
      const sliced = sliceTextByVisualHeight('abcdefghijklmnop', 3, 4, {
        minHeight: 2,
        reservedRows: 1,
        overflowDirection: 'top',
      });

      expect(sliced).toEqual({
        text: 'ijkl\nmnop',
        hiddenLinesCount: 2,
      });
    });

    it('keeps the head when overflowing from the bottom', () => {
      const sliced = sliceTextByVisualHeight('a\nb\nc\nd', 3, 80, {
        overflowDirection: 'bottom',
      });

      expect(sliced).toEqual({
        text: 'a\nb\nc',
        hiddenLinesCount: 1,
      });
    });

    it('counts soft wraps in narrow widths as visual rows', () => {
      const sliced = sliceTextByVisualHeight('aaaa\nbbbbbbbb\ncc', 3, 4, {
        overflowDirection: 'bottom',
      });

      expect(sliced.hiddenLinesCount).toBeGreaterThan(0);
      expect(sliced.text.split('\n').length).toBeLessThanOrEqual(3);
    });

    it('subtracts reservedRows before deciding whether to truncate', () => {
      // With reservedRows=1 and maxHeight=3 the visible content budget is 2.
      // A 3-line input must therefore truncate to 2 rows (not return
      // unchanged just because it fits inside the unreserved 3-row budget).
      const sliced = sliceTextByVisualHeight('a\nb\nc', 3, 80, {
        reservedRows: 1,
        overflowDirection: 'bottom',
      });

      expect(sliced).toEqual({ text: 'a\nb', hiddenLinesCount: 1 });
    });
  });

  describe('sanitizeFilenameForDisplay', () => {
    it('passes clean filenames through unchanged', () => {
      expect(sanitizeFilenameForDisplay('src/foo.ts')).toBe('src/foo.ts');
      expect(sanitizeFilenameForDisplay('packages/cli/src/index.ts')).toBe(
        'packages/cli/src/index.ts',
      );
      expect(sanitizeFilenameForDisplay('文件.txt')).toBe('文件.txt');
      expect(sanitizeFilenameForDisplay('')).toBe('');
    });

    it('escapes C0 control bytes that bypass escapeAnsiCtrlCodes', () => {
      // Bare \n / \r / NUL / BEL / BS slip past the ANSI regex but would
      // still inject layout breaks or terminal effects in `<Text>`.
      expect(sanitizeFilenameForDisplay('a\nb')).toBe('a\\nb');
      expect(sanitizeFilenameForDisplay('a\rb')).toBe('a\\rb');
      expect(sanitizeFilenameForDisplay('a\tb')).toBe('a\\tb');
      expect(sanitizeFilenameForDisplay('a\bb')).toBe('a\\bb');
      expect(sanitizeFilenameForDisplay('a\fb')).toBe('a\\fb');
      expect(sanitizeFilenameForDisplay('a\x00b')).toBe('a\\u0000b');
      expect(sanitizeFilenameForDisplay('a\x07b')).toBe('a\\u0007b');
    });

    it('escapes DEL (0x7F) and C1 control bytes (0x80–0x9F)', () => {
      expect(sanitizeFilenameForDisplay('a\x7fb')).toBe('a\\u007fb');
      expect(sanitizeFilenameForDisplay('a\x80b')).toBe('a\\u0080b');
      expect(sanitizeFilenameForDisplay('a\x9fb')).toBe('a\\u009fb');
    });

    it('escapes Unicode bidi embedding/isolate controls', () => {
      // RLO/LRE (U+202A–202E) and LRI/PDI (U+2066–2069) can visually reorder
      // a filename to spoof its extension (e.g. "report‮fdp.exe" reads as
      // "reportexe.pdf").
      expect(sanitizeFilenameForDisplay('a\u202eb')).toBe('a\\u202eb');
      expect(sanitizeFilenameForDisplay('a\u202ab')).toBe('a\\u202ab');
      expect(sanitizeFilenameForDisplay('a\u2066b')).toBe('a\\u2066b');
      expect(sanitizeFilenameForDisplay('a\u2069b')).toBe('a\\u2069b');
    });

    it('strips multi-byte ANSI CSI sequences', () => {
      // SGR color/reset and cursor movement should not survive to the
      // terminal — `escapeAnsiCtrlCodes` neutralizes the ESC byte, then
      // the control-char pass cleans up any leftover bare C0/C1 bytes.
      const ansi = '\x1b[31mred\x1b[0m';
      const out = sanitizeFilenameForDisplay(ansi);
      expect(out.includes('\x1b')).toBe(false);
      expect(out).toContain('red');
    });

    it('handles a path crafted with mixed C0 controls + ANSI', () => {
      const crafted = `evil\x1b[2K\npath\x00.txt`;
      const out = sanitizeFilenameForDisplay(crafted);
      // No raw C0 / DEL bytes remain in the output.
      for (let i = 0; i < out.length; i++) {
        const code = out.charCodeAt(i);
        expect(code < 0x20 || code === 0x7f).toBe(false);
      }
      expect(out).toContain('evil');
      expect(out).toContain('path');
      expect(out).toContain('.txt');
    });
  });

  describe('sanitizeMultilineForDisplay', () => {
    it('preserves line structure while escaping other control bytes', () => {
      expect(sanitizeMultilineForDisplay('line one\n\tline two')).toBe(
        'line one\n\tline two',
      );
      expect(sanitizeMultilineForDisplay('a\rb\x07c\x9bd')).toBe(
        'a\\rb\\u0007c\\u009bd',
      );
    });

    it('neutralizes ANSI sequences like the filename variant', () => {
      const out = sanitizeMultilineForDisplay('x\x1b[2Jy\nz');
      expect(out.includes('\x1b')).toBe(false);
      expect(out).toContain('\n');
    });
  });

  describe('sanitizeSensitiveText', () => {
    it('should return text unchanged if no sensitive patterns', () => {
      const text = 'Hello, this is a normal prompt';
      expect(sanitizeSensitiveText(text)).toBe(text);
    });

    it('should redact OpenAI-style API keys', () => {
      const text = 'Use API key sk-1234567890abcdefghijklmnopqrstuv for access';
      expect(sanitizeSensitiveText(text)).toBe(
        'Use API key sk-***REDACTED*** for access',
      );
    });

    it('should redact api_key assignments', () => {
      const text = 'api_key=supersecretkey123456789012';
      expect(sanitizeSensitiveText(text)).toBe('api_key=***REDACTED***');
    });

    it('should redact Bearer tokens', () => {
      const text = 'Authorization: Bearer abc123token456xyz';
      expect(sanitizeSensitiveText(text)).toBe(
        'Authorization: Bearer ***REDACTED***',
      );
    });

    it('should redact password assignments', () => {
      const text = 'password=mysecretpassword123';
      expect(sanitizeSensitiveText(text)).toBe('password=***REDACTED***');
    });

    it('should redact AWS access keys', () => {
      const text = 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE';
      expect(sanitizeSensitiveText(text)).toBe(
        'AWS_ACCESS_KEY_ID=***REDACTED***',
      );
    });

    it('should truncate long text', () => {
      const text = 'a'.repeat(300);
      const result = sanitizeSensitiveText(text, 200);
      expect(result.length).toBe(200);
      expect(result.endsWith('...')).toBe(true);
    });

    it('should handle custom max length', () => {
      const text =
        'This is a test prompt with sk-1234567890abcdefghijklmnopqrstuv';
      const result = sanitizeSensitiveText(text, 20);
      expect(result.length).toBe(20);
      expect(result).toBe('This is a test pr...');
    });

    it('should handle empty string', () => {
      expect(sanitizeSensitiveText('')).toBe('');
    });

    it('should redact multiple sensitive patterns', () => {
      const text =
        'api_key=secretkey12345678901234 and password=mypass123 and sk-test123456789012345678901';
      const result = sanitizeSensitiveText(text);
      expect(result).toContain('***REDACTED***');
      expect(result).not.toContain('secretkey12345678901234');
      expect(result).not.toContain('mypass123');
      expect(result).not.toContain('sk-test123456789012345678901');
    });
  });

  describe('truncateToWidth', () => {
    it('returns the full text when it fits the budget', () => {
      expect(truncateToWidth('Color', 12)).toBe('Color');
    });

    it('clips with an ellipsis when over budget', () => {
      expect(truncateToWidth('Target config', 6)).toBe('Targe…');
    });

    it('returns a lone ellipsis at a one-cell budget', () => {
      expect(truncateToWidth('Target config', 1)).toBe('…');
    });

    it('returns empty (no stray ellipsis) at a zero or negative budget', () => {
      expect(truncateToWidth('Target config', 0)).toBe('');
      expect(truncateToWidth('Target config', -3)).toBe('');
    });

    it('bounds CJK text by display width, not character count', () => {
      // 5 CJK characters (10 cells) plus the ellipsis fit an 11-cell budget.
      expect(truncateToWidth('目标配置参数设置', 11)).toBe('目标配置参…');
    });
  });

  describe('clipToWidth', () => {
    it('returns the full text when it fits the budget', () => {
      expect(clipToWidth('Color', 12)).toBe('Color');
      expect(clipToWidth('Color', 5)).toBe('Color');
    });

    it('clips to plain columns with no ellipsis when over budget', () => {
      expect(clipToWidth('Target config', 6)).toBe('Target');
    });

    it('returns empty at a zero or negative budget', () => {
      expect(clipToWidth('Target config', 0)).toBe('');
      expect(clipToWidth('Target config', -3)).toBe('');
    });

    it('bounds CJK text by display width, not character count', () => {
      expect(clipToWidth('目标配置参数设置', 10)).toBe('目标配置参');
      // A double-width cell that would straddle the budget is dropped whole.
      expect(clipToWidth('目标配置参数设置', 9)).toBe('目标配置');
      expect(clipToWidth('ab目', 3)).toBe('ab');
    });
  });

  describe('clipToWidthFromEnd', () => {
    it('returns the full text when it fits the budget', () => {
      expect(clipToWidthFromEnd('Color', 12)).toBe('Color');
      expect(clipToWidthFromEnd('Color', 5)).toBe('Color');
    });

    it('keeps the tail when over budget, with no ellipsis', () => {
      expect(clipToWidthFromEnd('Target config', 6)).toBe('config');
    });

    it('returns empty at a zero or negative budget', () => {
      expect(clipToWidthFromEnd('Target config', 0)).toBe('');
      expect(clipToWidthFromEnd('Target config', -3)).toBe('');
    });

    it('bounds CJK text by display width, not character count', () => {
      const text = '目标配置参数设置';
      // 8 double-width characters (16 cells). Each character is kept or dropped
      // whole, so the tail is the longest suffix that fits the cell budget.
      expect(clipToWidthFromEnd(text, 9)).toBe('参数设置');
      expect(clipToWidthFromEnd(text, 10)).toBe('置参数设置');
      expect(clipToWidthFromEnd(text, 13)).toBe('配置参数设置');
      expect(clipToWidthFromEnd(text, 15)).toBe('标配置参数设置');
      expect(clipToWidthFromEnd(text, 16)).toBe(text);
      expect(clipToWidthFromEnd('ab目', 3)).toBe('b目');
    });
  });

  describe('sanitizeTerminalLine', () => {
    it('flattens the TAB/CR/LF the input buffer keeps into single spaces', () => {
      // A surviving newline paints a second physical row the caller's width
      // budget never charged.
      expect(sanitizeTerminalLine(' first\n> /evil fake row')).toBe(
        ' first > /evil fake row',
      );
      expect(sanitizeTerminalLine('a\tb\rc\n\nd')).toBe('a b c d');
    });

    it('strips the bidi override and isolate characters', () => {
      expect(sanitizeTerminalLine('Ev\u202eil\u202c')).toBe('Evil');
      expect(sanitizeTerminalLine('\u2066gnirts\u2069')).toBe('gnirts');
    });

    it('still strips ANSI sequences and the remaining control bytes', () => {
      expect(sanitizeTerminalLine('\u001b[31mred\u001b[0m\x07')).toBe('red');
    });
  });

  describe('text cache bounds', () => {
    it('does not grow the caches for ASCII fast-path input', () => {
      const before = __getTextUtilsCacheSizes();
      getCachedStringWidth('plain-ascii-input');
      toCodePoints('plain-ascii-input');
      expect(__getTextUtilsCacheSizes()).toEqual(before);
    });

    it('bounds the code points cache and keeps results correct', () => {
      const probe = (i: number) => `cache-bound-probe-${i}-é`;
      for (let i = 0; i < TEXT_CACHE_MAX_ENTRIES + 50; i++) {
        toCodePoints(probe(i));
      }

      expect(TEXT_CACHE_MAX_ENTRIES).toBe(500);
      expect(__getTextUtilsCacheSizes().codePoints).toBe(
        TEXT_CACHE_MAX_ENTRIES,
      );

      const fresh = 'fresh-é-probe';
      expect(toCodePoints(fresh)).toEqual(Array.from(fresh));
      // An evicted key must recompute to the same result.
      expect(toCodePoints(probe(0))).toEqual(Array.from(probe(0)));
    });

    it('bounds the string width cache and keeps widths correct', () => {
      const probe = (i: number) => `width-bound-probe-${i}-é`;
      for (let i = 0; i < TEXT_CACHE_MAX_ENTRIES + 50; i++) {
        getCachedStringWidth(probe(i));
      }

      expect(__getTextUtilsCacheSizes().stringWidth).toBe(
        TEXT_CACHE_MAX_ENTRIES,
      );

      expect(getCachedStringWidth('héllo')).toBe(5);
      expect(getCachedStringWidth('目标')).toBe(4);
    });

    it('does not cache long string width keys', () => {
      clearStringWidthCache();
      const longCjk = '目'.repeat(1001);

      expect(getCachedStringWidth(longCjk)).toBe(2002);
      expect(__getTextUtilsCacheSizes().stringWidth).toBe(0);
    });

    it('caches string width keys at the length limit', () => {
      clearStringWidthCache();
      const limitCjk = '目'.repeat(1000);

      expect(getCachedStringWidth(limitCjk)).toBe(2000);
      expect(__getTextUtilsCacheSizes().stringWidth).toBe(1);
    });
  });
});
