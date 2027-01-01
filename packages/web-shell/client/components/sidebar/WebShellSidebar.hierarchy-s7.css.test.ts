/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { expect, it } from 'vitest';

const sidebar = postcss.parse(
  readFileSync(
    new URL('./WebShellSidebar.module.css', import.meta.url),
    'utf8',
  ),
);
const workspace = postcss.parse(
  readFileSync(
    new URL('./WorkspaceSection.module.css', import.meta.url),
    'utf8',
  ),
);
const desktop = '.sidebar:not(.mobileOpen):not([data-action-sheet])';
const popover = '.collapsedSessionPopover';
const finePointer = '(pointer: fine)';
const hoverState =
  ":hover:not(.currentSession, :focus-visible, [data-pressing='true'], .selectionRow)";
const sidebarHover = `${desktop} .sessionRow[role='button']${hoverState}`;
const popoverHover = `${popover} .sessionRow[role='button']${hoverState}`;
const sidebarPill = `:where(${desktop})`;
const popoverPill = `:where(${popover})`;

function normalize(value: string) {
  return value
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();
}

function mediaOf(rule: postcss.Rule) {
  return rule.parent?.type === 'atrule' && rule.parent.name === 'media'
    ? rule.parent.params
    : '';
}

function declarations(selector: string, css = sidebar, media = '') {
  const values: Record<string, string> = {};
  css.walkRules((rule) => {
    if (normalize(rule.selector) !== selector || mediaOf(rule) !== media)
      return;
    rule.walkDecls(({ prop, value }) => {
      values[prop] = normalize(value);
    });
  });
  return values;
}

function mediaParams(selector: string) {
  const params: string[] = [];
  sidebar.walkRules((rule) => {
    if (normalize(rule.selector) === selector) params.push(mediaOf(rule));
  });
  return params;
}

it('softens desktop button hover on the sidebar and collapsed switcher without overriding current, focus, pressed or selection rows', () => {
  expect(declarations(sidebarHover)).toEqual({
    background:
      'color-mix(in srgb, var(--sidebar-accent) 50%, var(--sidebar-background))',
  });
  expect(declarations(popoverHover, sidebar, finePointer)).toEqual({
    background:
      'color-mix(in srgb, var(--sidebar-accent) 50%, var(--sidebar-row-surface))',
  });
  expect(declarations(popover)['--sidebar-row-surface']).toBe('var(--popover)');
});

it('keeps collapsed switcher hover, spacing and pill overrides behind the fine-pointer media query', () => {
  expect(declarations(popover)['--sidebar-workspace-margin']).toBeUndefined();
  expect(
    declarations(popover, sidebar, finePointer)['--sidebar-workspace-margin'],
  ).toBe('6px');
  expect(mediaParams(popover)).toHaveLength(2);
  expect(mediaParams(popover)).toEqual(
    expect.arrayContaining(['', finePointer]),
  );
  expect(mediaParams(popoverHover)).toEqual([finePointer]);
  expect(mediaParams(`${popoverPill} .sessionAttention`)).toEqual([
    finePointer,
  ]);
  expect(mediaParams(`${popoverPill} .sessionAttentionUserInput`)).toEqual([
    finePointer,
  ]);
});

it('uses the same desktop spacing and touch fallback for both workspace bodies', () => {
  expect(declarations(desktop)['--sidebar-workspace-margin']).toBe('6px');
  for (const body of [
    declarations('.workspaceSessionBody'),
    declarations('.sessions', workspace),
  ]) {
    expect(body['margin-bottom']).toBe('var(--sidebar-workspace-margin, 12px)');
  }
});

it('strengthens desktop pill text while softening the fill and stroke', () => {
  const question = {
    color:
      'color-mix(in srgb, var(--session-question-color) 70%, var(--sidebar-foreground))',
  };
  const approval = {
    color:
      'color-mix(in srgb, var(--session-approval-color) 70%, var(--sidebar-foreground))',
    background: 'color-mix(in srgb, currentColor 4%, transparent)',
    'box-shadow':
      'inset 0 0 0 1px color-mix(in srgb, currentColor 10%, transparent)',
  };
  expect(declarations(`${sidebarPill} .sessionAttentionUserInput`)).toEqual(
    question,
  );
  expect(declarations(`${sidebarPill} .sessionAttention`)).toEqual(approval);
  expect(
    declarations(
      `${popoverPill} .sessionAttentionUserInput`,
      sidebar,
      finePointer,
    ),
  ).toEqual(question);
  expect(
    declarations(`${popoverPill} .sessionAttention`, sidebar, finePointer),
  ).toEqual(approval);
});

it('keeps Recent plain attention labels readable with the sidebar foreground mix', () => {
  expect(
    declarations(".sidebar [data-testid='recent-sessions'] .sessionAttention"),
  ).toEqual({
    color:
      'color-mix(in srgb, var(--session-approval-color) 72%, var(--sidebar-foreground))',
  });
  expect(
    declarations(
      ".sidebar [data-testid='recent-sessions'] .sessionAttentionUserInput",
    ),
  ).toEqual({
    color:
      'color-mix(in srgb, var(--session-question-color) 72%, var(--sidebar-foreground))',
  });
});

it('keeps base 8%/20% pill fill and stroke outside desktop overrides', () => {
  expect(declarations('.sessionAttention')).toMatchObject({
    background: 'color-mix(in srgb, currentColor 8%, transparent)',
    'box-shadow':
      'inset 0 0 0 1px color-mix(in srgb, currentColor 20%, transparent)',
    color: 'var(--session-approval-color)',
  });
  expect(declarations('.sessionAttentionUserInput')).toEqual({
    color: 'var(--session-question-color)',
  });
});

it('orders desktop pill overrides after their base rules with each question override last', () => {
  const order: string[] = [];
  sidebar.walkRules((rule) => {
    order.push(normalize(rule.selector));
  });
  const position = (selector: string) => order.indexOf(selector);
  const baseAttention = position('.sessionAttention');
  const baseQuestion = position('.sessionAttentionUserInput');
  const recentAttention = position(
    ".sidebar [data-testid='recent-sessions'] .sessionAttention",
  );
  const recentQuestion = position(
    ".sidebar [data-testid='recent-sessions'] .sessionAttentionUserInput",
  );
  expect(baseAttention).toBeGreaterThanOrEqual(0);
  expect(baseQuestion).toBeGreaterThanOrEqual(0);
  expect(recentAttention).toBeGreaterThanOrEqual(0);
  expect(recentQuestion).toBeGreaterThan(recentAttention);
  for (const scope of [sidebarPill, popoverPill]) {
    const attention = position(`${scope} .sessionAttention`);
    const question = position(`${scope} .sessionAttentionUserInput`);
    expect(attention).toBeGreaterThan(baseAttention);
    expect(question).toBeGreaterThan(attention);
    expect(question).toBeGreaterThan(baseQuestion);
  }
});
