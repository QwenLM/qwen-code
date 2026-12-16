import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type ChildNode, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const root = postcss.parse(
  readFileSync(
    fileURLToPath(new URL('./ShellModeChip.module.css', import.meta.url)),
    'utf8',
  ),
);
const chipSource = readFileSync(
  fileURLToPath(new URL('./ShellModeChip.tsx', import.meta.url)),
  'utf8',
);
const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

function declarations(rule: Rule): string[] {
  return (rule.nodes ?? [])
    .filter((node: ChildNode) => node.type !== 'comment')
    .map((node: ChildNode) =>
      node.type === 'decl'
        ? `${node.prop}: ${node.value}`
        : `<nested ${node.type}>`,
    );
}

function rules(matches: (selector: string) => boolean) {
  const found: Array<{ selectors: string[]; decls: string[] }> = [];
  root.walkRules((rule) => {
    const selectors = rule.selectors.map(tidy);
    if (selectors.some(matches))
      found.push({ selectors, decls: declarations(rule) });
  });
  return found;
}

describe('ShellModeChip stylesheet', () => {
  it('stacks the tooltip lines in a column flex body', () => {
    expect(rules((selector) => selector === '.tooltipBody')).toEqual([
      {
        selectors: ['.tooltipBody'],
        decls: [
          'display: flex',
          'flex-direction: column',
          'align-items: flex-start',
          'gap: 2px',
        ],
      },
    ]);
  });

  it('keys disabled styling on aria-disabled and wires Escape on the chip button', () => {
    expect(rules((selector) => /:disabled\b/.test(selector))).toEqual([]);
    expect(
      rules((selector) => selector.includes("[aria-disabled='true']")),
    ).not.toEqual([]);
    expect(chipSource).toContain('aria-disabled={disabled || undefined}');
    expect(chipSource).not.toContain('disabled={disabled}');
    expect(chipSource).toContain("event.key !== 'Escape'");
  });
});
