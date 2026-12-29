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

function waitingChain() {
  const base: PrWatchState = {
    ...current,
    checks: 'pending',
    mergeableObserved: 'mergeable',
    mergeStateStatus: 'blocked',
  };
  const prior = derivePrAttention(undefined, base, interval, review)!;
  const nextState: PrWatchState = {
    ...base,
    observedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:45:00Z',
  };
  const request = {
    ...review,
    rerequestedAt: Date.parse('2026-12-28T04:41:00Z'),
  };
  const waiting = derivePrAttention(
    { ...base, inboxAttention: prior },
    nextState,
    interval,
    request,
  )!;
  return { base, prior, nextState, request, waiting };
}

it('keeps a new head plus re-review request conservative until a later request covers the head', () => {
  const headA = 'a'.repeat(40);
  const headB = 'b'.repeat(40);
  const previousState: PrWatchState = {
    ...current,
    headSha: headA,
    observedAt: '2026-12-28T04:30:00Z',
    headObservedAt: '2026-12-28T04:30:00Z',
    detailObservedAt: '2026-12-28T04:30:00Z',
    commentsObservedAt: '2026-12-28T04:30:00Z',
    inboxAttention: {
      headSha: headA,
      observedAt: '2026-12-28T04:30:00Z',
      validUntil: '2026-12-28T04:40:00.000Z',
      complete: true,
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'action',
          evidence: 'changes_requested',
        },
      ],
    },
  };
  const next: PrWatchState = {
    ...previousState,
    headSha: headB,
    observedAt: '2026-12-28T04:45:00Z',
    headObservedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:45:00Z',
    commentsObservedAt: '2026-12-28T04:45:00Z',
  };
  const request = {
    headSha: headB,
    requestKey: 'r1',
    targetsCurrentHead: false,
    noThreads: true as const,
    rerequestedAt: Date.parse('2026-12-28T04:41:00Z'),
  };
  const first = derivePrAttention(previousState, next, interval, request);
  expect(first).toMatchObject({
    complete: false,
    reasons: [
      {
        kind: 'review',
        key: 'r1',
        state: 'unknown',
        evidence: 'head_updated',
      },
    ],
  });
  const previousLater: PrWatchState = {
    ...next,
    observedAt: '2026-12-28T04:50:00Z',
    detailObservedAt: '2026-12-28T04:50:00Z',
    commentsObservedAt: '2026-12-28T04:50:00Z',
    inboxAttention: first,
  };
  expect(
    derivePrAttention(previousLater, previousLater, interval, request)
      ?.reasons[0],
  ).toMatchObject({ state: 'unknown', evidence: 'head_updated' });
  expect(
    derivePrAttention(previousLater, previousLater, interval, {
      ...request,
      rerequestedAt: Date.parse('2026-12-28T04:46:00Z'),
    }),
  ).toMatchObject({
    complete: true,
    reasons: [
      {
        kind: 'review',
        key: 'r1',
        state: 'waiting',
        evidence: 'rerequested',
      },
    ],
  });
});

it('requires every blocking reviewer to be re-requested after the head baseline', () => {
  const base: PrWatchState = {
    ...current,
    observedAt: '2026-12-28T04:45:00Z',
    headObservedAt: '2026-12-28T04:38:00Z',
    commentsObservedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:45:00Z',
  };
  const previous: PrWatchState = {
    ...base,
    observedAt: '2026-12-28T04:38:00Z',
    detailObservedAt: '2026-12-28T04:38:00Z',
    commentsObservedAt: '2026-12-28T04:38:00Z',
    inboxAttention: {
      headSha,
      observedAt: '2026-12-28T04:38:00Z',
      validUntil: '2026-12-28T04:48:00.000Z',
      complete: false,
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'unknown',
          evidence: 'head_updated',
        },
      ],
    },
  };
  expect(
    derivePrAttention(previous, base, interval, {
      ...review,
      rerequestedAt: Date.parse('2026-12-28T04:41:00Z'),
      reviewerRerequests: [
        Date.parse('2026-12-28T04:10:00Z'),
        Date.parse('2026-12-28T04:41:00Z'),
      ],
    }),
  ).toMatchObject({
    complete: false,
    reasons: [{ state: 'unknown', evidence: 'head_updated' }],
  });
  expect(
    derivePrAttention(previous, base, interval, {
      ...review,
      rerequestedAt: Date.parse('2026-12-28T04:41:00Z'),
      reviewerRerequests: [
        Date.parse('2026-12-28T04:39:00Z'),
        Date.parse('2026-12-28T04:41:00Z'),
      ],
    }),
  ).toMatchObject({
    complete: true,
    reasons: [{ state: 'waiting', evidence: 'rerequested' }],
  });
});

