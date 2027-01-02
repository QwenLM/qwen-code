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
  getCachedStringWidth,
  sanitizeTerminalLine,
  toCodePoints,
} from './terminal-text.js';

describe('terminal-text', () => {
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

    it('strips DEL, which the input buffer keeps for its own editing', () => {
      // A one-row cell has no use for it: string-width charges it zero
      // columns while a terminal may act on or render it.
      expect(sanitizeTerminalLine('a\u007fb')).toBe('ab');
      expect(sanitizeTerminalLine('a\u007fb\u007fc')).toBe('abc');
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
