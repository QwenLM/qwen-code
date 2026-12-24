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
      expect(match![0], `${className} color token`).toContain(
        `color: var(${token},`,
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
    for (const themeClass of ['themeLight', 'themeDark']) {
      const vars = extractThemeVars(themeClass);
      for (const [fgToken, bgToken] of tokenPairs) {
        expect(vars[fgToken], `${themeClass} ${fgToken}`).toBeDefined();
        expect(vars[bgToken], `${themeClass} ${bgToken}`).toBeDefined();
        const ratio = contrastRatio(
          parseHexColor(vars[fgToken]!),
          parseHexColor(vars[bgToken]!),
        );
        expect(
          ratio,
          `${themeClass} ${fgToken} on ${bgToken} ratio`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