it('confirms requests spanning multiple same-head polls against the preserved baseline', () => {
  const baseline: PrWatchState = {
    ...current,
    observedAt: '2026-12-28T04:38:00Z',
    headObservedAt: '2026-12-28T04:38:00Z',
    detailObservedAt: '2026-12-28T04:38:00Z',
    commentsObservedAt: '2026-12-28T04:38:00Z',
  };
  const partial = derivePrAttention(undefined, baseline, interval, review)!;
  const firstPoll: PrWatchState = {
    ...current,
    observedAt: '2026-12-28T04:40:00Z',
    headObservedAt: '2026-12-28T04:38:00Z',
    detailObservedAt: '2026-12-28T04:40:00Z',
    commentsObservedAt: '2026-12-28T04:40:00Z',
    inboxAttention: partial,
  };
  const secondPoll: PrWatchState = {
    ...firstPoll,
    observedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:45:00Z',
    commentsObservedAt: '2026-12-28T04:45:00Z',
  };
  expect(
    derivePrAttention(firstPoll, secondPoll, interval, {
      ...review,
      rerequestedAt: Date.parse('2026-12-28T04:41:00Z'),
      reviewerRerequests: [
        Date.parse('2026-12-28T04:39:00Z'),
        Date.parse('2026-12-28T04:41:00Z'),
      ],
    }),
  ).toMatchObject({
    complete: true,
    reasons: [{ state: 'waiting', evidence: 'rerequested' }],
  });
});

it('reuses waiting evidence across skipped comments after an incomplete prior tick', () => {
  const { nextState, waiting } = waitingChain();
  const previous: PrWatchState = {
    ...nextState,
    inboxAttention: { ...waiting, complete: false },
  };
  const skippedState: PrWatchState = {
    ...previous,
    observedAt: '2026-12-28T04:50:00Z',
    detailObservedAt: '2026-12-28T04:50:00Z',
  };
  expect(
    derivePrAttention(
      previous,
      skippedState,
      interval,
      undefined,
      undefined,
      true,
    ),
  ).toMatchObject({
    complete: true,
    validUntil: '2026-12-28T05:00:00.000Z',
    reasons: [{ state: 'waiting', evidence: 'rerequested' }],
  });
});

it('keeps a waiting review complete through mergeable unknowns', () => {
  const { nextState, waiting } = waitingChain();
  const unknownState: PrWatchState = {
    ...nextState,
    observedAt: '2026-12-28T04:50:00Z',
    detailObservedAt: '2026-12-28T04:50:00Z',
    mergeableObserved: 'unknown',
    mergeStateStatus: 'unknown',
  };
  const tick1 = derivePrAttention(
    { ...unknownState, inboxAttention: waiting },
    unknownState,
    interval,
    undefined,
    undefined,
    true,
  );
  expect(tick1).toMatchObject({
    complete: true,
    reasons: [{ state: 'waiting' }],
  });
  const knownState: PrWatchState = {
    ...nextState,
    observedAt: '2026-12-28T04:55:00Z',
    detailObservedAt: '2026-12-28T04:55:00Z',
    mergeableObserved: 'mergeable',
    mergeStateStatus: 'blocked',
  };
  expect(
    derivePrAttention(
      { ...knownState, inboxAttention: tick1 },
      knownState,
      interval,
      undefined,
      undefined,
      true,
    ),
  ).toMatchObject({
    complete: true,
    reasons: [{ state: 'waiting' }],
  });
});

