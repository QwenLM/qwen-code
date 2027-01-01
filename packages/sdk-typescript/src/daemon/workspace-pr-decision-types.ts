/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isDaemonPrAutomationReport,
  type DaemonPrAutomationReport,
} from './pr-automation-report-types.js';
import type {
  DaemonSessionPrAutoMergeRequest,
  DaemonSessionPrBlockingReview,
  DaemonSessionPrMergeMethod,
  DaemonSessionPrMergeStateStatus,
  DaemonSessionPrReviewDecision,
  DaemonSessionPrVerificationReason,
  DaemonSessionPrVerificationStatus,
} from './session-pr-types.js';

export const WORKSPACE_GITHUB_PR_DECISION_CAPABILITY =
  'workspace_github_pr_decision' as const;

export type DaemonGitHubRepoPermission =
  | 'admin'
  | 'maintain'
  | 'write'
  | 'triage'
  | 'read'
  | 'unknown';

export type DaemonGitHubPrCheckStatus =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'skipped';

export interface DaemonGitHubPrCheckItem {
  name: string;
  status: DaemonGitHubPrCheckStatus;
  conclusion?: string;
  workflowName?: string;
  detailsUrl?: string;
  runId?: string;
  jobId?: string;
  isRerunnableActionsRun: boolean;
}

export interface DaemonGitHubPrChecksDetail {
  items: DaemonGitHubPrCheckItem[];
  overall: 'none' | 'passing' | 'failing' | 'pending';
  passingCount: number;
  failingCount: number;
  pendingCount: number;
  skippedCount: number;
  totalCount: number;
  truncated?: boolean;
}

export interface DaemonGitHubPrRecentComment {
  id: string;
  kind: 'issue_comment' | 'review';
  author: string;
  createdAt: string;
  updatedAt?: string;
  state?: string;
  bodyExcerpt: string;
  url?: string;
}

export interface DaemonGitHubPrVerification {
  status: DaemonSessionPrVerificationStatus;
  reason?: DaemonSessionPrVerificationReason;
  headSha?: string;
  assertionsPassed?: number;
  assertionsFailed?: number;
  assertionsTotal?: number;
  updatedAt: string;
  commentId?: string;
  isStale: boolean;
  url?: string;
  body?: string;
  bodyTruncated?: boolean;
}

export interface DaemonGitHubPrDecision {
  viewerPermission: DaemonGitHubRepoPermission;
  viewerLogin?: string;
  viewerCanMergeAsAdmin?: boolean;
  number: number;
  url: string;
  title: string;
  state: 'open' | 'draft' | 'merged' | 'closed';
  isDraft: boolean;
  author: string;
  headSha?: string;
  headRefName?: string;
  baseRefName?: string;
  defaultBranch?: string;
  isCrossRepository?: boolean;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  createdAt?: string;
  updatedAt?: string;
  labels: Array<{ name: string; color?: string }>;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  mergeStateStatus?: DaemonSessionPrMergeStateStatus;
  allowedMergeMethods: DaemonSessionPrMergeMethod[];
  autoMergeAllowed: boolean;
  autoMergeRequest: DaemonSessionPrAutoMergeRequest | null;
  checks: DaemonGitHubPrChecksDetail;
  reviewDecision?: DaemonSessionPrReviewDecision | null;
  approvedBy: string[];
  approvedByTotal: number;
  approvedByTruncated?: boolean;
  blockingReviews: DaemonSessionPrBlockingReview[];
  blockingReviewsTruncated?: boolean;
  unresolvedReviewThreads: number;
  unresolvedReviewThreadsTruncated?: boolean;
  bodyExcerpt?: string;
  bodyTruncated?: boolean;
  verification?: DaemonGitHubPrVerification;
  verificationWindowTruncated?: boolean;
  recentComments: DaemonGitHubPrRecentComment[];
}

export interface DaemonGitHubPrDecisionResponse {
  v: 1;
  workspaceCwd: string;
  fetchedAt: number;
  decision: DaemonGitHubPrDecision;
  automationReports?: DaemonPrAutomationReport[];
  automationReportWarnings?: string[];
  automationReportsError?: string;
}

const REPO_PERMISSIONS = new Set([
  'admin',
  'maintain',
  'write',
  'triage',
  'read',
  'unknown',
]);
const PR_STATES = new Set(['open', 'draft', 'merged', 'closed']);
const CHECK_STATUSES = new Set(['passing', 'failing', 'pending', 'skipped']);
const CHECK_OVERALLS = new Set(['none', 'passing', 'failing', 'pending']);
const MERGEABLE_STATES = new Set(['mergeable', 'conflicting', 'unknown']);
const MERGE_METHODS = new Set(['merge', 'squash', 'rebase']);
const MERGE_STATE_STATUSES = new Set([
  'behind',
  'blocked',
  'clean',
  'dirty',
  'draft',
  'has_hooks',
  'unknown',
  'unstable',
]);
const REVIEW_DECISIONS = new Set([
  'approved',
  'changes_requested',
  'review_required',
]);
const VERIFICATION_STATUSES = new Set([
  'running',
  'passed',
  'passed_with_findings',
  'failed',
  'inconclusive',
  'incomplete',
]);
const VERIFICATION_REASONS = new Set([
  'merge_ready',
  'findings',
  'blocked',
  'flaky',
  'build_failed',
  'cancelled',
  'timeout',
  'infra_error',
  'skipped',
  'unavailable',
  'inconclusive',
]);
const MAX_VERIFICATION_ASSERTIONS = 100_000;
const VERIFICATION_HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const MAX_VERIFICATION_COMMENT_ID_LENGTH = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isStringInSet(
  value: unknown,
  allowed: ReadonlySet<string>,
): value is string {
  return typeof value === 'string' && allowed.has(value);
}

