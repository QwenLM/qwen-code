/**
 * @license
 * Copyright 2025 Alibaba Group Holding Limited. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0
 */

import type {
  DaemonSessionIssueInfo,
  DaemonSessionPrActivity,
  DaemonSessionPrAutoMergeRequest,
  DaemonSessionPrBlockingReview,
  DaemonSessionPrBlockingReviewsResult,
  DaemonSessionPrCommentActivity,
  DaemonSessionPrInfo,
  DaemonSessionPrMergeCommitDefault,
  DaemonSessionPrMergeDefaultCommitMessages,
  DaemonSessionPrMergeInfo,
  DaemonSessionPrMergeMethod,
  DaemonSessionPrRetargetInfo,
  DaemonSessionPrVerification,
  DaemonSessionPrVerificationReason,
  DaemonSessionPrVerificationStatus,
} from '@qwen-code/sdk/daemon/types';

type PrAttention = NonNullable<DaemonSessionPrActivity['inboxAttention']>;

/** Upper bound for a bound PR URL; generous for enterprise hosts + long paths. */
export const MAX_SESSION_PR_URL_LENGTH = 2048;

/** Issues kept per PR — mirrors the daemon sidecar's per-PR cap. */
export const MAX_SESSION_PR_ISSUES = 10;

/** Failing check names kept per PR activity snapshot. */
export const MAX_SESSION_PR_FAILING_CHECKS = 5;

/** Approving reviewer logins kept per PR activity snapshot. */
export const MAX_SESSION_PR_APPROVED_BY = 5;

/** Changes-requested reviewer logins kept per PR activity snapshot. */
export const MAX_SESSION_PR_CHANGES_REQUESTED_BY = 5;

/** Unresolved review thread authors kept per PR activity snapshot. */
export const MAX_SESSION_PR_UNRESOLVED_THREAD_AUTHORS = 5;

/** Maximum length for a reviewer or thread author login. */
const MAX_SESSION_PR_REVIEWER_LOGIN_LENGTH = 100;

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

/** Upper bound for a bound PR's head/base branch name. */
export const MAX_SESSION_PR_REF_NAME_LENGTH = 255;

export interface SessionPrUnbindInput {
  number: number;
  url?: string;
}

export interface SessionMetadataInput {
  displayName?: string;
  /** Best-effort initial title for a session without a custom title. */
  initialDisplayName?: string;
  pr?: Omit<
    DaemonSessionPrInfo,
    'issues' | 'activity' | 'dependsOnPrs' | 'dependsOnPrsUpdatedAt'
  >;
  /** Remove an existing PR binding from the session. Mutually exclusive with `pr`. */
  unbindPr?: SessionPrUnbindInput;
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

/**
 * A branch name is rendered as text and matched against other sessions' refs,
 * so it must be non-empty, bounded and free of control characters. An empty
 * string is what GitHub reports for a deleted branch, not a name.
 */
function isRefName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_SESSION_PR_REF_NAME_LENGTH &&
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

function isValidReviewerLoginList(
  value: unknown,
  maxItems: number,
): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every(
      (login) =>
        typeof login === 'string' &&
        login.length > 0 &&
        login.length <= MAX_SESSION_PR_REVIEWER_LOGIN_LENGTH &&
        !hasControlCharacter(login),
    )
  );
}

function isValidUnresolvedReviewThreadAuthors(value: unknown): boolean {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_SESSION_PR_UNRESOLVED_THREAD_AUTHORS
  ) {
    return false;
  }
  return value.every((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return false;
    }
    const item = entry as Record<string, unknown>;
    return (
      Object.keys(item).length === 2 &&
      typeof item['author'] === 'string' &&
      item['author'].length > 0 &&
      item['author'].length <= MAX_SESSION_PR_REVIEWER_LOGIN_LENGTH &&
      !hasControlCharacter(item['author']) &&
      typeof item['count'] === 'number' &&
      Number.isInteger(item['count']) &&
      item['count'] > 0 &&
      item['count'] <= 10_000
    );
  });
}

const PR_ATTENTION_EVIDENCE_KEYS = new Set([
  'rerequested',
  'head_updated',
  'prior_review',
  'changes_requested',
  'recheck_requested',
  'review_resolved',
  'unresolved',
  'threads_resolved',
  'checks_failed',
  'checks_passed',
  'checks_pending',
  'conflicting',
  'mergeable',
  'behind',
  'up_to_date',
  'incomplete',
]);

