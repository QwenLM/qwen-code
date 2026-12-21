/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';
import type { Transport } from '@modelcontextprotocol/client';
import { createDebugLogger } from '../utils/debugLogger.js';
import { redactMcpServerError } from './mcp-status.js';

export const DEFAULT_MAX_STDERR_BYTES = 8 * 1024;
export const DEFAULT_STDERR_TAIL_MAX_LINES = 10;
export const DEFAULT_STDERR_TAIL_MAX_CHARS = 1024;

export const MAX_CHUNK_FRAGMENTS = 64;
const STDERR_MARKER = '\nstderr:';
const MIDDLE_ELLIPSIS = ' … ';

// Strip string-terminated escape sequences (OSC/DCS/SOS/PM/APC, 7-bit & 8-bit)
// before stripVTControlCharacters, because stripVTControlCharacters leaves DCS
// payloads and unterminated sequences (e.g. from ring truncation) behind.
// Both introducer widths accept either terminator: a 7-bit introducer closed by
// the 8-bit ST (U+009C) is valid, and stopping only at BEL / ESC \ would swallow
// the rest of the tail — including the cause this module exists to surface.
/* eslint-disable no-control-regex */
const OSC_RE = /\u001b\][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g;
const OSC_8BIT_RE = /\u009d[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g;
const STRING_SEQ_RE = /\u001b[PX^_][^\u001b\u009c]*(?:\u001b\\|\u009c)?/g;
const STRING_SEQ_8BIT_RE =
  /[\u0090\u0098\u009e\u009f][^\u001b\u009c]*(?:\u001b\\|\u009c)?/g;
// Residual C0/C1 control chars (including DEL), preserving only LF (\n = 0x0a).
const RESIDUAL_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
/* eslint-enable no-control-regex */
const BIDI_OVERRIDE_RE = /[\u202a-\u202e\u2066-\u2069]/g;

export interface StderrLogger {
  debug: (...args: unknown[]) => void;
}

const defaultLogger = createDebugLogger('MCP_STDERR');

/**
 * Strips ANSI/VT escape sequences (CSI, OSC, DCS, C1) and residual control
 * characters from untrusted subprocess stderr while preserving newline
 * structure for readability.
 */
export function sanitizeStderrText(raw: string): string {
  if (!raw) {
    return '';
  }
  const withoutStrings = raw
    .replace(OSC_RE, '')
    .replace(OSC_8BIT_RE, '')
    .replace(STRING_SEQ_RE, '')
    .replace(STRING_SEQ_8BIT_RE, '')
    // A BEL left after string-sequence removal must go before
    // stripVTControlCharacters: on Node 22 its ANSI regex treats
    // CSI + alphanumerics + BEL as one sequence and eats the message text.
    .replaceAll('\u0007', '');

  const normalized = stripVTControlCharacters(withoutStrings)
    .replace(/\r\n/g, '\n')
    .replace(/\t/g, ' ');

  // A bare CR overwrites the current terminal line instead of starting a new
  // one. Mapping each CR to a newline would let a progress animation (curl,
  // pip, spinners) spend the whole line budget on frames and evict the cause
  // printed before them, so keep only the final segment of each line.
  const collapsed = normalized
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) {
        return line;
      }
      const segments = line.split('\r').filter((segment) => segment.length > 0);
      return segments.length > 0 ? segments[segments.length - 1]! : '';
    })
    .join('\n');

  return collapsed
    .replace(RESIDUAL_CONTROL_RE, '')
    .replace(BIDI_OVERRIDE_RE, '');
}

