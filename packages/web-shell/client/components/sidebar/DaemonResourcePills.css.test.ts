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
    new URL('./DaemonResourcePills.module.css', import.meta.url),
    'utf8',
  ),
);

function declsOf(selector: string): Map<string, string> {
  const decls = new Map<string, string>();
  css.walkRules((rule) => {
    if (rule.parent?.type === 'atrule') return;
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

describe('DaemonResourcePills stylesheet', () => {
  it('enlarges pill touch targets under a coarse pointer without changing compact desktop geometry', () => {
    const coarseMinHeight = coarseDeclsOf('.pill').get('min-height');
    const pxMatch = coarseMinHeight?.match(/^(\d+(?:\.\d+)?)px$/);
    expect(pxMatch).not.toBeNull();
    expect(Number(pxMatch![1])).toBeGreaterThanOrEqual(32);
    expect(declsOf('.pill').get('height')).toBe('24px');
    expect(declsOf('.groupSidebar .pill').get('height')).toBe('22px');
  });

  it('stacks detail pills in a column with the popover height', () => {
    expect(declsOf('.groupSidebar.railDetails').get('flex-direction')).toBe(
      'column',
    );
    expect(declsOf('.railDetails .pill').get('height')).toBe('32px');
  });

  it('mutes normal-state pills in the desktop dock and detail popover selectors', () => {
    const normal =
      ":is(:global([data-web-shell-unified-footer]) .groupSidebar, .railDetails) [data-daemon-resource-level='normal']";
    expect(declsOf(normal).get('border-color')).toBe('transparent');
    expect(declsOf(`${normal} .pillBarFill`).get('background')).toBe(
      'color-mix(in srgb, var(--muted-foreground) 45%, transparent)',
    );
  });
});
