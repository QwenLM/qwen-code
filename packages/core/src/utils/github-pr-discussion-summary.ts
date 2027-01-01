/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { findGitRoot } from './gitUtils.js';
import {
  collectMarkdownHeadings,
  collectNonCodeLines,
  extractMarkdownSection,
  extractPreferredChineseSummary,
  maskForStructure,
  normalizeNewlines,
  sanitizeMarkdown,
  scanLeadingHtmlCommentHeader,
  scanTrailingHtmlCommentSpans,
  stripBoundaryHtmlComments,
  stripChineseFoldRegions,
  stripDetailsBlocks,
  stripTrailingHtmlComments,
  stripUnclosedFoldWrappers,
  stripUnsafeControlChars,
  type LeadingHeaderScan,
} from './github-pr-discussion-markdown.js';
import {
  canonicalGhRepoArg,
  execTrackedGhSubprocess,
  ghEnv,
  ghErrorMessage,
  isSafeGhRepoArg,
  resolveGhBinary,
  sanitizeBoundedText,
} from './github-prs.js';

export {
  scanLeadingHtmlCommentHeader,
  stripTrailingHtmlComments,
  type LeadingHeaderScan,
};

const GH_TIMEOUT_MS = 15_000;
const GH_MAX_BUFFER = 16 * 1024 * 1024;

export const GITHUB_PR_DISCUSSION_COMMENTS_WINDOW = 20;
export const GITHUB_PR_DISCUSSION_REVIEWS_WINDOW = 20;
export const GITHUB_PR_DISCUSSION_THREADS_WINDOW = 50;
export const GITHUB_PR_DISCUSSION_THREAD_COMMENTS_WINDOW = 1;

export const GITHUB_PR_DISCUSSION_MAX_THREADS = 20;
export const GITHUB_PR_DISCUSSION_MAX_RECENT_COMMENTS = 10;
export const GITHUB_PR_DISCUSSION_VERIFICATION_MAX_CHARS = 4_000;
export const GITHUB_PR_DISCUSSION_THREAD_COMMENT_MAX_CHARS = 1_200;
export const GITHUB_PR_DISCUSSION_RECENT_COMMENT_MAX_CHARS = 2_000;
export const GITHUB_PR_DISCUSSION_SUMMARY_LINE_MAX_CHARS = 240;

export const GITHUB_PR_VERIFICATION_STATUSES = [
  'running',
  'passed',
  'passed_with_findings',
  'failed',
  'inconclusive',
  'incomplete',
] as const;

export type GitHubPrVerificationStatus =
  (typeof GITHUB_PR_VERIFICATION_STATUSES)[number];

export const GITHUB_PR_VERIFICATION_REASONS = [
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

export type GitHubPrVerificationReason =
  (typeof GITHUB_PR_VERIFICATION_REASONS)[number];

export type GitHubPrThreadSeverity = 'critical' | 'suggestion';

export type GitHubPrRecentCommentKind = 'verify' | 'review' | 'comment';

export type GitHubPrDiscussionState = 'open' | 'closed' | 'merged';

export type GitHubPrDiscussionReviewDecision =
  | 'approved'
  | 'changes_requested'
  | 'review_required';

export interface GitHubPrVerificationReport {
  id: string;
  url: string;
  createdAt: string;
  author: string;
  status: GitHubPrVerificationStatus;
  reason?: GitHubPrVerificationReason;
  headSha?: string;
  matchesHead: boolean;
  assertionsSummary?: string;
  targetedGatesSummary?: string;
  flakinessGateSummary?: string;
  summaryMarkdown: string;
  findingsMarkdown?: string;
  truncated: boolean;
}

export interface GitHubPrThreadComment {
  id: string;
  url: string;
  createdAt: string;
  author: string;
  body: string;
  truncated: boolean;
}

export interface GitHubPrUnresolvedThread {
  id: string;
  path: string;
  line: number | null;
  isOutdated: boolean;
  severity?: GitHubPrThreadSeverity;
  url: string;
  commentCount: number;
  firstComment: GitHubPrThreadComment;
  latestComment?: GitHubPrThreadComment;
}

export interface GitHubPrRecentComment {
  id: string;
  kind: GitHubPrRecentCommentKind;
  author: string;
  createdAt: string;
  url: string;
  reviewState?: string;
  body: string;
  truncated: boolean;
}

export interface GitHubPullRequestDiscussionSummary {
  number: number;
  title: string;
  url: string;
  state: GitHubPrDiscussionState;
  headSha: string;
  reviewDecision?: GitHubPrDiscussionReviewDecision;
  observedAt: string;
  verificationReport?: GitHubPrVerificationReport;
  /** True when no trusted verification report appeared in the newest 20 comments and older comments exist. */
  verificationReportWindowTruncated: boolean;
  unresolvedThreads: GitHubPrUnresolvedThread[];
  /** Count of unresolved non-PENDING threads inside the newest-50 reviewThreads window. */
  totalUnresolvedThreads: number;
  /** True when unresolved threads exceeded the 20-item cap or older review threads exist outside the 50-thread window. */
  unresolvedThreadsTruncated: boolean;
  /** True when the PR has more than 50 review threads so older threads were not inspected. */
  unresolvedThreadsWindowTruncated: boolean;
  recentComments: GitHubPrRecentComment[];
  recentCommentsTruncated: boolean;
}

export type FetchGitHubPullRequestDiscussionSummaryResult =
  | { kind: 'ok'; discussion: GitHubPullRequestDiscussionSummary }
  | { kind: 'not_a_repo' }
  | { kind: 'not_found' }
  | { kind: 'cli_unavailable' }
  | {
      kind: 'failed';
      message: string;
      gitRoot: string;
      binary?: string;
      reason?: 'invalid_repo';
    };

const VERIFICATION_STATUS_SET: ReadonlySet<string> = new Set(
  GITHUB_PR_VERIFICATION_STATUSES,
);
const VERIFICATION_REASON_SET: ReadonlySet<string> = new Set(
  GITHUB_PR_VERIFICATION_REASONS,
);
const TRUSTED_VERIFY_ASSOCIATIONS: ReadonlySet<string> = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
]);

