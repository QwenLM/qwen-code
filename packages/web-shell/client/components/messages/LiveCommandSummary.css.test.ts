/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss, { type AtRule, type Container, type Root } from 'postcss';
import { describe, expect, it } from 'vitest';

const tidy = (text: string) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();

function parseCss(relativePath: string): Root {
  return postcss.parse(
    readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8'),
  );
}

function collectDeclarations(
  container: Container,
  selector: string,
): { decls: Record<string, string>; lastIndex: number; selectors: string[] } {
  const decls: Record<string, string> = {};
  const selectors = new Set<string>();
  let lastIndex = -1;
  (container.nodes ?? []).forEach((node, index) => {
    if (node.type !== 'rule') return;
    const ruleSelectors = node.selectors.map(tidy);
    if (!ruleSelectors.includes(selector)) return;
    lastIndex = index;
    for (const s of ruleSelectors) selectors.add(s);
    node.walkDecls((decl) => {
      decls[decl.prop] = tidy(decl.value);
    });
  });
  return { decls, lastIndex, selectors: [...selectors] };
}

describe('LiveCommandSummary stylesheet contracts', () => {
  const liveCss = parseCss('./LiveCommandSummary.module.css');
  const chromeCss = parseCss('./tools/ToolChrome.module.css');

  it('defaults to a two-column grid when no secondary command is rendered', () => {
    const row = collectDeclarations(liveCss, '.row');
    expect(row.lastIndex).toBeGreaterThanOrEqual(0);
    expect(row.decls['grid-template-columns']).toBe(
      'minmax(0, max-content) auto',
    );
    expect(row.decls['line-height']).toBe('1.5');

    const time = collectDeclarations(liveCss, '.row time');
    expect(time.lastIndex).toBeGreaterThanOrEqual(0);
    expect(time.decls['grid-area']).toBe('1 / 2');
  });

  it('expands running rows with a secondary command to three columns on wide containers', () => {
    const wideRow = collectDeclarations(
      liveCss,
      '.row[data-has-command]:not([data-waiting])',
    );
    expect(wideRow.lastIndex).toBeGreaterThanOrEqual(0);
    expect(wideRow.decls['grid-template-columns']).toBe(
      'minmax(0, max-content) auto auto',
    );

    const command = collectDeclarations(liveCss, '.command');
    expect(command.decls['grid-area']).toBe('1 / 2');
    expect(command.decls['font-family']).toBe('var(--font-mono)');

    const wideTime = collectDeclarations(
      liveCss,
      '.row[data-has-command]:not([data-waiting]) time',
    );
    expect(wideTime.lastIndex).toBeGreaterThanOrEqual(0);
    expect(wideTime.decls['grid-area']).toBe('1 / 3');
  });

  it('keeps waiting rows two-column with end-aligned time and second-row command', () => {
    const waitTime = collectDeclarations(liveCss, '.row[data-waiting] time');
    expect(waitTime.lastIndex).toBeGreaterThanOrEqual(0);
    expect(waitTime.decls['justify-self']).toBe('end');

    const waitCommand = collectDeclarations(
      liveCss,
      '.row[data-waiting] .command',
    );
    expect(waitCommand.lastIndex).toBeGreaterThanOrEqual(0);
    expect(waitCommand.decls['grid-area']).toBe('2 / 1');
  });

  it('drops the secondary command below on narrow containers after wide rules while keeping time on line one', () => {
    const containerEntries: Array<{ rule: AtRule; index: number }> = [];
    (liveCss.nodes ?? []).forEach((node, index) => {
      if (
        node.type === 'atrule' &&
        node.name === 'container' &&
        tidy(node.params) === '(max-width: 34em)'
      ) {
        containerEntries.push({ rule: node, index });
      }
    });
    expect(containerEntries).toHaveLength(1);

    const { rule: narrow, index: containerIndex } = containerEntries[0]!;
    const wideRow = collectDeclarations(
      liveCss,
      '.row[data-has-command]:not([data-waiting])',
    );
    const wideTime = collectDeclarations(
      liveCss,
      '.row[data-has-command]:not([data-waiting]) time',
    );
    expect(containerIndex).toBeGreaterThan(wideRow.lastIndex);
    expect(containerIndex).toBeGreaterThan(wideTime.lastIndex);

    const row = collectDeclarations(
      narrow,
      '.row[data-has-command]:not([data-waiting])',
    );
    expect(row.lastIndex).toBeGreaterThanOrEqual(0);
    expect(row.selectors).toContain('.row:not([data-waiting])');
    expect(row.decls['grid-template-columns']).toBe('minmax(0, 1fr) auto');

    const time = collectDeclarations(
      narrow,
      '.row[data-has-command]:not([data-waiting]) time',
    );
    expect(time.lastIndex).toBeGreaterThanOrEqual(0);
    expect(time.decls['grid-area']).toBe('1 / 2');

    const command = collectDeclarations(
      narrow,
      '.row[data-has-command]:not([data-waiting]) .command',
    );
    expect(command.lastIndex).toBeGreaterThanOrEqual(0);
    expect(command.decls['grid-area']).toBe('2 / 1 / auto / -1');
  });

  it('keeps container containment and scaled spinner alignment in ToolChrome', () => {
    const iconBox = collectDeclarations(chromeCss, '.chatSummaryIcon');
    expect(iconBox.lastIndex).toBeGreaterThanOrEqual(0);
    expect(iconBox.decls['width']).toBe('14px');
    expect(iconBox.decls['height']).toBe('14px');

    const summaryText = collectDeclarations(chromeCss, '.chatSummaryText');
    expect(summaryText.lastIndex).toBeGreaterThanOrEqual(0);
    const expectedFont = summaryText.decls['font-size'];
    expect(expectedFont).toBe(
      'var(--web-shell-text-sm, calc(13px * var(--web-shell-font-scale, 1)))',
    );

    const liveCommands = collectDeclarations(chromeCss, '.liveCommands');
    expect(liveCommands.lastIndex).toBeGreaterThan(summaryText.lastIndex);
    expect(liveCommands.decls['container-type']).toBe('inline-size');
    expect(liveCommands.decls['flex']).toBe('1');

    const spinnerIcon = collectDeclarations(
      chromeCss,
      ".chatSummaryIcon:has([data-slot='spinner'])",
    );
    expect(spinnerIcon.lastIndex).toBeGreaterThanOrEqual(0);
    expect(spinnerIcon.decls['align-self']).toBe('flex-start');
    expect(spinnerIcon.decls['margin-top']).toBe(
      `calc(${expectedFont} * 0.75 - 7px)`,
    );
  });
});
