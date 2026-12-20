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

it('removes only the mobile tree toggle fill and border color and restores feedback on press', () => {
  const toggle = '.sidebar.mobileOpen .sessionTreeToggle';
  const rules: Record<string, Record<string, string>> = {};
  css.walkRules((rule) => {
    if (rule.selector !== toggle && rule.selector !== `${toggle}:active`)
      return;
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
  expect(rules[`${toggle}:active`]).toEqual({
    background: 'color-mix(in srgb, currentColor 12%, transparent)',
  });
});
