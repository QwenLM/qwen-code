/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import stripAnsi from 'strip-ansi';
import { escapeAnsiCtrlCodes } from './escape-ansi-ctrl-codes.js';
import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';

/*
 * -------------------------------------------------------------------------
 *  Unicode‑aware helpers (work at the code‑point level rather than UTF‑16
 *  code units so that surrogate‑pair emoji count as one "column".)
 * ---------------------------------------------------------------------- */

// Cache for code points to reduce GC pressure
const codePointsCache = new Map<string, string[]>();
const MAX_STRING_LENGTH_TO_CACHE = 1000;

/** Max entries in each text cache before eviction */
export const TEXT_CACHE_MAX_ENTRIES = 500;

/**
 * Evict oldest entry if a cache reaches the soft cap.
 * Map iteration order is insertion order, so the first key is the oldest.
 */
function evictOldestTextCacheEntry<K, V>(cache: Map<K, V>): void {
  if (cache.size >= TEXT_CACHE_MAX_ENTRIES) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) {
      cache.delete(firstKey);
    }
  }
}

export function toCodePoints(str: string): string[] {
  // ASCII fast path - check if all chars are ASCII (0-127)
  let isAscii = true;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) {
      isAscii = false;
      break;
    }
  }
  if (isAscii) {
    return str.split('');
  }

  // Cache short strings
  if (str.length <= MAX_STRING_LENGTH_TO_CACHE) {
    const cached = codePointsCache.get(str);
    if (cached) {
      return cached;
    }
  }

  const result = Array.from(str);

  // Cache result (bounded; oldest entry evicted at the cap)
  if (str.length <= MAX_STRING_LENGTH_TO_CACHE) {
    evictOldestTextCacheEntry(codePointsCache);
    codePointsCache.set(str, result);
  }

  return result;
}

// V8 short-circuits this regex in O(1) on one-byte (Latin-1/ASCII) strings.
const SURROGATE_RE = /[\uD800-\uDFFF]/;

function hasSurrogate(str: string): boolean {
  return SURROGATE_RE.test(str);
}

export function cpLen(str: string): number {
  if (!hasSurrogate(str)) {
    return str.length;
  }
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < str.length &&
      str.charCodeAt(i + 1) >= 0xdc00 &&
      str.charCodeAt(i + 1) <= 0xdfff
    ) {
      i++;
    }
    count++;
  }
  return count;
}

export function cpSlice(str: string, start: number, end?: number): string {
  if (!hasSurrogate(str)) {
    return str.slice(start, end);
  }
  // Slice by code‑point indices and re‑join.
  const arr = toCodePoints(str).slice(start, end);
  return arr.join('');
}

/**
 * Strip characters that can break terminal rendering.
 *
 * Uses Node.js built-in stripVTControlCharacters to handle VT sequences,
 * then filters remaining control characters that can disrupt display.
 *
 * Characters stripped:
 * - ANSI escape sequences (via strip-ansi)
 * - VT control sequences (via Node.js util.stripVTControlCharacters)
 * - C0 control chars (0x00-0x1F) except TAB/CR/LF which are handled elsewhere
 * - C1 control chars (0x80-0x9F) that can cause display issues
 *
 * Characters preserved:
 * - All printable Unicode including emojis
 * - DEL (0x7F) - handled functionally by applyOperations, not a display issue
 * - TAB (0x09) - needed for pasted tab-separated data (e.g. from spreadsheets)
 * - CR/LF (0x0D/0x0A) - needed for line breaks
 */
export function stripUnsafeCharacters(str: string): string {
  const strippedAnsi = stripAnsi(str);
  const strippedVT = stripVTControlCharacters(strippedAnsi);

  return toCodePoints(strippedVT)
    .filter((char) => {
      const code = char.codePointAt(0);
      if (code === undefined) return false;

      // Preserve TAB/CR/LF for line handling and pasted tabular data
      if (code === 0x09 || code === 0x0a || code === 0x0d) return true;

      // Remove C0 control chars (except CR/LF) that can break display
      // Examples: BELL(0x07) makes noise, BS(0x08) moves cursor, VT(0x0B), FF(0x0C)
      if (code >= 0x00 && code <= 0x1f) return false;

      // Remove C1 control chars (0x80-0x9f) - legacy 8-bit control codes
      if (code >= 0x80 && code <= 0x9f) return false;

      // Preserve DEL (0x7f) - it's handled functionally by applyOperations as backspace
      // and doesn't cause rendering issues when displayed

      // Preserve all other characters including Unicode/emojis
      return true;
    })
    .join('');
}

