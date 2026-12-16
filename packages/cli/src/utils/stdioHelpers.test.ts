/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripAnsiAndControl as coreStripAnsiAndControl } from '@qwen-code/qwen-code-core/utils/textUtils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  sanitizeDaemonLogLine,
  setStderrLineDecorator,
  stripAnsiAndControl,
  writeStderrLine,
  writeStderrLineSafe,
  writeStdoutLineSafe,
} from './stdioHelpers.js';

afterEach(() => vi.restoreAllMocks());

// Pins the local copy of core's `stripAnsiAndControl`, which the module itself
// cannot import (see the helper's docstring); the import above is test-only,
// where vitest resolves core's subpaths to live source.
const STRIP_CORPUS = [
  'plain \u4e2d\u6587',
  '\x1b[2Jevil',
  '\x1b[31mred\x1b[0m',
  // OSC 8 hyperlink, core's case: the link text survives, the payload does not.
  '\x1b]8;;http://attacker\x07click\x1b]8;;\x07',
  'a\x00b\x07c\x7fd',
  'x\u0080y\u0081z',
];

describe('stripAnsiAndControl', () => {
  it("matches core's output so a core-side hardening cannot strand this copy", () => {
    for (const input of STRIP_CORPUS) {
      expect(stripAnsiAndControl(input)).toBe(coreStripAnsiAndControl(input));
    }
  });

  it('strips escape sequences and residual C0/C1 controls, including DEL', () => {
    expect(stripAnsiAndControl('a\x00b\x07c\x7fd')).toBe('abcd');
    expect(stripAnsiAndControl('x\u0080y\u0081z')).toBe('xyz');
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

  it('applies setStderrLineDecorator and degrades gracefully if the decorator throws', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      setStderrLineDecorator((line) => `[trace_id=abc] ${line}`);
      writeStderrLineSafe('hello');
      expect(write).toHaveBeenLastCalledWith('[trace_id=abc] hello\n');

      setStderrLineDecorator(() => {
        throw new Error('decorator failed');
      });
      writeStderrLineSafe('fallback');
      expect(write).toHaveBeenLastCalledWith('fallback\n');
    } finally {
      setStderrLineDecorator(undefined);
    }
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