const PULL_REQUEST_DISCUSSION_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      title
      url
      state
      headRefOid
      reviewDecision
      comments(last: ${GITHUB_PR_DISCUSSION_COMMENTS_WINDOW}) {
        pageInfo { hasPreviousPage }
        nodes {
          id
          url
          createdAt
          author { __typename login }
          authorAssociation
          body
        }
      }
      reviews(last: ${GITHUB_PR_DISCUSSION_REVIEWS_WINDOW}) {
        pageInfo { hasPreviousPage }
        nodes {
          id
          url
          state
          submittedAt
          author { login }
          body
        }
      }
      reviewThreads(last: ${GITHUB_PR_DISCUSSION_THREADS_WINDOW}) {
        pageInfo { hasPreviousPage }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first: ${GITHUB_PR_DISCUSSION_THREAD_COMMENTS_WINDOW}) {
            totalCount
            nodes {
              id
              url
              createdAt
              author { __typename login }
              authorAssociation
              body
              pullRequestReview { state }
            }
          }
          lastComments: comments(last: 1) {
            nodes {
              id
              url
              createdAt
              author { login }
              body
              pullRequestReview { state }
            }
          }
        }
      }
    }
  }
}`;

export function buildPullRequestDiscussionQuery(): string {
  return PULL_REQUEST_DISCUSSION_QUERY;
}

function safeHttpUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.toString()
      : '';
  } catch {
    return '';
  }
}

function sliceSafeCodeUnits(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  let end = maxChars;
  // Avoid splitting a UTF-16 surrogate pair.
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function truncateBounded(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: sliceSafeCodeUnits(text, maxChars).trimEnd(),
    truncated: true,
  };
}

interface ParsedVerifyHeader {
  isVerifyComment: boolean;
  verdictStatus?: GitHubPrVerificationStatus;
  verdictReason?: GitHubPrVerificationReason;
  isRunning: boolean;
  isFlakyMarker: boolean;
  headSha?: string;
  bodyAfterHeader: string;
}

const VERDICT_MARKER_RE = /^qwen-triage:verify-verdict=([a-z_]+):([a-z_]+)$/;
const HEAD_MARKER_RE = /^qwen-triage:verify-head=([0-9a-fA-F]{7,40})$/;

function parseVerifyHeader(body: string): ParsedVerifyHeader {
  const { markers, bodyAfterHeader } = scanLeadingHtmlCommentHeader(body);
  let isVerifyComment = false;
  let verdictStatus: GitHubPrVerificationStatus | undefined;
  let verdictReason: GitHubPrVerificationReason | undefined;
  let isRunning = false;
  let isFlakyMarker = false;
  let headSha: string | undefined;

  for (const marker of markers) {
    if (marker === 'qwen-triage:verify') {
      isVerifyComment = true;
      continue;
    }
    if (marker === 'qwen-triage:verify-state=running') {
      isRunning = true;
      continue;
    }
    if (marker === 'qwen-triage:verify-flaky') {
      isFlakyMarker = true;
      continue;
    }
    if (!headSha) {
      const headMatch = HEAD_MARKER_RE.exec(marker);
      if (headMatch) {
        headSha = headMatch[1]!.toLowerCase();
        continue;
      }
    }
    if (!verdictStatus) {
      const verdictMatch = VERDICT_MARKER_RE.exec(marker);
      if (
        verdictMatch &&
        VERIFICATION_STATUS_SET.has(verdictMatch[1]!) &&
        VERIFICATION_REASON_SET.has(verdictMatch[2]!)
      ) {
        verdictStatus = verdictMatch[1] as GitHubPrVerificationStatus;
        verdictReason = verdictMatch[2] as GitHubPrVerificationReason;
      }
    }
  }

  return {
    isVerifyComment,
    verdictStatus,
    verdictReason,
    isRunning,
    isFlakyMarker,
    headSha,
    bodyAfterHeader,
  };
}

/**
 * Fail-closed author identity gate for authoritative verification reports.
 * Accepts GitHub App bots (`__typename === 'Bot'`, e.g. `github-actions[bot]`)
 * and repository-trusted accounts (`OWNER | MEMBER | COLLABORATOR`, e.g.
 * `qwen-code-review-bot` or maintainers running local `/verify-pr --publish`).
 * Rejects unprivileged commenters so external users cannot spoof verdicts.
 */
function isTrustedVerifyAuthor(
  author: RawAuthor | null | undefined,
  authorAssociation: unknown,
): boolean {
  const login = typeof author?.login === 'string' ? author.login.trim() : '';
  if (!login) return false;
  if (author?.__typename === 'Bot') return true;
  if (
    typeof authorAssociation === 'string' &&
    TRUSTED_VERIFY_ASSOCIATIONS.has(authorAssociation)
  ) {
    return true;
  }
  return false;
}

const VERIFICATION_HEADLINE_RE =
  /\*\*Sandboxed verification(?::|\s+unavailable\b)/i;
const ASSERTIONS_PREFIX_RE = /^Scripted assertions:/i;
const TARGETED_GATES_PREFIX_RE = /^Targeted gates(?:\s*\([^)]*\))?:/i;
const FLAKINESS_GATE_PREFIX_RE = /^Flakiness gate:/i;

function parseLegacyVerificationVerdict(
  nonCodeLines: readonly string[],
  isFlakyMarker: boolean,
): {
  status: GitHubPrVerificationStatus;
  reason?: GitHubPrVerificationReason;
} {
  let assertionsFailed: number | undefined;
  let headline: string | undefined;

  for (const rawLine of nonCodeLines) {
    const line = rawLine.trim();
    if (!headline && VERIFICATION_HEADLINE_RE.test(line)) {
      headline = line;
    }
    if (assertionsFailed === undefined) {
      const m =
        /Scripted assertions:\s*\d+\s+passed\s*[·•,]\s*(\d+)\s+failed/i.exec(
          line,
        );
      if (m) {
        assertionsFailed = Number(m[1]);
      }
    }
  }

  if (headline) {
    const lower = headline.toLowerCase();
    const labelMatch =
      /\*\*sandboxed verification(?:\s*[:—-]\s*|\s+)([\s\S]*?)(?:\*\*|$)/i.exec(
        headline,
      );
    const label = (labelMatch?.[1] ?? '')
      .replace(/^[^\p{L}\p{N}/]+/u, '')
      .trim()
      .toLowerCase();
    // Ordered prefix probes for the legacy headlines the early verify lane
    // published behind qwen-triage:verify without a verdict marker. Unknown
    // forms stay inconclusive below; prose "is running" stays unmatched here.
    if (/^(?:fail|failed|build failed)\b/.test(label)) {
      return { status: 'failed', reason: 'build_failed' };
    }
    if (/^findings\b/.test(label)) {
      return { status: 'failed', reason: 'findings' };
    }
    if (/^(?:cancelled|canceled)\b/.test(label)) {
      return { status: 'incomplete', reason: 'cancelled' };
    }
    if (/^(?:n\/a|not applicable)\b/.test(label)) {
      return { status: 'incomplete', reason: 'skipped' };
    }
    if (/^infrastructure failure\b/.test(label)) {
      return { status: 'incomplete', reason: 'infra_error' };
    }
    if (lower.includes('not passed')) {
      if (
        isFlakyMarker ||
        lower.includes('flakiness gate') ||
        lower.includes('non-deterministic') ||
        lower.includes('flaky')
      ) {
        return { status: 'failed', reason: 'flaky' };
      }
      if (
        lower.includes('could not be built') ||
        lower.includes('build failed')
      ) {
        return { status: 'failed', reason: 'build_failed' };
      }
      if (lower.includes('blocked')) {
        return { status: 'failed', reason: 'blocked' };
      }
      if (lower.includes('cancelled') || lower.includes('canceled')) {
        return { status: 'failed', reason: 'cancelled' };
      }
      return { status: 'failed', reason: 'findings' };
    }
    if (lower.includes('passed with findings')) {
      return { status: 'passed_with_findings', reason: 'findings' };
    }
    if (lower.includes('passed')) {
      return { status: 'passed', reason: 'merge_ready' };
    }
    if (lower.includes('not run')) {
      if (lower.includes('skipped') || lower.includes('n/a')) {
        return { status: 'incomplete', reason: 'skipped' };
      }
      return { status: 'incomplete', reason: 'unavailable' };
    }
    if (lower.includes('unavailable')) {
      return { status: 'incomplete', reason: 'unavailable' };
    }
    if (lower.includes('inconclusive')) {
      return { status: 'inconclusive', reason: 'inconclusive' };
    }
    if (lower.includes('incomplete')) {
      if (lower.includes('timed out') || lower.includes('timeout')) {
        return { status: 'incomplete', reason: 'timeout' };
      }
      if (lower.includes('infra')) {
        return { status: 'incomplete', reason: 'infra_error' };
      }
      if (lower.includes('cancelled') || lower.includes('canceled')) {
        return { status: 'incomplete', reason: 'cancelled' };
      }
      if (lower.includes('skipped')) {
        return { status: 'incomplete', reason: 'skipped' };
      }
      return { status: 'incomplete', reason: 'unavailable' };
    }
    if (lower.includes('running')) {
      return { status: 'running' };
    }
    // Historical lane headlines before the qualitative pass/not-pass prefix.
    if (lower.includes('merge-ready')) {
      return { status: 'passed', reason: 'merge_ready' };
    }
    if (lower.includes('blocked')) {
      return { status: 'failed', reason: 'blocked' };
    }
    if (lower.includes('timeout')) {
      return { status: 'incomplete', reason: 'timeout' };
    }
    if (lower.includes('infra-error') || lower.includes('infra error')) {
      return { status: 'incomplete', reason: 'infra_error' };
    }
    if (lower.includes('agent run failed')) {
      return { status: 'incomplete', reason: 'unavailable' };
    }
  }

  if (isFlakyMarker) {
    return { status: 'failed', reason: 'flaky' };
  }
  if ((assertionsFailed ?? 0) > 0) {
    return { status: 'failed', reason: 'findings' };
  }
  return { status: 'inconclusive', reason: 'inconclusive' };
}

function extractSummaryLine(
  nonCodeLines: readonly string[],
  prefix: RegExp,
): string | undefined {
  for (const rawLine of nonCodeLines) {
    const cleaned = rawLine
      .trim()
      .replace(/^[-*]\s+/, '')
      .replace(/\*\*/g, '');
    if (prefix.test(cleaned)) {
      const bounded = sanitizeBoundedText(
        cleaned,
        GITHUB_PR_DISCUSSION_SUMMARY_LINE_MAX_CHARS,
      );
      if (bounded) return bounded;
    }
  }
  return undefined;
}

const ZH_ASSERTIONS_PREFIX_RE = /^脚本断言\s*[:：]/;
const ZH_TARGETED_GATES_PREFIX_RE =
  /^定向门禁(?:\s*[（(][^）)]*[）)])?\s*[:：]/;
const ZH_FLAKINESS_GATE_PREFIX_RE = /^抖动门\s*[:：]/;

function stripLeadingMetricLines(
  markdown: string,
  captured?: { assertions: boolean; gates: boolean; flake: boolean },
): string {
  const lines = normalizeNewlines(markdown).split('\n');
  const maskedLines = maskForStructure(lines.join('\n')).split('\n');
  const out: string[] = [];
  let droppedAssertions = false;
  let droppedGates = false;
  let droppedFlake = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    {
      const cleaned = maskedLines[i]!.trim()
        .replace(/^[-*]\s+/, '')
        .replace(/\*\*/g, '');
      if (
        !droppedAssertions &&
        (ASSERTIONS_PREFIX_RE.test(cleaned) ||
          (captured?.assertions && ZH_ASSERTIONS_PREFIX_RE.test(cleaned)))
      ) {
        droppedAssertions = true;
        continue;
      }
      if (
        !droppedGates &&
        (TARGETED_GATES_PREFIX_RE.test(cleaned) ||
          (captured?.gates && ZH_TARGETED_GATES_PREFIX_RE.test(cleaned)))
      ) {
        droppedGates = true;
        continue;
      }
      if (
        !droppedFlake &&
        (FLAKINESS_GATE_PREFIX_RE.test(cleaned) ||
          (captured?.flake && ZH_FLAKINESS_GATE_PREFIX_RE.test(cleaned)))
      ) {
        droppedFlake = true;
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

const FINDINGS_HEADING_RE = /^(?:findings\b|发现)/i;

function extractEnglishSummaryFallback(bodyAfterHeader: string): string {
  const withoutDetails = stripUnclosedFoldWrappers(
    stripDetailsBlocks(stripChineseFoldRegions(bodyAfterHeader)),
  );
  const explicitSummary = extractMarkdownSection(
    withoutDetails,
    /^(?:summary|verdict|overview)\b/i,
  );
  if (explicitSummary) {
    return stripLeadingMetricLines(explicitSummary);
  }

  const normalized = normalizeNewlines(withoutDetails);
  const rawLines = normalized.split('\n');
  const headings = collectMarkdownHeadings(normalized);
  const out: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const heading = headings.get(i);
    if (heading && FINDINGS_HEADING_RE.test(heading.title)) break;
    out.push(rawLines[i]!);
  }
  const stripped = stripLeadingMetricLines(out.join('\n').trim());
  return stripped || out.join('\n').trim();
}

function matchesHeadSha(
  reportHeadSha: string | undefined,
  prHeadSha: string,
): boolean {
  if (!reportHeadSha || !prHeadSha) return false;
  const a = reportHeadSha.toLowerCase();
  const b = prHeadSha.toLowerCase();
  if (a.length < 7 || b.length < 7) return false;
  return a.startsWith(b) || b.startsWith(a);
}

function parseVerificationReportFromComment(
  comment: {
    id: string;
    url: string;
    createdAt: string;
    author: string;
    body: string;
  },
  prHeadSha: string,
): GitHubPrVerificationReport | null {
  const header = parseVerifyHeader(comment.body);
  if (!header.isVerifyComment) return null;

  const nonCodeLines = collectNonCodeLines(header.bodyAfterHeader);

  let status: GitHubPrVerificationStatus;
  let reason: GitHubPrVerificationReason | undefined;

  if (header.verdictStatus) {
    status = header.verdictStatus;
    reason = header.verdictReason;
  } else if (header.isRunning) {
    status = 'running';
    reason = undefined;
  } else {
    const legacy = parseLegacyVerificationVerdict(
      nonCodeLines,
      header.isFlakyMarker,
    );
    status = legacy.status;
    reason = legacy.reason;
  }

  const assertionsSummary = extractSummaryLine(
    nonCodeLines,
    ASSERTIONS_PREFIX_RE,
  );
  const targetedGatesSummary = extractSummaryLine(
    nonCodeLines,
    TARGETED_GATES_PREFIX_RE,
  );
  const flakinessGateSummary = extractSummaryLine(
    nonCodeLines,
    FLAKINESS_GATE_PREFIX_RE,
  );

  const preferredChinese = extractPreferredChineseSummary(
    header.bodyAfterHeader,
  );
  const capturedMetrics = {
    assertions: Boolean(assertionsSummary),
    gates: Boolean(targetedGatesSummary),
    flake: Boolean(flakinessGateSummary),
  };
  const rawSummarySource =
    preferredChinese !== undefined
      ? stripLeadingMetricLines(preferredChinese, capturedMetrics)
      : extractEnglishSummaryFallback(header.bodyAfterHeader);
  const strippedSummary = stripBoundaryHtmlComments(rawSummarySource);
  const rawSummary = sanitizeMarkdown(
    strippedSummary.trim() ? strippedSummary : rawSummarySource,
  );
  const findingsSource = stripChineseFoldRegions(header.bodyAfterHeader);
  const extractedFindings = extractMarkdownSection(
    findingsSource,
    FINDINGS_HEADING_RE,
    {
      ignoreHeadingInFold: (heading, insideFold) =>
        insideFold && /^发现/.test(heading.title),
    },
  );
  const findingsWithoutChineseFold = extractedFindings
    ? stripDetailsBlocks(extractedFindings, (block) =>
        /中文摘要|中文/.test(block.summary),
      )
    : '';
  const strippedFindings = findingsWithoutChineseFold
    ? stripBoundaryHtmlComments(findingsWithoutChineseFold)
    : '';
  const rawFindingsCandidate = sanitizeMarkdown(
    strippedFindings.trim() ? strippedFindings : findingsWithoutChineseFold,
  );
  const rawFindings =
    rawFindingsCandidate && !rawSummary.includes(rawFindingsCandidate)
      ? rawFindingsCandidate
      : '';

  const maxChars = GITHUB_PR_DISCUSSION_VERIFICATION_MAX_CHARS;
  let summaryMarkdown: string;
  let findingsMarkdown: string | undefined;
  let truncated = false;

  if (rawFindings) {
    if (rawSummary.length + rawFindings.length <= maxChars) {
      summaryMarkdown = rawSummary;
      findingsMarkdown = rawFindings;
    } else {
      const summaryBudget = Math.min(
        rawSummary.length,
        Math.max(1_600, maxChars - rawFindings.length),
      );
      const findingsBudget = Math.max(0, maxChars - summaryBudget);
      const sRes = truncateBounded(rawSummary, summaryBudget);
      const fRes = truncateBounded(rawFindings, findingsBudget);
      summaryMarkdown = sRes.text;
      findingsMarkdown = fRes.text || undefined;
      truncated = sRes.truncated || fRes.truncated;
    }
  } else {
    const sRes = truncateBounded(rawSummary, maxChars);
    summaryMarkdown = sRes.text;
    truncated = sRes.truncated;
  }

  return {
    id: comment.id,
    url: comment.url,
    createdAt: comment.createdAt,
    author: comment.author,
    status,
    ...(reason ? { reason } : {}),
    ...(header.headSha ? { headSha: header.headSha } : {}),
    matchesHead: matchesHeadSha(header.headSha, prHeadSha),
    ...(assertionsSummary ? { assertionsSummary } : {}),
    ...(targetedGatesSummary ? { targetedGatesSummary } : {}),
    ...(flakinessGateSummary ? { flakinessGateSummary } : {}),
    summaryMarkdown,
    ...(findingsMarkdown ? { findingsMarkdown } : {}),
    truncated,
  };
}

const CRITICAL_HEADER_MARKER_RE = /^qwen-review(?:[:\s]+|-)critical\b/i;
const SUGGESTION_HEADER_MARKER_RE = /^qwen-review(?:[:\s]+|-)suggestion\b/i;
const TRAILING_SEVERITY_MARKER_RE = /^qwen-review\s+(critical|suggestion)$/i;
const CRITICAL_BODY_RE =
  /(?:\*\*\[?critical\]?\*\*|\[critical\]|🔴\s*critical|\bseverity\s*:\s*critical\b)/i;
const SUGGESTION_BODY_RE =
  /(?:\*\*\[?suggestion\]?\*\*|\[suggestion\]|💡\s*suggestion|\bseverity\s*:\s*suggestion\b)/i;

export function parseThreadSeverity(
  body: string,
): GitHubPrThreadSeverity | undefined {
  const normalized = stripUnsafeControlChars(normalizeNewlines(body));
  const { markers, bodyAfterHeader } = scanLeadingHtmlCommentHeader(normalized);
  for (const marker of markers) {
    if (CRITICAL_HEADER_MARKER_RE.test(marker)) return 'critical';
    if (SUGGESTION_HEADER_MARKER_RE.test(marker)) return 'suggestion';
  }
  for (const span of scanTrailingHtmlCommentSpans(bodyAfterHeader)) {
    const trailingMatch = TRAILING_SEVERITY_MARKER_RE.exec(span.content);
    if (trailingMatch) {
      return trailingMatch[1]!.toLowerCase() as GitHubPrThreadSeverity;
    }
  }
  const leadingNonCode = maskForStructure(bodyAfterHeader).slice(0, 500);
  const criticalMatch = CRITICAL_BODY_RE.exec(leadingNonCode);
  const suggestionMatch = SUGGESTION_BODY_RE.exec(leadingNonCode);
  if (
    suggestionMatch &&
    (!criticalMatch || suggestionMatch.index < criticalMatch.index)
  ) {
    return 'suggestion';
  }
  if (criticalMatch) return 'critical';
  return undefined;
}

function mapPullRequestState(raw: unknown): GitHubPrDiscussionState {
  if (raw === 'MERGED') return 'merged';
  if (raw === 'CLOSED') return 'closed';
  return 'open';
}

function mapReviewDecision(
  raw: unknown,
): GitHubPrDiscussionReviewDecision | undefined {
  if (raw === 'APPROVED') return 'approved';
  if (raw === 'CHANGES_REQUESTED') return 'changes_requested';
  if (raw === 'REVIEW_REQUIRED') return 'review_required';
  return undefined;
}

function timestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface RawAuthor {
  __typename?: unknown;
  login?: unknown;
}

interface RawCommentNode {
  id?: unknown;
  url?: unknown;
  createdAt?: unknown;
  author?: RawAuthor | null;
  authorAssociation?: unknown;
  body?: unknown;
  pullRequestReview?: { state?: unknown } | null;
}

interface RawReviewNode {
  id?: unknown;
  url?: unknown;
  state?: unknown;
  submittedAt?: unknown;
  author?: RawAuthor | null;
  body?: unknown;
}

interface RawThreadNode {
  id?: unknown;
  isResolved?: unknown;
  isOutdated?: unknown;
  path?: unknown;
  line?: unknown;
  comments?: {
    totalCount?: unknown;
    nodes?: unknown;
  } | null;
  lastComments?: {
    nodes?: unknown;
  } | null;
}

interface RawGraphqlError {
  type?: unknown;
  path?: unknown;
  message?: unknown;
}

class GhPullRequestNotFoundError extends Error {
  constructor() {
    super('pull request not found');
  }
}

function parseThreadComment(
  node: RawCommentNode,
): GitHubPrThreadComment | null {
  if (typeof node.id !== 'string' || !node.id) return null;
  const rawBody = typeof node.body === 'string' ? node.body : '';
  const stripped = stripBoundaryHtmlComments(rawBody);
  const cleaned = sanitizeMarkdown(stripped.trim() ? stripped : rawBody);
  const { text, truncated } = truncateBounded(
    cleaned,
    GITHUB_PR_DISCUSSION_THREAD_COMMENT_MAX_CHARS,
  );
  return {
    id: node.id,
    url: safeHttpUrl(node.url),
    createdAt: typeof node.createdAt === 'string' ? node.createdAt : '',
    author:
      typeof node.author?.login === 'string'
        ? sanitizeBoundedText(node.author.login, 120)
        : '',
    body: text,
    truncated,
  };
}

export function parsePullRequestDiscussionResponse(
  stdout: string,
  observedAt: string = new Date().toISOString(),
): GitHubPullRequestDiscussionSummary {
  const parsed: unknown = JSON.parse(stdout);
  const errors = (parsed as { errors?: unknown } | null)?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    for (const err of errors as RawGraphqlError[]) {
      const path = Array.isArray(err.path) ? err.path : [];
      if (
        err.type === 'NOT_FOUND' &&
        path[0] === 'repository' &&
        path.length === 2 &&
        path[1] === 'pullRequest'
      ) {
        throw new GhPullRequestNotFoundError();
      }
    }
    throw new Error(
      `gh api graphql error: ${JSON.stringify(errors[0]).slice(0, 240)}`,
    );
  }

  const repository = (
    parsed as {
      data?: { repository?: { pullRequest?: unknown } | null };
    } | null
  )?.data?.repository;
  if (repository === null || typeof repository !== 'object') {
    throw new Error('unexpected gh output: expected repository data');
  }
  const pr = repository.pullRequest as
    | Record<string, unknown>
    | null
    | undefined;
  if (pr === null || pr === undefined) {
    throw new GhPullRequestNotFoundError();
  }
  if (typeof pr !== 'object') {
    throw new Error('unexpected gh output: expected pullRequest object');
  }

  const number = pr['number'];
  const title = pr['title'];
  const url = safeHttpUrl(pr['url']);
  if (
    typeof number !== 'number' ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    typeof title !== 'string' ||
    !url
  ) {
    throw new Error('unexpected gh output: incomplete pullRequest metadata');
  }

  const headSha =
    typeof pr['headRefOid'] === 'string'
      ? sanitizeBoundedText(pr['headRefOid'], 64)
      : '';
  const state = mapPullRequestState(pr['state']);
  const reviewDecision = mapReviewDecision(pr['reviewDecision']);

  const commentsConn = pr['comments'] as
    | { pageInfo?: { hasPreviousPage?: unknown }; nodes?: unknown }
    | null
    | undefined;
  const rawComments = Array.isArray(commentsConn?.nodes)
    ? (commentsConn.nodes as RawCommentNode[])
    : [];
  const commentsHasPrevious = commentsConn?.pageInfo?.hasPreviousPage === true;

  const normalizedComments: Array<{
    id: string;
    url: string;
    createdAt: string;
    author: string;
    body: string;
    isVerify: boolean;
  }> = [];

  for (const node of rawComments) {
    if (!node || typeof node !== 'object' || typeof node.id !== 'string') {
      continue;
    }
    const body = typeof node.body === 'string' ? node.body : '';
    const isVerify =
      parseVerifyHeader(body).isVerifyComment &&
      isTrustedVerifyAuthor(node.author, node.authorAssociation);
    normalizedComments.push({
      id: node.id,
      url: safeHttpUrl(node.url) || url,
      createdAt: typeof node.createdAt === 'string' ? node.createdAt : '',
      author:
        typeof node.author?.login === 'string'
          ? sanitizeBoundedText(node.author.login, 120)
          : '',
      body,
      isVerify,
    });
  }

  let verificationReport: GitHubPrVerificationReport | undefined;
  const verifyCandidates = normalizedComments
    .map((comment, idx) => ({ comment, idx }))
    .filter(({ comment }) => comment.isVerify)
    .sort((a, b) => {
      const delta =
        timestampMs(b.comment.createdAt) - timestampMs(a.comment.createdAt);
      return delta !== 0 ? delta : b.idx - a.idx;
    });
  if (verifyCandidates.length > 0) {
    verificationReport =
      parseVerificationReportFromComment(
        verifyCandidates[0]!.comment,
        headSha,
      ) ?? undefined;
  }
  const verificationReportWindowTruncated =
    verificationReport === undefined && commentsHasPrevious;

  const threadsConn = pr['reviewThreads'] as
    | { pageInfo?: { hasPreviousPage?: unknown }; nodes?: unknown }
    | null
    | undefined;
  const rawThreads = Array.isArray(threadsConn?.nodes)
    ? (threadsConn.nodes as RawThreadNode[])
    : [];
  const threadsHasPrevious = threadsConn?.pageInfo?.hasPreviousPage === true;

  const allUnresolved: Array<{
    thread: GitHubPrUnresolvedThread;
    latestTs: number;
  }> = [];

  for (const node of rawThreads) {
    if (!node || typeof node !== 'object' || typeof node.id !== 'string') {
      continue;
    }
    if (node.isResolved !== false) continue;

    const firstNodes = Array.isArray(node.comments?.nodes)
      ? (node.comments.nodes as RawCommentNode[])
      : [];
    const rawFirst = firstNodes[0];
    if (!rawFirst || typeof rawFirst !== 'object') continue;
    if (rawFirst.pullRequestReview?.state === 'PENDING') continue;

    const firstComment = parseThreadComment(rawFirst);
    if (!firstComment) continue;

    const lastNodes = Array.isArray(node.lastComments?.nodes)
      ? (node.lastComments.nodes as RawCommentNode[])
      : [];
    const rawLast = [
      ...lastNodes,
      ...(firstNodes.length > 1 ? [firstNodes[firstNodes.length - 1]!] : []),
    ].find((c) => c && c.pullRequestReview?.state !== 'PENDING');
    let latestComment: GitHubPrThreadComment | undefined;
    if (rawLast && rawLast.id !== rawFirst.id) {
      latestComment = parseThreadComment(rawLast) ?? undefined;
    }

    const totalCount =
      typeof node.comments?.totalCount === 'number' &&
      Number.isInteger(node.comments.totalCount) &&
      node.comments.totalCount >= 1
        ? node.comments.totalCount
        : Math.max(firstNodes.length, latestComment ? 2 : 1);

    const severity = isTrustedVerifyAuthor(
      rawFirst.author,
      rawFirst.authorAssociation,
    )
      ? parseThreadSeverity(
          typeof rawFirst.body === 'string' ? rawFirst.body : '',
        )
      : undefined;
    const threadPath =
      typeof node.path === 'string' ? sanitizeBoundedText(node.path, 300) : '';
    const line =
      typeof node.line === 'number' &&
      Number.isInteger(node.line) &&
      node.line > 0
        ? node.line
        : null;
    const isOutdated = node.isOutdated === true;
    const threadUrl = firstComment.url || latestComment?.url || url;

    allUnresolved.push({
      thread: {
        id: node.id,
        path: threadPath,
        line,
        isOutdated,
        ...(severity ? { severity } : {}),
        url: threadUrl,
        commentCount: totalCount,
        firstComment,
        ...(latestComment ? { latestComment } : {}),
      },
      latestTs: timestampMs(latestComment?.createdAt || firstComment.createdAt),
    });
  }

  allUnresolved.sort((a, b) => {
    const sevRank = (s: GitHubPrThreadSeverity | undefined) =>
      s === 'critical' ? 0 : s === 'suggestion' ? 1 : 2;
    const sevDelta = sevRank(a.thread.severity) - sevRank(b.thread.severity);
    if (sevDelta !== 0) return sevDelta;
    if (a.thread.isOutdated !== b.thread.isOutdated) {
      return a.thread.isOutdated ? 1 : -1;
    }
    return b.latestTs - a.latestTs;
  });

  const totalUnresolvedThreads = allUnresolved.length;
  const unresolvedThreads = allUnresolved
    .slice(0, GITHUB_PR_DISCUSSION_MAX_THREADS)
    .map((entry) => entry.thread);
  const unresolvedThreadsWindowTruncated = threadsHasPrevious;
  const unresolvedThreadsTruncated =
    totalUnresolvedThreads > GITHUB_PR_DISCUSSION_MAX_THREADS ||
    unresolvedThreadsWindowTruncated;

  const reviewsConn = pr['reviews'] as
    | { pageInfo?: { hasPreviousPage?: unknown }; nodes?: unknown }
    | null
    | undefined;
  const rawReviews = Array.isArray(reviewsConn?.nodes)
    ? (reviewsConn.nodes as RawReviewNode[])
    : [];
  const reviewsHasPrevious = reviewsConn?.pageInfo?.hasPreviousPage === true;

  const combinedRecent: GitHubPrRecentComment[] = [];

  for (const comment of normalizedComments) {
    const stripped = stripBoundaryHtmlComments(comment.body);
    const cleaned = sanitizeMarkdown(stripped.trim() ? stripped : comment.body);
    if (!cleaned) continue;
    const { text, truncated } = truncateBounded(
      cleaned,
      GITHUB_PR_DISCUSSION_RECENT_COMMENT_MAX_CHARS,
    );
    combinedRecent.push({
      id: comment.id,
      kind: comment.isVerify ? 'verify' : 'comment',
      author: comment.author,
      createdAt: comment.createdAt,
      url: comment.url,
      body: text,
      truncated,
    });
  }

  for (const review of rawReviews) {
    if (
      !review ||
      typeof review !== 'object' ||
      typeof review.id !== 'string'
    ) {
      continue;
    }
    if (review.state === 'PENDING') continue;
    const rawBody = typeof review.body === 'string' ? review.body : '';
    const stripped = stripBoundaryHtmlComments(rawBody);
    const cleaned = sanitizeMarkdown(stripped.trim() ? stripped : rawBody);
    if (!cleaned) continue;
    const { text, truncated } = truncateBounded(
      cleaned,
      GITHUB_PR_DISCUSSION_RECENT_COMMENT_MAX_CHARS,
    );
    const reviewState =
      typeof review.state === 'string'
        ? sanitizeBoundedText(review.state, 40)
        : undefined;
    combinedRecent.push({
      id: review.id,
      kind: 'review',
      author:
        typeof review.author?.login === 'string'
          ? sanitizeBoundedText(review.author.login, 120)
          : '',
      createdAt:
        typeof review.submittedAt === 'string' ? review.submittedAt : '',
      url: safeHttpUrl(review.url) || url,
      ...(reviewState ? { reviewState } : {}),
      body: text,
      truncated,
    });
  }

  combinedRecent.sort(
    (a, b) => timestampMs(b.createdAt) - timestampMs(a.createdAt),
  );

  const recentComments = combinedRecent.slice(
    0,
    GITHUB_PR_DISCUSSION_MAX_RECENT_COMMENTS,
  );
  const recentCommentsTruncated =
    combinedRecent.length > GITHUB_PR_DISCUSSION_MAX_RECENT_COMMENTS ||
    commentsHasPrevious ||
    reviewsHasPrevious;

  return {
    number,
    title: sanitizeBoundedText(title, 300),
    url,
    state,
    headSha,
    ...(reviewDecision ? { reviewDecision } : {}),
    observedAt,
    ...(verificationReport ? { verificationReport } : {}),
    verificationReportWindowTruncated,
    unresolvedThreads,
    totalUnresolvedThreads,
    unresolvedThreadsTruncated,
    unresolvedThreadsWindowTruncated,
    recentComments,
    recentCommentsTruncated,
  };
}

export async function fetchGitHubPullRequestDiscussionSummary(
  cwd: string,
  prNumber: number,
  env?: Readonly<Record<string, string | undefined>>,
  repo?: string,
): Promise<FetchGitHubPullRequestDiscussionSummaryResult> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    return {
      kind: 'failed',
      message: 'invalid pull request number',
      gitRoot: findGitRoot(cwd) ?? cwd,
    };
  }

  let canonicalRepo: string | undefined;
  let portHost: string | undefined;
  if (repo !== undefined) {
    if (!isSafeGhRepoArg(repo)) {
      return {
        kind: 'failed',
        message: 'invalid pull request repository',
        gitRoot: findGitRoot(cwd) ?? cwd,
        reason: 'invalid_repo',
      };
    }
    canonicalRepo = canonicalGhRepoArg(repo) ?? repo;
    const parts = canonicalRepo.split('/');
    // `gh api --hostname` rejects `host:port`, whereas `GH_HOST` accepts it
    // and survives `ghEnv()` — matching sibling github-prs.ts wrappers.
    if (parts.length === 3 && parts[0]!.includes(':')) {
      portHost = parts[0]!;
    }
  }

  const gitRoot =
    findGitRoot(cwd) ??
    (canonicalRepo !== undefined && existsSync(cwd) ? cwd : null);
  if (!gitRoot) {
    return { kind: 'not_a_repo' };
  }

  const envWithHost =
    portHost !== undefined
      ? { ...(env ?? process.env), GH_HOST: portHost }
      : env;
  const childEnv = ghEnv(envWithHost);
  const binary = resolveGhBinary(childEnv, gitRoot);
  // Only carry `binary` for redaction when resolveGhBinary fell back to an
  // absolute path; passing the bare 'gh' would turn "gh: ..." into "<path>: ...".
  const binaryField = binary !== 'gh' ? { binary } : {};
  const args = ['api', 'graphql'];
  if (canonicalRepo !== undefined) {
    const parts = canonicalRepo.split('/');
    if (parts.length === 3 && portHost === undefined) {
      args.push('--hostname', parts[0]!);
    }
    args.push(
      '-f',
      `owner=${parts[parts.length - 2]!}`,
      '-f',
      `name=${parts[parts.length - 1]!}`,
    );
  } else {
    args.push('-F', 'owner={owner}', '-F', 'name={repo}');
  }
  args.push(
    '-F',
    `number=${prNumber}`,
    '-f',
    `query=${PULL_REQUEST_DISCUSSION_QUERY}`,
  );

  let stdout: string;
  try {
    const res = await execTrackedGhSubprocess(binary, args, {
      cwd: gitRoot,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER,
      env: childEnv,
    });
    if (res.error && (res.aborted || res.error.killed || !res.stdout.trim())) {
      throw Object.assign(res.error, { stderr: res.stderr });
    }
    stdout = res.stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'cli_unavailable' };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh api graphql', GH_TIMEOUT_MS),
      gitRoot,
      ...binaryField,
    };
  }

  try {
    const discussion = parsePullRequestDiscussionResponse(stdout);
    return { kind: 'ok', discussion };
  } catch (error) {
    if (error instanceof GhPullRequestNotFoundError) {
      return { kind: 'not_found' };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh api graphql', GH_TIMEOUT_MS),
      gitRoot,
      ...binaryField,
    };
  }
}
