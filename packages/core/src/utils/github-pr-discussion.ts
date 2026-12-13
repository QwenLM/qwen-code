/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { findGitRoot } from './gitUtils.js';
import {
  canonicalGhRepoArg,
  execTrackedGhSubprocess,
  ghEnv,
  ghErrorMessage,
  isSafeGhRepoArg,
  resolveGhBinary,
  sanitizeBoundedText,
} from './github-prs.js';

const GH_TIMEOUT_MS = 15_000;
const GH_MAX_BUFFER = 16 * 1024 * 1024;

export const GITHUB_PR_DISCUSSION_COMMENTS_WINDOW = 20;
export const GITHUB_PR_DISCUSSION_REVIEWS_WINDOW = 20;
export const GITHUB_PR_DISCUSSION_THREADS_WINDOW = 50;
export const GITHUB_PR_DISCUSSION_THREAD_COMMENTS_WINDOW = 5;

export const GITHUB_PR_DISCUSSION_MAX_THREADS = 20;
export const GITHUB_PR_DISCUSSION_MAX_RECENT_COMMENTS = 10;
export const GITHUB_PR_DISCUSSION_VERIFICATION_MAX_CHARS = 4_000;
export const GITHUB_PR_DISCUSSION_THREAD_COMMENT_MAX_CHARS = 1_200;
export const GITHUB_PR_DISCUSSION_RECENT_COMMENT_MAX_CHARS = 2_000;
export const GITHUB_PR_DISCUSSION_EXCERPT_MAX_CHARS = 160;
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
  excerpt: string;
  body: string;
  truncated: boolean;
}

export interface GitHubPullRequestDiscussion {
  number: number;
  title: string;
  url: string;
  state: GitHubPrDiscussionState;
  headSha: string;
  reviewDecision?: GitHubPrDiscussionReviewDecision;
  observedAt: string;
  verificationReport?: GitHubPrVerificationReport;
  unresolvedThreads: GitHubPrUnresolvedThread[];
  totalUnresolvedThreads: number;
  unresolvedThreadsTruncated: boolean;
  recentComments: GitHubPrRecentComment[];
  recentCommentsTruncated: boolean;
}

export type FetchGitHubPullRequestDiscussionResult =
  | { kind: 'ok'; discussion: GitHubPullRequestDiscussion }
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
          author { login }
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
              author { login }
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

function normalizeNewlines(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, '\n');
}

function stripUnsafeControlChars(raw: string): string {
  // Keep \n (0x0A) and \t (0x09) so Markdown structure survives; drop other
  // C0/C1 control characters and DEL.
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code === 0x09 ||
      code === 0x0a ||
      (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))
    ) {
      out += raw[i];
    }
  }
  return out;
}

