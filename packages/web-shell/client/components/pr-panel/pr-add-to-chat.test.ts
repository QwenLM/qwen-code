/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  PR_CHAT_EXCERPT_MAX_CHARS,
  formatPrAutomationReportForChat,
  formatPrCommentForChat,
  formatPrFileForChat,
} from './pr-add-to-chat';

describe('formatPrCommentForChat', () => {
  it('formats a review thread comment with header, link, blockquote, and trailing blank line', () => {
    const text = formatPrCommentForChat({
      prNumber: 21419,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
      commentUrl:
        'https://github.com/QwenLM/qwen-code/pull/21419#discussion_r999',
      author: 'alice',
      kind: 'review_thread',
      path: 'packages/web-shell/client/App.tsx',
      line: 42,
      body: 'Please guard against empty cwd.\r\n\r\nSecond paragraph.',
    });

    expect(text).toBe(
      'PR #21419 — @alice (Review · packages/web-shell/client/App.tsx:42) — https://github.com/QwenLM/qwen-code/pull/21419#discussion_r999\n' +
        '> Please guard against empty cwd.\n' +
        '>\n' +
        '> Second paragraph.\n\n',
    );
  });

  it('falls back to prUrl when commentUrl is absent and avoids double @', () => {
    const text = formatPrCommentForChat({
      prNumber: 12,
      prUrl: 'https://github.com/org/repo/pull/12',
      author: '@bob',
      kind: 'review',
      state: 'CHANGES_REQUESTED',
      body: 'Needs tests.',
    });

    expect(text).toBe(
      'PR #12 — @bob (Review · CHANGES_REQUESTED) — https://github.com/org/repo/pull/12\n' +
        '> Needs tests.\n\n',
    );
  });

  it('formats pr_body and issue_comment kinds and omits line when null', () => {
    const description = formatPrCommentForChat({
      prNumber: 5,
      author: 'carol',
      kind: 'pr_body',
      body: 'Summary text',
    });
    expect(description).toBe(
      'PR #5 — @carol (Description)\n> Summary text\n\n',
    );

    const issueComment = formatPrCommentForChat({
      prNumber: 5,
      author: 'dave',
      kind: 'issue_comment',
      path: 'src/index.ts',
      line: null,
      body: '   ',
    });
    expect(issueComment).toBe('PR #5 — @dave (Comment · src/index.ts)\n\n');
  });

  it('caps long bodies at PR_CHAT_EXCERPT_MAX_CHARS with ellipsis without splitting surrogate pairs', () => {
    const prefix = 'a'.repeat(PR_CHAT_EXCERPT_MAX_CHARS - 2);
    const body = `${prefix}🚀tail-text`;
    const formatted = formatPrCommentForChat({
      prNumber: 9,
      author: 'eve',
      body,
    });
    const quoteLine = formatted.split('\n')[1]!;
    expect(quoteLine.startsWith('> ')).toBe(true);
    const excerpt = quoteLine.slice(2);
    expect(excerpt.length).toBeLessThanOrEqual(PR_CHAT_EXCERPT_MAX_CHARS);
    expect(excerpt.endsWith('…')).toBe(true);
    // High surrogate must never be orphaned before the ellipsis.
    const charBeforeEllipsis = excerpt.charCodeAt(excerpt.length - 2);
    expect(charBeforeEllipsis < 0xd800 || charBeforeEllipsis > 0xdbff).toBe(
      true,
    );
  });

  it('strips unsafe URLs, whitespace URLs, control chars, and header newlines', () => {
    const text = formatPrCommentForChat({
      prNumber: 1,
      author: 'alice\u0007\nforged',
      commentUrl: 'https://github.com/o/r/pull/1 extra',
      prUrl: 'https://github.com/o/r/pull/1',
      body: 'ok',
    });
    expect(text).toBe(
      'PR #1 — @alice forged — https://github.com/o/r/pull/1\n> ok\n\n',
    );

    const jsUrlText = formatPrCommentForChat({
      prNumber: 1,
      author: 'alice',
      commentUrl: 'javascript:alert(1)',
      body: 'ok',
    });
    expect(jsUrlText).toBe('PR #1 — @alice\n> ok\n\n');
  });
});

describe('formatPrAutomationReportForChat', () => {
  it('formats status, verdict, short headSha, stale flag, link, and summary', () => {
    const text = formatPrAutomationReportForChat({
      prNumber: 21419,
      prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
      url: 'https://github.com/QwenLM/qwen-code/pull/21419#issuecomment-555',
      name: 'verify-pr',
      status: 'completed',
      verdict: 'merge-ready',
      headSha: 'babde7e5d8fb1234',
      isStale: true,
      summary: 'A/B harness green.\r\nAll assertions passed.',
    });

    expect(text).toBe(
      'PR #21419 — verify-pr (completed · merge-ready · babde7e · stale) — https://github.com/QwenLM/qwen-code/pull/21419#issuecomment-555\n' +
        '> A/B harness green.\n' +
        '> All assertions passed.\n\n',
    );
  });

  it('deduplicates identical status/verdict and handles omitted summary', () => {
    const text = formatPrAutomationReportForChat({
      prNumber: 77,
      name: 'ci-gate',
      status: 'passed',
      verdict: 'PASSED',
      url: 'javascript:void(0)',
    });
    expect(text).toBe('PR #77 — ci-gate (passed)\n\n');
  });
});

describe('formatPrFileForChat', () => {
  it('formats file path with diff stats and PR URL', () => {
    expect(
      formatPrFileForChat({
        prNumber: 21419,
        path: 'packages/web-shell/client/components/messages/Markdown.tsx',
        additions: 18,
        deletions: 4,
        prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
      }),
    ).toBe(
      'PR #21419 — `packages/web-shell/client/components/messages/Markdown.tsx` (+18 -4) — https://github.com/QwenLM/qwen-code/pull/21419\n\n',
    );
  });

  it('handles missing stats, backticks in path, and unsafe prUrl', () => {
    expect(
      formatPrFileForChat({
        prNumber: 3,
        path: 'docs/`quoted`.md',
        additions: 5,
        prUrl: 'data:text/plain,nope',
      }),
    ).toBe('PR #3 — ``docs/`quoted`.md`` (+5)\n\n');
  });
});
