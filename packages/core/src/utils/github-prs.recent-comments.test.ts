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
});