function utf8ExpectedLength(leadByte: number): number {
  if (leadByte >= 0xc2 && leadByte <= 0xdf) return 2;
  if (leadByte >= 0xe0 && leadByte <= 0xef) return 3;
  if (leadByte >= 0xf0 && leadByte <= 0xf4) return 4;
  return 1;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Keeps the last `maxChars` UTF-16 units without starting on an unpaired low
 * surrogate. Callers guarantee `maxChars >= 1`, so advancing past a low half at
 * the final index yields an empty string rather than a lone surrogate.
 */
export function sliceTailSafeUtf16(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  let start = text.length - maxChars;
  if (isLowSurrogate(text.charCodeAt(start))) {
    start++;
  }
  return text.slice(start);
}

/**
 * Bounds an over-long single value by keeping its head and tail around an
 * explicit elision marker, so a leading error message and a trailing root-cause
 * line both survive. Never splits a surrogate pair at either cut.
 */
export function truncateMiddleSafeUtf16(
  text: string,
  maxChars: number,
): string {
  if (text.length <= maxChars) {
    return text;
  }
  const budget = maxChars - MIDDLE_ELLIPSIS.length;
  if (budget <= 0) {
    return sliceTailSafeUtf16(text, maxChars);
  }
  let headEnd = Math.floor(budget / 2);
  if (headEnd > 0 && isHighSurrogate(text.charCodeAt(headEnd - 1))) {
    headEnd--;
  }
  const tailStart = text.length - (budget - headEnd);
  const safeTailStart = isLowSurrogate(text.charCodeAt(tailStart))
    ? tailStart + 1
    : tailStart;
  return `${text.slice(0, headEnd)}${MIDDLE_ELLIPSIS}${text.slice(safeTailStart)}`;
}

/**
 * Bounded UTF-8 byte ring buffer that retains only the newest `maxBytes` of
 * stderr output and avoids splitting multi-byte UTF-8 sequences when decoded.
 */
export class BoundedStderrBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  /** Consumed prefix of `chunks[0]`; advancing it avoids recopying the head. */
  private headOffset = 0;
  private totalBytes = 0;
  private truncated = false;

  constructor(maxBytes: number = DEFAULT_MAX_STDERR_BYTES) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get wasTruncated(): boolean {
    return this.truncated;
  }

  /** Retained fragment count, so compaction is observable to tests. */
  get chunkCount(): number {
    return this.chunks.length;
  }

  /** Retained views without copying; the head is sliced past its consumed prefix. */
  private retained(): Buffer[] {
    if (this.chunks.length === 0) {
      return [];
    }
    const head = this.chunks[0]!.subarray(this.headOffset);
    if (this.chunks.length === 1) {
      return [head];
    }
    return [head, ...this.chunks.slice(1)];
  }

  append(chunk: Buffer | Uint8Array | string): void {
    if (this.maxBytes === 0) {
      return;
    }
    const buf =
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    if (buf.length === 0) {
      return;
    }

    if (buf.length >= this.maxBytes) {
      // Copy only the retained slice so an oversized incoming slab can be GC'd.
      const sliceStart = buf.length - this.maxBytes;
      if (sliceStart > 0 || this.totalBytes > 0) {
        this.truncated = true;
      }
      this.chunks = [Buffer.from(buf.subarray(sliceStart))];
      this.headOffset = 0;
      this.totalBytes = this.maxBytes;
      return;
    }

    this.chunks.push(Buffer.from(buf));
    this.totalBytes += buf.length;

    let excess = this.totalBytes - this.maxBytes;
    if (excess > 0) {
      this.truncated = true;
      while (excess > 0 && this.chunks.length > 0) {
        const head = this.chunks[0]!;
        const available = head.length - this.headOffset;
        if (excess >= available) {
          this.chunks.shift();
          this.headOffset = 0;
          this.totalBytes -= available;
          excess -= available;
        } else {
          // Consume by offset: a dribbling writer must not recopy the whole
          // retained head on every byte (O(bytes x maxBytes) of memcpy).
          this.headOffset += excess;
          this.totalBytes -= excess;
          excess = 0;
        }
      }
    }

    if (this.chunks.length > MAX_CHUNK_FRAGMENTS) {
      this.chunks = [Buffer.concat(this.retained(), this.totalBytes)];
      this.headOffset = 0;
    }
  }

  toString(): string {
    if (this.totalBytes === 0) {
      return '';
    }
    const parts = this.retained();
    const raw =
      parts.length === 1 ? parts[0]! : Buffer.concat(parts, this.totalBytes);

    let start = 0;
    // Skip any leading UTF-8 continuation bytes left over after ring eviction.
    while (start < raw.length && (raw[start]! & 0xc0) === 0x80) {
      start++;
    }

    // Trim an incomplete trailing multi-byte UTF-8 sequence if sampled mid-char.
    let end = raw.length;
    const minCheck = Math.max(start, end - 3);
    for (let i = end - 1; i >= minCheck; i--) {
      const byte = raw[i]!;
      if ((byte & 0xc0) === 0x80) {
        continue;
      }
      const expected = utf8ExpectedLength(byte);
      if (expected > 1 && end - i < expected) {
        end = i;
      }
      break;
    }

    if (start >= end) {
      return '';
    }
    return raw.subarray(start, end).toString('utf8');
  }

  getTail(
    maxLines: number = DEFAULT_STDERR_TAIL_MAX_LINES,
    maxChars: number = DEFAULT_STDERR_TAIL_MAX_CHARS,
  ): string {
    if (this.totalBytes === 0 || maxLines <= 0 || maxChars <= 0) {
      return '';
    }
    const sanitized = sanitizeStderrText(this.toString());
    if (!sanitized) {
      return '';
    }
    const lines = sanitized.split('\n').map((line) => line.trimEnd());
    let first = 0;
    while (first < lines.length && lines[first]!.trim() === '') {
      first++;
    }
    let last = lines.length - 1;
    while (last >= first && lines[last]!.trim() === '') {
      last--;
    }
    if (first > last) {
      return '';
    }
    const nonEmptySpan = lines.slice(first, last + 1);
    const omittedLines =
      maxLines > 1 && nonEmptySpan.length > maxLines
        ? nonEmptySpan.length - (maxLines - 1)
        : 0;
    let lineMarker =
      omittedLines > 0
        ? `… (${omittedLines} earlier lines omitted)`
        : undefined;
    if (lineMarker && lineMarker.length + 1 >= maxChars) {
      lineMarker = undefined;
    }
    const tailLines =
      lineMarker !== undefined
        ? nonEmptySpan.slice(-(maxLines - 1))
        : nonEmptySpan.length > maxLines
          ? nonEmptySpan.slice(-maxLines)
          : nonEmptySpan;
    const prefix = lineMarker ? `${lineMarker}\n` : '';
    const joined = tailLines.join('\n');
    const budget = maxChars - prefix.length;
    if (joined.length <= budget) {
      return `${prefix}${joined}`;
    }
    const ellipsis = '… ';
    const bounded =
      budget > ellipsis.length + 1
        ? `${ellipsis}${sliceTailSafeUtf16(joined, budget - ellipsis.length).trimStart()}`
        : sliceTailSafeUtf16(joined, budget).trimStart();
    return `${prefix}${bounded}`;
  }
}

