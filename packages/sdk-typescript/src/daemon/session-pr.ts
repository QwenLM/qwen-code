/**
 * @license
 * Copyright 2025 Alibaba Group Holding Limited. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import type {
  DaemonSessionPrBlockingReviewsResult,
  DaemonSessionPrDismissReviewOptions,
  DaemonSessionPrDismissReviewResult,
  DaemonSessionPrInfo,
  DaemonSessionPrUpdateBranchOptions,
  DaemonSessionPrUpdateBranchResult,
  SessionMetadataResult,
} from './types.js';
import {
  isDaemonSessionPrBlockingReviewsResult,
  isDaemonSessionPrInfo,
  isDaemonSessionPrReviewId,
  type SessionMetadataInput,
} from '@qwen-code/sdk-protocol/session-pr';

// The pure session-PR guards live in the neutral protocol package; only the
// client-facing fetchers stay here.
export * from '@qwen-code/sdk-protocol/session-pr';

export type DaemonSessionPrArgs = {
  updateBranch: [
    sessionId: string,
    prNumber: number,
    options?: DaemonSessionPrUpdateBranchOptions,
  ];
  blockingReviews: [sessionId: string, prNumber: number];
  dismissReview: [
    sessionId: string,
    prNumber: number,
    reviewId: string,
    options: DaemonSessionPrDismissReviewOptions,
  ];
};

/** Bind or rename the same session in its owning workspace. */
export function updateWorkspaceSessionMetadata(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  sessionId: string,
  metadata: SessionMetadataInput,
  clientId?: string,
): Promise<SessionMetadataResult> {
  return client.workspaceJsonRequest(
    workspaceSelector,
    `/session/${encodeURIComponent(sessionId)}/metadata`,
    'PATCH /workspaces/:workspace/session/:id/metadata',
    { method: 'PATCH', body: metadata, clientId, mode: 'rest' },
  );
}

/** Refresh one existing binding and reject an unrelated or malformed response. */
export async function refreshWorkspaceSessionPr(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  sessionId: string,
  prNumber: number,
): Promise<DaemonSessionPrInfo> {
  const body = await client.workspaceJsonRequest<unknown>(
    workspaceSelector,
    `/session/${encodeURIComponent(sessionId)}/prs/${prNumber}/refresh`,
    'POST /workspaces/:workspace/session/:id/prs/:number/refresh',
    { method: 'POST', mode: 'rest' },
  );
  const pr =
    body !== null && typeof body === 'object' && 'pr' in body
      ? body.pr
      : undefined;
  if (!isDaemonSessionPrInfo(pr) || pr.number !== prNumber) {
    throw new Error('Daemon returned an invalid refreshed pull request');
  }
  return pr;
}

// Covers the 30 s GitHub mutation budget, up to 5 s bounded refresh boot wait,
// and the best-effort post-action PR refresh without hitting DaemonClient's
// 30 s default fetch timeout and leaving the UI with an ambiguous abort.
const SESSION_PR_ACTION_TIMEOUT_MS = 60_000;

function parseOptionalRefreshedPr(
  raw: unknown,
  prNumber: number,
  errorMessage: string,
): DaemonSessionPrInfo | undefined {
  if (isDaemonSessionPrInfo(raw)) {
    if (raw.number !== prNumber) {
      throw new Error(errorMessage);
    }
    return raw;
  }
  if (raw === undefined) return undefined;
  throw new Error(errorMessage);
}

/** Update a bound pull request's head branch via server-side merge. */
export async function updateWorkspaceSessionPrBranch(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  sessionId: string,
  prNumber: number,
  options?: DaemonSessionPrUpdateBranchOptions,
): Promise<DaemonSessionPrUpdateBranchResult> {
  const payload =
    options?.expectedHeadSha !== undefined
      ? { expectedHeadSha: options.expectedHeadSha }
      : {};
  const body = await client.workspaceJsonRequest<unknown>(
    workspaceSelector,
    `/session/${encodeURIComponent(sessionId)}/prs/${prNumber}/update-branch`,
    'POST /workspaces/:workspace/session/:id/prs/:number/update-branch',
    {
      method: 'POST',
      body: payload,
      mode: 'rest',
      timeoutMs: SESSION_PR_ACTION_TIMEOUT_MS,
    },
  );
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR branch update response');
  }
  const v = body as Record<string, unknown>;
  if (v['updated'] !== true || typeof v['message'] !== 'string') {
    throw new Error('Daemon returned an invalid PR branch update response');
  }
  const validatedPr = parseOptionalRefreshedPr(
    v['pr'],
    prNumber,
    'Daemon returned an invalid PR branch update response',
  );
  return {
    updated: true,
    message: v['message'],
    ...(validatedPr !== undefined ? { pr: validatedPr } : {}),
  };
}

/** List live active `CHANGES_REQUESTED` reviews on a bound pull request. */
export async function listWorkspaceSessionPrBlockingReviews(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  sessionId: string,
  prNumber: number,
): Promise<DaemonSessionPrBlockingReviewsResult> {
  const body = await client.workspaceJsonRequest<unknown>(
    workspaceSelector,
    `/session/${encodeURIComponent(sessionId)}/prs/${prNumber}/blocking-reviews`,
    'GET /workspaces/:workspace/session/:id/prs/:number/blocking-reviews',
    { method: 'GET', mode: 'rest' },
  );
  if (!isDaemonSessionPrBlockingReviewsResult(body)) {
    throw new Error('Daemon returned an invalid PR blocking reviews response');
  }
  return {
    state: body.state,
    reviews: body.reviews,
    ...(body.headSha !== undefined ? { headSha: body.headSha } : {}),
    ...(body.viewerLogin !== undefined
      ? { viewerLogin: body.viewerLogin }
      : {}),
    ...(body.truncated === true ? { truncated: true } : {}),
  };
}

/** Dismiss one active review on a bound pull request with a required reason. */
export async function dismissWorkspaceSessionPrReview(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  sessionId: string,
  prNumber: number,
  reviewId: string,
  options: DaemonSessionPrDismissReviewOptions,
): Promise<DaemonSessionPrDismissReviewResult> {
  const trimmedReviewId = reviewId.trim();
  if (!isDaemonSessionPrReviewId(trimmedReviewId)) {
    throw new Error('reviewId must be a positive numeric GitHub review id');
  }
  const body = await client.workspaceJsonRequest<unknown>(
    workspaceSelector,
    `/session/${encodeURIComponent(sessionId)}/prs/${prNumber}/reviews/${encodeURIComponent(trimmedReviewId)}/dismiss`,
    'POST /workspaces/:workspace/session/:id/prs/:number/reviews/:reviewId/dismiss',
    {
      method: 'POST',
      body: { message: options.message },
      mode: 'rest',
      timeoutMs: SESSION_PR_ACTION_TIMEOUT_MS,
    },
  );
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR review dismissal response');
  }
  const v = body as Record<string, unknown>;
  if (v['dismissed'] !== true || v['reviewId'] !== trimmedReviewId) {
    throw new Error('Daemon returned an invalid PR review dismissal response');
  }
  const validatedPr = parseOptionalRefreshedPr(
    v['pr'],
    prNumber,
    'Daemon returned an invalid PR review dismissal response',
  );
  return {
    dismissed: true,
    reviewId: trimmedReviewId,
    ...(validatedPr !== undefined ? { pr: validatedPr } : {}),
  };
}
