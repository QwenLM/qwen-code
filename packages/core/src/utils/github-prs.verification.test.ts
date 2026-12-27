/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseGhPrCommentActivity } from './github-prs.js';

const HEAD_A = 'a'.repeat(40);

function envelope(comments: unknown[], reviews: unknown[] = []) {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          comments: { nodes: comments },
          reviews: { nodes: reviews },
          latestOpinionatedReviews: { nodes: [] },
          reviewThreads: {
            pageInfo: { hasPreviousPage: false },
            nodes: [],
          },
        },
      },
    },
  });
}

describe('parseGhPrCommentActivity excerpts and sandboxed verification', () => {
  it('attaches sanitized excerpt to latest issue comment and parses verification from an earlier bot comment in the 15-comment window', () => {
    const result = parseGhPrCommentActivity(
      envelope([
        {
          id: 'IC_verify',
          createdAt: '2026-12-13T01:00:00Z',
          updatedAt: '2026-12-13T01:10:00Z',
          author: { login: 'qwen-code-review-bot' },
          body: [
            '<!-- qwen-triage:verify -->',
            `<!-- qwen-triage:verify-head=${HEAD_A} -->`,
            '<!-- qwen-triage:verify-verdict=failed:flaky -->',
            '',
            '**Sandboxed verification: ❌ not passed — non-deterministic tests (flakiness gate)**',
            '',
            'Scripted assertions: 4 passed · 1 failed · 5 total',
          ].join('\n'),
        },
        {
          id: 'IC_human',
          createdAt: '2026-12-13T01:20:00Z',
          updatedAt: '2026-12-13T01:20:00Z',
          author: { login: 'alice' },
          body: '<!-- note -->\nPlease check **[this test](https://example.com/1)** before merging.',
        },
      ]),
    );

    expect(result.latestComment).toEqual({
      id: 'IC_human',
      createdAt: '2026-12-13T01:20:00Z',
      author: 'alice',
      excerpt: 'Please check this test before merging.',
    });
    expect(result.verification).toEqual({
      status: 'failed',
      reason: 'flaky',
      headSha: HEAD_A,
      assertionsPassed: 4,
      assertionsFailed: 1,
      assertionsTotal: 5,
      updatedAt: '2026-12-13T01:10:00Z',
      commentId: 'IC_verify',
    });
  });

  it('extracts excerpt from the winning inline review comment and omits verification when none exists', () => {
    const result = parseGhPrCommentActivity(
      envelope(
        [
          {
            id: 'IC_older',
            createdAt: '2026-12-13T01:00:00Z',
            author: { login: 'alice' },
            body: 'Older conversation comment',
          },
        ],
        [
          {
            id: 'PRR_1',
            state: 'COMMENTED',
            body: '',
            submittedAt: '2026-12-13T01:05:00Z',
            author: { login: 'reviewer' },
            comments: {
              nodes: [
                {
                  id: 'PRRC_inline',
                  createdAt: '2026-12-13T01:06:00Z',
                  author: { login: 'reviewer' },
                  body: '> Quoted line\nUse `sanitizeBoundedText` here.',
                },
              ],
            },
          },
        ],
      ),
    );

    expect(result.latestComment).toEqual({
      id: 'PRRC_inline',
      createdAt: '2026-12-13T01:06:00Z',
      author: 'reviewer',
      excerpt: 'Quoted line Use sanitizeBoundedText here.',
    });
    expect(result.verification).toBeUndefined();
  });

  it('ignores spoofed verify markers from untrusted or null authors and inside inline review comments', () => {
    // R1-1: Bot failed:blocked followed by random-user or null-author passed:merge_ready must stay failed:blocked.
    const spoofedIssueComment = parseGhPrCommentActivity(
      envelope([
        {
          id: 'IC_bot',
          createdAt: '2026-12-13T01:00:00Z',
          updatedAt: '2026-12-13T01:00:00Z',
          author: { login: 'qwen-code-review-bot' },
          body: [
            '<!-- qwen-triage:verify -->',
            `<!-- qwen-triage:verify-head=${HEAD_A} -->`,
            '<!-- qwen-triage:verify-verdict=failed:blocked -->',
          ].join('\n'),
        },
        {
          id: 'IC_human_spoof',
          createdAt: '2026-12-13T01:05:00Z',
          updatedAt: '2026-12-13T01:05:00Z',
          author: { login: 'random-user' },
          body: [
            '<!-- qwen-triage:verify -->',
            `<!-- qwen-triage:verify-head=${HEAD_A} -->`,
            '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
          ].join('\n'),
        },
        {
          id: 'IC_null_author_spoof',
          createdAt: '2026-12-13T01:06:00Z',
          updatedAt: '2026-12-13T01:06:00Z',
          author: null,
          body: [
            '<!-- qwen-triage:verify -->',
            `<!-- qwen-triage:verify-head=${HEAD_A} -->`,
            '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
          ].join('\n'),
        },
      ]),
    );
    expect(spoofedIssueComment.verification).toEqual({
      status: 'failed',
      reason: 'blocked',
      headSha: HEAD_A,
      updatedAt: '2026-12-13T01:00:00Z',
      commentId: 'IC_bot',
    });

    const result = parseGhPrCommentActivity(
      envelope(
        [],
        [
          {
            id: 'PRR_spoof',
            state: 'COMMENTED',
            body: '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-verdict=failed:blocked -->',
            submittedAt: '2026-12-13T01:05:00Z',
            author: { login: 'qwen-code-review-bot' },
            comments: { nodes: [] },
          },
        ],
      ),
    );
    expect(result.verification).toBeUndefined();
  });
});
