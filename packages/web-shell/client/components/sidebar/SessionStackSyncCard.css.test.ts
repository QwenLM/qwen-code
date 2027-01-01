/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const css = postcss.parse(
  readFileSync(
    new URL('./SessionStackSyncCard.module.css', import.meta.url),
    'utf8',
  ),
);

function declsOf(selector: string): Map<string, string> {
  const decls = new Map<string, string>();
  css.walkRules((rule) => {
    if (!rule.selectors.some((s) => s.replace(/\s+/g, ' ').trim() === selector))
      return;
    rule.walkDecls((decl) => {
      if (decl.parent === rule) decls.set(decl.prop, decl.value);
    });
  });
  return decls;
}

function coarseDeclsOf(selector: string): Map<string, string> {
  const decls = new Map<string, string>();
  css.walkAtRules('media', (media) => {
    if (!/pointer:\s*coarse/.test(media.params)) return;
    media.walkRules((rule) => {
      if (
        !rule.selectors.some((s) => s.replace(/\s+/g, ' ').trim() === selector)
      )
        return;
      rule.walkDecls((decl) => decls.set(decl.prop, decl.value));
    });
  });
  return decls;
}

describe('SessionStackSyncCard stylesheet', () => {
  it('enlarges every touch target under a coarse pointer', () => {
    expect(coarseDeclsOf('.trigger').get('min-height')).toBe('32px');
    expect(coarseDeclsOf('.compactTrigger').get('width')).toBe('36px');
    expect(coarseDeclsOf('.compactTrigger').get('height')).toBe('36px');
    expect(coarseDeclsOf('.actions button').get('min-height')).toBe('36px');
  });

  it('uses logical inline properties so the chip and panel mirror in RTL', () => {
    const physical: string[] = [];
    css.walkDecls((decl) => {
      if (/^(margin|padding|border)-(left|right)$/.test(decl.prop)) {
        physical.push(`${decl.prop}: ${decl.value}`);
      }
      if (/^(left|right)$/.test(decl.prop)) physical.push(decl.prop);
    });
    expect(physical).toEqual([]);
    expect(declsOf('.trigger').get('margin-inline-start')).toBe('4px');
    expect(declsOf('.reasons').get('padding-inline-start')).toBe('18px');
  });

  it('keeps severity off the label text so the light theme stays readable', () => {
    expect(declsOf('.trigger').get('color')).toBe('var(--muted-foreground)');
    expect(declsOf('.toneWarning svg').get('color')).toMatch(/--warning-color/);
    expect(declsOf('.toneDanger svg').get('color')).toMatch(/--destructive/);
    expect(declsOf('.toneWarning').get('color')).toBeUndefined();
    expect(declsOf('.toneDanger').get('color')).toBeUndefined();
  });

  it('bounds the panel to the viewport on a phone', () => {
    expect(declsOf('.panel').get('width')).toBe(
      'min(20rem, calc(100vw - 24px))',
    );
    expect(declsOf('.heading').get('overflow-wrap')).toBe('anywhere');
  });

  it('clamps the target line so an auto-generated title cannot grow the panel', () => {
    expect(declsOf('.target').get('-webkit-line-clamp')).toBe('2');
    expect(declsOf('.target').get('overflow')).toBe('hidden');
  });
});
