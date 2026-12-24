/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  type IndexedAutofixPrWatch,
  isPrOpenForAutofix,
  normalizePrUrlKey,
  summarizeSessionPrWatchStatus,
} from '../../utils/autofixPrWatches';
import {
  derivePrAttention,
  matchesHexShaPrefix,
  mergePrActivitySnapshots,
} from '../../utils/prAttention';
import {
  actionableVerification,
  isNoisePrComment,
  isProceduralChangesRequested,
} from '../../utils/pr-suggestions';
import {
  type EventInboxAckMap,
  isEventAcked,
  sessionErrorInboxKey,
} from '../event-inbox/event-inbox-model';
import { getSessionIdentity } from '../overview/overview-model';

export interface SessionActionContext {
  viewerLogin?: string;
  newCommentIds?: ReadonlyMap<string, string>;
  isNewComment?: (sessionId: string, pr: DaemonSessionPrInfo) => boolean;
  headByPr?: ReadonlyMap<string, string>;
  watchIndex?: ReadonlyMap<string, IndexedAutofixPrWatch>;
  inboxAcks?: Readonly<EventInboxAckMap>;
}

export type SessionActionState = 'actionable' | 'processing' | 'waiting';
export type SessionActionReason =
  | 'permission'
  | 'question'
  | 'turnError'
  | 'needsHuman'
  | 'conflict'
  | 'ci'
  | 'verify'
  | 'changes'
  | 'threads'
  | 'comment'
  | 'fixing'
  | 'pendingCi'
  | 'pendingReview'
  | 'pendingVerify';

export interface SessionActionItem {
  session: DaemonSessionSummary;
  prKey?: string;
  pr?: DaemonSessionPrInfo;
  state: SessionActionState;
  reasons: SessionActionReason[];
}

interface Binding {
  session: DaemonSessionSummary;
  pr: DaemonSessionPrInfo;
}

function ownership(pr: DaemonSessionPrInfo): number {
  if (pr.role === 'fix') return 3;
  if (pr.source === 'create' || pr.source === 'worktree') return 2;
  return pr.source === 'review' || pr.role ? 0 : 1;
}

export function mergeActionActivity(
  prs: readonly DaemonSessionPrInfo[],
  current?: string,
) {
  const snapshots = prs.flatMap(({ activity }) => {
    if (!activity || !Number.isFinite(Date.parse(activity.observedAt)))
      return [];
    if (
      current !== undefined &&
      !matchesHexShaPrefix(activity.headSha, current)
    )
      return [];
    return [activity];
  });
  snapshots.sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
  // Comment polling may be newer than the head observation on a stale clone.
  const latest = snapshots[0];
  const head =
    (current?.length ?? 0) > (latest?.headSha?.length ?? 0)
      ? current
      : (latest?.headSha ?? current);
  const sameHead = snapshots.filter((snapshot) =>
    head === undefined
      ? snapshot.headSha === undefined
      : matchesHexShaPrefix(snapshot.headSha, head),
  );
  const activity = mergePrActivitySnapshots(
    sameHead
      .filter(
        (snapshot) =>
          Date.parse(snapshot.observedAt) === Date.parse(latest.observedAt),
      )
      .map((snapshot) => ({ ...snapshot, headSha: head })),
  );
  if (activity && head) {
    let freshest = Date.parse(activity.observedAt);
    const polls: typeof sameHead = [];
    for (const snapshot of sameHead) {
      const at = Date.parse(snapshot.commentsObservedAt ?? '');
      if (!Number.isFinite(at) || at < freshest) continue;
      if (at > freshest) polls.length = 0;
      freshest = at;
      polls.push(snapshot);
    }
    const comments = mergePrActivitySnapshots(polls);
    if (comments) {
      activity.commentsObservedAt = comments.commentsObservedAt;
      activity.latestComment = comments.latestComment;
      activity.unresolvedReviewThreads = comments.unresolvedReviewThreads;
      activity.unresolvedReviewThreadsTruncated =
        comments.unresolvedReviewThreadsTruncated;
    }
  }
  return { activity, head };
}

