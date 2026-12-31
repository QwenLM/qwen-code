/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import postcss, { type AtRule } from 'postcss';
import { describe, expect, it } from 'vitest';

const DIALOG_CSS = readFileSync(
  new URL('./GitWorktreesDialog.module.css', import.meta.url),
  'utf8',
);
const CLEANUP_CSS = readFileSync(
  new URL('./worktree-cleanup/WorktreeCleanup.module.css', import.meta.url),
  'utf8',
);

const NARROW_MEDIA = '(max-width: 640px)';

interface CssRule {
  media: string | null;
  selector: string;
  decls: Map<string, string>;
}

const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();

function parseRules(css: string): CssRule[] {
  const root = postcss.parse(css);
  const rules: CssRule[] = [];
  root.walkRules((rule) => {
    const parent = rule.parent;
    const media =
      parent !== undefined &&
      parent.type === 'atrule' &&
      (parent as AtRule).name === 'media'
        ? normalize((parent as AtRule).params)
        : null;
    const decls = new Map<string, string>();
    rule.walkDecls((decl) => {
      if (decl.parent === rule) decls.set(decl.prop, decl.value);
    });
    for (const selector of rule.selectors) {
      rules.push({ media, selector: normalize(selector), decls });
    }
  });
  return rules;
}

const dialogRules = parseRules(DIALOG_CSS);
const cleanupRules = parseRules(CLEANUP_CSS);

const inNarrow = (rule: CssRule) => rule.media === NARROW_MEDIA;
const inTouch = (rule: CssRule) =>
  rule.media !== null &&
  rule.media.includes('hover: none') &&
  rule.media.includes('pointer: coarse');

function mergeRules(
  rules: CssRule[],
  predicate: (rule: CssRule) => boolean,
  selector: string,
): CssRule | undefined {
  const matching = rules.filter(
    (rule) => predicate(rule) && rule.selector === selector,
  );
  if (matching.length === 0) return undefined;
  const decls = new Map<string, string>();
  for (const rule of matching) {
    for (const [prop, value] of rule.decls) decls.set(prop, value);
  }
  return { media: matching[0].media, selector, decls };
}

function narrowRule(rules: CssRule[], selector: string): CssRule | undefined {
  return mergeRules(rules, inNarrow, selector);
}

function touchRule(rules: CssRule[], selector: string): CssRule | undefined {
  return mergeRules(rules, inTouch, selector);
}

