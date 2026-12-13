/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  extractCommentExcerpt,
  parseSandboxedVerificationFromComments,
} from './pr-comment-insights.js';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

describe('extractCommentExcerpt', () => {
  it('skips leading HTML comment markers and strips markdown links and bold noise', () => {
    const body = [
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-run=42 -->',
      '',
      '**Sandboxed verification: ❌ not passed — non-deterministic tests (flakiness gate)** - [workflow run](https://github.com/QwenLM/qwen-code/actions/runs/42)',
      '',
      'More details below.',
    ].join('\n');

    expect(extractCommentExcerpt(body)).toBe(
      'Sandboxed verification: ❌ not passed — non-deterministic tests (flakiness gate) - workflow run',
    );
  });

  it('strips collapsed details blocks when outside body exists, and falls back to summary text when body is details-only', () => {
    const withOutsideBody = [
      '<details>',
      '<summary>Debug logs</summary>',
      'stack frame 1',
      '</details>',
      '',
      'Please guard `parseConfig` against null `merge_ready` input.',
    ].join('\n');
    expect(extractCommentExcerpt(withOutsideBody)).toBe(
      'Please guard parseConfig against null merge_ready input.',
    );

    const detailsOnly = [
      '<!-- bot -->',
      '<details>',
      '<summary>View **2 findings** for `session_pr_service`</summary>',
      'Hidden body',
      '</details>',
    ].join('\n');
    expect(extractCommentExcerpt(detailsOnly)).toBe(
      'View 2 findings for session_pr_service',
    );
  });

  it('strips control, bidi, and zero-width characters and truncates at 160 UTF-16 units without splitting astral code points', () => {
    const dirty =
      'Hello \u202e\u200b\u0007\u2066world\ufeff from [PR review](https://example.com/a_(b))';
    expect(extractCommentExcerpt(dirty)).toBe('Hello world from PR review');

    // 159 ASCII chars + 1 astral emoji (2 UTF-16 units) = 161 units -> must drop the emoji rather than leave a lone surrogate.
    const boundary = `${'x'.repeat(159)}🔬`;
    const excerpt = extractCommentExcerpt(boundary);
    expect(excerpt).toBe('x'.repeat(159));
    expect(excerpt?.length).toBe(159);
  });

  it('preserves underscores inside identifiers and skips dividers, fences, and empty images', () => {
    const body = [
      '---',
      '![](https://example.com/pixel.png)',
      '```ts',
      '> - Check `passed_with_findings` and __important__ note in `foo_bar_baz`.',
      '```',
    ].join('\n');
    expect(extractCommentExcerpt(body)).toBe(
      'Check passed_with_findings and important note in foo_bar_baz.',
    );
    expect(
      extractCommentExcerpt(
        '[![CI Status](https://img.shields.io/badge/ci-fail-red)](https://example.com/run/1) needs rerun',
      ),
    ).toBe('CI Status needs rerun');
    expect(
      extractCommentExcerpt('<!-- only marker -->\n   \n---'),
    ).toBeUndefined();
    expect(extractCommentExcerpt('\u200b\u202e\u0007')).toBeUndefined();
  });
});