interface ReadableLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

const transportStderrBuffers = new WeakMap<Transport, BoundedStderrBuffer>();

/**
 * Always drains `transport.stderr` (regardless of `debugMode`) into a bounded
 * per-transport ring buffer so a noisy stdio MCP server cannot block on a full
 * pipe buffer. When `debugMode` is enabled, chunks are also forwarded to the
 * debug logger.
 */
export function attachStderrDrain(
  transport: Transport,
  serverName: string,
  debugMode: boolean,
  logger: StderrLogger = defaultLogger,
): void {
  if (!transport || transportStderrBuffers.has(transport)) {
    return;
  }
  const maybeStderr = (transport as { stderr?: unknown }).stderr;
  if (
    !maybeStderr ||
    typeof maybeStderr !== 'object' ||
    typeof (maybeStderr as ReadableLike).on !== 'function'
  ) {
    return;
  }

  const stderr = maybeStderr as ReadableLike;
  const buffer = new BoundedStderrBuffer();
  transportStderrBuffers.set(transport, buffer);

  stderr.on('data', (data: unknown) => {
    if (
      typeof data === 'string' ||
      Buffer.isBuffer(data) ||
      data instanceof Uint8Array
    ) {
      buffer.append(data);
      if (debugMode) {
        const stderrStr = (
          typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
        ).trim();
        logger.debug(
          `MCP STDERR (${serverName}):`,
          redactMcpServerError(serverName, stderrStr),
        );
      }
    }
  });

  stderr.on('error', (err: unknown) => {
    if (debugMode) {
      logger.debug(`MCP STDERR stream error (${serverName}):`, err);
    }
  });
}

/**
 * Returns the sanitized tail of stderr captured for `transport`, bounded by
 * line count and character count.
 */
export function getStderrTail(
  transport: Transport | undefined,
  maxLines: number = DEFAULT_STDERR_TAIL_MAX_LINES,
  maxChars: number = DEFAULT_STDERR_TAIL_MAX_CHARS,
): string {
  if (!transport) {
    return '';
  }
  return (
    transportStderrBuffers.get(transport)?.getTail(maxLines, maxChars) ?? ''
  );
}

/**
 * Appends a sanitized stderr tail to an error message without duplicating it.
 */
export function appendStderrContext(
  baseMessage: string,
  stderrTail: string,
): string {
  const tail = stderrTail.trim();
  if (!tail) {
    return baseMessage;
  }
  const block = tail.includes('\n')
    ? `${STDERR_MARKER}\n${tail}`
    : `${STDERR_MARKER} ${tail}`;
  // Collapse only a block this module actually appended. Testing for the marker
  // anywhere in the message would let a server-controlled JSON-RPC error that
  // merely mentions "stderr:" suppress the genuine captured tail.
  if (baseMessage.endsWith(block)) {
    return baseMessage;
  }
  return `${baseMessage}${block}`;
}

/**
 * Enriches an error with any captured stderr tail from `transport`. Preserves
 * the original `Error` reference when no stderr context is added.
 */
export function enrichErrorWithStderr(
  error: unknown,
  transport: Transport | undefined,
  fallbackMessage: string,
): { message: string; error: Error } {
  const tail = getStderrTail(transport);
  const message = appendStderrContext(fallbackMessage, tail);
  if (message === fallbackMessage && error instanceof Error) {
    return { message, error };
  }
  const enriched = new Error(
    message,
    error instanceof Error ? { cause: error } : undefined,
  );
  if (error instanceof Error) {
    for (const key of Object.keys(error)) {
      if (
        key === 'message' ||
        key === 'stack' ||
        key === 'name' ||
        key === 'cause'
      ) {
        continue;
      }
      (enriched as unknown as Record<string, unknown>)[key] = (
        error as unknown as Record<string, unknown>
      )[key];
    }
  }
  return { message, error: enriched };
}