function prAction(
  prKey: string,
  bindings: Binding[],
  context: SessionActionContext,
): SessionActionItem | undefined {
  const entry = context.watchIndex?.get(prKey);
  if (
    entry?.phase === 'merged' ||
    entry?.phase === 'closed' ||
    bindings.some(({ pr }) => !isPrOpenForAutofix(pr.state))
  )
    return;
  const preferred = bindings.reduce((a, b) =>
    ownership(b.pr) > ownership(a.pr) ? b : a,
  );
  const { activity, head } = mergeActionActivity(
    bindings.map(({ pr }) => pr),
    context.headByPr?.get(prKey),
  );
  const watch =
    entry &&
    context.watchIndex &&
    !entry.cloneHeadMismatch &&
    (head === undefined || matchesHexShaPrefix(entry.watch.headSha, head))
      ? summarizeSessionPrWatchStatus(context.watchIndex, [preferred.pr])
          ?.status
      : undefined;
  const watchOwner =
    entry?.workspaceCwd && (watch === 'fixing' || watch === 'needsHuman')
      ? bindings.find(
          ({ session }) =>
            session.workspaceCwd === entry.workspaceCwd &&
            session.sessionId === entry.watch.session,
        )
      : undefined;
  const owner = watchOwner ?? preferred;
  const pr = { ...owner.pr, activity };
  const attention = derivePrAttention(undefined, pr);
  const reasons: SessionActionReason[] = [];
  if (watch === 'needsHuman') reasons.push('needsHuman');
  if (attention.hasConflict) reasons.push('conflict');
  if (attention.hasFailingCi && attention.headSha) reasons.push('ci');
  if (actionableVerification(attention)) reasons.push('verify');
  if (
    attention.reviewDecision === 'changes_requested' &&
    !isProceduralChangesRequested(attention)
  )
    reasons.push('changes');
  const comment = attention.latestComment;
  if (!attention.commentsStale) {
    if (attention.unresolvedReviewThreadsCount > 0) reasons.push('threads');
    if (
      comment &&
      comment.id &&
      (context.isNewComment?.(owner.session.sessionId, pr) ??
        context.newCommentIds?.get(prKey) === comment.id) &&
      Number.isFinite(Date.parse(comment.createdAt)) &&
      (!context.viewerLogin?.trim() ||
        context.viewerLogin.trim().toLowerCase() !==
          comment.author?.trim().toLowerCase()) &&
      !isNoisePrComment(comment) &&
      comment.id !== attention.verification?.commentId &&
      !/^\s*(?:<!--\s*(?:pr-ui-verify|qwen-triage:verify)|(?:\*\*)?Sandboxed verification:\s*pass(?:ed)?\b)/i.test(
        comment.excerpt ?? '',
      )
    )
      reasons.push('comment');
  }
  let state: SessionActionState = 'actionable';
  if (watch === 'fixing' && head && !reasons.includes('comment')) {
    state = 'processing';
    if (!reasons.length) reasons.push('fixing');
  } else if (!reasons.length) {
    state = 'waiting';
    if (attention.hasPendingCi) reasons.push('pendingCi');
    if (attention.reviewDecision === 'review_required')
      reasons.push('pendingReview');
    if (
      attention.verificationMatchesHead &&
      attention.verification?.status === 'running'
    )
      reasons.push('pendingVerify');
  }
  if (reasons.length)
    return { session: owner.session, prKey, pr, state, reasons };
  return undefined;
}

export function buildSessionActionQueue(
  sessions: readonly DaemonSessionSummary[],
  context: SessionActionContext = {},
): SessionActionItem[] {
  const queue: SessionActionItem[] = [];
  const groups = new Map<string, Binding[]>();
  for (const session of sessions) {
    if (session.isArchived) continue;
    const reasons: SessionActionReason[] = [];
    if (session.isWaitingForPermission) reasons.push('permission');
    if (session.isWaitingForUserQuestion) reasons.push('question');
    if (
      session.hasTurnError &&
      !reasons.length &&
      !session.hasActivePrompt &&
      session.activeWorkState !== 'active'
    ) {
      const error = sessionErrorInboxKey(
        getSessionIdentity(session),
        session.parentSessionId,
        session.updatedAt,
      );
      if (!isEventAcked({ ...error, ackable: true }, context.inboxAcks ?? {}))
        reasons.push('turnError');
    }
    if (reasons.length) queue.push({ session, state: 'actionable', reasons });
    for (const pr of session.prs ?? []) {
      const key = normalizePrUrlKey(pr.url);
      if (!key) continue;
      const group = groups.get(key);
      if (group) group.push({ session, pr });
      else groups.set(key, [{ session, pr }]);
    }
  }
  for (const [key, bindings] of groups) {
    const item = prAction(key, bindings, context);
    if (item) queue.push(item);
  }
  return queue;
}
