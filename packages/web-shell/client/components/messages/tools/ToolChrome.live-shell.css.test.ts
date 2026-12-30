// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

// jsdom only sees class names, so deleting a rule below would leave the
// component tests green while the waiting card silently keeps its old spacing.
const css = readFileSync(
  fileURLToPath(new URL('./ToolChrome.module.css', import.meta.url)),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

function declsOf(selector: string): Map<string, string> {
  const decls = new Map<string, string>();
  postcss.parse(css).walkRules((rule) => {
    if (!rule.selectors.includes(selector)) return;
    rule.walkDecls((decl) => decls.set(decl.prop, decl.value));
  });
  return decls;
}

function ruleOrder(selector: string): number {
  let index = -1;
  let seen = 0;
  postcss.parse(css).walkRules((rule) => {
    if (rule.selectors.includes(selector)) index = seen;
    seen += 1;
  });
  return index;
}

it('reserves one icon width per action before the chat summary', () => {
  expect(declsOf('.trajectoryLink').get('width')).toBe('22px');
  expect(declsOf('.trajectoryLink + .chatSummary').get('width')).toBe(
    'calc(100% - 22px)',
  );
  const both = '.trajectoryLink + .trajectoryLink + .chatSummary';
  expect(declsOf(both).get('width')).toBe('calc(100% - 44px)');
  expect(ruleOrder(both)).toBeGreaterThan(
    ruleOrder('.trajectoryLink + .chatSummary'),
  );
});

describe('waiting shell card and live chevron styling', () => {
  it('tightens the section gap only for the waiting body', () => {
    expect(declsOf('.shellBody').get('gap')).toBe('16px');
    expect(declsOf('.shellBodyWaiting').get('gap')).toBe('8px');
    // Equal specificity: the waiting rule has to come last to win.
    expect(ruleOrder('.shellBodyWaiting')).toBeGreaterThan(
      ruleOrder('.shellBody'),
    );
  });

  it('compacts the waiting output placeholder', () => {
    expect(declsOf('.expandedOutput').get('padding')).toBe('0');
    expect(declsOf('.shellWaiting').get('padding')).toBe('4px 0');
    // Same specificity as the base output rule, so it only wins by coming later.
    expect(ruleOrder('.shellWaiting')).toBeGreaterThan(
      ruleOrder('.expandedOutput'),
    );
  });

  it('dims the collapsed live chevron without hiding it', () => {
    const opacity = Number(declsOf('.chatChevronRightLive').get('opacity'));
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(1);
    expect(ruleOrder('.chatChevronRightLive')).toBeGreaterThan(
      ruleOrder('.chatChevronRight'),
    );
  });
});
