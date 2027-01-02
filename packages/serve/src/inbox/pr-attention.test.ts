/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  parsePrWatchState,
  type PrWatchState,
} from '../server/pr-watch-store.js';
import { derivePrAttention } from './pr-attention.js';

const headSha = '7b00a36'.padEnd(40, '0');
const observedAt = '2026-12-28T04:40:00.000Z';
const current: PrWatchState = {
  pr: { host: 'github.com', repo: 'QwenLM/qwen-code', number: 21206 },
  headSha,
  state: 'open',
  observedAt,
  headObservedAt: observedAt,
  commentsObservedAt: observedAt,
  detailObservedAt: observedAt,
  checks: 'pending',
  mergeableObserved: 'mergeable',
  mergeStateStatus: 'blocked',
  reviewDecision: 'changes_requested',
};
const review = {
  headSha,
  requestKey: 'r1',
  targetsCurrentHead: false,
  noThreads: true,
} as const;
const interval = 300000;

it('distinguishes #21206 from a confirmed re-review after the new head', () => {
  const first = derivePrAttention(undefined, current, interval, review);
  expect(first).toMatchObject({
    complete: false,
    validUntil: '2026-12-28T04:50:00.000Z',
    reasons: [{ state: 'unknown', evidence: 'prior_review' }],
  });
  const restored = parsePrWatchState({ ...current, inboxAttention: first });
  expect(restored?.inboxAttention).toEqual(first);
  const later = { ...current, observedAt: '2026-12-28T04:45:00Z' };
  const next = { ...review, rerequestedAt: Date.parse('2026-12-28T04:41:00Z') };
  const waiting = derivePrAttention(restored!, later, interval, next);
  expect(waiting).toMatchObject({
    complete: true,
    reasons: [{ state: 'waiting', evidence: 'rerequested' }],
  });
  const withThread = { ...current, unresolvedReviewThreads: 1 };
  const before = derivePrAttention(undefined, withThread, interval, {
    ...review,
    noThreads: undefined,
    threadKey: 'thread1',
  });
  expect(before?.reasons).toMatchObject([
    { state: 'action', evidence: 'changes_requested' },
    { state: 'action', evidence: 'unresolved' },
  ]);
  expect(
    derivePrAttention(
      { ...withThread, inboxAttention: before },
      later,
      interval,
      next,
    )?.reasons[0]?.state,
  ).toBe('waiting');
  const skipped = derivePrAttention(
    { ...later, inboxAttention: waiting },
    later,
    interval,
    undefined,
    undefined,
    true,
  );
  expect(skipped?.reasons[0]?.state).toBe('waiting');
  expect(
    derivePrAttention(
      { ...later, inboxAttention: skipped },
      later,
      interval,
      next,
    )?.reasons[0]?.state,
  ).toBe('waiting');
  const late = '2026-12-28T05:00:00Z';
  expect(
    derivePrAttention(
      restored!,
      {
        ...current,
        observedAt: late,
        detailObservedAt: late,
        checks: 'failing',
      },
      interval,
    ),
  ).toMatchObject({
    complete: false,
    validUntil: '2026-12-28T04:50:00.000Z',
    reasons: [
      { state: 'unknown', evidence: 'incomplete' },
      { state: 'action', evidence: 'checks_failed' },
    ],
  });
  expect(
    derivePrAttention(restored!, later, interval, {
      ...next,
      rerequestedAt: Date.parse(observedAt),
    })?.reasons[0],
  ).toMatchObject({ state: 'unknown', evidence: 'prior_review' });
  expect(
    derivePrAttention(
      restored!,
      { ...later, checks: 'failing' },
      interval,
      next,
      'ci:2:1',
    )?.reasons,
  ).toMatchObject([{ state: 'waiting' }, { state: 'action', key: 'ci:2:1' }]);
  expect(
    derivePrAttention(restored!, later, interval, { ...next, requestKey: 'r2' })
      ?.reasons[0]?.state,
  ).toBe('action');
});

