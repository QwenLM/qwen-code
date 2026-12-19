/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createSessionScanNdjsonMachine,
  type SessionScanFrame,
} from './session-scan-ndjson.js';

interface Payload {
  value: string;
}

const HEADER = '{"type":"header","version":1}';
const DONE = '{"type":"done"}';
const record = (key: string, value = key): string =>
  JSON.stringify({ type: 'result', key, value });

function parseFrame(line: string): SessionScanFrame<Payload> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['type'] === 'header') {
    return obj['version'] === 1 ? { kind: 'header' } : undefined;
  }
  if (obj['type'] === 'done') return { kind: 'done' };
  if (obj['type'] !== 'result') return undefined;
  const key = obj['key'];
  const value = obj['value'];
  if (typeof key !== 'string' || typeof value !== 'string') return undefined;
  return { kind: 'record', key, record: { value } };
}

function setup(
  overrides: Partial<
    Parameters<typeof createSessionScanNdjsonMachine<Payload>>[0]
  > = {},
) {
  const delivered: Array<{ key: string; value: string; chars: number }> = [];
  const violations: string[] = [];
  const progress = vi.fn();
  const seenKeys = new Set<string>();
  const machine = createSessionScanNdjsonMachine<Payload>({
    parseFrame,
    onRecord: (key, payload, chars) =>
      delivered.push({ key, value: payload.value, chars }),
    onViolation: (reason) => violations.push(reason),
    seenKeys,
    onProgress: progress,
    emptyLinePolicy: 'consecutive',
    maxEmptyLines: 3,
    ...overrides,
  });
  return { machine, delivered, violations, progress, seenKeys };
}

describe('createSessionScanNdjsonMachine framing', () => {
  it('assembles lines split across chunks and strips a trailing CR', () => {
    const { machine, delivered, violations } = setup();
    const line = `${HEADER}\r\n${record('a')}\r\n${DONE}\r\n`;
    for (const ch of line) machine.pushText(ch);
    machine.finish();
    expect(violations).toEqual([]);
    expect(delivered).toEqual([
      { key: 'a', value: 'a', chars: record('a').length },
    ]);
    expect(machine.sawHeader).toBe(true);
    expect(machine.sawDone).toBe(true);
  });

  it('flushes an unterminated trailing line only on finish', () => {
    const { machine, delivered } = setup();
    machine.pushText(`${HEADER}\n${record('a')}`);
    expect(delivered).toEqual([]);
    machine.finish();
    expect(delivered.map((d) => d.key)).toEqual(['a']);
  });

  it('keeps multi-byte characters intact across chunk boundaries', () => {
    const { machine, delivered, violations } = setup();
    const line = record('k', '会话🙂');
    const text = `${HEADER}\n${line}\n${DONE}\n`;
    // Split inside the astral character so a surrogate pair really straddles
    // the boundary; a midpoint split lands between ASCII letters and leaves
    // the property in this test's name unwitnessed. No ceiling is set here:
    // every production caller feeds StringDecoder output, so a split pair is
    // out of contract for the byte measure (see the impl's ceiling comment).
    const pairAt = text.indexOf('🙂');
    expect(pairAt).toBeGreaterThan(-1);
    const mid = pairAt + 1;
    // Pin the boundary itself: without this, a fixture edit that drops the
    // astral character would leave mid at 0, pushText('') would be a no-op and
    // the whole document would arrive in one chunk with the test still green.
    expect(text.charCodeAt(mid - 1)).toBe(0xd83d);
    expect(text.charCodeAt(mid)).toBe(0xde42);
    machine.pushText(text.slice(0, mid));
    machine.pushText(text.slice(mid));
    machine.finish();
    expect(violations).toEqual([]);
    expect(delivered).toEqual([
      { key: 'k', value: '会话🙂', chars: line.length },
    ]);
  });

  it('does not bisect a frame on raw U+2028 / U+2029', () => {
    const { machine, delivered, violations } = setup();
    const line = record('k', 'a\u2028b\u2029c');
    machine.pushText(`${HEADER}\n${line}\n${DONE}\n`);
    machine.finish();
    expect(violations).toEqual([]);
    expect(delivered).toEqual([
      { key: 'k', value: 'a\u2028b\u2029c', chars: line.length },
    ]);
  });
});

