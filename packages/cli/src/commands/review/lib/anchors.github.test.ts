/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { validateGitHubAnchors } from './anchors.js';

const MULTI_DIFF = [
  'diff --git a/multi.ts b/multi.ts',
  'index 1111111..2222222 100644',
  '--- a/multi.ts',
  '+++ b/multi.ts',
  '@@ -1,3 +1,4 @@',
  ' a',
  '+x',
  ' b',
  ' c',
  '@@ -20,0 +22,2 @@',
  '+y',
  '+z',
  'diff --git a/gone.ts b/gone.ts',
  'index 3333333..4444444 100644',
  '--- a/gone.ts',
  '+++ b/gone.ts',
  '@@ -3,2 +2,0 @@',
  '-p',
  '-q',
  '',
].join('\n');

describe('validateGitHubAnchors — GitHub 422 recovery classifier', () => {
  const counts = { changed_files: 2, additions: 3, deletions: 2 };

  it('classifies RIGHT, LEFT, multi-line ranges, and absent files when complete', () => {
    expect(
      validateGitHubAnchors(
        MULTI_DIFF,
        [
          { path: 'multi.ts', line: 23, startLine: 22, side: 'RIGHT' },
          { path: 'multi.ts', line: 22, startLine: 4, side: 'RIGHT' },
          { path: 'multi.ts', line: 10, side: 'RIGHT' },
          { path: 'gone.ts', line: 2, side: 'RIGHT' },
          { path: 'gone.ts', line: 4, side: 'LEFT' },
          { path: 'gone.ts', line: 5, side: 'LEFT' },
          { path: 'absent.ts', line: 22 },
        ],
        counts,
      ),
    ).toEqual([
      'valid',
      'invalid',
      'invalid',
      'invalid',
      'valid',
      'invalid',
      'invalid',
    ]);
  });

  it('still classifies files present with complete hunks without whole-diff counts (salvage / truncated PR)', () => {
    expect(
      validateGitHubAnchors(MULTI_DIFF, [
        { path: 'multi.ts', line: 22, side: 'RIGHT' },
        { path: 'multi.ts', line: 10, side: 'RIGHT' },
        { path: 'absent.ts', line: 22, side: 'RIGHT' },
      ]),
    ).toEqual(['valid', 'invalid', 'unknown']);
  });

  it('keeps an unseen line unknown when supplied counts prove the diff lost lines', () => {
    // Truncation immediately after a complete hunk: multi.ts keeps one
    // self-consistent hunk while the hunk owning new-side lines 22-23 is gone,
    // so line 22 is a real GitHub anchor the fetched text can no longer see.
    const cutAfterHunk = MULTI_DIFF.slice(
      0,
      MULTI_DIFF.indexOf('@@ -20,0 +22,2 @@'),
    );
    expect(
      validateGitHubAnchors(
        cutAfterHunk,
        [{ path: 'multi.ts', line: 22, side: 'RIGHT' }],
        counts,
      ),
    ).toEqual(['unknown']);

    // Truncation before the first hunk: the section header survives, so the
    // file parses with zero hunks and `every` passes it vacuously.
    const cutBeforeHunk = MULTI_DIFF.slice(
      0,
      MULTI_DIFF.indexOf('@@ -1,3 +1,4 @@'),
    );
    expect(
      validateGitHubAnchors(
        cutBeforeHunk,
        [{ path: 'multi.ts', line: 2, side: 'RIGHT' }],
        { changed_files: 1, additions: 3, deletions: 0 },
      ),
    ).toEqual(['unknown']);

    // Both files present and every parsed hunk self-consistent, so only the
    // unreconciled addition total says two added lines never arrived. The same
    // anchor is `invalid` under reconciling counts in the first case above.
    expect(
      validateGitHubAnchors(
        MULTI_DIFF,
        [{ path: 'multi.ts', line: 10, side: 'RIGHT' }],
        { changed_files: 2, additions: 5, deletions: 2 },
      ),
    ).toEqual(['unknown']);
  });

  it('ignores git no-final-newline metadata when checking hunk completeness', () => {
    const diff = [
      'diff --git a/source.ts b/source.ts',
      '--- a/source.ts',
      '+++ b/source.ts',
      '@@ -14 +14 @@',
      '-old',
      '\\ No newline at end of file',
      '+new',
      '\\ No newline at end of file',
    ].join('\n');
    expect(
      validateGitHubAnchors(
        diff,
        [
          { path: 'source.ts', line: 14, side: 'RIGHT' },
          { path: 'source.ts', line: 99, side: 'RIGHT' },
        ],
        { changed_files: 1, additions: 1, deletions: 1 },
      ),
    ).toEqual(['valid', 'invalid']);
  });

  it('returns unknown for incomplete hunks, malformed sides, or duplicate file paths', () => {
    const truncatedHunk = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -10,3 +10,3 @@',
      '-old',
      '+new',
    ].join('\n');
    expect(
      validateGitHubAnchors(truncatedHunk, [{ path: 'a.ts', line: 99 }]),
    ).toEqual(['unknown']);

    expect(
      validateGitHubAnchors(
        MULTI_DIFF,
        [{ path: 'multi.ts', line: 22, side: 'UP' }],
        counts,
      ),
    ).toEqual(['unknown']);

    const oneFile = MULTI_DIFF.slice(
      0,
      MULTI_DIFF.indexOf('diff --git a/gone'),
    );
    expect(
      validateGitHubAnchors(
        oneFile + oneFile,
        [{ path: 'multi.ts', line: 22 }],
        { changed_files: 2, additions: 6, deletions: 0 },
      ),
    ).toEqual(['unknown']);
  });
});
