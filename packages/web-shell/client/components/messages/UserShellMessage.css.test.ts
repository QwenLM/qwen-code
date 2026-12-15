/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import postcss, { type AtRule, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const root = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./UserShellMessage.module.css', import.meta.url)),
    'utf8',
  ),
);

function declarations(rule: Rule): Record<string, string> {
  const result: Record<string, string> = {};
  rule.walkDecls((decl) => {
    result[decl.prop] = decl.value;
  });
  return result;
}

function ruleBySelector(selector: string): Rule | undefined {
  let found: Rule | undefined;
  root.walkRules((rule) => {
    if (rule.selectors.includes(selector)) found = rule;
  });
  return found;
}

describe('UserShellMessage stylesheet contracts', () => {
  it('does not override the Stop button danger color on hover', () => {
    const hover = ruleBySelector('.actionButton:hover');
    expect(hover).toBeDefined();
    expect(declarations(hover!).color).toBeUndefined();
    expect(declarations(hover!)['border-color']).toBe('var(--border)');
    const stop = ruleBySelector('.stopButton');
    expect(declarations(stop!).color).toBe('var(--error-color)');
  });

  it('disables the running spinner animation under reduced motion', () => {
    let reducedMotionRule: Rule | undefined;
    root.walkAtRules('media', (atRule: AtRule) => {
      if (!atRule.params.includes('prefers-reduced-motion: reduce')) return;
      atRule.walkRules((rule) => {
        if (rule.selectors.includes('.spinner')) reducedMotionRule = rule;
      });
    });
    expect(reducedMotionRule).toBeDefined();
    expect(declarations(reducedMotionRule!).animation).toBe('none');
  });
});
