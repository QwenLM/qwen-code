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
  it('keeps Managed in-row padding only outside gutter containers', () => {
    const reserve = matchingRules(
      /^\.sessionRow\[data-managed-session-id\]:has\(\[data-desktop-title\]\):has\(/,
    );
    expect(reserve.map((r) => r.decls['padding-inline-end'])).toEqual(['8px']);
    expect(reserve[0].decls['padding-inline-end']).toBe('8px');

    const override = matchingRules(
      /^:is\(\.sidebar, \.collapsedSessionPopover\) \.sessionRow\[data-managed-session-id\]/,
    );
    expect(override.map((r) => r.decls['padding-inline-end'])).toEqual(['0']);
  });

  it('disables layout transitions on details cards and lateral slide for overhang cards', () => {
    const tooltip = matchingRules(/^\.sessionDetailsTooltip$/);
    expect(tooltip[0].decls['transition-property']).toBe('none');

    const slide = matchingRules(
      /^\.sessionDetailsTooltip\[data-trigger-overhang\]\[data-side='left'\], \.sessionDetailsTooltip\[data-trigger-overhang\]\[data-side='right'\]$/,
    );
    expect(slide).toHaveLength(1);
    expect(slide[0].decls['--tw-enter-translate-x']).toBe('0px');
  });
});
