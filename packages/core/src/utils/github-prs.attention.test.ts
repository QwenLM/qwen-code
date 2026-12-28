/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseGhPrCommentActivity } from './github-prs.js';

const headRefOid = 'a'.repeat(40);
const old = 'b'.repeat(40);
const request = (id: string, oid = old) => ({
  id,
  state: 'CHANGES_REQUESTED',
  submittedAt: '2026-12-28T03:11:00Z',
  commit: { oid },
});
const thread = (id: string, reply: string) => ({
  id,
  isResolved: false,
  comments: { nodes: [{ pullRequestReview: { state: 'COMMENTED' } }] },
  latest: { nodes: [{ id: reply, state: 'SUBMITTED' }] },
});
const page = (...nodes: unknown[]) => ({
  nodes,
  pageInfo: { hasPreviousPage: false },
});
function parse(overrides: Record<string, unknown> = {}) {
  const pullRequest = {
    headRefOid,
    latestOpinionatedReviews: page(request('r1'), request('r2')),
    reviewThreads: page(thread('t1', 'c1'), thread('t2', 'c2')),
    ...overrides,
  };
  return parseGhPrCommentActivity(
    JSON.stringify({ data: { repository: { pullRequest } } }),
  ).attentionReview;
}

describe('PR comment activity attention evidence', () => {
  it('keys only active requests and unresolved threads regardless of order', () => {
    const result = parse();
    expect(result).toEqual({
      headSha: headRefOid,
      requestKey: expect.stringMatching(/^[a-f0-9]{16}$/),
      targetsCurrentHead: false,
      threadKey: expect.stringMatching(/^[a-f0-9]{16}$/),
    });
    expect(
      parse({
        latestOpinionatedReviews: page(
          { state: 'APPROVED' },
          request('r2'),
          request('r1'),
          { state: 'DISMISSED' },
        ),
        reviewThreads: page(
          thread('t2', 'c2'),
          { isResolved: true },
          thread('t1', 'c1'),
        ),
      }),
    ).toEqual(result);
    expect(parse({ headRefOid: old })).toEqual({
      ...result,
      headSha: old,
      targetsCurrentHead: true,
    });
  });

  it('requires an active request after each blocking review and distinguishes empty pages', () => {
    const reviewer = { login: 'alice' };
    const event = {
      requestedReviewer: reviewer,
      createdAt: '2026-12-28T04:41:00Z',
    };
    const sample = {
      latestOpinionatedReviews: page({ ...request('r'), author: reviewer }),
      reviewThreads: page(),
      timelineItems: page(event),
    };
    expect(parse(sample)?.rerequestedAt).toBeUndefined();
    expect(parse({ ...sample, reviewRequests: page(event) })).toMatchObject({
      noThreads: true,
      rerequestedAt: Date.parse(event.createdAt),
    });
    expect(
      parse({ latestOpinionatedReviews: page(), reviewThreads: page() }),
    ).toEqual({ headSha: headRefOid, noThreads: true, noRequests: true });
  });

  it('distinguishes replacements and replies at identical counts', () => {
    const result = parse();
    const changed = parse({
      latestOpinionatedReviews: page(request('r1'), request('r3', headRefOid)),
    });
    expect(changed?.targetsCurrentHead).toBe(true);
    expect(changed?.requestKey).not.toBe(result?.requestKey);
    for (const replacement of [thread('t3', 'c2'), thread('t2', 'c3')]) {
      const next = parse({
        reviewThreads: page(thread('t1', 'c1'), replacement),
      });
      expect(next?.threadKey).toBeDefined();
      expect(next?.threadKey).not.toBe(result?.threadKey);
    }
  });

  it('does not infer keys from partial pages, missing identities or pending replies', () => {
    const truncated = { pageInfo: { hasPreviousPage: true } };
    expect(parse({ headRefOid: undefined })).toBeUndefined();
    expect(
      parse({
        latestOpinionatedReviews: { ...page(request('r')), ...truncated },
        reviewThreads: { ...page(thread('t', 'c')), ...truncated },
      }),
    ).toEqual({ headSha: headRefOid });
    expect(
      parse({
        latestOpinionatedReviews: page(request('r'), {
          ...request('other'),
          commit: null,
        }),
        reviewThreads: page(thread('t', 'c'), thread('other', '')),
      }),
    ).toEqual({ headSha: headRefOid });
    expect(
      parse({
        latestOpinionatedReviews: { nodes: [request('r')] },
        reviewThreads: page({
          ...thread('t', 'c'),
          latest: { nodes: [{ id: 'pending', state: 'PENDING' }] },
        }),
      }),
    ).toEqual({ headSha: headRefOid });
  });
});
