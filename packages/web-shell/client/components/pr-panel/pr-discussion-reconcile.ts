/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useState, type MutableRefObject } from 'react';
import type {
  PrDiscussionData,
  PrReactionContent,
  PrReactionGroup,
  PrReactionMutationResult,
  PrReviewThreadComment,
  PrReviewThreadReplyResult,
  PrReviewThreadResolutionResult,
} from './pr-discussion-types';

export interface PendingThreadReplyEntry {
  threadId: string;
  comment: PrReviewThreadComment;
  postedAtSeq: number;
}

export interface PendingThreadResolutionEntry {
  thread: PrReviewThreadResolutionResult['thread'];
  updatedAtSeq: number;
}

export interface PendingReactionEntry {
  subjectId: string;
  reactionGroups: PrReactionGroup[];
  updatedAtSeq: number;
}

export interface PendingDiscussionActionLedger {
  threadReplies: PendingThreadReplyEntry[];
  threadResolutions: PendingThreadResolutionEntry[];
  reactions: PendingReactionEntry[];
}

export function createEmptyDiscussionActionLedger(): PendingDiscussionActionLedger {
  return {
    threadReplies: [],
    threadResolutions: [],
    reactions: [],
  };
}

export function applyReviewThreadReplyToDiscussion(
  discussion: PrDiscussionData,
  threadId: string,
  comment: PrReviewThreadComment,
): PrDiscussionData {
  let changed = false;
  const nextThreads = discussion.reviewThreads.map((thread) => {
    if (thread.id !== threadId) return thread;
    if (thread.comments.some((item) => item.id === comment.id)) return thread;
    changed = true;
    return {
      ...thread,
      comments: [...thread.comments, comment],
    };
  });
  return changed ? { ...discussion, reviewThreads: nextThreads } : discussion;
}

export function applyReviewThreadResolutionToDiscussion(
  discussion: PrDiscussionData,
  threadUpdate: PrReviewThreadResolutionResult['thread'],
): PrDiscussionData {
  let changed = false;
  const nextThreads = discussion.reviewThreads.map((thread) => {
    if (thread.id !== threadUpdate.id) return thread;
    changed = true;
    return {
      ...thread,
      isResolved: threadUpdate.isResolved,
      ...(threadUpdate.viewerCanResolve !== undefined
        ? { viewerCanResolve: threadUpdate.viewerCanResolve }
        : {}),
      ...(threadUpdate.viewerCanUnresolve !== undefined
        ? { viewerCanUnresolve: threadUpdate.viewerCanUnresolve }
        : {}),
    };
  });
  return changed ? { ...discussion, reviewThreads: nextThreads } : discussion;
}

export function applyReactionGroupsToDiscussion(
  discussion: PrDiscussionData,
  subjectId: string,
  reactionGroups: PrReactionGroup[],
): PrDiscussionData {
  const nextGroups = reactionGroups.length > 0 ? reactionGroups : undefined;
  if (discussion.id === subjectId) {
    return { ...discussion, reactionGroups: nextGroups };
  }

  let commentChanged = false;
  const nextComments = discussion.comments.map((comment) => {
    if (comment.id !== subjectId) return comment;
    commentChanged = true;
    return { ...comment, reactionGroups: nextGroups };
  });
  if (commentChanged) {
    return { ...discussion, comments: nextComments };
  }

  let threadChanged = false;
  const nextThreads = discussion.reviewThreads.map((thread) => {
    let itemChanged = false;
    const nextThreadComments = thread.comments.map((comment) => {
      if (comment.id !== subjectId) return comment;
      itemChanged = true;
      return { ...comment, reactionGroups: nextGroups };
    });
    if (!itemChanged) return thread;
    threadChanged = true;
    return { ...thread, comments: nextThreadComments };
  });
  return threadChanged
    ? { ...discussion, reviewThreads: nextThreads }
    : discussion;
}

