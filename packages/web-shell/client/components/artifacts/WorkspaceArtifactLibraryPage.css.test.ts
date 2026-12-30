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

function extractContainerBlocks(source: string, query: string): string[] {
  const blocks: string[] = [];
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
    blocks.push(source.slice(open + 1, end));
    cursor = end + 1;
  }
  return blocks;
}

describe('WorkspaceArtifactLibraryPage responsive and accessibility stylesheet rules', () => {
  it('declares an inline-size query container and narrow-layout collapse rules in winning cascade order', () => {
    expect(css).toMatch(/\.container \{[^}]*container-type: inline-size;/);
    expect(css).toMatch(/\.detailPane \{[^}]*position: relative;/);

    const narrowBlocks = extractContainerBlocks(
      css,
      '@container (max-width: 660px)',
    );
    expect(narrowBlocks.length).toBeGreaterThanOrEqual(4);
    const narrowCss = narrowBlocks.join('\n');

    expect(narrowCss).toMatch(/\.toolbarControls \{[^}]*width: 100%;/);
    expect(narrowCss).toMatch(
      /\.filters \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/,
    );
    expect(narrowCss).toMatch(
      /\.body \{[^}]*grid-template-columns: minmax\(0, 1fr\);[^}]*flex: 0 0 auto;[^}]*min-height: auto;/,
    );
    expect(narrowCss).toMatch(
      /\.listPane \{[^}]*max-height: clamp\(220px, 42dvh, 420px\);[^}]*overflow-y: auto;/,
    );
    expect(narrowCss).toMatch(
      /\.detailPane \{[^}]*height: clamp\(360px, 65dvh, 640px\);[^}]*overflow-y: auto;/,
    );
    expect(narrowCss).toMatch(
      /\.sessionLink > span:first-child \{[^}]*white-space: normal;/,
    );

    const listPaneBase = css.indexOf('.listPane {');
    const detailPaneBase = css.indexOf('.detailPane {');
    const listPaneOverride = css.indexOf(
      '.listPane {\n    max-height: clamp(220px, 42dvh, 420px);',
    );
    const detailPaneOverride = css.indexOf(
      '.detailPane {\n    height: clamp(360px, 65dvh, 640px);',
    );
    expect(listPaneBase).toBeGreaterThan(-1);
    expect(detailPaneBase).toBeGreaterThan(-1);
    expect(listPaneOverride).toBeGreaterThan(listPaneBase);
    expect(detailPaneOverride).toBeGreaterThan(detailPaneBase);

    const sessionLinkBase = css.indexOf('.sessionLink > span:first-child {');
    const sessionLinkOverride = css.indexOf(
      '.sessionLink > span:first-child {\n    white-space: normal;',
    );
    expect(sessionLinkBase).toBeGreaterThan(-1);
    expect(sessionLinkOverride).toBeGreaterThan(sessionLinkBase);
  });

  it('guards visible keyboard focus rings and badge/size non-wrapping', () => {
    expect(css).toMatch(
      /\.filterInput:focus-visible,\s*\.filters select:focus-visible,\s*\.rowSelectButton:focus-visible,\s*\.sessionLink:focus-visible \{[^}]*outline: 2px solid var\(--ring\);/,
    );
    expect(css).toMatch(
      /\.archiveBadge \{[^}]*flex-shrink: 0;[^}]*white-space: nowrap;/,
    );
    expect(css).toMatch(
      /\.rowSize \{[^}]*flex-shrink: 0;[^}]*white-space: nowrap;/,
    );
  });
});
