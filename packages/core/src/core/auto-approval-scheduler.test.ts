/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createAutoApprovalReviews } from './auto-approval-scheduler.js';

describe('AutoApprovalReviews scheduler integration', () => {
  it('notifies and projects the latest snapshot onto the matching call', () => {
    const notify = vi.fn();
    const reviews = createAutoApprovalReviews(notify);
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
    const reviews = createAutoApprovalReviews(notify);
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
    const reviews = createAutoApprovalReviews(notify);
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
