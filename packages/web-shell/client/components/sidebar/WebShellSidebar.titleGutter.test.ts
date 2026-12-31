/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  fileURLToPath(new URL('./WebShellSidebar.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');
const root = postcss.parse(css);

function matchingRules(pattern: RegExp) {
  const rules: { selector: string; decls: Record<string, string> }[] = [];
  root.walkRules((rule) => {
    const selector = rule.selector.replace(/\s+/g, ' ').trim();
    if (!pattern.test(selector)) return;
    const decls: Record<string, string> = {};
    rule.walkDecls((decl) => {
      decls[decl.prop] = decl.value;
    });
    rules.push({ selector, decls });
  });
  return rules;
}

describe('sidebar title gutter rules', () => {
  it('disables layout transitions on details cards and lateral slide for overhang cards', () => {
    const tooltip = matchingRules(/^\.sessionDetailsTooltip$/);
    expect(tooltip[0].decls['transition-property']).toBe('none');

    const slide = matchingRules(
      /^\.sessionDetailsTooltip\[data-trigger-overhang\]\[data-side='left'\], \.sessionDetailsTooltip\[data-trigger-overhang\]\[data-side='right'\]$/,
    );
    expect(slide).toHaveLength(1);
    expect(slide[0].decls['--tw-enter-translate-x']).toBe('0px');
  });

  it('aligns desktop titles to the row start and keeps split order by title direction', () => {
    expect(
      matchingRules(
        /^\.sessionText:dir\(rtl\) \.sessionTextInner\[data-desktop-title\]$/,
      )[0]?.decls['text-align'],
    ).toBe('right');
    expect(
      matchingRules(
        /^\.sessionText:dir\(ltr\) \.sessionTextInner\[data-desktop-title\]$/,
      )[0]?.decls['text-align'],
    ).toBe('left');
    expect(
      matchingRules(
        /^\.sessionText:dir\(ltr\) \.sessionTextInner\[data-desktop-title\]\[data-title-suffix\]:dir\(rtl\), \.sessionText:dir\(rtl\) \.sessionTextInner\[data-desktop-title\]\[data-title-suffix\]:dir\(ltr\)$/,
      )[0]?.decls['justify-content'],
    ).toBe('flex-end');
  });
});
