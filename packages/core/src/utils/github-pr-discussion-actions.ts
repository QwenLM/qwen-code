/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  actionWorkingDirectoryError,
  classifyGhFailure,
  GH_ACTION_TIMEOUT_MS,
  ghHostDispatch,
  parseGitHubPullRequestTarget,
  type GitHubPrActionFailureReason,
  type GitHubPullRequestTarget,
} from './github-pr-actions.js';
import {
  classifyDiscussionGraphqlError,
  extractGraphqlErrors,
  GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX,
  isValidGitHubGraphqlNodeId,
  isValidGitHubPrReactionContent,
  parseReactionGroups,
  validateGitHubPullRequestCommentBody,
  type GitHubPrReactionContent,
  type GitHubPrReactionGroup,
  type GitHubPullRequestReviewThreadComment,
} from './github-pr-discussion.js';
import {
  fallbackBinaryField,
  ghEnv,
  runGhRaw,
  sanitizeBoundedText,
} from './github-prs.js';

const MAX_LOGIN_CHARS = 100;
const MAX_ASSOCIATION_CHARS = 40;
const MAX_URL_CHARS = 2048;

export interface ReplyToGitHubPullRequestReviewThreadOptions {
  threadId: string;
  body: string;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  /**
   * Re-checked after the ownership lookup and immediately before the
   * mutation so a runtime generation closed mid-request cannot still write.
   */
  assertGenerationOpen?: () => void;
}

export type ReplyToGitHubPullRequestReviewThreadResult =
  | {
      kind: 'ok';
      threadId: string;
      comment: GitHubPullRequestReviewThreadComment;
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export interface SetGitHubPullRequestReviewThreadResolutionOptions {
  threadId: string;
  resolved: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  assertGenerationOpen?: () => void;
}

export interface GitHubPullRequestReviewThreadResolution {
  id: string;
  isResolved: boolean;
  viewerCanResolve?: boolean;
  viewerCanUnresolve?: boolean;
}

export type SetGitHubPullRequestReviewThreadResolutionResult =
  | { kind: 'ok'; thread: GitHubPullRequestReviewThreadResolution }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

export type GitHubPrReactionAction = 'add' | 'remove';

export interface SetGitHubPullRequestReactionOptions {
  subjectId: string;
  content: GitHubPrReactionContent;
  action: GitHubPrReactionAction;
  env?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  assertGenerationOpen?: () => void;
}

export type SetGitHubPullRequestReactionResult =
  | {
      kind: 'ok';
      subjectId: string;
      content: GitHubPrReactionContent;
      viewerHasReacted: boolean;
      reactionGroups: GitHubPrReactionGroup[];
    }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    };

const VERIFY_REVIEW_THREAD_OWNER_QUERY = `query($id: ID!) {
  node(id: $id) {
    __typename
    ... on PullRequestReviewThread {
      id
      comments(first: 1) {
        nodes {
          pullRequest {
            number
            repository { nameWithOwner }
          }
        }
      }
    }
  }
}`;

const VERIFY_REACTABLE_OWNER_QUERY = `query($id: ID!) {
  node(id: $id) {
    __typename
    ... on PullRequest {
      number
      repository { nameWithOwner }
    }
    ... on IssueComment {
      pullRequest {
        number
        repository { nameWithOwner }
      }
    }
    ... on PullRequestReview {
      pullRequest {
        number
        repository { nameWithOwner }
      }
    }
    ... on PullRequestReviewComment {
      pullRequest {
        number
        repository { nameWithOwner }
      }
    }
  }
}`;

const ADD_REVIEW_THREAD_REPLY_MUTATION = `mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment {
      id
      author { login }
      authorAssociation
      createdAt
      updatedAt
      body
      url
    }
  }
}`;