function isDaemonGitHubPrCheckItem(
  value: unknown,
): value is DaemonGitHubPrCheckItem {
  if (!isRecord(value)) return false;
  return (
    typeof value['name'] === 'string' &&
    isStringInSet(value['status'], CHECK_STATUSES) &&
    isOptionalString(value['conclusion']) &&
    isOptionalString(value['workflowName']) &&
    isOptionalString(value['detailsUrl']) &&
    isOptionalString(value['runId']) &&
    isOptionalString(value['jobId']) &&
    typeof value['isRerunnableActionsRun'] === 'boolean'
  );
}

function isDaemonGitHubPrChecksDetail(
  value: unknown,
): value is DaemonGitHubPrChecksDetail {
  if (!isRecord(value)) return false;
  const items = value['items'];
  if (!Array.isArray(items) || !items.every(isDaemonGitHubPrCheckItem)) {
    return false;
  }
  return (
    isStringInSet(value['overall'], CHECK_OVERALLS) &&
    isNonNegativeInteger(value['passingCount']) &&
    isNonNegativeInteger(value['failingCount']) &&
    isNonNegativeInteger(value['pendingCount']) &&
    isNonNegativeInteger(value['skippedCount']) &&
    isNonNegativeInteger(value['totalCount']) &&
    isOptionalBoolean(value['truncated'])
  );
}

function isDaemonGitHubPrRecentComment(
  value: unknown,
): value is DaemonGitHubPrRecentComment {
  if (!isRecord(value)) return false;
  return (
    typeof value['id'] === 'string' &&
    (value['kind'] === 'issue_comment' || value['kind'] === 'review') &&
    typeof value['author'] === 'string' &&
    typeof value['createdAt'] === 'string' &&
    isOptionalString(value['updatedAt']) &&
    isOptionalString(value['state']) &&
    typeof value['bodyExcerpt'] === 'string' &&
    isOptionalString(value['url'])
  );
}

function isLabel(value: unknown): value is { name: string; color?: string } {
  return (
    isRecord(value) &&
    typeof value['name'] === 'string' &&
    isOptionalString(value['color'])
  );
}

function isAutoMergeRequest(
  value: unknown,
): value is DaemonSessionPrAutoMergeRequest | null {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  if (
    value['mergeMethod'] !== undefined &&
    !isStringInSet(value['mergeMethod'], MERGE_METHODS)
  ) {
    return false;
  }
  return (
    isOptionalString(value['enabledAt']) && isOptionalString(value['enabledBy'])
  );
}

function isBlockingReview(
  value: unknown,
): value is DaemonSessionPrBlockingReview {
  if (!isRecord(value)) return false;
  return (
    typeof value['id'] === 'string' &&
    typeof value['author'] === 'string' &&
    typeof value['submittedAt'] === 'string' &&
    isOptionalString(value['commitSha']) &&
    isOptionalString(value['bodyExcerpt'])
  );
}

function isVerificationAssertionCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_VERIFICATION_ASSERTIONS
  );
}

function isDaemonGitHubPrVerification(
  value: unknown,
): value is DaemonGitHubPrVerification {
  if (!isRecord(value)) return false;
  if (!isStringInSet(value['status'], VERIFICATION_STATUSES)) return false;
  if (
    value['reason'] !== undefined &&
    !isStringInSet(value['reason'], VERIFICATION_REASONS)
  ) {
    return false;
  }
  if (
    value['headSha'] !== undefined &&
    (typeof value['headSha'] !== 'string' ||
      !VERIFICATION_HEAD_SHA_PATTERN.test(value['headSha']))
  ) {
    return false;
  }
  const passed = value['assertionsPassed'];
  const failed = value['assertionsFailed'];
  const total = value['assertionsTotal'];
  if (passed !== undefined || failed !== undefined || total !== undefined) {
    if (
      !isVerificationAssertionCount(passed) ||
      !isVerificationAssertionCount(failed) ||
      !isVerificationAssertionCount(total) ||
      passed + failed !== total
    ) {
      return false;
    }
  }
  if (typeof value['updatedAt'] !== 'string') return false;
  if (
    value['commentId'] !== undefined &&
    (typeof value['commentId'] !== 'string' ||
      value['commentId'].length === 0 ||
      value['commentId'].length > MAX_VERIFICATION_COMMENT_ID_LENGTH)
  ) {
    return false;
  }
  return (
    typeof value['isStale'] === 'boolean' &&
    isOptionalString(value['url']) &&
    isOptionalString(value['body']) &&
    isOptionalBoolean(value['bodyTruncated'])
  );
}

