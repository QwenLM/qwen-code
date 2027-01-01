/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_STDERR_BYTES, StderrBuffer } from './stderrBuffer.js';

describe('StderrBuffer', () => {
  it('retains only the trailing 4KB by default', () => {
    const buffer = new StderrBuffer();
    buffer.append('a'.repeat(3000));
    buffer.append('b'.repeat(3000));

    expect(buffer.byteLength).toBe(DEFAULT_MAX_STDERR_BYTES);
    const output = buffer.toString();
    expect(output.length).toBe(DEFAULT_MAX_STDERR_BYTES);
    expect(output.startsWith('a'.repeat(1096))).toBe(true);
    expect(output.endsWith('b'.repeat(3000))).toBe(true);
  });

  it('truncates single chunks larger than the configured cap', () => {
    const buffer = new StderrBuffer(16);
    buffer.append('0123456789abcdefghij');

    expect(buffer.byteLength).toBe(16);
    expect(buffer.toString()).toBe('456789abcdefghij');
  });

  it('avoids broken leading UTF-8 bytes when trimming multi-byte text', () => {
    const buffer = new StderrBuffer(8);
    // Each Chinese character is 3 UTF-8 bytes; 4 chars = 12 bytes.
    buffer.append('中文错误');

    expect(buffer.byteLength).toBe(8);
    const output = buffer.toString();
    expect(output).toBe('错误');
    expect(output).not.toContain('\uFFFD');
  });

  it('trims surrounding whitespace and supports clear()', () => {
    const buffer = new StderrBuffer(64);
    buffer.append('  error line\n');
    expect(buffer.toString()).toBe('error line');

    buffer.clear();
    expect(buffer.byteLength).toBe(0);
    expect(buffer.toString()).toBe('');
  });

  it('redacts credentials from buffered stderr lines', () => {
    const buffer = new StderrBuffer();
    buffer.append(
      'Authorization: Bearer live-secret-token-123456\nQWEN_SERVER_TOKEN=abcdef0123456789abcdef\n',
    );

    const output = buffer.toString();
    expect(output).toContain('Authorization: <redacted>');
    expect(output).toContain('QWEN_SERVER_TOKEN=<redacted>');
    expect(output).not.toContain('live-secret-token-123456');
    expect(output).not.toContain('abcdef0123456789abcdef');
  });
});
