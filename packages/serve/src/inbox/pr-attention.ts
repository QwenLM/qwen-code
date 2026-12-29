/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PrAttention } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { GitHubPullRequestCommentActivity } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { PrWatchState } from '../server/pr-watch-store.js';

type Reason = PrAttention['reasons'][number];

const COMMENT_REASON_KINDS = new Set<Reason['kind']>(['review', 'thread']);

export function derivePrAttention(
  previous: PrWatchState | undefined,
  current: PrWatchState,
  intervalMs: number,
  review?: GitHubPullRequestCommentActivity['attentionReview'],
  ciKey?: string,
  commentsSkipped = false,
  ciFailure?: { runId: number; jobId: number },
): PrAttention | undefined {
  const { headSha, observedAt, detailObservedAt, commentsObservedAt } = current;
  if (!headSha || !observedAt || !detailObservedAt || current.state !== 'open')
    return undefined;
  const prior = previous?.inboxAttention;
  const reasons: Reason[] = [];
  const old = (kind: Reason['kind']) =>
    prior?.reasons.find((r) => r.kind === kind);
  const observedMs = Date.parse(observedAt);
  const headObservedAt =
    current.headObservedAt ??
    previous?.headObservedAt ??
    (previous?.headSha === headSha ? previous.observedAt : undefined);
  const headObservedMs = headObservedAt ? Date.parse(headObservedAt) : NaN;
  const detailExpiry = Date.parse(detailObservedAt) + 2 * intervalMs;
  const commentsExpiry = commentsObservedAt
    ? Date.parse(commentsObservedAt) + 2 * intervalMs
    : 0;
  const fresh = commentsExpiry > observedMs;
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
    if (last?.state === 'action' && prior?.headSha === headSha) {
      reasons.push(last);
    } else if (
      kind === 'review' &&
      (last?.state === 'waiting' || last?.evidence === 'recheck_requested')
    ) {
      record(
        kind,
        'unknown',
        prior?.headSha === headSha ? 'recheck_requested' : 'incomplete',
      );
    } else record(kind, 'unknown', 'incomplete');
  }

  const lastReview = old('review');
  // A matched remarks fingerprint revalidates the last sample without a query.
  const reuseComments =
    commentsSkipped &&
    !review &&
    !!prior &&
    prior.headSha === headSha &&
    !!commentsObservedAt &&
    previous?.commentsObservedAt === commentsObservedAt &&
    previous?.reviewDecision === current.reviewDecision &&
    previous?.unresolvedReviewThreads === current.unresolvedReviewThreads &&
    !current.unresolvedReviewThreadsTruncated;
  const rerequestTimes =
    sample?.reviewerRerequests ??
    (sample?.rerequestedAt !== undefined ? [sample.rerequestedAt] : []);
  const requestsCoverCurrentHead =
    rerequestTimes.length > 0 &&
    Number.isFinite(headObservedMs) &&
    rerequestTimes.every((at) => Number.isFinite(at) && at > headObservedMs);
  if (reuseComments && lastReview) reasons.push(lastReview);
  else if (
    current.reviewDecision === 'changes_requested' ||
    sample?.requestKey
  ) {
    const sameRequest = lastReview && lastReview.key === sample?.requestKey;
    const confirmed =
      sameRequest &&
      sample?.rerequestedAt &&
      sample.rerequestedAt <= observedMs &&
      requestsCoverCurrentHead;
    if (!sample?.requestKey && lastReview && lastReview.state !== 'cleared') {
      incomplete('review');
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
        confirmed && sample?.targetsCurrentHead === false
          ? 'recheck_requested'
          : 'changes_requested',
        sample?.requestKey,
      );
  } else if (sample?.noRequests) record('review', 'cleared', 'review_resolved');
  else if (lastReview || previous?.reviewDecision === 'changes_requested')
    incomplete('review');

  const lastThread = old('thread');
  if (reuseComments && lastThread) reasons.push(lastThread);
  else if (current.unresolvedReviewThreads)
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

  if (current.checks === 'failing') {
    const sameFailure =
      previous?.headSha === headSha &&
      previous.checks === 'failing' &&
      previous.failingChecksTotal === current.failingChecksTotal &&
      JSON.stringify(previous.failingChecks) ===
        JSON.stringify(current.failingChecks);
    const previousCiKey = old('ci')?.key;
    const sameCiRun =
      ciFailure !== undefined &&
      (() => {
        const match = previousCiKey
          ? /^ci:(\d+):(.+)$/.exec(previousCiKey)
          : null;
        if (!match || Number(match[1]) !== ciFailure.runId) return false;
        return match[2].startsWith('job:')
          ? match[2] === `job:${ciFailure.jobId}`
          : true;
      })();
    let key = ciKey;
    if (!key) {
      if (ciFailure) {
        key =
          sameFailure && sameCiRun && previousCiKey
            ? previousCiKey
            : !sameFailure && sameCiRun && previousCiKey
              ? `ci:${observedAt}`
              : `ci:${ciFailure.runId}:job:${ciFailure.jobId}`;
      } else {
        key = (sameFailure ? previousCiKey : undefined) ?? `ci:${observedAt}`;
      }
    }
    record('ci', 'action', 'checks_failed', key);
  } else if (old('ci') || previous?.checks === 'failing') {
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
  const hasCommentReasons = reasons.some((reason) =>
    COMMENT_REASON_KINDS.has(reason.kind),
  );
  const hasDetailReasons = reasons.some(
    (reason) => !COMMENT_REASON_KINDS.has(reason.kind),
  );
  const commentsComplete =
    reuseComments ||
    (completeThreads && !!(sample?.requestKey || sample?.noRequests));
  const detailComplete =
    detailExpiry > observedMs &&
    current.mergeableObserved !== 'unknown' &&
    !!current.mergeableObserved &&
    !!current.mergeStateStatus &&
    current.mergeStateStatus !== 'unknown';
  const expiries: number[] = [];
  if (hasCommentReasons) {
    expiries.push(reuseComments ? detailExpiry : commentsExpiry);
  }
  if (hasDetailReasons) expiries.push(detailExpiry);
  return {
    headSha,
    observedAt,
    validUntil: new Date(Math.min(...expiries)).toISOString(),
    complete:
      (!hasCommentReasons || commentsComplete) &&
      (!hasDetailReasons || detailComplete) &&
      !reasons.some((r) => r.state === 'unknown'),
    reasons,
  };
}
