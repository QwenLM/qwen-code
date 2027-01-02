/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { escapeAnsiCtrlCodes } from '@qwen-code/serve/support/utils/escape-ansi-ctrl-codes.js';
import {
  TEXT_CACHE_MAX_ENTRIES,
  __getTextUtilsCacheSizes,
  clearStringWidthCache,
  clipToWidth,
  cpLen,
  cpSlice,
  getCachedStringWidth,
  sanitizeTerminalLine,
  sanitizeTerminalText,
  stripUnsafeCharacters,
  toCodePoints,
} from '@qwen-code/serve/support/utils/terminal-text.js';

export {
  escapeAnsiCtrlCodes,
  TEXT_CACHE_MAX_ENTRIES,
  __getTextUtilsCacheSizes,
  clearStringWidthCache,
  clipToWidth,
  cpLen,
  cpSlice,
  getCachedStringWidth,
  sanitizeTerminalLine,
  sanitizeTerminalText,
  stripUnsafeCharacters,
  toCodePoints,
};

/**
 * Calculates the maximum *visual* width (terminal cells) of a multi-line
 * ASCII art string. Uses `string-width` semantics via `getCachedStringWidth`
 * so CJK fullwidth characters count as 2 cells and emoji are sized
 * correctly — `.length` would undercount these and let oversized art slip
 * past the width budget that `pickAsciiArtTier` applies.
 * @param asciiArt The ASCII art string.
 * @returns The widest line's terminal-cell width.
 */
export const getAsciiArtWidth = (asciiArt: string): number => {
  if (!asciiArt) {
    return 0;
  }
  const lines = asciiArt.split('\n');
  return Math.max(...lines.map((line) => getCachedStringWidth(line)));
};

/**
 * Truncate text to a display width (terminal cells), appending an ellipsis
 * when clipped. The clip is `clipToWidth` against the budget the ellipsis
 * leaves, so the boundary rule lives in exactly one place. Returns an empty
 * string when even the ellipsis would overflow the budget.
 */
export function truncateToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return '';
  }
  if (getCachedStringWidth(text) <= maxWidth) {
    return text;
  }
  const ellipsis = '…';
  const budget = Math.max(0, maxWidth - getCachedStringWidth(ellipsis));
  return `${clipToWidth(text, budget)}${ellipsis}`;
}

export interface VisualHeightSlice {
  text: string;
  hiddenLinesCount: number;
}

interface SliceTextByVisualHeightOptions {
  minHeight?: number;
  reservedRows?: number;
  overflowDirection?: 'top' | 'bottom';
}

/**
 * Bounds text by terminal visual rows before it reaches Ink/Yoga layout.
 *
 * Explicit newlines and soft wraps caused by narrow terminals both count as
 * visual rows. `overflowDirection: "top"` keeps the newest tail, which is
 * useful for streaming logs; `"bottom"` keeps the beginning, which is useful
 * for task prompts.
 */
export function sliceTextByVisualHeight(
  text: string,
  maxHeight: number | undefined,
  maxWidth: number,
  options: SliceTextByVisualHeightOptions = {},
): VisualHeightSlice {
  if (maxHeight === undefined) {
    return { text, hiddenLinesCount: 0 };
  }

  const targetMaxHeight = Math.max(
    Math.round(maxHeight),
    options.minHeight ?? 1,
  );
  const visibleContentHeight = Math.max(
    1,
    targetMaxHeight - (options.reservedRows ?? 0),
  );
  const visualWidth = Math.max(1, Math.floor(maxWidth));
  const overflowDirection = options.overflowDirection ?? 'top';
  // Ring buffer for overflowDirection === 'top' avoids O(lines * height) shift().
  const visibleLines: string[] = [];
  let ringIndex = 0;
  let visualLineCount = 0;
  let currentLine = '';
  let currentLineWidth = 0;

  const appendVisibleLine = (line: string) => {
    visualLineCount += 1;

    if (overflowDirection === 'bottom') {
      if (visibleLines.length < visibleContentHeight) {
        visibleLines.push(line);
      }
      return;
    }

    if (visibleLines.length < visibleContentHeight) {
      visibleLines.push(line);
    } else {
      visibleLines[ringIndex] = line;
      ringIndex = (ringIndex + 1) % visibleContentHeight;
    }
  };

  const flushCurrentLine = () => {
    appendVisibleLine(currentLine);
    currentLine = '';
    currentLineWidth = 0;
  };

  for (const char of text) {
    if (char === '\n') {
      flushCurrentLine();
      continue;
    }

    const code = char.charCodeAt(0);
    const charWidth =
      code >= 0x20 && code <= 0x7e
        ? 1
        : Math.max(getCachedStringWidth(char), 1);
    if (currentLineWidth > 0 && currentLineWidth + charWidth > visualWidth) {
      flushCurrentLine();
    }

    currentLine += char;
    currentLineWidth += charWidth;
  }

  flushCurrentLine();

  // Compare against `visibleContentHeight`, not `targetMaxHeight`: when a
  // caller asks us to reserve rows for a separate footer/header (e.g. the
  // "...N task lines hidden..." line), the budget for the actual content is
  // `visibleContentHeight` and exceeding it must still trigger truncation.
  if (visualLineCount <= visibleContentHeight) {
    return { text, hiddenLinesCount: 0 };
  }

  const orderedLines =
    overflowDirection === 'top' && ringIndex > 0
      ? [...visibleLines.slice(ringIndex), ...visibleLines.slice(0, ringIndex)]
      : visibleLines;

  return {
    text: orderedLines.join('\n'),
    hiddenLinesCount: visualLineCount - visibleContentHeight,
  };
}