it('derives freshness per reason on comment-only and quiet detail ticks', () => {
  const t0 = '2026-12-28T04:45:00Z';
  const waiting: NonNullable<PrWatchState['inboxAttention']> = {
    headSha,
    observedAt: t0,
    validUntil: '2026-12-28T04:55:00.000Z',
    complete: true,
    reasons: [
      { kind: 'review', key: 'r1', state: 'waiting', evidence: 'rerequested' },
    ],
  };
  const previous: PrWatchState = {
    ...current,
    observedAt: t0,
    detailObservedAt: t0,
    commentsObservedAt: t0,
    inboxAttention: waiting,
  };
  const later = '2026-12-28T05:00:00Z';
  const commentOnly: PrWatchState = {
    ...previous,
    observedAt: later,
    detailObservedAt: t0,
    commentsObservedAt: later,
  };
  expect(
    derivePrAttention(previous, commentOnly, interval, {
      headSha,
      requestKey: 'r1',
      targetsCurrentHead: false,
      noThreads: true,
      rerequestedAt: Date.parse('2026-12-28T04:41:00Z'),
    }),
  ).toMatchObject({
    complete: true,
    validUntil: '2026-12-28T05:10:00.000Z',
    reasons: [{ state: 'waiting' }],
  });
  let state = previous;
  for (const minute of [5, 10, 15, 20, 25]) {
    const atIso = new Date(Date.parse(t0) + minute * 60000).toISOString();
    const next: PrWatchState = {
      ...state,
      observedAt: atIso,
      detailObservedAt: atIso,
      commentsObservedAt: t0,
    };
    const summary = derivePrAttention(
      state,
      next,
      interval,
      undefined,
      undefined,
      true,
    )!;
    expect(summary).toMatchObject({
      complete: true,
      reasons: [{ state: 'waiting' }],
    });
    expect(Date.parse(summary.validUntil)).toBeGreaterThanOrEqual(
      Date.parse(atIso),
    );
    state = { ...next, inboxAttention: summary };
  }
});

it('uses the earliest required observation expiry when comment and detail reasons coexist', () => {
  const state: PrWatchState = {
    ...current,
    observedAt: '2026-12-28T04:45:00Z',
    commentsObservedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:40:00Z',
    checks: 'failing',
    mergeableObserved: 'conflicting',
    mergeStateStatus: 'behind',
  };
  const summary = derivePrAttention(undefined, state, interval, {
    headSha,
    requestKey: 'r1',
    targetsCurrentHead: true,
    noThreads: true,
  });
  expect(summary).toMatchObject({
    complete: true,
    validUntil: '2026-12-28T04:50:00.000Z',
  });
  expect(summary?.reasons.map((reason) => reason.kind)).toEqual([
    'review',
    'ci',
    'conflict',
    'behind',
  ]);
  const commentsEarlier: PrWatchState = {
    ...state,
    observedAt: '2026-12-28T04:50:00.000Z',
    detailObservedAt: '2026-12-28T04:50:00.000Z',
    commentsObservedAt: '2026-12-28T04:45:00.000Z',
  };
  expect(
    derivePrAttention(undefined, commentsEarlier, interval, {
      headSha,
      requestKey: 'r1',
      targetsCurrentHead: true,
      noThreads: true,
    }),
  ).toMatchObject({
    complete: true,
    validUntil: '2026-12-28T04:55:00.000Z',
  });
});

it('marks a fresh comment waiting summary incomplete when a required detail reason is stale', () => {
  const state: PrWatchState = {
    ...current,
    observedAt: '2026-12-28T04:55:00.000Z',
    commentsObservedAt: '2026-12-28T04:55:00.000Z',
    detailObservedAt: '2026-12-28T04:40:00.000Z',
    checks: 'failing',
    failingChecks: ['ci'],
  };
  const summary = derivePrAttention(undefined, state, interval, {
    headSha,
    requestKey: 'r1',
    targetsCurrentHead: true,
    noThreads: true,
  });
  expect(summary).toMatchObject({
    complete: false,
    validUntil: '2026-12-28T04:50:00.000Z',
  });
  expect(summary?.reasons.find((reason) => reason.kind === 'ci')).toMatchObject(
    { state: 'action', evidence: 'checks_failed' },
  );
});