function isPrAttention(value: unknown): value is PrAttention {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<PrAttention>;
  if (
    typeof v.headSha !== 'string' ||
    !/^[0-9a-f]{7,64}$/i.test(v.headSha) ||
    !isTimestamp(v.observedAt) ||
    !isTimestamp(v.validUntil) ||
    typeof v.complete !== 'boolean' ||
    !Array.isArray(v.reasons) ||
    v.reasons.length > 5
  ) {
    return false;
  }
  const seen = new Set<string>();
  for (const reason of v.reasons) {
    if (
      !reason ||
      !['review', 'thread', 'ci', 'conflict', 'behind'].includes(reason.kind) ||
      seen.has(reason.kind) ||
      !['action', 'waiting', 'unknown', 'cleared'].includes(reason.state) ||
      typeof reason.key !== 'string' ||
      reason.key.length > 256 ||
      !reason.key.trim() ||
      hasControlOrBidiCharacter(reason.key) ||
      typeof reason.evidence !== 'string' ||
      !PR_ATTENTION_EVIDENCE_KEYS.has(reason.evidence)
    ) {
      return false;
    }
    seen.add(reason.kind);
  }
  return true;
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
    (v['inboxAttention'] === undefined ||
      (isPrAttention(v['inboxAttention']) &&
        v['inboxAttention'].headSha === v['headSha'])) &&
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
      isValidReviewerLoginList(v['approvedBy'], MAX_SESSION_PR_APPROVED_BY)) &&
    (v['approvedByTotal'] === undefined ||
      (typeof v['approvedByTotal'] === 'number' &&
        Number.isInteger(v['approvedByTotal']) &&
        v['approvedByTotal'] > 0 &&
        v['approvedByTotal'] <= 10_000)) &&
    (v['changesRequestedBy'] === undefined ||
      isValidReviewerLoginList(
        v['changesRequestedBy'],
        MAX_SESSION_PR_CHANGES_REQUESTED_BY,
      )) &&
    (v['changesRequestedByTotal'] === undefined ||
      (typeof v['changesRequestedByTotal'] === 'number' &&
        Number.isInteger(v['changesRequestedByTotal']) &&
        v['changesRequestedByTotal'] > 0 &&
        v['changesRequestedByTotal'] <= 10_000)) &&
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
      v['unresolvedReviewThreadsTruncated'] === true) &&
    (v['unresolvedReviewThreadAuthors'] === undefined ||
      (typeof v['unresolvedReviewThreads'] === 'number' &&
        v['unresolvedReviewThreads'] > 0 &&
        isValidUnresolvedReviewThreadAuthors(
          v['unresolvedReviewThreadAuthors'],
        ))) &&
    (v['unresolvedReviewThreadAuthorsTotal'] === undefined ||
      (typeof v['unresolvedReviewThreads'] === 'number' &&
        v['unresolvedReviewThreads'] > 0 &&
        typeof v['unresolvedReviewThreadAuthorsTotal'] === 'number' &&
        Number.isInteger(v['unresolvedReviewThreadAuthorsTotal']) &&
        v['unresolvedReviewThreadAuthorsTotal'] > 0 &&
        v['unresolvedReviewThreadAuthorsTotal'] <= 10_000))
  );
}

function isValidDependencyHostname(hostname: string): boolean {
  return (
    hostname.length > 0 &&
    hostname.length <= 253 &&
    hostname
      .split('.')
      .every(
        (label) =>
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
      )
  );
}

function dependencyUrl(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { number, url } = value as Record<string, unknown>;
  if (
    !isBindingUrl(url) ||
    !Number.isSafeInteger(number) ||
    !/^https:\/\/[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(
      url,
    ) ||
    !url.endsWith(`/pull/${number}`)
  )
    return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.href !== url || !isValidDependencyHostname(parsed.hostname))
      return undefined;
    return url.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Runtime guard for a session PR binding received from the daemon. */
export function isDaemonSessionPrInfo(
  value: unknown,
): value is DaemonSessionPrInfo {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const deliveryEntry =
    (v['source'] === 'create' || v['source'] === 'worktree') &&
    v['role'] !== 'review' &&
    v['role'] !== 'verify';
  const dependencyUpdatedAt = v['dependsOnPrsUpdatedAt'];
  if (
    dependencyUpdatedAt !== undefined &&
    (!deliveryEntry ||
      typeof dependencyUpdatedAt !== 'string' ||
      !Number.isFinite(Date.parse(dependencyUpdatedAt)))
  )
    return false;
  const refs = v['dependsOnPrs'];
  if (refs !== undefined) {
    if (!Array.isArray(refs) || refs.length !== 1 || !deliveryEntry)
      return false;
    const ref = refs[0];
    if (
      typeof ref !== 'object' ||
      ref === null ||
      Array.isArray(ref) ||
      Object.keys(ref).length !== 2
    )
      return false;
    const delivery = dependencyUrl(v);
    const upstream = dependencyUrl(ref);
    if (!delivery || !upstream || delivery === upstream) return false;
  }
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
    (v['headRefName'] === undefined || isRefName(v['headRefName'])) &&
    (v['baseRefName'] === undefined || isRefName(v['baseRefName'])) &&
    (v['issues'] === undefined ||
      (Array.isArray(v['issues']) &&
        v['issues'].length <= MAX_SESSION_PR_ISSUES &&
        v['issues'].every(isDaemonSessionIssueInfo)))
  );
}

