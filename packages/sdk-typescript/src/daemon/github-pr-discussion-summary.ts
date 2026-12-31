/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from './DaemonClient.js';

export const DAEMON_GITHUB_PR_VERIFICATION_STATUSES = [
  'running',
  'passed',
  'passed_with_findings',
  'failed',
  'inconclusive',
  'incomplete',
] as const;

export type DaemonGitHubPrVerificationStatus =
  (typeof DAEMON_GITHUB_PR_VERIFICATION_STATUSES)[number];

export const DAEMON_GITHUB_PR_VERIFICATION_REASONS = [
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
] as const;

export type DaemonGitHubPrVerificationReason =
  (typeof DAEMON_GITHUB_PR_VERIFICATION_REASONS)[number];

export const DAEMON_GITHUB_PR_THREAD_SEVERITIES = [
  'critical',
  'suggestion',
] as const;

export type DaemonGitHubPrThreadSeverity =
  (typeof DAEMON_GITHUB_PR_THREAD_SEVERITIES)[number];

export const DAEMON_GITHUB_PR_RECENT_COMMENT_KINDS = [
  'verify',
  'review',
  'comment',
] as const;

export type DaemonGitHubPrRecentCommentKind =
  (typeof DAEMON_GITHUB_PR_RECENT_COMMENT_KINDS)[number];

export const DAEMON_GITHUB_PR_DISCUSSION_STATES = [
  'open',
  'closed',
  'merged',
] as const;

export type DaemonGitHubPrDiscussionState =
  (typeof DAEMON_GITHUB_PR_DISCUSSION_STATES)[number];

export const DAEMON_GITHUB_PR_DISCUSSION_REVIEW_DECISIONS = [
  'approved',
  'changes_requested',
  'review_required',
] as const;

export type DaemonGitHubPrDiscussionReviewDecision =
  (typeof DAEMON_GITHUB_PR_DISCUSSION_REVIEW_DECISIONS)[number];

export interface DaemonGitHubPrVerificationReport {
  id: string;
  url: string;
  createdAt: string;
  author: string;
  status: DaemonGitHubPrVerificationStatus;
  reason?: DaemonGitHubPrVerificationReason;
  headSha?: string;
  matchesHead: boolean;
  assertionsSummary?: string;
  targetedGatesSummary?: string;
  flakinessGateSummary?: string;
  summaryMarkdown: string;
  findingsMarkdown?: string;
  truncated: boolean;
}

export interface DaemonGitHubPrThreadComment {
  id: string;
  url: string;
  createdAt: string;
  author: string;
  body: string;
  truncated: boolean;
}

export interface DaemonGitHubPrUnresolvedThread {
  id: string;
  path: string;
  line: number | null;
  isOutdated: boolean;
  severity?: DaemonGitHubPrThreadSeverity;
  url: string;
  commentCount: number;
  firstComment: DaemonGitHubPrThreadComment;
  latestComment?: DaemonGitHubPrThreadComment;
}

export interface DaemonGitHubPrSummaryRecentComment {
  id: string;
  kind: DaemonGitHubPrRecentCommentKind;
  author: string;
  createdAt: string;
  url: string;
  reviewState?: string;
  body: string;
  truncated: boolean;
}

export interface DaemonGitHubPullRequestDiscussion {
  number: number;
  title: string;
  url: string;
  state: DaemonGitHubPrDiscussionState;
  headSha: string;
  reviewDecision?: DaemonGitHubPrDiscussionReviewDecision;
  observedAt: string;
  verificationReport?: DaemonGitHubPrVerificationReport;
  verificationReportWindowTruncated: boolean;
  unresolvedThreads: DaemonGitHubPrUnresolvedThread[];
  totalUnresolvedThreads: number;
  unresolvedThreadsTruncated: boolean;
  unresolvedThreadsWindowTruncated: boolean;
  recentComments: DaemonGitHubPrSummaryRecentComment[];
  recentCommentsTruncated: boolean;
}

export interface DaemonGitHubPullRequestDiscussionResult {
  v: 1;
  workspaceCwd: string;
  available: boolean;
  discussion?: DaemonGitHubPullRequestDiscussion;
}

export interface DaemonGitHubPullRequestDiscussionOptions {
  cwd?: string;
  sessionId?: string;
  repo?: string;
  refresh?: boolean;
  signal?: AbortSignal;
}

