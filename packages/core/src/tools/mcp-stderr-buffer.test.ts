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
  MAX_CHUNK_FRAGMENTS,
  appendStderrContext,
  attachStderrDrain,
  enrichErrorWithStderr,
  getStderrTail,
  sanitizeStderrText,
  sliceTailSafeUtf16,
  truncateMiddleSafeUtf16,
} from './mcp-stderr-buffer.js';
import {
  removeMCPServerStatus,
  setMCPServerExpandedSecrets,
} from './mcp-status.js';

// Any C0/C1 control char except LF (\n = 0x0a).
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const LONE_SURROGATE_RE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe('sanitizeStderrText', () => {
  it('strips ANSI CSI, OSC, DCS, 8-bit C1, BEL, NUL, and bidi overrides while preserving readable text and newlines', () => {
    const raw =
      '\u001b[31mFatal:\u001b[0m \u001b]0;pwned-title\u0007missing \u001b]8;;https://evil.example\u001b\\API_KEY\u001b]8;;\u001b\\\r\n' +
      '\u001bP1+r-dcs-payload\u001b\\\tline2\r' +
      'line3\u0007\u0000\u007f\u009b32m\t-ok\u202e\u001b]0;unterminated-osc';

    // Positive witness that the fixture actually carries raw escape sequences and payloads.
    expect(raw).toContain('\u001b[31m');
    expect(raw).toContain('\u0007');
    expect(raw).toContain('\u0000');
    expect(raw).toContain('\u009b');
    expect(raw).toContain('\u202e');
    expect(raw).toContain('pwned-title');
    expect(raw).toContain('1+r-dcs-payload');
    expect(raw).toContain('unterminated-osc');

    const cleaned = sanitizeStderrText(raw);

    // Positive exact representation after sanitization. Newlines survive; the
    // bare CR before `line3` overwrites that terminal line, so only its final
    // segment is kept (mapping CR to a newline would invent a line the terminal
    // never showed and let progress frames evict the cause).
    expect(cleaned).toBe('Fatal: missing API_KEY\nline3 -ok');
    expect(cleaned).not.toMatch(DISALLOWED_CONTROL_RE);
    expect(cleaned).not.toContain('pwned-title');
    expect(cleaned).not.toContain('1+r-dcs-payload');
    expect(cleaned).not.toContain('unterminated-osc');
  });

  it('strips residual control vectors on lines not discarded by CR collapse', () => {
    expect(sanitizeStderrText('a\u0000\u007f\u001b[31mb')).toBe('ab');
    expect(sanitizeStderrText('before\u202ebin')).toBe('beforebin');
    expect(sanitizeStderrText('start\u001bP1+r-dcs-payload\u001b\\end')).toBe(
      'startend',
    );
    expect(sanitizeStderrText('x\u009b32my')).toBe('xy');
  });

  it('strips a BEL-terminated colourised single-token line without eating the word', () => {
    // On Node 22 stripVTControlCharacters treats CSI + alphanumerics + BEL as
    // one sequence, so BEL must be removed before delegating.
    expect(sanitizeStderrText('\u001b[31mSEGFAULT\u0007')).toBe('SEGFAULT');
    expect(sanitizeStderrText('start\u001b[2Kcrashed\u0007end')).toBe(
      'startcrashedend',
    );
    // An OSC closed by BEL is still consumed by the string-sequence pass and
    // must not take the text after its terminator with it.
    expect(sanitizeStderrText('\u001b]0;title\u0007after')).toBe('after');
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

  it('honours the 8-bit ST terminator after a 7-bit introducer instead of swallowing the cause', () => {
    // A 7-bit OSC/DCS closed by U+009C is valid. Stopping only at BEL / ESC \
    // consumed the rest of the tail, so the user saw no cause at all.
    for (const introducer of ['\u001b]8;;http://x', '\u001bP1+r']) {
      const raw = `${introducer}\u009cFatal: missing DATABASE_URL\nat main.js:3`;
      expect(raw).toContain('\u009c');
      const cleaned = sanitizeStderrText(raw);
      expect(cleaned).toBe('Fatal: missing DATABASE_URL\nat main.js:3');
      expect(cleaned).not.toMatch(DISALLOWED_CONTROL_RE);
    }
  });

  it('collapses carriage-return progress frames so the preceding cause survives the line window', () => {
    const buffer = new BoundedStderrBuffer();
    const frames = Array.from(
      { length: 30 },
      (_, i) => `Downloading ${i * 3}%`,
    ).join('\r');
    buffer.append(`Fatal: missing DATABASE_URL\n${frames}\rDone\n`);

    const tail = buffer.getTail();
    expect(tail).toContain('Fatal: missing DATABASE_URL');
    expect(tail).toContain('Done');
    expect(tail).not.toContain('Downloading 0%');
    // The whole animation is one terminal line, not thirty.
    expect(tail.split('\n')).toHaveLength(2);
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

  it('caps fragment count at MAX_CHUNK_FRAGMENTS while losing no bytes', () => {
    const buffer = new BoundedStderrBuffer(256);
    const payload = '0123456789'.repeat(10); // 100 bytes > the compaction threshold
    for (const byte of Buffer.from(payload, 'utf8')) {
      buffer.append(Buffer.from([byte]));
    }
    expect(buffer.byteLength).toBe(100);
    expect(buffer.toString()).toBe(payload);
    // Without compaction this would retain 100 separate Buffers; the cap is the
    // point of the block, so assert it rather than only byte-exactness.
    expect(buffer.chunkCount).toBeLessThanOrEqual(MAX_CHUNK_FRAGMENTS);
  });

  it('consumes the retained head by offset without recopying it and replays only the newest bytes', () => {
    // A ring large enough that compaction leaves a full-size head, so the
    // eviction takes the offset branch rather than shifting fragments.
    const ring = new BoundedStderrBuffer(1024);
    const frames = Array.from({ length: 3000 }, (_, i) =>
      Buffer.from(`${i.toString(36).padStart(3, '0')}x`, 'utf8'),
    );
    const fromSpy = vi.spyOn(Buffer, 'from');
    const concatSpy = vi.spyOn(Buffer, 'concat');
    let copiedBytes = 0;
    let concatBytes = 0;
    try {
      for (const frame of frames) {
        ring.append(frame);
      }
      // Read the recorded calls BEFORE restoring: mockRestore() also clears
      // them, which would make this budget assertion pass vacuously.
      copiedBytes = fromSpy.mock.calls.reduce((total, call) => {
        const arg = call[0] as unknown;
        if (typeof arg === 'string') return total + Buffer.byteLength(arg);
        const len = (arg as { length?: number } | undefined)?.length;
        return total + (typeof len === 'number' ? len : 0);
      }, 0);
      concatBytes = concatSpy.mock.calls.reduce((total, call) => {
        const explicit = call[1];
        if (typeof explicit === 'number') return total + explicit;
        const list = call[0] as unknown;
        return Array.isArray(list)
          ? total +
              list.reduce(
                (sum, item) =>
                  sum +
                  ((item as { length?: number } | undefined)?.length ?? 0),
                0,
              )
          : total;
      }, 0);
    } finally {
      fromSpy.mockRestore();
      concatSpy.mockRestore();
    }
    expect(copiedBytes).toBeGreaterThan(0);
    expect(ring.byteLength).toBe(1024);
    // Content, not just the counter: replaying evicted bytes or dropping the
    // newest fragment must fail here.
    const expected = frames
      .slice(-256)
      .map((frame) => frame.toString('utf8'))
      .join('');
    expect(ring.toString()).toBe(expected);
    expect(ring.toString()).not.toContain('000x');
    // Recopying the ~1 KiB head per append allocates ~2 MB here across Buffer
    // constructors and Buffer.concat; consuming by offset copies only the
    // incoming bytes plus periodic compaction.
    expect(copiedBytes + concatBytes).toBeLessThan(frames.length * 24);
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
    const tailLines = tail.split('\n');
    expect(tailLines).toHaveLength(DEFAULT_STDERR_TAIL_MAX_LINES);
    expect(tailLines[0]).toContain('earlier lines omitted');
    expect(tailLines.slice(1)).toEqual(
      lines.slice(-(DEFAULT_STDERR_TAIL_MAX_LINES - 1)),
    );

    const longBuf = new BoundedStderrBuffer();
    // Repeated emoji (each 2 UTF-16 code units) exceeding the char budget. An
    // odd budget lands the cut on a LOW surrogate, which is the branch the
    // guard exists for; an even budget would leave it unexercised.
    longBuf.append('🔥'.repeat(700));
    for (const budget of [
      DEFAULT_STDERR_TAIL_MAX_CHARS,
      DEFAULT_STDERR_TAIL_MAX_CHARS - 1,
    ]) {
      const bounded = longBuf.getTail(DEFAULT_STDERR_TAIL_MAX_LINES, budget);
      expect(bounded.length).toBeLessThanOrEqual(budget);
      expect(bounded.length).toBeGreaterThan(0);
      expect(bounded).not.toMatch(LONE_SURROGATE_RE);
      expect(bounded.endsWith('🔥')).toBe(true);
      expect(bounded.startsWith('… ')).toBe(true);
    }
  });

  it('marks omitted older lines instead of silently keeping only stack frames', () => {
    const buffer = new BoundedStderrBuffer();
    const lines = [
      'Fatal: missing DATABASE_URL',
      ...Array.from({ length: 24 }, (_, i) => `frame-${i + 1}`),
    ];
    buffer.append(lines.join('\n'));

    const tail = buffer.getTail();
    const tailLines = tail.split('\n');
    expect(tail).not.toContain('Fatal: missing DATABASE_URL');
    expect(tailLines[0]).toBe('… (16 earlier lines omitted)');
    expect(tailLines).toHaveLength(DEFAULT_STDERR_TAIL_MAX_LINES);
    expect(tailLines[tailLines.length - 1]).toBe('frame-24');
    expect(tail.length).toBeLessThanOrEqual(DEFAULT_STDERR_TAIL_MAX_CHARS);
  });

  it('never returns a lone low surrogate even at a one-character budget', () => {
    const buffer = new BoundedStderrBuffer();
    buffer.append('a🚀');
    // start lands on the final index: advancing past it must yield '' rather
    // than the unpaired low half.
    expect(buffer.getTail(1, 1)).toBe('');
    expect(buffer.getTail(1, 2)).toBe('🚀');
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

  it('redacts expanded secrets from debug-forwarded stderr', () => {
    const serverName = 'stderr-secret-srv';
    const secret = 'stderr-expanded-secret-123';
    setMCPServerExpandedSecrets(serverName, [secret]);
    try {
      const stderr = new PassThrough();
      const transport = { stderr } as unknown as Transport;
      const logger = { debug: vi.fn() };
      attachStderrDrain(transport, serverName, true, logger);
      stderr.write(`starting up argv=--key=${secret} env=${secret}\n`);
      const logged = logger.debug.mock.calls
        .map((args) => args.map(String).join(' '))
        .join('\n');
      expect(logged).not.toContain(secret);
      expect(logged).toContain('[redacted]');
    } finally {
      removeMCPServerStatus(serverName);
    }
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

    // Production default (`debugMode=false`) must still have the listener;
    // otherwise the first child-stderr error crashes the connect path.
    const prodStderr = new PassThrough();
    const prodTransport = { stderr: prodStderr } as unknown as Transport;
    const prodLogger = { debug: vi.fn() };
    attachStderrDrain(prodTransport, 'prod-srv', false, prodLogger);
    const prodErr = new Error('pipe reset');
    expect(() => prodStderr.emit('error', prodErr)).not.toThrow();
    expect(prodLogger.debug).not.toHaveBeenCalled();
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

    const withExitCode = Object.assign(new Error('crash'), { exitCode: 7 });
    const wrapped = enrichErrorWithStderr(
      withExitCode,
      transport,
      withExitCode.message,
    );
    expect((wrapped.error as Error & { exitCode?: number }).exitCode).toBe(7);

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

  it('is not fooled by a server-controlled message that merely mentions the marker', () => {
    // A JSON-RPC error message is remote-controlled. Treating any occurrence of
    // "stderr:" as "already enriched" let a server suppress the genuine tail.
    const forged = 'MCP error -32603: boom\nstderr: forged server text';
    const tail = 'Fatal: missing DATABASE_URL\nat main.js:3';
    const result = appendStderrContext(forged, tail);
    expect(result).toBe(`${forged}\nstderr:\n${tail}`);
    expect(result.endsWith(`\nstderr:\n${tail}`)).toBe(true);
    // A genuine re-append of the same block still collapses.
    expect(appendStderrContext(result, tail)).toBe(result);
  });
});

describe('shared UTF-16-safe truncation', () => {
  it('sliceTailSafeUtf16 never starts on an unpaired low surrogate', () => {
    const text = `a${'🔥'.repeat(10)}`;
    for (let budget = 1; budget <= text.length; budget++) {
      const sliced = sliceTailSafeUtf16(text, budget);
      expect(sliced.length).toBeLessThanOrEqual(budget);
      expect(sliced).not.toMatch(LONE_SURROGATE_RE);
    }
  });

  it('truncateMiddleSafeUtf16 keeps head and tail within budget across an astral straddle', () => {
    // A single long line whose astral characters straddle both cut points.
    const text = `HEAD-${'🚀'.repeat(400)}-TAIL`;
    for (const budget of [40, 41, 100, 101, 512]) {
      const bounded = truncateMiddleSafeUtf16(text, budget);
      expect(bounded.length).toBeLessThanOrEqual(budget);
      expect(bounded).not.toMatch(LONE_SURROGATE_RE);
      expect(bounded).toContain(' … ');
      expect(bounded.startsWith('HEAD-')).toBe(true);
      expect(bounded.endsWith('-TAIL')).toBe(true);
    }
    // Under budget: returned untouched.
    expect(truncateMiddleSafeUtf16('short', 40)).toBe('short');
  });
});
