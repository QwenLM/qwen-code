/**
 * @license
 * Copyright 2025 Alibaba Group Holding Limited. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import type {
  DaemonSessionIssueInfo,
  DaemonSessionPrActivity,
  DaemonSessionPrCommentActivity,
  DaemonSessionPrInfo,
  DaemonSessionPrVerification,
  DaemonSessionPrVerificationReason,
  DaemonSessionPrVerificationStatus,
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

/** Bounded length for a sanitized single-line comment excerpt. */
export const MAX_SESSION_PR_COMMENT_EXCERPT_LENGTH = 160;

/** Upper bound for sandboxed verification assertion counts. */
export const MAX_SESSION_PR_VERIFICATION_ASSERTIONS = 100_000;

const VERIFICATION_STATUS_LIST = [
  'running',
  'passed',
  'passed_with_findings',
  'failed',
  'inconclusive',
  'incomplete',
] as const satisfies readonly DaemonSessionPrVerificationStatus[];

const VERIFICATION_REASON_LIST = [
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
] as const satisfies readonly DaemonSessionPrVerificationReason[];

type MissingVerificationMember =
  | Exclude<
      DaemonSessionPrVerificationStatus,
      (typeof VERIFICATION_STATUS_LIST)[number]
    >
  | Exclude<
      DaemonSessionPrVerificationReason,
      (typeof VERIFICATION_REASON_LIST)[number]
    >;

const VERIFICATION_STATUSES: ReadonlySet<string> = new Set(
  VERIFICATION_STATUS_LIST satisfies MissingVerificationMember extends never
    ? readonly string[]
    : never,
);

const VERIFICATION_REASONS: ReadonlySet<string> = new Set(
  VERIFICATION_REASON_LIST,
);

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

function hasControlOrBidiCharacter(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 31 || (code >= 127 && code <= 159)) return true;
    if (code >= 0x200b && code <= 0x200f) return true;
    if (code >= 0x202a && code <= 0x202e) return true;
    if (code >= 0x2066 && code <= 0x2069) return true;
    if (code === 0xfeff) return true;
    if (code >= 0xd800 && code <= 0xdfff) return true;
  }
  return false;
}

function isDaemonSessionPrCommentActivity(
  value: unknown,
): value is DaemonSessionPrCommentActivity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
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
        !hasControlCharacter(v['author']))) &&
    (v['excerpt'] === undefined ||
      (typeof v['excerpt'] === 'string' &&
        v['excerpt'].length > 0 &&
        v['excerpt'].length <= MAX_SESSION_PR_COMMENT_EXCERPT_LENGTH &&
        v['excerpt'].trim().length > 0 &&
        !hasControlOrBidiCharacter(v['excerpt'])))
  );
}

function isValidVerificationAssertionCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_SESSION_PR_VERIFICATION_ASSERTIONS
  );
}

function isDaemonSessionPrVerification(
  value: unknown,
): value is DaemonSessionPrVerification {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  if (
    typeof v['status'] !== 'string' ||
    !VERIFICATION_STATUSES.has(v['status'])
  ) {
    return false;
  }
  if (
    v['reason'] !== undefined &&
    (typeof v['reason'] !== 'string' || !VERIFICATION_REASONS.has(v['reason']))
  ) {
    return false;
  }
  if (
    v['headSha'] !== undefined &&
    (typeof v['headSha'] !== 'string' ||
      !/^[0-9a-f]{7,64}$/i.test(v['headSha']))
  ) {
    return false;
  }
  const passed = v['assertionsPassed'];
  const failed = v['assertionsFailed'];
  const total = v['assertionsTotal'];
  if (passed !== undefined || failed !== undefined || total !== undefined) {
    if (
      !isValidVerificationAssertionCount(passed) ||
      !isValidVerificationAssertionCount(failed) ||
      !isValidVerificationAssertionCount(total) ||
      passed + failed !== total
    ) {
      return false;
    }
  }
  if (!isTimestamp(v['updatedAt'])) return false;
  if (
    v['commentId'] !== undefined &&
    (typeof v['commentId'] !== 'string' ||
      v['commentId'].length === 0 ||
      v['commentId'].length > 256 ||
      hasControlCharacter(v['commentId']))
  ) {
    return false;
  }
  return true;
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
    (v['verification'] === undefined ||
      isDaemonSessionPrVerification(v['verification'])) &&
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