describe('createSessionScanNdjsonMachine caps', () => {
  it('enforces a char ceiling on complete and unterminated lines', () => {
    // The cap must sit above HEADER so the header is accepted and the
    // violation provably comes from the subject line, not the first segment.
    const subject = record('abcdefghij');
    const cap = HEADER.length + 2;
    expect(subject.length).toBeGreaterThan(cap);

    const complete = setup({ maxLineChars: cap });
    complete.machine.pushText(`${HEADER}\n${subject}\n`);
    expect(complete.machine.sawHeader).toBe(true);
    expect(complete.violations).toEqual(['line exceeded byte/char cap']);
    expect(complete.delivered).toEqual([]);

    const pending = setup({ maxLineChars: cap });
    pending.machine.pushText(`${HEADER}\n${'x'.repeat(cap + 10)}`);
    expect(pending.machine.sawHeader).toBe(true);
    expect(pending.violations).toEqual([
      'unterminated line exceeded byte/char cap',
    ]);
  });

  it('accepts a line exactly at the ceiling and rejects one unit over', () => {
    // Pins `>` against `>=` for both units and both assembly branches. A legal
    // exact-fit frame must survive: the artifact arm derives its ceiling from a
    // byte budget.
    const line = record('k');
    expect(line.length).toBeGreaterThan(HEADER.length);
    for (const unit of ['chars', 'bytes'] as const) {
      const size =
        unit === 'chars' ? line.length : Buffer.byteLength(line, 'utf8');
      const opts = (cap: number) =>
        unit === 'chars' ? { maxLineChars: cap } : { maxLineBytes: cap };

      for (const terminated of [true, false]) {
        const tail = terminated ? '\n' : '';
        const fit = setup(opts(size));
        fit.machine.pushText(`${HEADER}\n${line}${tail}`);
        fit.machine.finish();
        expect(fit.violations).toEqual([]);
        expect(fit.delivered.map((d) => d.key)).toEqual(['k']);

        const over = setup(opts(size - 1));
        over.machine.pushText(`${HEADER}\n${line}${tail}`);
        over.machine.finish();
        expect(over.machine.sawHeader).toBe(true);
        expect(over.violations).toEqual([
          terminated
            ? 'line exceeded byte/char cap'
            : 'unterminated line exceeded byte/char cap',
        ]);
        expect(over.delivered).toEqual([]);
      }
    }
  });

  it('measures the raw segment in pushText but the stripped line in pushLine', () => {
    // The documented CRLF asymmetry, pinned in both directions: aligning the
    // two measures would break parity with the scanners this machine replaced.
    const line = record('a');
    const cap = line.length;

    const viaText = setup({ maxLineChars: cap });
    viaText.machine.pushText(`${HEADER}\n${line}\r\n`);
    expect(viaText.violations).toEqual(['line exceeded byte/char cap']);
    expect(viaText.delivered).toEqual([]);

    const viaLine = setup({ maxLineChars: cap });
    viaLine.machine.pushLine(HEADER);
    viaLine.machine.pushLine(`${line}\r`);
    expect(viaLine.violations).toEqual([]);
    expect(viaLine.delivered.map((d) => d.key)).toEqual(['a']);
  });

  it('enforces the ceiling on the pushLine path too', () => {
    // No production pushLine caller sets a ceiling today, so this case and the
    // byte-unit one below are the only witnesses for handleLine's own ceiling
    // re-check. Neither is a duplicate of the pushText cap tests: those fire
    // the assembly check before handleLine is reached.
    const line = record('a');
    const { machine, violations, delivered } = setup({
      maxLineChars: line.length - 1,
    });
    machine.pushLine(HEADER);
    machine.pushLine(line);
    expect(machine.sawHeader).toBe(true);
    expect(violations).toEqual(['line exceeded byte/char cap']);
    expect(delivered).toEqual([]);
  });

  it('enforces a byte ceiling on the pushLine path in UTF-8 bytes', () => {
    // The char-unit case above cannot separate `measure(line)` from
    // `line.length`: only a multi-byte line under a byte cap does that, and
    // every other byte-ceiling test drives pushText, whose assembly check
    // fires before handleLine is reached.
    const line = record('k', '会'.repeat(6));
    const cap = line.length + 1;
    expect(Buffer.byteLength(line, 'utf8')).toBeGreaterThan(cap);
    expect(HEADER.length).toBeLessThan(cap);
    const { machine, violations, delivered } = setup({ maxLineBytes: cap });
    machine.pushLine(HEADER);
    machine.pushLine(line);
    expect(machine.sawHeader).toBe(true);
    expect(violations).toEqual(['line exceeded byte/char cap']);
    expect(delivered).toEqual([]);
  });

  it('bounds an unterminated multi-byte tail in bytes', () => {
    // The tail branch is the third measure() call site. With ASCII the byte
    // and char measures are numerically identical, so only a multi-byte tail
    // separates `measure(tail)` from `tail.length` here.
    const { machine, violations, delivered } = setup({
      maxLineBytes: HEADER.length + 8,
    });
    machine.pushText(`${HEADER}\n`);
    machine.pushText('会'.repeat(13));
    expect(machine.sawHeader).toBe(true);
    expect(violations).toEqual(['unterminated line exceeded byte/char cap']);
    expect(delivered).toEqual([]);
  });

  it('measures the newline branch against the accumulated prefix, not the last chunk', () => {
    // The over-cap line arrives in pieces, so the segment that carries the
    // newline is itself under the cap. Only `pendingSize + segmentSize`
    // rejects it; measuring the segment alone would accept the stream.
    const line = record('a');
    const { machine, violations, delivered } = setup({
      maxLineChars: line.length,
    });
    machine.pushText(`${HEADER}\n`);
    machine.pushText(line.slice(0, 8));
    machine.pushText(`${line.slice(8)}\r\n`);
    expect(machine.sawHeader).toBe(true);
    expect(violations).toEqual(['line exceeded byte/char cap']);
    expect(delivered).toEqual([]);
  });

  it('accumulates the ceiling across chunks and resets it per line', () => {
    // One line delivered in fragments that only together exceed the cap.
    const fragmented = setup({ maxLineBytes: 64 });
    fragmented.machine.pushText(`${HEADER}\n`);
    fragmented.machine.pushText('x'.repeat(40));
    fragmented.machine.pushText('y'.repeat(40));
    expect(fragmented.violations).toHaveLength(1);

    // Two separate lines of the same size must both fit: the pending
    // accounting has to reset at every newline. Each line is under the cap on
    // its own but their sum is over it.
    const perLine = setup({ maxLineBytes: 64 });
    perLine.machine.pushText(`${HEADER}\n`);
    for (const key of ['a', 'b']) {
      const line = record(key);
      expect(line.length).toBeLessThanOrEqual(64);
      const mid = Math.floor(line.length / 2);
      perLine.machine.pushText(line.slice(0, mid));
      perLine.machine.pushText(line.slice(mid));
      perLine.machine.pushText('\n');
    }
    perLine.machine.finish();
    expect(perLine.violations).toEqual([]);
    expect(perLine.delivered.map((d) => d.key)).toEqual(['a', 'b']);
  });

  it('measures a byte ceiling in UTF-8 bytes, not UTF-16 units', () => {
    // 6 multi-byte chars: the line is longer in UTF-8 bytes than in UTF-16
    // units, so a cap between the two lengths separates the two policies.
    const line = record('k', '会'.repeat(6));
    const cap = line.length + 1;
    expect(Buffer.byteLength(line, 'utf8')).toBeGreaterThan(cap);

    const bytes = setup({ maxLineBytes: cap });
    bytes.machine.pushText(`${HEADER}\n${line}\n`);
    expect(bytes.violations).toHaveLength(1);
    expect(bytes.delivered).toEqual([]);

    const chars = setup({ maxLineChars: cap });
    chars.machine.pushText(`${HEADER}\n${line}\n`);
    expect(chars.violations).toEqual([]);
    expect(chars.delivered).toHaveLength(1);
  });
});

