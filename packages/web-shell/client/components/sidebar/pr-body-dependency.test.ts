import { describe, expect, it } from 'vitest';
import { prBodyDependencyCandidate } from './pr-body-dependency';

const candidate = (body: string, child = 42) =>
  prBodyDependencyCandidate(body, 'Org/Repo', child);

describe('prBodyDependencyCandidate', () => {
  it.each([
    'Depends on #12',
    '- stacked ON: Org/repo#12',
    '1. Depends on: https://github.com/org/Repo/pull/12',
    'Summary\r\nStacked on #12\r\nDepends on: ORG/REPO#12',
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

  it('keeps siblings targeting main independent of each other', () => {
    expect([42, 43].map((child) => candidate('Depends on #12', child))).toEqual(
      [12, 12],
    );
  });
});
