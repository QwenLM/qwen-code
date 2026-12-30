/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';

// C0/C1 control chars (incl. DEL) left behind after escape-sequence stripping.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Strips terminal escape/control sequences from untrusted text: removes ANSI/VT
 * escape sequences (via Node's `stripVTControlCharacters`) and then any residual
 * C0/C1 control characters (including DEL).
 *
 * Use this for ANY untrusted string that may reach a terminal — marketplace
 * metadata rendered in the TUI, values interpolated into error messages, etc.
 * Centralised here so the rule can't drift between call sites: a bypass fixed
 * here is fixed everywhere instead of leaving a stale near-duplicate vulnerable.
 */
export function stripAnsiAndControl(text: string): string {
  return stripVTControlCharacters(text).replace(CONTROL_CHARS_RE, '');
}

/**
 * Whitespace runs collapse to a single space rather than being deleted, so a
 * multi-line provider body keeps its token boundaries — `stripAnsiAndControl`
 * removes `\n`/`\r`/`\t` outright, which would weld adjacent tokens into ones
 * that never existed. The result is still single-line, so it cannot forge the
 * blank-line separator this string is later spliced into.
 *
 * The Unicode format class is dropped on top of the escape/control strip:
 * `\p{Cf}` covers the characters that reorder a row (U+202E) or hide text
 * (zero-width), which `stripAnsiAndControl` leaves alone and which would
 * otherwise survive into text that is rendered for a human and grepped by
 * later consumers. The join controls are kept: U+200C and U+200D are part of
 * a glyph in Persian, Urdu and emoji sequences, as the other cleaners of
 * model text keep them. This is *not* the same pass as
 * `sanitizeDescription`, which strips before it collapses whitespace and so
 * welds the token boundaries this step exists to keep.
 */
export function collapseModelErrorText(text: string): string {
  return stripAnsiAndControl(text.replace(/\s+/g, ' '))
    .replace(/(?!\p{Join_Control})\p{Cf}/gu, '')
    .trim();
}

/**
 * Bound `text` at `max` characters, ending in `…` when it is cut. The cut is
 * snapped off a high surrogate: the result is persisted into chat history and
 * the JSONL transcript, where an unpaired surrogate serializes as a lone
 * `\udXXX` and renders as U+FFFD — mojibake in the one field #13597 added to
 * make a failure readable. `truncateWorkflowText` and
 * `truncateNotificationLabel` hold the same invariant.
 */
export function boundModelErrorText(text: string, max: number): string {
  if (text.length <= max) return text;
  const before = text.charCodeAt(max - 1);
  const end = before >= 0xd800 && before <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}

/**
 * Whether `stripAnsiAndControl` would change `text`, found without building the
 * stripped copy: every sequence it strips holds a C0/C1 control character.
 */
export function containsControlCharacters(text: string): boolean {
  return text.search(CONTROL_CHARS_RE) !== -1;
}

/**
 * Safely replaces text with literal strings, avoiding ECMAScript GetSubstitution issues.
 * Escapes $ characters to prevent template interpretation.
 */
export function safeLiteralReplace(
  str: string,
  oldString: string,
  newString: string,
): string {
  if (oldString === '' || !str.includes(oldString)) {
    return str;
  }

  if (!newString.includes('$')) {
    return str.replaceAll(oldString, newString);
  }

  const escapedNewString = newString.replaceAll('$', '$$$$');
  return str.replaceAll(oldString, escapedNewString);
}

/**
 * Checks if a Buffer is likely binary by testing for the presence of a NULL byte.
 * The presence of a NULL byte is a strong indicator that the data is not plain text.
 * @param data The Buffer to check.
 * @param sampleSize The number of bytes from the start of the buffer to test.
 * @returns True if a NULL byte is found, false otherwise.
 */
export function isBinary(
  data: Buffer | null | undefined,
  sampleSize = 512,
): boolean {
  if (!data) {
    return false;
  }

  const sample = data.length > sampleSize ? data.subarray(0, sampleSize) : data;

  for (const byte of sample) {
    // The presence of a NULL byte (0x00) is one of the most reliable
    // indicators of a binary file. Text files should not contain them.
    if (byte === 0) {
      return true;
    }
  }

  // If no NULL bytes were found in the sample, we assume it's text.
  return false;
}

/**
 * Normalizes text content by stripping the UTF-8 BOM and converting all CRLF (\r\n)
 * or standalone CR (\r) line endings to LF (\n).
 *
 * This is crucial for cross-platform compatibility, particularly to prevent parsing
 * failures on Windows where files may be saved with CRLF line endings.
 *
 * @param content The raw text content to normalize
 * @returns The normalized string with uniform \n line endings
 */
export function normalizeContent(content: string): string {
  // Strip UTF-8 BOM to ensure string processing starts at the first real character.
  let normalized = content.replace(/^\uFEFF/, '');

  // Normalize line endings to LF (\n).
  normalized = normalized.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  return normalized;
}

/**
 * Removes HTML comments from text that is about to be injected into a prompt.
 *
 * The strip is iterative so adjacent or malformed-looking sequences (e.g.
 * `<!-- A --><!-- B -->`) fully clear. Any residual unclosed `<!--` marker is
 * removed too: not a security issue in a system-prompt context (the output is
 * never rendered as HTML), but leaving it would waste tokens and trip static
 * analyzers (CodeQL flags "incomplete multi-character sanitization" without
 * this step).
 */
export function stripHtmlComments(content: string): string {
  let result = content;
  let prev: string;
  do {
    prev = result;
    result = prev.replace(/<!--[\s\S]*?-->/g, '');
  } while (result !== prev);
  return result.replace(/<!--/g, '');
}