it('keeps waiting across fingerprint skips and a full reread, not a new head or failed read', () => {
  const request = { ...review, rerequestedAt: Date.parse(observedAt) + 1000 };
  let previous: PrWatchState = {
    ...current,
    inboxAttention: derivePrAttention(undefined, current, interval, review),
  };
  for (const minute of [30, 35, 40, 55, 60, 65]) {
    const at = new Date(Date.parse(observedAt) + minute * 60000).toISOString();
    const skipped = minute % 30 !== 0;
    const state = {
      ...current,
      observedAt: at,
      detailObservedAt: at,
      commentsObservedAt: skipped ? previous.commentsObservedAt : at,
    };
    const summary = derivePrAttention(
      previous,
      state,
      interval,
      skipped ? undefined : request,
      undefined,
      skipped,
    );
    expect(summary).toMatchObject({
      complete: true,
      reasons: [{ kind: 'review', state: 'waiting' }],
    });
    previous = { ...state, inboxAttention: summary };
  }
  const blocked: PrWatchState = {
    ...previous,
    checks: 'failing',
    unresolvedReviewThreads: 1,
  };
  blocked.inboxAttention = derivePrAttention(previous, blocked, interval, {
    ...request,
    noThreads: undefined,
    threadKey: 't1',
  });
  expect(blocked.inboxAttention?.reasons.map((reason) => reason.state)).toEqual(
    ['action', 'action', 'action'],
  );
  expect(
    blocked.inboxAttention?.reasons.map((reason) => reason.evidence),
  ).toEqual(['recheck_requested', 'unresolved', 'checks_failed']);
  const interrupted = derivePrAttention(blocked, blocked, interval);
  expect(interrupted?.complete).toBe(false);
  expect(interrupted?.reasons).toEqual(blocked.inboxAttention?.reasons);
  expect(
    derivePrAttention(
      { ...blocked, inboxAttention: interrupted },
      { ...previous, checks: 'passing' },
      interval,
      request,
    )?.reasons.map((reason) => reason.state),
  ).toEqual(['waiting', 'cleared', 'cleared']);
  const failed = derivePrAttention(previous, previous, interval);
  expect(failed?.reasons[0]).toMatchObject({
    state: 'unknown',
    evidence: 'recheck_requested',
  });
  const recovered = { ...previous, inboxAttention: failed };
  expect(
    derivePrAttention(recovered, previous, interval, request)?.reasons[0]
      ?.state,
  ).toBe('waiting');
  expect(
    derivePrAttention(recovered, previous, interval, review)?.reasons[0],
  ).toMatchObject({ state: 'unknown', evidence: 'prior_review' });
  const at = new Date(
    Date.parse(previous.observedAt!) + interval,
  ).toISOString();
  const changed = {
    ...previous,
    headSha: 'b'.repeat(40),
    observedAt: at,
    headObservedAt: at,
    commentsObservedAt: at,
    detailObservedAt: at,
  };
  expect(
    derivePrAttention(previous, changed, interval, {
      ...request,
      headSha: changed.headSha,
      rerequestedAt: Date.parse(previous.observedAt!) + 1,
    })?.reasons[0],
  ).toMatchObject({ state: 'unknown', evidence: 'head_updated' });
});

it('preserves verified CI identity only while the same failure persists', () => {
  const failed: PrWatchState = {
    ...current,
    checks: 'failing',
    failingChecks: ['build'],
  };
  failed.inboxAttention = derivePrAttention(
    undefined,
    failed,
    interval,
    review,
    'ci:1:1',
  );
  const key = (s: PrWatchState) =>
    derivePrAttention(failed, s, interval)?.reasons.find((r) => r.kind === 'ci')
      ?.key;
  expect(key(failed)).toBe('ci:1:1');
  expect(key({ ...failed, failingChecks: ['lint'] })).toBe(
    'ci:2026-12-28T04:40:00.000Z',
  );
  expect(key({ ...failed, headSha: 'a'.repeat(40) })).not.toBe('ci:1:1');
});

it('preserves blockers on incomplete, truncated, expired or cross-head reads', () => {
  const state = { ...current, unresolvedReviewThreads: 1 };
  const inboxAttention = derivePrAttention(undefined, state, interval, {
    headSha,
    threadKey: 't1',
    requestKey: 'r1',
    targetsCurrentHead: true,
  });
  const previous = { ...state, inboxAttention };
  for (const summary of [
    derivePrAttention(previous, state, interval),
    derivePrAttention(previous, current, interval),
    derivePrAttention(
      previous,
      { ...current, unresolvedReviewThreadsTruncated: true },
      interval,
      review,
    ),
    derivePrAttention(
      previous,
      { ...current, observedAt: '2026-12-28T04:55:00Z' },
      interval,
      review,
    ),
    derivePrAttention(previous, current, interval, {
      ...review,
      headSha: 'a'.repeat(40),
    }),
  ]) {
    expect(summary).toMatchObject({
      complete: false,
      reasons: [{ state: 'action' }, { state: 'action', key: 't1' }],
    });
  }
  expect(
    derivePrAttention(
      previous,
      { ...current, reviewDecision: 'approved' },
      interval,
      { headSha, noThreads: true, noRequests: true },
    )?.reasons,
  ).toMatchObject([
    { state: 'cleared', evidence: 'review_resolved' },
    { state: 'cleared', evidence: 'threads_resolved' },
  ]);
});

