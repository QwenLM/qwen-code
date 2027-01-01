/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  fileURLToPath(
    new URL('./WorkspaceArtifactLibraryPage.module.css', import.meta.url),
  ),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

interface CssBlock {
  start: number;
  end: number;
  body: string;
}

function extractContainerBlocks(source: string, query: string): CssBlock[] {
  const blocks: CssBlock[] = [];
  let cursor = 0;
  while (true) {
    const start = source.indexOf(query, cursor);
    if (start < 0) break;
    const open = source.indexOf('{', start);
    if (open < 0) break;
    let depth = 0;
    let end = open;
    for (; end < source.length; end += 1) {
      if (source[end] === '{') depth += 1;
      else if (source[end] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    blocks.push({
      start,
      end: end + 1,
      body: source.slice(open + 1, end),
    });
    cursor = end + 1;
  }
  return blocks;
}

function blankBlocks(source: string, blocks: CssBlock[]): string {
  const chars = source.split('');
  for (const block of blocks) {
    for (let index = block.start; index < block.end; index += 1) {
      chars[index] = ' ';
    }
  }
  return chars.join('');
}

function lastRuleStart(source: string, selector: RegExp): number {
  let last = -1;
  for (const match of source.matchAll(selector)) {
    if (match.index !== undefined) last = match.index;
  }
  return last;
}

function narrowBlockStart(narrowBlocks: CssBlock[], rule: RegExp): number {
  const matches = narrowBlocks.filter((block) => rule.test(block.body));
  expect(matches).toHaveLength(1);
  return matches[0].start;
}

const narrowOverrides: Array<{
  name: string;
  narrowRule: RegExp;
  baseRule: RegExp;
}> = [
  {
    name: '.toolbarControls',
    narrowRule: /\.toolbarControls\s*\{[^}]*width:\s*100%;/,
    baseRule: /\.toolbarControls\s*\{/g,
  },
  {
    name: '.filterInput',
    narrowRule: /\.filterInput\s*\{[^}]*min-width:\s*0;/,
    baseRule: /\.filterInput\s*\{/g,
  },
  {
    name: '.filters',
    narrowRule:
      /\.filters\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/,
    baseRule: /\.filters\s*\{/g,
  },
  {
    name: '.body',
    narrowRule:
      /\.body\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);[^}]*flex:\s*0 0 auto;[^}]*min-height:\s*auto;/,
    baseRule: /\.body\s*\{/g,
  },
  {
    name: '.sessionLink',
    narrowRule:
      /\.sessionLink\s*\{[^}]*flex-wrap:\s*wrap;[^}]*text-align:\s*start;/,
    baseRule: /\.sessionLink\s*\{/g,
  },
  {
    name: '.sessionLink > span:first-child',
    narrowRule:
      /\.sessionLink\s*>\s*span:first-child\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/,
    baseRule: /\.sessionLink\s*>\s*span:first-child\s*\{/g,
  },
  {
    name: '.listPane',
    narrowRule:
      /\.listPane\s*\{[^}]*max-height:\s*clamp\([^;]+vh[^;]+\);[^}]*overflow-y:\s*auto;/,
    baseRule: /\.listPane\s*\{/g,
  },
  {
    name: '.detailPane',
    narrowRule:
      /\.detailPane\s*\{[^}]*\sheight:\s*clamp\([^;]+vh[^;]+\);[^}]*overflow-y:\s*auto;/,
    baseRule: /\.detailPane\s*\{/g,
  },
];

describe('WorkspaceArtifactLibraryPage responsive and accessibility stylesheet rules', () => {
  it('declares an inline-size query container and every narrow override after its base rule', () => {
    expect(css).toMatch(/\.container \{[^}]*container-type: inline-size;/);
    expect(css).toMatch(/\.detailPane \{[^}]*position: relative;/);

    const narrowBlocks = extractContainerBlocks(
      css,
      '@container (max-width: 660px)',
    );
    const baseCss = blankBlocks(css, narrowBlocks);
    expect(baseCss).toMatch(
      /\.filterInput\s*\{[^}]*min-width:\s*[1-9][\d.]*[a-z%]+;/,
    );

    for (const { name, narrowRule, baseRule } of narrowOverrides) {
      const blockStart = narrowBlockStart(narrowBlocks, narrowRule);
      const baseStart = lastRuleStart(baseCss, baseRule);
      expect(baseStart).toBeGreaterThan(-1);
      expect({ name, ordered: blockStart > baseStart }).toEqual({
        name,
        ordered: true,
      });
    }
  });

  it('guards visible keyboard focus rings and badge/size non-wrapping', () => {
    const focusSelectors = Array.from(
      css.matchAll(/([^{}]+)\{[^{}]*outline:\s*2px solid var\(--ring\);/g),
      ([, selectors]) => selectors.trim().split(/\s*,\s*/),
    ).flat();
    for (const selector of [
      '.filterInput:focus-visible',
      '.filters select:focus-visible',
      '.rowSelectButton:focus-visible',
      '.sessionLink:focus-visible',
    ]) {
      expect(focusSelectors).toContain(selector);
    }
    expect(css).toMatch(
      /\.archiveBadge \{[^}]*flex-shrink: 0;[^}]*white-space: nowrap;/,
    );
    expect(css).toMatch(
      /\.rowSize \{[^}]*flex-shrink: 0;[^}]*white-space: nowrap;/,
    );
  });
});
