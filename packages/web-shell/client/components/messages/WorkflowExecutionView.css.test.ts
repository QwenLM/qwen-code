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
  const declarations: Array<{
    selector: string;
    prop: string;
    value: string;
    topLevel: boolean;
  }> = [];
  root.walkRules((rule) => {
    for (const selector of rule.selectors) {
      const normalized = selector
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/"/g, "'");
      const withoutNegation = normalized.replace(/:not\([^()]*\)/g, '');
      if (
        withoutNegation.includes('::') ||
        !(
          withoutNegation.includes('runningRing') ||
          withoutNegation.includes('data-running-ring')
        )
      ) {
        continue;
      }
      rule.walkDecls((decl) => {
        declarations.push({
          selector: normalized,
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
  for (const prop of ['width', 'height']) {
    expect(
      declarations.some(
        (decl) => decl.topLevel && decl.prop === prop && decl.value === '9px',
      ),
    ).toBe(true);
  }
  const animations = declarations.filter(
    (decl) => decl.prop === 'animation' || decl.prop === 'animation-name',
  );
  expect(animations.length).toBeGreaterThan(0);
  expect(animations.every((decl) => decl.value === 'none')).toBe(true);
  const hiding = declarations.filter((decl) => {
    const prop = decl.prop.toLowerCase();
    const value = decl.value.toLowerCase().replace(/\s+/g, ' ');
    if (prop === 'display') return value === 'none';
    if (prop === 'visibility')
      return value === 'hidden' || value === 'collapse';
    if (prop === 'opacity' || prop === 'stroke-opacity') {
      return Number(value) === 0;
    }
    if (prop === 'stroke') return value === 'none' || value === 'transparent';
    if (prop === 'stroke-width') return Number.parseFloat(value) === 0;
    if (prop === 'stroke-dasharray') return value !== 'none';
    if (prop === 'filter' || prop === 'backdrop-filter') {
      return value !== 'none';
    }
    if (prop.startsWith('clip-path') || prop.startsWith('mask')) {
      return value !== 'none';
    }
    if (prop === 'scale') return value !== 'none';
    if (prop === 'color') {
      return value === 'transparent' || value === 'rgba(0, 0, 0, 0)';
    }
    return false;
  });
  expect(hiding).toEqual([]);
  expect(
    declarations.some(
      (decl) =>
        decl.topLevel &&
        decl.prop === 'animation' &&
        decl.value === 'none' &&
        decl.selector.includes("[data-transcript-render-mode='document']"),
    ),
  ).toBe(true);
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
