/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRAND_FIXED_ENV_PREFIX } from '@qwen-code/core';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each(['foreground', 'background'] as const)(
  'renders the ANSI theme green color name as %s',
  async (type) => {
    const { default: chalk } = await import('chalk');
    const { colorize } = await import('./colorize.js');
    const originalLevel = chalk.level;
    chalk.level = 3;
    try {
      const expected =
        type === 'foreground' ? chalk.green('x') : chalk.bgGreen('x');
      expect(colorize('x', 'green', type)).toBe(expected);
      expect(colorize('x', 'ansi:green', type)).toBe(expected);
    } finally {
      chalk.level = originalLevel;
    }
  },
);

it.each([
  ['blackbright', 90],
  ['gray', 90],
  ['grey', 90],
  ['redbright', 91],
  ['greenbright', 92],
  ['yellowbright', 93],
  ['bluebright', 94],
  ['magentabright', 95],
  ['cyanbright', 96],
  ['whitebright', 97],
] as const)('preserves palette slot for %s', async (name, code) => {
  const { default: chalk } = await import('chalk');
  const { colorize } = await import('./colorize.js');
  const originalLevel = chalk.level;
  chalk.level = 3;
  try {
    for (const value of [name, `ansi:${name}`, name.toUpperCase()]) {
      expect(colorize('x', value, 'foreground')).toBe(`\x1b[${code}mx\x1b[39m`);
      expect(colorize('x', value, 'background')).toBe(`\x1b[${code + 10}mx\x1b[49m`);
    }
  } finally {
    chalk.level = originalLevel;
  }
});

describe('colorize GNU screen compatibility', () => {
  it('clamps truecolor output to 256-color inside GNU screen', async () => {
    vi.stubEnv('COLORTERM', 'truecolor');
    vi.stubEnv('TERM', 'screen-256color');
    vi.stubEnv('STY', '1234.pts-0.host');
    vi.stubEnv('TMUX', '');

    const { default: chalk } = await import('chalk');
    chalk.level = 3;

    const { CHALK_CLAMPED_FOR_GNU_SCREEN, colorize } = await import(
      './colorize.js'
    );
    const output = colorize('x', '#112233', 'background');

    expect(CHALK_CLAMPED_FOR_GNU_SCREEN).toBe(true);
    expect(chalk.level).toBe(2);
    expect(output).toContain('\x1b[48;5;');
    expect(output).not.toContain('\x1b[48;2;');
  });

  it('keeps truecolor output in GNU screen when explicitly requested', async () => {
    vi.stubEnv('COLORTERM', 'truecolor');
    vi.stubEnv('TERM', 'screen-256color');
    vi.stubEnv('STY', '1234.pts-0.host');
    vi.stubEnv('TMUX', '');
    vi.stubEnv(`${BRAND_FIXED_ENV_PREFIX}SCREEN_TRUECOLOR`, '1');

    const { default: chalk } = await import('chalk');
    chalk.level = 3;

    const { CHALK_CLAMPED_FOR_GNU_SCREEN, colorize } = await import(
      './colorize.js'
    );
    const output = colorize('x', '#112233', 'background');

    expect(CHALK_CLAMPED_FOR_GNU_SCREEN).toBe(false);
    expect(chalk.level).toBe(3);
    expect(output).toContain('\x1b[48;2;17;34;51m');
  });
});

describe('colorize Apple_Terminal compatibility & StylePool 24-bit downgrade', () => {
  it('clamps truecolor output to 256-color in Apple_Terminal even with COLORTERM=truecolor', async () => {
    vi.stubEnv('TERM_PROGRAM', 'Apple_Terminal');
    vi.stubEnv('COLORTERM', 'truecolor');
    vi.stubEnv('TERM', 'xterm-256color');
    vi.stubEnv('STY', '');
    vi.stubEnv('TMUX', '');

    const { default: chalk } = await import('chalk');
    chalk.level = 3;

    const { CHALK_CLAMPED_FOR_APPLE_TERMINAL, colorize } = await import(
      './colorize.js'
    );
    const output = colorize('x', '#1A1917', 'background');

    expect(CHALK_CLAMPED_FOR_APPLE_TERMINAL).toBe(true);
    expect(chalk.level).toBe(2);
    expect(output).toContain('\x1b[48;5;');
    expect(output).not.toContain('\x1b[48;2;');
  });

  it('downgrades raw 24-bit SGR in StylePool to nearest 256-color when chalk.level is 2', async () => {
    const { default: chalk } = await import('chalk');
    const { StylePool } = await import('./screen.js');
    const originalLevel = chalk.level;
    try {
      chalk.level = 2;
      const pool = new StylePool();
      const id = pool.intern([
        { type: 'ansi', code: '\x1b[48;2;26;25;23m', endCode: '\x1b[49m' },
        { type: 'ansi', code: '\x1b[38;2;255;255;255m', endCode: '\x1b[39m' },
      ]);
      const codes = pool.get(id).map((c) => c.code);
      // Near-neutral charcoal #1A1917 maps to grayscale ramp 234 instead of
      // maroon cube slot 52.
      expect(codes).toEqual(['\x1b[48;5;234m', '\x1b[38;5;231m']);
      expect(pool.transition(pool.none, id)).not.toContain(';2;');

      chalk.level = 3;
      const trueColorPool = new StylePool();
      const tcId = trueColorPool.intern([
        { type: 'ansi', code: '\x1b[48;2;26;25;23m', endCode: '\x1b[49m' },
      ]);
      expect(trueColorPool.get(tcId).map((c) => c.code)).toEqual([
        '\x1b[48;2;26;25;23m',
      ]);
    } finally {
      chalk.level = originalLevel;
    }
  });
});
