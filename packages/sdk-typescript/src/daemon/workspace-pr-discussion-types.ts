/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY =
  'workspace_github_pr_discussion' as const;
export const WORKSPACE_GITHUB_PR_DISCUSSION_ACTIONS_CAPABILITY =
  'workspace_github_pr_discussion_actions' as const;

export const DAEMON_GITHUB_PR_REACTION_CONTENTS = [
  'THUMBS_UP',
  'THUMBS_DOWN',
  'LAUGH',
  'HOORAY',
  'CONFUSED',
  'HEART',
  'ROCKET',
  'EYES',
] as const;

export type DaemonGitHubPrReactionContent =
  (typeof DAEMON_GITHUB_PR_REACTION_CONTENTS)[number];

const REACTION_CONTENT_SET: ReadonlySet<string> = new Set(
  DAEMON_GITHUB_PR_REACTION_CONTENTS,
);

export interface DaemonGitHubPrReactionGroup {
  content: DaemonGitHubPrReactionContent;
  count: number;
  viewerHasReacted: boolean;
}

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
  reactionGroups?: DaemonGitHubPrReactionGroup[];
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
  reactionGroups?: DaemonGitHubPrReactionGroup[];
}

export interface DaemonGitHubPrReviewThread {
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
  comments: DaemonGitHubPrReviewThreadComment[];
  commentsTruncated?: boolean;
}

export interface DaemonGitHubPrDiscussion {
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
  reactionGroups?: DaemonGitHubPrReactionGroup[];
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

export interface DaemonWorkspacePrReviewThreadReplyRequest {
  body: string;
}

export interface DaemonWorkspacePrReviewThreadReplyResult {
  v: 1;
  workspaceCwd: string;
  prNumber: number;
  threadId: string;
  comment: DaemonGitHubPrReviewThreadComment;
}

export interface DaemonWorkspacePrReviewThreadResolutionRequest {
  resolved: boolean;
}

export interface DaemonWorkspacePrReviewThreadResolutionResult {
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

export type DaemonWorkspacePrReactionAction = 'add' | 'remove';

export interface DaemonWorkspacePrReactionRequest {
  subjectId: string;
  content: DaemonGitHubPrReactionContent;
  action: DaemonWorkspacePrReactionAction;
}

export interface DaemonWorkspacePrReactionResult {
  v: 1;
  workspaceCwd: string;
  prNumber: number;
  subjectId: string;
  content: DaemonGitHubPrReactionContent;
  viewerHasReacted: boolean;
  reactionGroups: DaemonGitHubPrReactionGroup[];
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

function isNonNegativeInt(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isDaemonGitHubPrReactionContent(
  value: unknown,
): value is DaemonGitHubPrReactionContent {
  return typeof value === 'string' && REACTION_CONTENT_SET.has(value);
}

function isDaemonGitHubPrReactionGroup(
  value: unknown,
): value is DaemonGitHubPrReactionGroup {
  if (!isRecord(value)) return false;
  return (
    isDaemonGitHubPrReactionContent(value['content']) &&
    isNonNegativeInt(value['count']) &&
    typeof value['viewerHasReacted'] === 'boolean'
  );
}

function isOptionalReactionGroups(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every(isDaemonGitHubPrReactionGroup))
  );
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
    isOptionalString(value['url']) &&
    isOptionalReactionGroups(value['reactionGroups'])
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
    isOptionalString(value['url']) &&
    isOptionalReactionGroups(value['reactionGroups'])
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
    isOptionalBoolean(value['viewerCanReply']) &&
    isOptionalBoolean(value['viewerCanResolve']) &&
    isOptionalBoolean(value['viewerCanUnresolve']) &&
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
    isOptionalString(value['id']) &&
    isPositiveInt(value['number']) &&
    typeof value['url'] === 'string' &&
    typeof value['title'] === 'string' &&
    typeof value['author'] === 'string' &&
    isOptionalString(value['createdAt']) &&
    isOptionalString(value['updatedAt']) &&
    isOptionalString(value['headSha']) &&
    typeof value['body'] === 'string' &&
    isOptionalBoolean(value['bodyTruncated']) &&
    isOptionalReactionGroups(value['reactionGroups']) &&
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

export function isDaemonWorkspacePrReviewThreadReplyResult(
  value: unknown,
): value is DaemonWorkspacePrReviewThreadReplyResult {
  if (!isRecord(value)) return false;
  return (
    value['v'] === 1 &&
    typeof value['workspaceCwd'] === 'string' &&
    isPositiveInt(value['prNumber']) &&
    typeof value['threadId'] === 'string' &&
    value['threadId'].length > 0 &&
    isDaemonGitHubPrReviewThreadComment(value['comment'])
  );
}

export function isDaemonWorkspacePrReviewThreadResolutionResult(
  value: unknown,
): value is DaemonWorkspacePrReviewThreadResolutionResult {
  if (!isRecord(value)) return false;
  if (
    value['v'] !== 1 ||
    typeof value['workspaceCwd'] !== 'string' ||
    !isPositiveInt(value['prNumber'])
  ) {
    return false;
  }
  const thread = value['thread'];
  if (!isRecord(thread)) return false;
  return (
    typeof thread['id'] === 'string' &&
    thread['id'].length > 0 &&
    typeof thread['isResolved'] === 'boolean' &&
    isOptionalBoolean(thread['viewerCanResolve']) &&
    isOptionalBoolean(thread['viewerCanUnresolve'])
  );
}

export function isDaemonWorkspacePrReactionResult(
  value: unknown,
): value is DaemonWorkspacePrReactionResult {
  if (!isRecord(value)) return false;
  return (
    value['v'] === 1 &&
    typeof value['workspaceCwd'] === 'string' &&
    isPositiveInt(value['prNumber']) &&
    typeof value['subjectId'] === 'string' &&
    value['subjectId'].length > 0 &&
    isDaemonGitHubPrReactionContent(value['content']) &&
    typeof value['viewerHasReacted'] === 'boolean' &&
    Array.isArray(value['reactionGroups']) &&
    value['reactionGroups'].every(isDaemonGitHubPrReactionGroup)
  );
}
