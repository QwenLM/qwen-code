/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { buildTeamAutoMemoryIndex } from './indexer.js';
import { MAX_INDEX_LINE_CHARS, parseIndexEntry } from './index-budget.js';

const description = 'h'.repeat(24);

function topic(relativePath: string, title: string) {
  return {
    scope: 'team' as const,
    type: 'reference' as const,
    relativePath,
    filePath: `/tmp/${relativePath}`,
    filename: relativePath,
    title,
    description,
    category: 'uncategorized' as const,
    keywords: [],
    usageScenarios: [],
    body: '',
    mtimeMs: 0,
  };
}

it.each([
  {
    paths: ['b.md', 'cccccccccc.md', 'dddddddddd.md'],
    expected: 'b.md, cccccccccc.md',
  },
  {
    paths: ['bbbbbbbbbbbbbbbb.md', 'c.md'],
    expected: 'bbbbbbbbbbbbbbbb.md, c.md',
  },
  {
    // The earlier path fits only if we evict the already visible c.md.
    paths: ['bbbbbbbbbbbbbbbbbbbbbbbb.md', 'c.md'],
    expected: 'c.md',
  },
])(
  'reuses title slack without losing links or reordering $paths',
  ({ paths, expected }) => {
    const firstWord = 'A'.repeat(75);
    const title = firstWord + ' ' + 'B'.repeat(44);
    const docs = [
      topic('a.md', title),
      ...paths.map((path) => topic(path, 'Secondary')),
    ];
    const line = buildTeamAutoMemoryIndex(docs, [], [], 'fit').trimEnd();
    expect(line.length).toBeLessThanOrEqual(MAX_INDEX_LINE_CHARS);
    expect(parseIndexEntry(line)).toEqual({
      link: `- [${firstWord}…](a.md)`,
      description,
      suffix: ` (also: ${expected})`,
    });
    expect(buildTeamAutoMemoryIndex(docs)).toContain(`[${title}](a.md)`);
  },
);
