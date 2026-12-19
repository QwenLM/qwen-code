/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
}

export interface PrReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path?: string;
  line?: number;
  originalLine?: number;
  diffSide?: 'LEFT' | 'RIGHT';
  comments: PrReviewThreadComment[];
  commentsTruncated?: boolean;
}

export interface PrDiscussionData {
  number: number;
  url: string;
  title: string;
  author: string;
  createdAt?: string;
  updatedAt?: string;
  headSha?: string;
  body: string;
  bodyTruncated?: boolean;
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

export interface PrDiscussionAddToChatPayload {
  author: string;
  kind: 'pr_body' | 'issue_comment' | 'review' | 'review_thread';
  state?: string;
  path?: string;
  line?: number;
  commentUrl?: string;
  body: string;
}