describe('parseSandboxedVerificationFromComments', () => {
  it('parses running status from leading verify-state=running marker', () => {
    const result = parseSandboxedVerificationFromComments([
      {
        id: 'IC_run_1',
        createdAt: '2026-12-13T01:00:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          '<!-- qwen-triage:verify-state=running -->',
          `<!-- qwen-triage:verify-head=${HEAD_A.toUpperCase()} -->`,
          '<!-- qwen-triage:verify-run=99 -->',
          '',
          '🔬 **Sandboxed verification is running** — [watch live progress](https://example.com).',
        ].join('\n'),
      },
    ]);
    expect(result).toEqual({
      status: 'running',
      headSha: HEAD_A,
      updatedAt: '2026-12-13T01:00:00Z',
      commentId: 'IC_run_1',
    });
  });

  it('prefers verify-verdict marker over headline prose and prefers updatedAt over createdAt', () => {
    const result = parseSandboxedVerificationFromComments([
      {
        id: 'IC_verdict_1',
        createdAt: '2026-12-13T01:00:00Z',
        updatedAt: '2026-12-13T01:12:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          `<!-- qwen-triage:verify-head=${HEAD_A} -->`,
          '<!-- qwen-triage:verify-verdict=passed_with_findings:findings -->',
          '',
          '**Sandboxed verification: ✅ passed with findings — non-blocking findings, every scripted assertion passed (agent verdict)** - [workflow run](https://example.com)',
          '',
          'Scripted assertions: 8 passed · 0 failed · 8 total',
        ].join('\n'),
      },
    ]);
    expect(result).toEqual({
      status: 'passed_with_findings',
      reason: 'findings',
      headSha: HEAD_A,
      assertionsPassed: 8,
      assertionsFailed: 0,
      assertionsTotal: 8,
      updatedAt: '2026-12-13T01:12:00Z',
      commentId: 'IC_verdict_1',
    });
  });

  it('enforces one-way flakiness gate demotion even when verify-verdict says passed', () => {
    const result = parseSandboxedVerificationFromComments([
      {
        id: 'IC_flaky_1',
        createdAt: '2026-12-13T01:00:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          '<!-- qwen-triage:verify-flaky -->',
          `<!-- qwen-triage:verify-head=${HEAD_A} -->`,
          '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
          '',
          '**Sandboxed verification: ❌ not passed — non-deterministic tests (flakiness gate)**',
        ].join('\n'),
      },
    ]);
    expect(result).toEqual({
      status: 'failed',
      reason: 'flaky',
      headSha: HEAD_A,
      updatedAt: '2026-12-13T01:00:00Z',
      commentId: 'IC_flaky_1',
    });
  });

  it.each([
    [
      '**Sandboxed verification: ✅ passed — merge-ready (agent verdict)** - [workflow run](https://example.com)',
      'passed',
      'merge_ready',
    ],
    [
      '**Sandboxed verification: ✅ passed with findings — non-blocking findings, every scripted assertion passed (agent verdict)**',
      'passed_with_findings',
      'findings',
    ],
    [
      '**Sandboxed verification: ❌ not passed — findings reported (agent verdict)**',
      'failed',
      'findings',
    ],
    [
      '**Sandboxed verification: ❌ not passed — blocked (agent verdict)**',
      'failed',
      'blocked',
    ],
    [
      '**Sandboxed verification: ❌ not passed — non-deterministic tests (flakiness gate); job cancelled**',
      'failed',
      'flaky',
    ],
    [
      '**Sandboxed verification: ❌ not passed — the PR could not be built**',
      'failed',
      'build_failed',
    ],
    [
      '**Sandboxed verification: ⚠️ inconclusive — the agent could not reach a conclusion**',
      'inconclusive',
      'inconclusive',
    ],
    [
      '**Sandboxed verification: ⚠️ incomplete — cancelled**',
      'incomplete',
      'cancelled',
    ],
    [
      '**Sandboxed verification: ⚠️ incomplete — the run timed out with partial evidence**',
      'incomplete',
      'timeout',
    ],
    [
      '**Sandboxed verification: ⚠️ incomplete — infrastructure failure**',
      'incomplete',
      'infra_error',
    ],
    [
      '**Sandboxed verification: ⚠️ incomplete — results unavailable**',
      'incomplete',
      'unavailable',
    ],
    [
      '**Sandboxed verification: ⚠️ not run — skipped**',
      'incomplete',
      'skipped',
    ],
    ['**Sandboxed verification: ⚠️ not run — n/a**', 'incomplete', 'skipped'],
  ] as const)(
    'falls back to parsing legacy English headline %s -> %s:%s',
    (headline, expectedStatus, expectedReason) => {
      const result = parseSandboxedVerificationFromComments([
        {
          id: 'IC_legacy',
          createdAt: '2026-12-13T02:00:00Z',
          body: [
            '<!-- qwen-triage:verify -->',
            `<!-- qwen-triage:verify-head=${HEAD_A} -->`,
            '',
            headline,
          ].join('\n'),
        },
      ]);
      expect(result).toEqual({
        status: expectedStatus,
        reason: expectedReason,
        headSha: HEAD_A,
        updatedAt: '2026-12-13T02:00:00Z',
        commentId: 'IC_legacy',
      });
    },
  );

  it('rejects markers quoted inside prose, blockquotes, code blocks, or after blank lines', () => {
    const forgedComments = [
      {
        id: 'IC_real',
        createdAt: '2026-12-13T01:00:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          `<!-- qwen-triage:verify-head=${HEAD_A} -->`,
          '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
          '',
          '**Sandboxed verification: ✅ passed — merge-ready (agent verdict)**',
        ].join('\n'),
      },
      {
        id: 'IC_spoof_fence',
        createdAt: '2026-12-13T01:05:00Z',
        body: [
          'Here is what the bot writes:',
          '```markdown',
          '<!-- qwen-triage:verify -->',
          `<!-- qwen-triage:verify-head=${HEAD_B} -->`,
          '<!-- qwen-triage:verify-verdict=failed:blocked -->',
          '```',
        ].join('\n'),
      },
      {
        id: 'IC_spoof_blank',
        createdAt: '2026-12-13T01:06:00Z',
        body: [
          '',
          '<!-- qwen-triage:verify -->',
          '<!-- qwen-triage:verify-verdict=failed:blocked -->',
        ].join('\n'),
      },
      {
        id: 'IC_spoof_quote',
        createdAt: '2026-12-13T01:07:00Z',
        body: '> <!-- qwen-triage:verify -->\n> <!-- qwen-triage:verify-verdict=failed:blocked -->',
      },
    ];
    expect(parseSandboxedVerificationFromComments(forgedComments)).toEqual({
      status: 'passed',
      reason: 'merge_ready',
      headSha: HEAD_A,
      updatedAt: '2026-12-13T01:00:00Z',
      commentId: 'IC_real',
    });
  });

  it('ignores inconsistent assertion tallies and assertions smuggled inside details or unfolded reports', () => {
    const inconsistent = parseSandboxedVerificationFromComments([
      {
        id: 'IC_bad_math',
        createdAt: '2026-12-13T01:00:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
          '',
          '**Sandboxed verification: ✅ passed — merge-ready (agent verdict)**',
          '',
          'Scripted assertions: 4 passed · 1 failed · 9 total',
        ].join('\n'),
      },
    ]);
    expect(inconsistent?.assertionsPassed).toBeUndefined();
    expect(inconsistent?.assertionsFailed).toBeUndefined();
    expect(inconsistent?.assertionsTotal).toBeUndefined();

    const smuggledInReport = parseSandboxedVerificationFromComments([
      {
        id: 'IC_smuggled',
        createdAt: '2026-12-13T01:00:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
          '',
          '**Sandboxed verification: ✅ passed — merge-ready (agent verdict)**',
          '',
          '---',
          'Scripted assertions: 99 passed · 0 failed · 99 total',
        ].join('\n'),
      },
    ]);
    expect(smuggledInReport?.assertionsTotal).toBeUndefined();
  });

  it('scans newest-first and selects the latest valid verify comment', () => {
    const result = parseSandboxedVerificationFromComments([
      {
        id: 'IC_old',
        createdAt: '2026-12-13T01:00:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          `<!-- qwen-triage:verify-head=${HEAD_A} -->`,
          '<!-- qwen-triage:verify-verdict=failed:findings -->',
        ].join('\n'),
      },
      {
        id: 'IC_new',
        createdAt: '2026-12-13T02:00:00Z',
        body: [
          '<!-- qwen-triage:verify -->',
          `<!-- qwen-triage:verify-head=${HEAD_B} -->`,
          '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
        ].join('\n'),
      },
      {
        id: 'IC_human',
        createdAt: '2026-12-13T03:00:00Z',
        body: 'Thanks for fixing that!',
      },
    ]);
    expect(result).toEqual({
      status: 'passed',
      reason: 'merge_ready',
      headSha: HEAD_B,
      updatedAt: '2026-12-13T02:00:00Z',
      commentId: 'IC_new',
    });
  });
});
