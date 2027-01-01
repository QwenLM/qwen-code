/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { findGitRoot } from './gitUtils.js';
import {
  actionWorkingDirectoryError,
  classifyGhFailure,
  GH_ACTION_TIMEOUT_MS,
  GH_BLOCKING_REVIEWS_TIMEOUT_MS,
  ghHostDispatch,
  GITHUB_API_HEADERS,
  hasDisallowedMessageControlChar,
  isValidGitHubHeadSha,
  isValidGitHubReviewId,
  parseGitHubPullRequestTarget,
  type GitHubPrActionFailureReason,
} from './github-pr-actions.js';
import { resolveWorkspacePullRequestUrl } from './github-pr-maintainer-actions.js';
import {
  canonicalGhRepoArg,
  fallbackBinaryField,
  ghEnv,
  isGitHubRateLimitMessage,
  isSafeGhRepoArg,
  pullRequestViewUrl,
  runGh,
  runGhRaw,
  sanitizeBoundedText,
} from './github-prs.js';

export const GITHUB_PR_DISCUSSION_BODY_MAX = 64_000;
export const GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX = 32_000;
export const GITHUB_PR_DISCUSSION_DIFF_HUNK_MAX = 4_000;
export const GITHUB_PR_DISCUSSION_CURSOR_MAX = 256;
export const GITHUB_PR_COMMENT_BODY_MAX = 16_000;

const DISCUSSION_TITLE_MAX = 256;
const DISCUSSION_URL_MAX = 2048;
const DISCUSSION_LOGIN_MAX = 100;
const DISCUSSION_ASSOCIATION_MAX = 40;
const DISCUSSION_STATE_MAX = 40;
const DISCUSSION_PATH_MAX = 1024;
const DISCUSSION_GRAPHQL_MESSAGE_MAX = 300;
const DISCUSSION_ID_MAX = 256;

export const GITHUB_PR_REACTION_CONTENTS = [
  'THUMBS_UP',
  'THUMBS_DOWN',
  'LAUGH',
  'HOORAY',
  'CONFUSED',
  'HEART',
  'ROCKET',
  'EYES',
] as const;

export type GitHubPrReactionContent =
  (typeof GITHUB_PR_REACTION_CONTENTS)[number];

const REACTION_CONTENT_SET: ReadonlySet<string> = new Set(
  GITHUB_PR_REACTION_CONTENTS,
);

const GRAPHQL_NODE_ID_RE = /^[A-Za-z0-9_+=/-]+$/;

export interface GitHubPrReactionGroup {
  content: GitHubPrReactionContent;
  count: number;
  viewerHasReacted: boolean;
}

export interface GitHubPullRequestDiscussionComment {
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
  reactionGroups?: GitHubPrReactionGroup[];
}

export interface GitHubPullRequestReviewThreadComment {
  id: string;
  author: string;
  authorAssociation?: string;
  createdAt: string;
  updatedAt?: string;
  body: string;
  bodyTruncated?: boolean;
  diffHunk?: string;
  url?: string;
  reactionGroups?: GitHubPrReactionGroup[];
}

export interface GitHubPullRequestReviewThread {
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
  comments: GitHubPullRequestReviewThreadComment[];
  commentsTruncated?: boolean;
}

export interface GitHubPullRequestDiscussion {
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
  reactionGroups?: GitHubPrReactionGroup[];
  comments: GitHubPullRequestDiscussionComment[];
  commentsHasMore: boolean;
  commentsBeforeCursor?: string;
  commentsTotalCount?: number;
  reviewsTruncated?: boolean;
  reviewThreads: GitHubPullRequestReviewThread[];
  reviewThreadsTruncated?: boolean;
}