const RESOLVE_REVIEW_THREAD_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
      viewerCanResolve
      viewerCanUnresolve
    }
  }
}`;

const UNRESOLVE_REVIEW_THREAD_MUTATION = `mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
      viewerCanResolve
      viewerCanUnresolve
    }
  }
}`;

const ADD_REACTION_MUTATION = `mutation($subjectId: ID!, $content: ReactionContent!) {
  addReaction(input: { subjectId: $subjectId, content: $content }) {
    reaction { content }
    subject {
      id
      ... on Reactable {
        reactionGroups {
          content
          viewerHasReacted
          reactors { totalCount }
        }
      }
    }
  }
}`;

const REMOVE_REACTION_MUTATION = `mutation($subjectId: ID!, $content: ReactionContent!) {
  removeReaction(input: { subjectId: $subjectId, content: $content }) {
    reaction { content }
    subject {
      id
      ... on Reactable {
        reactionGroups {
          content
          viewerHasReacted
          reactors { totalCount }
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

function normalizeIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || hasControlChar(trimmed)) {
    return undefined;
  }
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

function normalizeSafeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_URL_CHARS ||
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
  const sanitized = sanitizeBoundedText(trimmed, MAX_LOGIN_CHARS);
  return sanitized.length > 0 ? sanitized : undefined;
}

function normalizeAssociation(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasControlChar(trimmed)) return undefined;
  const sanitized = sanitizeBoundedText(trimmed, MAX_ASSOCIATION_CHARS);
  return sanitized.length > 0 ? sanitized : undefined;
}

async function runDiscussionGraphql(
  target: GitHubPullRequestTarget,
  cwd: string,
  query: string,
  fields: ReadonlyArray<readonly [string, string]>,
  env: Readonly<Record<string, string | undefined>> | undefined,
  signal: AbortSignal | undefined,
  label: string,
): Promise<
  | { kind: 'ok'; data: Record<string, unknown> }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    }
> {
  const { hostArgs, childEnv } = ghHostDispatch(target, env);
  const args = ['api', ...hostArgs, 'graphql', '-f', `query=${query}`];
  for (const [key, value] of fields) {
    args.push('-f', `${key}=${value}`);
  }

  const raw = await runGhRaw(args, cwd, childEnv, GH_ACTION_TIMEOUT_MS, signal);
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
      label,
      GH_ACTION_TIMEOUT_MS,
      childEnv,
      cwd,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
      ...binaryField,
    };
  }
  if (!isRecord(parsed)) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'Unexpected response from GitHub GraphQL API.',
      ...binaryField,
    };
  }
  const gqlError = extractGraphqlErrors(parsed);
  if (gqlError) {
    return {
      ...classifyDiscussionGraphqlError(gqlError),
      ...binaryField,
    };
  }
  const data = isRecord(parsed['data']) ? parsed['data'] : undefined;
  if (!data) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub GraphQL response did not include data.',
      ...binaryField,
    };
  }
  return { kind: 'ok', data };
}

function pullRequestRefMatchesTarget(
  prRef: unknown,
  target: GitHubPullRequestTarget,
): boolean {
  if (!isRecord(prRef)) return false;
  if (prRef['number'] !== target.number) return false;
  const repo = isRecord(prRef['repository']) ? prRef['repository'] : undefined;
  const nameWithOwner = repo?.['nameWithOwner'];
  if (typeof nameWithOwner !== 'string') return false;
  return (
    nameWithOwner.trim().toLowerCase() ===
    `${target.owner}/${target.repo}`.toLowerCase()
  );
}

async function verifyNodeBelongsToPullRequest(
  target: GitHubPullRequestTarget,
  nodeId: string,
  expectedKind: 'review_thread' | 'reactable',
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  signal: AbortSignal | undefined,
): Promise<
  | { kind: 'ok' }
  | {
      kind: 'error';
      reason: GitHubPrActionFailureReason;
      message: string;
      binary?: string;
    }
> {
  const query =
    expectedKind === 'review_thread'
      ? VERIFY_REVIEW_THREAD_OWNER_QUERY
      : VERIFY_REACTABLE_OWNER_QUERY;
  const res = await runDiscussionGraphql(
    target,
    cwd,
    query,
    [['id', nodeId]],
    env,
    signal,
    'gh api graphql verify-pr-node',
  );
  if (res.kind === 'error') return res;

  const node = isRecord(res.data['node']) ? res.data['node'] : undefined;
  if (!node) {
    return {
      kind: 'error',
      reason: 'not_found',
      message:
        expectedKind === 'review_thread'
          ? 'Review thread was not found on this pull request.'
          : 'Target item was not found on this pull request.',
    };
  }

  const typename = node['__typename'];
  if (expectedKind === 'review_thread') {
    if (typename !== 'PullRequestReviewThread') {
      return {
        kind: 'error',
        reason: 'not_found',
        message: 'Review thread was not found on this pull request.',
      };
    }
    const commentsConn = isRecord(node['comments'])
      ? node['comments']
      : undefined;
    const nodes = Array.isArray(commentsConn?.['nodes'])
      ? (commentsConn!['nodes'] as unknown[])
      : [];
    const firstComment = nodes.find(isRecord);
    if (!pullRequestRefMatchesTarget(firstComment?.['pullRequest'], target)) {
      return {
        kind: 'error',
        reason: 'not_found',
        message: 'Review thread does not belong to this pull request.',
      };
    }
    return { kind: 'ok' };
  }

  let matches = false;
  if (typename === 'PullRequest') {
    matches = pullRequestRefMatchesTarget(node, target);
  } else if (
    typename === 'IssueComment' ||
    typename === 'PullRequestReview' ||
    typename === 'PullRequestReviewComment'
  ) {
    matches = pullRequestRefMatchesTarget(node['pullRequest'], target);
  }
  if (!matches) {
    return {
      kind: 'error',
      reason: 'not_found',
      message: 'Target item does not belong to this pull request.',
    };
  }
  return { kind: 'ok' };
}