it('does not confirm a re-review timestamped after the observation', () => {
  const prior = derivePrAttention(undefined, current, interval, review)!;
  const restored = parsePrWatchState({ ...current, inboxAttention: prior })!;
  const later = { ...current, observedAt: '2026-12-28T04:45:00Z' };
  expect(
    derivePrAttention(restored, later, interval, {
      ...review,
      rerequestedAt: Date.parse('2026-12-28T04:45:01Z'),
    }),
  ).toMatchObject({
    complete: false,
    reasons: [{ state: 'unknown', evidence: 'prior_review' }],
  });
});

it('keeps recheck_requested evidence across a second failed comment read and recovers waiting', () => {
  const { nextState, waiting, request } = waitingChain();
  const withWaiting: PrWatchState = { ...nextState, inboxAttention: waiting };
  const failed1 = derivePrAttention(
    withWaiting,
    {
      ...nextState,
      observedAt: '2026-12-28T04:50:00Z',
      detailObservedAt: '2026-12-28T04:50:00Z',
    },
    interval,
  )!;
  expect(failed1.reasons[0]).toMatchObject({
    state: 'unknown',
    evidence: 'recheck_requested',
  });
  const failed2State: PrWatchState = {
    ...nextState,
    observedAt: '2026-12-28T04:55:00Z',
    detailObservedAt: '2026-12-28T04:55:00Z',
    inboxAttention: failed1,
  };
  const failed2 = derivePrAttention(
    failed2State,
    {
      ...failed2State,
      observedAt: '2026-12-28T04:55:00Z',
      detailObservedAt: '2026-12-28T04:55:00Z',
    },
    interval,
  )!;
  expect(failed2.reasons[0]).toMatchObject({
    state: 'unknown',
    evidence: 'recheck_requested',
  });
  const recoveredState: PrWatchState = {
    ...failed2State,
    observedAt: '2026-12-28T04:55:00Z',
    detailObservedAt: '2026-12-28T04:55:00Z',
    commentsObservedAt: '2026-12-28T04:55:00Z',
    inboxAttention: failed2,
  };
  expect(
    derivePrAttention(recoveredState, recoveredState, interval, {
      ...request,
      rerequestedAt: Date.parse('2026-12-28T04:41:00Z'),
    })?.reasons[0],
  ).toMatchObject({ state: 'waiting', evidence: 'rerequested' });
});

it('downgrades a prior action review across a head change to unknown/head_updated', () => {
  const actionSummary = derivePrAttention(undefined, current, interval, {
    ...review,
    targetsCurrentHead: true,
    noThreads: true,
  })!;
  expect(actionSummary.reasons[0]).toMatchObject({
    state: 'action',
    evidence: 'changes_requested',
  });
  const previous: PrWatchState = {
    ...current,
    inboxAttention: actionSummary,
  };
  const headB = 'b'.repeat(40);
  const changed: PrWatchState = {
    ...previous,
    headSha: headB,
    observedAt: '2026-12-28T04:45:00Z',
    headObservedAt: '2026-12-28T04:45:00Z',
    commentsObservedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:45:00Z',
  };
  expect(
    derivePrAttention(previous, changed, interval, {
      headSha: headB,
      requestKey: 'r1',
      targetsCurrentHead: false,
      noThreads: true,
    })?.reasons[0],
  ).toMatchObject({ state: 'unknown', evidence: 'head_updated' });
});

it('keeps a current-head blocking review in action when the sample targets the current head', () => {
  const sample = {
    headSha,
    requestKey: 'r2',
    targetsCurrentHead: true,
    noThreads: true as const,
    rerequestedAt: Date.parse('2026-12-28T04:41:00Z'),
  };
  expect(
    derivePrAttention(undefined, current, interval, sample)?.reasons[0],
  ).toMatchObject({
    kind: 'review',
    key: 'r2',
    state: 'action',
    evidence: 'changes_requested',
  });
  const waiting: NonNullable<PrWatchState['inboxAttention']> = {
    headSha,
    observedAt,
    validUntil: '2026-12-28T04:50:00.000Z',
    complete: true,
    reasons: [
      { kind: 'review', key: 'r2', state: 'waiting', evidence: 'rerequested' },
    ],
  };
  const previous: PrWatchState = { ...current, inboxAttention: waiting };
  expect(
    derivePrAttention(
      previous,
      { ...current, observedAt: '2026-12-28T04:45:00Z' },
      interval,
      sample,
    )?.reasons[0],
  ).toMatchObject({ state: 'action', evidence: 'changes_requested' });
});

