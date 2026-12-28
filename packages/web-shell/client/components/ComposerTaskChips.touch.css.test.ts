/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const root = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./ComposerTaskChips.module.css', import.meta.url)),
    'utf8',
  ),
);

function coarseDeclarations(): Map<string, Record<string, string>> {
  const result = new Map<string, Record<string, string>>();
  root.walkAtRules('media', (atRule) => {
    if (!atRule.params.includes('pointer: coarse')) return;
    atRule.walkRules((rule) => {
      const decls: Record<string, string> = {};
      rule.walkDecls((decl) => {
        decls[decl.prop] = decl.value;
      });
      for (const selector of rule.selectors) {
        result.set(selector.replace(/\s+/g, ' ').trim(), decls);
      }
    });
  });
  return result;
}

describe('ComposerTaskChips coarse-pointer touch targets', () => {
  it('raises every chip, row, stop, and confirmation control to 44px without overlap-prone negative margins', () => {
    const coarse = coarseDeclarations();
    expect(coarse.get('.chip')?.['height']).toBe('44px');
    expect(coarse.get('.listRow')?.['min-height']).toBe('44px');

    for (const selector of ['.chipStop', '.rowStop']) {
      const decls = coarse.get(selector);
      expect(decls?.['width']).toBe('44px');
      expect(decls?.['height']).toBe('44px');
      expect(decls?.['margin']).toBeUndefined();
    }

    for (const selector of ['.chipConfirmStop', '.rowConfirmStop']) {
      const decls = coarse.get(selector);
      expect(decls?.['min-width']).toBe('44px');
      expect(decls?.['height']).toBe('44px');
    }

    expect(Number.parseFloat(coarse.get('.confirmGroup')?.['gap'] ?? '')).toBe(
      8,
    );
  });
});
