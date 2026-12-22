import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type Rule } from 'postcss';
import { expect, it } from 'vitest';

const css = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./WebShellSidebar.module.css', import.meta.url)),
    'utf8',
  ),
);

// Same matcher as the sibling CSS contract tests: normalize selector lists so
// a behavior-preserving reformat cannot break the pin, and only read direct
// declarations of the matched rule.
function rulesFor(selector: string): Rule[] {
  const matched: Rule[] = [];
  css.walkRules((rule) => {
    if (
      rule.selectors.some((s) => s.replace(/\s+/g, ' ').trim() === selector)
    ) {
      matched.push(rule);
    }
  });
  return matched;
}

function declsOf(rule: Rule): Record<string, string> {
  const declarations: Record<string, string> = {};
  rule.walkDecls((decl) => {
    if (decl.parent === rule) declarations[decl.prop] = decl.value;
  });
  return declarations;
}

it('removes only the neutral mobile tree toggle fill and border and restores feedback on press', () => {
  const toggle =
    '.sidebar.mobileOpen .sessionTreeToggle:not([data-child-status])';
  const active = '.sidebar.mobileOpen .sessionTreeToggle:active';
  const toggleRules = rulesFor(toggle);
  const activeRules = rulesFor(active);
  expect(toggleRules).toHaveLength(1);
  expect(activeRules).toHaveLength(1);
  expect(declsOf(toggleRules[0]!)).toEqual({
    'border-color': 'transparent',
    background: 'transparent',
  });
  expect(declsOf(activeRules[0]!)).toEqual({
    background: 'color-mix(in srgb, currentColor 12%, transparent)',
  });
});

it('keeps every status-tinted tree toggle filled so the neutral override cannot erase it', () => {
  const backgrounds: Record<string, string> = {};
  for (const status of ['approval', 'input', 'error', 'running', 'unread']) {
    const rules = rulesFor(`.sessionTreeToggle[data-child-status='${status}']`);
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      const background = declsOf(rule)['background'];
      if (background !== undefined) backgrounds[status] = background;
    }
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
