/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

function hoverRules(relativePath: string, fragment: string): Rule[] {
  const root = postcss.parse(
    readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8'),
  );
  const found: Rule[] = [];
  root.walkRules((rule) => {
    if (
      rule.selectors.some((selector) => {
        const normalized = selector.replace(/\s+/g, ' ');
        return normalized.includes(fragment) && normalized.includes(':hover');
      })
    ) {
      found.push(rule);
    }
  });
  return found;
}

it('keeps the workflow ring at 9px and freezes it in documents', () => {
  const root = postcss.parse(
    readFileSync(
      new URL('./WorkflowExecutionView.module.css', import.meta.url),
      'utf8',
    ),
  );
  const declarations: Array<{
    selector: string;
    prop: string;
    value: string;
    topLevel: boolean;
  }> = [];
  root.walkRules((rule) => {
    for (const selector of rule.selectors) {
      if (!selector.includes('.runningRing')) continue;
      rule.walkDecls((decl) => {
        declarations.push({
          selector,
          prop: decl.prop,
          value: decl.value,
          topLevel: rule.parent === root,
        });
      });
    }
  });
  const sizes = declarations.filter(
    (decl) => decl.prop === 'width' || decl.prop === 'height',
  );
  expect(sizes.length).toBeGreaterThan(0);
  expect(sizes.every((decl) => decl.value === '9px')).toBe(true);
  const topLevelRule = (selector: string) => {
    const values: Record<string, string> = {};
    root.walkRules((rule) => {
      if (rule.parent !== root || rule.selector !== selector) return;
      rule.walkDecls((decl) => {
        values[decl.prop] = decl.value;
      });
    });
    return values;
  };
  expect(topLevelRule('.nodeState .runningRing')).toMatchObject({
    width: '9px',
    height: '9px',
  });
  const animations = declarations.filter(
    (decl) => decl.prop === 'animation' || decl.prop === 'animation-name',
  );
  expect(animations.length).toBeGreaterThan(0);
  expect(animations.every((decl) => decl.value === 'none')).toBe(true);
  expect(
    topLevelRule(
      ":global([data-transcript-render-mode='document']) .runningRing",
    ).animation,
  ).toBe('none');
});

describe('Workflow toolbar disabled hover contracts', () => {
  it('suppresses hover highlight on aria-disabled toolbar buttons in both stylesheets', () => {
    const executionRules = hoverRules(
      './WorkflowExecutionView.module.css',
      '.toolbarActions button',
    );
    expect(executionRules.length).toBeGreaterThan(0);
    for (const rule of executionRules) {
      expect(rule.selector).toContain("[aria-disabled='true']");
    }

    const taskRules = hoverRules(
      './TasksStatusMessage.module.css',
      '.actionButton',
    );
    expect(taskRules.length).toBeGreaterThan(0);
    for (const rule of taskRules) {
      expect(rule.selector).toContain("[aria-disabled='true']");
    }
  });
});
