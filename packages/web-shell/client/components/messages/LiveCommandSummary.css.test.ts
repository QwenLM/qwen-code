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

// The stylesheet expresses shrinking through the `flex` shorthand, so reading
// only the `flex-shrink` longhand would let `flex: 0 0 auto` pass as shrinkable.
function effectiveFlexShrink(selector: string): string {
  const decls = declsOf(selector);
  const longhand = decls.get('flex-shrink');
  if (longhand !== undefined) return longhand;
  const flex = decls.get('flex');
  if (flex === undefined) return '1';
  if (flex === 'none') return '0';
  const parts = flex.split(/\s+/);
  return parts.length >= 2 ? parts[1] : '1';
}

describe('live command summary row layout', () => {
  it('lets the command core and description shrink and clip instead of overlapping the clock', () => {
    for (const selector of ['.command', '.description']) {
      const decls = declsOf(selector);
      expect(decls.get('min-width')).toBe('0');
      expect(decls.get('overflow')).toBe('hidden');
      expect(decls.get('text-overflow')).toBe('ellipsis');
      expect(decls.get('white-space')).toBe('nowrap');
      expect(effectiveFlexShrink(selector)).not.toBe('0');
    }
  });

  it('keeps state, separators and clocks at their intrinsic width', () => {
    for (const selector of ['.state', '.separator', '.metric']) {
      expect(declsOf(selector).get('flex-shrink')).toBe('0');
    }
  });

  it('ellipsizes the description before the command core', () => {
    expect(Number(effectiveFlexShrink('.description'))).toBeGreaterThan(
      Number(effectiveFlexShrink('.command')),
    );
  });

  it('wraps the clock rather than squeezing both text cells to zero', () => {
    expect(declsOf('.row').get('flex-wrap')).toBe('wrap');
    const label = declsOf('.label');
    expect(label.get('flex')).toBe('1 1 0');
    expect(label.get('min-width')).toBe('min(14em, 100%)');
    const cell = declsOf('.metricCell');
    expect(cell.get('display')).toBe('flex');
    expect(cell.get('flex-shrink')).toBe('0');
  });

  it('has no output-tail rule: the collapsed row never renders command output', () => {
    const selectors: string[] = [];
    postcss.parse(css).walkRules((rule) => selectors.push(...rule.selectors));
    expect(selectors).not.toContain('.tail');
  });
});
