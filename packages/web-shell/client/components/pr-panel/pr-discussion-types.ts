/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const PR_REACTION_CONTENTS = [
  'THUMBS_UP',
  'THUMBS_DOWN',
  'LAUGH',
  'HOORAY',
  'CONFUSED',
  'HEART',
  'ROCKET',
  'EYES',
] as const;

export type PrReactionContent = (typeof PR_REACTION_CONTENTS)[number];

export interface PrReactionGroup {
  content: PrReactionContent;
  count: number;
  viewerHasReacted: boolean;
}

export interface PrDiscussionComment {
  id: string;
  kind: 'issue_comment' | 'review';
  author: string;
  authorAssociation?: string;
  createdAt: string;
  updatedAt?: string;
  state?: string;
  commitOid?: string;
  body: string;
  bodyTruncated?: boolean;
  isMinimized?: boolean;
  url?: string;
  reactionGroups?: PrReactionGroup[];
}

export interface PrReviewThreadComment {
  id: string;
  author: string;
  authorAssociation?: string;
  createdAt: string;
  updatedAt?: string;
  body: string;
  bodyTruncated?: boolean;
  diffHunk?: string;
  url?: string;
  reactionGroups?: PrReactionGroup[];
}

export interface PrReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  viewerCanReply?: boolean;
  viewerCanResolve?: boolean;
  viewerCanUnresolve?: boolean;
  path?: string;
  line?: number;
  originalLine?: number;
  diffSide?: 'LEFT' | 'RIGHT';
  comments: PrReviewThreadComment[];
  commentsTruncated?: boolean;
}

export interface PrDiscussionData {
  id?: string;
  number: number;
  url: string;
  title: string;
  author: string;
  createdAt?: string;
  updatedAt?: string;
  headSha?: string;
  body: string;
  bodyTruncated?: boolean;
  reactionGroups?: PrReactionGroup[];
  comments: PrDiscussionComment[];
  commentsHasMore: boolean;
  commentsBeforeCursor?: string;
  commentsTotalCount?: number;
  reviewsTruncated?: boolean;
  reviewThreads: PrReviewThread[];
  reviewThreadsTruncated?: boolean;
}

export interface PrDiscussionResponse {
  v: 1;
  workspaceCwd: string;
  fetchedAt: number;
  discussion: PrDiscussionData;
}

export interface PrCreateCommentResult {
  v: 1;
  workspaceCwd: string;
  prNumber: number;
  comment: {
    id: string;
    author: string;
    createdAt: string;
    body: string;
    url?: string;
  };
}

export interface PrReviewThreadReplyResult {
  v: 1;
  workspaceCwd: string;
  prNumber: number;
  threadId: string;
  comment: PrReviewThreadComment;
}

export interface PrReviewThreadResolutionResult {
  v: 1;
  workspaceCwd: string;
  prNumber: number;
  thread: {
    id: string;
    isResolved: boolean;
    viewerCanResolve?: boolean;
    viewerCanUnresolve?: boolean;
  };
}

export interface PrReactionMutationResult {
  v: 1;
  workspaceCwd: string;
  prNumber: number;
  subjectId: string;
  content: PrReactionContent;
  viewerHasReacted: boolean;
  reactionGroups: PrReactionGroup[];
}

export interface PrDiscussionAddToChatPayload {
  author: string;
  kind: 'pr_body' | 'issue_comment' | 'review' | 'review_thread';
  state?: string;
  path?: string;
  line?: number;
  commentUrl?: string;
  body: string;
}
