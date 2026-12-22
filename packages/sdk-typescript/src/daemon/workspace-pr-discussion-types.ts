/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY =
  'workspace_github_pr_discussion' as const;

export interface DaemonGitHubPrDiscussionComment {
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

export interface DaemonGitHubPrReviewThreadComment {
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

export interface DaemonGitHubPrReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path?: string;
  line?: number;
  originalLine?: number;
  diffSide?: 'LEFT' | 'RIGHT';
  comments: DaemonGitHubPrReviewThreadComment[];
  commentsTruncated?: boolean;
}

export interface DaemonGitHubPrDiscussion {
  number: number;
  url: string;
  title: string;
  author: string;
  createdAt?: string;
  updatedAt?: string;
  headSha?: string;
  body: string;
  bodyTruncated?: boolean;
  comments: DaemonGitHubPrDiscussionComment[];
  commentsHasMore: boolean;
  commentsBeforeCursor?: string;
  commentsTotalCount?: number;
  reviewsTruncated?: boolean;
  reviewThreads: DaemonGitHubPrReviewThread[];
  reviewThreadsTruncated?: boolean;
}

export interface DaemonGitHubPrDiscussionResponse {
  v: 1;
  workspaceCwd: string;
  fetchedAt: number;
  discussion: DaemonGitHubPrDiscussion;
}

export interface DaemonWorkspacePrCreateCommentRequest {
  body: string;
}

export interface DaemonWorkspacePrCreateCommentResult {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isPositiveInt(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isOptionalPositiveInt(value: unknown): boolean {
  return value === undefined || isPositiveInt(value);
}

function isOptionalNonNegativeInt(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  );
}

function isNonNegativeFiniteNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isDaemonGitHubPrDiscussionComment(
  value: unknown,
): value is DaemonGitHubPrDiscussionComment {
  if (!isRecord(value)) return false;
  return (
    typeof value['id'] === 'string' &&
    (value['kind'] === 'issue_comment' || value['kind'] === 'review') &&
    typeof value['author'] === 'string' &&
    isOptionalString(value['authorAssociation']) &&
    typeof value['createdAt'] === 'string' &&
    isOptionalString(value['updatedAt']) &&
    isOptionalString(value['state']) &&
    isOptionalString(value['commitOid']) &&
    typeof value['body'] === 'string' &&
    isOptionalBoolean(value['bodyTruncated']) &&
    isOptionalBoolean(value['isMinimized']) &&
    isOptionalString(value['url'])
  );
}

function isDaemonGitHubPrReviewThreadComment(
  value: unknown,
): value is DaemonGitHubPrReviewThreadComment {
  if (!isRecord(value)) return false;
  return (
    typeof value['id'] === 'string' &&
    typeof value['author'] === 'string' &&
    isOptionalString(value['authorAssociation']) &&
    typeof value['createdAt'] === 'string' &&
    isOptionalString(value['updatedAt']) &&
    typeof value['body'] === 'string' &&
    isOptionalBoolean(value['bodyTruncated']) &&
    isOptionalString(value['diffHunk']) &&
    isOptionalString(value['url'])
  );
}

function isDaemonGitHubPrReviewThread(
  value: unknown,
): value is DaemonGitHubPrReviewThread {
  if (!isRecord(value)) return false;
  const diffSide = value['diffSide'];
  return (
    typeof value['id'] === 'string' &&
    typeof value['isResolved'] === 'boolean' &&
    typeof value['isOutdated'] === 'boolean' &&
    isOptionalString(value['path']) &&
    isOptionalPositiveInt(value['line']) &&
    isOptionalPositiveInt(value['originalLine']) &&
    (diffSide === undefined || diffSide === 'LEFT' || diffSide === 'RIGHT') &&
    Array.isArray(value['comments']) &&
    value['comments'].every(isDaemonGitHubPrReviewThreadComment) &&
    isOptionalBoolean(value['commentsTruncated'])
  );
}

function isDaemonGitHubPrDiscussion(
  value: unknown,
): value is DaemonGitHubPrDiscussion {
  if (!isRecord(value)) return false;
  return (
    isPositiveInt(value['number']) &&
    typeof value['url'] === 'string' &&
    typeof value['title'] === 'string' &&
    typeof value['author'] === 'string' &&
    isOptionalString(value['createdAt']) &&
    isOptionalString(value['updatedAt']) &&
    isOptionalString(value['headSha']) &&
    typeof value['body'] === 'string' &&
    isOptionalBoolean(value['bodyTruncated']) &&
    Array.isArray(value['comments']) &&
    value['comments'].every(isDaemonGitHubPrDiscussionComment) &&
    typeof value['commentsHasMore'] === 'boolean' &&
    isOptionalString(value['commentsBeforeCursor']) &&
    isOptionalNonNegativeInt(value['commentsTotalCount']) &&
    isOptionalBoolean(value['reviewsTruncated']) &&
    Array.isArray(value['reviewThreads']) &&
    value['reviewThreads'].every(isDaemonGitHubPrReviewThread) &&
    isOptionalBoolean(value['reviewThreadsTruncated'])
  );
}

export function isDaemonGitHubPrDiscussionResponse(
  value: unknown,
): value is DaemonGitHubPrDiscussionResponse {
  if (!isRecord(value)) return false;
  return (
    value['v'] === 1 &&
    typeof value['workspaceCwd'] === 'string' &&
    isNonNegativeFiniteNumber(value['fetchedAt']) &&
    isDaemonGitHubPrDiscussion(value['discussion'])
  );
}

export function isDaemonWorkspacePrCreateCommentResult(
  value: unknown,
): value is DaemonWorkspacePrCreateCommentResult {
  if (!isRecord(value)) return false;
  if (
    value['v'] !== 1 ||
    typeof value['workspaceCwd'] !== 'string' ||
    !isPositiveInt(value['prNumber'])
  ) {
    return false;
  }
  const comment = value['comment'];
  if (!isRecord(comment)) return false;
  return (
    typeof comment['id'] === 'string' &&
    typeof comment['author'] === 'string' &&
    typeof comment['createdAt'] === 'string' &&
    typeof comment['body'] === 'string' &&
    isOptionalString(comment['url'])
  );
}