/**
 * Reconcile mutations that completed after an in-flight GET started so stale
 * responses never overwrite newly submitted thread replies, resolve state, or
 * reaction updates, while refreshes started after the mutation stay authoritative.
 */
export function reconcileDiscussionActions(
  fetched: PrDiscussionData,
  startedAtSeq: number,
  ledger: PendingDiscussionActionLedger,
): {
  discussion: PrDiscussionData;
  nextLedger: PendingDiscussionActionLedger;
} {
  let next = fetched;

  const remainingReplies = ledger.threadReplies.filter((entry) => {
    if (entry.postedAtSeq <= startedAtSeq) return false;
    const thread = next.reviewThreads.find((t) => t.id === entry.threadId);
    return (
      thread !== undefined &&
      !thread.comments.some((c) => c.id === entry.comment.id)
    );
  });
  for (const entry of remainingReplies) {
    next = applyReviewThreadReplyToDiscussion(
      next,
      entry.threadId,
      entry.comment,
    );
  }

  const remainingResolutions = ledger.threadResolutions.filter(
    (entry) => entry.updatedAtSeq > startedAtSeq,
  );
  for (const entry of remainingResolutions) {
    next = applyReviewThreadResolutionToDiscussion(next, entry.thread);
  }

  const remainingReactions = ledger.reactions.filter(
    (entry) => entry.updatedAtSeq > startedAtSeq,
  );
  for (const entry of remainingReactions) {
    next = applyReactionGroupsToDiscussion(
      next,
      entry.subjectId,
      entry.reactionGroups,
    );
  }

  return {
    discussion: next,
    nextLedger: {
      threadReplies: remainingReplies,
      threadResolutions: remainingResolutions,
      reactions: remainingReactions,
    },
  };
}

export interface UsePrDiscussionActionsOptions {
  aliveRef: MutableRefObject<boolean>;
  activePrKeyRef: MutableRefObject<string>;
  discussionEventSeqRef: MutableRefObject<number>;
  discussionActionLedgerRef: MutableRefObject<PendingDiscussionActionLedger>;
  discussionRef: MutableRefObject<PrDiscussionData | null>;
  fetchDiscussionRef: MutableRefObject<unknown>;
  setDiscussion: (next: PrDiscussionData | null) => void;
  loadDiscussion: (refresh: boolean) => Promise<void>;
  loadDecision: (refresh: boolean) => Promise<void>;
  replyToReviewThread?: (
    threadId: string,
    body: string,
  ) => Promise<PrReviewThreadReplyResult>;
  deliverReplySuccess?: (
    threadId: string,
    comment: PrReviewThreadComment,
  ) => void;
  setReviewThreadResolution?: (
    threadId: string,
    resolved: boolean,
  ) => Promise<PrReviewThreadResolutionResult>;
  toggleReaction?: (
    subjectId: string,
    content: PrReactionContent,
    action: 'add' | 'remove',
  ) => Promise<PrReactionMutationResult>;
}