it('starts a new generation when a cleared merge blocker recurs', () => {
  const sample = { headSha, noThreads: true, noRequests: true } as const;
  const blocked: PrWatchState = {
    ...current,
    reviewDecision: 'approved',
    checks: 'passing',
    mergeableObserved: 'conflicting',
    mergeStateStatus: 'behind',
  };
  const first = derivePrAttention(undefined, blocked, interval, sample)!;
  const cleared = derivePrAttention(
    { ...blocked, inboxAttention: first },
    {
      ...blocked,
      observedAt: '2026-12-28T04:45:00Z',
      detailObservedAt: '2026-12-28T04:45:00Z',
      mergeableObserved: 'mergeable',
      mergeStateStatus: 'clean',
    },
    interval,
    sample,
  )!;
  const recurring = derivePrAttention(
    {
      ...blocked,
      inboxAttention: cleared,
    },
    {
      ...blocked,
      observedAt: '2026-12-28T04:50:00Z',
      detailObservedAt: '2026-12-28T04:50:00Z',
    },
    interval,
    sample,
  )!;
  expect(recurring.reasons).toMatchObject([
    { kind: 'conflict', state: 'action', key: 'conflict:2026-12-28T04:50:00Z' },
    { kind: 'behind', state: 'action', key: 'behind:2026-12-28T04:50:00Z' },
  ]);
});

it('tracks checks and merge gates independently without emitting healthy cards', () => {
  const good: PrWatchState = {
    ...current,
    reviewDecision: 'approved',
    checks: 'passing',
    mergeStateStatus: 'clean',
  };
  const sample = { headSha, noThreads: true, noRequests: true } as const;
  expect(derivePrAttention(undefined, good, interval, sample)).toBeUndefined();
  const failing: PrWatchState = {
    ...good,
    checks: 'failing',
    mergeableObserved: 'conflicting',
    mergeStateStatus: 'behind',
  };
  failing.inboxAttention = derivePrAttention(
    undefined,
    failing,
    interval,
    sample,
  );
  expect(failing.inboxAttention?.reasons.map((r) => r.kind)).toEqual([
    'ci',
    'conflict',
    'behind',
  ]);
  expect(failing.inboxAttention?.reasons.map((r) => r.evidence)).toEqual([
    'checks_failed',
    'conflicting',
    'behind',
  ]);
  expect(failing.inboxAttention).toMatchObject({ complete: true });
  expect(
    derivePrAttention(failing, { ...good, checks: 'pending' }, interval, sample)
      ?.reasons,
  ).toMatchObject([
    { state: 'waiting', evidence: 'checks_pending' },
    { state: 'cleared', evidence: 'mergeable' },
    { state: 'cleared', evidence: 'up_to_date' },
  ]);
  expect(
    derivePrAttention(
      failing,
      {
        ...good,
        checks: 'passing',
        mergeableObserved: 'mergeable',
        mergeStateStatus: 'clean',
      },
      interval,
      sample,
    )?.reasons,
  ).toMatchObject([
    { state: 'cleared', evidence: 'checks_passed' },
    { state: 'cleared', evidence: 'mergeable' },
    { state: 'cleared', evidence: 'up_to_date' },
  ]);
  expect(
    derivePrAttention(failing, { ...good, checks: 'none' }, interval, sample)
      ?.reasons[0]?.state,
  ).not.toBe('cleared');
  expect(
    derivePrAttention(failing, good, interval, sample)?.reasons.every(
      (r) => r.state === 'cleared',
    ),
  ).toBe(true);
  expect(
    derivePrAttention(failing, { ...good, state: 'merged' }, interval),
  ).toBeUndefined();
});

