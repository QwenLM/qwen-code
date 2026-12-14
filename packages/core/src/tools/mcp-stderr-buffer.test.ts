/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PassThrough } from 'node:stream';
import type { Transport } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import {
  BoundedStderrBuffer,
  DEFAULT_MAX_STDERR_BYTES,
  DEFAULT_STDERR_TAIL_MAX_CHARS,
  DEFAULT_STDERR_TAIL_MAX_LINES,
  appendStderrContext,
  attachStderrDrain,
  enrichErrorWithStderr,
  getStderrTail,
  sanitizeStderrText,
} from './mcp-stderr-buffer.js';

// Any C0/C1 control char except LF (\n = 0x0a).
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

describe('sanitizeStderrText', () => {
  it('strips ANSI CSI, OSC, DCS, 8-bit C1, BEL, NUL, and bidi overrides while preserving readable text and newlines', () => {
    const raw =
      '\u001b[31mFatal:\u001b[0m \u001b]0;pwned-title\u0007missing \u001b]8;;https://evil.example\u001b\\API_KEY\u001b]8;;\u001b\\\r\n' +
      '\u001bP1+r-dcs-payload\u001b\\\tline2\u0007\u0000\u007f\u009b32m-ok\u202e\r' +
      'line3\u001b]0;unterminated-osc';

    // Positive witness that the fixture actually carries raw escape sequences and payloads.
    expect(raw).toContain('\u001b[31m');
    expect(raw).toContain('\u0007');
    expect(raw).toContain('pwned-title');
    expect(raw).toContain('1+r-dcs-payload');
    expect(raw).toContain('unterminated-osc');

    const cleaned = sanitizeStderrText(raw);

    // Positive exact representation after sanitization (newlines preserved, tab flattened to space).
    expect(cleaned).toBe('Fatal: missing API_KEY\n line2-ok\nline3');
    expect(cleaned).not.toMatch(DISALLOWED_CONTROL_RE);
    expect(cleaned).not.toContain('pwned-title');
    expect(cleaned).not.toContain('1+r-dcs-payload');
    expect(cleaned).not.toContain('unterminated-osc');
  });

  it('handles 8-bit OSC/APC control strings without leaving payloads or control bytes', () => {
    const raw =
      '\u009d0;8bit-title\u009cError: boom\u009fsecret-apc\u009c\nnext';
    expect(raw).toContain('\u009d');
    expect(raw).toContain('8bit-title');
    expect(raw).toContain('secret-apc');

    const cleaned = sanitizeStderrText(raw);
    expect(cleaned).toBe('Error: boom\nnext');
    expect(cleaned).not.toMatch(DISALLOWED_CONTROL_RE);
  });
});

