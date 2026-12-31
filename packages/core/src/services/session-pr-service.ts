/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import lockfile from 'proper-lockfile';
import { isNodeError } from '../utils/errors.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { SESSION_PR_ISSUE_LIST_LIMIT } from '../utils/github-pr-issues.js';
import {
  hasControlOrBidiCharacter,
  SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH,
  SESSION_PR_VERIFICATION_ASSERTION_MAX,
  SESSION_PR_VERIFICATION_REASONS,
  SESSION_PR_VERIFICATION_STATUSES,
  type SessionPrVerification,
  type SessionPrVerificationReason,
  type SessionPrVerificationStatus,
} from '../utils/pr-comment-insights.js';

export {
  SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH,
  SESSION_PR_VERIFICATION_ASSERTION_MAX,
  SESSION_PR_VERIFICATION_REASONS,
  SESSION_PR_VERIFICATION_STATUSES,
  type SessionPrVerification,
  type SessionPrVerificationReason,
  type SessionPrVerificationStatus,
};

const debugLogger = createDebugLogger('SESSION_PR');

/**
 * Persisted GitHub pull request binding for a session. Written by the daemon
 * when a PR is created from the session (e.g. the Web Shell Git dialog), and
 * read on session listing so the binding survives daemon restarts. A session
 * may produce several PRs (stacked or unrelated), so the sidecar keeps a
 * bounded list ordered by binding time — the last entry is the latest.
 *
 * Stored as a sidecar JSON file alongside the session's JSONL transcript at
 * `<chatsDir>/<sessionId>.pr.json`.
 */
export interface SessionPrCommentActivity {
  id: string;
  createdAt: string;
  author?: string;
  excerpt?: string;
}

export interface SessionPrUnresolvedReviewThreadAuthor {
  author: string;
  count: number;
}

export function isSessionPrVerificationStatus(
  value: unknown,
): value is SessionPrVerificationStatus {
  return (
    typeof value === 'string' &&
    (SESSION_PR_VERIFICATION_STATUSES as readonly string[]).includes(value)
  );
}

export function isSessionPrVerificationReason(
  value: unknown,
): value is SessionPrVerificationReason {
  return (
    typeof value === 'string' &&
    (SESSION_PR_VERIFICATION_REASONS as readonly string[]).includes(value)
  );
}

export type SessionPrReviewDecision =
  | 'approved'
  | 'changes_requested'
  | 'review_required';

export type SessionPrMergeStateStatus =
  | 'behind'
  | 'blocked'
  | 'clean'
  | 'dirty'
  | 'draft'
  | 'has_hooks'
  | 'unknown'
  | 'unstable';

export function isValidSessionPrMergeStateStatus(
  value: unknown,
): value is SessionPrMergeStateStatus {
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

export type PrAttentionReason = {
  kind: 'review' | 'thread' | 'ci' | 'conflict' | 'behind';
  key: string;
  state: 'action' | 'waiting' | 'unknown' | 'cleared';
  evidence: string;
};

export type PrAttention = {
  headSha: string;
  observedAt: string;
  validUntil: string;
  complete: boolean;
  reasons: PrAttentionReason[];
};

export interface SessionPrActivity {
  observedAt: string;
  inboxAttention?: PrAttention;
  /** Last successful comment-activity query; absent when never read or failing. */
  commentsObservedAt?: string;
  headSha?: string;
  isDraft?: boolean;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  mergeStateStatus?: SessionPrMergeStateStatus;
  checks?: 'none' | 'passing' | 'failing' | 'pending';
  failingChecks?: string[];
  failingChecksTotal?: number;
  pendingChecks?: string[];
  pendingChecksTotal?: number;
  reviewDecision?: SessionPrReviewDecision;
  approvedBy?: string[];
  approvedByTotal?: number;
  /**
   * Bounded list of distinct active `CHANGES_REQUESTED` reviewer logins
   * ordered newest request first (at most 5). `[]` means the review query ran
   * and observed none; `undefined` means unobserved.
   */
  changesRequestedBy?: string[];
  /** Total distinct `CHANGES_REQUESTED` reviewers when exceeding the capped list. */
  changesRequestedByTotal?: number;
  latestComment?: SessionPrCommentActivity;
  verification?: SessionPrVerification;
  unresolvedReviewThreads?: number;
  /** True when earlier review threads were outside the sampled window, making the count a lower bound. */
  unresolvedReviewThreadsTruncated?: true;
  /**
   * Bounded breakdown of unresolved review threads by initiating comment
   * author (at most 5, ordered by thread count descending then login). Only
   * present when `unresolvedReviewThreads > 0` and at least one known author
   * was observed.
   */
  unresolvedReviewThreadAuthors?: SessionPrUnresolvedReviewThreadAuthor[];
  /** Total distinct unresolved thread authors when exceeding the capped list. */
  unresolvedReviewThreadAuthorsTotal?: number;
}

export interface SessionPr {
  number: number;
  url: string;
  createdAt: string;
  /** Snapshot at last write/refresh; refreshed by the daemon timer. */
  state?: SessionPrState;
  /** Daemon-derived GitHub observation; absent until a full view succeeds. */
  activity?: SessionPrActivity;
  /**
   * Binding provenance, ranked by the tail cap's eviction: the session's
   * convention and created PRs outrank PRs it merely reviewed. Absent on
   * entries persisted before provenance was recorded.
   */
  source?: SessionPrSource;
  /**
   * The job this session does for the PR (role-aware bound delivery).
   * Assigned by the command-position backfill (`/review`, `/verify-pr`,
   * `/autofix-pr`) or explicitly through the metadata route; absent means
   * untyped.
   */
  role?: SessionPrRole;
  dependsOnPrs?: ReadonlyArray<{ number: number; url: string }>;
  /**
   * Last explicit dependency set/clear write time, used to order split-pair
   * merges without changing binding recency (`createdAt`, which autofix
   * ownership validates against).
   */
  dependsOnPrsUpdatedAt?: string;
  /**
   * Issues the PR closes (GitHub's closing references), snapshotted by the
   * daemon timer — never bound by clients. Absent until the first refresh
   * after binding; an empty array means "fetched, none".
   */
  issues?: SessionPrIssue[];
  /**
   * The PR's head branch, snapshotted by the daemon's refresh sweep. Absent on
   * bindings persisted before branch refs were recorded and on entries the
   * sweep could not list (another repository, or beyond gh's list window).
   */
  headRefName?: string;
  /**
   * The PR's base branch — the upstream a stacked PR builds on. Same
   * provenance and absence semantics as {@link SessionPr.headRefName}.
   */
  baseRefName?: string;
  /**
   * Durable evidence that a malformed `issues` snapshot was dropped on read,
   * so `issues: undefined` here means "unknown", not "never fetched". Without
   * it the first whole-list write for a sibling entry would sanitize the file
   * and make the entry indistinguishable from a legacy binding, letting the
   * refresh sweep retire it with a terminal `issues: []` while GitHub is
   * unreachable. Cleared by the write that stores a fetched `issues` array;
   * only consulted while `issues` is absent.
   */
  issuesDropped?: true;
}

export type SessionPrState = 'open' | 'merged' | 'closed';

/**
 * Why a binding exists. The worktree slug/branch convention names the PR the
 * session EXISTS FOR; a gh-verified create names the PR the session CREATED;
 * a `/review` or `/verify-pr` command names a PR it merely looked at.
 */
export type SessionPrSource = 'create' | 'worktree' | 'review';

/**
 * The job a bound session does for a PR — the routing axis of the GitHub
 * channel's role-aware bound delivery (one winner per role, fan-out across
 * roles). A closed vocabulary: the command-position backfill assigns
 * `review` / `verify` / `fix` from `/review` / `/verify-pr` / `/autofix-pr`;
 * `fix` is also bound explicitly through the session metadata route. Absent
 * means untyped: every binding persisted before roles existed stays valid.
 */
export const PR_BINDING_ROLES = ['review', 'verify', 'fix'] as const;

export type SessionPrRole = (typeof PR_BINDING_ROLES)[number];

export function isSessionPrRole(value: unknown): value is SessionPrRole {
  return (
    typeof value === 'string' &&
    (PR_BINDING_ROLES as readonly string[]).includes(value)
  );
}

export interface SessionPrIssue {
  number: number;
  url: string;
  /** Snapshot at last refresh; `not_planned` covers GitHub's "duplicate" too. */
  state?: SessionPrIssueState;
}

export type SessionPrIssueState = 'open' | 'completed' | 'not_planned';

/** Bound on the persisted PR list; oldest bindings are dropped beyond it. */
export const SESSION_PR_LIST_LIMIT = 10;

/** Upper bound for a bound PR URL; generous for enterprise hosts + long paths. */
export const SESSION_PR_URL_MAX_LENGTH = 2048;
export const SESSION_PR_ACTIVITY_FAILING_CHECKS_LIMIT = 5;
export const SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH = 512;
export const SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT = 5;
export const SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT = 5;
export const SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT = 5;
export const SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH = 100;
/** Upper bound for a persisted branch ref; git names are far shorter. */
export const SESSION_PR_REF_NAME_MAX_LENGTH = 255;

interface SessionPrList {
  prs: SessionPr[];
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
 * Shape check for a binding url: rendered as a link target (http(s) only),
 * bounded, and free of control characters (the bridge interpolates it into
 * a stderr audit line, where a control character would forge log lines).
 * Every writer that persists a caller-supplied url must apply it: the
 * reader fails the WHOLE list closed on one invalid PR url, and drops any
 * derived `issues` snapshot containing an invalid issue url. PR and issue
 * urls share the rule.
 */
export function isValidSessionPrUrl(url: string): boolean {
  return (
    url.length <= SESSION_PR_URL_MAX_LENGTH &&
    /^https?:\/\//i.test(url) &&
    !hasControlCharacter(url)
  );
}

function isValidBindingUrl(value: unknown): value is string {
  return typeof value === 'string' && isValidSessionPrUrl(value);
}

function isValidSessionPrIssue(value: unknown): value is SessionPrIssue {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['number'] === 'number' &&
    Number.isInteger(v['number']) &&
    v['number'] > 0 &&
    isValidBindingUrl(v['url']) &&
    (v['state'] === undefined ||
      v['state'] === 'open' ||
      v['state'] === 'completed' ||
      v['state'] === 'not_planned')
  );
}

function isValidTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

export function isValidSessionPrCommentActivity(
  value: unknown,
): value is SessionPrCommentActivity {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v['id'] === 'string' &&
    v['id'].length > 0 &&
    v['id'].length <= 256 &&
    !hasControlCharacter(v['id']) &&
    isValidTimestamp(v['createdAt']) &&
    (v['author'] === undefined ||
      (typeof v['author'] === 'string' &&
        v['author'].length > 0 &&
        v['author'].length <= 100 &&
        !hasControlCharacter(v['author']))) &&
    (v['excerpt'] === undefined ||
      (typeof v['excerpt'] === 'string' &&
        v['excerpt'].length > 0 &&
        v['excerpt'].length <= SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH &&
        v['excerpt'].trim().length > 0 &&
        !hasControlOrBidiCharacter(v['excerpt'])))
  );
}

function isValidAssertionCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= SESSION_PR_VERIFICATION_ASSERTION_MAX
  );
}

export function isValidSessionPrVerification(
  value: unknown,
): value is SessionPrVerification {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  if (!isSessionPrVerificationStatus(v['status'])) return false;
  if (
    v['reason'] !== undefined &&
    !isSessionPrVerificationReason(v['reason'])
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
  const anyAssertion =
    passed !== undefined || failed !== undefined || total !== undefined;
  if (anyAssertion) {
    if (
      !isValidAssertionCount(passed) ||
      !isValidAssertionCount(failed) ||
      !isValidAssertionCount(total) ||
      passed + failed !== total
    ) {
      return false;
    }
  }
  if (!isValidTimestamp(v['updatedAt'])) return false;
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

function isValidCommentActivity(
  value: unknown,
): value is SessionPrCommentActivity {
  return isValidSessionPrCommentActivity(value);
}

export function isValidSessionPrUnresolvedReviewThreadAuthors(
  value: unknown,
): value is SessionPrUnresolvedReviewThreadAuthor[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > SESSION_PR_ACTIVITY_UNRESOLVED_THREAD_AUTHORS_LIMIT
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
      item['author'].length <= SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH &&
      !hasControlCharacter(item['author']) &&
      typeof item['count'] === 'number' &&
      Number.isInteger(item['count']) &&
      item['count'] > 0 &&
      item['count'] <= 10_000
    );
  });
}

function isValidReviewerLoginList(
  value: unknown,
  limit: number,
): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= limit &&
    value.every(
      (login) =>
        typeof login === 'string' &&
        login.length > 0 &&
        login.length <= SESSION_PR_ACTIVITY_APPROVER_LOGIN_MAX_LENGTH &&
        !hasControlCharacter(login),
    )
  );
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

export function isPrAttention(value: unknown): value is PrAttention {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<PrAttention>;
  if (
    typeof v.headSha !== 'string' ||
    !/^[0-9a-f]{7,64}$/i.test(v.headSha) ||
    !isValidTimestamp(v.observedAt) ||
    !isValidTimestamp(v.validUntil) ||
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

function isValidActivity(value: unknown): value is SessionPrActivity {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    isValidTimestamp(v['observedAt']) &&
    (v['commentsObservedAt'] === undefined ||
      isValidTimestamp(v['commentsObservedAt'])) &&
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
      isValidSessionPrMergeStateStatus(v['mergeStateStatus'])) &&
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
      isValidReviewerLoginList(
        v['approvedBy'],
        SESSION_PR_ACTIVITY_APPROVED_BY_LIMIT,
      )) &&
    (v['approvedByTotal'] === undefined ||
      (typeof v['approvedByTotal'] === 'number' &&
        Number.isInteger(v['approvedByTotal']) &&
        v['approvedByTotal'] > 0 &&
        v['approvedByTotal'] <= 10_000)) &&
    (v['changesRequestedBy'] === undefined ||
      isValidReviewerLoginList(
        v['changesRequestedBy'],
        SESSION_PR_ACTIVITY_CHANGES_REQUESTED_BY_LIMIT,
      )) &&
    (v['changesRequestedByTotal'] === undefined ||
      (typeof v['changesRequestedByTotal'] === 'number' &&
        Number.isInteger(v['changesRequestedByTotal']) &&
        v['changesRequestedByTotal'] > 0 &&
        v['changesRequestedByTotal'] <= 10_000)) &&
    (v['failingChecks'] === undefined ||
      (Array.isArray(v['failingChecks']) &&
        v['failingChecks'].length <= SESSION_PR_ACTIVITY_FAILING_CHECKS_LIMIT &&
        v['failingChecks'].every(
          (name) =>
            typeof name === 'string' &&
            name.length > 0 &&
            name.length <= SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH &&
            !hasControlCharacter(name),
        ))) &&
    (v['failingChecksTotal'] === undefined ||
      (typeof v['failingChecksTotal'] === 'number' &&
        Number.isInteger(v['failingChecksTotal']) &&
        v['failingChecksTotal'] > 0 &&
        v['failingChecksTotal'] <= 10_000)) &&
    (v['pendingChecks'] === undefined ||
      (Array.isArray(v['pendingChecks']) &&
        v['pendingChecks'].length <= SESSION_PR_ACTIVITY_FAILING_CHECKS_LIMIT &&
        v['pendingChecks'].every(
          (name) =>
            typeof name === 'string' &&
            name.length > 0 &&
            name.length <= SESSION_PR_ACTIVITY_FAILING_CHECK_NAME_MAX_LENGTH &&
            !hasControlCharacter(name),
        ))) &&
    (v['pendingChecksTotal'] === undefined ||
      (typeof v['pendingChecksTotal'] === 'number' &&
        Number.isInteger(v['pendingChecksTotal']) &&
        v['pendingChecksTotal'] > 0 &&
        v['pendingChecksTotal'] <= 10_000)) &&
    (v['latestComment'] === undefined ||
      isValidCommentActivity(v['latestComment'])) &&
    (v['verification'] === undefined ||
      isValidSessionPrVerification(v['verification'])) &&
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
        isValidSessionPrUnresolvedReviewThreadAuthors(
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

/**
 * A branch ref is rendered as text and compared against other sessions' refs,
 * so it must be bounded and free of control characters. An empty string is not
 * a ref: GitHub reports one for a deleted head, and persisting it would make
 * every such PR match every other one.
 */
function isValidSessionPrRefName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= SESSION_PR_REF_NAME_MAX_LENGTH &&
    !hasControlCharacter(value)
  );
}

function isValidSessionPrIssues(value: unknown): value is SessionPrIssue[] {
  return (
    Array.isArray(value) &&
    value.length <= SESSION_PR_ISSUE_LIST_LIMIT &&
    value.every(isValidSessionPrIssue)
  );
}

/**
 * Runtime shape check for authoritative binding identity and routing fields
 * (`number`, `url`, `createdAt`, `role`). Any failure voids the whole
 * sidecar: an entry whose identity or delivery role is corrupt cannot be
 * safely attributed or routed, so it must never pass through or look like
 * an authoritative unbind. Non-routing metadata (`state`, `source`) is
 * sanitized per entry on read instead — see {@link parseSessionPrListOnRead}.
 */
function isValidSessionPrIdentity(
  value: unknown,
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v['number'] === 'number' &&
    Number.isInteger(v['number']) &&
    v['number'] > 0 &&
    isValidBindingUrl(v['url']) &&
    typeof v['createdAt'] === 'string' &&
    (v['role'] === undefined || isSessionPrRole(v['role']))
  );
}

function isValidSessionPrState(value: unknown): value is SessionPrState {
  return value === 'open' || value === 'merged' || value === 'closed';
}

function isValidSessionPrSource(value: unknown): value is SessionPrSource {
  return value === 'create' || value === 'worktree' || value === 'review';
}

/**
 * Runtime shape check for authoritative binding fields: identity/routing
 * plus valid-or-absent `state` and `source`. The strict write validator uses
 * it so no off-vocabulary value is ever persisted; the read path sanitizes
 * `state` and `source` per entry rather than voiding the whole list.
 */
function isValidSessionPrCore(
  value: unknown,
): value is Record<string, unknown> {
  if (!isValidSessionPrIdentity(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    (v['state'] === undefined || isValidSessionPrState(v['state'])) &&
    (v['source'] === undefined || isValidSessionPrSource(v['source']))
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

type ParsedDependencyRef =
  | { ok: true; number: number; url: string }
  | { ok: false; reason: 'malformed' | 'unsupported' };

function parseDependencyRef(value: unknown): ParsedDependencyRef {
  if (typeof value !== 'string' || value.length > SESSION_PR_URL_MAX_LENGTH)
    return { ok: false, reason: 'malformed' };
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value))
    return { ok: false, reason: 'malformed' };
  const match =
    /^https:\/\/[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*)$/.exec(
      value,
    );
  if (!match) return { ok: false, reason: 'unsupported' };
  const parsed = new URL(value);
  if (parsed.href !== value || !isValidDependencyHostname(parsed.hostname))
    return { ok: false, reason: 'malformed' };
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number)) return { ok: false, reason: 'malformed' };
  return { ok: true, number, url: value };
}

