/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
  writeStdoutLine: vi.fn(),
  clearScreen: vi.fn(),
}));

/** Parses `args` as the CLI would, reporting the rejection instead of exiting. */
async function parse(args: string[]) {
  const originalArgv = process.argv;
  const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${String(code)})`);
  });
  process.argv = ['node', 'qwen', ...args];
  try {
    const { parseArguments } = await import('./parse-arguments.js');
    return { argv: await parseArguments(), exited: false };
  } catch (error) {
    if (!exit.mock.calls.length) throw error;
    return {
      argv: undefined,
      exited: true,
      // The exit spy's own report can follow the diagnostic, so every line the
      // run wrote is searched rather than only the last.
      message: mockWriteStderrLine.mock.calls
        .map((call) => String(call[0]))
        .join('\n'),
      code: exit.mock.calls.at(-1)?.[0],
    };
  } finally {
    process.argv = originalArgv;
    exit.mockRestore();
    mockWriteStderrLine.mockClear();
  }
}

describe('--reasoning-effort parsing', () => {
  it('keeps a positional prompt with trailing -i interactive when omitted', async () => {
    const result = await parse(['review this', '-i']);
    expect(result.argv?.promptInteractive).toBe('review this');
  });

  it.each([['-p', 'review this'], ['review this']])(
    'accepts one tier for a headless prompt (%s)',
    async (...prefix) => {
      const result = await parse([
        '--reasoning-effort',
        'low',
        '--output-format',
        'json',
        ...prefix,
      ]);
      expect(result.exited).toBe(false);
      expect(result.argv?.reasoningEffort).toBe('low');
      expect(result.argv?.prompt).toBe('review this');
    },
  );

  it('accepts every native tier and leaves an omitted run alone', async () => {
    for (const tier of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const result = await parse(['--reasoning-effort', tier, '-p', 'hi']);
      expect(result.argv?.reasoningEffort).toBe(tier);
    }
    const omitted = await parse(['-p', 'hi']);
    expect(omitted.argv?.reasoningEffort).toBeUndefined();
  });

  it.each([['MAX'], ['none'], ['default'], ['bad'], ['']])(
    'rejects the value "%s"',
    async (value) => {
      const result = await parse(['--reasoning-effort', value, '-p', 'hi']);
      expect(result.exited).toBe(true);
      expect(result.code).toBe(1);
      expect(result.message).toContain('--reasoning-effort');
    },
  );

  it('rejects a repeated flag instead of keeping the last tier', async () => {
    const result = await parse([
      '--reasoning-effort',
      'low',
      '--reasoning-effort',
      'high',
      '-p',
      'hi',
    ]);
    expect(result.exited).toBe(true);
    expect(result.message).toContain('Cannot repeat --reasoning-effort');
  });

  it.each([
    ['interactive', ['-i', 'continue']],
    ['trailing -i', ['review this', '-i']],
    ['leading -i', ['-i', '--output-format', 'text', 'review this']],
    ['ACP', ['--acp']],
    [
      'stream-json input',
      ['--input-format', 'stream-json', '--output-format', 'stream-json'],
    ],
  ])('rejects %s input', async (_name, extra) => {
    const result = await parse(['--reasoning-effort', 'high', ...extra]);
    expect(result.exited).toBe(true);
    expect(result.message).toContain('--reasoning-effort');
  });
});
