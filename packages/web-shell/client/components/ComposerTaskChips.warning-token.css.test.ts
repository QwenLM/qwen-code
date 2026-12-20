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

function declsOf(selector: string): Map<string, string> {
  const decls = new Map<string, string>();
  root.walkRules((rule) => {
    if (!rule.selectors.some((s) => s.replace(/\s+/g, ' ').trim() === selector))
      return;
    rule.walkDecls((decl) => {
      if (decl.parent === rule) decls.set(decl.prop, decl.value);
    });
  });
  return decls;
}

describe('ComposerTaskChips background idle tag warning token', () => {
  it('derives the highlighted text and tint from one bare token', () => {
    // Two different fallbacks for one token let the text and its tint diverge
    // once a host omits --warning-color; the sibling pills use the bare token.
    const tag = declsOf('.bgIdleTagHighlighted');
    expect(tag.get('color')).toBe('var(--warning-color)');
    expect(tag.get('background')).toBe(
      'color-mix(in srgb, var(--warning-color) 16%, transparent)',
    );
  });
});