describe('BoundedStderrBuffer', () => {
  it('caps retained bytes at maxBytes (default 8 KiB) and keeps the newest tail', () => {
    const buffer = new BoundedStderrBuffer();
    expect(DEFAULT_MAX_STDERR_BYTES).toBe(8 * 1024);

    // Write 24 KiB across multiple chunks.
    for (let i = 0; i < 24; i++) {
      const label = `chunk-${String(i).padStart(2, '0')}:`;
      buffer.append(label + 'x'.repeat(1024 - label.length));
    }

    expect(buffer.byteLength).toBe(DEFAULT_MAX_STDERR_BYTES);
    expect(buffer.wasTruncated).toBe(true);
    const decoded = buffer.toString();
    expect(decoded).not.toContain('chunk-00:');
    expect(decoded).not.toContain('chunk-15:');
    expect(decoded).toContain('chunk-16:');
    expect(decoded).toContain('chunk-23:');
  });

  it('handles a single chunk larger than maxBytes without retaining older bytes', () => {
    const buffer = new BoundedStderrBuffer(64);
    buffer.append('early-prefix\n');
    const oversized = 'A'.repeat(200) + 'TAIL-MARKER-1234';
    buffer.append(oversized);

    expect(buffer.byteLength).toBe(64);
    expect(buffer.wasTruncated).toBe(true);
    expect(buffer.toString()).toBe(oversized.slice(-64));
  });

  it('compacts fragmented byte-by-byte writes without losing data', () => {
    const buffer = new BoundedStderrBuffer(256);
    const payload = '0123456789'.repeat(10); // 100 bytes > 64 fragment compaction threshold
    for (const byte of Buffer.from(payload, 'utf8')) {
      buffer.append(Buffer.from([byte]));
    }
    expect(buffer.byteLength).toBe(100);
    expect(buffer.toString()).toBe(payload);
  });

  it('does not corrupt multi-byte UTF-8 characters split across chunks or ring truncation boundaries', () => {
    const buffer = new BoundedStderrBuffer(64);
    const zhong = Buffer.from('中', 'utf8'); // 3 bytes: e4 b8 ad
    const rocket = Buffer.from('🚀', 'utf8'); // 4 bytes: f0 9f 9a 80

    // Split 3-byte and 4-byte UTF-8 chars across chunk boundaries.
    buffer.append(zhong.subarray(0, 2));
    // Mid-character read trims the incomplete trailing sequence instead of emitting U+FFFD.
    expect(buffer.toString()).toBe('');
    buffer.append(Buffer.concat([zhong.subarray(2), rocket.subarray(0, 2)]));
    expect(buffer.toString()).toBe('中');
    buffer.append(rocket.subarray(2));
    expect(buffer.toString()).toBe('中🚀');

    // Now force ring eviction right through the middle of a 3-byte UTF-8 character:
    // 4 x 3-byte chars = 12 bytes into a 10-byte ring -> drops first 2 bytes of '一',
    // leaving 1 continuation byte followed by '二三四'.
    const tight = new BoundedStderrBuffer(10);
    tight.append('一二三四');
    expect(tight.byteLength).toBe(10);
    expect(tight.wasTruncated).toBe(true);
    const decoded = tight.toString();
    expect(decoded).toBe('二三四');
    expect(decoded).not.toContain('\ufffd');
  });

  it('bounds getTail to maxLines and maxChars without splitting UTF-16 surrogate pairs', () => {
    const buffer = new BoundedStderrBuffer();
    const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
    buffer.append(`\n\n${lines.join('\n')}\n\n`);

    const tail = buffer.getTail();
    expect(tail.split('\n')).toEqual(
      lines.slice(-DEFAULT_STDERR_TAIL_MAX_LINES),
    );

    const longBuf = new BoundedStderrBuffer();
    // Repeated emoji (each 2 UTF-16 code units) exceeding DEFAULT_STDERR_TAIL_MAX_CHARS.
    longBuf.append('🔥'.repeat(700));
    const bounded = longBuf.getTail(
      DEFAULT_STDERR_TAIL_MAX_LINES,
      DEFAULT_STDERR_TAIL_MAX_CHARS,
    );
    expect(bounded.length).toBeLessThanOrEqual(DEFAULT_STDERR_TAIL_MAX_CHARS);
    expect(bounded.length).toBeGreaterThan(0);
    // Verify no lone UTF-16 surrogates.
    expect(bounded).not.toMatch(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
    );
    expect(bounded.endsWith('🔥')).toBe(true);
  });

  it('returns empty string when stderr only contains whitespace or control codes', () => {
    const buffer = new BoundedStderrBuffer();
    buffer.append('\u001b[31m   \r\n\t\u0007\u001b[0m\n');
    expect(buffer.getTail()).toBe('');
  });
});