function dependencyNumber(url: unknown): number | undefined {
  const parsed = parseDependencyRef(url);
  return parsed.ok ? parsed.number : undefined;
}

export function canonicalDependencyBindingUrl(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    return undefined;
  const match =
    /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/|\.(?:diff|patch)$|$)/i.exec(
      parsed.pathname,
    );
  if (!match) return undefined;
  return `https://${parsed.host}/${match[1]}/${match[2]}/pull/${match[3]}`.toLowerCase();
}

function sessionPrIdentityUrl(url: string): string {
  return canonicalDependencyBindingUrl(url) ?? canonicalSessionPrUrl(url);
}

function isDelivery(pr: { source?: unknown; role?: unknown }): boolean {
  return (
    (pr.source === 'create' || pr.source === 'worktree') &&
    pr.role !== 'review' &&
    pr.role !== 'verify'
  );
}

function validDependencies(pr: Record<string, unknown>): boolean {
  const refs = pr['dependsOnPrs'];
  if (refs === undefined) return true;
  const url = pr['url'];
  if (
    !Array.isArray(refs) ||
    refs.length !== 1 ||
    typeof url !== 'string' ||
    dependencyNumber(url) !== pr['number'] ||
    !isDelivery(pr)
  )
    return false;
  const ref: unknown = refs[0];
  return (
    typeof ref === 'object' &&
    ref !== null &&
    Object.keys(ref).length === 2 &&
    'number' in ref &&
    'url' in ref &&
    typeof ref.number === 'number' &&
    typeof ref.url === 'string' &&
    dependencyNumber(ref.url) === ref.number &&
    ref.url.toLowerCase() !== url.toLowerCase()
  );
}

export type SessionPrDependencyRefusal =
  | 'malformed'
  | 'unsupported'
  | 'unreadable'
  | 'not-bound'
  | 'not-delivery'
  | 'ambiguous'
  | 'conflict'
  | 'self'
  | 'invalid';

export type SessionPrDependencyResult =
  | { status: 'ok'; pr: SessionPr; unchanged?: true }
  | { status: SessionPrDependencyRefusal };

export function setSessionPrDependency(
  filePath: string,
  deliveryUrl: string,
  upstreamUrl: string | null,
  { ifEmpty = false }: { ifEmpty?: boolean } = {},
): Promise<SessionPrDependencyResult> {
  return enqueuePrMutation(filePath, async () => {
    const deliveryRef = parseDependencyRef(deliveryUrl);
    if (!deliveryRef.ok) return { status: deliveryRef.reason };
    let upstreamRef: { number: number; url: string } | undefined;
    if (upstreamUrl !== null) {
      const parsed = parseDependencyRef(upstreamUrl);
      if (!parsed.ok) return { status: parsed.reason };
      if (
        canonicalSessionPrUrl(parsed.url) ===
        canonicalSessionPrUrl(deliveryRef.url)
      )
        return { status: 'self' };
      upstreamRef = parsed;
    }
    const read = await readSessionPrsDetailed(filePath);
    if (read.status === 'invalid') return { status: 'unreadable' };
    if (read.status === 'absent') return { status: 'not-bound' };
    const prs = read.prs;
    const canonicalDeliveryUrl = canonicalDependencyBindingUrl(deliveryRef.url);
    if (!canonicalDeliveryUrl) return { status: 'invalid' };
    const matches = prs.filter(
      (pr) =>
        pr.number === deliveryRef.number &&
        canonicalDependencyBindingUrl(pr.url) === canonicalDeliveryUrl,
    );
    if (matches.length > 1) return { status: 'ambiguous' };
    const delivery = matches[0];
    if (!delivery) return { status: 'not-bound' };
    if (!isDelivery(delivery)) return { status: 'not-delivery' };
    if (ifEmpty) {
      if (!upstreamRef) return { status: 'malformed' };
      // A sanitized read may have dropped an invalid dependency, not an empty one.
      const droppedDependency = read.droppedSnapshots?.some(
        (snapshot) =>
          snapshot.number === delivery.number &&
          canonicalDependencyBindingUrl(snapshot.url) ===
            canonicalDeliveryUrl &&
          snapshot.fields.some(
            (field) =>
              field === 'dependsOnPrs' || field === 'dependsOnPrsUpdatedAt',
          ),
      );
      const normalizedDelivery = canonicalDependencyBindingUrl(delivery.url);
      if (
        droppedDependency ||
        !normalizedDelivery ||
        dependencyNumber(normalizedDelivery) !== delivery.number
      )
        return { status: 'unreadable' };
      const existing = delivery.dependsOnPrs?.[0];
      if (existing) {
        return canonicalSessionPrUrl(existing.url) ===
          canonicalSessionPrUrl(upstreamRef.url)
          ? { status: 'ok', pr: delivery, unchanged: true }
          : { status: 'conflict' };
      }
    }
    if (upstreamRef) {
      if (dependencyNumber(delivery.url) !== deliveryRef.number)
        delivery.url = deliveryRef.url;
      delivery.dependsOnPrs = [
        { number: upstreamRef.number, url: upstreamRef.url },
      ];
    } else delete delivery.dependsOnPrs;
    const previousDependencyUpdate = sessionPrTime(
      delivery.dependsOnPrsUpdatedAt,
    );
    delivery.dependsOnPrsUpdatedAt = new Date(
      Number.isFinite(previousDependencyUpdate)
        ? Math.max(Date.now(), previousDependencyUpdate + 1)
        : Date.now(),
    ).toISOString();
    if (!isValidSessionPr(delivery)) return { status: 'invalid' };
    await writeSessionPrs(filePath, prs);
    return { status: 'ok', pr: delivery };
  });
}

/** Runtime shape check for one entry (strict — used on write boundaries). */
function isValidSessionPr(value: unknown): value is SessionPr {
  if (!isValidSessionPrCore(value) || !validDependencies(value)) return false;
  return (
    (value['activity'] === undefined || isValidActivity(value['activity'])) &&
    (value['issues'] === undefined ||
      isValidSessionPrIssues(value['issues'])) &&
    (value['headRefName'] === undefined ||
      isValidSessionPrRefName(value['headRefName'])) &&
    (value['baseRefName'] === undefined ||
      isValidSessionPrRefName(value['baseRefName'])) &&
    (value['issuesDropped'] === undefined || value['issuesDropped'] === true) &&
    (value['dependsOnPrsUpdatedAt'] === undefined ||
      (isDelivery(value) &&
        typeof value['dependsOnPrsUpdatedAt'] === 'string' &&
        Number.isFinite(sessionPrTime(value['dependsOnPrsUpdatedAt']))))
  );
}

export type SessionPrDerivedField = 'activity' | 'issues';
export type SessionPrDroppedField =
  | SessionPrDerivedField
  | 'dependsOnPrs'
  | 'dependsOnPrsUpdatedAt'
  | 'state'
  | 'source'
  | 'headRefName'
  | 'baseRefName';

export interface DroppedSessionPrSnapshot {
  number: number;
  url: string;
  fields: readonly SessionPrDroppedField[];
}

export function formatDroppedSessionPrSnapshots(
  dropped: readonly DroppedSessionPrSnapshot[],
): string {
  return dropped
    .map((entry) => `#${entry.number} (${entry.fields.join(', ')})`)
    .join('; ');
}

/**
 * Runtime shape check for a parsed sidecar object on read. Guards against
 * partial writes and manual edits (same rationale as the worktree sidecar
 * check). An EMPTY list is a valid shape: replaceSessionPrs's explicit empty
 * plan clears the bindings by writing {prs: []}, and that clear must read back
 * as an authoritative "no bindings", not as corruption.
 *
 * Binding identity and routing (`number`, `url`, `createdAt`, `role`) still
 * fail the whole list closed on any violation. Non-routing metadata
 * (`state`, `source`, `headRefName`, `baseRefName` — e.g. a hand-written
 * registration stamping `source: "manual"`) and daemon-derived snapshots
 * (`activity`, `issues`) degrade gracefully per entry to their absent (legacy)
 * semantics, so one bad field never voids the other bindings and the next write
 * heals the sidecar on disk. Voiding the whole list for an unknown `source` or
 * `state` hands the upsert writers an empty read, and their recovery write
 * silently replaces the entire binding history with the new candidate. Both
 * clean and sanitized entries pass through `isValidSessionPr` so any future
 * field added to the strict validator fails closed until explicitly handled
 * here.
 */