// String width caching for performance optimization
const stringWidthCache = new Map<string, number>();

/**
 * Cached version of stringWidth function for better performance.
 * Bounded with oldest-entry eviction so long sessions cannot grow it
 * without limit.
 */
export const getCachedStringWidth = (str: string): number => {
  // ASCII printable chars have width 1
  if (/^[\x20-\x7E]*$/.test(str)) {
    return str.length;
  }

  if (str.length > MAX_STRING_LENGTH_TO_CACHE) {
    return stringWidth(str);
  }

  if (stringWidthCache.has(str)) {
    return stringWidthCache.get(str)!;
  }

  const width = stringWidth(str);
  evictOldestTextCacheEntry(stringWidthCache);
  stringWidthCache.set(str, width);

  return width;
};

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

/**
 * The first `maxWidth` display columns of `text`, with no ellipsis.
 * Grapheme- and width-aware (via `getCachedStringWidth`) so CJK text — two
 * cells per character — is bounded correctly, and a double-width cell that
 * would straddle the budget is dropped whole. For the case where the clipped
 * text is followed by something that owns the next column.
 */
export function clipToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return '';
  }
  if (getCachedStringWidth(text) <= maxWidth) {
    return text;
  }
  let width = 0;
  let result = '';
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const segmentWidth = getCachedStringWidth(segment);
    if (width + segmentWidth > maxWidth) {
      break;
    }
    result += segment;
    width += segmentWidth;
  }
  return result;
}

/**
 * Clear the string width cache
 */
export const clearStringWidthCache = (): void => {
  stringWidthCache.clear();
};

/**
 * Report current sizes of the module-level text caches.
 * @internal — only used in tests to verify cache bounds.
 */
export const __getTextUtilsCacheSizes = (): {
  codePoints: number;
  stringWidth: number;
} => ({
  codePoints: codePointsCache.size,
  stringWidth: stringWidthCache.size,
});

// Bare C0 control bytes (plus DEL / C1) that `escapeAnsiCtrlCodes` (ansi-regex)
// leaves untouched because they carry no ESC prefix — BEL \x07, BS \x08,
// VT \x0b, FF \x0c, CR \x0d, SO \x0e, SI \x0f, etc. TAB (\x09) and LF (\x0a)
// are intentionally preserved: they legitimately structure multi-line output.
// eslint-disable-next-line no-control-regex
const BARE_C0_CONTROL_CHARS_REGEX = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// Unicode bidirectional override / isolate characters (the "Trojan Source"
// attack class, CVE-2021-42572) that can visually reorder rendered text.
const BIDI_OVERRIDE_CHARS_REGEX = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Full sanitization for raw, untrusted text about to be rendered into a
 * terminal `<Text>` (e.g. tool output in the Ctrl+O transcript, or a caught
 * error message). Three passes: (1) neutralize ESC-prefixed ANSI sequences
 * (alt-screen exit, OSC 52 clipboard, …); (2) strip bare C0/C1 control bytes
 * ansi-regex misses, keeping only TAB/LF; (3) strip bidi override/isolate chars
 * (Trojan Source). Single source of truth so every render site stays aligned.
 */
export function sanitizeTerminalText(value: string): string {
  return escapeAnsiCtrlCodes(value)
    .replace(BARE_C0_CONTROL_CHARS_REGEX, '')
    .replace(BIDI_OVERRIDE_CHARS_REGEX, '');
}

/**
 * `stripUnsafeCharacters` for a run that must paint as one physical row (a
 * completion hint or badge): the same ANSI/VT/C0/C1 strip, then the bidi
 * override/isolate range (Trojan Source) goes too, and the TAB/CR/LF that
 * sanitizer keeps for pasted data flatten to single spaces — a surviving
 * newline paints a second row the caller's width budget never charged. DEL
 * goes as well: the input buffer keeps it for its own editing, but a row
 * charges it zero columns while a terminal may act on it (#17386 R12-1).
 */
export function sanitizeTerminalLine(value: string): string {
  return stripUnsafeCharacters(value)
    .replace(BIDI_OVERRIDE_CHARS_REGEX, '')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\u007f/g, '');
}