export function usePrDiscussionActions({
  aliveRef,
  activePrKeyRef,
  discussionEventSeqRef,
  discussionActionLedgerRef,
  discussionRef,
  fetchDiscussionRef,
  setDiscussion,
  loadDiscussion,
  loadDecision,
  replyToReviewThread,
  deliverReplySuccess,
  setReviewThreadResolution,
  toggleReaction,
}: UsePrDiscussionActionsOptions) {
  const handleReplyToReviewThread = useCallback(
    async (threadId: string, body: string) => {
      if (!replyToReviewThread) return;
      const prKey = activePrKeyRef.current;
      const result = await replyToReviewThread(threadId, body);
      if (!aliveRef.current || activePrKeyRef.current !== prKey) {
        deliverReplySuccess?.(result.threadId, result.comment);
        return;
      }
      const postedAtSeq = ++discussionEventSeqRef.current;
      const ledger = discussionActionLedgerRef.current;
      ledger.threadReplies = [
        ...ledger.threadReplies.filter(
          (e) => e.comment.id !== result.comment.id,
        ),
        { threadId: result.threadId, comment: result.comment, postedAtSeq },
      ];
      const prev = discussionRef.current;
      if (prev) {
        const next = applyReviewThreadReplyToDiscussion(
          prev,
          result.threadId,
          result.comment,
        );
        discussionRef.current = next;
        setDiscussion(next);
      } else if (fetchDiscussionRef.current) {
        void loadDiscussion(true);
      }
    },
    [
      activePrKeyRef,
      aliveRef,
      deliverReplySuccess,
      discussionActionLedgerRef,
      discussionEventSeqRef,
      discussionRef,
      fetchDiscussionRef,
      loadDiscussion,
      replyToReviewThread,
      setDiscussion,
    ],
  );

  const handleSetReviewThreadResolution = useCallback(
    async (threadId: string, resolved: boolean) => {
      if (!setReviewThreadResolution) return;
      const prKey = activePrKeyRef.current;
      const result = await setReviewThreadResolution(threadId, resolved);
      if (!aliveRef.current || activePrKeyRef.current !== prKey) return;
      const updatedAtSeq = ++discussionEventSeqRef.current;
      const ledger = discussionActionLedgerRef.current;
      ledger.threadResolutions = [
        ...ledger.threadResolutions.filter(
          (e) => e.thread.id !== result.thread.id,
        ),
        { thread: result.thread, updatedAtSeq },
      ];
      const prev = discussionRef.current;
      if (prev) {
        const next = applyReviewThreadResolutionToDiscussion(
          prev,
          result.thread,
        );
        discussionRef.current = next;
        setDiscussion(next);
      }
      void loadDecision(true);
    },
    [
      activePrKeyRef,
      aliveRef,
      discussionActionLedgerRef,
      discussionEventSeqRef,
      discussionRef,
      loadDecision,
      setDiscussion,
      setReviewThreadResolution,
    ],
  );

  const [pendingReactionSubjectIds, setPendingReactionSubjectIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const pendingReactionSubjectsRef = useRef<Set<string>>(new Set());

  const handleToggleReaction = useCallback(
    async (
      subjectId: string,
      content: PrReactionContent,
      action: 'add' | 'remove',
    ) => {
      if (!toggleReaction) return;
      if (pendingReactionSubjectsRef.current.has(subjectId)) return;
      const prKey = activePrKeyRef.current;
      pendingReactionSubjectsRef.current.add(subjectId);
      setPendingReactionSubjectIds(new Set(pendingReactionSubjectsRef.current));
      try {
        const result = await toggleReaction(subjectId, content, action);
        if (!aliveRef.current || activePrKeyRef.current !== prKey) return;
        const updatedAtSeq = ++discussionEventSeqRef.current;
        const ledger = discussionActionLedgerRef.current;
        ledger.reactions = [
          ...ledger.reactions.filter((e) => e.subjectId !== result.subjectId),
          {
            subjectId: result.subjectId,
            reactionGroups: result.reactionGroups,
            updatedAtSeq,
          },
        ];
        const prev = discussionRef.current;
        if (prev) {
          const next = applyReactionGroupsToDiscussion(
            prev,
            result.subjectId,
            result.reactionGroups,
          );
          discussionRef.current = next;
          setDiscussion(next);
        }
      } finally {
        pendingReactionSubjectsRef.current.delete(subjectId);
        if (aliveRef.current) {
          setPendingReactionSubjectIds(
            new Set(pendingReactionSubjectsRef.current),
          );
        }
      }
    },
    [
      activePrKeyRef,
      aliveRef,
      discussionActionLedgerRef,
      discussionEventSeqRef,
      discussionRef,
      setDiscussion,
      toggleReaction,
    ],
  );

  return {
    handleReplyToReviewThread,
    handleSetReviewThreadResolution,
    handleToggleReaction,
    pendingReactionSubjectIds,
  };
}
