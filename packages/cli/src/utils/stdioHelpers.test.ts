/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  sanitizeDaemonLogLine,
  stripAnsiAndControl,
  writeStderrLine,
  writeStderrLineSafe,
  writeStdoutLineSafe,
} from './stdioHelpers.js';

afterEach(() => vi.restoreAllMocks());

// Pins the local copy of core's `stripAnsiAndControl`, which cannot be
// imported here (see the helper's docstring). If core's rule is hardened,
// this case should be updated in the same change.
describe('stripAnsiAndControl', () => {
  it('strips escape sequences and residual C0/C1 controls, including DEL', () => {
    // Cases mirror `packages/core/src/utils/textUtils.test.ts`; the C1 range is
    // the one a previously drifted local copy missed.
    expect(stripAnsiAndControl('\x1b[31ma\x00b\x07c\x7fd')).toBe('abcd');
    expect(stripAnsiAndControl('x\u0080y\u0081z')).toBe('xyz');
    expect(stripAnsiAndControl('plain \u4e2d\u6587')).toBe(
      'plain \u4e2d\u6587',
    );
  });
});

describe('sanitizeDaemonLogLine', () => {
  it('removes escapes before substituting log-line-unsafe characters', () => {
    // The order is load-bearing: substituting first would leave the `[2J` tail.
    expect(sanitizeDaemonLogLine('a\x1b[2Jb\nc')).toBe('abc');
    expect(sanitizeDaemonLogLine('x\u202ey\u200bz')).toBe('x y z');
  });
});

describe('writeStderrLine', () => {
  it('appends a newline, but not a second one', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    writeStderrLine('plain');
    writeStderrLine('already\n');

    expect(write).toHaveBeenNthCalledWith(1, 'plain\n');
    expect(write).toHaveBeenNthCalledWith(2, 'already\n');
  });

  it('propagates a write failure', () => {
    // The default on purpose: most of the CLI wants a broken stderr to be loud.
    vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });

    expect(() => writeStderrLine('boom')).toThrow('write EPIPE');
  });
});

describe('writeStderrLineSafe', () => {
  it('writes exactly like writeStderrLine when stderr is healthy', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    writeStderrLineSafe('hello');

    expect(write).toHaveBeenCalledWith('hello\n');
  });

  it('swallows EPIPE instead of taking the caller down with it', () => {
    // `qwen … | head`, or a daemon whose stderr reader went away. Callers use
    // this where the write is incidental and a throw would destroy real work —
    // abandoning a transcript replay over a failed diagnostic, say.
    vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });

    expect(() => writeStderrLineSafe('boom')).not.toThrow();
  });
});

describe('writeStdoutLineSafe', () => {
  it('writes with a trailing newline when stdout is healthy', () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    writeStdoutLineSafe('hello');

    expect(write).toHaveBeenCalledWith('hello\n');
  });

  it('swallows EPIPE instead of taking the caller down with it', () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });

    expect(() => writeStdoutLineSafe('boom')).not.toThrow();
  });
});