function isDaemonGitHubPrDecision(
  value: unknown,
): value is DaemonGitHubPrDecision {
  if (!isRecord(value)) return false;
  if (!isStringInSet(value['viewerPermission'], REPO_PERMISSIONS)) {
    return false;
  }
  if (
    !isOptionalString(value['viewerLogin']) ||
    !isOptionalBoolean(value['viewerCanMergeAsAdmin']) ||
    !isPositiveInteger(value['number']) ||
    typeof value['url'] !== 'string' ||
    typeof value['title'] !== 'string' ||
    !isStringInSet(value['state'], PR_STATES) ||
    typeof value['isDraft'] !== 'boolean' ||
    typeof value['author'] !== 'string' ||
    !isOptionalString(value['headSha']) ||
    !isOptionalString(value['headRefName']) ||
    !isOptionalString(value['baseRefName']) ||
    !isOptionalString(value['defaultBranch']) ||
    !isOptionalBoolean(value['isCrossRepository']) ||
    (value['additions'] !== undefined &&
      !isNonNegativeInteger(value['additions'])) ||
    (value['deletions'] !== undefined &&
      !isNonNegativeInteger(value['deletions'])) ||
    (value['changedFiles'] !== undefined &&
      !isNonNegativeInteger(value['changedFiles'])) ||
    !isOptionalString(value['createdAt']) ||
    !isOptionalString(value['updatedAt'])
  ) {
    return false;
  }
  if (!Array.isArray(value['labels']) || !value['labels'].every(isLabel)) {
    return false;
  }
  if (
    value['mergeable'] !== undefined &&
    !isStringInSet(value['mergeable'], MERGEABLE_STATES)
  ) {
    return false;
  }
  if (
    value['mergeStateStatus'] !== undefined &&
    !isStringInSet(value['mergeStateStatus'], MERGE_STATE_STATUSES)
  ) {
    return false;
  }
  const allowedMergeMethods = value['allowedMergeMethods'];
  if (
    !Array.isArray(allowedMergeMethods) ||
    !allowedMergeMethods.every((method) => isStringInSet(method, MERGE_METHODS))
  ) {
    return false;
  }
  if (
    typeof value['autoMergeAllowed'] !== 'boolean' ||
    !isAutoMergeRequest(value['autoMergeRequest']) ||
    !isDaemonGitHubPrChecksDetail(value['checks'])
  ) {
    return false;
  }
  if (
    value['reviewDecision'] !== undefined &&
    value['reviewDecision'] !== null &&
    !isStringInSet(value['reviewDecision'], REVIEW_DECISIONS)
  ) {
    return false;
  }
  const approvedBy = value['approvedBy'];
  const blockingReviews = value['blockingReviews'];
  const recentComments = value['recentComments'];
  if (
    !Array.isArray(approvedBy) ||
    !approvedBy.every((login) => typeof login === 'string') ||
    !isNonNegativeInteger(value['approvedByTotal']) ||
    !isOptionalBoolean(value['approvedByTruncated']) ||
    !Array.isArray(blockingReviews) ||
    !blockingReviews.every(isBlockingReview) ||
    !isOptionalBoolean(value['blockingReviewsTruncated']) ||
    !isNonNegativeInteger(value['unresolvedReviewThreads']) ||
    !isOptionalBoolean(value['unresolvedReviewThreadsTruncated']) ||
    !isOptionalString(value['bodyExcerpt']) ||
    !isOptionalBoolean(value['bodyTruncated']) ||
    (value['verification'] !== undefined &&
      !isDaemonGitHubPrVerification(value['verification'])) ||
    !isOptionalBoolean(value['verificationWindowTruncated']) ||
    !Array.isArray(recentComments) ||
    !recentComments.every(isDaemonGitHubPrRecentComment)
  ) {
    return false;
  }
  return true;
}

export function isDaemonGitHubPrDecisionResponse(
  value: unknown,
): value is DaemonGitHubPrDecisionResponse {
  if (!isRecord(value)) return false;
  if (
    value['v'] !== 1 ||
    typeof value['workspaceCwd'] !== 'string' ||
    typeof value['fetchedAt'] !== 'number' ||
    !Number.isFinite(value['fetchedAt']) ||
    value['fetchedAt'] < 0 ||
    !isDaemonGitHubPrDecision(value['decision'])
  ) {
    return false;
  }
  if (
    value['automationReports'] !== undefined &&
    (!Array.isArray(value['automationReports']) ||
      !value['automationReports'].every(isDaemonPrAutomationReport))
  ) {
    return false;
  }
  if (
    value['automationReportWarnings'] !== undefined &&
    (!Array.isArray(value['automationReportWarnings']) ||
      !value['automationReportWarnings'].every(
        (warning) => typeof warning === 'string',
      ))
  ) {
    return false;
  }
  return isOptionalString(value['automationReportsError']);
}