const HEAD_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const REVIEW_ID_PATTERN = /^[1-9]\d{0,24}$/;

/** True for positive numeric GitHub review database ids (BigInt strings). */
export function isDaemonSessionPrReviewId(value: string): boolean {
  return REVIEW_ID_PATTERN.test(value);
}

/** Runtime guard for one live blocking review returned by the daemon. */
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

/** Runtime guard for the blocking-reviews response body from the daemon. */
export function isDaemonSessionPrBlockingReviewsResult(
  value: unknown,
): value is DaemonSessionPrBlockingReviewsResult {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const state = v['state'];
  const reviews = v['reviews'];
  return (
    (state === 'open' || state === 'merged' || state === 'closed') &&
    Array.isArray(reviews) &&
    reviews.every(isDaemonSessionPrBlockingReview) &&
    (v['headSha'] === undefined ||
      (typeof v['headSha'] === 'string' &&
        HEAD_SHA_PATTERN.test(v['headSha']))) &&
    (v['viewerLogin'] === undefined ||
      (typeof v['viewerLogin'] === 'string' &&
        v['viewerLogin'].length > 0 &&
        v['viewerLogin'].length <= 100 &&
        !hasControlCharacter(v['viewerLogin']))) &&
    (v['truncated'] === undefined || typeof v['truncated'] === 'boolean')
  );
}

/** True for a supported GitHub pull request merge method literal. */
export function isDaemonSessionPrMergeMethod(
  value: unknown,
): value is DaemonSessionPrMergeMethod {
  return value === 'merge' || value === 'squash' || value === 'rebase';
}

function isDaemonSessionPrAutoMergeRequest(
  value: unknown,
): value is DaemonSessionPrAutoMergeRequest {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    (v['enabledAt'] === undefined || isTimestamp(v['enabledAt'])) &&
    (v['mergeMethod'] === undefined ||
      isDaemonSessionPrMergeMethod(v['mergeMethod'])) &&
    (v['enabledBy'] === undefined ||
      (typeof v['enabledBy'] === 'string' &&
        v['enabledBy'].length > 0 &&
        v['enabledBy'].length <= 100 &&
        !hasControlCharacter(v['enabledBy'])))
  );
}

const MAX_SESSION_PR_MERGE_DEFAULT_TITLE_LENGTH = 256;
const MAX_SESSION_PR_MERGE_DEFAULT_MESSAGE_LENGTH = 4000;

function isDisallowedDefaultTextCodePoint(
  code: number,
  allowMultilineWhitespace: boolean,
): boolean {
  if (allowMultilineWhitespace && (code === 9 || code === 10 || code === 13)) {
    return false;
  }
  if (code <= 31 || (code >= 127 && code <= 159)) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  if (code === 0xfeff) return true;
  return code >= 0xd800 && code <= 0xdfff;
}

function hasDisallowedDefaultTextCharacter(
  value: string,
  allowMultilineWhitespace: boolean,
): boolean {
  for (const ch of value) {
    if (
      isDisallowedDefaultTextCodePoint(
        ch.codePointAt(0) ?? 0,
        allowMultilineWhitespace,
      )
    ) {
      return true;
    }
  }
  return false;
}

function isDaemonSessionPrMergeCommitDefault(
  value: unknown,
): value is DaemonSessionPrMergeCommitDefault {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    (v['title'] === undefined ||
      (typeof v['title'] === 'string' &&
        v['title'].length <= MAX_SESSION_PR_MERGE_DEFAULT_TITLE_LENGTH &&
        !hasDisallowedDefaultTextCharacter(v['title'], false))) &&
    (v['message'] === undefined ||
      (typeof v['message'] === 'string' &&
        v['message'].length <= MAX_SESSION_PR_MERGE_DEFAULT_MESSAGE_LENGTH &&
        !hasDisallowedDefaultTextCharacter(v['message'], true))) &&
    (v['messageTruncated'] === undefined ||
      typeof v['messageTruncated'] === 'boolean')
  );
}

