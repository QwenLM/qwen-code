/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import chalk from 'chalk';
import { BRAND_FIXED_ENV_PREFIX } from '@qwen-code/core';
import type { Color, TextStyles } from './styles.js';

/**
 * xterm.js (VS Code, Cursor, code-server, Coder) has supported truecolor
 * since 2017, but code-server/Coder containers often don't set
 * COLORTERM=truecolor. chalk's supports-color doesn't recognize
 * TERM_PROGRAM=vscode (it only knows iTerm.app/Apple_Terminal), so it falls
 * through to the -256color regex → level 2. At level 2, chalk.rgb()
 * downgrades to the nearest 6×6×6 cube color: rgb(215,119,87) (orange)
 * → idx 174 rgb(215,135,135) — washed-out salmon.
 *
 * Gated on level === 2 (not < 3) to respect NO_COLOR / FORCE_COLOR=0 —
 * those yield level 0 and are an explicit "no colors" request. Desktop VS
 * Code sets COLORTERM=truecolor itself, so this is a no-op there (already 3).
 *
 * Must run BEFORE the tmux clamp — if tmux is running inside a VS Code
 * terminal, tmux's passthrough limitation wins and we want level 2.
 */
function boostChalkLevelForXtermJs(): boolean {
  if (process.env['TERM_PROGRAM'] === 'vscode' && chalk.level === 2) {
    chalk.level = 3;
    return true;
  }
  return false;
}

/**
 * tmux parses truecolor SGR (\e[48;2;r;g;bm) into its cell buffer correctly,
 * but its client-side emitter only re-emits truecolor to the outer terminal if
 * the outer terminal advertises Tc/RGB capability (via terminal-overrides).
 * Default tmux config doesn't set this, so tmux emits the cell to iTerm2/etc
 * WITHOUT the bg sequence — outer terminal's buffer has bg=default → black on
 * dark profiles. Clamping to level 2 makes chalk emit 256-color (\e[48;5;Nm),
 * which tmux passes through cleanly. grey93 (255) is visually identical to
 * rgb(240,240,240).
 *
 * Users who HAVE set `terminal-overrides ,*:Tc` get a technically-unnecessary
 * downgrade, but the visual difference is imperceptible. Querying
 * `tmux show -gv terminal-overrides` to detect this would add a subprocess on
 * startup — not worth it.
 *
 * $TMUX is a pty-lifecycle env var set by tmux itself; it never comes from
 * globalSettings.env, so reading it here is correct. chalk is a singleton, so
 * this clamps ALL truecolor output (fg+bg+hex) across the entire app.
 */
function clampChalkLevelForTmux(): boolean {
  // bg.ts sets terminal-overrides :Tc before attach, so truecolor passes
  // through — skip the clamp. General escape hatch for anyone who's
  // configured their tmux correctly.
  if (process.env['QODEER_TMUX_TRUECOLOR']) return false;
  if (process.env['TMUX'] && chalk.level > 2) {
    chalk.level = 2;
    return true;
  }
  return false;
}

function isGnuScreenCompatibilityLayer(): boolean {
  if (process.env['STY']) {
    return true;
  }
  if (process.env['TMUX']) {
    return false;
  }
  const term = process.env['TERM'] ?? '';
  const termcap = process.env['TERMCAP'] ?? '';
  return (
    term === 'screen' ||
    term.startsWith('screen-') ||
    termcap.startsWith('SC|screen|')
  );
}

/**
 * GNU screen's pty can advertise screen-256color while still mangling 24-bit
 * SGR, especially when users force COLORTERM=truecolor. Keep screen at 256
 * colors unless a power user explicitly opts into truecolor.
 */
function clampChalkLevelForGnuScreen(): boolean {
  if (process.env[`${BRAND_FIXED_ENV_PREFIX}SCREEN_TRUECOLOR`] === '1') return false;
  if (isGnuScreenCompatibilityLayer() && chalk.level > 2) {
    chalk.level = 2;
    return true;
  }
  return false;
}

/**
 * macOS Terminal.app only supports 256 colors (8-bit SGR). Even if a user's
 * shell profile exports COLORTERM=truecolor, keep chalk at level 2 so colors
 * downgrade cleanly instead of emitting unrecognized 24-bit sequences.
 */
function clampChalkLevelForAppleTerminal(): boolean {
  if (process.env['TERM_PROGRAM'] === 'Apple_Terminal' && chalk.level > 2) {
    chalk.level = 2;
    return true;
  }
  return false;
}

// Computed once at module load — terminal/tmux environment doesn't change mid-session.
// Order matters: boost first so terminal multiplexers / Apple Terminal can re-clamp afterwards.
// Exported for debugging — tree-shaken if unused.
export const CHALK_BOOSTED_FOR_XTERMJS = boostChalkLevelForXtermJs();
export const CHALK_CLAMPED_FOR_TMUX = clampChalkLevelForTmux();
export const CHALK_CLAMPED_FOR_GNU_SCREEN = clampChalkLevelForGnuScreen();
export const CHALK_CLAMPED_FOR_APPLE_TERMINAL =
  clampChalkLevelForAppleTerminal();