it('rotates unverified CI identity when the failing check set changes', () => {
  const firstState: PrWatchState = {
    ...current,
    checks: 'failing',
    failingChecks: ['build'],
  };
  const first = derivePrAttention(undefined, firstState, interval, review)!;
  expect(first.reasons.find((r) => r.kind === 'ci')).toMatchObject({
    key: 'ci:2026-12-28T04:40:00.000Z',
    state: 'action',
    evidence: 'checks_failed',
  });
  const nextTime = '2026-12-28T04:45:00.000Z';
  const changedState: PrWatchState = {
    ...firstState,
    failingChecks: ['lint'],
    observedAt: nextTime,
    detailObservedAt: nextTime,
    commentsObservedAt: nextTime,
  };
  const changed = derivePrAttention(
    { ...firstState, inboxAttention: first },
    changedState,
    interval,
    review,
  )!;
  const changedKey = changed.reasons.find((r) => r.kind === 'ci')?.key;
  expect(changedKey).toBe('ci:2026-12-28T04:45:00.000Z');
  expect(changedKey).not.toBe('ci:2026-12-28T04:40:00.000Z');
  const unchanged = derivePrAttention(
    { ...changedState, inboxAttention: changed },
    {
      ...changedState,
      observedAt: '2026-12-28T04:50:00.000Z',
      detailObservedAt: '2026-12-28T04:50:00.000Z',
      commentsObservedAt: '2026-12-28T04:50:00.000Z',
    },
    interval,
    review,
  )!;
  expect(unchanged.reasons.find((r) => r.kind === 'ci')?.key).toBe(changedKey);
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
    'ci:9001:1',
  )!;
  expect(ciKeyOf(first)).toBe('ci:9001:1');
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
  expect(ciKeyOf(repeat)).toBe('ci:9001:1');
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

it('pins a first-observation changes_requested review and a cleared recurrence key', () => {
  const first = derivePrAttention(undefined, current, interval);
  expect(first?.reasons[0]).toMatchObject({
    kind: 'review',
    key: 'review',
    state: 'action',
    evidence: 'changes_requested',
  });
  const previous: PrWatchState = {
    ...current,
    observedAt: '2026-12-28T04:35:00Z',
    inboxAttention: {
      headSha,
      observedAt: '2026-12-28T04:35:00Z',
      validUntil: '2026-12-28T04:45:00.000Z',
      complete: true,
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'cleared',
          evidence: 'review_resolved',
        },
      ],
    },
  };
  const recurring = derivePrAttention(
    previous,
    { ...current, observedAt: '2026-12-28T04:40:00Z' },
    interval,
  );
  expect(recurring?.reasons[0]).toMatchObject({
    kind: 'review',
    key: 'review:2026-12-28T04:40:00Z',
    state: 'action',
    evidence: 'changes_requested',
  });
});

it('evaluates a non-changes_requested review sample with and without current-head targeting', () => {
  const state: PrWatchState = {
    ...current,
    reviewDecision: 'review_required',
  };
  expect(
    derivePrAttention(undefined, state, interval, {
      headSha,
      requestKey: 'r1',
      targetsCurrentHead: true,
      noThreads: true,
    })?.reasons[0],
  ).toMatchObject({
    kind: 'review',
    key: 'r1',
    state: 'action',
    evidence: 'changes_requested',
  });
  expect(
    derivePrAttention(undefined, state, interval, {
      headSha,
      requestKey: 'r1',
      targetsCurrentHead: false,
      noThreads: true,
    })?.reasons[0],
  ).toMatchObject({
    kind: 'review',
    key: 'r1',
    state: 'unknown',
    evidence: 'prior_review',
  });
});

