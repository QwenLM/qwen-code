/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The CLI's stdio helpers, which now live in the serve package, hold the
// stderr line writer that the settings package and acp-bridge copy
// (packages/settings/src/utils/stderr-line.ts says why). These cases keep the
// copies writing the same bytes. The safe writers of the CLI and the settings
// package also run the decorator that `qwen serve` registers on both; the
// comparison runs with none registered.

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cli from '../../packages/serve/src/support/utils/stdioHelpers.js';
import * as settings from '../../packages/settings/src/utils/stderr-line.js';
import * as bridge from '../../packages/acp-bridge/src/internal/stderrLine.js';

const MESSAGES = ['plain', 'ends\n', '', '\n', 'two\nlines', 'crlf\r\n'];

function writesOf(writer: (message: string) => void): unknown[] {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  for (const message of MESSAGES) writer(message);
  const chunks = write.mock.calls.map(([chunk]) => chunk);
  write.mockRestore();
  return chunks;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('copies of the stderr line writer', () => {
  it('write the bytes the CLI writes', () => {
    const expected = writesOf(cli.writeStderrLine);
    expect(writesOf(settings.writeStderrLine)).toEqual(expected);
    expect(writesOf(bridge.writeStderrLine)).toEqual(expected);
    expect(writesOf(cli.writeStderrLineSafe)).toEqual(expected);
    expect(writesOf(settings.writeStderrLineSafe)).toEqual(expected);
  });

  it('throw or swallow a failed write as the CLI does', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });
    for (const writer of [
      cli.writeStderrLine,
      settings.writeStderrLine,
      bridge.writeStderrLine,
    ]) {
      expect(() => writer('boom')).toThrow('write EPIPE');
    }
    for (const writer of [
      cli.writeStderrLineSafe,
      settings.writeStderrLineSafe,
    ]) {
      expect(() => writer('boom')).not.toThrow();
    }
  });
});