describe('createSessionScanNdjsonMachine empty lines', () => {
  it('counts consecutive empties and resets on a non-empty line', () => {
    const { machine, violations } = setup({
      emptyLinePolicy: 'consecutive',
      maxEmptyLines: 2,
    });
    machine.pushText(`${HEADER}\n\n\n${record('a')}\n\n\n${DONE}\n`);
    machine.finish();
    expect(violations).toEqual([]);
  });

  it('counts cumulative empties across the whole stream', () => {
    const { machine, violations } = setup({
      emptyLinePolicy: 'cumulative',
      maxEmptyLines: 2,
    });
    // Two runs of empties that each stay under the cap add up past it.
    machine.pushText(`${HEADER}\n\n${record('a')}\n\n\n${DONE}\n`);
    machine.finish();
    expect(violations).toEqual(['empty-line flood']);
  });
});

describe('createSessionScanNdjsonMachine envelope', () => {
  // The reason is the whole content of onViolation and is interpolated into the
  // pr-command abort diagnostic, so each row pins its own reason: asserting only
  // the count lets two branches be collapsed or mis-ordered silently.
  it.each([
    ['record before header', `${record('a')}\n`, 'first frame is not header'],
    ['duplicate header', `${HEADER}\n${HEADER}\n`, 'duplicate header frame'],
    ['duplicate done', `${HEADER}\n${DONE}\n${DONE}\n`, 'duplicate done frame'],
    [
      'record after done',
      `${HEADER}\n${DONE}\n${record('a')}\n`,
      'record after done',
    ],
    ['malformed JSON', `${HEADER}\nnot-json\n`, 'malformed frame'],
    ['non-object frame', `${HEADER}\n[1,2]\n`, 'malformed frame'],
    ['unknown frame type', `${HEADER}\n{"type":"nope"}\n`, 'malformed frame'],
    [
      'bad header version',
      '{"type":"header","version":2}\n',
      'malformed frame',
    ],
  ])('rejects %s', (_name, text, reason) => {
    const { machine, violations, delivered } = setup();
    machine.pushText(text);
    machine.finish();
    expect(violations).toEqual([reason]);
    expect(delivered).toEqual([]);
    expect(machine.invalid).toBe(true);
  });

  it('rejects a duplicate record key and keeps the first delivery', () => {
    const { machine, violations, delivered } = setup();
    machine.pushText(
      `${HEADER}\n${record('a', 'first')}\n${record('a', 'second')}\n`,
    );
    expect(violations).toEqual(['duplicate record key']);
    expect(delivered).toEqual([
      { key: 'a', value: 'first', chars: record('a', 'first').length },
    ]);
  });

  it('latches after the first violation and never calls onViolation twice', () => {
    const { machine, violations, delivered, progress } = setup();
    machine.pushText(`${HEADER}\nnot-json\n`);
    const progressCalls = progress.mock.calls.length;
    machine.pushText(`${record('a')}\n${DONE}\n`);
    machine.finish();
    expect(violations).toHaveLength(1);
    expect(delivered).toEqual([]);
    expect(progress.mock.calls.length).toBe(progressCalls);
  });

  it('latches before notifying so a re-entering policy callback cannot deliver more', () => {
    const delivered: string[] = [];
    const violations: string[] = [];
    const machine = createSessionScanNdjsonMachine<Payload>({
      parseFrame,
      onRecord: (key) => delivered.push(key),
      onViolation: (reason) => {
        violations.push(reason);
        // A policy that re-enters the machine must not get more work through.
        machine.pushText(`${record('a')}\n${DONE}\n`);
        machine.finish();
      },
      seenKeys: new Set<string>(),
      emptyLinePolicy: 'consecutive',
      maxEmptyLines: 3,
    });
    machine.pushText(`${HEADER}\nnot-json\n`);
    machine.pushText(`${record('b')}\n${DONE}\n`);
    machine.finish();
    expect(violations).toHaveLength(1);
    expect(delivered).toEqual([]);
    expect(machine.sawDone).toBe(false);
  });

  it('reports progress once per accepted header, record and done', () => {
    const { machine, progress } = setup();
    machine.pushText(`${HEADER}\n${record('a')}\n${record('b')}\n${DONE}\n`);
    expect(progress).toHaveBeenCalledTimes(4);
  });

  it('stops pushing and flushing once isStopped turns true', () => {
    // A chunk already in flight when the caller aborts must not be measured:
    // without pushText's entry guard an over-cap chunk fires onViolation for
    // input the caller abandoned, reporting an aborted scan as a protocol
    // violation. The cap stays above HEADER so the header is accepted first.
    let stopped = false;
    const { machine, delivered, violations } = setup({
      isStopped: () => stopped,
      maxLineChars: HEADER.length + 8,
    });
    machine.pushText(`${HEADER}\n`);
    expect(machine.sawHeader).toBe(true);
    stopped = true;
    machine.pushText(`${'x'.repeat(HEADER.length + 40)}\n`);
    machine.pushText(`${record('a')}\n`);
    machine.finish();
    expect(delivered).toEqual([]);
    expect(violations).toEqual([]);
    expect(machine.invalid).toBe(false);
  });

  it('stops mid-chunk once the stop guard turns true during delivery', () => {
    let stopped = false;
    const delivered: string[] = [];
    const machine = createSessionScanNdjsonMachine<Payload>({
      parseFrame,
      onRecord: (key) => {
        delivered.push(key);
        stopped = true;
      },
      onViolation: () => {
        throw new Error('must not violate');
      },
      seenKeys: new Set<string>(),
      isStopped: () => stopped,
      emptyLinePolicy: 'consecutive',
      maxEmptyLines: 3,
    });
    machine.pushText(
      `${HEADER}\n${record('a')}\n${record('b')}\n${record('c')}\n${DONE}\n`,
    );
    expect(delivered).toEqual(['a']);
    expect(machine.sawDone).toBe(false);
  });

  it('stops pushLine callers once the stop guard turns true', () => {
    // The readline-driven callers never enter pushText, so the entry check in
    // handleLine is their only stop guard.
    let stopped = false;
    const delivered: string[] = [];
    const machine = createSessionScanNdjsonMachine<Payload>({
      parseFrame,
      onRecord: (key) => delivered.push(key),
      onViolation: () => {
        throw new Error('must not violate');
      },
      seenKeys: new Set<string>(),
      isStopped: () => stopped,
      emptyLinePolicy: 'cumulative',
      maxEmptyLines: 3,
    });
    machine.pushLine(HEADER);
    machine.pushLine(record('a'));
    stopped = true;
    machine.pushLine(record('b'));
    machine.pushLine(DONE);
    machine.finish();
    expect(delivered).toEqual(['a']);
    expect(machine.sawDone).toBe(false);
  });

  it('raises no further violation after the stop guard turns true mid-chunk', () => {
    // Without the post-handleLine stop check the loop keeps measuring the
    // remaining segments and fires onViolation for an over-cap line the caller
    // has already stopped caring about.
    let stopped = false;
    const delivered: string[] = [];
    const violations: string[] = [];
    const machine = createSessionScanNdjsonMachine<Payload>({
      parseFrame,
      onRecord: (key) => {
        delivered.push(key);
        stopped = true;
      },
      onViolation: (reason) => violations.push(reason),
      seenKeys: new Set<string>(),
      isStopped: () => stopped,
      maxLineChars: 40,
      emptyLinePolicy: 'consecutive',
      maxEmptyLines: 3,
    });
    expect(record('a').length).toBeLessThanOrEqual(40);
    machine.pushText(`${HEADER}\n${record('a')}\n${'x'.repeat(60)}\n`);
    expect(delivered).toEqual(['a']);
    expect(violations).toEqual([]);
    expect(machine.invalid).toBe(false);
  });

  it('shares the caller-owned seenKeys set so replay can filter delivered keys', () => {
    const { machine, seenKeys } = setup();
    machine.pushText(`${HEADER}\n${record('a')}\n${record('b')}\n`);
    expect([...seenKeys].sort()).toEqual(['a', 'b']);
  });
});
