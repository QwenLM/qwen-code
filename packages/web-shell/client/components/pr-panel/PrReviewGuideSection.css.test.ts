/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  resolve(__dirname, 'PrReviewGuideSection.module.css'),
  'utf8',
);
const appCss = readFileSync(resolve(__dirname, '../../App.module.css'), 'utf8');
const globalsCss = readFileSync(
  resolve(__dirname, '../../styles/globals.css'),
  'utf8',
);

function extractDarkCascadeVars(): Record<string, string> {
  const match = globalsCss.match(/(?:^|\n)[^{]*\.dark\s*\{([\s\S]*?)\n\}/);
  expect(match, '.dark cascade block').not.toBeNull();
  const vars: Record<string, string> = {};
  for (const entry of match![1]!.matchAll(/--([a-z0-9-]+):\s*([^;]+);/gi)) {
    vars[`--${entry[1]!}`] = entry[2]!.trim();
  }
  return vars;
}

function extractThemeVars(themeClass: string): Record<string, string> {
  const start = appCss.indexOf(`.${themeClass} {`);
  expect(start, `${themeClass} block`).toBeGreaterThanOrEqual(0);
  const end = appCss.indexOf('\n}', start);
  const block = appCss.slice(start, end);
  const vars: Record<string, string> = {};
  for (const match of block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/gi)) {
    vars[`--${match[1]!}`] = match[2]!.trim();
  }
  return vars;
}

function parseHexColor(raw: string): [number, number, number] {
  const hex = raw.trim();
  if (/^#[0-9a-f]{6}$/i.test(hex)) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
  }
  if (/^#[0-9a-f]{3}$/i.test(hex)) {
    return [
      parseInt(hex[1]! + hex[1]!, 16),
      parseInt(hex[2]! + hex[2]!, 16),
      parseInt(hex[3]! + hex[3]!, 16),
    ];
  }
  throw new Error(`Expected hex color token, got: ${raw}`);
}

function parseOklchColor(raw: string): [number, number, number] {
  const match = raw
    .trim()
    .match(/^oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:°|\s+deg)?\s*\)$/i);
  if (!match) {
    throw new Error(`Expected oklch color token, got: ${raw}`);
  }
  const lightness = Number(match[1]);
  const chroma = Number(match[2]);
  const hue = (Number(match[3]) * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l_ = lightness + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = lightness - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = lightness - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const linearToSrgb = (value: number) => {
    const clamped = Math.min(1, Math.max(0, value));
    return clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * clamped ** (1 / 2.4) - 0.055;
  };
  const rgb = [
    linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
  return rgb.map((channel) => Math.round(channel * 255)) as [
    number,
    number,
    number,
  ];
}

function parseColor(raw: string): [number, number, number] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('oklch(')) {
    return parseOklchColor(trimmed);
  }
  return parseHexColor(trimmed);
}

function luminance([r, g, b]: [number, number, number]): number {
  const channel = (value: number) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(
  foreground: [number, number, number],
  background: [number, number, number],
): number {
  const l1 = luminance(foreground);
  const l2 = luminance(background);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('PrReviewGuideSection CSS', () => {
  it('uses theme-aware semantic color tokens for status badges and +/- stats', () => {
    const rules: Array<[string, string]> = [
      ['statusAdded', '--success-color'],
      ['statusRemoved', '--error-color'],
      ['statusModified', '--warning-color'],
      ['statusRenamed', '--session-running-color'],
      ['statAdd', '--success-color'],
      ['statDel', '--error-color'],
    ];
    for (const [className, token] of rules) {
      const match = css.match(new RegExp(`\\.${className}\\s*\\{[^}]*\\}`));
      expect(match, `${className} rule`).not.toBeNull();
      expect(match![0], `${className} color token`).toMatch(
        new RegExp(`color:\\s*var\\(${token}\\s*[,)]`),
      );
    }
  });

  it('resolves the semantic tokens to WCAG AA contrast in light and dark themes', () => {
    const tokenPairs: Array<[string, string]> = [
      ['--success-color', '--muted'],
      ['--error-color', '--muted'],
      ['--warning-color', '--muted'],
      ['--session-running-color', '--muted'],
      ['--success-color', '--background'],
      ['--error-color', '--background'],
    ];
    const lightVars = extractThemeVars('themeLight');
    const darkForegroundVars = extractThemeVars('themeDark');
    const darkCascadeVars = extractDarkCascadeVars();
    // Tailwind's `.dark` cascade wins over App.module.css's `.themeDark` for
    // background/muted tokens, so compute dark contrast against the live
    // values: oklch(0.269 0 0) ≈ rgb(38,38,38), oklch(0.145 0 0) ≈ rgb(10,10,10).
    const themeVars: Array<{
      theme: string;
      vars: Record<string, string>;
      backgroundVars: Record<string, string>;
    }> = [
      { theme: 'themeLight', vars: lightVars, backgroundVars: lightVars },
      {
        theme: 'themeDark(cascade)',
        vars: darkForegroundVars,
        backgroundVars: darkCascadeVars,
      },
    ];
    expect(parseColor(darkCascadeVars['--muted']!)).toEqual([38, 38, 38]);
    expect(parseColor(darkCascadeVars['--background']!)).toEqual([10, 10, 10]);

    for (const { theme, vars, backgroundVars } of themeVars) {
      for (const [fgToken, bgToken] of tokenPairs) {
        expect(vars[fgToken], `${theme} ${fgToken}`).toBeDefined();
        expect(backgroundVars[bgToken], `${theme} ${bgToken}`).toBeDefined();
        const ratio = contrastRatio(
          parseColor(vars[fgToken]!),
          parseColor(backgroundVars[bgToken]!),
        );
        expect(
          ratio,
          `${theme} ${fgToken} on ${bgToken} ratio`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