it('keeps cleared and unresolved thread reasons across skipped comments', () => {
  const clearedSummary: NonNullable<PrWatchState['inboxAttention']> = {
    headSha,
    observedAt,
    validUntil: '2026-12-28T04:50:00.000Z',
    complete: true,
    reasons: [
      {
        kind: 'thread',
        key: 't1',
        state: 'cleared',
        evidence: 'threads_resolved',
      },
    ],
  };
  const clearedState: PrWatchState = {
    ...current,
    reviewDecision: 'approved',
    checks: 'passing',
    inboxAttention: clearedSummary,
  };
  const clearedNext: PrWatchState = {
    ...clearedState,
    observedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:45:00Z',
  };
  expect(
    derivePrAttention(
      clearedState,
      clearedNext,
      interval,
      undefined,
      undefined,
      true,
    ),
  ).toMatchObject({
    complete: true,
    reasons: [
      {
        kind: 'thread',
        key: 't1',
        state: 'cleared',
        evidence: 'threads_resolved',
      },
    ],
  });
  const actionSummary: NonNullable<PrWatchState['inboxAttention']> = {
    ...clearedSummary,
    reasons: [
      { kind: 'thread', key: 't1', state: 'action', evidence: 'unresolved' },
    ],
  };
  const actionState: PrWatchState = {
    ...clearedState,
    unresolvedReviewThreads: 1,
    inboxAttention: actionSummary,
  };
  expect(
    derivePrAttention(
      actionState,
      {
        ...actionState,
        observedAt: '2026-12-28T04:45:00Z',
        detailObservedAt: '2026-12-28T04:45:00Z',
      },
      interval,
      undefined,
      undefined,
      true,
    )?.reasons[0],
  ).toMatchObject({ kind: 'thread', key: 't1', state: 'action' });
});

it('retains conflict and behind blockers on unknown mergeability and handles legacy mergeable', () => {
  const sample = { headSha, noThreads: true, noRequests: true } as const;
  const blocked: PrWatchState = {
    ...current,
    reviewDecision: 'approved',
    checks: 'passing',
    mergeableObserved: 'conflicting',
    mergeStateStatus: 'behind',
  };
  const first = derivePrAttention(undefined, blocked, interval, sample)!;
  const previous: PrWatchState = { ...blocked, inboxAttention: first };
  const unknownState: PrWatchState = {
    ...blocked,
    observedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:45:00Z',
    commentsObservedAt: '2026-12-28T04:45:00Z',
    mergeableObserved: 'unknown',
    mergeStateStatus: 'unknown',
  };
  const unknownSameHead = derivePrAttention(
    previous,
    unknownState,
    interval,
    sample,
  );
  expect(unknownSameHead).toMatchObject({
    complete: false,
    reasons: [
      { kind: 'conflict', state: 'action', evidence: 'conflicting' },
      { kind: 'behind', state: 'action', evidence: 'behind' },
    ],
  });
  const headB = 'b'.repeat(40);
  const unknownChangedHead = derivePrAttention(
    previous,
    { ...unknownState, headSha: headB },
    interval,
    { ...sample, headSha: headB },
  );
  expect(unknownChangedHead?.reasons).toMatchObject([
    { kind: 'conflict', state: 'unknown', evidence: 'incomplete' },
    { kind: 'behind', state: 'unknown', evidence: 'incomplete' },
  ]);
  const legacy = derivePrAttention(
    undefined,
    {
      ...blocked,
      mergeableObserved: undefined,
      mergeStateStatus: undefined,
      mergeable: 'conflicting',
    } as PrWatchState,
    interval,
    sample,
  );
  expect(legacy?.reasons.find((r) => r.kind === 'conflict')).toMatchObject({
    state: 'unknown',
    evidence: 'incomplete',
  });
});

