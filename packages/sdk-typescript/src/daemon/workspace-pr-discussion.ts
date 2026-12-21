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
  type DaemonGitHubPrDiscussionResponse,
  type DaemonWorkspacePrCreateCommentRequest,
  type DaemonWorkspacePrCreateCommentResult,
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