describe('attachStderrDrain and stderr context helpers', () => {
  it('drains stderr in non-debug mode without logging and logs in debug mode', () => {
    const stderrSilent = new PassThrough();
    const transportSilent = { stderr: stderrSilent } as unknown as Transport;
    const loggerSilent = { debug: vi.fn() };

    attachStderrDrain(transportSilent, 'quiet-srv', false, loggerSilent);
    stderrSilent.write('\u001b[31mError: failed to bind\u001b[0m\n');

    expect(loggerSilent.debug).not.toHaveBeenCalled();
    expect(getStderrTail(transportSilent)).toBe('Error: failed to bind');

    const stderrDebug = new PassThrough();
    const transportDebug = { stderr: stderrDebug } as unknown as Transport;
    const loggerDebug = { debug: vi.fn() };

    attachStderrDrain(transportDebug, 'noisy-srv', true, loggerDebug);
    // Calling attachStderrDrain twice must be idempotent.
    attachStderrDrain(transportDebug, 'noisy-srv', true, loggerDebug);
    stderrDebug.write('starting up\n');

    expect(loggerDebug.debug).toHaveBeenCalledTimes(1);
    expect(loggerDebug.debug).toHaveBeenCalledWith(
      'MCP STDERR (noisy-srv):',
      'starting up',
    );
    expect(getStderrTail(transportDebug)).toBe('starting up');
  });

  it('handles transports without a stderr stream and swallows stderr stream errors safely', () => {
    const stubTransport = {} as unknown as Transport;
    expect(() => attachStderrDrain(stubTransport, 'stub', false)).not.toThrow();
    expect(getStderrTail(stubTransport)).toBe('');
    expect(getStderrTail(undefined)).toBe('');

    const stderr = new PassThrough();
    const transport = { stderr } as unknown as Transport;
    const logger = { debug: vi.fn() };
    attachStderrDrain(transport, 'err-srv', true, logger);

    const streamErr = new Error('pipe reset');
    expect(() => stderr.emit('error', streamErr)).not.toThrow();
    expect(logger.debug).toHaveBeenCalledWith(
      'MCP STDERR stream error (err-srv):',
      streamErr,
    );
  });

  it('appends stderr context once without duplicating and preserves Error identity when empty', () => {
    const baseErr = new Error('Connection closed');
    const emptyTransport = {
      stderr: new PassThrough(),
    } as unknown as Transport;
    attachStderrDrain(emptyTransport, 'srv', false);

    const unchanged = enrichErrorWithStderr(
      baseErr,
      emptyTransport,
      baseErr.message,
    );
    expect(unchanged.error).toBe(baseErr);
    expect(unchanged.message).toBe('Connection closed');

    const stderr = new PassThrough();
    const transport = { stderr } as unknown as Transport;
    attachStderrDrain(transport, 'srv', false);
    stderr.write('line-a\nline-b\n');

    const first = enrichErrorWithStderr(baseErr, transport, baseErr.message);
    expect(first.message).toBe('Connection closed\nstderr:\nline-a\nline-b');
    expect(first.error).not.toBe(baseErr);
    expect(first.error.cause).toBe(baseErr);

    // Enriching an already-enriched message must not duplicate the stderr block.
    const second = appendStderrContext(first.message, getStderrTail(transport));
    expect(second).toBe(first.message);
    expect(second.match(/\nstderr:/g)?.length).toBe(1);
  });

  it('still appends a short tail that coincidentally occurs in the base message', () => {
    // Dedupe keys off the marker we stamp, not off raw containment: a one-char
    // tail like 'd' already occurs in 'closed', and containment-based dedupe
    // silently dropped the diagnostic instead of labelling it.
    expect(appendStderrContext('Connection closed', 'd')).toBe(
      'Connection closed\nstderr: d',
    );
    expect(
      appendStderrContext('MCP error -32000: Connection closed', '0'),
    ).toBe('MCP error -32000: Connection closed\nstderr: 0');
    // A longer tail that is a substring of the base message is still labelled.
    expect(appendStderrContext('spawn node ENOENT', 'node')).toBe(
      'spawn node ENOENT\nstderr: node',
    );
  });
});
