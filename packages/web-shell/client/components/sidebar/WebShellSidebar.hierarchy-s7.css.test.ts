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

function declarations(selector: string, css = sidebar) {
  const values: Record<string, string> = {};
  css.walkRules((rule) => {
    if (rule.selector.replace(/\s+/g, ' ') !== selector) return;
    rule.walkDecls(({ prop, value }) => {
      values[prop] = value
        .replace(/\s+/g, ' ')
        .replace('( ', '(')
        .replace(' )', ')');
    });
  });
  return values;
}

it('softens desktop button hover without overriding current, focus or selection rows', () => {
  expect(
    declarations(
      `${desktop} .sessionRow[role='button']:hover:not(.currentSession, :focus-visible)`,
    ),
  ).toEqual({
    background:
      'color-mix(in srgb, var(--sidebar-accent) 50%, var(--sidebar-background))',
  });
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
  expect(declarations(`:where(${desktop}) .sessionAttentionUserInput`)).toEqual(
    {
      color:
        'color-mix(in srgb, var(--session-question-color) 80%, var(--sidebar-foreground))',
    },
  );
  expect(declarations(`:where(${desktop}) .sessionAttention`)).toEqual({
    color:
      'color-mix(in srgb, var(--session-approval-color) 80%, var(--sidebar-foreground))',
    background: 'color-mix(in srgb, currentColor 4%, transparent)',
    'box-shadow':
      'inset 0 0 0 1px color-mix(in srgb, currentColor 10%, transparent)',
  });
});