export async function replyToGitHubPullRequestReviewThread(
  prUrl: string,
  cwd: string,
  options: ReplyToGitHubPullRequestReviewThreadOptions,
): Promise<ReplyToGitHubPullRequestReviewThreadResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  if (!isValidGitHubGraphqlNodeId(options.threadId)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Review thread ID must be a valid GitHub node ID.',
    };
  }
  const bodyCheck = validateGitHubPullRequestCommentBody(options.body);
  if (bodyCheck.kind === 'error') {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: bodyCheck.message,
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  const ownerCheck = await verifyNodeBelongsToPullRequest(
    target,
    options.threadId,
    'review_thread',
    cwd,
    options.env,
    options.signal,
  );
  if (ownerCheck.kind === 'error') return ownerCheck;
  options.assertGenerationOpen?.();

  const res = await runDiscussionGraphql(
    target,
    cwd,
    ADD_REVIEW_THREAD_REPLY_MUTATION,
    [
      ['threadId', options.threadId],
      ['body', bodyCheck.body],
    ],
    options.env,
    options.signal,
    'gh api graphql reply-review-thread',
  );
  if (res.kind === 'error') return res;

  const payload = isRecord(res.data['addPullRequestReviewThreadReply'])
    ? res.data['addPullRequestReviewThreadReply']
    : undefined;
  const rawComment = isRecord(payload?.['comment'])
    ? payload!['comment']
    : undefined;
  const id =
    rawComment && isValidGitHubGraphqlNodeId(rawComment['id'])
      ? rawComment['id']
      : undefined;
  const createdAt = normalizeIsoTimestamp(rawComment?.['createdAt']);
  if (!rawComment || !id || !createdAt) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an incomplete review thread reply response.',
    };
  }
  const authorRecord = isRecord(rawComment['author'])
    ? rawComment['author']
    : undefined;
  const author = normalizeLogin(authorRecord?.['login']) ?? 'ghost';
  const authorAssociation = normalizeAssociation(
    rawComment['authorAssociation'],
  );
  const updatedAt = normalizeIsoTimestamp(rawComment['updatedAt']);
  const { text: body, truncated: bodyTruncated } = sanitizeBoundedMarkdown(
    typeof rawComment['body'] === 'string'
      ? rawComment['body']
      : bodyCheck.body,
    GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX,
  );
  const url = normalizeSafeHttpUrl(rawComment['url']);

  return {
    kind: 'ok',
    threadId: options.threadId,
    comment: {
      id,
      author,
      ...(authorAssociation ? { authorAssociation } : {}),
      createdAt,
      ...(updatedAt ? { updatedAt } : {}),
      body,
      ...(bodyTruncated ? { bodyTruncated: true } : {}),
      ...(url ? { url } : {}),
    },
  };
}