it('downgrades a prior action onto unknown/incomplete across a head change without samples', () => {
  const actionSummary = derivePrAttention(undefined, current, interval, {
    ...review,
    targetsCurrentHead: true,
    noThreads: true,
  })!;
  const previous: PrWatchState = {
    ...current,
    inboxAttention: actionSummary,
  };
  const headB = 'b'.repeat(40);
  const changed: PrWatchState = {
    ...previous,
    headSha: headB,
    observedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:45:00Z',
    commentsObservedAt: '2026-12-28T04:45:00Z',
  };
  expect(
    derivePrAttention(previous, changed, interval, undefined)?.reasons[0],
  ).toMatchObject({ kind: 'review', state: 'unknown', evidence: 'incomplete' });
  const threadAction = derivePrAttention(
    undefined,
    { ...current, unresolvedReviewThreads: 1 },
    interval,
    {
      headSha,
      requestKey: 'r1',
      targetsCurrentHead: true,
      threadKey: 't1',
    },
  )!;
  const threadPrevious: PrWatchState = {
    ...current,
    unresolvedReviewThreads: 1,
    inboxAttention: threadAction,
  };
  const threadChanged: PrWatchState = {
    ...threadPrevious,
    headSha: headB,
    observedAt: '2026-12-28T04:45:00Z',
    detailObservedAt: '2026-12-28T04:45:00Z',
    commentsObservedAt: '2026-12-28T04:45:00Z',
  };
  delete (threadChanged as { unresolvedReviewThreads?: number })
    .unresolvedReviewThreads;
  const threadReasons = derivePrAttention(
    threadPrevious,
    threadChanged,
    interval,
  )?.reasons;
  expect(
    threadReasons?.find((reason) => reason.kind === 'thread'),
  ).toMatchObject({ state: 'unknown', evidence: 'incomplete' });
});

it('rejects every reuse guard mismatch on skipped comments', () => {
  const { nextState, waiting } = waitingChain();
  const previous: PrWatchState = { ...nextState, inboxAttention: waiting };
  const skipped = (state: PrWatchState, prior = previous) =>
    derivePrAttention(prior, state, interval, undefined, undefined, true);
  const base = {
    ...nextState,
    observedAt: '2026-12-28T04:50:00Z',
    detailObservedAt: '2026-12-28T04:50:00Z',
  };
  for (const [state, prior] of [
    [
      base,
      { ...previous, inboxAttention: { ...waiting, headSha: 'a'.repeat(40) } },
    ],
    [{ ...base, headSha: 'b'.repeat(40) }, previous],
    [{ ...base, reviewDecision: 'approved' as const }, previous],
    [{ ...base, unresolvedReviewThreads: 1 }, previous],
    [{ ...base, unresolvedReviewThreadsTruncated: true as const }, previous],
    [{ ...base, commentsObservedAt: '2026-12-28T04:45:00.000Z' }, previous],
    [{ ...base, commentsObservedAt: undefined }, previous],
  ] as Array<[PrWatchState, PrWatchState]>) {
    const summary = skipped(state, prior);
    expect(summary?.complete).toBe(false);
    expect(
      summary?.reasons.find((reason) => reason.kind === 'review')?.state,
    ).not.toBe('waiting');
  }
});

it('reports complete detail-only summaries with no review reasons', () => {
  const state: PrWatchState = {
    ...current,
    reviewDecision: 'approved',
    checks: 'failing',
    mergeableObserved: 'conflicting',
    mergeStateStatus: 'behind',
  };
  const summary = derivePrAttention(undefined, state, interval, {
    headSha,
    noThreads: true,
    noRequests: true,
  });
  expect(summary).toMatchObject({ complete: true });
  expect(summary?.reasons.map((reason) => reason.kind)).toEqual([
    'ci',
    'conflict',
    'behind',
  ]);
  const clearedPrevious: PrWatchState = {
    ...current,
    reviewDecision: 'approved',
    checks: 'failing',
    inboxAttention: {
      headSha,
      observedAt,
      validUntil: '2026-12-28T04:50:00.000Z',
      complete: true,
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'waiting',
          evidence: 'rerequested',
        },
      ],
    },
  };
  const cleared = derivePrAttention(
    clearedPrevious,
    {
      ...clearedPrevious,
      observedAt: '2026-12-28T04:45:00Z',
      detailObservedAt: '2026-12-28T04:45:00Z',
      commentsObservedAt: '2026-12-28T04:45:00Z',
    },
    interval,
    { headSha, noThreads: true, noRequests: true },
  );
  expect(cleared).toMatchObject({
    complete: true,
    reasons: [
      { kind: 'review', state: 'cleared', evidence: 'review_resolved' },
      { kind: 'ci', state: 'action', evidence: 'checks_failed' },
    ],
  });
});
