/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { prBodyDependencyCandidate } from './pr-body-dependency';

const candidate = (body: string, child = 42) =>
  prBodyDependencyCandidate(body, 'Org/Repo', child);

describe('prBodyDependencyCandidate', () => {
  it.each([
    'Depends on #12',
    'Depends on #12.',
    'Depends on org/repo#12. Wait for the base to land.',
    '**Stacked on #12. Merge that PR first.** Also mentions #89.',
    '**Depends on #12.**',
    '**Draft, stacked on #12.** Wait.',
    '**Depends on #12.** Wait.',
    '__Stacked on #12__',
    'Depends on #12. __Order: #3 → #12 → this PR.__',
    'Stacked on #12. Merge order: #3 -> #12 -> this PR.',
    'Depends on #12. Merge order: #3 → #12 → this PR.',
    'Depends on #12. **Merge order: #3 → #12 → this PR.**',
    'Depends on #12. **Merge order: #3 → #12 → this PR**',
    'Depends on #12. Stacked — merge order: #3 → #12 → R7.1 (this PR).',
    'Depends on #12\nOrder: #3 → #12 → this PR. Merge order: #3 → #12 → this PR.',
    '**Depends on:** #12',
    '**Depends on**: #12',
    '**Depends on:** **#12**',
    '**Depends on:**#12',
    '**Depends on** #12',
    '**Draft, stacked on** #12',
    'Depends on: **#12**',
    'Depends on **#12**',
    'Depends on **#12.**',
    'Depends on __#12__',
    'Depends on\n#12',
    'Depends on\n**#12**',
    '**Depends on**\n#12',
    'Depends on #12. The retry logic depends on the new cache flag.',
    'Depends on #12.\nWait. The retry logic depends on the new cache flag.',
    'Depends on #12.\nWait. Merge order: #3 -> #12 -> this PR.',
    'Depends on #12\nand the new cache flag.',
    'Depends on #12\nthen run tests for #8.',
    'Depends on #12\nNext steps for #8.',
    'Depends on #12\nAlso see #8 for context.',
    'Depends on #12\nFollowed by a fix for #8.',
    'Depends on #12\n\n- #8',
    'Depends on #12\n- See #8 for context.',
    'Depends on #12\n**and the new cache flag.**',
    'Depends on #12\n**See #8 for context.**',
    'Depends on #12\n**Note: #8 is unrelated work.**',
    `${'*'.repeat(1000)}Depends on #12${'*'.repeat(1000)}`,
    'Depends on #12\nOrder: #3 → #12 → this PR. The retry logic depends on the new cache flag.',
    'Depends on #12\nThen merge order: #3 -> #13 -> this PR.',
    'Depends on #12. **Merge order:** #3 → #12 → this PR.',
    'Depends on #12. **Merge order**: #3 → #12 → this PR.',
    'Depends on #12. **Order:** #3 → #12 → this PR.',
    'Depends on #12. **Order**: #3 → #12 → this PR.',
    'Merge order: #3 → #12 → #42 (this PR)',
    'Merge order: #3 → #12 → PR 42 (this PR)',
    'Merge order: **#12** -> this PR.',
    '**Merge order:** __#12__ → this PR.',
    'Depends on #12. Order: **#3** -> #12 -> this PR.',
    'Depends on #12. Merge order: **#12** -> **#42**.',
    'Merge order: **#12** → **#42.**',
    'Depends on #12. Order: #12 -> **this PR.** Wait.',
    'Depends on #12\nOrder: **#12** -> **this PR**.',
    'Depends on #12\nExample: `Wait. Stacked on #8.`',
    'Depends on #12\n[Example. Order: #8 -> this PR.](https://example.com)',
    'Depends on #12\n[Stacked on #8](https://github.com/org/repo/pull/8)',
    'Depends on #12\n[See #8 for context](https://github.com/org/repo/pull/8)',
    'Depends on #12\nSee [and #8](https://github.com/org/repo/pull/8)',
    'Depends on #12\n\n- [and #8](https://github.com/org/repo/pull/8)',
    'Depends on #12\n[and the docs](https://example.com)',
    'Depends on #12\n[and the docs](https://example.com "issue #8")',
    'Depends on #12\nand [the docs](https://example.com/#8)',
    'Depends on #12\n![and #8](https://example.com/icon.png)',
    'Depends on #12\nand ![#8](https://example.com/icon.png)',
    'Depends on #12\nand `#8`',
    'Depends on #12\nand [the base](https://github.com/org/repo/pull/0)',
    'Depends on #12\nand [the base][missing]',
    'Depends on #12\nand [the base][r]\n\n[r]: https://example.com\n[r]: https://github.com/org/repo/pull/8',
    'Depends on #12\nand [the base][r]\n\n> [r]: https://example.com\n\n[r]: https://github.com/org/repo/pull/8',
    'Depends on #12\n\n> Depends on #8\n\n- Parent\n  - Stacked on #8',
    '<details>\n\nDepends on #12\n\n</details>',
    '<div>\n\nDepends on #12\n\n</div>',
    '`a\nDepends on #99\nb`\nmiddle\n`c\nDepends on #98\nd`\nDepends on #12',
    '**Draft, stacked on #12. Do not merge first.** Order: #3 → #12 → this PR.',
    '**Stacked — merge order: #3 → #12 → R7.1 (this PR). Wait.** Compare #3.',
    'Merge order: #3 -> #12 -> #42.',
    'Merge order: #3 → #12 → this PR\nDepends on #12.',
    'Depends on #12\nOrder: #3 → #12 → this PR.',
    'Depends on #12\nPlease merge the branches in order: #3 first.',
    'Depends on #12\nSort order: ascending by priority.',
    'Depends on #12\n- In order: schema',
    'Depends on #12\nSequence (in order: first, second).',
    'Depends on #12\n**Order: #3 → #12 → this PR.** Wait.',
    'Depends on #12. **Order: #3 → #12 → this PR.** Wait.',
    'Depends on #12\nOrder: #3 → #12 → this PR**. Wait.',
    '- stacked ON: Org/repo#12',
    '1. Depends on: https://github.com/org/Repo/pull/12',
    'Summary\r\nStacked on #12\r\nDepends on: ORG/REPO#12',
    'Summary  \nDepends on #12',
    'Summary\\\nDepends on #12',
    'Depends on #12\\\nDetails',
    '```\nDepends on #99\n```\nDepends on #12',
    '> Stacked on #99\n\nDepends on #12',
  ])('finds a unique base-repository reference in %s', (body) => {
    expect(candidate(body)).toBe(12);
  });

  it.each([
    '',
    'Related #12; this depends on #13',
    '> Depends on #12',
    '> Example\nDepends on #12',
    '    Depends on #12',
    '~~~md\nStacked on #12\n~~~',
    '````md\n```\nDepends on #12',
    '`Depends on #12`',
    '`example\nDepends on #12\nend`',
    '<!--\nDepends on #12\n-->',
    '<pre>\nDepends on #12\n</pre>',
    'Depends on [#12](https://github.com/org/repo/pull/13)',
    'Depends on &#35;12',
    'Depends on #12; run this command',
    'Depends on #12, #13',
    'Depends on #12. Stacked on #13.',
    'Stacked on #12. Merge order: #3 -> #13 -> this PR.',
    'Depends on #12. Merge order: #3 -> #12.',
    'Depends on #12. **Merge order: malformed.**',
    'Depends on #12. Merge order: #3 -> #12 -> this PR. Merge order: #3 -> #13 -> this PR.',
    'Depends on #7\nand #8',
    'Depends on #7\nPR #8',
    'Depends on #7\n**PR #8**',
    'Depends on #7\nPR 8',
    'Depends on #7\nthen #8',
    'Depends on #7\nalso #8',
    'Depends on #7\nnext: **#8**',
    'Depends on #7\nfollowed by org/repo#8',
    'Depends on #7\n- #8',
    'Depends on #7\n1. #8',
    '- Depends on #7\n- **#8**',
    'Depends on #7\nand #8. Merge order: #7 -> this PR.',
    'Depends on #7\n**or #8**. Order: #7 -> this PR.',
    'Depends on #7.\nWait. Stacked on #8.',
    'Depends on #7.\nWait. **Depends on** fork/repo#8.',
    'Depends on #7.\nWait. Depends on #8. Order: #7 -> this PR.',
    'Depends on #7\n**and #8**',
    'Depends on #7\n_and #8_',
    'Depends on #7\n**and fork/repo#8**',
    'Depends on #7\n**#8**',
    'and #8\nDepends on #7',
    'Depends on #7\n, #8',
    'Depends on #7\n#8',
    'Depends on #7\nand org/repo#8',
    'Depends on #7\nand [#8](https://github.com/org/repo/pull/8)',
    'Depends on #7\nand [another PR](https://github.com/org/repo/pull/8)',
    'Depends on #7\nthen [#8](https://github.com/org/repo/pull/8)',
    'Depends on #7\n[and #8](https://github.com/org/repo/pull/8)',
    'Depends on #7\n[then #8](https://github.com/org/repo/pull/8)',
    'Depends on #7\n[#8](https://github.com/org/repo/pull/8)',
    'Depends on #7\n**[and #8](https://github.com/org/repo/pull/8)**',
    'Depends on #7\n[and #8][r]\n\n[r]: https://github.com/org/repo/pull/8',
    'Depends on #7\n- [and #8](https://github.com/org/repo/pull/8)',
    'Depends on #7\n1. [then #8](https://github.com/org/repo/pull/8)',
    'Depends on #7\n[**and** #8](https://example.com)',
    'Depends on #7\n[and](https://example.com) #8',
    'Depends on #7\n[then](https://example.com) [#8](https://example.com)',
    'Depends on #7\n[and &#35;8](https://example.com)',
    'Depends on #7\n[and another PR](https://github.com/org/repo/pull/8)',
    'Depends on #7\nand [the diff](https://github.com/org/repo/pull/8/files)',
    'Depends on #7\n[and](https://example.com) [the base](https://github.com/org/repo/pull/8)',
    'Depends on #7\nthen [another PR](https://github.com/org/repo/pull/8)',
    'Depends on #7\n<em>[and #8](https://github.com/org/repo/pull/8)</em>',
    'Depends on #7\n<em>and #8</em>',
    'Depends on #7\nand [another PR][r]\n\n[r]: https://github.com/org/repo/pull/8',
    'Depends on #7\nand [the base][r]\n\n> [r]: https://github.com/org/repo/pull/8',
    'Depends on #7\nand [the base][r]\n\n- [r]: https://github.com/org/repo/pull/8',
    'Depends on #7\nand [the base][r]\n\n1. [r]: https://github.com/org/repo/pull/8',
    'Depends on #7\nand [the base][r]\n\n> 1. > [r]: https://github.com/org/repo/pull/8',
    'Depends on #7\nand [the base][r]\n\n[r]: https://github.com/org/repo/pull/8\n[r]: https://example.com',
    '> [R]: https://github.com/org/repo/pull/8\n\nDepends on #7\nand [the base][r]\n\n[r]: https://example.com',
    'Depends on #7\n[the\nbase](https://example.com)\nand #8',
    'Depends on #7\n<https://github.com/org/repo/pull/8>',
    '[Depends on #7](https://github.com/org/repo/pull/7)',
    '[Merge order: #7 -> this PR](https://example.com)',
    'Depends on #1`comment`2',
    'Depends on #7\nand https://github.com/org/repo/pull/8',
    'Depends on #7.\nWait. Merge order: #8 -> this PR.',
    'Depends on #7.\nWait. **Merge order**: #8 -> this PR.',
    'Depends on #7.\nWait. **Merge order:** #8 -> this PR.',
    'Depends on #7.\nWait. **Order:** #8 -> this PR.',
    'Depends on #7. Wait. Merge order: #8 -> this PR.',
    'Depends on **#12',
    'Depends on **org/repo#12',
    'Depends on __#12',
    'Depends on #12. **Merge order**: #3 → #13 → this PR.',
    'Depends on #12. **Merge order:** #3 → #13 → this PR.',
    'Depends on #12. **Order**: #3 → #13 → this PR.',
    'Depends on #12. **Merge order**: malformed.',
    'Depends on #12. **Order:** malformed.',
    'Order: #3 → #13 → this PR.\nDepends on #12.',
    'Merge order: #3 → #13 → this PR.\nDepends on #12.',
    '- Parent\n  - Depends on #12',
    '[see\nDepends on #12\n](https://example.com)',
    '[see\nDepends on #12\n][ref]\n\n[ref]: https://example.com',
    '![see\nDepends on #12\n](https://example.com/x.png)',
    '![see\nDepends on #12\n][img]\n\n[img]: https://example.com/x.png',
    'Text <!--\nDepends on #12\n--> end',
    '*use `code\nDepends on #12\nend` here*',
    'Merge order: #3 → https://github.com/org/repo/pull/12',
    'Merge order: #3 → https://github.com/fork/repo/pull/42',
    'Merge order: #3 → org/repo#12',
    'Merge order: #3 → fork/repo#42',
    'Merge order: #3 → #12 → #43 (this PR)',
    'Merge order: #3 → #12 → PR 43 (this PR)',
    '**Draft, stacked on #12. Wait.** Order: #3 → #13 → this PR.',
    'Order: #3 → #12 → this PR.',
    'Depends on #12.\nMerge order: #13 → this PR',
    'Depends on #12.3',
    '**Draft, stacked on fork/repo#12. Wait.**',
    '> **Draft, stacked on #12.**',
    '```\nMerge order: #12 → this PR\n```',
    'Prerequisites: #3, #12.',
    'Example merge order: #12 → this PR',
    '#3 → #12 → this PR',
    'Merge order: #3 → #12',
    'Merge order: #3 → #42 → #12',
    'Merge order: #3 → this PR → #12',
    'Merge order: #3 → #3 → this PR',
    'Merge order: fork/repo#3 → #12 → this PR',
    'Merge order: #3 or #12 → this PR',
    'Merge order: #12 → this PR\nMerge order: #13 → this PR',
    'Depends on #12  \nDepends on #13',
    'Depends on #12\\\nDepends on #13',
    'Depends on #12  \nDepends on #42',
    'Depends on #12  \nDepends on bad',
    'Depends on #12\n*Note\nDepends on #13\nend*',
    'Depends on #12\n**Note\nDepends on #13\nend**',
    '**Draft, stacked on #12. Wait.** **Order: #3 → #13 → this PR.**',
    '__Draft, stacked on #12. Wait.__ __Order: #3 → #13 → this PR.__',
    'Depends on #12\n__Stacked on #13__',
    'Depends on #12\nOrder: #3 → #13 → this PR.',
    'Depends on #12\nOrder: #3 → #12 → this PR. Depends on #13.',
    'Depends on #12\nWait, Order: #3 → #13 → this PR.',
    'Depends on #12\nWait, Order: #3 → #12 → this PR, Order: #3 → #13 → this PR.',
    'Depends on #12\nWait, Order: malformed.',
    'Depends on #12.\nWait, Order: #3 → #13 → this PR.',
    'Depends on #1*2',
    'Depends on **#1**2',
    'Depends on __org/repo#1__2',
    'Depends on #12_',
    'Depends on #12\nOrder: #3 → fork/repo#13 → this PR.',
    'Depends on #12\n\n__Stacked on #13__.',
    'Depends on #12\n\n_Stacked on #13_.',
    'Depends on #12\n\n___Stacked on #13___.',
    'Depends on #12\n\n__Order: #3 → #13 → this PR__.',
    'Depends on #12\n\n_Order: #3 → #13 → this PR_.',
    'Depends on #12. Wait, Order: #3 → #13 → this PR.',
    'Depends on org/repo_#12',
    'Depends on org/_repo#12',
    'Depends on org/__repo#12',
    'Depends on #12\nStacked on #13',
    'Depends on #13\nStacked on #12',
    'Depends on #12\nDepends on fork/repo#12',
    'Depends on org/other#12',
    'Stacked on https://github.com/fork/repo/pull/12',
    'Depends on https://github.com.example/org/repo/pull/12',
    'Depends on https://github.com/org/repo/issues/12',
    'Depends on #42',
    'Stacked on ORG/repo#42',
    'Depends on #0',
    'Depends on #9007199254740992',
  ])('does not offer a parent for %s', (body) => {
    expect(candidate(body)).toBeUndefined();
  });

  it('accepts repo-qualified and URL chain tails that name the current PR', () => {
    expect(
      candidate('Merge order: #3 → https://github.com/org/repo/pull/42'),
    ).toBe(3);
    expect(candidate('Merge order: #3 → org/repo#42')).toBe(3);
  });

  it('keeps siblings targeting main independent of each other', () => {
    expect([42, 43].map((child) => candidate('Depends on #12', child))).toEqual(
      [12, 12],
    );
  });

  it('does not backtrack on long emphasis runs in prose', () => {
    const measured = (
      body: string,
      expected: number | undefined,
      budget: number,
    ) => {
      const started = performance.now();
      const result = candidate(body);
      const elapsed = performance.now() - started;
      expect(result).toBe(expected);
      expect(elapsed).toBeLessThan(budget);
    };
    measured(`Depends on #12. ${'_'.repeat(10_000)}`, undefined, 1500);
    measured(`Depends on #12. __${'_'.repeat(10_000)}`, undefined, 1500);
    measured(`Depends on #12. Wait,${' '.repeat(10_000)}x`, 12, 1500);
    measured(`Depends on${' '.repeat(19_989)}x`, undefined, 250);
    measured(`**Depends on #12 ${'*'.repeat(60_000)}x`, undefined, 1500);
    measured(
      `Depends on ${'.'.repeat(2_000) + '*'.repeat(20_000)}x`,
      undefined,
      1500,
    );
    measured(`Depends on #12. ${'*'.repeat(60_000)}`, undefined, 1500);
    measured('*a*\n'.repeat(10_000), undefined, 8000);
    measured(
      `Depends on #12\nOrder: ${'.'.repeat(4_000) + '*'.repeat(40_000)}`,
      undefined,
      1500,
    );
  }, 20_000);

  it('bounds emphasis runs independently of the body length limit', () => {
    const limit = '*'.repeat(1024);
    expect(candidate(limit + 'Depends on #12' + limit)).toBe(12);
    for (const count of [1025, 8_000, 9_993]) {
      const body = `${'*'.repeat(count)}Depends on #12${'*'.repeat(count)}`;
      expect(body.length).toBeLessThanOrEqual(20_000);
      const started = performance.now();
      expect(candidate(body)).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(1000);
    }
    const alternating = `${'*a*'.repeat(6_666)}x`;
    const started = performance.now();
    expect(candidate(alternating)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('rejects oversized Markdown before parsing', () => {
    for (const count of [16_384, 32_761]) {
      const markers = '*'.repeat(count);
      expect(candidate(markers + 'Depends on #12' + markers)).toBeUndefined();
    }
    for (const length of [20_000, 32_000, 65_536]) {
      const brackets = `${'['.repeat(length / 2)}${']'.repeat(length / 2)}`;
      const bracketStart = performance.now();
      expect(candidate(brackets)).toBeUndefined();
      expect(performance.now() - bracketStart).toBeLessThan(1000);
    }
  });

  it('counts UTF-16 code units for the body length limit', () => {
    const body = 'Depends on #12\nx' + '😀'.repeat(9992);
    expect(body.length).toBe(20_000);
    expect(candidate(body)).toBe(12);
    expect(candidate(body + 'x')).toBeUndefined();
  });

  it('bounds total body length while preserving real long PR bodies', () => {
    const prefix = 'Depends on #12\n';
    const brackets = '['.repeat(2048) + ']'.repeat(2048);
    expect(candidate((prefix + brackets).padEnd(20_000, 'x'))).toBe(12);
    expect(candidate(prefix + brackets + ']')).toBeUndefined();
    expect(candidate(prefix + 'x'.repeat(20_000 - prefix.length))).toBe(12);
    expect(
      candidate(`${prefix}${'x'.repeat(20_000 - prefix.length + 1)}`),
    ).toBeUndefined();
    const fenced = (lines: number[]) =>
      `Depends on #12\n\n\`\`\`\n${lines
        .map((count) => '_'.repeat(count))
        .join('\n')}\n\`\`\``;
    expect(candidate(fenced([1000, 1000, 1000, 1000]))).toBe(12);
    expect(candidate(fenced([1000, 1000, 1000, 1000, 200]))).toBeUndefined();
  });
});
