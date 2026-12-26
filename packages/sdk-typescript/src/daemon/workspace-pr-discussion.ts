/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import type { DaemonWorkspacePrSelectorOptions } from './workspace-pr-decision.js';
import {
  isDaemonGitHubPrDiscussionResponse,
  isDaemonWorkspacePrCreateCommentResult,
  isDaemonWorkspacePrReactionResult,
  isDaemonWorkspacePrReviewThreadReplyResult,
  isDaemonWorkspacePrReviewThreadResolutionResult,
  type DaemonGitHubPrDiscussionResponse,
  type DaemonWorkspacePrCreateCommentRequest,
  type DaemonWorkspacePrCreateCommentResult,
  type DaemonWorkspacePrReactionRequest,
  type DaemonWorkspacePrReactionResult,
  type DaemonWorkspacePrReviewThreadReplyRequest,
  type DaemonWorkspacePrReviewThreadReplyResult,
  type DaemonWorkspacePrReviewThreadResolutionRequest,
  type DaemonWorkspacePrReviewThreadResolutionResult,
} from './workspace-pr-discussion-types.js';

const WORKSPACE_PR_DISCUSSION_READ_TIMEOUT_MS = 200_000;
const WORKSPACE_PR_COMMENT_WRITE_TIMEOUT_MS = 90_000;

export interface DaemonWorkspacePrDiscussionOptions
  extends DaemonWorkspacePrSelectorOptions {
  refresh?: boolean;
  before?: string;
}

function buildDiscussionQuery(
  options?: DaemonWorkspacePrDiscussionOptions,
): string {
  const params = new URLSearchParams();
  if (options?.refresh) params.set('refresh', '1');
  if (options?.before != null && options.before !== '') {
    params.set('before', options.before);
  }
  if (options?.cwd != null && options.cwd !== '') {
    params.set('cwd', options.cwd);
  }
  if (options?.sessionId != null && options.sessionId !== '') {
    params.set('sessionId', options.sessionId);
  }
  if (options?.repo != null && options.repo !== '') {
    params.set('repo', options.repo);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function assertPositivePrNumber(prNumber: number): void {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error('PR number must be a positive integer');
  }
}

export async function fetchWorkspaceGitHubPrDiscussion(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  options?: DaemonWorkspacePrDiscussionOptions,
): Promise<DaemonGitHubPrDiscussionResponse> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeURIComponent(workspaceSelector),
    `/github/prs/${prNumber}/discussion${buildDiscussionQuery(options)}`,
    'GET /workspaces/:workspace/github/prs/:number/discussion',
    {
      mode: 'rest',
      conditionalGet: true,
      timeoutMs: WORKSPACE_PR_DISCUSSION_READ_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
  if (
    !isDaemonGitHubPrDiscussionResponse(body) ||
    body.discussion.number !== prNumber
  ) {
    throw new Error('Daemon returned an invalid PR discussion response');
  }
  return body;
}

export async function createWorkspaceGitHubPrComment(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  request: DaemonWorkspacePrCreateCommentRequest,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonWorkspacePrCreateCommentResult> {
  assertPositivePrNumber(prNumber);
  const body = await client.workspaceJsonRequest<unknown>(
    encodeURIComponent(workspaceSelector),
    `/github/prs/${prNumber}/comments${buildDiscussionQuery(selector)}`,
    'POST /workspaces/:workspace/github/prs/:number/comments',
    {
      method: 'POST',
      body: { body: request.body },
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_COMMENT_WRITE_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (
    !isDaemonWorkspacePrCreateCommentResult(body) ||
    body.prNumber !== prNumber
  ) {
    throw new Error('Daemon returned an invalid PR comment response');
  }
  return body;
}

function assertNonEmptyId(id: string, label: string): void {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
}

export async function replyToWorkspaceGitHubPrReviewThread(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  threadId: string,
  request: DaemonWorkspacePrReviewThreadReplyRequest,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonWorkspacePrReviewThreadReplyResult> {
  assertPositivePrNumber(prNumber);
  assertNonEmptyId(threadId, 'Review thread ID');
  const body = await client.workspaceJsonRequest<unknown>(
    encodeURIComponent(workspaceSelector),
    `/github/prs/${prNumber}/review-threads/${encodeURIComponent(threadId)}/replies${buildDiscussionQuery(selector)}`,
    'POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/replies',
    {
      method: 'POST',
      body: { body: request.body },
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_COMMENT_WRITE_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (
    !isDaemonWorkspacePrReviewThreadReplyResult(body) ||
    body.prNumber !== prNumber ||
    body.threadId !== threadId
  ) {
    throw new Error(
      'Daemon returned an invalid PR review thread reply response',
    );
  }
  return body;
}

export async function setWorkspaceGitHubPrReviewThreadResolution(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  threadId: string,
  request: DaemonWorkspacePrReviewThreadResolutionRequest,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonWorkspacePrReviewThreadResolutionResult> {
  assertPositivePrNumber(prNumber);
  assertNonEmptyId(threadId, 'Review thread ID');
  const body = await client.workspaceJsonRequest<unknown>(
    encodeURIComponent(workspaceSelector),
    `/github/prs/${prNumber}/review-threads/${encodeURIComponent(threadId)}/resolution${buildDiscussionQuery(selector)}`,
    'POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/resolution',
    {
      method: 'POST',
      body: { resolved: request.resolved },
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_COMMENT_WRITE_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (
    !isDaemonWorkspacePrReviewThreadResolutionResult(body) ||
    body.prNumber !== prNumber ||
    body.thread.id !== threadId
  ) {
    throw new Error(
      'Daemon returned an invalid PR review thread resolution response',
    );
  }
  return body;
}

export async function setWorkspaceGitHubPrReaction(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  request: DaemonWorkspacePrReactionRequest,
  selector?: DaemonWorkspacePrSelectorOptions,
): Promise<DaemonWorkspacePrReactionResult> {
  assertPositivePrNumber(prNumber);
  assertNonEmptyId(request.subjectId, 'Reaction subject ID');
  const body = await client.workspaceJsonRequest<unknown>(
    encodeURIComponent(workspaceSelector),
    `/github/prs/${prNumber}/reactions${buildDiscussionQuery(selector)}`,
    'POST /workspaces/:workspace/github/prs/:number/reactions',
    {
      method: 'POST',
      body: {
        subjectId: request.subjectId,
        content: request.content,
        action: request.action,
      },
      mode: 'rest',
      timeoutMs: WORKSPACE_PR_COMMENT_WRITE_TIMEOUT_MS,
      ...(selector?.signal ? { signal: selector.signal } : {}),
    },
  );
  if (
    !isDaemonWorkspacePrReactionResult(body) ||
    body.prNumber !== prNumber ||
    body.subjectId !== request.subjectId
  ) {
    throw new Error('Daemon returned an invalid PR reaction response');
  }
  return body;
}
