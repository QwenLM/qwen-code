/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setStderrLineDecorator,
  writeStderrLine,
  writeStderrLineSafe,
} from './stderr-line.js';

afterEach(() => {
  setStderrLineDecorator(undefined);
  vi.restoreAllMocks();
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

  it('swallows a write failure', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });

    expect(() => writeStderrLineSafe('boom')).not.toThrow();
  });
});

describe('setStderrLineDecorator', () => {
  it('decorates the lines writeStderrLineSafe writes, and no others', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    setStderrLineDecorator((line) => `[tag] ${line}`);

    writeStderrLineSafe('safe');
    writeStderrLine('plain');

    expect(write.mock.calls).toEqual([['[tag] safe\n'], ['plain\n']]);
  });

  it('writes the undecorated line when the decorator throws', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    setStderrLineDecorator(() => {
      throw new Error('decorator failed');
    });

    writeStderrLineSafe('kept');

    expect(write).toHaveBeenCalledWith('kept\n');
  });
});