describe('GitWorktreesDialog mobile touch and narrow layout', () => {
  it('keeps the remove action visible and 44px on touch pointers without changing desktop hover reveal', () => {
    const base = dialogRules.find(
      (rule) => rule.media === null && rule.selector === '.removeBtn',
    );
    expect(base?.decls.get('opacity')).toBe('0');
    const hoverReveal = dialogRules.find(
      (rule) =>
        rule.media === null &&
        rule.selector === '.row:hover .removeBtn' &&
        rule.decls.get('opacity') === '1',
    );
    expect(hoverReveal).toBeDefined();

    const touchRemove = touchRule(dialogRules, '.removeBtn');
    expect(touchRemove?.decls.get('opacity')).toBe('1');
    expect(touchRemove?.decls.get('min-width')).toBe('44px');
    expect(touchRemove?.decls.get('min-height')).toBe('44px');
  });

  it('gives every touch control in the worktrees dialog at least a 44px target', () => {
    for (const selector of ['.newButton', '.btn', '.sessionChip']) {
      const rule = touchRule(dialogRules, selector);
      expect({ selector, minHeight: rule?.decls.get('min-height') }).toEqual({
        selector,
        minHeight: '44px',
      });
      expect({ selector, minWidth: rule?.decls.get('min-width') }).toEqual({
        selector,
        minWidth: '44px',
      });
    }
    const filter = touchRule(dialogRules, '.filter');
    expect(filter?.decls.get('min-height')).toBe('44px');
  });

  it('raises cleanup checkboxes, filters, preview rows and wizard buttons to 44px touch targets', () => {
    const selectCell = touchRule(cleanupRules, '.rowSelectCell');
    expect(selectCell?.decls.get('min-width')).toBe('44px');
    expect(selectCell?.decls.get('min-height')).toBe('44px');
    expect(selectCell?.decls.get('justify-content')).toBe('center');

    const checkboxHitArea = cleanupRules.find(
      (rule) =>
        inTouch(rule) &&
        rule.selector.includes("[data-slot='checkbox']") &&
        rule.selector.endsWith('::after'),
    );
    expect(checkboxHitArea?.decls.get('inset')).toBe('-15px');

    const previewItem = touchRule(cleanupRules, '.previewItem');
    expect(previewItem?.decls.get('min-height')).toBe('44px');

    for (const selector of [
      '.filterChip',
      '.textAction',
      '.safeCleanupButton',
    ]) {
      const rule = touchRule(cleanupRules, selector);
      expect({ selector, minHeight: rule?.decls.get('min-height') }).toEqual({
        selector,
        minHeight: '44px',
      });
    }

    const wizardButton = touchRule(cleanupRules, '.wizardFooter button');
    expect(wizardButton?.decls.get('min-height')).toBe('44px');
  });

  it('scrolls the cleanup filter chips in one horizontal row on narrow viewports', () => {
    const chips = narrowRule(cleanupRules, '.filterChips');
    expect(chips?.decls.get('flex-wrap')).toBe('nowrap');
    expect(chips?.decls.get('overflow-x')).toBe('auto');
    expect(chips?.decls.get('-webkit-overflow-scrolling')).toBe('touch');
    expect(chips?.decls.get('scrollbar-width')).toBe('none');
    expect(chips?.decls.get('min-width')).toBe('0');

    const chip = narrowRule(cleanupRules, '.filterChip');
    expect(chip?.decls.get('flex-shrink')).toBe('0');

    // Desktop keeps the wrapping chip cloud instead of becoming a scroller.
    const baseChips = cleanupRules.find(
      (rule) => rule.media === null && rule.selector === '.filterChips',
    );
    expect(baseChips?.decls.get('flex-wrap')).toBe('wrap');
    expect(baseChips?.decls.has('overflow-x')).toBe(false);
  });

  it('wraps cleanup batch and wizard actions with touch-sized buttons on narrow viewports', () => {
    const batchButtons = narrowRule(cleanupRules, '.batchActionButtons');
    expect(batchButtons?.decls.get('flex-wrap')).toBe('wrap');
    expect(batchButtons?.decls.get('width')).toBe('100%');
    expect(batchButtons?.decls.get('margin-inline-start')).toBe('0');
    expect(batchButtons?.decls.get('min-width')).toBe('0');

    const safeCleanup = narrowRule(cleanupRules, '.safeCleanupButton');
    expect(safeCleanup?.decls.get('max-width')).toBe('100%');
    expect(safeCleanup?.decls.get('min-height')).toBe('44px');

    const wizardFooter = narrowRule(cleanupRules, '.wizardFooter');
    expect(wizardFooter?.decls.get('flex-wrap')).toBe('wrap');

    const wizardButton = narrowRule(cleanupRules, '.wizardFooter button');
    expect(wizardButton?.decls.get('min-height')).toBe('44px');
    expect(wizardButton?.decls.get('flex')).toBe('1 1 auto');
    expect(wizardButton?.decls.get('min-width')).toBe('0');
    expect(wizardButton?.decls.get('max-width')).toBe('100%');
  });

  it('wraps worktree rows into two structured lines on narrow viewports', () => {
    const baseRowMain = dialogRules.find(
      (rule) => rule.media === null && rule.selector === '.rowMain',
    );
    // Desktop row stays a single non-wrapping flex line.
    expect(baseRowMain?.decls.get('display')).toBe('flex');
    expect(baseRowMain?.decls.has('flex-wrap')).toBe(false);
    expect(baseRowMain?.decls.get('min-width')).toBe('0');

    const row = narrowRule(dialogRules, '.row');
    expect(row?.decls.get('flex-direction')).toBe('row');
    expect(row?.decls.get('flex-wrap')).toBe('wrap');
    expect(row?.decls.get('align-items')).toBe('center');
    expect(row?.decls.get('column-gap')).toBe('6px');
    expect(row?.decls.get('row-gap')).toBe('2px');

    const rowMain = narrowRule(dialogRules, '.rowMain');
    expect(rowMain?.decls.get('display')).toBe('contents');

    const lineBreak = narrowRule(dialogRules, '.row::before');
    expect(lineBreak?.decls.get('content')).toBe("''");
    expect(lineBreak?.decls.get('order')).toBe('6');
    expect(lineBreak?.decls.get('flex')).toBe('0 0 100%');
    expect(lineBreak?.decls.get('height')).toBe('0');

    const orderOf = (rules: CssRule[], selector: string) =>
      narrowRule(rules, selector)?.decls.get('order');

    // Line 1: checkbox, title, branch, remove action.
    expect(orderOf(cleanupRules, '.rowSelectCell')).toBe('1');
    expect(orderOf(dialogRules, '.name')).toBe('2');
    expect(orderOf(dialogRules, '.branch')).toBe('3');
    expect(orderOf(dialogRules, '.releaseBtn')).toBe('4');
    expect(orderOf(dialogRules, '.removeBtn')).toBe('5');
    expect(narrowRule(dialogRules, '.spacer')?.decls.get('display')).toBe(
      'none',
    );
    // Line 2: badges, status/head, path.
    expect(orderOf(dialogRules, '.badge')).toBe('7');
    for (const tag of [
      '.tagMerged',
      '.tagClosed',
      '.tagRunning',
      '.tagStale',
    ]) {
      expect({ tag, order: orderOf(cleanupRules, tag) }).toEqual({
        tag,
        order: '7',
      });
    }
    expect(orderOf(dialogRules, '.meta')).toBe('8');
    expect(orderOf(dialogRules, '.status')).toBe('8');
    expect(orderOf(dialogRules, '.path')).toBe('9');
    // Row extras keep their own full-width lines.
    expect(orderOf(dialogRules, '.sessions')).toBe('10');
    expect(orderOf(dialogRules, '.confirm')).toBe('11');

    for (const selector of [
      '.name',
      '.branch',
      '.path',
      '.sessions',
      '.confirm',
    ]) {
      expect({
        selector,
        minWidth: narrowRule(dialogRules, selector)?.decls.get('min-width'),
      }).toEqual({ selector, minWidth: '0' });
    }
  });

  it('keeps release controls usable at 320px touch width', () => {
    expect(touchRule(dialogRules, '.releaseBtn')?.decls.get('min-height')).toBe(
      '44px',
    );
    expect(
      narrowRule(dialogRules, '.releaseActions .btn')?.decls.get('min-height'),
    ).toBe('44px');
    expect(
      narrowRule(dialogRules, '.releasePanel')?.decls.get('max-width'),
    ).toBe('100%');
  });

  it('stacks and wraps narrow confirm actions without horizontal overflow', () => {
    const confirm = narrowRule(dialogRules, '.confirm');
    expect(confirm?.decls.get('flex-direction')).toBe('column');
    expect(confirm?.decls.get('flex-wrap')).toBe('nowrap');
    expect(confirm?.decls.get('align-items')).toBe('stretch');
    expect(confirm?.decls.get('max-width')).toBe('100%');

    const actions = narrowRule(dialogRules, '.confirmActions');
    expect(actions?.decls.get('flex-wrap')).toBe('wrap');
    expect(actions?.decls.get('flex-shrink')).toBe('1');
    expect(actions?.decls.get('min-width')).toBe('0');

    const button = narrowRule(dialogRules, '.confirmActions .btn');
    expect(button?.decls.get('min-height')).toBe('44px');
    expect(button?.decls.get('min-width')).toBe('0');
    expect(button?.decls.get('flex')).toBe('1 1 auto');

    // Desktop keeps the inline side-by-side confirm panel.
    const baseConfirm = dialogRules.find(
      (rule) => rule.media === null && rule.selector === '.confirm',
    );
    expect(baseConfirm?.decls.get('flex-wrap')).toBe('wrap');
    expect(baseConfirm?.decls.has('flex-direction')).toBe(false);
  });
});