export interface FetchGitHubPullRequestDiscussionOptions {
  before?: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export interface FetchWorkspaceGitHubPullRequestDiscussionOptions
  extends FetchGitHubPullRequestDiscussionOptions {
  repo?: string;
  /**
   * Vetoes the resolved host before any GraphQL call is spawned, so a
   * disallowed endpoint never receives the ambient enterprise token.
   */
  isResolvedHostAllowed?: (host: string) => Promise<boolean>;
}

export type FetchGitHubPullRequestDiscussionResult =
  | { kind: 'ok'; discussion: GitHubPullRequestDiscussion }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface GitHubPullRequestCreatedComment {
  id: string;
  author: string;
  createdAt: string;
  body: string;
  url?: string;
}

export interface CreateGitHubPullRequestCommentOptions {
  body: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export type CreateGitHubPullRequestCommentResult =
  | { kind: 'ok'; comment: GitHubPullRequestCreatedComment }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

const DISCUSSION_GRAPHQL_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      number
      url
      title
      body
      createdAt
      updatedAt
      headRefOid
      author { login }
      reactionGroups {
        content
        viewerHasReacted
        reactors { totalCount }
      }
      comments(last: 50) {
        totalCount
        pageInfo { hasPreviousPage startCursor }
        nodes {
          id
          author { login }
          authorAssociation
          createdAt
          updatedAt
          body
          isMinimized
          url
          reactionGroups {
            content
            viewerHasReacted
            reactors { totalCount }
          }
        }
      }
      reviews(last: 50) {
        pageInfo { hasPreviousPage }
        nodes {
          id
          fullDatabaseId
          state
          author { login }
          authorAssociation
          createdAt
          updatedAt
          submittedAt
          body
          url
          commit { oid }
          reactionGroups {
            content
            viewerHasReacted
            reactors { totalCount }
          }
        }
      }
      reviewThreads(last: 50) {
        pageInfo { hasPreviousPage }
        nodes {
          id
          isResolved
          isOutdated
          viewerCanReply
          viewerCanResolve
          viewerCanUnresolve
          path
          line
          originalLine
          diffSide
          comments(first: 20) {
            totalCount
            pageInfo { hasNextPage }
            nodes {
              id
              author { login }
              authorAssociation
              createdAt
              updatedAt
              body
              diffHunk
              url
              pullRequestReview { state }
              reactionGroups {
                content
                viewerHasReacted
                reactors { totalCount }
              }
            }
          }
          latestComments: comments(last: 5) {
            nodes {
              id
              author { login }
              authorAssociation
              createdAt
              updatedAt
              body
              diffHunk
              url
              pullRequestReview { state }
              reactionGroups {
                content
                viewerHasReacted
                reactors { totalCount }
              }
            }
          }
        }
      }
    }
  }
}`;

// Paging older issue comments skips reviews and reviewThreads so the caller
// receives only the older issue-comment page without duplicating reviews.
const DISCUSSION_OLDER_COMMENTS_GRAPHQL_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $before: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      number
      url
      title
      body
      createdAt
      updatedAt
      headRefOid
      author { login }
      reactionGroups {
        content
        viewerHasReacted
        reactors { totalCount }
      }
      comments(last: 50, before: $before) {
        totalCount
        pageInfo { hasPreviousPage startCursor }
        nodes {
          id
          author { login }
          authorAssociation
          createdAt
          updatedAt
          body
          isMinimized
          url
          reactionGroups {
            content
            viewerHasReacted
            reactors { totalCount }
          }
        }
      }
    }
  }
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

export function isValidGitHubGraphqlNodeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= DISCUSSION_ID_MAX &&
    !value.includes('..') &&
    GRAPHQL_NODE_ID_RE.test(value)
  );
}

export function isValidGitHubPrReactionContent(
  value: unknown,
): value is GitHubPrReactionContent {
  return typeof value === 'string' && REACTION_CONTENT_SET.has(value);
}

export function parseReactionGroups(raw: unknown): GitHubPrReactionGroup[] {
  if (!Array.isArray(raw)) return [];
  const byContent = new Map<GitHubPrReactionContent, GitHubPrReactionGroup>();
  for (const entry of raw as unknown[]) {
    if (!isRecord(entry)) continue;
    const content = entry['content'];
    if (!isValidGitHubPrReactionContent(content)) continue;
    const reactors = isRecord(entry['reactors'])
      ? entry['reactors']
      : undefined;
    const count = nonNegativeSafeInteger(reactors?.['totalCount']) ?? 0;
    const viewerHasReacted = entry['viewerHasReacted'] === true;
    if (count === 0 && !viewerHasReacted) continue;
    byContent.set(content, {
      content,
      count: Math.max(count, viewerHasReacted ? 1 : 0),
      viewerHasReacted,
    });
  }
  const ordered: GitHubPrReactionGroup[] = [];
  for (const content of GITHUB_PR_REACTION_CONTENTS) {
    const group = byContent.get(content);
    if (group) ordered.push(group);
  }
  return ordered;
}

export function isValidGitHubDiscussionCursor(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > GITHUB_PR_DISCUSSION_CURSOR_MAX) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return false;
  }
  return !/\s/.test(value);
}

export function validateGitHubPullRequestCommentBody(
  rawBody: unknown,
): { kind: 'ok'; body: string } | { kind: 'error'; message: string } {
  if (typeof rawBody !== 'string') {
    return {
      kind: 'error',
      message: 'Comment body must be a string.',
    };
  }
  if (hasDisallowedMessageControlChar(rawBody)) {
    return {
      kind: 'error',
      message: `Comment body must be 1..${GITHUB_PR_COMMENT_BODY_MAX} characters without disallowed control characters.`,
    };
  }
  const trimmed = rawBody.trim();
  if (trimmed.length === 0 || trimmed.length > GITHUB_PR_COMMENT_BODY_MAX) {
    return {
      kind: 'error',
      message: `Comment body must be 1..${GITHUB_PR_COMMENT_BODY_MAX} characters without disallowed control characters.`,
    };
  }
  return { kind: 'ok', body: trimmed };
}

function stripDisallowedMarkdownControlChars(value: string): string {
  let result = '';
  let sliceStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code <= 31 && code !== 9 && code !== 10 && code !== 13) ||
      code === 127
    ) {
      if (i > sliceStart) result += value.slice(sliceStart, i);
      sliceStart = i + 1;
    }
  }
  if (sliceStart === 0) return value;
  return sliceStart < value.length ? result + value.slice(sliceStart) : result;
}

function stripAllControlChars(value: string): string {
  let result = '';
  let sliceStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 31 || code === 127) {
      if (i > sliceStart) result += value.slice(sliceStart, i);
      sliceStart = i + 1;
    }
  }
  if (sliceStart === 0) return value;
  return sliceStart < value.length ? result + value.slice(sliceStart) : result;
}

function sanitizeBoundedMarkdown(
  raw: unknown,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { text: '', truncated: false };
  }
  const cleaned = stripDisallowedMarkdownControlChars(raw);
  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false };
  }
  let end = maxChars;
  if (end > 0) {
    const code = cleaned.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return { text: cleaned.slice(0, end), truncated: true };
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function normalizeIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || hasControlChar(trimmed)) {
    return undefined;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return undefined;
  return trimmed;
}

function normalizeSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > DISCUSSION_URL_MAX ||
    hasControlChar(trimmed)
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined;
    }
    if (parsed.username !== '' || parsed.password !== '') return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function normalizeLogin(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasControlChar(trimmed)) return undefined;
  const sanitized = sanitizeBoundedText(trimmed, DISCUSSION_LOGIN_MAX);
  return sanitized.length > 0 ? sanitized : undefined;
}

function normalizeNodeId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > DISCUSSION_ID_MAX ||
    hasControlChar(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizeReviewDatabaseId(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (isValidGitHubReviewId(trimmed)) return trimmed;
  }
  return undefined;
}

function normalizeRestCommentId(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  return normalizeNodeId(raw);
}

function normalizeAssociation(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasControlChar(trimmed)) return undefined;
  const sanitized = sanitizeBoundedText(trimmed, DISCUSSION_ASSOCIATION_MAX);
  return sanitized.length > 0 ? sanitized : undefined;
}

function normalizePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = stripAllControlChars(raw).trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length > DISCUSSION_PATH_MAX
    ? cleaned.slice(0, DISCUSSION_PATH_MAX)
    : cleaned;
}

function normalizeHeadSha(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!isValidGitHubHeadSha(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

export interface GraphqlErrorInfo {
  message: string;
  types: string[];
}

export function extractGraphqlErrors(
  parsed: unknown,
): GraphqlErrorInfo | undefined {
  if (!isRecord(parsed) || !Array.isArray(parsed['errors'])) return undefined;
  const rawErrors = parsed['errors'] as unknown[];
  if (rawErrors.length === 0) return undefined;
  const messages: string[] = [];
  const types: string[] = [];
  for (const entry of rawErrors) {
    if (!isRecord(entry)) continue;
    if (typeof entry['type'] === 'string' && entry['type'].trim().length > 0) {
      types.push(entry['type'].trim().toUpperCase());
    }
    if (
      typeof entry['message'] === 'string' &&
      entry['message'].trim().length > 0
    ) {
      messages.push(
        sanitizeBoundedText(entry['message'], DISCUSSION_GRAPHQL_MESSAGE_MAX),
      );
    }
  }
  return {
    message:
      messages.length > 0
        ? messages.join('; ')
        : 'GitHub GraphQL returned an error.',
    types,
  };
}

export function classifyDiscussionGraphqlError(error: GraphqlErrorInfo): {
  kind: 'error';
  reason: GitHubPrActionFailureReason;
  message: string;
} {
  if (
    error.types.includes('NOT_FOUND') ||
    /could not resolve to a (?:repository|pullrequest)|not found/i.test(
      error.message,
    )
  ) {
    return { kind: 'error', reason: 'not_found', message: error.message };
  }
  if (
    error.types.includes('RATE_LIMITED') ||
    error.types.includes('RESOURCE_LIMITS_EXCEEDED') ||
    isGitHubRateLimitMessage(error.message)
  ) {
    return { kind: 'error', reason: 'rate_limited', message: error.message };
  }
  if (
    error.types.includes('FORBIDDEN') ||
    /forbidden|resource not accessible|must have/i.test(error.message)
  ) {
    return { kind: 'error', reason: 'forbidden', message: error.message };
  }
  return { kind: 'error', reason: 'failed', message: error.message };
}

function parseIssueComments(raw: unknown): {
  entries: Array<{
    comment: GitHubPullRequestDiscussionComment;
    createdAtMs: number;
  }>;
  hasMore: boolean;
  beforeCursor?: string;
  totalCount?: number;
} {
  if (!isRecord(raw)) {
    return { entries: [], hasMore: false };
  }
  const pageInfo = isRecord(raw['pageInfo']) ? raw['pageInfo'] : undefined;
  const rawStartCursor = pageInfo ? pageInfo['startCursor'] : undefined;
  const startCursor = isValidGitHubDiscussionCursor(rawStartCursor)
    ? rawStartCursor
    : undefined;
  const hasMore =
    pageInfo?.['hasPreviousPage'] === true && startCursor !== undefined;
  const totalCount = nonNegativeSafeInteger(raw['totalCount']);

  const entries: Array<{
    comment: GitHubPullRequestDiscussionComment;
    createdAtMs: number;
  }> = [];
  if (Array.isArray(raw['nodes'])) {
    for (const node of raw['nodes'] as unknown[]) {
      if (!isRecord(node)) continue;
      const id = normalizeNodeId(node['id']);
      const createdAt = normalizeIsoTimestamp(node['createdAt']);
      if (!id || !createdAt) continue;
      const authorRecord = isRecord(node['author'])
        ? node['author']
        : undefined;
      const author = normalizeLogin(authorRecord?.['login']) ?? 'ghost';
      const authorAssociation = normalizeAssociation(node['authorAssociation']);
      const updatedAt = normalizeIsoTimestamp(node['updatedAt']);
      const url = normalizeSafeHttpUrl(node['url']);
      const { text: body, truncated: bodyTruncated } = sanitizeBoundedMarkdown(
        node['body'],
        GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX,
      );
      const reactionGroups = parseReactionGroups(node['reactionGroups']);
      entries.push({
        comment: {
          id,
          kind: 'issue_comment',
          author,
          ...(authorAssociation ? { authorAssociation } : {}),
          createdAt,
          ...(updatedAt ? { updatedAt } : {}),
          body,
          ...(bodyTruncated ? { bodyTruncated: true } : {}),
          ...(node['isMinimized'] === true ? { isMinimized: true } : {}),
          ...(url ? { url } : {}),
          ...(reactionGroups.length > 0 ? { reactionGroups } : {}),
        },
        createdAtMs: Date.parse(createdAt),
      });
    }
  }

  return {
    entries,
    hasMore,
    ...(hasMore && startCursor ? { beforeCursor: startCursor } : {}),
    ...(totalCount !== undefined ? { totalCount } : {}),
  };
}

function parseReviewComments(raw: unknown): {
  entries: Array<{
    comment: GitHubPullRequestDiscussionComment;
    createdAtMs: number;
  }>;
  truncated?: boolean;
} {
  if (!isRecord(raw)) return { entries: [] };
  const pageInfo = isRecord(raw['pageInfo']) ? raw['pageInfo'] : undefined;
  const truncated = pageInfo?.['hasPreviousPage'] === true;

  const entries: Array<{
    comment: GitHubPullRequestDiscussionComment;
    createdAtMs: number;
  }> = [];
  if (Array.isArray(raw['nodes'])) {
    for (const node of raw['nodes'] as unknown[]) {
      if (!isRecord(node)) continue;
      const rawState = node['state'];
      const state =
        typeof rawState === 'string' && !hasControlChar(rawState)
          ? sanitizeBoundedText(rawState, DISCUSSION_STATE_MAX).toUpperCase()
          : '';
      if (state === 'PENDING') continue;

      const id =
        normalizeNodeId(node['id']) ??
        normalizeReviewDatabaseId(node['fullDatabaseId']);
      const createdAt =
        normalizeIsoTimestamp(node['submittedAt']) ??
        normalizeIsoTimestamp(node['createdAt']);
      if (!id || !createdAt) continue;

      const { text: body, truncated: bodyTruncated } = sanitizeBoundedMarkdown(
        node['body'],
        GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX,
      );
      if ((state === 'COMMENTED' || state === '') && body.trim().length === 0) {
        continue;
      }

      const authorRecord = isRecord(node['author'])
        ? node['author']
        : undefined;
      const author = normalizeLogin(authorRecord?.['login']) ?? 'ghost';
      const authorAssociation = normalizeAssociation(node['authorAssociation']);
      const updatedAt = normalizeIsoTimestamp(node['updatedAt']);
      const url = normalizeSafeHttpUrl(node['url']);
      const commitRecord = isRecord(node['commit'])
        ? node['commit']
        : undefined;
      const commitOid = normalizeHeadSha(commitRecord?.['oid']);
      const reactionGroups = parseReactionGroups(node['reactionGroups']);

      entries.push({
        comment: {
          id,
          kind: 'review',
          author,
          ...(authorAssociation ? { authorAssociation } : {}),
          createdAt,
          ...(updatedAt ? { updatedAt } : {}),
          ...(state ? { state } : {}),
          ...(commitOid ? { commitOid } : {}),
          body,
          ...(bodyTruncated ? { bodyTruncated: true } : {}),
          ...(url ? { url } : {}),
          ...(reactionGroups.length > 0 ? { reactionGroups } : {}),
        },
        createdAtMs: Date.parse(createdAt),
      });
    }
  }

  return {
    entries,
    ...(truncated ? { truncated: true } : {}),
  };
}

function isPendingReviewThreadCommentNode(rawNode: unknown): boolean {
  if (!isRecord(rawNode)) return false;
  const reviewRef = isRecord(rawNode['pullRequestReview'])
    ? rawNode['pullRequestReview']
    : undefined;
  return (
    typeof reviewRef?.['state'] === 'string' &&
    reviewRef['state'].toUpperCase() === 'PENDING'
  );
}

function parseReviewThreadComment(
  rawNode: unknown,
): GitHubPullRequestReviewThreadComment | undefined {
  if (!isRecord(rawNode)) return undefined;
  if (isPendingReviewThreadCommentNode(rawNode)) return undefined;
  const commentId = normalizeNodeId(rawNode['id']);
  const createdAt = normalizeIsoTimestamp(rawNode['createdAt']);
  if (!commentId || !createdAt) return undefined;
  const authorRecord = isRecord(rawNode['author'])
    ? rawNode['author']
    : undefined;
  const author = normalizeLogin(authorRecord?.['login']) ?? 'ghost';
  const authorAssociation = normalizeAssociation(rawNode['authorAssociation']);
  const updatedAt = normalizeIsoTimestamp(rawNode['updatedAt']);
  const { text: body, truncated: bodyTruncated } = sanitizeBoundedMarkdown(
    rawNode['body'],
    GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX,
  );
  const { text: diffHunk } = sanitizeBoundedMarkdown(
    rawNode['diffHunk'],
    GITHUB_PR_DISCUSSION_DIFF_HUNK_MAX,
  );
  const url = normalizeSafeHttpUrl(rawNode['url']);
  const reactionGroups = parseReactionGroups(rawNode['reactionGroups']);

  return {
    id: commentId,
    author,
    ...(authorAssociation ? { authorAssociation } : {}),
    createdAt,
    ...(updatedAt ? { updatedAt } : {}),
    body,
    ...(bodyTruncated ? { bodyTruncated: true } : {}),
    ...(diffHunk.length > 0 ? { diffHunk } : {}),
    ...(url ? { url } : {}),
    ...(reactionGroups.length > 0 ? { reactionGroups } : {}),
  };
}

function parseReviewThreads(raw: unknown): {
  threads: GitHubPullRequestReviewThread[];
  truncated?: boolean;
} {
  if (!isRecord(raw)) return { threads: [] };
  const pageInfo = isRecord(raw['pageInfo']) ? raw['pageInfo'] : undefined;
  const truncated = pageInfo?.['hasPreviousPage'] === true;

  const threads: GitHubPullRequestReviewThread[] = [];
  if (Array.isArray(raw['nodes'])) {
    for (const node of raw['nodes'] as unknown[]) {
      if (!isRecord(node)) continue;
      const id = normalizeNodeId(node['id']);
      if (!id) continue;

      const commentsConn = isRecord(node['comments'])
        ? node['comments']
        : undefined;
      const rawCommentNodes = Array.isArray(commentsConn?.['nodes'])
        ? (commentsConn!['nodes'] as unknown[])
        : [];
      const commentsPageInfo = isRecord(commentsConn?.['pageInfo'])
        ? commentsConn!['pageInfo']
        : undefined;
      const commentsTotalCount = nonNegativeSafeInteger(
        commentsConn?.['totalCount'],
      );

      let sawPendingOnly = rawCommentNodes.length > 0;
      const comments: GitHubPullRequestReviewThreadComment[] = [];
      const seenCommentIds = new Set<string>();
      for (const commentNode of rawCommentNodes) {
        if (!isRecord(commentNode)) continue;
        if (isPendingReviewThreadCommentNode(commentNode)) continue;
        sawPendingOnly = false;
        const parsed = parseReviewThreadComment(commentNode);
        if (!parsed || seenCommentIds.has(parsed.id)) continue;
        seenCommentIds.add(parsed.id);
        comments.push(parsed);
      }

      if (sawPendingOnly) continue;

      // When a thread has more comments than the first page holds, append the
      // newest replies so long threads keep their opening context plus what
      // people are actually discussing now.
      const latestConn = isRecord(node['latestComments'])
        ? node['latestComments']
        : undefined;
      const rawLatestCommentNodes = Array.isArray(latestConn?.['nodes'])
        ? (latestConn['nodes'] as unknown[])
        : [];
      for (const commentNode of rawLatestCommentNodes) {
        const parsed = parseReviewThreadComment(commentNode);
        if (!parsed || seenCommentIds.has(parsed.id)) continue;
        seenCommentIds.add(parsed.id);
        comments.push(parsed);
      }

      // The first page alone is not enough to decide whether anything is still
      // missing: merging latestComments can fill the tail (e.g. 21-25 replies).
      const commentsTruncated =
        commentsTotalCount !== undefined
          ? comments.length < commentsTotalCount
          : commentsPageInfo?.['hasNextPage'] === true;

      const path = normalizePath(node['path']);
      const line = positiveSafeInteger(node['line']);
      const originalLine = positiveSafeInteger(node['originalLine']);
      const rawDiffSide = node['diffSide'];
      const diffSide =
        rawDiffSide === 'LEFT' || rawDiffSide === 'RIGHT'
          ? rawDiffSide
          : undefined;
      const viewerCanReply =
        typeof node['viewerCanReply'] === 'boolean'
          ? node['viewerCanReply']
          : undefined;
      const viewerCanResolve =
        typeof node['viewerCanResolve'] === 'boolean'
          ? node['viewerCanResolve']
          : undefined;
      const viewerCanUnresolve =
        typeof node['viewerCanUnresolve'] === 'boolean'
          ? node['viewerCanUnresolve']
          : undefined;

      threads.push({
        id,
        isResolved: node['isResolved'] === true,
        isOutdated: node['isOutdated'] === true,
        ...(viewerCanReply !== undefined ? { viewerCanReply } : {}),
        ...(viewerCanResolve !== undefined ? { viewerCanResolve } : {}),
        ...(viewerCanUnresolve !== undefined ? { viewerCanUnresolve } : {}),
        ...(path ? { path } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(originalLine !== undefined ? { originalLine } : {}),
        ...(diffSide ? { diffSide } : {}),
        comments,
        ...(commentsTruncated ? { commentsTruncated: true } : {}),
      });
    }
  }

  return {
    threads,
    ...(truncated ? { truncated: true } : {}),
  };
}

export function parseGitHubPullRequestDiscussionGraphQl(
  rawJson: string,
  prUrl: string,
): FetchGitHubPullRequestDiscussionResult {
  const target = parseGitHubPullRequestTarget(prUrl);
  const canonicalUrl = target ? pullRequestViewUrl(prUrl) : undefined;
  if (!target || !canonicalUrl) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
    };
  }

  const gqlError = extractGraphqlErrors(parsed);
  if (gqlError) return classifyDiscussionGraphqlError(gqlError);

  const data = isRecord(parsed['data']) ? parsed['data'] : undefined;
  const repository =
    data && isRecord(data['repository']) ? data['repository'] : undefined;
  const pullRequest =
    repository && isRecord(repository['pullRequest'])
      ? repository['pullRequest']
      : undefined;
  if (!repository || !pullRequest) {
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Pull request was not found on GitHub.',
    };
  }

  const reportedNumber = positiveSafeInteger(pullRequest['number']);
  if (reportedNumber !== undefined && reportedNumber !== target.number) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned a different pull request than requested.',
    };
  }

  const id = normalizeNodeId(pullRequest['id']);
  const rawTitle =
    typeof pullRequest['title'] === 'string' ? pullRequest['title'] : '';
  const title = sanitizeBoundedText(rawTitle, DISCUSSION_TITLE_MAX);
  const authorRecord = isRecord(pullRequest['author'])
    ? pullRequest['author']
    : undefined;
  const author = normalizeLogin(authorRecord?.['login']) ?? 'ghost';
  const createdAt = normalizeIsoTimestamp(pullRequest['createdAt']);
  const updatedAt = normalizeIsoTimestamp(pullRequest['updatedAt']);
  const headSha = normalizeHeadSha(pullRequest['headRefOid']);
  const { text: body, truncated: bodyTruncated } = sanitizeBoundedMarkdown(
    pullRequest['body'],
    GITHUB_PR_DISCUSSION_BODY_MAX,
  );
  const reactionGroups = parseReactionGroups(pullRequest['reactionGroups']);

  const issueComments = parseIssueComments(pullRequest['comments']);
  const reviews = parseReviewComments(pullRequest['reviews']);
  const reviewThreads = parseReviewThreads(pullRequest['reviewThreads']);

  const merged = [...issueComments.entries, ...reviews.entries].sort(
    (left, right) => {
      if (left.createdAtMs !== right.createdAtMs) {
        return left.createdAtMs - right.createdAtMs;
      }
      if (left.comment.id < right.comment.id) return -1;
      if (left.comment.id > right.comment.id) return 1;
      return 0;
    },
  );

  return {
    kind: 'ok',
    discussion: {
      ...(id ? { id } : {}),
      number: target.number,
      url: canonicalUrl,
      title,
      author,
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(headSha ? { headSha } : {}),
      body,
      ...(bodyTruncated ? { bodyTruncated: true } : {}),
      ...(reactionGroups.length > 0 ? { reactionGroups } : {}),
      comments: merged.map((entry) => entry.comment),
      commentsHasMore: issueComments.hasMore,
      ...(issueComments.beforeCursor
        ? { commentsBeforeCursor: issueComments.beforeCursor }
        : {}),
      ...(issueComments.totalCount !== undefined
        ? { commentsTotalCount: issueComments.totalCount }
        : {}),
      ...(reviews.truncated ? { reviewsTruncated: true } : {}),
      reviewThreads: reviewThreads.threads,
      ...(reviewThreads.truncated ? { reviewThreadsTruncated: true } : {}),
    },
  };
}

/**
 * Fetch bounded PR discussion (description, issue comments, reviews, and review
 * threads) for a canonical GitHub pull request URL. When `options.before` is
 * supplied, loads the older issue-comment page only.
 */
export async function fetchGitHubPullRequestDiscussion(
  prUrl: string,
  cwd: string,
  options?: FetchGitHubPullRequestDiscussionOptions,
): Promise<FetchGitHubPullRequestDiscussionResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  const canonicalUrl = target ? pullRequestViewUrl(prUrl) : undefined;
  if (!target || !canonicalUrl) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  const before = options?.before;
  if (before !== undefined && !isValidGitHubDiscussionCursor(before)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: '`before` must be a valid non-empty GraphQL cursor.',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  const { hostArgs, childEnv } = ghHostDispatch(target, options?.env);
  const args = [
    'api',
    ...hostArgs,
    'graphql',
    '-f',
    `query=${before !== undefined ? DISCUSSION_OLDER_COMMENTS_GRAPHQL_QUERY : DISCUSSION_GRAPHQL_QUERY}`,
    '-f',
    `owner=${target.owner}`,
    '-f',
    `repo=${target.repo}`,
    '-F',
    `number=${target.number}`,
  ];
  if (before !== undefined) {
    args.push('-f', `before=${before}`);
  }

  const raw = await runGhRaw(
    args,
    cwd,
    childEnv,
    GH_BLOCKING_REVIEWS_TIMEOUT_MS,
    options?.signal,
  );
  const binaryField = fallbackBinaryField(ghEnv(childEnv), cwd);
  if (raw.error) {
    if (raw.stdout.trim().length > 0) {
      try {
        const parsed = JSON.parse(raw.stdout) as unknown;
        const gqlError = extractGraphqlErrors(parsed);
        if (gqlError) {
          return {
            ...classifyDiscussionGraphqlError(gqlError),
            ...binaryField,
          };
        }
      } catch {
        // Fall through to regular failure classification.
      }
    }
    return classifyGhFailure(
      Object.assign(raw.error, { stderr: raw.stderr }),
      'gh api graphql',
      GH_BLOCKING_REVIEWS_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }

  const parsed = parseGitHubPullRequestDiscussionGraphQl(
    raw.stdout,
    canonicalUrl,
  );
  if (parsed.kind === 'error' && parsed.reason !== 'invalid_url') {
    return { ...parsed, ...binaryField };
  }
  return parsed;
}

/**
 * Resolve a PR number in a workspace (or explicit repository slug) and fetch
 * its bounded discussion snapshot.
 */
export async function fetchWorkspaceGitHubPullRequestDiscussion(
  cwd: string,
  prNumber: number,
  options?: FetchWorkspaceGitHubPullRequestDiscussionOptions,
): Promise<FetchGitHubPullRequestDiscussionResult> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Pull request number must be a positive integer.',
    };
  }
  if (
    options?.before !== undefined &&
    !isValidGitHubDiscussionCursor(options.before)
  ) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: '`before` must be a valid non-empty GraphQL cursor.',
    };
  }
  const rawRepo = options?.repo;
  let repoArg: string | undefined;
  if (rawRepo !== undefined) {
    if (!isSafeGhRepoArg(rawRepo)) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: 'Invalid pull request repository.',
      };
    }
    repoArg = canonicalGhRepoArg(rawRepo) ?? rawRepo;
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  const gitRoot = findGitRoot(cwd) ?? (repoArg !== undefined ? cwd : undefined);
  if (gitRoot === undefined) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'The workspace is not a git repository.',
    };
  }

  const resolved = await resolveWorkspacePullRequestUrl(gitRoot, prNumber, {
    ...(repoArg !== undefined ? { repo: repoArg } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (resolved.kind === 'error') return resolved;

  if (options?.isResolvedHostAllowed !== undefined && resolved.host) {
    const allowed = await options.isResolvedHostAllowed(resolved.host);
    if (!allowed) {
      return {
        kind: 'error',
        reason: 'invalid_input',
        message: 'pull request host is not configured for this workspace',
      };
    }
  }

  return fetchGitHubPullRequestDiscussion(resolved.url, cwd, {
    ...(options?.before !== undefined ? { before: options.before } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });
}

/**
 * Post an issue comment to a resolved GitHub pull request URL via REST.
 * Uses `-f body=...` (`--raw-field`) over `execFile` so leading `-`, `@file`
 * tokens, and boolean/numeric literals are always transmitted as raw strings.
 */
export async function createGitHubPullRequestComment(
  prUrl: string,
  cwd: string,
  options: CreateGitHubPullRequestCommentOptions,
): Promise<CreateGitHubPullRequestCommentResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  const bodyResult = validateGitHubPullRequestCommentBody(options.body);
  if (bodyResult.kind === 'error') {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: bodyResult.message,
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  const { hostArgs, childEnv } = ghHostDispatch(target, options.env);
  const args = [
    'api',
    '--method',
    'POST',
    ...hostArgs,
    ...GITHUB_API_HEADERS,
    `repos/${target.owner}/${target.repo}/issues/${target.number}/comments`,
    '-f',
    `body=${bodyResult.body}`,
  ];

  let stdout: string;
  try {
    stdout = await runGh(
      args,
      cwd,
      childEnv,
      GH_ACTION_TIMEOUT_MS,
      options.signal,
    );
  } catch (error) {
    return classifyGhFailure(
      error,
      'gh api create-comment',
      GH_ACTION_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable comment response.',
      ...fallbackBinaryField(ghEnv(childEnv), cwd),
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an unreadable comment response.',
      ...fallbackBinaryField(ghEnv(childEnv), cwd),
    };
  }

  const id =
    normalizeNodeId(parsed['node_id']) ?? normalizeRestCommentId(parsed['id']);
  const createdAt = normalizeIsoTimestamp(parsed['created_at']);
  if (!id || !createdAt) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an incomplete comment response.',
      ...fallbackBinaryField(ghEnv(childEnv), cwd),
    };
  }
  const userRecord = isRecord(parsed['user']) ? parsed['user'] : undefined;
  const author = normalizeLogin(userRecord?.['login']) ?? 'ghost';
  const body =
    typeof parsed['body'] === 'string'
      ? sanitizeBoundedMarkdown(
          parsed['body'],
          GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX,
        ).text
      : bodyResult.body;
  const url = normalizeSafeHttpUrl(parsed['html_url']);

  return {
    kind: 'ok',
    comment: {
      id,
      author,
      createdAt,
      body,
      ...(url ? { url } : {}),
    },
  };
}
