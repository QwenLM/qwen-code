/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';
import type { Transport } from '@modelcontextprotocol/client';
import { createDebugLogger } from '../utils/debugLogger.js';

export const DEFAULT_MAX_STDERR_BYTES = 8 * 1024;
export const DEFAULT_STDERR_TAIL_MAX_LINES = 10;
export const DEFAULT_STDERR_TAIL_MAX_CHARS = 1024;

const MAX_CHUNK_FRAGMENTS = 64;
const STDERR_MARKER = '\nstderr:';

// Strip string-terminated escape sequences (OSC/DCS/SOS/PM/APC, 7-bit & 8-bit)
// before stripVTControlCharacters, because stripVTControlCharacters leaves DCS
// payloads and unterminated sequences (e.g. from ring truncation) behind.
/* eslint-disable no-control-regex */
const OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
const OSC_8BIT_RE = /\u009d[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g;
const STRING_SEQ_RE = /\u001b[PX^_][^\u001b]*(?:\u001b\\)?/g;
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
    .replace(STRING_SEQ_8BIT_RE, '');

  return stripVTControlCharacters(withoutStrings)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, ' ')
    .replace(RESIDUAL_CONTROL_RE, '')
    .replace(BIDI_OVERRIDE_RE, '');
}

function utf8ExpectedLength(leadByte: number): number {
  if (leadByte >= 0xc2 && leadByte <= 0xdf) return 2;
  if (leadByte >= 0xe0 && leadByte <= 0xef) return 3;
  if (leadByte >= 0xf0 && leadByte <= 0xf4) return 4;
  return 1;
}

function sliceTailSafeUtf16(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) {
    start++;
  }
  return text.slice(start);
}

/**
 * Bounded UTF-8 byte ring buffer that retains only the newest `maxBytes` of
 * stderr output and avoids splitting multi-byte UTF-8 sequences when decoded.
 */
export class BoundedStderrBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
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
        if (excess >= head.length) {
          this.chunks.shift();
          this.totalBytes -= head.length;
          excess -= head.length;
        } else {
          this.chunks[0] = Buffer.from(head.subarray(excess));
          this.totalBytes -= excess;
          excess = 0;
        }
      }
    }

    if (this.chunks.length > MAX_CHUNK_FRAGMENTS) {
      this.chunks = [Buffer.concat(this.chunks, this.totalBytes)];
    }
  }

  toString(): string {
    if (this.totalBytes === 0) {
      return '';
    }
    const raw =
      this.chunks.length === 1
        ? this.chunks[0]!
        : Buffer.concat(this.chunks, this.totalBytes);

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
    const tailLines =
      nonEmptySpan.length > maxLines
        ? nonEmptySpan.slice(-maxLines)
        : nonEmptySpan;
    const joined = tailLines.join('\n');
    if (joined.length <= maxChars) {
      return joined;
    }
    return sliceTailSafeUtf16(joined, maxChars).trimStart();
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
        logger.debug(`MCP STDERR (${serverName}):`, stderrStr);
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
  // Every append below stamps STDERR_MARKER, so the marker alone identifies an
  // already-enriched message. Matching the raw tail too would silently drop a
  // short tail that coincidentally occurs in the base message.
  if (baseMessage.includes(STDERR_MARKER)) {
    return baseMessage;
  }
  return tail.includes('\n')
    ? `${baseMessage}${STDERR_MARKER}\n${tail}`
    : `${baseMessage}${STDERR_MARKER} ${tail}`;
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
  return { message, error: enriched };
}
