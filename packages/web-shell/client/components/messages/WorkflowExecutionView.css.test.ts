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
    important: boolean;
  }> = [];
  const isTransparentColor = (value: string) => {
    const compact = value.replace(/\s+/g, '').toLowerCase();
    if (compact === 'transparent') return true;
    if (/^#[0-9a-f]{3}$/.test(compact) || /^#[0-9a-f]{6}$/.test(compact)) {
      return false;
    }
    if (/^#[0-9a-f]{4}$/.test(compact)) return compact[4] === '0';
    if (/^#[0-9a-f]{8}$/.test(compact)) return compact.slice(7) === '00';
    const fn = /^([a-z-]+)\((.*)\)$/.exec(compact);
    if (!fn) return false;
    const [, name, args] = fn;
    if (
      ![
        'rgb',
        'rgba',
        'hsl',
        'hsla',
        'hwb',
        'lab',
        'lch',
        'oklab',
        'oklch',
        'color',
      ].includes(name)
    ) {
      return false;
    }
    let alpha: string | undefined;
    if (args.includes('/')) alpha = args.slice(args.lastIndexOf('/') + 1);
    else if (
      ['rgb', 'rgba', 'hsl', 'hsla'].includes(name) &&
      args.split(',').length === 4
    ) {
      alpha = args.split(',')[3];
    }
    if (alpha === undefined) return false;
    return Number.parseFloat(alpha) === 0;
  };
  root.walkRules((rule) => {
    for (const selector of rule.selectors) {
      const normalized = selector
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/"/g, "'")
        .replace(
          /\[data-transcript-render-mode=(?:document|'document')\]/g,
          "[data-transcript-render-mode='document']",
        );
      const withoutNegation = normalized.replace(/:not\([^()]*\)/g, '');
      // Other generic and ancestor selectors are exercised by the Chromium
      // workflow smoke spec against the real DOM.
      if (
        withoutNegation.includes('::') ||
        !(
          withoutNegation.includes('runningRing') ||
          withoutNegation.includes('data-running-ring') ||
          withoutNegation.includes('.nodeState svg')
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
          important: decl.important,
        });
      });
    }
  });
  const ringSizes = declarations.filter((decl) => {
    if (decl.prop !== 'width' && decl.prop !== 'height') return false;
    return !(
      decl.selector === '.nodeState svg' &&
      decl.topLevel &&
      !decl.important &&
      decl.value === '12px'
    );
  });
  expect(ringSizes.length).toBeGreaterThan(0);
  expect(ringSizes.every((decl) => decl.value === '9px')).toBe(true);
  for (const prop of ['width', 'height']) {
    expect(
      declarations.some(
        (decl) =>
          decl.topLevel &&
          decl.prop === prop &&
          decl.value === '9px' &&
          (decl.selector.includes('runningRing') ||
            decl.selector.includes('data-running-ring')),
      ),
    ).toBe(true);
  }
  const animations = declarations.filter(
    (decl) => decl.prop === 'animation' || decl.prop === 'animation-name',
  );
  expect(animations.length).toBeGreaterThan(0);
  expect(animations.every((decl) => decl.value === 'none')).toBe(true);
  const boxProps = new Set([
    'min-width',
    'min-height',
    'max-width',
    'max-height',
    'inline-size',
    'block-size',
    'min-inline-size',
    'min-block-size',
    'max-inline-size',
    'max-block-size',
    'padding',
    'padding-top',
    'padding-right',
    'padding-bottom',
    'padding-left',
    'padding-inline',
    'padding-block',
    'padding-inline-start',
    'padding-inline-end',
    'padding-block-start',
    'padding-block-end',
    'border',
    'border-width',
    'border-top-width',
    'border-right-width',
    'border-bottom-width',
    'border-left-width',
    'border-inline',
    'border-block',
    'border-inline-width',
    'border-block-width',
  ]);
  const hiding = declarations.filter((decl) => {
    const prop = decl.prop.toLowerCase().replace(/^-webkit-/, '');
    const value = decl.value.toLowerCase().replace(/\s+/g, ' ');
    if (prop === 'display') return value === 'none';
    if (prop === 'visibility') {
      return value === 'hidden' || value === 'collapse';
    }
    if (prop === 'opacity' || prop === 'stroke-opacity') {
      return Number.parseFloat(value) === 0;
    }
    if (prop === 'stroke') return value === 'none' || isTransparentColor(value);
    if (prop === 'stroke-width') return Number.parseFloat(value) === 0;
    if (prop === 'stroke-dasharray') return value !== 'none';
    if (prop === 'animation-play-state') return value !== 'running';
    if (prop === 'animation-duration') return Number.parseFloat(value) === 0;
    if (prop === 'animation-iteration-count') {
      return Number.parseFloat(value) === 0;
    }
    if (prop === 'filter' || prop === 'backdrop-filter') {
      return value !== 'none';
    }
    if (prop.startsWith('clip-path') || prop.startsWith('mask')) {
      return value !== 'none';
    }
    if (
      prop === 'scale' ||
      prop === 'transform' ||
      prop === 'translate' ||
      prop === 'rotate'
    ) {
      return value !== 'none';
    }
    if (prop === 'zoom') return value !== '1' && value !== 'normal';
    if (prop === 'content-visibility') return value !== 'visible';
    if (prop === 'color') return isTransparentColor(value);
    if (boxProps.has(prop)) return true;
    return false;
  });
  expect(hiding).toEqual([]);
  expect(
    declarations.some(
      (decl) =>
        decl.topLevel &&
        (decl.prop === 'animation' || decl.prop === 'animation-name') &&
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
