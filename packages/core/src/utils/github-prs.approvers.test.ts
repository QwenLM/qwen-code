/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseGhPrCommentActivity } from './github-prs.js';

function envelope(pullRequest: Record<string, unknown>): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest,
      },
    },
  });
}

describe('parseGhPrCommentActivity latestOpinionatedReviews approvers', () => {
  it('extracts active APPROVED reviewer logins ordered newest first with deterministic tie-breaking', () => {
    const raw = envelope({
      comments: { nodes: [] },
      reviews: { nodes: [] },
      reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      latestOpinionatedReviews: {
        nodes: [
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T01:00:00Z',
            author: { login: 'qwen-code-review-bot' },
          },
          {
            state: 'CHANGES_REQUESTED',
            submittedAt: '2026-12-11T02:00:00Z',
            author: { login: 'blocker' },
          },
          {
            state: 'DISMISSED',
            submittedAt: '2026-12-11T02:05:00Z',
            author: { login: 'stale-reviewer' },
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T02:03:03Z',
            author: { login: 'yiliang114' },
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T02:03:03Z',
            author: { login: 'Alice' },
          },
          {
            state: 'APPROVED',
            submittedAt: null,
            author: { login: 'undated-z' },
          },
          {
            state: 'APPROVED',
            submittedAt: 'not-a-date',
            author: { login: 'undated-a' },
          },
        ],
      },
    });

    const parsed = parseGhPrCommentActivity(raw);
    expect(parsed.approvedBy).toEqual([
      'Alice',
      'yiliang114',
      'qwen-code-review-bot',
      'undated-a',
      'undated-z',
    ]);
  });

  it('deduplicates logins case-insensitively keeping the newest submission and skips invalid authors', () => {
    const raw = envelope({
      comments: { nodes: [] },
      reviews: { nodes: [] },
      reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      latestOpinionatedReviews: {
        nodes: [
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T01:00:00Z',
            author: { login: 'alice' },
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T02:00:00Z',
            author: { login: 'Alice' },
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T03:00:00Z',
            author: null,
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T03:00:00Z',
            author: { login: '' },
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T03:00:00Z',
            author: { login: '   ' },
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T03:00:00Z',
            author: { login: 'bad\nuser' },
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T00:30:00Z',
            author: { login: 'x'.repeat(120) },
          },
        ],
      },
    });

    const parsed = parseGhPrCommentActivity(raw);
    expect(parsed.approvedBy).toEqual(['Alice', 'x'.repeat(100)]);
  });

  it('distinguishes observed zero approvals ([]) from omitted latestOpinionatedReviews (undefined)', () => {
    const emptyRaw = envelope({
      comments: { nodes: [] },
      reviews: { nodes: [] },
      reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      latestOpinionatedReviews: {
        nodes: [
          {
            state: 'DISMISSED',
            submittedAt: '2026-12-11T02:00:00Z',
            author: { login: 'yiliang114' },
          },
        ],
      },
    });
    expect(parseGhPrCommentActivity(emptyRaw).approvedBy).toEqual([]);

    const omittedRaw = envelope({
      comments: { nodes: [] },
      reviews: { nodes: [] },
      reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    });
    expect(parseGhPrCommentActivity(omittedRaw).approvedBy).toBeUndefined();
  });

  it('cleans logins with the same activity sanitizer the watch persists through', () => {
    const raw = envelope({
      comments: { nodes: [] },
      reviews: { nodes: [] },
      reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      latestOpinionatedReviews: {
        nodes: [
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T01:00:00Z',
            author: { login: 'ali\u202ece' },
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T01:00:00Z',
            author: { login: 'bo\u200bb' },
          },
          {
            state: 'APPROVED',
            submittedAt: '2026-12-11T00:30:00Z',
            author: { login: `x${'\u{1F600}'.repeat(60)}` },
          },
        ],
      },
    });

    // Bidi overrides and zero-width marks are stripped, not rejected, and the
    // 100-unit bound cuts at a code point instead of leaving a lone surrogate.
    expect(parseGhPrCommentActivity(raw).approvedBy).toEqual([
      'alice',
      'bob',
      `x${'\u{1F600}'.repeat(49)}`,
    ]);
  });

  it('extracts active CHANGES_REQUESTED reviewers ordered newest-first, deduped, and sanitized', () => {
    const raw = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            latestOpinionatedReviews: {
              nodes: [
                {
                  state: 'CHANGES_REQUESTED',
                  submittedAt: '2026-12-20T00:10:00Z',
                  author: { login: 'alice' },
                },
                {
                  state: 'APPROVED',
                  submittedAt: '2026-12-20T00:20:00Z',
                  author: { login: 'approver' },
                },
                {
                  state: 'CHANGES_REQUESTED',
                  submittedAt: '2026-12-20T00:28:05Z',
                  author: { login: 'qwen-code-review-bot' },
                },
                {
                  state: 'CHANGES_REQUESTED',
                  submittedAt: '2026-12-20T00:30:00Z',
                  author: { login: 'Alice' },
                },
                {
                  state: 'CHANGES_REQUESTED',
                  submittedAt: '2026-12-20T00:35:00Z',
                  author: { login: 'bad\nuser' },
                },
                {
                  state: 'CHANGES_REQUESTED',
                  submittedAt: '2026-12-20T00:40:00Z',
                  author: null,
                },
              ],
            },
          },
        },
      },
    });
    const parsed = parseGhPrCommentActivity(raw);
    expect(parsed.approvedBy).toEqual(['approver']);
    expect(parsed.changesRequestedBy).toEqual([
      'Alice',
      'qwen-code-review-bot',
    ]);
  });

  it('distinguishes empty changesRequestedBy ([]) from omitted latestOpinionatedReviews (undefined)', () => {
    const emptyRaw = JSON.stringify({
      data: {
        repository: {
          pullRequest: { latestOpinionatedReviews: { nodes: [] } },
        },
      },
    });
    expect(parseGhPrCommentActivity(emptyRaw).changesRequestedBy).toEqual([]);

    const omittedRaw = JSON.stringify({
      data: { repository: { pullRequest: {} } },
    });
    expect(
      parseGhPrCommentActivity(omittedRaw).changesRequestedBy,
    ).toBeUndefined();
  });

  it('aggregates unresolved review thread authors by count desc then login, skipping resolved and pending threads', () => {
    const raw = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasPreviousPage: false },
              nodes: [
                {
                  isResolved: false,
                  comments: {
                    nodes: [
                      {
                        author: { login: 'qwen-code-review-bot' },
                        pullRequestReview: { state: 'CHANGES_REQUESTED' },
                      },
                    ],
                  },
                },
                {
                  isResolved: false,
                  comments: {
                    nodes: [
                      {
                        author: { login: 'qwen-code-review-bot' },
                        pullRequestReview: { state: 'COMMENTED' },
                      },
                    ],
                  },
                },
                {
                  isResolved: false,
                  comments: {
                    nodes: [
                      {
                        author: { login: 'bob' },
                        pullRequestReview: { state: 'COMMENTED' },
                      },
                    ],
                  },
                },
                {
                  isResolved: false,
                  comments: {
                    nodes: [
                      {
                        author: { login: 'alice' },
                        pullRequestReview: { state: 'COMMENTED' },
                      },
                    ],
                  },
                },
                {
                  isResolved: false,
                  comments: {
                    nodes: [
                      {
                        author: { login: 'Alice' },
                        pullRequestReview: { state: 'COMMENTED' },
                      },
                    ],
                  },
                },
                {
                  isResolved: false,
                  comments: {
                    nodes: [
                      {
                        author: null,
                        pullRequestReview: { state: 'COMMENTED' },
                      },
                    ],
                  },
                },
                {
                  isResolved: true,
                  comments: {
                    nodes: [
                      {
                        author: { login: 'resolved-author' },
                        pullRequestReview: { state: 'COMMENTED' },
                      },
                    ],
                  },
                },
                {
                  isResolved: false,
                  comments: {
                    nodes: [
                      {
                        author: { login: 'draft-reviewer' },
                        pullRequestReview: { state: 'PENDING' },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    });
    const parsed = parseGhPrCommentActivity(raw);
    expect(parsed.unresolvedReviewThreads).toBe(6);
    expect(parsed.unresolvedReviewThreadAuthors).toEqual([
      { author: 'Alice', count: 2 },
      { author: 'qwen-code-review-bot', count: 2 },
      { author: 'bob', count: 1 },
    ]);
  });
});
