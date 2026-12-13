/**
 * @license
 * Copyright 2025 Alibaba Group Holding Limited. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import type {
  DaemonSessionIssueInfo,
  DaemonSessionPrActivity,
  DaemonSessionPrBlockingReview,
  DaemonSessionPrBlockingReviewsResult,
  DaemonSessionPrCommentActivity,
  DaemonSessionPrDismissReviewOptions,
  DaemonSessionPrDismissReviewResult,
  DaemonSessionPrInfo,
  DaemonSessionPrUpdateBranchOptions,
  DaemonSessionPrUpdateBranchResult,
  SessionMetadataResult,
} from './types.js';

/** Upper bound for a bound PR URL; generous for enterprise hosts + long paths. */
export const MAX_SESSION_PR_URL_LENGTH = 2048;

/** Issues kept per PR — mirrors the daemon sidecar's per-PR cap. */
export const MAX_SESSION_PR_ISSUES = 10;

/** Failing check names kept per PR activity snapshot. */
export const MAX_SESSION_PR_FAILING_CHECKS = 5;

/** Approving reviewer logins kept per PR activity snapshot. */
export const MAX_SESSION_PR_APPROVED_BY = 5;

export interface SessionMetadataInput {
  displayName?: string;
  /** Best-effort initial title for a session without a custom title. */
  initialDisplayName?: string;
  pr?: Omit<DaemonSessionPrInfo, 'issues' | 'activity'>;
}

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

const HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const REVIEW_ID_PATTERN = /^[1-9]\d{0,24}$/;

function isDaemonSessionPrBlockingReview(
  value: unknown,
): value is DaemonSessionPrBlockingReview {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['id'] === 'string' &&
    REVIEW_ID_PATTERN.test(v['id']) &&
    typeof v['author'] === 'string' &&
    v['author'].length > 0 &&
    v['author'].length <= 100 &&
    !hasControlCharacter(v['author']) &&
    isTimestamp(v['submittedAt']) &&
    (v['commitSha'] === undefined ||
      (typeof v['commitSha'] === 'string' &&
        HEAD_SHA_PATTERN.test(v['commitSha']))) &&
    (v['bodyExcerpt'] === undefined ||
      (typeof v['bodyExcerpt'] === 'string' &&
        v['bodyExcerpt'].length <= 512 &&
        !hasControlCharacter(v['bodyExcerpt'])))
  );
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
    { method: 'POST', body: payload, mode: 'rest' },
  );
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR branch update response');
  }
  const v = body as Record<string, unknown>;
  const pr = v['pr'];
  if (
    v['updated'] !== true ||
    typeof v['message'] !== 'string' ||
    (pr !== undefined && (!isDaemonSessionPrInfo(pr) || pr.number !== prNumber))
  ) {
    throw new Error('Daemon returned an invalid PR branch update response');
  }
  return {
    updated: true,
    message: v['message'],
    ...(pr !== undefined ? { pr } : {}),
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
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR blocking reviews response');
  }
  const v = body as Record<string, unknown>;
  const state = v['state'];
  const reviews = v['reviews'];
  if (
    (state !== 'open' && state !== 'merged' && state !== 'closed') ||
    !Array.isArray(reviews) ||
    !reviews.every(isDaemonSessionPrBlockingReview) ||
    (v['headSha'] !== undefined &&
      (typeof v['headSha'] !== 'string' ||
        !HEAD_SHA_PATTERN.test(v['headSha']))) ||
    (v['viewerLogin'] !== undefined &&
      (typeof v['viewerLogin'] !== 'string' ||
        v['viewerLogin'].length === 0 ||
        v['viewerLogin'].length > 100 ||
        hasControlCharacter(v['viewerLogin']))) ||
    (v['truncated'] !== undefined && typeof v['truncated'] !== 'boolean')
  ) {
    throw new Error('Daemon returned an invalid PR blocking reviews response');
  }
  return {
    state,
    reviews,
    ...(typeof v['headSha'] === 'string' ? { headSha: v['headSha'] } : {}),
    ...(typeof v['viewerLogin'] === 'string'
      ? { viewerLogin: v['viewerLogin'] }
      : {}),
    ...(v['truncated'] === true ? { truncated: true } : {}),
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
  if (!REVIEW_ID_PATTERN.test(trimmedReviewId)) {
    throw new Error('reviewId must be a positive numeric GitHub review id');
  }
  const body = await client.workspaceJsonRequest<unknown>(
    workspaceSelector,
    `/session/${encodeURIComponent(sessionId)}/prs/${prNumber}/reviews/${encodeURIComponent(trimmedReviewId)}/dismiss`,
    'POST /workspaces/:workspace/session/:id/prs/:number/reviews/:reviewId/dismiss',
    { method: 'POST', body: { message: options.message }, mode: 'rest' },
  );
  if (typeof body !== 'object' || body === null) {
    throw new Error('Daemon returned an invalid PR review dismissal response');
  }
  const v = body as Record<string, unknown>;
  const pr = v['pr'];
  if (
    v['dismissed'] !== true ||
    v['reviewId'] !== trimmedReviewId ||
    (pr !== undefined && (!isDaemonSessionPrInfo(pr) || pr.number !== prNumber))
  ) {
    throw new Error('Daemon returned an invalid PR review dismissal response');
  }
  return {
    dismissed: true,
    reviewId: trimmedReviewId,
    ...(pr !== undefined ? { pr } : {}),
  };
}

