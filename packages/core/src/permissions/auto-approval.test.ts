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

  it('keeps the session captured at review start for every later frame', () => {
    const attributed: Array<string | undefined> = [];
    let session = 'session-a';
    const reviews = new AutoApprovalReviews(
      () => {},
      (_request, _snapshot, sessionId) => attributed.push(sessionId),
      () => session,
    );
    const first = {
      callId: 'call-a',
      name: 'run_shell_command',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    };
    const second = { ...first, callId: 'call-b' };

    const signal = new AbortController().signal;
    const decision = {
      via: 'classifier',
      shouldBlock: false,
      reason: 'ok',
      unavailable: false,
      stage: 'fast',
      durationMs: 1,
    } as const;

    const review = reviews.start(first);
    session = 'session-b';
    review.begin('fast', 'fast-model', signal);
    review.end('completed');
    review.finish(decision, { kind: 'approved' });

    const next = reviews.start(second);
    session = 'session-c';
    next.begin('fast', 'fast-model', signal);
    next.end('completed');
    next.finish(decision, { kind: 'approved' });

    expect(attributed).toEqual([
      'session-a',
      'session-a',
      'session-a',
      'session-b',
      'session-b',
      'session-b',
    ]);
  });

  it('notifies by default when a request is cancelled', () => {
    const notify = vi.fn();
    const reviews = new AutoApprovalReviews(notify);
    const request = {
      callId: 'call-cancel-default',
      name: 'run_shell_command',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    };
    const review = reviews.start(request);
    review.begin('fast', 'fast-model', new AbortController().signal);
    notify.mockClear();

    reviews.cancel(request);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(reviews.project({ request })).toMatchObject({
      autoApproval: { result: 'cancelled' },
    });
  });

  it('keeps nested review transitions notified during a suppressed cancel', () => {
    const notify = vi.fn();
    const request = {
      callId: 'call-suppressed',
      name: 'run_shell_command',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    };
    const nested = { ...request, callId: 'call-nested' };
    const snapshots: Array<{ result: string; id: string }> = [];
    const reviews = new AutoApprovalReviews(notify, (_request, snapshot) => {
      snapshots.push({ id: snapshot.id, result: snapshot.result });
      if (snapshot.result === 'cancelled') {
        reviews.allow(nested, true);
      }
    });
    const review = reviews.start(request);
    review.begin('fast', 'fast-model', new AbortController().signal);
    notify.mockClear();
    snapshots.length = 0;

    reviews.cancel(request, false);

    expect(snapshots.map((s) => s.result)).toEqual(['cancelled', 'approved']);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(reviews.project({ request: nested })).toMatchObject({
      autoApproval: { source: 'allow-rule', result: 'approved' },
    });
  });
});