const VERIFICATION_STATUS_SET: ReadonlySet<string> = new Set(
  DAEMON_GITHUB_PR_VERIFICATION_STATUSES,
);
const VERIFICATION_REASON_SET: ReadonlySet<string> = new Set(
  DAEMON_GITHUB_PR_VERIFICATION_REASONS,
);
const DISCUSSION_STATE_SET: ReadonlySet<string> = new Set(
  DAEMON_GITHUB_PR_DISCUSSION_STATES,
);
const REVIEW_DECISION_SET: ReadonlySet<string> = new Set(
  DAEMON_GITHUB_PR_DISCUSSION_REVIEW_DECISIONS,
);
const THREAD_SEVERITY_SET: ReadonlySet<string> = new Set(
  DAEMON_GITHUB_PR_THREAD_SEVERITIES,
);
const COMMENT_KIND_SET: ReadonlySet<string> = new Set(
  DAEMON_GITHUB_PR_RECENT_COMMENT_KINDS,
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isSafeOptionalUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  return /^https?:\/\//i.test(value);
}

function isThreadComment(value: unknown): value is DaemonGitHubPrThreadComment {
  if (!isRecord(value)) return false;
  return (
    typeof value['id'] === 'string' &&
    isSafeOptionalUrl(value['url']) &&
    typeof value['createdAt'] === 'string' &&
    typeof value['author'] === 'string' &&
    typeof value['body'] === 'string' &&
    typeof value['truncated'] === 'boolean'
  );
}

function isUnresolvedThread(
  value: unknown,
): value is DaemonGitHubPrUnresolvedThread {
  if (!isRecord(value)) return false;
  const line = value['line'];
  const severity = value['severity'];
  const latest = value['latestComment'];
  return (
    typeof value['id'] === 'string' &&
    typeof value['path'] === 'string' &&
    (line === null ||
      (typeof line === 'number' && Number.isInteger(line) && line > 0)) &&
    typeof value['isOutdated'] === 'boolean' &&
    (severity === undefined ||
      (typeof severity === 'string' && THREAD_SEVERITY_SET.has(severity))) &&
    isSafeOptionalUrl(value['url']) &&
    typeof value['commentCount'] === 'number' &&
    Number.isInteger(value['commentCount']) &&
    value['commentCount'] >= 1 &&
    isThreadComment(value['firstComment']) &&
    (latest === undefined || isThreadComment(latest))
  );
}

function isRecentComment(
  value: unknown,
): value is DaemonGitHubPrSummaryRecentComment {
  if (!isRecord(value)) return false;
  const kind = value['kind'];
  return (
    typeof value['id'] === 'string' &&
    typeof kind === 'string' &&
    COMMENT_KIND_SET.has(kind) &&
    typeof value['author'] === 'string' &&
    typeof value['createdAt'] === 'string' &&
    isSafeOptionalUrl(value['url']) &&
    isOptionalString(value['reviewState']) &&
    typeof value['body'] === 'string' &&
    typeof value['truncated'] === 'boolean'
  );
}

function isVerificationReport(
  value: unknown,
): value is DaemonGitHubPrVerificationReport {
  if (!isRecord(value)) return false;
  const status = value['status'];
  const reason = value['reason'];
  return (
    typeof value['id'] === 'string' &&
    isSafeOptionalUrl(value['url']) &&
    typeof value['createdAt'] === 'string' &&
    typeof value['author'] === 'string' &&
    typeof status === 'string' &&
    VERIFICATION_STATUS_SET.has(status) &&
    (reason === undefined ||
      (typeof reason === 'string' && VERIFICATION_REASON_SET.has(reason))) &&
    isOptionalString(value['headSha']) &&
    typeof value['matchesHead'] === 'boolean' &&
    isOptionalString(value['assertionsSummary']) &&
    isOptionalString(value['targetedGatesSummary']) &&
    isOptionalString(value['flakinessGateSummary']) &&
    typeof value['summaryMarkdown'] === 'string' &&
    isOptionalString(value['findingsMarkdown']) &&
    typeof value['truncated'] === 'boolean'
  );
}

