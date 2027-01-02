/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import postcss, { type Rule } from 'postcss';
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

function rulesBySelector(selector: string): Rule[] {
  const found: Rule[] = [];
  root.walkRules((rule) => {
    if (rule.selectors.includes(selector)) found.push(rule);
  });
  return found;
}

describe('UserShellMessage stylesheet contracts', () => {
  it('does not override the Stop button danger color on hover', () => {
    const hoverRules = rulesBySelector('.actionButton:hover');
    expect(hoverRules.length).toBeGreaterThan(0);
    for (const rule of hoverRules) {
      expect(declarations(rule).color).toBeUndefined();
    }
    expect(
      hoverRules.some(
        (rule) => declarations(rule)['border-color'] === 'var(--border)',
      ),
    ).toBe(true);
    const stopRules = rulesBySelector('.stopButton');
    expect(stopRules.length).toBeGreaterThan(0);
    for (const rule of stopRules) {
      expect(declarations(rule).color).toBe('var(--error-color)');
    }
  });

  it('sizes the ring without overriding its reduced-motion behavior', () => {
    const rules = rulesBySelector('.spinner');
    expect(rules).toHaveLength(1);
    const spinner = declarations(rules[0]!);
    expect(spinner.width).toBe('10px');
    expect(spinner.height).toBe('10px');
    expect(spinner.animation).toBeUndefined();
  });
});
