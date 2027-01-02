/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const cssPath = fileURLToPath(
  new URL('./SessionPrBadge.module.css', import.meta.url),
);
const cssRoot = postcss.parse(readFileSync(cssPath, 'utf8'), { from: cssPath });

const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

function declMap(rule: Rule): Map<string, string> {
  const map = new Map<string, string>();
  for (const node of (rule.nodes ?? []) as ChildNode[]) {
    if (node.type === 'decl') {
      map.set(node.prop, `${node.value}${node.important ? ' !important' : ''}`);
    }
  }
  return map;
}

describe('SessionPrBadge.module.css watchIconOnly scoping', () => {
  it('scopes hidden watch labels strictly to .sessionPrBadgeWatchIconOnly, never .sessionPrBadgeCompact', () => {
    const hiddenWatchSelectors: string[] = [];
    const compactWatchSelectors: string[] = [];

    cssRoot.walkRules((rule) => {
      const decls = declMap(rule);
      for (const rawSelector of rule.selectors) {
        const selector = tidy(rawSelector);
        if (
          selector.includes('.sessionPrBadgeCompact') &&
          selector.includes('.watchSignal')
        ) {
          compactWatchSelectors.push(selector);
        }
        if (
          selector.includes('.watchSignal') &&
          decls.get('display') === 'none'
        ) {
          hiddenWatchSelectors.push(selector);
        }
      }
    });

    expect(compactWatchSelectors).toEqual([]);
    expect(hiddenWatchSelectors.length).toBeGreaterThan(0);
    for (const selector of hiddenWatchSelectors) {
      expect(selector).toContain('.sessionPrBadgeWatchIconOnly');
      expect(selector).not.toContain('.sessionPrBadgeCompact');
    }
  });
});

describe('SessionPrBadge.module.css compact row boundary', () => {
  it('hides the ordinary open glyph only at the 244px compact-row boundary', () => {
    let foundThreshold = false;
    const hiddenSelectors: string[] = [];

    cssRoot.walkAtRules('container', (atRule) => {
      if (tidy(atRule.params) !== 'compact-pr-row (max-width: 244px)') return;
      foundThreshold = true;
      atRule.walkRules((rule) => {
        if (declMap(rule).get('display') !== 'none') return;
        hiddenSelectors.push(...rule.selectors.map(tidy));
      });
    });

    expect(foundThreshold).toBe(true);
    expect(hiddenSelectors).toEqual(['.openWithSignals > svg']);
  });
});
