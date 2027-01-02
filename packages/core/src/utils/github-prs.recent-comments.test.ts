/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseGhPrCommentActivity } from './github-prs.js';

const comment = (id: string, createdAt: string, login = 'octocat') => ({
  id,
  createdAt,
  author: { login },
});

const envelope = (comments: unknown[]): Record<string, unknown> => ({
  data: {
    repository: {
      pullRequest: {
        comments: { nodes: comments },
        reviews: { nodes: [] },
      },
    },
  },
});

describe('GitHub PR comment activity recent comments', () => {
  it('exposes bounded recent comment metadata (without excerpts) alongside latestComment', () => {
    const result = parseGhPrCommentActivity(
      JSON.stringify(
        envelope([
          {
            ...comment('IC_1', '2026-12-01T08:00:00Z', 'alice'),
            body: 'first body',
          },
          {
            ...comment('IC_2', '2026-12-01T09:00:00Z', 'bob'),
            body: 'second body',
          },
        ]),
      ),
    );
    expect(result.latestComment).toEqual({
      id: 'IC_2',
      createdAt: '2026-12-01T09:00:00Z',
      author: 'bob',
      excerpt: 'second body',
    });
    expect(result.recentComments).toEqual([
      { id: 'IC_1', createdAt: '2026-12-01T08:00:00Z', author: 'alice' },
      { id: 'IC_2', createdAt: '2026-12-01T09:00:00Z', author: 'bob' },
    ]);
  });

  it('keeps every candidate of a full query window so older human comments stay selectable', () => {
    const at = (index: number) =>
      new Date(Date.UTC(2026, 11, 1, 8, 0, index)).toISOString();
    let index = 0;
    const issueComments = Array.from({ length: 15 }, () => {
      index += 1;
      return {
        ...comment(
          `IC_${index}`,
          at(index),
          index === 1 ? 'reviewer-ann' : 'noise-bot',
        ),
        body: 'issue comment',
      };
    });
    const reviews = Array.from({ length: 20 }, (_, review) => {
      index += 1;
      const reviewAt = at(index);
      return {
        id: `PRR_${review}`,
        state: 'COMMENTED',
        submittedAt: reviewAt,
        author: { login: 'review-bot' },
        body: 'review body',
        comments: {
          nodes: Array.from({ length: 10 }, () => {
            index += 1;
            return {
              ...comment(`PRRC_${index}`, at(index), 'review-bot'),
              body: 'inline',
            };
          }),
        },
      };
    });
    const result = parseGhPrCommentActivity(
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              comments: { nodes: issueComments },
              reviews: { nodes: reviews },
            },
          },
        },
      }),
    );
    expect(result.recentComments).toHaveLength(15 + 20 * 11);
    expect(result.recentComments?.[0]).toEqual({
      id: 'IC_1',
      createdAt: at(1),
      author: 'reviewer-ann',
    });
    expect(result.latestComment?.id).toBe(`PRRC_${index}`);
  });
});