// Mirrors the bridge's hasControlCharacter (ESLint forbids control-char
// regexes).
function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

/**
 * PR and issue urls are rendered as link targets, so only http(s) URLs are
 * accepted. The daemon interpolates the url into a stderr audit line —
 * control characters would forge log lines downstream of this gate.
 */
function isBindingUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_SESSION_PR_URL_LENGTH &&
    /^https?:\/\//i.test(value) &&
    !hasControlCharacter(value)
  );
}

function isDaemonSessionIssueInfo(
  value: unknown,
): value is DaemonSessionIssueInfo {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['number'] === 'number' &&
    Number.isInteger(v['number']) &&
    v['number'] > 0 &&
    isBindingUrl(v['url']) &&
    (v['state'] === undefined ||
      v['state'] === 'open' ||
      v['state'] === 'completed' ||
      v['state'] === 'not_planned')
  );
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

function isDaemonSessionPrCommentActivity(
  value: unknown,
): value is DaemonSessionPrCommentActivity {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['id'] === 'string' &&
    v['id'].length > 0 &&
    v['id'].length <= 256 &&
    !hasControlCharacter(v['id']) &&
    isTimestamp(v['createdAt']) &&
    (v['author'] === undefined ||
      (typeof v['author'] === 'string' &&
        v['author'].length > 0 &&
        v['author'].length <= 100 &&
        !hasControlCharacter(v['author'])))
  );
}

function isDaemonSessionPrMergeStateStatus(value: unknown): boolean {
  return (
    value === 'behind' ||
    value === 'blocked' ||
    value === 'clean' ||
    value === 'dirty' ||
    value === 'draft' ||
    value === 'has_hooks' ||
    value === 'unknown' ||
    value === 'unstable'
  );
}

