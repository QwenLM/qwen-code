/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PrAttention } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { GitHubPullRequestCommentActivity } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { PrWatchState } from '../server/pr-watch-store.js';

type Reason = PrAttention['reasons'][number];

export function derivePrAttention(
  previous: PrWatchState | undefined,
  current: PrWatchState,
  intervalMs: number,
  review?: GitHubPullRequestCommentActivity['attentionReview'],
  ciKey?: string,
): PrAttention | undefined {
  const { headSha, observedAt, detailObservedAt, commentsObservedAt } = current;
  if (!headSha || !observedAt || !detailObservedAt || current.state !== 'open')
    return undefined;
  const prior = previous?.inboxAttention;
  const reasons: Reason[] = [];
  const old = (kind: Reason['kind']) =>
    prior?.reasons.find((r) => r.kind === kind);
  const detailExpiry = Date.parse(detailObservedAt) + 2 * intervalMs;
  const commentsExpiry = commentsObservedAt
    ? Date.parse(commentsObservedAt) + 2 * intervalMs
    : 0;
  const fresh = commentsExpiry > Date.parse(observedAt);
  const sample =
    review?.headSha === headSha && commentsObservedAt && fresh
      ? review
      : undefined;
  const completeThreads =
    !!sample &&
    !current.unresolvedReviewThreadsTruncated &&
    (current.unresolvedReviewThreads ? !!sample.threadKey : !!sample.noThreads);

  function record(
    kind: Reason['kind'],
    state: Reason['state'],
    evidence: string,
    key?: string,
  ) {
    const last = old(kind);
    if (state === 'cleared' && !last) return;
    const generationKey =
      state === 'action' && last?.state === 'cleared'
        ? `${kind}:${observedAt}`
        : undefined;
    reasons.push({
      kind,
      key: key ?? generationKey ?? last?.key ?? kind,
      state,
      evidence,
    });
  }
  function incomplete(kind: Reason['kind']) {
    const last = old(kind);
    if (last?.state === 'action') reasons.push(last);
    else record(kind, 'unknown', 'incomplete');
  }

  const lastReview = old('review');
  if (current.reviewDecision === 'changes_requested' || sample?.requestKey) {
    const sameRequest = lastReview && lastReview.key === sample?.requestKey;
    // Only a request observed after this head was already known can cover it.
    const confirmed =
      sameRequest &&
      previous?.headSha === headSha &&
      sample?.rerequestedAt &&
      sample.rerequestedAt <= Date.parse(observedAt) &&
      (lastReview.state === 'waiting' ||
        sample.rerequestedAt > Date.parse(prior!.observedAt));
    if (!sample?.requestKey && lastReview) {
      if (
        !review &&
        fresh &&
        previous?.headSha === headSha &&
        lastReview.state === 'waiting'
      )
        reasons.push(lastReview);
      else incomplete('review');
    } else if (
      sample?.targetsCurrentHead === false &&
      completeThreads &&
      sample.noThreads &&
      (!lastReview ||
        confirmed ||
        (sameRequest &&
          (previous?.headSha !== headSha || lastReview.state !== 'action')))
    ) {
      if (confirmed)
        record('review', 'waiting', 'rerequested', sample.requestKey);
      else
        record(
          'review',
          'unknown',
          lastReview &&
            (previous?.headSha !== headSha ||
              lastReview.evidence === 'head_updated')
            ? 'head_updated'
            : 'prior_review',
          sample.requestKey,
        );
    } else
      record(
        'review',
        'action',
        'changes_requested',
        sample?.requestKey ?? 'review',
      );
  } else if (sample?.noRequests) record('review', 'cleared', 'review_resolved');
  else if (lastReview || previous?.reviewDecision === 'changes_requested')
    incomplete('review');

  if (current.unresolvedReviewThreads)
    record(
      'thread',
      'action',
      'unresolved',
      sample?.threadKey ??
        (!review &&
        previous?.headSha === headSha &&
        previous.unresolvedReviewThreads === current.unresolvedReviewThreads
          ? old('thread')?.key
          : undefined) ??
        'thread',
    );
  else if (completeThreads) record('thread', 'cleared', 'threads_resolved');
  else if (old('thread') || previous?.unresolvedReviewThreads)
    incomplete('thread');

  if (current.checks === 'failing')
    record('ci', 'action', 'checks_failed', ciKey ?? 'ci');
  else if (old('ci') || previous?.checks === 'failing') {
    if (current.checks === 'passing') record('ci', 'cleared', 'checks_passed');
    else if (current.checks === 'pending' && old('ci')?.state !== 'cleared')
      record('ci', 'waiting', 'checks_pending');
    else incomplete('ci');
  }
  if (
    current.mergeableObserved === 'conflicting' ||
    current.mergeStateStatus === 'dirty'
  )
    record('conflict', 'action', 'conflicting');
  else if (current.mergeableObserved === 'mergeable')
    record('conflict', 'cleared', 'mergeable');
  else if (old('conflict') || current.mergeable === 'conflicting')
    incomplete('conflict');
  if (current.mergeStateStatus === 'behind')
    record('behind', 'action', 'behind');
  else if (current.mergeStateStatus && current.mergeStateStatus !== 'unknown')
    record('behind', 'cleared', 'up_to_date');
  else if (old('behind')) incomplete('behind');

  if (!reasons.length) return undefined;
  return {
    headSha,
    observedAt,
    validUntil: new Date(
      sample ? Math.min(detailExpiry, commentsExpiry) : detailExpiry,
    ).toISOString(),
    complete:
      detailExpiry > Date.parse(observedAt) &&
      completeThreads &&
      !!(sample?.requestKey || sample?.noRequests) &&
      current.mergeableObserved !== 'unknown' &&
      !!current.mergeableObserved &&
      !!current.mergeStateStatus &&
      current.mergeStateStatus !== 'unknown' &&
      !reasons.some((r) => r.state === 'unknown'),
    reasons,
  };
}