/**
 * Patterns that may indicate sensitive information like API keys, tokens, passwords.
 */
const SENSITIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // API keys with common prefixes
  {
    pattern: /(sk-[a-zA-Z0-9]{20,})/g,
    replacement: 'sk-***REDACTED***',
  },
  {
    pattern: /(api[_-]?key[_-]?[=:]\s*)[a-zA-Z0-9_-]{20,}/gi,
    replacement: '$1***REDACTED***',
  },
  // Bearer tokens
  {
    pattern: /(Bearer\s+)[a-zA-Z0-9._-]+/gi,
    replacement: '$1***REDACTED***',
  },
  // Generic tokens
  {
    pattern: /(token[_-]?[=:]\s*)[a-zA-Z0-9._-]{10,}/gi,
    replacement: '$1***REDACTED***',
  },
  // Passwords in connection strings or assignments
  {
    pattern: /(password[_-]?[=:]\s*)[^\s]+/gi,
    replacement: '$1***REDACTED***',
  },
  {
    pattern: /(pwd[_-]?[=:]\s*)[^\s]+/gi,
    replacement: '$1***REDACTED***',
  },
  // AWS keys
  {
    pattern: /(AKIA[A-Z0-9]{16})/g,
    replacement: '***REDACTED***',
  },
  // Generic secret patterns
  {
    pattern: /(secret[_-]?[=:]\s*)[a-zA-Z0-9._-]{10,}/gi,
    replacement: '$1***REDACTED***',
  },
];

/**
 * Sanitizes text by redacting potentially sensitive information like API keys,
 * tokens, and passwords. Also truncates long text to a maximum length.
 *
 * @param text The text to sanitize
 * @param maxLength Maximum length of the output text (default: 200)
 * @returns Sanitized and truncated text
 */
export function redactSensitiveText(text: string): string {
  let result = text;
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function sanitizeSensitiveText(
  text: string,
  maxLength: number = 200,
): string {
  const result = redactSensitiveText(text);

  // Truncate if too long
  if (result.length > maxLength) {
    if (maxLength <= 3) {
      return result.slice(0, maxLength);
    }
    return result.slice(0, maxLength - 3) + '...';
  }

  return result;
}

// Match standalone C0 controls (incl. TAB/CR/LF/BEL/BS), DEL, and C1 controls.
// `escapeAnsiCtrlCodes` only neutralizes multi-byte ANSI sequences; raw single
// bytes like `\n`, `\r`, BEL, BS slip past it and can still break layouts or
// inject terminal effects when rendered as part of a git-supplied filename.
// The Unicode bidi embedding/isolate controls (U+202A–202E, U+2066–2069) are
// also stripped so a crafted filename can't visually spoof its extension.
/* eslint-disable no-control-regex */
const FILENAME_CONTROL_CHARS_REGEX =
  /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

// Same as FILENAME_CONTROL_CHARS_REGEX minus `\n` (row separator) and `\t`
// (benign indentation), which multi-line display treats as layout.
/* eslint-disable no-control-regex */
const MULTILINE_CONTROL_CHARS_REGEX =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

function escapeControlChar(ch: string): string {
  switch (ch) {
    case '\b':
      return '\\b';
    case '\t':
      return '\\t';
    case '\n':
      return '\\n';
    case '\f':
      return '\\f';
    case '\r':
      return '\\r';
    default: {
      // DEL (0x7F) and C1 controls (0x80-0x9F) are returned as raw bytes by
      // JSON.stringify, which is exactly what we are trying to keep out of
      // rendered output. Hand-roll the \uXXXX escape so every matched code
      // point becomes printable.
      const code = ch.charCodeAt(0);
      return `\\u${code.toString(16).padStart(4, '0')}`;
    }
  }
}

/**
 * Make a git-supplied filename safe to drop into a TUI text node or a
 * stdout / log line. Strips both multi-byte ANSI sequences (via
 * `escapeAnsiCtrlCodes`) and bare control bytes that git happily round-trips
 * through `-z` paths but which would otherwise inject color resets, cursor
 * moves, BEL, or layout-breaking newlines into the rendered output.
 *
 * Use this anywhere a path from `fetchGitDiff`, `fetchGitDiffHunks`, or a
 * file-history backup is rendered to the user.
 */
export function sanitizeFilenameForDisplay(name: string): string {
  return escapeAnsiCtrlCodes(name).replace(
    FILENAME_CONTROL_CHARS_REGEX,
    escapeControlChar,
  );
}

/**
 * Make untrusted multi-line text (e.g. model-generated file contents) safe to
 * render in the TUI while preserving its line structure: neutralizes
 * multi-byte ANSI/VT sequences (via `escapeAnsiCtrlCodes`), then escapes the
 * remaining bare control bytes — BEL, BS, CR, DEL, C1, the 8-bit CSI — as
 * inert, visible text. `\n` and `\t` pass through untouched.
 */
export function sanitizeMultilineForDisplay(text: string): string {
  return escapeAnsiCtrlCodes(text).replace(
    MULTILINE_CONTROL_CHARS_REGEX,
    escapeControlChar,
  );
}
