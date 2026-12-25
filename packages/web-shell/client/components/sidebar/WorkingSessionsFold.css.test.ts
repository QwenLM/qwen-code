/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type AtRule, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const css = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./WebShellSidebar.module.css', import.meta.url)),
    'utf8',
  ),
);

function rulesFor(selector: string, media?: string): Rule[] {
  const matched: Rule[] = [];
  css.walkRules((rule) => {
    const parentMedia =
      rule.parent?.type === 'atrule' && (rule.parent as AtRule).name === 'media'
        ? (rule.parent as AtRule).params.replace(/\s+/g, ' ').trim()
        : undefined;
    if (
      media !== undefined ? parentMedia !== media : parentMedia !== undefined
    ) {
      return;
    }
    if (
      rule.selectors.some((s) => s.replace(/\s+/g, ' ').trim() === selector)
    ) {
      matched.push(rule);
    }
  });
  return matched;
}

function declsOf(rule: Rule): Record<string, string> {
  const declarations: Record<string, string> = {};
  rule.walkDecls((decl) => {
    if (decl.parent === rule) declarations[decl.prop] = decl.value;
  });
  return declarations;
}

describe('WorkingSessionsFold CSS contract', () => {
  it('keeps the desktop working fold header compact and strictly single-line', () => {
    const groupHeaderRules = rulesFor('.sessionGroupHeader');
    expect(groupHeaderRules.length).toBeGreaterThanOrEqual(1);
    const groupHeaderDecls = Object.assign(
      {},
      ...groupHeaderRules.map(declsOf),
    );
    expect(groupHeaderDecls['min-height']).toBe('32px');

    const workingHeaderRules = rulesFor('.workingFoldHeader');
    expect(workingHeaderRules).toHaveLength(1);
    expect(declsOf(workingHeaderRules[0]!)['white-space']).toBe('nowrap');
  });

  it('gives mobile drawer and coarse pointers a comfortable touch target height', () => {
    const mobileRules = rulesFor('.sidebar.mobileOpen .workingFoldHeader');
    expect(mobileRules).toHaveLength(1);
    expect(declsOf(mobileRules[0]!)['min-height']).toBe(
      'var(--sidebar-touch-target)',
    );

    const coarseRules = rulesFor('.workingFoldHeader', '(pointer: coarse)');
    expect(coarseRules).toHaveLength(1);
    expect(declsOf(coarseRules[0]!)['min-height']).toBe(
      'var(--sidebar-touch-target)',
    );
  });

  it('uses full-strength muted-foreground for the working fold count (WCAG AA)', () => {
    const countRules = rulesFor('.workingFoldHeader .sessionGroupCount');
    expect(countRules).toHaveLength(1);
    expect(declsOf(countRules[0]!)['color']).toBe('var(--muted-foreground)');
  });
});
