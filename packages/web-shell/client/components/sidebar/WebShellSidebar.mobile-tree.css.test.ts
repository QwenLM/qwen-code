import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { expect, it } from 'vitest';

const css = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./WebShellSidebar.module.css', import.meta.url)),
    'utf8',
  ),
);

it('removes only the neutral mobile tree toggle fill and border and restores feedback on press', () => {
  const toggle =
    '.sidebar.mobileOpen .sessionTreeToggle:not([data-child-status])';
  const active = '.sidebar.mobileOpen .sessionTreeToggle:active';
  const rules: Record<string, Record<string, string>> = {};
  css.walkRules((rule) => {
    if (rule.selector !== toggle && rule.selector !== active) return;
    const declarations: Record<string, string> = {};
    rule.walkDecls(({ prop, value }) => {
      declarations[prop] = value;
    });
    rules[rule.selector] = declarations;
  });
  expect(rules[toggle]).toEqual({
    'border-color': 'transparent',
    background: 'transparent',
  });
  expect(rules[active]).toEqual({
    background: 'color-mix(in srgb, currentColor 12%, transparent)',
  });
});

it('keeps every status-tinted tree toggle filled so the neutral override cannot erase it', () => {
  const backgrounds: Record<string, string> = {};
  for (const status of ['approval', 'input', 'error', 'running', 'unread']) {
    const selector = `.sessionTreeToggle[data-child-status='${status}']`;
    css.walkRules((rule) => {
      if (rule.selector !== selector) return;
      rule.walkDecls('background', ({ value }) => {
        backgrounds[status] = value;
      });
    });
  }
  expect(Object.keys(backgrounds).sort()).toEqual([
    'approval',
    'error',
    'input',
    'running',
    'unread',
  ]);
  for (const background of Object.values(backgrounds)) {
    expect(background).toContain('color-mix');
    expect(background).not.toBe('transparent');
  }
});
