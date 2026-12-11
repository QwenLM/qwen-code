/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

describe('mobile and narrow drawer session layout in RTL', () => {
  const css = postcss.parse(
    readFileSync(
      new URL('./WebShellSidebar.module.css', import.meta.url),
      'utf8',
    ),
  );

  function collectRules(
    predicate: (rule: postcss.Rule, selector: string) => boolean,
  ): Array<{ selector: string; decls: Map<string, string> }> {
    const rules: Array<{ selector: string; decls: Map<string, string> }> = [];
    css.walkRules((rule) => {
      for (const selector of rule.selectors) {
        const normalized = selector.replace(/\s+/g, ' ').trim();
        if (!predicate(rule, normalized)) continue;
        const decls = new Map<string, string>();
        rule.walkDecls((decl) => {
          if (decl.parent === rule) decls.set(decl.prop, decl.value);
        });
        rules.push({ selector: normalized, decls });
      }
    });
    return rules;
  }

  it('uses logical inline properties so status indicators, selection rows, and in-flow actions mirror cleanly in RTL', () => {
    const mobileRowPadding = collectRules(
      (rule, sel) =>
        rule.parent?.type === 'root' &&
        sel ===
          '.sidebar.mobileOpen:not([data-ultra-narrow]) .sessionRow:not(.archivedRow):not(.sessionTreeRow):not(.selectionRow)',
    )[0];
    expect(mobileRowPadding?.decls.get('padding-inline-start')).toBe('16px');
    expect(mobileRowPadding?.decls.has('padding-left')).toBe(false);
    expect(mobileRowPadding?.decls.has('padding-right')).toBe(false);

    const mobileStatusSlot = collectRules(
      (rule, sel) =>
        rule.parent?.type === 'root' &&
        sel ===
          '.sidebar.mobileOpen:not([data-ultra-narrow]) .sessionRow:not(.archivedRow):not(.sessionTreeRow) .sessionStatusSlot',
    )[0];
    expect(mobileStatusSlot?.decls.get('inset-inline-start')).toBe('1px');
    expect(mobileStatusSlot?.decls.has('left')).toBe(false);
    expect(mobileStatusSlot?.decls.has('right')).toBe(false);

    const selectionRow = collectRules(
      (rule, sel) =>
        rule.parent?.type === 'root' &&
        sel === '.sidebar.mobileOpen .sessionRow.selectionRow',
    )[0];
    expect(selectionRow?.decls.get('padding-inline-start')).toBe('32px');
    expect(selectionRow?.decls.get('padding-inline-end')).toBe('8px');
    expect(selectionRow?.decls.has('padding-left')).toBe(false);
    expect(selectionRow?.decls.has('padding-right')).toBe(false);

    const mobileMetaSlot = collectRules(
      (rule, sel) =>
        rule.parent?.type === 'root' &&
        sel ===
          '.sidebar.mobileOpen:not([data-ultra-narrow]) .sessionRow:not(.archivedRow) .sessionMetaSlot',
    )[0];
    expect(mobileMetaSlot?.decls.get('padding-inline-end')).toBe('0');
    expect(mobileMetaSlot?.decls.has('padding-right')).toBe(false);

    const mobileActions = collectRules(
      (rule, sel) =>
        rule.parent?.type === 'root' &&
        sel ===
          '.sidebar.mobileOpen .sessionRow:not(.archivedRow) .sessionActions',
    )[0];
    expect(mobileActions?.decls.get('position')).toBe('static');
  });
});