export async function setGitHubPullRequestReviewThreadResolution(
  prUrl: string,
  cwd: string,
  options: SetGitHubPullRequestReviewThreadResolutionOptions,
): Promise<SetGitHubPullRequestReviewThreadResolutionResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  if (!isValidGitHubGraphqlNodeId(options.threadId)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Review thread ID must be a valid GitHub node ID.',
    };
  }
  if (typeof options.resolved !== 'boolean') {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: '`resolved` must be a boolean.',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  const ownerCheck = await verifyNodeBelongsToPullRequest(
    target,
    options.threadId,
    'review_thread',
    cwd,
    options.env,
    options.signal,
  );
  if (ownerCheck.kind === 'error') return ownerCheck;
  options.assertGenerationOpen?.();

  const mutation = options.resolved
    ? RESOLVE_REVIEW_THREAD_MUTATION
    : UNRESOLVE_REVIEW_THREAD_MUTATION;
  const fieldName = options.resolved
    ? 'resolveReviewThread'
    : 'unresolveReviewThread';

  const res = await runDiscussionGraphql(
    target,
    cwd,
    mutation,
    [['threadId', options.threadId]],
    options.env,
    options.signal,
    `gh api graphql ${fieldName}`,
  );
  if (res.kind === 'error') return res;

  const payload = isRecord(res.data[fieldName])
    ? res.data[fieldName]
    : undefined;
  const rawThread = isRecord(payload?.['thread'])
    ? payload!['thread']
    : undefined;
  const id =
    rawThread && isValidGitHubGraphqlNodeId(rawThread['id'])
      ? rawThread['id']
      : undefined;
  if (!rawThread || !id || typeof rawThread['isResolved'] !== 'boolean') {
    return {
      kind: 'error',
      reason: 'failed',
      message:
        'GitHub returned an incomplete review thread resolution response.',
    };
  }
  const viewerCanResolve =
    typeof rawThread['viewerCanResolve'] === 'boolean'
      ? rawThread['viewerCanResolve']
      : undefined;
  const viewerCanUnresolve =
    typeof rawThread['viewerCanUnresolve'] === 'boolean'
      ? rawThread['viewerCanUnresolve']
      : undefined;

  return {
    kind: 'ok',
    thread: {
      id,
      isResolved: rawThread['isResolved'],
      ...(viewerCanResolve !== undefined ? { viewerCanResolve } : {}),
      ...(viewerCanUnresolve !== undefined ? { viewerCanUnresolve } : {}),
    },
  };
}

export async function setGitHubPullRequestReaction(
  prUrl: string,
  cwd: string,
  options: SetGitHubPullRequestReactionOptions,
): Promise<SetGitHubPullRequestReactionResult> {
  const target = parseGitHubPullRequestTarget(prUrl);
  if (!target) {
    return {
      kind: 'error',
      reason: 'invalid_url',
      message: 'Pull request URL is not a supported GitHub pull request URL.',
    };
  }
  if (!isValidGitHubGraphqlNodeId(options.subjectId)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Reaction subject ID must be a valid GitHub node ID.',
    };
  }
  if (!isValidGitHubPrReactionContent(options.content)) {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Unsupported reaction content.',
    };
  }
  if (options.action !== 'add' && options.action !== 'remove') {
    return {
      kind: 'error',
      reason: 'invalid_input',
      message: 'Reaction action must be "add" or "remove".',
    };
  }
  const cwdError = actionWorkingDirectoryError(cwd);
  if (cwdError !== undefined) return cwdError;

  const ownerCheck = await verifyNodeBelongsToPullRequest(
    target,
    options.subjectId,
    'reactable',
    cwd,
    options.env,
    options.signal,
  );
  if (ownerCheck.kind === 'error') return ownerCheck;
  options.assertGenerationOpen?.();

  const mutation =
    options.action === 'add' ? ADD_REACTION_MUTATION : REMOVE_REACTION_MUTATION;
  const fieldName = options.action === 'add' ? 'addReaction' : 'removeReaction';

  const res = await runDiscussionGraphql(
    target,
    cwd,
    mutation,
    [
      ['subjectId', options.subjectId],
      ['content', options.content],
    ],
    options.env,
    options.signal,
    `gh api graphql ${fieldName}`,
  );
  if (res.kind === 'error') return res;

  const payload = isRecord(res.data[fieldName])
    ? res.data[fieldName]
    : undefined;
  const subject = isRecord(payload?.['subject'])
    ? payload!['subject']
    : undefined;
  if (!payload || !subject) {
    return {
      kind: 'error',
      reason: 'failed',
      message: 'GitHub returned an incomplete reaction response.',
    };
  }
  const reactionGroups = parseReactionGroups(subject['reactionGroups']);
  const matched = reactionGroups.find((g) => g.content === options.content);
  const viewerHasReacted =
    matched !== undefined ? matched.viewerHasReacted : options.action === 'add';

  return {
    kind: 'ok',
    subjectId: options.subjectId,
    content: options.content,
    viewerHasReacted,
    reactionGroups,
  };
}