it('rotates CI identity for a replacement Actions run while keeping repeats stable', () => {
  const failedState: PrWatchState = {
    ...current,
    checks: 'failing',
    failingChecks: ['Unit'],
    failingChecksTotal: 1,
  };
  const ciKeyOf = (
    summary: NonNullable<ReturnType<typeof derivePrAttention>>,
  ) => summary.reasons.find((reason) => reason.kind === 'ci')?.key;
  const first = derivePrAttention(
    undefined,
    failedState,
    interval,
    review,
    'ci:9001:job:202',
  )!;
  expect(ciKeyOf(first)).toBe('ci:9001:job:202');
  const repeatState: PrWatchState = {
    ...failedState,
    observedAt: '2026-12-28T04:45:00.000Z',
    detailObservedAt: '2026-12-28T04:45:00.000Z',
    commentsObservedAt: '2026-12-28T04:45:00.000Z',
  };
  const repeat = derivePrAttention(
    { ...failedState, inboxAttention: first },
    repeatState,
    interval,
    review,
    undefined,
    false,
    { runId: 9001, jobId: 202 },
  )!;
  expect(ciKeyOf(repeat)).toBe('ci:9001:job:202');
  const replacedState: PrWatchState = {
    ...repeatState,
    observedAt: '2026-12-28T04:50:00.000Z',
    detailObservedAt: '2026-12-28T04:50:00.000Z',
    commentsObservedAt: '2026-12-28T04:50:00.000Z',
  };
  const replaced = derivePrAttention(
    { ...repeatState, inboxAttention: repeat },
    replacedState,
    interval,
    review,
    undefined,
    false,
    { runId: 9002, jobId: 303 },
  )!;
  expect(ciKeyOf(replaced)).toBe('ci:9002:job:303');
  const repeatedReplacement = derivePrAttention(
    { ...replacedState, inboxAttention: replaced },
    {
      ...replacedState,
      observedAt: '2026-12-28T04:55:00.000Z',
      detailObservedAt: '2026-12-28T04:55:00.000Z',
      commentsObservedAt: '2026-12-28T04:55:00.000Z',
    },
    interval,
    review,
    undefined,
    false,
    { runId: 9002, jobId: 303 },
  )!;
  expect(ciKeyOf(repeatedReplacement)).toBe('ci:9002:job:303');
  const jobChanged = derivePrAttention(
    { ...replacedState, inboxAttention: replaced },
    {
      ...replacedState,
      observedAt: '2026-12-28T05:00:00.000Z',
      detailObservedAt: '2026-12-28T05:00:00.000Z',
      commentsObservedAt: '2026-12-28T05:00:00.000Z',
    },
    interval,
    review,
    undefined,
    false,
    { runId: 9002, jobId: 404 },
  )!;
  expect(ciKeyOf(jobChanged)).toBe('ci:9002:job:404');
});

it('settles a same-run failing-check change on the run/job identity without a second rotation', () => {
  const base: PrWatchState = {
    ...current,
    checks: 'failing',
    failingChecks: ['Unit'],
    failingChecksTotal: 1,
  };
  const ciKeyOf = (
    summary: NonNullable<ReturnType<typeof derivePrAttention>>,
  ) => summary.reasons.find((reason) => reason.kind === 'ci')?.key;
  const first = derivePrAttention(
    undefined,
    base,
    interval,
    review,
    'ci:9001:1',
  )!;
  expect(ciKeyOf(first)).toBe('ci:9001:1');
  const changedState: PrWatchState = {
    ...base,
    failingChecks: ['Unit', 'Lint'],
    failingChecksTotal: 2,
    observedAt: '2026-12-28T04:45:00.000Z',
    detailObservedAt: '2026-12-28T04:45:00.000Z',
    commentsObservedAt: '2026-12-28T04:45:00.000Z',
  };
  const changed = derivePrAttention(
    { ...base, inboxAttention: first },
    changedState,
    interval,
    review,
    undefined,
    false,
    { runId: 9001, jobId: 202 },
  )!;
  expect(ciKeyOf(changed)).toBe('ci:9001:job:202');
  const settled = derivePrAttention(
    { ...changedState, inboxAttention: changed },
    {
      ...changedState,
      observedAt: '2026-12-28T04:50:00.000Z',
      detailObservedAt: '2026-12-28T04:50:00.000Z',
      commentsObservedAt: '2026-12-28T04:50:00.000Z',
    },
    interval,
    review,
    undefined,
    false,
    { runId: 9001, jobId: 202 },
  )!;
  expect(ciKeyOf(settled)).toBe('ci:9001:job:202');
});