export type ColorType = 'foreground' | 'background';

const RGB_REGEX = /^rgb\(\s?(\d+),\s?(\d+),\s?(\d+)\s?\)$/;
const ANSI_REGEX = /^ansi256\(\s?(\d+)\s?\)$/;

export const colorize = (
  str: string,
  color: string | undefined,
  type: ColorType,
): string => {
  if (!color) {
    return str;
  }

  // Theme tokens may use bare ANSI names, while raw Ink styles use ansi:name.
  if (/^(?:ansi:)?[a-z]+$/i.test(color)) {
    const value = color.toLowerCase().replace(/^ansi:/, '');
    switch (value) {
      case 'black':
        return type === 'foreground' ? chalk.black(str) : chalk.bgBlack(str);
      case 'red':
        return type === 'foreground' ? chalk.red(str) : chalk.bgRed(str);
      case 'green':
        return type === 'foreground' ? chalk.green(str) : chalk.bgGreen(str);
      case 'yellow':
        return type === 'foreground' ? chalk.yellow(str) : chalk.bgYellow(str);
      case 'blue':
        return type === 'foreground' ? chalk.blue(str) : chalk.bgBlue(str);
      case 'magenta':
        return type === 'foreground'
          ? chalk.magenta(str)
          : chalk.bgMagenta(str);
      case 'cyan':
        return type === 'foreground' ? chalk.cyan(str) : chalk.bgCyan(str);
      case 'white':
        return type === 'foreground' ? chalk.white(str) : chalk.bgWhite(str);
      case 'gray':
      case 'grey':
      case 'blackbright':
        return type === 'foreground'
          ? chalk.blackBright(str)
          : chalk.bgBlackBright(str);
      case 'redbright':
        return type === 'foreground'
          ? chalk.redBright(str)
          : chalk.bgRedBright(str);
      case 'greenbright':
        return type === 'foreground'
          ? chalk.greenBright(str)
          : chalk.bgGreenBright(str);
      case 'yellowbright':
        return type === 'foreground'
          ? chalk.yellowBright(str)
          : chalk.bgYellowBright(str);
      case 'bluebright':
        return type === 'foreground'
          ? chalk.blueBright(str)
          : chalk.bgBlueBright(str);
      case 'magentabright':
        return type === 'foreground'
          ? chalk.magentaBright(str)
          : chalk.bgMagentaBright(str);
      case 'cyanbright':
        return type === 'foreground'
          ? chalk.cyanBright(str)
          : chalk.bgCyanBright(str);
      case 'whitebright':
        return type === 'foreground'
          ? chalk.whiteBright(str)
          : chalk.bgWhiteBright(str);
    }
  }

  if (color.startsWith('#')) {
    return type === 'foreground'
      ? chalk.hex(color)(str)
      : chalk.bgHex(color)(str);
  }

  if (color.startsWith('ansi256')) {
    const matches = ANSI_REGEX.exec(color);

    if (!matches) {
      return str;
    }

    const value = Number(matches[1]);

    return type === 'foreground'
      ? chalk.ansi256(value)(str)
      : chalk.bgAnsi256(value)(str);
  }

  if (color.startsWith('rgb')) {
    const matches = RGB_REGEX.exec(color);

    if (!matches) {
      return str;
    }

    const firstValue = Number(matches[1]);
    const secondValue = Number(matches[2]);
    const thirdValue = Number(matches[3]);

    return type === 'foreground'
      ? chalk.rgb(firstValue, secondValue, thirdValue)(str)
      : chalk.bgRgb(firstValue, secondValue, thirdValue)(str);
  }

  return str;
};

/**
 * Apply TextStyles to a string using chalk.
 * This is the inverse of parsing ANSI codes - we generate them from structured styles.
 * Theme resolution happens at component layer, not here.
 */
export function applyTextStyles(text: string, styles: TextStyles): string {
  let result = text;

  // Apply styles in reverse order of desired nesting.
  // chalk wraps text so later calls become outer wrappers.
  // Desired order (outermost to innermost):
  //   background > foreground > text modifiers
  // So we apply: text modifiers first, then foreground, then background last.

  if (styles.inverse) {
    result = chalk.inverse(result);
  }

  if (styles.strikethrough) {
    result = chalk.strikethrough(result);
  }

  if (styles.underline) {
    result = chalk.underline(result);
  }

  if (styles.italic) {
    result = chalk.italic(result);
  }

  if (styles.bold) {
    result = chalk.bold(result);
  }

  if (styles.dim) {
    result = chalk.dim(result);
  }

  if (styles.color) {
    // Color is now always a raw color value (theme resolution happens at component layer)
    result = colorize(result, styles.color, 'foreground');
  }

  if (styles.backgroundColor) {
    // backgroundColor is now always a raw color value
    result = colorize(result, styles.backgroundColor, 'background');
  }

  return result;
}

/**
 * Apply a raw color value to text.
 * Theme resolution should happen at component layer, not here.
 */
export function applyColor(text: string, color: Color | undefined): string {
  if (!color) {
    return text;
  }
  return colorize(text, color, 'foreground');
}
