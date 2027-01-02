/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTeamAutoMemoryIndex } from './indexer.js';

// Extract the comma-joined paths from a "(also: p1, p2)" suffix. Encoded paths
// contain no raw ", " so the join separator is unambiguous.
function alsoTargets(line: string): string[] {
  const m = line.match(/\(also: ([^)]*)\)/);
  if (!m) throw new Error(`no (also: …) suffix in: ${JSON.stringify(line)}`);
  return m[1].split(', ');
}

describe('team index grouping by description', () => {
  const doc = (relativePath: string, description: string) => ({
    scope: 'team' as const,
    type: 'reference' as const,
    relativePath,
    filePath: `/tmp/${relativePath}`,
    filename: path.basename(relativePath),
    title: 'Topic — title',
    description,
    category: 'uncategorized' as const,
    keywords: [],
    usageScenarios: [],
    body: '',
    mtimeMs: 0,
  });
  const entryCount = (...descriptions: string[]) =>
    buildTeamAutoMemoryIndex(
      descriptions.map((description, i) => doc(`notes/${i}.md`, description)),
    )
      .split('\n')
      .filter((line) => line.startsWith('- ')).length;

  // A few marks of each kind the class covers, written out here rather than
  // read from the class, so that narrowing the class fails its rows; one from
  // outside the basic multilingual plane; then runs, with and without spaces
  // between the marks.
  const marks = [
    '.,;:!?)]}\'"`',
    '。，、；：！？）］｝」』】…．｡”’》〉',
    '（「“‘-—_»〙〕｠/@#',
    '～⋯',
    '𑁇',
  ].flatMap((marks) => [...marks]);
  it.each([
    ...marks,
    '。。',
    '。）',
    '。！？',
    '.。',
    '。 ',
    ' 。',
    '。 ！',
    '. .',
  ])('groups descriptions that differ only by a trailing %j', (mark) => {
    const index = buildTeamAutoMemoryIndex([
      doc('notes/a.md', `部署前检查清单${mark}`),
      doc('notes/b.md', '部署前检查清单'),
    ]);
    const entries = index.split('\n').filter((line) => line.startsWith('- '));

    expect(entries).toHaveLength(1);
    expect(alsoTargets(entries[0])).toEqual(['notes/b.md']);
  });

  // What the class leaves alone, so that widening it to a block of letters
  // fails its row.
  it.each(['A', 'Ａ', '单', '0', '✅', '$'])(
    'keeps descriptions apart that differ only by a trailing %j',
    (last) => {
      expect(entryCount(`部署前检查清单${last}`, '部署前检查清单')).toBe(2);
    },
  );

  it('keeps descriptions apart that differ only by a leading mark', () => {
    expect(entryCount('。部署前检查清单', '部署前检查清单')).toBe(2);
  });

  it('keeps descriptions apart when the words differ', () => {
    expect(entryCount('部署前检查清单。', '部署前检查事项')).toBe(2);
  });

  it('keeps descriptions apart when nothing but marks remains', () => {
    // Nothing is left to group by, so each is keyed by its own path.
    expect(entryCount('。', '。')).toBe(2);
    expect(entryCount('。', '.')).toBe(2);
  });

  it('is not slowed by a long run of marks inside a description', () => {
    // An end-anchored class run backtracks quadratically on this input:
    // half a minute for this run when measured, against the 2 s limit below.
    expect(entryCount(`${'。'.repeat(50_000)}清单`, '清单')).toBe(2);
  }, 2_000);
});
