/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';

export const DEFAULT_MAX_STDERR_BYTES = 4096;

/**
 * Bounded byte buffer that retains only the trailing `maxBytes` of stderr
 * output so long-lived subprocesses cannot accumulate unbounded memory.
 */
export class StderrBuffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(private readonly maxBytes = DEFAULT_MAX_STDERR_BYTES) {}

  append(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0 || this.maxBytes <= 0) {
      return;
    }

    if (buf.length >= this.maxBytes) {
      // Copy the tail slice so we do not retain a larger parent slab buffer.
      this.chunks = [Buffer.from(buf.subarray(buf.length - this.maxBytes))];
      this.totalBytes = this.maxBytes;
      return;
    }

    this.chunks.push(buf);
    this.totalBytes += buf.length;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.length;
      } else {
        this.chunks[0] = Buffer.from(head.subarray(overflow));
        this.totalBytes -= overflow;
      }
    }
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }

  toString(): string {
    if (this.totalBytes === 0) {
      return '';
    }
    let combined =
      this.chunks.length === 1
        ? this.chunks[0]!
        : Buffer.concat(this.chunks, this.totalBytes);
    // Drop leading UTF-8 continuation bytes (10xxxxxx) if trimming cut mid-char.
    let start = 0;
    while (start < combined.length && (combined[start]! & 0xc0) === 0x80) {
      start += 1;
    }
    if (start > 0) {
      combined = combined.subarray(start);
    }
    const text = combined.toString('utf8').trim();
    if (!text) {
      return '';
    }
    return text
      .split('\n')
      .map((line) => redactLogCredentials(line))
      .join('\n');
  }
}