function parseSessionPrListOnRead(
  value: unknown,
  filePath: string,
): { prs: SessionPr[]; droppedSnapshots: DroppedSessionPrSnapshot[] } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const prs = (value as Record<string, unknown>)['prs'];
  if (!Array.isArray(prs)) return null;
  const result: SessionPr[] = [];
  const droppedSnapshots: DroppedSessionPrSnapshot[] = [];
  for (const item of prs) {
    if (isValidSessionPr(item)) {
      result.push(item);
      continue;
    }
    if (!isValidSessionPrIdentity(item)) return null;
    const badDependsOnPrs =
      item['dependsOnPrs'] !== undefined && !validDependencies(item);
    const badDependsOnPrsUpdatedAt =
      item['dependsOnPrsUpdatedAt'] !== undefined &&
      (badDependsOnPrs ||
        !isDelivery(item) ||
        typeof item['dependsOnPrsUpdatedAt'] !== 'string' ||
        !Number.isFinite(sessionPrTime(item['dependsOnPrsUpdatedAt'])));
    const badState =
      item['state'] !== undefined && !isValidSessionPrState(item['state']);
    const badSource =
      item['source'] !== undefined && !isValidSessionPrSource(item['source']);
    const badActivity =
      item['activity'] !== undefined && !isValidActivity(item['activity']);
    const badIssues =
      item['issues'] !== undefined && !isValidSessionPrIssues(item['issues']);
    const badHeadRefName =
      item['headRefName'] !== undefined &&
      !isValidSessionPrRefName(item['headRefName']);
    const badBaseRefName =
      item['baseRefName'] !== undefined &&
      !isValidSessionPrRefName(item['baseRefName']);
    if (
      !badDependsOnPrs &&
      !badDependsOnPrsUpdatedAt &&
      !badState &&
      !badSource &&
      !badActivity &&
      !badIssues &&
      !badHeadRefName &&
      !badBaseRefName
    ) {
      return null;
    }
    const fields: SessionPrDroppedField[] = [];
    const sanitized: Record<string, unknown> = { ...item };
    if (badDependsOnPrs) {
      delete sanitized['dependsOnPrs'];
      fields.push('dependsOnPrs');
    }
    if (badDependsOnPrsUpdatedAt) {
      delete sanitized['dependsOnPrsUpdatedAt'];
      fields.push('dependsOnPrsUpdatedAt');
    }
    if (badState) {
      delete sanitized['state'];
      fields.push('state');
    }
    if (badSource) {
      delete sanitized['source'];
      fields.push('source');
    }
    if (badActivity) {
      delete sanitized['activity'];
      fields.push('activity');
    }
    if (badIssues) {
      delete sanitized['issues'];
      // Persisted by the next whole-list write so the drop survives a sibling
      // entry's refresh instead of degrading to "never fetched".
      sanitized['issuesDropped'] = true;
      fields.push('issues');
    }
    if (badHeadRefName) {
      delete sanitized['headRefName'];
      fields.push('headRefName');
    }
    if (badBaseRefName) {
      delete sanitized['baseRefName'];
      fields.push('baseRefName');
    }
    if (!isValidSessionPr(sanitized)) return null;
    droppedSnapshots.push({
      number: sanitized.number,
      url: sanitized.url,
      fields,
    });
    result.push(sanitized);
  }
  if (droppedSnapshots.length > 0) {
    debugLogger.warn(
      `Dropped malformed PR sidecar field(s) in ${filePath}: ${formatDroppedSessionPrSnapshots(droppedSnapshots)}`,
    );
  }
  return { prs: result, droppedSnapshots };
}

export type SessionPrsReadResult =
  | {
      status: 'ok';
      prs: SessionPr[];
      /**
       * Present only when one or more entries had a malformed non-routing
       * field dropped on read: off-vocabulary metadata (`state` / `source`)
       * or daemon-derived snapshots (`activity` / `issues`). Lets daemon
       * callers emit a structured warning and lets the refresh sweep
       * distinguish a dropped `issues` snapshot from a genuinely
       * never-fetched merged entry.
       */
      droppedSnapshots?: readonly DroppedSessionPrSnapshot[];
    }
  | { status: 'absent' }
  | { status: 'invalid' };

/**
 * Read the sidecar, distinguishing an ABSENT file (the session was never
 * bound, or its last binding was removed — an authoritative "no bindings")
 * from an INVALID one (bad JSON or failed identity or routing shape check —
 * the bindings are unknown, not empty). A well-formed EMPTY list is a valid
 * clear, not corruption: it reads back as ok with no entries, the same
 * authoritative "no bindings" as an absent file. Callers that project bindings
 * into authoritative snapshots need the distinction; a corrupt sidecar must not
 * read as an unbind. Throws only on unexpected I/O errors.
 */
export async function readSessionPrsDetailed(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionPrsReadResult> {
  let raw: string;
  try {
    options.signal?.throwIfAborted();
    raw = options.signal
      ? await fs.readFile(filePath, {
          encoding: 'utf-8',
          signal: options.signal,
        })
      : await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isNodeError(error) && error.code === 'ENOENT') {
      return { status: 'absent' };
    }
    throw error;
  }
  options.signal?.throwIfAborted();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'invalid' };
  }
  options.signal?.throwIfAborted();
  const parsedList = parseSessionPrListOnRead(parsed, filePath);
  if (parsedList === null) return { status: 'invalid' };
  return parsedList.droppedSnapshots.length > 0
    ? {
        status: 'ok',
        prs: parsedList.prs,
        droppedSnapshots: parsedList.droppedSnapshots,
      }
    : { status: 'ok', prs: parsedList.prs };
}

/**
 * Read the sidecar. Returns null when the file does not exist, is invalid
 * JSON, or fails the shape check. Throws only on unexpected I/O errors.
 */
export async function readSessionPrs(
  filePath: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionPr[] | null> {
  const result = await readSessionPrsDetailed(filePath, options);
  return result.status === 'ok' ? result.prs : null;
}

/** Writes the PR sidecar via `atomicWriteJSON`. */
export async function writeSessionPrs(
  filePath: string,
  prs: SessionPr[],
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await atomicWriteJSON(filePath, { prs } satisfies SessionPrList, options);
}

// The execution gate's grammar — a CLOSED set, on purpose. A segment runs
// `gh pr create` when it reads, in order:
//
//   1. leading single-word assignments (`GH_TOKEN=x`, `FOO=bar`);
//   2. any chain of wrappers from {sudo, env, nohup, command}, each with up
//      to three flags (with one optional value) or assignments;
//   3. the gh binary — bare `gh`, `gh.exe`/`.cmd`/`.bat`, or any
//      path-qualified spelling (`/usr/bin/gh`, `~/bin/gh.cmd`, `./gh`,
//      `bin/gh`, `C:\tools\gh.exe`, `\\srv\share\gh.exe`);
//   4. `pr create` or the `pr new` alias.
//
// `gh pr create` must START the segment: `grep -rn 'gh pr create'` mentions
// the phrase as an argument and must not count, while `cd /w && gh pr
// create` or `FOO=bar gh pr create | tee log` do. Shapes outside the
// grammar — a value containing whitespace (`GH_TOKEN="a b"`), a command
// substitution, `bash -c "…"`, `timeout 60 gh …`, a subshell, a
// line-continuation inside the invocation — deliberately do NOT match:
// the gate fails closed, the create still runs, and only the binding is
// skipped (recoverable through `/review <N>` or the worktree convention).
// Quote-awareness stays approximate because the shell-aware tokenizer lives
// in tools/shell.ts and cannot be imported here without pulling it into
// the serve bundle closure. This is only the execution gate — it cannot
// attribute a printed URL to gh's own run, so callers must verify the
// binding with gh itself before persisting it.
const GH_PR_CREATE_SEGMENT_PATTERN =
  /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:(?:sudo|env|nohup|command)\s+(?:-\S+(?:\s+\S+)?\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+){0,3})*(?:\S*[/\\])?gh(?:\.exe|\.cmd|\.bat)?\s+pr\s+(?:create|new)\b/;

export function commandRunsGhPrCreate(command: string): boolean {
  return (
    command
      // \n is a standard shell separator: model-authored commands routinely
      // span lines, and the gate must see a `gh pr create` on a later line.
      .split(/&&|\|\||[;|\n]/)
      .some((segment) => GH_PR_CREATE_SEGMENT_PATTERN.test(segment))
  );
}

const GH_INLINE_ENV_ASSIGNMENT_PATTERN =
  /^(GH_[A-Za-z0-9_]*|GITHUB_[A-Za-z0-9_]*)=(\S+)$/;
const GH_ENV_NAME_PATTERN = /^(?:GH_|GITHUB_)[A-Za-z0-9_]*$/;
const GH_CREATE_WRAPPER_NAMES = new Set(['sudo', 'env', 'nohup', 'command']);
const GH_BINARY_PATTERN = /(?:^|[/\\])gh(?:\.exe|\.cmd|\.bat)?$/;

/**
 * Approximates the shell's own expansion so the verification legs
 * authenticate the way the create itself did: surrounding quotes are
 * syntax, and `$VAR`/`${VAR}` names the process environment the child
 * shell expands from (an absent variable expands to the empty string,
 * matching the shell). Single quotes suppress expansion in the shell too.
 * Command substitutions (`$(…)`) and parameter-expansion operators
 * (`${VAR:-default}`, `${VAR#pat}`, …) stay literal — they cannot be
 * evaluated here, and a wrong guess must not authenticate the legs.
 */
function expandInlineEnvValue(raw: string): string {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1);
  }
  const unquoted =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
      ? raw.slice(1, -1)
      : raw;
  // A `${` that is not the plain `${NAME}` form carries an operator.
  if (/\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/.test(unquoted)) return unquoted;
  return unquoted.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_match, braced: string | undefined, bare: string | undefined) =>
      process.env[braced ?? bare ?? ''] ?? '',
  );
}

