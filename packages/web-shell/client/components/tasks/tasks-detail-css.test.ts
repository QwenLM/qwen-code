/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

describe('tasks detail filter focus indicator', () => {
  it('gives the filter input wrapper a visible focus-within indicator', () => {
    const css = readFileSync(
      fileURLToPath(new URL('./tasks-detail.module.css', import.meta.url)),
      'utf8',
    );
    const root = postcss.parse(css);
    const declarations: Array<{ prop: string; value: string }> = [];
    root.walkRules((rule) => {
      if (
        !rule.selectors.some(
          (s) => s.trim() === '.filterInputWrap:focus-within',
        )
      ) {
        return;
      }
      rule.walkDecls((decl) => {
        declarations.push({ prop: decl.prop, value: decl.value });
      });
    });
    expect(declarations.length).toBeGreaterThan(0);
    expect(declarations.map((decl) => `${decl.prop}: ${decl.value}`)).toContain(
      'border-color: var(--agent-blue-500)',
    );
    expect(
      declarations.some(
        (decl) =>
          decl.prop === 'box-shadow' &&
          decl.value !== 'none' &&
          decl.value.includes('var(--agent-blue-500)'),
      ),
    ).toBe(true);
  });
});