function sanitizeMarkdown(raw: string): string {
  return stripUnsafeControlChars(normalizeNewlines(raw)).trim();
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

interface LeadingHeaderScan {
  markers: string[];
  bodyAfterHeader: string;
}

/**
 * Parses only contiguous HTML comments starting from line 1 of the comment
 * (whitespace/blank lines between leading comments are allowed). Any non-comment
 * content ends the header immediately, so body text and fenced code blocks
 * cannot forge machine markers.
 */
export function scanLeadingHtmlCommentHeader(body: string): LeadingHeaderScan {
  const normalized = normalizeNewlines(body);
  const markers: string[] = [];
  let pos = 0;
  const len = normalized.length;

  while (pos < len) {
    while (
      pos < len &&
      (normalized[pos] === ' ' ||
        normalized[pos] === '\t' ||
        normalized[pos] === '\n')
    ) {
      pos += 1;
    }
    if (!normalized.startsWith('<!--', pos)) {
      break;
    }
    const closeIdx = normalized.indexOf('-->', pos + 4);
    if (closeIdx === -1) {
      break;
    }
    markers.push(normalized.slice(pos + 4, closeIdx).trim());
    pos = closeIdx + 3;
  }

  return {
    markers,
    bodyAfterHeader: normalized.slice(pos),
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

interface FenceState {
  char: '`' | '~';
  length: number;
}

function updateFenceState(
  line: string,
  current: FenceState | null,
): { next: FenceState | null; isFenceLine: boolean } {
  const trimmed = line.trimStart();
  if (!current) {
    const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openMatch) {
      const token = openMatch[1]!;
      const char = token[0] as '`' | '~';
      // Backtick info strings cannot contain backticks in CommonMark.
      if (char === '`' && trimmed.slice(token.length).includes('`')) {
        return { next: null, isFenceLine: false };
      }
      return { next: { char, length: token.length }, isFenceLine: true };
    }
    return { next: null, isFenceLine: false };
  }
  const closePattern = current.char === '`' ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
  if (closePattern.test(trimmed)) {
    const count = trimmed.trimEnd().length;
    if (count >= current.length) {
      return { next: null, isFenceLine: true };
    }
  }
  return { next: current, isFenceLine: false };
}

function collectNonCodeLines(markdown: string): string[] {
  const lines = normalizeNewlines(markdown).split('\n');
  const out: string[] = [];
  let fence: FenceState | null = null;
  for (const line of lines) {
    const { next, isFenceLine } = updateFenceState(line, fence);
    if (isFenceLine) {
      fence = next;
      continue;
    }
    if (!fence) {
      out.push(line);
    }
  }
  return out;
}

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
    if (!headline && /\*\*Sandboxed verification:/i.test(line)) {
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
      if (lower.includes('finding') || (assertionsFailed ?? 0) > 0) {
        return { status: 'failed', reason: 'findings' };
      }
      return { status: 'failed', reason: 'findings' };
    }
    if (lower.includes('passed with findings')) {
      return { status: 'passed_with_findings', reason: 'findings' };
    }
    if (lower.includes('passed')) {
      return { status: 'passed', reason: 'merge_ready' };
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

interface DetailsBlock {
  summary: string;
  body: string;
}

function extractTopLevelDetailsBlocks(markdown: string): DetailsBlock[] {
  const lines = normalizeNewlines(markdown).split('\n');
  const blocks: DetailsBlock[] = [];
  let fence: FenceState | null = null;
  let depth = 0;
  let currentLines: string[] = [];

  for (const line of lines) {
    const { next, isFenceLine } = updateFenceState(line, fence);
    if (isFenceLine) {
      fence = next;
      if (depth > 0) currentLines.push(line);
      continue;
    }
    if (fence) {
      if (depth > 0) currentLines.push(line);
      continue;
    }

    const openCount = (line.match(/<details\b[^>]*>/gi) ?? []).length;
    const closeCount = (line.match(/<\/details>/gi) ?? []).length;

    if (depth === 0 && openCount > 0) {
      depth += openCount - closeCount;
      currentLines = [line];
      if (depth <= 0) {
        depth = 0;
        const block = parseDetailsBlock(currentLines.join('\n'));
        if (block) blocks.push(block);
        currentLines = [];
      }
    } else if (depth > 0) {
      currentLines.push(line);
      depth += openCount - closeCount;
      if (depth <= 0) {
        depth = 0;
        const block = parseDetailsBlock(currentLines.join('\n'));
        if (block) blocks.push(block);
        currentLines = [];
      }
    }
  }

  return blocks;
}

function parseDetailsBlock(raw: string): DetailsBlock | null {
  const openMatch = /<details\b[^>]*>/i.exec(raw);
  const closeIdx = raw.toLowerCase().lastIndexOf('</details>');
  if (!openMatch || closeIdx === -1) return null;
  const inner = raw.slice(openMatch.index + openMatch[0].length, closeIdx);
  const summaryMatch = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(inner);
  if (!summaryMatch) return null;
  const summary = summaryMatch[1]!.replace(/<[^>]+>/g, '').trim();
  const body = inner.slice(summaryMatch.index + summaryMatch[0].length).trim();
  return { summary, body };
}

function extractPreferredChineseSummary(markdown: string): string | undefined {
  const blocks = extractTopLevelDetailsBlocks(markdown);
  const exact = blocks.find(
    (b) => /中文摘要/.test(b.summary) && b.body.trim().length > 0,
  );
  if (exact) return exact.body.trim();

  const fallback = blocks.find(
    (b) => /中文/.test(b.summary) && b.body.trim().length > 0,
  );
  if (fallback) return fallback.body.trim();

  // Also search one level inside nested details (e.g. a report embedded inside
  // a top-level <details> block).
  for (const outer of blocks) {
    const nested = extractTopLevelDetailsBlocks(outer.body);
    const nestedChinese = nested.find(
      (b) => /中文摘要|中文/.test(b.summary) && b.body.trim().length > 0,
    );
    if (nestedChinese) return nestedChinese.body.trim();
  }
  return undefined;
}

function extractMarkdownSection(
  markdown: string,
  headingPattern: RegExp,
): string | undefined {
  const lines = normalizeNewlines(markdown).split('\n');
  let fence: FenceState | null = null;
  let capturingLevel: number | null = null;
  const captured: string[] = [];

  for (const line of lines) {
    const { next, isFenceLine } = updateFenceState(line, fence);
    if (isFenceLine) {
      fence = next;
      if (capturingLevel !== null) captured.push(line);
      continue;
    }
    if (fence) {
      if (capturingLevel !== null) captured.push(line);
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line.trim());
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const title = headingMatch[2]!.trim();
      if (capturingLevel !== null) {
        if (level <= capturingLevel) {
          break;
        }
        captured.push(line);
        continue;
      }
      if (headingPattern.test(title)) {
        capturingLevel = level;
        captured.push(line);
        continue;
      }
    }

    if (capturingLevel !== null) {
      if (/^<\/details>\s*$/i.test(line.trim())) {
        break;
      }
      captured.push(line);
    }
  }

  const joined = captured.join('\n').trim();
  return joined || undefined;
}

function stripDetailsBlocks(markdown: string): string {
  const lines = normalizeNewlines(markdown).split('\n');
  let fence: FenceState | null = null;
  let depth = 0;
  const out: string[] = [];

  for (const line of lines) {
    const { next, isFenceLine } = updateFenceState(line, fence);
    if (isFenceLine) {
      fence = next;
      if (depth === 0) out.push(line);
      continue;
    }
    if (fence) {
      if (depth === 0) out.push(line);
      continue;
    }
    const openCount = (line.match(/<details\b[^>]*>/gi) ?? []).length;
    const closeCount = (line.match(/<\/details>/gi) ?? []).length;
    if (depth === 0 && openCount > 0) {
      depth += openCount - closeCount;
      if (depth < 0) depth = 0;
      continue;
    }
    if (depth > 0) {
      depth += openCount - closeCount;
      if (depth < 0) depth = 0;
      continue;
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

function extractEnglishSummaryFallback(bodyAfterHeader: string): string {
  const withoutDetails = stripDetailsBlocks(bodyAfterHeader);
  const explicitSummary = extractMarkdownSection(
    withoutDetails,
    /^(?:summary|verdict|overview)$/i,
  );
  if (explicitSummary) return explicitSummary;

  // Otherwise take lines up to the first Findings heading (so Findings is not
  // duplicated between summaryMarkdown and findingsMarkdown).
  const lines = normalizeNewlines(withoutDetails).split('\n');
  let fence: FenceState | null = null;
  const out: string[] = [];
  for (const line of lines) {
    const { next, isFenceLine } = updateFenceState(line, fence);
    if (isFenceLine) {
      fence = next;
      out.push(line);
      continue;
    }
    if (!fence && /^#{1,6}\s+(?:findings|发现)\b/i.test(line.trim())) {
      break;
    }
    out.push(line);
  }
  const trimmed = out.join('\n').trim();
  return trimmed || withoutDetails.trim();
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
    /^Scripted assertions:/i,
  );
  const targetedGatesSummary = extractSummaryLine(
    nonCodeLines,
    /^Targeted gates:/i,
  );
  const flakinessGateSummary = extractSummaryLine(
    nonCodeLines,
    /^Flakiness gate:/i,
  );

  const rawSummary = sanitizeMarkdown(
    extractPreferredChineseSummary(header.bodyAfterHeader) ??
      extractEnglishSummaryFallback(header.bodyAfterHeader),
  );
  const rawFindingsCandidate = sanitizeMarkdown(
    extractMarkdownSection(header.bodyAfterHeader, /^(?:findings|发现)\b/i) ??
      '',
  );
  // Avoid duplicating Findings when it is already inside the chosen summary.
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
const CRITICAL_BODY_RE =
  /(?:\*\*\[?critical\]?\*\*|\[critical\]|🔴\s*critical|\bseverity\s*:\s*critical\b)/i;
const SUGGESTION_BODY_RE =
  /(?:\*\*\[?suggestion\]?\*\*|\[suggestion\]|💡\s*suggestion|\bseverity\s*:\s*suggestion\b)/i;

export function parseThreadSeverity(
  body: string,
): GitHubPrThreadSeverity | undefined {
  const { markers, bodyAfterHeader } = scanLeadingHtmlCommentHeader(body);
  for (const marker of markers) {
    if (CRITICAL_HEADER_MARKER_RE.test(marker)) return 'critical';
    if (SUGGESTION_HEADER_MARKER_RE.test(marker)) return 'suggestion';
  }
  // Inspect only non-code leading lines (up to first 500 chars) so quoted
  // code examples cannot misclassify severity.
  const leadingNonCode = collectNonCodeLines(bodyAfterHeader)
    .join('\n')
    .slice(0, 500);
  if (CRITICAL_BODY_RE.test(leadingNonCode)) return 'critical';
  if (SUGGESTION_BODY_RE.test(leadingNonCode)) return 'suggestion';
  return undefined;
}

function buildExcerpt(body: string): string {
  const { bodyAfterHeader } = scanLeadingHtmlCommentHeader(body);
  const plain = stripDetailsBlocks(bodyAfterHeader)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\s]+/gm, '')
    .replace(/\*\*|__/g, '');
  return sanitizeBoundedText(plain, GITHUB_PR_DISCUSSION_EXCERPT_MAX_CHARS);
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
  login?: unknown;
}

interface RawCommentNode {
  id?: unknown;
  url?: unknown;
  createdAt?: unknown;
  author?: RawAuthor | null;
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
  const { bodyAfterHeader } = scanLeadingHtmlCommentHeader(rawBody);
  const cleaned = sanitizeMarkdown(
    bodyAfterHeader.trim() ? bodyAfterHeader : rawBody,
  );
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
): GitHubPullRequestDiscussion {
  const parsed: unknown = JSON.parse(stdout);
  const errors = (parsed as { errors?: unknown } | null)?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    for (const err of errors as RawGraphqlError[]) {
      const path = Array.isArray(err.path) ? err.path : [];
      if (
        err.type === 'NOT_FOUND' &&
        path[0] === 'repository' &&
        (path.length === 1 || (path.length === 2 && path[1] === 'pullRequest'))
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
    const isVerify = parseVerifyHeader(body).isVerifyComment;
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

  // Latest valid verify comment (newest by createdAt, tie-breaking later index).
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

  // Unresolved non-PENDING review threads.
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
    const rawLast =
      lastNodes[0] ??
      (firstNodes.length > 1 ? firstNodes[firstNodes.length - 1] : undefined);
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

    const severity = parseThreadSeverity(
      typeof rawFirst.body === 'string' ? rawFirst.body : '',
    );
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
  const unresolvedThreadsTruncated =
    totalUnresolvedThreads > GITHUB_PR_DISCUSSION_MAX_THREADS ||
    threadsHasPrevious;

  // Recent comments = top-level issue comments + non-empty submitted reviews.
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
    const { bodyAfterHeader } = scanLeadingHtmlCommentHeader(comment.body);
    const cleaned = sanitizeMarkdown(
      bodyAfterHeader.trim() ? bodyAfterHeader : comment.body,
    );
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
      excerpt:
        buildExcerpt(comment.body) ||
        sanitizeBoundedText(text, GITHUB_PR_DISCUSSION_EXCERPT_MAX_CHARS),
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
    const cleaned = sanitizeMarkdown(rawBody);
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
      excerpt:
        buildExcerpt(rawBody) ||
        sanitizeBoundedText(text, GITHUB_PR_DISCUSSION_EXCERPT_MAX_CHARS),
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
    unresolvedThreads,
    totalUnresolvedThreads,
    unresolvedThreadsTruncated,
    recentComments,
    recentCommentsTruncated,
  };
}

export async function fetchGitHubPullRequestDiscussion(
  cwd: string,
  prNumber: number,
  env?: Readonly<Record<string, string | undefined>>,
  repo?: string,
): Promise<FetchGitHubPullRequestDiscussionResult> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    return {
      kind: 'failed',
      message: 'invalid pull request number',
      gitRoot: findGitRoot(cwd) ?? cwd,
    };
  }

  let canonicalRepo: string | undefined;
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
    // `gh api --hostname` rejects a port-qualified host; decline early.
    if (parts.length === 3 && parts[0]!.includes(':')) {
      return {
        kind: 'failed',
        message: 'unsupported pull request host',
        gitRoot: findGitRoot(cwd) ?? cwd,
        reason: 'invalid_repo',
      };
    }
  }

  const gitRoot =
    findGitRoot(cwd) ??
    (canonicalRepo !== undefined && existsSync(cwd) ? cwd : null);
  if (!gitRoot) {
    return { kind: 'not_a_repo' };
  }

  const childEnv = ghEnv(env);
  const binary = resolveGhBinary(childEnv, gitRoot);
  const args = ['api', 'graphql'];
  if (canonicalRepo !== undefined) {
    const parts = canonicalRepo.split('/');
    if (parts.length === 3) {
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
      binary,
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
      binary,
    };
  }
}