/**
 * The inline `GH_*`/`GITHUB_*` credential changes a `gh pr create` run
 * carries (e.g. `GH_TOKEN=… gh pr create --fill`). The gh legs that verify
 * a create must authenticate the way the create itself did: with an inline
 * token and no ambient gh auth, a bare verification run errors and the
 * binding silently misses; with an ambient token the create explicitly
 * shed (`unset GH_TOKEN`, `env -u GH_TOKEN`, `env -i`), the legs must shed
 * it too. The record is an OVERLAY onto the process environment: a string
 * value sets the variable, `undefined` removes it.
 *
 * Collection follows the command in order and mirrors the execution gate's
 * closed grammar. `export`/`unset` segments accumulate into the exported
 * state that is visible to every LATER segment — an export after the
 * create cannot have authenticated it. For each gate-matching segment the
 * record is that exported state plus the segment's own prefix: assignments
 * (non-GH ones are skipped, not terminators), wrapper names, their flags
 * and values (`env -u NAME` removes, `env -i` drops every ambient GH
 * credential), stopping at the gh binary — assignments after it are gh
 * arguments, not environment. The LAST gate-matching segment wins, so a
 * non-creating gate-matching segment cannot shadow a later create's token.
 * Values are single shell words: a quoted value with whitespace or a
 * command substitution is outside the gate's grammar and stays literal.
 */
export function ghPrCreateInlineEnv(
  command: string,
): Readonly<Record<string, string | undefined>> | undefined {
  const exported: Record<string, string | undefined> = {};
  let record: Record<string, string | undefined> | undefined;
  const dropAmbient = (env: Record<string, string | undefined>): void => {
    for (const name of Object.keys(process.env)) {
      if (GH_ENV_NAME_PATTERN.test(name)) env[name] = undefined;
    }
  };
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const tokens = segment.trim().split(/\s+/);
    // `export GH_TOKEN=…` / `unset GH_TOKEN` in ANY segment binds or
    // removes the variable for every later segment of the command.
    if (tokens[0] === 'export') {
      for (let i = 1; i < tokens.length; i++) {
        const assignment = GH_INLINE_ENV_ASSIGNMENT_PATTERN.exec(tokens[i]);
        if (assignment !== null) {
          exported[assignment[1]] = expandInlineEnvValue(assignment[2]);
          continue;
        }
        // A non-GH assignment (`export FOO=bar GH_TOKEN=x`) exports both —
        // skip it; only a bare name (`export PATH`) cannot be evaluated.
        if (!tokens[i].includes('=')) break;
      }
      continue;
    }
    if (tokens[0] === 'unset') {
      for (const token of tokens.slice(1)) {
        if (GH_ENV_NAME_PATTERN.test(token)) exported[token] = undefined;
      }
      continue;
    }
    if (!GH_PR_CREATE_SEGMENT_PATTERN.test(segment)) continue;
    const env: Record<string, string | undefined> = { ...exported };
    let pendingFlag: string | undefined;
    for (const token of tokens) {
      const assignment = GH_INLINE_ENV_ASSIGNMENT_PATTERN.exec(token);
      if (assignment !== null) {
        env[assignment[1]] = expandInlineEnvValue(assignment[2]);
        pendingFlag = undefined;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=\S+$/.test(token)) {
        // A non-GH assignment (`FOO=bar GH_TOKEN=x gh pr create`) — the
        // gate grammar admits it, so it must not end the scan.
        pendingFlag = undefined;
        continue;
      }
      if (GH_BINARY_PATTERN.test(token)) break;
      if (pendingFlag !== undefined) {
        // A flag's value (`sudo -u runner`, `env -u GH_TOKEN`), not the
        // binary.
        if (pendingFlag === '-u' && GH_ENV_NAME_PATTERN.test(token)) {
          env[token] = undefined;
        }
        pendingFlag = undefined;
        continue;
      }
      if (token === '-i') {
        dropAmbient(env);
        continue;
      }
      if (GH_CREATE_WRAPPER_NAMES.has(token) || token.startsWith('-')) {
        pendingFlag = token.startsWith('-') ? token : undefined;
        continue;
      }
      break;
    }
    record = env;
  }
  if (record === undefined) return undefined;
  return Object.keys(record).length > 0 ? record : undefined;
}

/**
 * Wire projection of a binding: drops the sidecar-only `createdAt` and omits
 * absent optionals, so responses, events, and live bridge entries all carry
 * the same shape.
 */
export function toSessionPrInfo({
  number,
  url,
  state,
  source,
  activity,
  role,
  dependsOnPrs,
  dependsOnPrsUpdatedAt,
  issues,
  headRefName,
  baseRefName,
}: Omit<SessionPr, 'createdAt'>): Omit<SessionPr, 'createdAt'> {
  const delivery = isDelivery({ source, role });
  return {
    number,
    url,
    ...(state ? { state } : {}),
    ...(source ? { source } : {}),
    ...(activity ? { activity } : {}),
    ...(role ? { role } : {}),
    ...(dependsOnPrs && delivery ? { dependsOnPrs } : {}),
    ...(dependsOnPrsUpdatedAt && delivery ? { dependsOnPrsUpdatedAt } : {}),
    ...(issues ? { issues } : {}),
    ...(headRefName ? { headRefName } : {}),
    ...(baseRefName ? { baseRefName } : {}),
  };
}

/**
 * Union two binding lists, deduping by PR number and keeping each number's
 * freshest entry (by createdAt), ordered by binding time and capped. Used
 * when an archive-state move finds both halves of a split pair: the sidecar
 * is the append-only binding history, so the halves are merged instead of
 * one being stranded.
 */
