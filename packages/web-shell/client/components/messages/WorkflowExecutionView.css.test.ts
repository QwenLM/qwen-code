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

it('declares the 9px workflow ring and its document-mode freeze', () => {
  const root = postcss.parse(
    readFileSync(
      new URL('./WorkflowExecutionView.module.css', import.meta.url),
      'utf8',
    ),
  );
  const declarationsFor = (selector: string) => {
    const values: Record<string, string> = {};
    root.walkRules((rule) => {
      if (rule.parent !== root || rule.selector !== selector) return;
      rule.walkDecls((decl) => {
        values[decl.prop] = decl.value;
      });
    });
    return values;
  };
  expect(declarationsFor('.nodeState .runningRing')).toMatchObject({
    width: '9px',
    height: '9px',
  });
  expect(
    declarationsFor(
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
