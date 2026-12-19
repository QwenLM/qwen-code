// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

// jsdom does not compute the flex cascade, so pin the stylesheet's source
// shape: the command core must shrink and clip, or a long core paints over the
// clock that follows it on a narrow viewport.
const css = readFileSync(
  fileURLToPath(new URL('./LiveCommandSummary.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

function declsOf(selector: string): Map<string, string> {
  const decls = new Map<string, string>();
  postcss.parse(css).walkRules((rule) => {
    if (!rule.selectors.includes(selector)) return;
    rule.walkDecls((decl) => decls.set(decl.prop, decl.value));
  });
  return decls;
}

describe('live command summary row layout', () => {
  it('lets the command core shrink and clip instead of overlapping the clock', () => {
    const command = declsOf('.command');
    expect(command.get('min-width')).toBe('0');
    expect(command.get('overflow')).toBe('hidden');
    expect(command.get('text-overflow')).toBe('ellipsis');
    expect(command.get('white-space')).toBe('nowrap');
    expect(command.get('flex-shrink')).not.toBe('0');
  });

  it('keeps state, separators and clocks at their intrinsic width', () => {
    for (const selector of ['.state', '.separator', '.metric']) {
      expect(declsOf(selector).get('flex-shrink')).toBe('0');
    }
  });

  it('has no output-tail rule: the collapsed row never renders command output', () => {
    const selectors: string[] = [];
    postcss.parse(css).walkRules((rule) => selectors.push(...rule.selectors));
    expect(selectors).not.toContain('.tail');
  });
});
