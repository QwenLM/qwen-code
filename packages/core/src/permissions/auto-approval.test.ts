/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AutoApprovalReview, AutoApprovalReviews } from './auto-approval.js';

describe('AutoApprovalReviews', () => {
  it('publishes a bounded model label even if the pinned endpoint never responds', () => {
    const review = new AutoApprovalReview(vi.fn());
    const signal = new AbortController().signal;
    review.begin('fast', 'openai:fast\0https://example.com/v1', signal);
    expect(review.snapshot?.stages[0].model).toBe('openai:fast');
    review.end('unavailable');
    expect(review.snapshot?.stages[0].model).toBe('openai:fast');
    review.begin('main', 'm'.repeat(300), signal);
    expect(review.snapshot?.stages[1].model).toHaveLength(256);
    review.response('r'.repeat(300) + '\0https://example.com/v1');
    review.end('completed');
    expect(review.snapshot?.stages[1].model).toBe('r'.repeat(256));
  });

  it('notifies and projects the latest snapshot onto the matching call', () => {
    const notify = vi.fn();
    const reviews = new AutoApprovalReviews(notify);
    const request = {
      callId: 'call-1',
      name: 'write_file',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    };
    const other = { ...request, callId: 'call-2' };
    const review = reviews.start(request);

    review.finish(
      {
        via: 'classifier',
        shouldBlock: false,
        reason: 'ok',
        unavailable: false,
        stage: 'fast',
        durationMs: 1,
      },
      { kind: 'approved' },
    );

    expect(notify).toHaveBeenCalledTimes(1);
    expect(reviews.project({ request, status: 'success' })).toMatchObject({
      autoApproval: {
        source: 'classifier',
        result: 'approved',
        stages: [],
      },
    });
    expect(reviews.project({ request: other, status: 'success' })).toEqual({
      request: other,
      status: 'success',
    });
  });

  it('records explicit allow rules separately from implicit policy approval', () => {
    const notify = vi.fn();
    const reviews = new AutoApprovalReviews(notify);
    const request = {
      callId: 'call-2',
      name: 'read_file',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    };

    reviews.allow(request, true);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(reviews.project({ request })).toMatchObject({
      autoApproval: {
        source: 'allow-rule',
        result: 'approved',
      },
    });
  });

  it('closes a review cancelled before classification without emitting', () => {
    const notify = vi.fn();
    const reviews = new AutoApprovalReviews(notify);
    const request = {
      callId: 'call-3',
      name: 'write_file',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    };
    const review = reviews.start(request);

    review.cancel();
    review.finish(
      {
        via: 'classifier',
        shouldBlock: false,
        reason: 'ok',
        unavailable: false,
        stage: 'fast',
        durationMs: 1,
      },
      { kind: 'approved' },
    );

    expect(notify).not.toHaveBeenCalled();
    expect(reviews.project({ request })).toEqual({ request });
  });
});