function isDaemonSessionPrActivity(
  value: unknown,
): value is DaemonSessionPrActivity {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    isTimestamp(v['observedAt']) &&
    (v['commentsObservedAt'] === undefined ||
      isTimestamp(v['commentsObservedAt'])) &&
    (v['headSha'] === undefined ||
      (typeof v['headSha'] === 'string' &&
        /^[0-9a-f]{7,64}$/i.test(v['headSha']))) &&
    (v['isDraft'] === undefined || typeof v['isDraft'] === 'boolean') &&
    (v['mergeable'] === undefined ||
      v['mergeable'] === 'mergeable' ||
      v['mergeable'] === 'conflicting' ||
      v['mergeable'] === 'unknown') &&
    (v['mergeStateStatus'] === undefined ||
      isDaemonSessionPrMergeStateStatus(v['mergeStateStatus'])) &&
    (v['checks'] === undefined ||
      v['checks'] === 'none' ||
      v['checks'] === 'passing' ||
      v['checks'] === 'failing' ||
      v['checks'] === 'pending') &&
    (v['reviewDecision'] === undefined ||
      v['reviewDecision'] === 'approved' ||
      v['reviewDecision'] === 'changes_requested' ||
      v['reviewDecision'] === 'review_required') &&
    (v['approvedBy'] === undefined ||
      (Array.isArray(v['approvedBy']) &&
        v['approvedBy'].length <= MAX_SESSION_PR_APPROVED_BY &&
        v['approvedBy'].every(
          (login) =>
            typeof login === 'string' &&
            login.length > 0 &&
            login.length <= 100 &&
            !hasControlCharacter(login),
        ))) &&
    (v['approvedByTotal'] === undefined ||
      (typeof v['approvedByTotal'] === 'number' &&
        Number.isInteger(v['approvedByTotal']) &&
        v['approvedByTotal'] > 0 &&
        v['approvedByTotal'] <= 10_000)) &&
    (v['failingChecks'] === undefined ||
      (Array.isArray(v['failingChecks']) &&
        v['failingChecks'].length <= MAX_SESSION_PR_FAILING_CHECKS &&
        v['failingChecks'].every(
          (name) =>
            typeof name === 'string' &&
            name.length > 0 &&
            name.length <= 512 &&
            !hasControlCharacter(name),
        ))) &&
    (v['failingChecksTotal'] === undefined ||
      (typeof v['failingChecksTotal'] === 'number' &&
        Number.isInteger(v['failingChecksTotal']) &&
        v['failingChecksTotal'] > 0 &&
        v['failingChecksTotal'] <= 10_000)) &&
    (v['pendingChecks'] === undefined ||
      (Array.isArray(v['pendingChecks']) &&
        v['pendingChecks'].length <= MAX_SESSION_PR_FAILING_CHECKS &&
        v['pendingChecks'].every(
          (name) =>
            typeof name === 'string' &&
            name.length > 0 &&
            name.length <= 512 &&
            !hasControlCharacter(name),
        ))) &&
    (v['pendingChecksTotal'] === undefined ||
      (typeof v['pendingChecksTotal'] === 'number' &&
        Number.isInteger(v['pendingChecksTotal']) &&
        v['pendingChecksTotal'] > 0 &&
        v['pendingChecksTotal'] <= 10_000)) &&
    (v['latestComment'] === undefined ||
      isDaemonSessionPrCommentActivity(v['latestComment'])) &&
    (v['unresolvedReviewThreads'] === undefined ||
      (typeof v['unresolvedReviewThreads'] === 'number' &&
        Number.isInteger(v['unresolvedReviewThreads']) &&
        v['unresolvedReviewThreads'] > 0 &&
        v['unresolvedReviewThreads'] <= 10_000)) &&
    (v['unresolvedReviewThreadsTruncated'] === undefined ||
      (v['unresolvedReviewThreadsTruncated'] === true &&
        typeof v['unresolvedReviewThreads'] === 'number' &&
        v['unresolvedReviewThreads'] > 0))
  );
}

/** Runtime guard for a session PR binding received from the daemon. */
export function isDaemonSessionPrInfo(
  value: unknown,
): value is DaemonSessionPrInfo {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['number'] === 'number' &&
    Number.isInteger(v['number']) &&
    v['number'] > 0 &&
    isBindingUrl(v['url']) &&
    (v['state'] === undefined ||
      v['state'] === 'open' ||
      v['state'] === 'merged' ||
      v['state'] === 'closed') &&
    (v['activity'] === undefined || isDaemonSessionPrActivity(v['activity'])) &&
    (v['issues'] === undefined ||
      (Array.isArray(v['issues']) &&
        v['issues'].length <= MAX_SESSION_PR_ISSUES &&
        v['issues'].every(isDaemonSessionIssueInfo)))
  );
}