function isDaemonSessionPrMergeDefaultCommitMessages(
  value: unknown,
): value is DaemonSessionPrMergeDefaultCommitMessages {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    (v['squash'] === undefined ||
      isDaemonSessionPrMergeCommitDefault(v['squash'])) &&
    (v['merge'] === undefined ||
      isDaemonSessionPrMergeCommitDefault(v['merge']))
  );
}

/** Runtime guard for the live merge-info response body from the daemon. */
export function isDaemonSessionPrMergeInfo(
  value: unknown,
): value is DaemonSessionPrMergeInfo {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const state = v['state'];
  const allowed = v['allowedMergeMethods'];
  const autoMergeRequest = v['autoMergeRequest'];
  return (
    (state === 'open' || state === 'merged' || state === 'closed') &&
    typeof v['isDraft'] === 'boolean' &&
    typeof v['autoMergeAllowed'] === 'boolean' &&
    Array.isArray(allowed) &&
    allowed.length <= 3 &&
    allowed.every(isDaemonSessionPrMergeMethod) &&
    (autoMergeRequest === null ||
      isDaemonSessionPrAutoMergeRequest(autoMergeRequest)) &&
    (v['title'] === undefined ||
      (typeof v['title'] === 'string' &&
        v['title'].length <= 512 &&
        !hasControlCharacter(v['title']))) &&
    (v['headSha'] === undefined ||
      (typeof v['headSha'] === 'string' &&
        HEAD_SHA_PATTERN.test(v['headSha']))) &&
    (v['headRefName'] === undefined || isRefName(v['headRefName'])) &&
    (v['baseRefName'] === undefined || isRefName(v['baseRefName'])) &&
    (v['mergeable'] === undefined ||
      v['mergeable'] === 'mergeable' ||
      v['mergeable'] === 'conflicting' ||
      v['mergeable'] === 'unknown') &&
    (v['mergeStateStatus'] === undefined ||
      isDaemonSessionPrMergeStateStatus(v['mergeStateStatus'])) &&
    (v['isMergeQueueEnabled'] === undefined ||
      typeof v['isMergeQueueEnabled'] === 'boolean') &&
    (v['viewerCanMergeAsAdmin'] === undefined ||
      typeof v['viewerCanMergeAsAdmin'] === 'boolean') &&
    (v['viewerLogin'] === undefined ||
      (typeof v['viewerLogin'] === 'string' &&
        v['viewerLogin'].length > 0 &&
        v['viewerLogin'].length <= 100 &&
        !hasControlCharacter(v['viewerLogin']))) &&
    (v['defaultCommitMessages'] === undefined ||
      isDaemonSessionPrMergeDefaultCommitMessages(v['defaultCommitMessages']))
  );
}

/** Runtime guard for the live retarget-info response body from the daemon. */
export function isDaemonSessionPrRetargetInfo(
  value: unknown,
): value is DaemonSessionPrRetargetInfo {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  const state = v['state'];
  const branches = v['branches'];
  return (
    (state === 'open' || state === 'merged' || state === 'closed') &&
    typeof v['isDraft'] === 'boolean' &&
    Array.isArray(branches) &&
    branches.length <= 100 &&
    branches.every(isRefName) &&
    (v['isCrossRepository'] === undefined ||
      typeof v['isCrossRepository'] === 'boolean') &&
    (v['title'] === undefined ||
      (typeof v['title'] === 'string' &&
        v['title'].length <= 512 &&
        !hasControlCharacter(v['title']))) &&
    (v['headSha'] === undefined ||
      (typeof v['headSha'] === 'string' &&
        HEAD_SHA_PATTERN.test(v['headSha']))) &&
    (v['headRefName'] === undefined || isRefName(v['headRefName'])) &&
    (v['baseRefName'] === undefined || isRefName(v['baseRefName'])) &&
    (v['defaultBranch'] === undefined || isRefName(v['defaultBranch'])) &&
    (v['branchesTruncated'] === undefined ||
      typeof v['branchesTruncated'] === 'boolean') &&
    (v['viewerLogin'] === undefined ||
      (typeof v['viewerLogin'] === 'string' &&
        v['viewerLogin'].length > 0 &&
        v['viewerLogin'].length <= 100 &&
        !hasControlCharacter(v['viewerLogin']))) &&
    (v['viewerCanUpdate'] === undefined ||
      typeof v['viewerCanUpdate'] === 'boolean')
  );
}