export function isDaemonGitHubPullRequestDiscussion(
  value: unknown,
): value is DaemonGitHubPullRequestDiscussion {
  if (!isRecord(value)) return false;
  const number = value['number'];
  const state = value['state'];
  const reviewDecision = value['reviewDecision'];
  const report = value['verificationReport'];
  const threads = value['unresolvedThreads'];
  const totalThreads = value['totalUnresolvedThreads'];
  const comments = value['recentComments'];
  return (
    typeof number === 'number' &&
    Number.isSafeInteger(number) &&
    number > 0 &&
    typeof value['title'] === 'string' &&
    typeof value['url'] === 'string' &&
    /^https?:\/\//i.test(value['url']) &&
    typeof state === 'string' &&
    DISCUSSION_STATE_SET.has(state) &&
    typeof value['headSha'] === 'string' &&
    (reviewDecision === undefined ||
      (typeof reviewDecision === 'string' &&
        REVIEW_DECISION_SET.has(reviewDecision))) &&
    typeof value['observedAt'] === 'string' &&
    (report === undefined || isVerificationReport(report)) &&
    typeof value['verificationReportWindowTruncated'] === 'boolean' &&
    Array.isArray(threads) &&
    threads.every(isUnresolvedThread) &&
    typeof totalThreads === 'number' &&
    Number.isInteger(totalThreads) &&
    totalThreads >= 0 &&
    typeof value['unresolvedThreadsTruncated'] === 'boolean' &&
    typeof value['unresolvedThreadsWindowTruncated'] === 'boolean' &&
    Array.isArray(comments) &&
    comments.every(isRecentComment) &&
    typeof value['recentCommentsTruncated'] === 'boolean'
  );
}

export function parseGitHubPullRequestDiscussionResult(
  raw: unknown,
  expectedPrNumber?: number,
): DaemonGitHubPullRequestDiscussionResult {
  if (!isRecord(raw)) {
    throw new Error(
      'Daemon returned an invalid pull request discussion payload',
    );
  }
  if (
    raw['v'] !== 1 ||
    typeof raw['workspaceCwd'] !== 'string' ||
    typeof raw['available'] !== 'boolean'
  ) {
    throw new Error(
      'Daemon returned an invalid pull request discussion envelope',
    );
  }
  const available = raw['available'];
  const discussion = raw['discussion'];
  if (!available) {
    if (discussion !== undefined) {
      throw new Error(
        'Daemon returned a pull request discussion body when available is false',
      );
    }
    return {
      v: 1,
      workspaceCwd: raw['workspaceCwd'],
      available: false,
    };
  }
  if (!isDaemonGitHubPullRequestDiscussion(discussion)) {
    throw new Error('Daemon returned a malformed pull request discussion');
  }
  if (
    expectedPrNumber !== undefined &&
    discussion.number !== expectedPrNumber
  ) {
    throw new Error(
      `Daemon returned pull request discussion #${discussion.number} instead of #${expectedPrNumber}`,
    );
  }
  return {
    v: 1,
    workspaceCwd: raw['workspaceCwd'],
    available: true,
    discussion,
  };
}

export function buildGitHubPullRequestDiscussionSuffix(
  prNumber: number,
  options?: DaemonGitHubPullRequestDiscussionOptions,
): string {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new RangeError(
      `Pull request number must be a positive safe integer, got ${String(prNumber)}`,
    );
  }
  const params = new URLSearchParams();
  if (options?.cwd != null && options.cwd !== '') {
    params.set('cwd', options.cwd);
  }
  if (options?.sessionId != null && options.sessionId !== '') {
    params.set('sessionId', options.sessionId);
  }
  if (options?.repo != null && options.repo !== '') {
    params.set('repo', options.repo);
  }
  if (options?.refresh === true) {
    params.set('refresh', '1');
  }
  const query = params.toString();
  return `/github/prs/${prNumber}/discussion-summary${query ? `?${query}` : ''}`;
}

export async function fetchWorkspaceGitHubPullRequestDiscussionSummary(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
  workspaceSelector: string,
  prNumber: number,
  options?: DaemonGitHubPullRequestDiscussionOptions,
): Promise<DaemonGitHubPullRequestDiscussionResult> {
  const suffix = buildGitHubPullRequestDiscussionSuffix(prNumber, options);
  const raw = await client.workspaceJsonRequest<unknown>(
    workspaceSelector,
    suffix,
    'GET /workspaces/:workspace/github/prs/:number/discussion-summary',
    {
      mode: 'rest',
      conditionalGet: true,
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
  return parseGitHubPullRequestDiscussionResult(raw, prNumber);
}
