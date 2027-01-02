/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_STDERR_BYTES, StderrBuffer } from './stderrBuffer.js';

describe('StderrBuffer', () => {
  it('retains only the trailing 4KB on newline-aligned eviction by default', () => {
    const buffer = new StderrBuffer();
    const aLine = `${'a'.repeat(1023)}\n`;
    const bLine = `${'b'.repeat(1023)}\n`;
    buffer.append(aLine.repeat(3));
    buffer.append(bLine.repeat(3));

    expect(buffer.byteLength).toBe(DEFAULT_MAX_STDERR_BYTES);
    const output = buffer.toString();
    expect(output).toBe(`${aLine}${bLine.repeat(3)}`.trim());
  });

  it('truncates single chunks larger than the configured cap', () => {
    const aligned = new StderrBuffer(16);
    aligned.append('0123\n456789abcdefghij');

    expect(aligned.byteLength).toBe(16);
    expect(aligned.toString()).toBe('456789abcdefghij');

    // A mid-line eviction with no subsequent newline drops the cut line
    // unconditionally so evicted prefixes cannot bypass redaction.
    const midLine = new StderrBuffer(16);
    midLine.append('0123456789abcdefghij');
    expect(midLine.byteLength).toBe(16);
    expect(midLine.toString()).toBe('');
  });

  it('avoids broken leading UTF-8 bytes when decoding orphan continuation bytes', () => {
    const buffer = new StderrBuffer(16);
    // Drop the leading byte of the first 3-byte Chinese character before appending.
    buffer.append(Buffer.from('中文错误', 'utf8').subarray(1));

    const output = buffer.toString();
    expect(output).toBe('文错误');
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

  it('redacts credentials from buffered stderr lines including multi-line JSON', () => {
    const buffer = new StderrBuffer();
    buffer.append(
      'Authorization: Bearer live-secret-token-123456\nQWEN_SERVER_TOKEN=abcdef0123456789abcdef\n{\n  "token":\n  "multiline-secret-123456"\n}\n',
    );

    const output = buffer.toString();
    expect(output).toContain('Authorization: <redacted>');
    expect(output).toContain('QWEN_SERVER_TOKEN=<redacted>');
    expect(output).not.toContain('live-secret-token-123456');
    expect(output).not.toContain('abcdef0123456789abcdef');
    expect(output).not.toContain('multiline-secret-123456');
  });

  it('drops an incomplete trailing multi-byte UTF-8 sequence without emitting U+FFFD', () => {
    const buffer = new StderrBuffer(64);
    buffer.append(Buffer.from('中文', 'utf8'));
    // Append only the first 2 bytes of the 3-byte character "错".
    buffer.append(Buffer.from('错', 'utf8').subarray(0, 2));

    const output = buffer.toString();
    expect(output).toBe('中文');
    expect(output).not.toContain('\uFFFD');
  });

  it('strips ANSI escapes, bare CR progress frames, and bidi control marks', () => {
    const buffer = new StderrBuffer();
    buffer.append(
      'Loading 10%\rLoading 99%\r\u001b[31mError:\u001b[0m see \u202e\u200e\u200f\u061cbin\n',
    );

    const output = buffer.toString();
    expect(output).toBe('Error: see bin');
    expect(output).not.toContain('\u001b');
    expect(output).not.toContain('\u202e');
    expect(output).not.toContain('\u200e');
    expect(output).not.toContain('\u200f');
    expect(output).not.toContain('\u061c');
    expect(output).not.toContain('Loading 10%');
  });

  it('snaps evicted output to the next whole line so partial credentials and escapes do not leak', () => {
    const credBuffer = new StderrBuffer(34);
    credBuffer.append(
      'Authorization: Bearer secret123456\nError: hook failed\n',
    );
    const credOutput = credBuffer.toString();
    expect(credOutput).toBe('Error: hook failed');
    expect(credOutput).not.toContain('secret');
    expect(credOutput).not.toContain('123456');

    const csiBuffer = new StderrBuffer(24);
    csiBuffer.append('\u001b[31mwarning\u001b[0m\nError: boom\n');
    const csiOutput = csiBuffer.toString();
    expect(csiOutput).toBe('Error: boom');
    expect(csiOutput).not.toContain('[31m');
  });

  it('drops an evicted partial line even when no non-empty line follows it', () => {
    const singleLine = new StderrBuffer(12);
    singleLine.append('Authorization: Bearer secret123456\n');
    expect(singleLine.toString()).toBe('');

    const trailingBlank = new StderrBuffer(20);
    trailingBlank.append('Authorization: Bearer secret123456\n\n');
    expect(trailingBlank.toString()).toBe('');

    const overCapCred = new StderrBuffer();
    overCapCred.append(`Authorization: Bearer ${'A'.repeat(5000)}\n`);
    expect(overCapCred.toString()).toBe('');

    const crlfCred = new StderrBuffer(12);
    crlfCred.append('Authorization: Bearer secret123456\r\n');
    expect(crlfCred.toString()).toBe('');
  });

  it('preserves a complete bare-CR overwrite frame after an evicted progress prefix', () => {
    const single = new StderrBuffer(64);
    single.append(`${'p'.repeat(70)}\rError: boom\n`);
    expect(single.toString()).toBe('Error: boom');

    const crlf = new StderrBuffer(64);
    crlf.append(`${'p'.repeat(70)}\rError: boom\r\n`);
    expect(crlf.toString()).toBe('Error: boom');

    const withNext = new StderrBuffer(64);
    withNext.append(`${'p'.repeat(70)}\rError: boom\nNext\n`);
    expect(withNext.toString()).toBe('Error: boom\nNext');

    const credAfterCr = new StderrBuffer(64);
    credAfterCr.append(
      `${'p'.repeat(70)}\rAuthorization: Bearer live-secret-123456\n`,
    );
    expect(credAfterCr.toString()).toBe('Authorization: <redacted>');
  });

  it('preserves a complete first retained line when eviction lands on a newline boundary', () => {
    const oneShot = new StderrBuffer(13);
    oneShot.append('first\nsecond\nthird\n');
    expect(oneShot.toString()).toBe('second\nthird');

    const incremental = new StderrBuffer(13);
    incremental.append('first\n');
    incremental.append('second\n');
    incremental.append('third\n');
    expect(incremental.toString()).toBe('second\nthird');

    // Recovering from a mid-line eviction onto a newline boundary restores
    // full-line retention.
    const recover = new StderrBuffer(13);
    recover.append('xxfirst\nsecond\n');
    expect(recover.toString()).toBe('second');
    recover.append('third\n');
    expect(recover.toString()).toBe('second\nthird');

    // Exact-cap replacement after a newline-terminated prior buffer keeps the
    // new line intact, while mid-line prior data drops it.
    const exactAligned = new StderrBuffer(6);
    exactAligned.append('hello\n');
    exactAligned.append('world\n');
    expect(exactAligned.toString()).toBe('world');

    const exactMidLine = new StderrBuffer(6);
    exactMidLine.append('secret');
    exactMidLine.append('123456');
    expect(exactMidLine.toString()).toBe('');
  });

  it('compacts chunks cleanly when fragment count exceeds the compaction threshold', () => {
    const buffer = new StderrBuffer(128);
    buffer.append(`${'a'.repeat(91)}\n${'a'.repeat(28)}`);
    for (let i = 0; i < 100; i += 1) {
      buffer.append('b');
    }

    expect(buffer.byteLength).toBe(128);
    expect(buffer.toString()).toBe('a'.repeat(28) + 'b'.repeat(100));
  });

  it('does not let unterminated 7-bit or 8-bit OSC sequences swallow following error lines', () => {
    const osc7 = new StderrBuffer();
    osc7.append('up\n\u001b]0;title\nError: boom\n');
    expect(osc7.toString()).toContain('Error: boom');

    const osc8 = new StderrBuffer();
    osc8.append('up\n\u009d0;title\nError: boom\n');
    expect(osc8.toString()).toContain('Error: boom');
  });
});