export function mergeSessionPrLists(
  base: SessionPr[],
  incoming: SessionPr[],
): SessionPr[] {
  const byNumber = new Map<number, SessionPr>();
  for (const entry of [...base, ...incoming]) {
    const known = byNumber.get(entry.number);
    if (!known) {
      byNumber.set(entry.number, entry);
      continue;
    }
    // The freshest entry survives (the badge renders binding recency), but
    // a same-PR dedup must not DOWNGRADE provenance: the live shell binder
    // stamps `create` on one half of a split pair, and a later `/review`
    // backfill of the other half re-binds the number as `review` — keeping
    // the newer entry wholesale would hand the authority cap a rank-0
    // create binding to evict. Same rule as upsertSessionPr; a different
    // canonical url is another PR and carries nothing across.
    const entryTime = sessionPrTime(entry.createdAt);
    const knownTime = sessionPrTime(known.createdAt);
    const sameInstant = entryTime === knownTime;
    const [newer, older] =
      entryTime >= knownTime ? [entry, known] : [known, entry];
    const samePr =
      sessionPrIdentityUrl(newer.url) === sessionPrIdentityUrl(older.url);
    const source =
      samePr &&
      sessionPrSourceAuthority(older.source) >
        sessionPrSourceAuthority(newer.source)
        ? older.source
        : newer.source;
    // Role: the NEWER half wins outright, absence included. A missing role
    // on the newer half can be an explicit `role: null` clear (the metadata
    // route writes a newer role-less sidecar), and resurrecting the older
    // half's role here would re-enable instructions the operator removed.
    // Unlike provenance, role has no authority ladder to preserve.
    // An equal-instant role conflict cannot be ordered; retain a determined
    // non-delivery role if present so merge direction cannot turn a review or
    // verify half into a delivery and revive its stale dependencies.
    const role =
      samePr && sameInstant
        ? resolveTiedRole(newer.role, older.role)
        : newer.role;
    const mergedDelivery = isDelivery({ source, role });
    // Dependency writes carry their own update time, independent of binding
    // createdAt (autofix ownership validates createdAt). Prefer the freshest
    // explicit dependency state; without markers, preserve the legacy rules:
    // a newer non-delivery half cannot hold an edge, and an equal-instant tie
    // retains an edge from the half that carries it.
    const newerIsDelivery = isDelivery(newer);
    const olderIsDelivery = isDelivery(older);
    const newerDependencyTime = newerIsDelivery
      ? sessionPrTime(newer.dependsOnPrsUpdatedAt)
      : Number.NEGATIVE_INFINITY;
    const olderDependencyTime = olderIsDelivery
      ? sessionPrTime(older.dependsOnPrsUpdatedAt)
      : Number.NEGATIVE_INFINITY;
    let dependencySource: SessionPr | undefined =
      !samePr && isDelivery(newer) ? newer : undefined;
    if (samePr && mergedDelivery) {
      if (!newerIsDelivery) {
        dependencySource = olderIsDelivery ? older : undefined;
      } else if (!olderIsDelivery) {
        dependencySource = newer;
      } else if (
        Number.isFinite(newerDependencyTime) &&
        Number.isFinite(olderDependencyTime)
      ) {
        if (newerDependencyTime > olderDependencyTime) {
          dependencySource = newer;
        } else if (olderDependencyTime > newerDependencyTime) {
          dependencySource = older;
        } else {
          dependencySource = resolveTiedDependencySource(newer, older);
        }
      } else if (
        Number.isFinite(newerDependencyTime) ||
        Number.isFinite(olderDependencyTime)
      ) {
        dependencySource = Number.isFinite(newerDependencyTime) ? newer : older;
      } else {
        dependencySource = sameInstant
          ? resolveTiedDependencySource(newer, older)
          : newer;
      }
    }
    const dependsOnPrs = dependencySource?.dependsOnPrs;
    const dependsOnPrsUpdatedAt = dependencySource?.dependsOnPrsUpdatedAt;
    const url =
      dependsOnPrs !== undefined && dependencySource === older
        ? older.url
        : newer.url;
    const newerBase = { ...newer };
    delete newerBase.role;
    delete newerBase.dependsOnPrs;
    delete newerBase.dependsOnPrsUpdatedAt;
    byNumber.set(entry.number, {
      ...newerBase,
      ...(url !== newer.url ? { url } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(dependsOnPrs ? { dependsOnPrs } : {}),
      ...(dependsOnPrsUpdatedAt ? { dependsOnPrsUpdatedAt } : {}),
    });
  }
  return capSessionPrListByAuthority(
    [...byNumber.values()].sort(
      (left, right) =>
        sessionPrTime(left.createdAt) - sessionPrTime(right.createdAt),
    ),
  );
}

function sessionPrTime(createdAt: string | undefined): number {
  if (createdAt === undefined) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(createdAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function resolveTiedRole(
  newerRole: SessionPrRole | undefined,
  olderRole: SessionPrRole | undefined,
): SessionPrRole | undefined {
  if (newerRole === olderRole) return newerRole;
  const guarded = [newerRole, olderRole]
    .filter(
      (role): role is 'review' | 'verify' =>
        role === 'review' || role === 'verify',
    )
    .sort();
  return guarded[0];
}

function dependencyStateKey(pr: SessionPr): string {
  const ref = pr.dependsOnPrs?.[0];
  return ref ? `${ref.url.toLowerCase()}#${ref.number}` : '';
}

function resolveTiedDependencySource(
  newer: SessionPr,
  older: SessionPr,
): SessionPr {
  const newerHasEdge = newer.dependsOnPrs !== undefined;
  const olderHasEdge = older.dependsOnPrs !== undefined;
  if (newerHasEdge && olderHasEdge) {
    return dependencyStateKey(newer) <= dependencyStateKey(older)
      ? newer
      : older;
  }
  return newerHasEdge ? newer : older;
}

// Provenance rank for the tail cap and for source merges. Entries persisted
// before provenance was recorded sit between reviews and creates: they may
// be a session's created or convention binding, so a weak candidate must
// never displace one — but a verified create still outranks them.
export function sessionPrSourceAuthority(
  source: SessionPrSource | undefined,
): number {
  switch (source) {
    case 'worktree':
      return 3;
    case 'create':
      return 2;
    case 'review':
      return 0;
    default:
      return 1;
  }
}

/**
 * Caps a binding list at {@link SESSION_PR_LIST_LIMIT}, dropping the weakest
 * entries first — lowest provenance authority, oldest position within the
 * same authority. The created and convention bindings a session exists for
 * survive an accumulation of reviewed numbers; offered-or-not plays no role,
 * because the strongest bindings are never re-offered by most writers.
 */
export function capSessionPrListByAuthority<
  T extends { source?: SessionPrSource },
>(list: T[]): T[] {
  const overflow = list.length - SESSION_PR_LIST_LIMIT;
  if (overflow <= 0) return list;
  const evictPositions = new Set(
    list
      .map((_, index) => index)
      .sort(
        (a, b) =>
          sessionPrSourceAuthority(list[a].source) -
            sessionPrSourceAuthority(list[b].source) || a - b,
      )
      .slice(0, overflow),
  );
  return list.filter((_, index) => !evictPositions.has(index));
}

// Cross-process file lock around every sidecar mutation. The live shell
// binder runs in the session child process while GitDialog, backfill, and
// the refresh sweep write from the daemon; the in-process queue below only
// serializes one of those processes, and `atomicWriteJSON`'s temp+rename
// carries no cross-process exclusion — an interleaved sweep rename would
// replace the file with a list computed before a concurrent create landed,
// silently dropping the new binding. Mirrors the mailbox two-tier pattern
// (in-process serialization inside, `proper-lockfile` outside).
const LOCK_OPTIONS: lockfile.LockOptions = {
  retries: {
    retries: 10,
    minTimeout: 5,
    maxTimeout: 100,
    factor: 2,
    randomize: true,
  },
  stale: 5000,
  onCompromised: () => {
    // A stale-lock takeover is expected after a crashed holder; the
    // mutation still proceeds, so there is nothing to surface.
  },
};

export async function withSessionPrSidecarLock<T>(
  filePath: string,
  run: () => Promise<T>,
): Promise<T> {
  // proper-lockfile locks by creating a sibling `<path>.lock` directory —
  // the atomic rename swap never disturbs it. Its default `realpath`
  // resolution requires the guarded path to EXIST, which a sidecar of a
  // session that never bound a PR does not — and materializing an empty
  // file before locking races a concurrent holder whose no-op mutation
  // unlinks the empty file it materialized, so the acquisition here would
  // fail ENOENT and the mutation would be lost. Canonicalize the parent
  // directory ourselves instead (the same lock path a realpath-resolving
  // holder computes, symlinked temp dirs included) and lock by path, so
  // the file need not exist and nothing is ever materialized.
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const lockPath = path.join(await fs.realpath(dir), path.basename(filePath));
  const release = await lockfile.lock(lockPath, {
    ...LOCK_OPTIONS,
    realpath: false,
  });
  try {
    return await run();
  } finally {
    try {
      await release();
    } catch {
      // Already released or compromised — never fail the mutation for the
      // lock teardown.
    }
  }
}

// Serializes read-modify-write cycles per sidecar path WITHIN this process:
// concurrent mutations for the same session must not interleave (read [] →
// read [] → write [A] → write [B] would silently drop A), and the queue
// keeps same-process writers from stampeding the file lock. A failed
// predecessor must not block later mutations.
const mutationQueue = new Map<string, Promise<unknown>>();

function resolveSessionPrLockPathSync(filePath: string): string {
  const base = path.basename(filePath);
  const missing: string[] = [];
  let dir = path.dirname(filePath);
  for (;;) {
    try {
      return path.join(realpathSync(dir), ...missing.reverse(), base);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw error;
      const parent = path.dirname(dir);
      if (parent === dir) return path.resolve(filePath);
      missing.push(path.basename(dir));
      dir = parent;
    }
  }
}

function enqueuePrMutation<T>(
  filePath: string,
  run: () => Promise<T>,
): Promise<T> {
  let key: string;
  try {
    key = resolveSessionPrLockPathSync(filePath);
  } catch (error) {
    return Promise.reject(error);
  }
  const previous = mutationQueue.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => withSessionPrSidecarLock(filePath, run));
  mutationQueue.set(key, next);
  // The cleanup chain must absorb `next`'s rejection too — a derived
  // finally/catch promise would otherwise reject unhandled whenever the
  // queued write fails, even though every caller awaits `next` itself.
  const cleanup = (): void => {
    if (mutationQueue.get(key) === next) mutationQueue.delete(key);
  };
  void next.then(cleanup, cleanup);
  return next;
}

/**
 * Canonical form of a binding url for same-target comparison: host/path
 * case, trailing slashes, query, and fragment never change which PR a url
 * names (GitHub hosts and repo paths are case-insensitive; query variants
 * are cache-busters), while the repository path does — a same-numbered PR
 * of a different repository is a different PR.
 */
export function canonicalSessionPrUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`
      .toLowerCase()
      .replace(/\/+$/, '');
  } catch {
    return url.toLowerCase().replace(/\/+$/, '');
  }
}

/**
 * Insert or refresh a binding (matched by PR number) and persist the list,
 * capped at {@link SESSION_PR_LIST_LIMIT} by provenance authority (see
 * {@link upsertSessionPrs} — every writer caps the same way, so the
 * created and convention bindings a session exists for survive an
 * accumulation of reviewed numbers regardless of which writer overflowed
 * the list). A re-bind moves the number to the end (latest) with a fresh
 * createdAt — the badge renders binding recency, and the backfill cap
 * planner relies on the fresh createdAt to tell a concurrent re-bind from
 * an untouched snapshot entry. An omitted `state` preserves the known one
 * only for the same PR (same canonical url) — a different repository's
 * same-numbered PR is a different PR and must not inherit a terminal
 * state. An explicit `source` wins only against a weaker-or-equal persisted
 * one of the SAME PR (a re-bind never downgrades provenance); a different
 * PR's entry lends nothing.
 *
 * Entries that fail the strict write validator are declined here: an
 * identity/routing violation (`number`/`url`/`createdAt`/`role`) fails the
 * whole list closed on read (so persisting one would erase every earlier
 * binding until the next successful write), and malformed non-routing fields
 * (`state`/`source`/`activity`/`issues`) are dropped per entry on read and
 * declined on write so poisoned data is never persisted. The issue snapshot is
 * kept on the same-PR condition: only the refresh sweep writes it.
 */
export function upsertSessionPr(
  filePath: string,
  pr: {
    number: number;
    url: string;
    state?: SessionPrState;
    source?: SessionPrSource;
    /** Omitted preserves the known role; null clears it; a value sets it. */
    role?: SessionPrRole | null;
  },
): Promise<SessionPr[]> {
  return enqueuePrMutation(filePath, async () => {
    const existing = (await readSessionPrs(filePath)) ?? [];
    const known = existing.find(
      (entry) =>
        entry.number === pr.number &&
        sessionPrIdentityUrl(entry.url) === sessionPrIdentityUrl(pr.url),
    );
    // An explicit source upgrades the entry (review → create) but never
    // DOWNGRADES it: the worktree convention binding names the PR the
    // session exists for, and a client-driven re-bind stamping 'create'
    // must not drop it into the rank the tail cap evicts first.
    // No known entry (a new number, or the number re-bound to ANOTHER PR)
    // takes the candidate's own source; a known one keeps the stronger.
    const source =
      known === undefined
        ? pr.source
        : pr.source !== undefined &&
            sessionPrSourceAuthority(pr.source) >=
              sessionPrSourceAuthority(known.source)
          ? pr.source
          : known.source;
    const state = pr.state ?? known?.state;
    const role = pr.role === undefined ? known?.role : (pr.role ?? undefined);
    const delivery = isDelivery({ source, role });
    const dependsOnPrs = delivery ? known?.dependsOnPrs : undefined;
    const dependsOnPrsUpdatedAt = delivery
      ? known?.dependsOnPrsUpdatedAt
      : undefined;
    const entry: SessionPr = {
      number: pr.number,
      url: dependsOnPrs && known ? known.url : pr.url,
      createdAt: new Date().toISOString(),
      ...(state ? { state } : {}),
      ...(source ? { source } : {}),
      ...(role ? { role } : {}),
      ...(dependsOnPrs ? { dependsOnPrs } : {}),
      ...(dependsOnPrsUpdatedAt ? { dependsOnPrsUpdatedAt } : {}),
      ...(known?.activity ? { activity: known.activity } : {}),
      ...(known?.issues ? { issues: known.issues } : {}),
      // A re-bind carries no fetched branch refs either; dropping them would
      // erase the stack topology until the next sweep re-lists the PR.
      ...(known?.headRefName ? { headRefName: known.headRefName } : {}),
      ...(known?.baseRefName ? { baseRefName: known.baseRefName } : {}),
      // A re-bind carries no fetched snapshot, so the drop evidence survives;
      // only a write that stores `issues` may clear it.
      ...(known?.issuesDropped && !known.issues ? { issuesDropped: true } : {}),
    };
    if (!isValidSessionPr(entry)) return existing;
    const next = capSessionPrListByAuthority([
      ...existing.filter((e) => e.number !== pr.number),
      entry,
    ]);
    await writeSessionPrs(filePath, next);
    return next;
  });
}

/** One locked read-modify-write for several candidate bindings at once. */
export interface SessionPrUpsertManyResult {
  /** The persisted list after the mutation. */
  prs: SessionPr[];
  /** Candidate numbers newly bound and present in `prs`. */
  added: readonly number[];
  /** Candidate numbers already bound at the same URL. */
  alreadyBound: readonly number[];
  /** Candidate numbers with no url that were not already bound. */
  unresolved: readonly number[];
}

/**
 * Applies a run's candidate bindings in ONE locked read-modify-write.
 * Candidates are given in ascending authority order (later entries outrank
 * earlier ones under the tail cap). A number already bound at the SAME url
 * keeps its position and createdAt — moving it would falsify the
 * binding-time order the badge and tooltip render by — but a stronger
 * explicit source upgrades the entry in place, and an explicit state
 * repairs a stateless or stale snapshot without moving it. A number bound at a
 * DIFFERENT url is another PR (the same number in another repository is
 * another PR): the candidate re-binds it the way {@link upsertSessionPr}
 * does — replace the entry, fresh createdAt, the candidate's own source,
 * no state or provenance carry-over across the URL change. A candidate
 * without a url is
 * reported `unresolved` (unless already bound). New candidates append
 * with a fresh createdAt; the capped list is written once, so the write
 * cannot cascade and a failure cannot strand a partial result. The read
 * inside the lock sees bindings concurrent writers land before this
 * mutation.
 *
 * When the merged list overflows the cap, eviction is ranked by binding
 * provenance — reviewed PRs first, then pre-provenance entries, then
 * created, then the worktree convention; oldest position within the same
 * rank. Offered-or-not plays no role: a session's created and convention
 * bindings are never re-offered by most writers, and a weak run must not
 * displace them.
 */
export function upsertSessionPrs(
  filePath: string,
  candidates: ReadonlyArray<{
    number: number;
    url?: string;
    state?: SessionPrState;
    source?: SessionPrSource;
    role?: SessionPrRole;
  }>,
): Promise<SessionPrUpsertManyResult> {
  return enqueuePrMutation(filePath, async () => {
    const existing = (await readSessionPrs(filePath)) ?? [];
    const next = [...existing];
    const appended = new Set<number>();
    const alreadyBound: number[] = [];
    const unresolved: number[] = [];
    let changed = false;
    for (const candidate of candidates) {
      const knownIndex = next.findIndex(
        (entry) => entry.number === candidate.number,
      );
      const known = knownIndex >= 0 ? next[knownIndex] : undefined;
      if (candidate.url === undefined) {
        (known ? alreadyBound : unresolved).push(candidate.number);
        continue;
      }
      if (
        known &&
        sessionPrIdentityUrl(known.url) === sessionPrIdentityUrl(candidate.url)
      ) {
        let upgraded = known;
        if (
          candidate.source !== undefined &&
          sessionPrSourceAuthority(candidate.source) >
            sessionPrSourceAuthority(known.source)
        ) {
          upgraded = { ...upgraded, source: candidate.source };
        }
        // An explicit state (a fresh gh resolution on a manual re-bind)
        // repairs a stateless or stale snapshot in place — the same rule
        // upsertSessionPr applies — without moving the entry.
        if (
          candidate.state !== undefined &&
          upgraded.state !== candidate.state
        ) {
          upgraded = { ...upgraded, state: candidate.state };
        }
        // A re-offer stamps a role only where none exists: an explicit
        // metadata-route role outranks every later command-position
        // backfill of the same PR.
        if (candidate.role !== undefined && upgraded.role === undefined) {
          upgraded = { ...upgraded, role: candidate.role };
          if (!isDelivery(upgraded)) {
            delete upgraded.dependsOnPrs;
            delete upgraded.dependsOnPrsUpdatedAt;
          }
        }
        if (upgraded !== known && isValidSessionPr(upgraded)) {
          next[knownIndex] = upgraded;
          changed = true;
        }
        alreadyBound.push(candidate.number);
        continue;
      }
      // A new entry — or a re-bind of the number to ANOTHER PR — carries
      // the candidate's own source: the replaced entry's provenance
      // belongs to the PR it named, and must not cross onto this one any
      // more than its state does.
      const entry: SessionPr = {
        number: candidate.number,
        url: candidate.url,
        createdAt: new Date().toISOString(),
        ...(candidate.state ? { state: candidate.state } : {}),
        ...(candidate.source ? { source: candidate.source } : {}),
        ...(candidate.role ? { role: candidate.role } : {}),
      };
      if (!isValidSessionPr(entry)) {
        unresolved.push(candidate.number);
        continue;
      }
      if (knownIndex >= 0) next.splice(knownIndex, 1);
      next.push(entry);
      appended.add(candidate.number);
    }
    if (appended.size === 0 && !changed) {
      return { prs: existing, added: [], alreadyBound, unresolved };
    }
    const prs = capSessionPrListByAuthority(next);
    const persistedNumbers = new Set(prs.map((entry) => entry.number));
    const added = [...appended].filter((number) =>
      persistedNumbers.has(number),
    );
    await writeSessionPrs(filePath, prs);
    return { prs, added, alreadyBound, unresolved };
  });
}

function sameIssues(
  left: readonly SessionPrIssue[] | undefined,
  right: readonly SessionPrIssue[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.length === right.length &&
    left.every(
      (issue, index) =>
        issue.number === right[index]!.number &&
        issue.url === right[index]!.url &&
        issue.state === right[index]!.state,
    )
  );
}

function sameSessionPrVerification(
  left: SessionPrVerification | undefined,
  right: SessionPrVerification | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.status === right.status &&
    left.reason === right.reason &&
    left.headSha === right.headSha &&
    left.assertionsPassed === right.assertionsPassed &&
    left.assertionsFailed === right.assertionsFailed &&
    left.assertionsTotal === right.assertionsTotal &&
    left.updatedAt === right.updatedAt &&
    left.commentId === right.commentId
  );
}

export function sameSessionPrActivity(
  left: SessionPrActivity | undefined,
  right: SessionPrActivity | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  const sameComment =
    left.latestComment?.id === right.latestComment?.id &&
    left.latestComment?.createdAt === right.latestComment?.createdAt &&
    left.latestComment?.author === right.latestComment?.author &&
    left.latestComment?.excerpt === right.latestComment?.excerpt;
  return (
    left.observedAt === right.observedAt &&
    left.commentsObservedAt === right.commentsObservedAt &&
    left.headSha === right.headSha &&
    isDeepStrictEqual(left.inboxAttention, right.inboxAttention) &&
    left.isDraft === right.isDraft &&
    left.mergeable === right.mergeable &&
    left.mergeStateStatus === right.mergeStateStatus &&
    left.checks === right.checks &&
    left.failingChecksTotal === right.failingChecksTotal &&
    left.pendingChecksTotal === right.pendingChecksTotal &&
    left.reviewDecision === right.reviewDecision &&
    left.approvedByTotal === right.approvedByTotal &&
    left.changesRequestedByTotal === right.changesRequestedByTotal &&
    left.unresolvedReviewThreads === right.unresolvedReviewThreads &&
    left.unresolvedReviewThreadsTruncated ===
      right.unresolvedReviewThreadsTruncated &&
    left.unresolvedReviewThreadAuthorsTotal ===
      right.unresolvedReviewThreadAuthorsTotal &&
    sameComment &&
    sameSessionPrVerification(left.verification, right.verification) &&
    (left.failingChecks ?? []).length === (right.failingChecks ?? []).length &&
    (left.failingChecks ?? []).every(
      (name, index) => name === right.failingChecks?.[index],
    ) &&
    (left.pendingChecks ?? []).length === (right.pendingChecks ?? []).length &&
    (left.pendingChecks ?? []).every(
      (name, index) => name === right.pendingChecks?.[index],
    ) &&
    (left.approvedBy === undefined) === (right.approvedBy === undefined) &&
    (left.approvedBy ?? []).length === (right.approvedBy ?? []).length &&
    (left.approvedBy ?? []).every(
      (login, index) => login === right.approvedBy?.[index],
    ) &&
    (left.changesRequestedBy === undefined) ===
      (right.changesRequestedBy === undefined) &&
    (left.changesRequestedBy ?? []).length ===
      (right.changesRequestedBy ?? []).length &&
    (left.changesRequestedBy ?? []).every(
      (login, index) => login === right.changesRequestedBy?.[index],
    ) &&
    (left.unresolvedReviewThreadAuthors ?? []).length ===
      (right.unresolvedReviewThreadAuthors ?? []).length &&
    (left.unresolvedReviewThreadAuthors ?? []).every(
      (entry, index) =>
        entry.author === right.unresolvedReviewThreadAuthors?.[index]?.author &&
        entry.count === right.unresolvedReviewThreadAuthors?.[index]?.count,
    )
  );
}

/**
 * Rewrites bound PR snapshots (`state`, `issues`, branch refs) in place — order
 * and createdAt are preserved, so a refresh sweep never reshuffles the badge's
 * "latest" entry. A fetched snapshot applies only when its url matches the
 * entry's: the map is keyed by number, but a binding may point at any
 * repository, and a same-numbered PR of a different repo is a different PR.
 * An omitted `state`, `issues` or branch ref leaves that field alone (they come
 * from different queries, and any of them may miss a PR). Returns the number of
 * entries rewritten; 0 when the sidecar is absent/invalid or nothing changed
 * (no write then). `assertCanCommit` runs inside the mutation queue right
 * before the irreversible write commit; a throw aborts the write.
 */
export function updateSessionPrStates(
  filePath: string,
  states: ReadonlyMap<
    number,
    {
      state?: SessionPrState;
      url: string;
      issues?: SessionPrIssue[];
      /** Null clears activity for a known terminal view; undefined preserves it. */
      activity?: SessionPrActivity | null;
      headRefName?: string;
      baseRefName?: string;
    }
  >,
  options: { assertCanCommit?: () => void } = {},
): Promise<number> {
  return enqueuePrMutation(filePath, async () => {
    const existing = await readSessionPrs(filePath);
    if (!existing) return 0;
    let changed = 0;
    const next = existing.map((entry) => {
      const fetched = states.get(entry.number);
      if (
        fetched === undefined ||
        sessionPrIdentityUrl(fetched.url) !== sessionPrIdentityUrl(entry.url)
      ) {
        return entry;
      }
      const state = fetched.state ?? entry.state;
      const issues = fetched.issues ?? entry.issues;
      const headRefName = fetched.headRefName ?? entry.headRefName;
      const baseRefName = fetched.baseRefName ?? entry.baseRefName;
      const activity =
        fetched.activity === null
          ? undefined
          : (fetched.activity ?? entry.activity);
      if (
        state === entry.state &&
        headRefName === entry.headRefName &&
        baseRefName === entry.baseRefName &&
        sameIssues(issues, entry.issues) &&
        sameSessionPrActivity(activity, entry.activity)
      ) {
        return entry;
      }
      const candidate: SessionPr = {
        ...entry,
        ...(state ? { state } : {}),
        ...(issues ? { issues } : {}),
        ...(activity ? { activity } : {}),
        ...(headRefName ? { headRefName } : {}),
        ...(baseRefName ? { baseRefName } : {}),
      };
      if (fetched.activity === null) delete candidate.activity;
      // A fetched snapshot answers the question the drop left open.
      if (fetched.issues !== undefined) delete candidate.issuesDropped;
      if (!isValidSessionPr(candidate)) {
        return entry;
      }
      changed += 1;
      return candidate;
    });
    if (changed === 0) return 0;
    await writeSessionPrs(filePath, next, options);
    return changed;
  });
}

/**
 * Moves a sidecar across archive states under the cross-process lock
 * covering BOTH endpoints, queued on the first path in lock order. The
 * live shell binder runs in the session child process and may hold a
 * pending mutation on either path; a move whose read/write/unlink
 * interleaved with it would clobber the write and drop the binding.
 *
 * Same policy as the transition's ledger move: the sidecar is the
 * append-only binding history, so when both halves of a split pair exist
 * (a crash between the transcript rename and the sidecar move, or an
 * orphaned write) they are merged by PR number instead of wedging the pair
 * forever — no transition would ever reunite them otherwise.
 */
export function moveSessionPrSidecar(
  sourcePath: string,
  destinationPath: string,
  assertCanMutate?: () => void,
): Promise<void> {
  // An absent source has nothing to move: skip both locks — archive/restore
  // runs a move for EVERY session, and most never bound a PR.
  if (!existsSync(sourcePath)) return Promise.resolve();
  let sourceLockPath: string;
  let destinationLockPath: string;
  try {
    sourceLockPath = resolveSessionPrLockPathSync(sourcePath);
    destinationLockPath = resolveSessionPrLockPathSync(destinationPath);
  } catch (error) {
    return Promise.reject(error);
  }
  if (sourceLockPath === destinationLockPath) return Promise.resolve();
  return withSessionPrSidecarLocks(sourcePath, destinationPath, async () => {
    if (!existsSync(sourcePath)) return;
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    if (!existsSync(destinationPath)) {
      assertCanMutate?.();
      await fs.rename(sourcePath, destinationPath);
      return;
    }
    const merged = mergeSessionPrLists(
      (await readSessionPrs(destinationPath)) ?? [],
      (await readSessionPrs(sourcePath)) ?? [],
    );
    if (merged.length > 0) {
      if (assertCanMutate) {
        await writeSessionPrs(destinationPath, merged, {
          assertCanCommit: assertCanMutate,
        });
      } else {
        await writeSessionPrs(destinationPath, merged);
      }
    }
    assertCanMutate?.();
    await fs.unlink(sourcePath);
  });
}

export async function resolveSessionPrLockPath(
  filePath: string,
): Promise<string> {
  return resolveSessionPrLockPathSync(filePath);
}

export function withSessionPrSidecarLockQueued(
  filePath: string,
  run: () => Promise<void>,
): Promise<void> {
  return enqueuePrMutation(filePath, run);
}

export function withSessionPrSidecarLocks(
  a: string,
  b: string,
  run: () => Promise<void>,
): Promise<void> {
  // Archive, restore and deletion must acquire the pair in the same order.
  let aPath: string;
  let bPath: string;
  try {
    aPath = resolveSessionPrLockPathSync(a);
    bPath = resolveSessionPrLockPathSync(b);
  } catch (error) {
    return Promise.reject(error);
  }
  if (aPath === bPath) {
    return enqueuePrMutation(a, run);
  }
  const [first, second] = aPath <= bPath ? [a, b] : [b, a];
  return enqueuePrMutation(first, () => withSessionPrSidecarLock(second, run));
}

export interface SessionPrUnbindTarget {
  number: number;
  url?: string;
}

export interface RemoveSessionPrResult {
  status: 'ok' | 'absent' | 'invalid';
  prs: SessionPr[];
  removed: boolean;
  removedPr?: SessionPr;
}

/**
 * Remove a single PR binding from the sidecar inside the same per-path queue
 * and cross-process file lock used by upserts. Matches by PR number, and also
 * requires canonical URL equality when `target.url` is provided.
 *
 * Removing the final binding writes an explicit `{"prs": []}` tombstone so
 * downstream PR Watch and channel-routing scans observe the unbind. Absent
 * and invalid sidecars are left untouched (fail-closed).
 */
export function removeSessionPr(
  filePath: string,
  target: SessionPrUnbindTarget,
): Promise<RemoveSessionPrResult> {
  return enqueuePrMutation(filePath, async () => {
    const detailed = await readSessionPrsDetailed(filePath);
    if (detailed.status !== 'ok') {
      return { status: detailed.status, prs: [], removed: false };
    }
    if (
      !Number.isInteger(target.number) ||
      target.number <= 0 ||
      (target.url !== undefined && !isValidSessionPrUrl(target.url))
    ) {
      return { status: 'ok', prs: detailed.prs, removed: false };
    }
    const targetCanonical =
      target.url !== undefined ? sessionPrIdentityUrl(target.url) : undefined;
    const matches = (entry: SessionPr): boolean =>
      entry.number === target.number &&
      (targetCanonical === undefined ||
        sessionPrIdentityUrl(entry.url) === targetCanonical);
    const removedPr = detailed.prs.find(matches);
    if (!removedPr) {
      return { status: 'ok', prs: detailed.prs, removed: false };
    }
    const next = detailed.prs.filter((entry) => !matches(entry));
    await writeSessionPrs(filePath, next);
    return { status: 'ok', prs: next, removed: true, removedPr };
  });
}

/**
 * Replace the sidecar with a precomputed list atomically with respect to
 * concurrent mutations: the planner runs inside the mutation queue against
 * the freshest list, so a plan-then-write cycle cannot clobber a binding
 * that lands between the caller's read and write. The planner returns the
 * replacement list, or null to leave the file untouched. Entries that fail the
 * strict write validator are declined (dropped from the write) the way the
 * upserts decline them: identity/routing violations fail the whole list closed
 * on read (so persisting one would erase every other binding), while malformed
 * non-routing fields (`state`/`source`/`activity`/`issues`) are dropped per
 * entry on read and declined on write so poisoned data is never persisted.
 * Resolves with the persisted list, or null when nothing changed.
 */
export function replaceSessionPrs(
  filePath: string,
  plan: (existing: SessionPr[]) => SessionPr[] | null,
): Promise<SessionPr[] | null> {
  return enqueuePrMutation(filePath, async () => {
    const existing = (await readSessionPrs(filePath)) ?? [];
    const planned = plan(existing);
    if (planned === null) return null;
    const next = planned.filter(isValidSessionPr);
    // A plan made only of declined entries is not a removal: leave the
    // persisted bindings alone (an explicit empty plan still clears).
    if (next.length === 0 && planned.length > 0) return null;
    await writeSessionPrs(filePath, next);
    return next;
  });
}
