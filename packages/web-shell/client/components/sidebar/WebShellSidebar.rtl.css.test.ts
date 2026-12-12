/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

describe('narrow drawer session actions in RTL', () => {
  const css = postcss.parse(
    readFileSync(
      new URL('./WebShellSidebar.module.css', import.meta.url),
      'utf8',
    ),
  );

  function coarseNarrowRules(): Array<{
    selector: string;
    decls: Map<string, string>;
  }> {
    const rules: Array<{ selector: string; decls: Map<string, string> }> = [];
    css.walkRules((rule) => {
      const parent = rule.parent;
      if (
        parent?.type !== 'atrule' ||
        parent.name !== 'media' ||
        !parent.params.includes('pointer: coarse')
      ) {
        return;
      }
      for (const selector of rule.selectors) {
        if (!selector.includes('mobileOpen[data-narrow]')) continue;
        const decls = new Map<string, string>();
        rule.walkDecls((decl) => {
          if (decl.parent === rule) decls.set(decl.prop, decl.value);
        });
        rules.push({ selector, decls });
      }
    });
    return rules;
  }

  it('keeps the status dot and More button on opposite inline edges', () => {
    const rules = coarseNarrowRules();
    const padding = rules.find(
      (rule) =>
        rule.selector.includes('sessionMetaSlotReserved .sessionActions') &&
        [...rule.decls.keys()].some((prop) => prop.startsWith('padding')),
    );
    expect(padding?.decls.get('padding-inline-end')).toBe('26px');
    expect(padding?.decls.has('padding-right')).toBe(false);
    expect(padding?.decls.has('padding-left')).toBe(false);

    const overlay = rules.find(
      (rule) =>
        rule.selector.includes('.sessionMetaSlotReserved') &&
        rule.selector.endsWith('.sessionActions') &&
        rule.decls.get('position') === 'absolute' &&
        !rule.selector.includes('sessionAttention'),
    );
    expect(overlay?.decls.get('inset-block')).toBe('2px');
    expect(overlay?.decls.get('inset-inline-end')).toBe('0');
    expect(overlay?.decls.get('inset-inline-start')).toBe('auto');
    expect(overlay?.decls.has('inset')).toBe(false);

    const wrapped = rules.find(
      (rule) =>
        rule.selector.includes('sessionAttention') &&
        rule.selector.endsWith('.sessionActions'),
    );
    expect(wrapped?.decls.get('inset-block-start')).toBe('2px');
    expect(wrapped?.decls.get('inset-inline-end')).toBe('0');
    expect(wrapped?.decls.get('inset-block-end')).toBe('auto');
    expect(wrapped?.decls.get('inset-inline-start')).toBe('auto');
    expect(wrapped?.decls.has('inset')).toBe(false);
  });
});
