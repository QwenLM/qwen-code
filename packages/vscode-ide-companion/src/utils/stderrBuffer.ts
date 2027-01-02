/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';

export const DEFAULT_MAX_STDERR_BYTES = 4096;
const MAX_CHUNK_FRAGMENTS = 64;

/* oxlint-disable no-control-regex */
const OSC_RE = /\u001b\][^\u0007\u001b\u009c\n]*(?:\u0007|\u001b\\|\u009c)/g;
const OSC_8BIT_RE = /\u009d[^\u0007\u001b\u009c\n]*(?:\u0007|\u001b\\|\u009c)/g;
const STRING_SEQ_RE = /\u001b[PX^_][^\u001b\u009c\n]*(?:\u001b\\|\u009c)/g;
const STRING_SEQ_8BIT_RE =
  /[\u0090\u0098\u009e\u009f][^\u001b\u009c\n]*(?:\u001b\\|\u009c)/g;
// Residual C0/C1 control chars (including DEL), preserving only LF (\n).
const RESIDUAL_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
/* oxlint-enable no-control-regex */
const BIDI_OVERRIDE_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function utf8ExpectedLength(leadByte: number): number {
  if (leadByte >= 0xc2 && leadByte <= 0xdf) return 2;
  if (leadByte >= 0xe0 && leadByte <= 0xef) return 3;
  if (leadByte >= 0xf0 && leadByte <= 0xf4) return 4;
  return 1;
}

function sanitizeStderrText(raw: string): string {
  const withoutStrings = raw
    .replace(OSC_RE, '')
    .replace(OSC_8BIT_RE, '')
    .replace(STRING_SEQ_RE, '')
    .replace(STRING_SEQ_8BIT_RE, '')
    .replaceAll('\u0007', '');

  const normalized = stripVTControlCharacters(withoutStrings)
    .replace(/\r\n/g, '\n')
    .replace(/\t/g, ' ');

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

function isLineBoundaryByte(byte: number): boolean {
  return byte === 0x0a || byte === 0x0d;
}

export function sanitizeAndRedactStderr(raw: string): string {
  const sanitized = sanitizeStderrText(raw).trim();
  if (!sanitized) {
    return '';
  }
  return redactLogCredentials(sanitized);
}

/**
 * Bounded UTF-8 byte buffer that retains only the trailing `maxBytes` of
 * stderr output, strips ANSI/control/bidi sequences, and redacts credentials
 * before text reaches extension UI or notifications.
 */
export class StderrBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private headOffset = 0;
  private totalBytes = 0;
  private headMidLine = false;

  constructor(maxBytes = DEFAULT_MAX_STDERR_BYTES) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
  }

  private retained(): Buffer[] {
    if (this.chunks.length === 0) {
      return [];
    }
    const head = this.chunks[0]!.subarray(this.headOffset);
    return this.chunks.length === 1 ? [head] : [head, ...this.chunks.slice(1)];
  }

  append(chunk: Buffer | string): void {
    if (this.maxBytes === 0) {
      return;
    }
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0) {
      return;
    }

    if (buf.length >= this.maxBytes) {
      const sliceStart = buf.length - this.maxBytes;
      if (sliceStart > 0) {
        this.headMidLine = !isLineBoundaryByte(buf[sliceStart - 1]!);
      } else if (this.totalBytes > 0) {
        const lastChunk = this.chunks[this.chunks.length - 1]!;
        this.headMidLine = !isLineBoundaryByte(
          lastChunk[lastChunk.length - 1]!,
        );
      } else {
        this.headMidLine = false;
      }
      // Copy only the retained slice so an oversized incoming slab can be GC'd.
      this.chunks = [Buffer.from(buf.subarray(sliceStart))];
      this.headOffset = 0;
      this.totalBytes = this.maxBytes;
      return;
    }

    this.chunks.push(Buffer.from(buf));
    this.totalBytes += buf.length;

    let excess = this.totalBytes - this.maxBytes;
    if (excess > 0) {
      let lastEvictedByte = 0x0a;
      while (excess > 0 && this.chunks.length > 0) {
        const head = this.chunks[0]!;
        const available = head.length - this.headOffset;
        if (excess >= available) {
          lastEvictedByte = head[head.length - 1]!;
          this.chunks.shift();
          this.headOffset = 0;
          this.totalBytes -= available;
          excess -= available;
        } else {
          lastEvictedByte = head[this.headOffset + excess - 1]!;
          this.headOffset += excess;
          this.totalBytes -= excess;
          excess = 0;
        }
      }
      this.headMidLine = !isLineBoundaryByte(lastEvictedByte);
    }

    if (this.chunks.length > MAX_CHUNK_FRAGMENTS) {
      this.chunks = [Buffer.concat(this.retained(), this.totalBytes)];
      this.headOffset = 0;
    }
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
    this.headMidLine = false;
  }

  toString(): string {
    if (this.totalBytes === 0) {
      return '';
    }
    const parts = this.retained();
    const raw =
      parts.length === 1 ? parts[0]! : Buffer.concat(parts, this.totalBytes);

    let start = 0;
    while (start < raw.length && (raw[start]! & 0xc0) === 0x80) {
      start += 1;
    }

    let end = raw.length;
    const minCheck = Math.max(start, end - 3);
    for (let i = end - 1; i >= minCheck; i -= 1) {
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

    // If eviction cut into the middle of the leading line, drop that partial
    // prefix unconditionally (or snap to the final bare-CR overwrite frame
    // within that line) so a credential whose prefix was evicted or a
    // truncated escape introducer can never leak through.
    if (this.headMidLine && start < end) {
      const nl = raw.indexOf(0x0a, start);
      let crSearchEnd = nl === -1 ? end - 1 : nl - 1;
      while (crSearchEnd >= start && raw[crSearchEnd] === 0x0d) {
        crSearchEnd -= 1;
      }
      const cr = crSearchEnd >= start ? raw.lastIndexOf(0x0d, crSearchEnd) : -1;
      if (cr >= start) {
        start = cr + 1;
      } else if (nl === -1) {
        return '';
      } else {
        start = nl + 1;
      }
    }

    if (start >= end) {
      return '';
    }

    return sanitizeAndRedactStderr(raw.subarray(start, end).toString('utf8'));
  }
}
