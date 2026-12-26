/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { Lexer, type Token, type Tokens } from 'marked';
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

function normalizeNewlines(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, '\n');
}

const UNSAFE_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;

function stripUnsafeControlChars(raw: string): string {
  // Keep \n and \t so Markdown structure (and tab-stop indent detection)
  // survives; drop every other control, format (Cf: bidi, zero-width, word
  // joiners, soft hyphen, tags) and surrogate code point.
  return raw.replace(UNSAFE_CHARS_RE, (ch) =>
    ch === '\n' || ch === '\t' ? ch : '',
  );
}

/**
 * CommonMark tab-aware leading indentation width (spaces count 1, tabs advance
 * to the next multiple of 4). Four or more columns opens an indented code block.
 */
function indentColumns(line: string): number {
  let columns = 0;
  for (const ch of line) {
    if (ch === ' ') columns += 1;
    else if (ch === '\t') columns += 4 - (columns % 4);
    else break;
  }
  return columns;
}

function sanitizeMarkdown(raw: string): string {
  const normalized = stripUnsafeControlChars(normalizeNewlines(raw))
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd();
  if (!normalized) return '';
  const firstNewline = normalized.indexOf('\n');
  const firstLine =
    firstNewline === -1 ? normalized : normalized.slice(0, firstNewline);
  // Preserve leading indented code blocks (4+ columns); trim incidental <4-col
  // whitespace left behind after stripping a leading HTML comment header.
  if (indentColumns(firstLine) >= 4) {
    return normalized;
  }
  return normalized.trimStart();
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
 * (blank lines between leading comments are allowed). Any non-comment content
 * ends the header immediately, so body text and fenced code blocks cannot
 * forge machine markers. A comment opening indented by four or more spaces (or
 * a tab) is an indented code block in Markdown, not an HTML block, so it is
 * rejected too; up to three leading spaces stay valid per CommonMark.
 */
export function scanLeadingHtmlCommentHeader(body: string): LeadingHeaderScan {
  const normalized = normalizeNewlines(body);
  const markers: string[] = [];
  let pos = 0;
  const len = normalized.length;

  while (pos < len) {
    const atLineStart = pos === 0 || normalized[pos - 1] === '\n';
    if (atLineStart) {
      const lineEnd = normalized.indexOf('\n', pos);
      const line = normalized.slice(pos, lineEnd === -1 ? len : lineEnd);
      if (line.trim() === '') {
        pos = lineEnd === -1 ? len : lineEnd + 1;
        continue;
      }
      if (indentColumns(line) >= 4) {
        break;
      }
      const indent = /^ */.exec(line)![0].length;
      if (!normalized.startsWith('<!--', pos + indent)) {
        break;
      }
      pos += indent;
    } else {
      while (
        pos < len &&
        (normalized[pos] === ' ' || normalized[pos] === '\t')
      ) {
        pos += 1;
      }
      if (normalized[pos] === '\n') {
        pos += 1;
        continue;
      }
      if (!normalized.startsWith('<!--', pos)) {
        break;
      }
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

/**
 * Strips contiguous HTML comment markers at the tail of a body (such as
 * attribution-off `<!-- qwen-review critical -->` or
 * `<!-- qwen-review-fixed-ruling -->`). Comments inside fenced code, indented
 * code, blockquotes or inline code are masked out first, so they are never
 * stripped and never terminate the trailing chain.
 */
export function stripTrailingHtmlComments(body: string): string {
  const normalized = normalizeNewlines(body);
  const masked = maskForStructure(normalized, true);
  let rest = masked.trimEnd();
  let cut = normalized.trimEnd().length;
  while (rest.endsWith('-->')) {
    const openIdx = rest.lastIndexOf('<!--');
    if (openIdx === -1) break;
    const innerClose = rest.indexOf('-->', openIdx + 4);
    if (innerClose !== rest.length - 3) break;
    cut = openIdx;
    rest = rest.slice(0, openIdx).trimEnd();
  }
  return normalized.slice(0, cut).trimEnd();
}

function stripBoundaryHtmlComments(body: string): string {
  const { bodyAfterHeader } = scanLeadingHtmlCommentHeader(body);
  return stripTrailingHtmlComments(bodyAfterHeader);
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

interface FenceState {
  char: '`' | '~';
  length: number;
  maxCloseIndent: number;
  containerIndent: number;
  openerIndent: number;
  endOnContainerExit: boolean;
}

function listItemContentIndent(line: string): number | null {
  const match = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)(.*)$/.exec(line);
  if (!match) return null;
  const [, lead, marker, gap, rest] = match;
  const leadCols = indentColumns(lead!);
  const gapCols = [...gap!].reduce(
    (cols, ch) =>
      cols + (ch === '\t' ? 4 - ((leadCols + marker!.length + cols) % 4) : 1),
    0,
  );
  const spacing = gapCols > 4 || rest!.trim() === '' ? 1 : gapCols;
  return leadCols + marker!.length + spacing;
}

function updateFenceState(
  line: string,
  current: FenceState | null,
  listIndent: number | null,
): { next: FenceState | null; isFenceLine: boolean } {
  const trimmed = line.trimStart();
  const indent = indentColumns(line);
  if (current) {
    // An open fence always closes on its closer: test the closer before the
    // indented-code rejection so list-nested fences with column-0 bodies end.
    const closePattern = current.char === '`' ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
    if (closePattern.test(trimmed) && indent <= current.maxCloseIndent) {
      const count = trimmed.trimEnd().length;
      if (count >= current.length) {
        return { next: null, isFenceLine: true };
      }
    }
    return { next: current, isFenceLine: false };
  }
  const maxOpenIndent = (listIndent ?? 0) + 3;
  if (indent > maxOpenIndent) {
    return { next: null, isFenceLine: false };
  }
  const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
  if (openMatch) {
    const token = openMatch[1]!;
    const char = token[0] as '`' | '~';
    // Backtick info strings cannot contain backticks in CommonMark.
    if (char === '`' && trimmed.slice(token.length).includes('`')) {
      return { next: null, isFenceLine: false };
    }
    return {
      next: {
        char,
        length: token.length,
        maxCloseIndent: (listIndent ?? 0) + 3,
        containerIndent: listIndent ?? 0,
        openerIndent: indent,
        endOnContainerExit: listIndent !== null,
      },
      isFenceLine: true,
    };
  }
  return { next: null, isFenceLine: false };
}

function collectNonCodeLines(markdown: string): string[] {
  return maskForStructure(normalizeNewlines(markdown))
    .split('\n')
    .filter((line) => line.trim().length > 0);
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

interface DetailsBlock {
  summary: string;
  body: string;
}

/**
 * Masks fenced code, indented code (4+ columns outside list continuations),
 * blockquotes, inline code spans (including spans that cross lines) and HTML
 * comments to spaces while preserving every offset and newline, so structural
 * scanners run over the masked projection while content is sliced from the
 * original text. With `keepComments`, HTML comments survive the mask so
 * trailing machine markers can still be located outside code regions.
 */
function findBacktickRunCloser(
  line: string,
  start: number,
  length: number,
): number {
  let i = start;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let end = i;
    while (end < line.length && line[end] === '`') end += 1;
    if (end - i === length) return i;
    i = end;
  }
  return -1;
}

function isEscapedByBackslash(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function isListContainerExitLine(line: string): boolean {
  const trimmed = line.trimStart();
  return (
    listItemContentIndent(line) !== null ||
    /^#{1,6}(?:\s|$)/.test(trimmed) ||
    /^(?:`{3,}|~{3,})/.test(trimmed)
  );
}

/**
 * Block starts that interrupt an open paragraph (heading, fenced code,
 * blockquote, HTML comment, list item). A backtick on such a line cannot
 * close a code span opened in the previous paragraph.
 */
function isParagraphInterruptingLine(line: string): boolean {
  if (indentColumns(line) > 3) return false;
  const trimmed = line.trimStart();
  if (/^#{1,6}(?:\s|$)/.test(trimmed)) return true;
  const fence = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
  if (fence) {
    if (fence[1]![0] !== '`' || !fence[2]!.includes('`')) return true;
  }
  if (trimmed.startsWith('>')) return true;
  if (trimmed.startsWith('<!--')) return true;
  if (/^<\?/.test(trimmed)) return true;
  if (/^<![A-Z]/.test(trimmed)) return true;
  if (
    /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  const list = /^([ \t]*)([-*+]|\d+[.)])([ \t]+)(.*)$/.exec(line);
  if (list) {
    const marker = list[2]!;
    if (!/^\d/.test(marker) || marker === '1.' || marker === '1)') return true;
  }
  return false;
}

function maskForStructure(
  raw: string,
  keepComments = false,
  maskInlineCode = true,
): string {
  const lines = raw.split('\n');
  const out: string[] = [];
  let fence: FenceState | null = null;
  let inComment = false;
  let openTicks: string | null = null;
  const listIndents: number[] = [];
  let listIndent: number | null = null;
  let listLoose = false;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!;
    // While a comment or a cross-line code span is open, its closing token may
    // sit on an indented / quoted / fence-looking line; only the char loop may
    // decide where it ends, so whole-line masks must not preempt it.
    if (!inComment && !openTicks) {
      if (fence && line.trim() === '' && fence.containerIndent > 0) {
        listLoose = true;
      }
      const lineIndent = indentColumns(line);
      if (
        fence?.endOnContainerExit &&
        line.trim() !== '' &&
        lineIndent < fence.containerIndent
      ) {
        fence = null;
        while (
          listIndents.length > 0 &&
          listIndents[listIndents.length - 1]! > lineIndent
        ) {
          listIndents.pop();
        }
        if (listIndents.length === 0) {
          listIndent = null;
          listLoose = false;
        } else {
          listIndent = listIndents[listIndents.length - 1]!;
        }
      }
      if (!fence) {
        const contentIndent = listItemContentIndent(line);
        if (
          contentIndent !== null &&
          (lineIndent < 4 || listIndents.length > 0)
        ) {
          while (
            listIndents.length > 0 &&
            listIndents[listIndents.length - 1]! > contentIndent
          ) {
            listIndents.pop();
          }
          if (
            listIndents.length === 0 ||
            listIndents[listIndents.length - 1]! < contentIndent
          ) {
            listIndents.push(contentIndent);
          }
          listIndent = contentIndent;
          listLoose = false;
        } else if (line.trim() === '') {
          if (listIndents.length > 0) listLoose = true;
        } else if (listIndents.length > 0) {
          if (listLoose || isListContainerExitLine(line)) {
            while (
              listIndents.length > 0 &&
              listIndents[listIndents.length - 1]! > lineIndent
            ) {
              listIndents.pop();
            }
            if (listIndents.length === 0) {
              listIndent = null;
              listLoose = false;
            } else {
              listIndent = listIndents[listIndents.length - 1]!;
            }
          }
        }
      }
      const { next, isFenceLine } = updateFenceState(line, fence, listIndent);
      if (isFenceLine) {
        fence = next;
        out.push(' '.repeat(line.length));
        continue;
      }
      if (fence) {
        out.push(' '.repeat(line.length));
        continue;
      }
      if (
        (listIndent === null && lineIndent >= 4) ||
        (listIndent !== null && listLoose && lineIndent >= listIndent + 4)
      ) {
        out.push(' '.repeat(line.length));
        continue;
      }
      if (line.trimStart().startsWith('>')) {
        out.push(' '.repeat(line.length));
        continue;
      }
    }
    let masked = '';
    let pos = 0;
    while (pos < line.length) {
      if (inComment) {
        const close = line.indexOf('-->', pos);
        if (close === -1) {
          masked += ' '.repeat(line.length - pos);
          pos = line.length;
        } else {
          masked += keepComments
            ? line.slice(pos, close + 3)
            : ' '.repeat(close + 3 - pos);
          pos = close + 3;
          inComment = false;
        }
        continue;
      }
      if (maskInlineCode && openTicks) {
        const idx = findBacktickRunCloser(line, pos, openTicks.length);
        if (idx === -1) {
          masked += ' '.repeat(line.length - pos);
          pos = line.length;
          continue;
        }
        const after = idx + openTicks.length;
        masked += ' '.repeat(after - pos);
        pos = after;
        openTicks = null;
        continue;
      }
      if (maskInlineCode && line[pos] === '`') {
        if (isEscapedByBackslash(line, pos)) {
          masked += line[pos];
          pos += 1;
          continue;
        }
        let end = pos;
        while (end < line.length && line[end] === '`') end += 1;
        const ticks = line.slice(pos, end);
        const idx = findBacktickRunCloser(line, end, ticks.length);
        if (idx !== -1) {
          masked += ' '.repeat(idx + ticks.length - pos);
          pos = idx + ticks.length;
          continue;
        }
        let closerAhead = false;
        for (let j = lineIdx + 1; j < lines.length; j += 1) {
          const next = lines[j]!;
          if (next.trim() === '' || isParagraphInterruptingLine(next)) break;
          if (findBacktickRunCloser(next, 0, ticks.length) !== -1) {
            closerAhead = true;
            break;
          }
        }
        if (!closerAhead) {
          masked += ticks;
          pos = end;
          continue;
        }
        openTicks = ticks;
        masked += ' '.repeat(line.length - pos);
        pos = line.length;
        continue;
      }
      if (line.startsWith('<!--', pos)) {
        if (keepComments) {
          const close = line.indexOf('-->', pos + 4);
          if (close === -1) {
            masked += line.slice(pos);
            pos = line.length;
            inComment = true;
          } else {
            masked += line.slice(pos, close + 3);
            pos = close + 3;
          }
        } else {
          masked += '    ';
          pos += 4;
          inComment = true;
        }
        continue;
      }
      masked += line[pos];
      pos += 1;
    }
    out.push(masked);
  }
  return out.join('\n');
}

interface FoldRange {
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
}

/**
 * Character-level fold tokenizer over the masked projection: handles folds
 * that share a line, list-indented folds, nesting, stray closers and unclosed
 * folds uniformly, because structure is read from tag tokens rather than
 * inferred from line shapes.
 */
function isFoldTagAtStructureBoundary(
  line: string,
  start: number,
  end: number,
  isClose: boolean,
  lineHasOpenFold: boolean,
): boolean {
  let backslashes = 0;
  for (let i = start - 1; i >= 0 && line[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  if (backslashes % 2 === 1) return false;
  const foldTagRe = /<details\b[^>]*>|<\/details>/gi;
  const prefix = line.slice(0, start).replace(foldTagRe, '').trim();
  if (prefix === '') return true;
  if (!isClose || !lineHasOpenFold) return false;
  return true;
}

function findFoldRanges(masked: string): FoldRange[] {
  const ranges: FoldRange[] = [];
  const stack: Array<{ openStart: number; openEnd: number }> = [];
  const re = /<details\b[^>]*>|<\/details>/gi;
  let m: RegExpExecArray | null;
  let currentLineStart = -1;
  let lineOpenCount = 0;
  while ((m = re.exec(masked))) {
    const lineStart = masked.lastIndexOf('\n', m.index - 1) + 1;
    let lineEnd = masked.indexOf('\n', m.index);
    if (lineEnd === -1) lineEnd = masked.length;
    if (lineStart !== currentLineStart) {
      currentLineStart = lineStart;
      lineOpenCount = 0;
    }
    const isClose = m[0][1] === '/';
    if (
      !isFoldTagAtStructureBoundary(
        masked.slice(lineStart, lineEnd),
        m.index - lineStart,
        m.index - lineStart + m[0].length,
        isClose,
        lineOpenCount > 0,
      )
    ) {
      continue;
    }
    if (isClose) {
      if (lineOpenCount > 0) lineOpenCount -= 1;
      const open = stack.pop();
      if (open) {
        ranges.push({
          ...open,
          closeStart: m.index,
          closeEnd: m.index + m[0].length,
        });
      }
    } else {
      lineOpenCount += 1;
      stack.push({ openStart: m.index, openEnd: m.index + m[0].length });
    }
  }
  return ranges;
}

interface FoldSpan {
  openStart: number;
  openEnd: number;
  closeStart: number | null;
  closeEnd: number | null;
}

/**
 * Like findFoldRanges, but also reports unclosed `<details>` opens so
 * callers can reason about headings that live inside malformed folds.
 */
function findFoldSpans(masked: string): FoldSpan[] {
  const spans: FoldSpan[] = [];
  const stack: Array<{ openStart: number; openEnd: number }> = [];
  const re = /<details\b[^>]*>|<\/details>/gi;
  let m: RegExpExecArray | null;
  let currentLineStart = -1;
  let lineOpenCount = 0;
  while ((m = re.exec(masked))) {
    const lineStart = masked.lastIndexOf('\n', m.index - 1) + 1;
    let lineEnd = masked.indexOf('\n', m.index);
    if (lineEnd === -1) lineEnd = masked.length;
    if (lineStart !== currentLineStart) {
      currentLineStart = lineStart;
      lineOpenCount = 0;
    }
    const isClose = m[0][1] === '/';
    if (
      !isFoldTagAtStructureBoundary(
        masked.slice(lineStart, lineEnd),
        m.index - lineStart,
        m.index - lineStart + m[0].length,
        isClose,
        lineOpenCount > 0,
      )
    ) {
      continue;
    }
    if (isClose) {
      if (lineOpenCount > 0) lineOpenCount -= 1;
      const open = stack.pop();
      if (open) {
        spans.push({
          openStart: open.openStart,
          openEnd: open.openEnd,
          closeStart: m.index,
          closeEnd: m.index + m[0].length,
        });
      }
    } else {
      lineOpenCount += 1;
      stack.push({ openStart: m.index, openEnd: m.index + m[0].length });
    }
  }
  for (const open of stack) {
    spans.push({
      openStart: open.openStart,
      openEnd: open.openEnd,
      closeStart: null,
      closeEnd: null,
    });
  }
  return spans;
}

function topLevelFolds(ranges: readonly FoldRange[]): FoldRange[] {
  return ranges
    .filter(
      (c) =>
        !ranges.some(
          (o) =>
            o !== c &&
            o.openStart <= c.openStart &&
            o.closeEnd >= c.closeEnd &&
            (o.openStart < c.openStart || o.closeEnd > c.closeEnd),
        ),
    )
    .sort((a, b) => a.openStart - b.openStart);
}

function detailsBlockFromInner(inner: string): DetailsBlock | null {
  const summaryMatch = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(inner);
  if (!summaryMatch) return null;
  const summary = summaryMatch[1]!.replace(/<[^>]+>/g, '').trim();
  const body = inner.slice(summaryMatch.index + summaryMatch[0].length).trim();
  return { summary, body };
}

function extractTopLevelDetailsBlocks(markdown: string): DetailsBlock[] {
  const raw = normalizeNewlines(markdown);
  const folds = topLevelFolds(findFoldRanges(maskForStructure(raw)));
  const blocks: DetailsBlock[] = [];
  for (const f of folds) {
    const block = detailsBlockFromInner(raw.slice(f.openEnd, f.closeStart));
    if (block) blocks.push(block);
  }
  return blocks;
}

function stripDetailsBlocks(
  markdown: string,
  predicate?: (block: DetailsBlock) => boolean,
): string {
  const raw = normalizeNewlines(markdown);
  const folds = topLevelFolds(findFoldRanges(maskForStructure(raw)));
  if (folds.length === 0) return raw.trim();
  const parts: string[] = [];
  let cursor = 0;
  for (const f of folds) {
    const block = detailsBlockFromInner(raw.slice(f.openEnd, f.closeStart));
    if (!predicate || (block !== null && predicate(block))) {
      parts.push(raw.slice(cursor, f.openStart));
      cursor = f.closeEnd;
    }
  }
  parts.push(raw.slice(cursor));
  return parts.join('').trim();
}

function headingTitleOfLine(
  line: string,
): { level: number; title: string } | null {
  const match = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line);
  if (!match) return null;
  return {
    level: match[1]!.length,
    title: match[2]!.replace(/[ \t]+#+[ \t]*$/, '').trim(),
  };
}

/**
 * Removes Chinese `<details>` fold regions — closed, nested, unclosed, or
 * summary-less folds whose body contains a `发现` heading — from a findings
 * source while preserving line boundaries, and separates standalone
 * closing tags so remaining Markdown headings stay parseable. Malformed
 * folds would otherwise be lexed as one raw HTML block and hide the real
 * English `## Findings` section.
 */
function stripChineseFoldRegions(markdown: string): string {
  const raw = normalizeNewlines(markdown);
  const masked = maskForStructure(raw);
  const rawLines = raw.split('\n');
  const maskedLines = masked.split('\n');
  if (rawLines.length === 0) return raw;
  const lineStarts: number[] = [];
  let off = 0;
  for (const l of rawLines) {
    lineStarts.push(off);
    off += l.length + 1;
  }
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const removeLine = new Array<boolean>(rawLines.length).fill(false);
  for (const span of findFoldSpans(masked)) {
    const openLine = lineOf(span.openStart);
    let inner: string;
    let endLine: number;
    if (span.closeStart !== null) {
      inner = raw.slice(span.openEnd, span.closeStart);
      endLine = lineOf(span.closeStart);
    } else {
      inner = raw.slice(span.openEnd);
      const innerStart = lineOf(span.openEnd);
      let cut = rawLines.length;
      for (let i = innerStart; i < rawLines.length; i += 1) {
        const heading = headingTitleOfLine(maskedLines[i]!);
        if (heading && /^findings\b/i.test(heading.title)) {
          cut = i;
          break;
        }
      }
      endLine = cut - 1;
    }
    if (endLine < openLine) continue;
    const block = detailsBlockFromInner(inner);
    const summaryIsChinese =
      block !== null && /中文摘要|中文/.test(block.summary);
    let bodyHasChineseFindings = false;
    if (!summaryIsChinese) {
      const firstInnerLine = lineOf(span.openEnd);
      for (let i = firstInnerLine; i <= endLine; i += 1) {
        const heading = headingTitleOfLine(maskedLines[i]!);
        if (heading && /^发现/.test(heading.title)) {
          bodyHasChineseFindings = true;
          break;
        }
      }
    }
    if (summaryIsChinese || bodyHasChineseFindings) {
      for (let i = openLine; i <= endLine; i += 1) removeLine[i] = true;
    }
  }
  const out: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    if (removeLine[i]) {
      out.push('');
      continue;
    }
    const line = rawLines[i]!;
    out.push(line);
    if (/^\s*<\/details>\s*$/i.test(line)) out.push('');
  }
  return out.join('\n');
}

function extractUnclosedChineseSummary(markdown: string): string | undefined {
  const raw = normalizeNewlines(markdown);
  const masked = maskForStructure(raw);
  const unclosed = findFoldSpans(masked).filter((s) => s.closeStart === null);
  for (const span of unclosed) {
    const innerLines = raw.slice(span.openEnd).split('\n');
    let cut = innerLines.length;
    for (let i = 0; i < innerLines.length; i += 1) {
      if (/^ {0,3}#{1,6}\s+findings\b/i.test(innerLines[i]!)) {
        cut = i;
        break;
      }
    }
    const block = detailsBlockFromInner(innerLines.slice(0, cut).join('\n'));
    if (block && /中文摘要|中文/.test(block.summary) && block.body.trim()) {
      return block.body.trim();
    }
  }
  return undefined;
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

  for (const outer of blocks) {
    const nested = extractTopLevelDetailsBlocks(outer.body);
    const nestedChinese = nested.find(
      (b) => /中文摘要|中文/.test(b.summary) && b.body.trim().length > 0,
    );
    if (nestedChinese) return nestedChinese.body.trim();
  }
  return extractUnclosedChineseSummary(markdown);
}

interface MarkdownHeading {
  line: number;
  endLine: number;
  level: number;
  title: string;
}

function inlineTokenText(tok: Token): string {
  if (tok.type === 'html') return '';
  const children = (tok as { tokens?: Token[] }).tokens;
  if (Array.isArray(children) && children.length > 0) {
    return children.map(inlineTokenText).join('');
  }
  const text = (tok as { text?: unknown }).text;
  return typeof text === 'string' ? text : '';
}

/**
 * Heading structure comes from marked tokens (ATX, setext and inline-code
 * headings alike) mapped back to line numbers, with fence/comment lines
 * excluded through the code-only projection.
 */
function collectMarkdownHeadings(raw: string): Map<number, MarkdownHeading> {
  const headings = new Map<number, MarkdownHeading>();
  const codeMaskedLines = maskForStructure(raw, false, false).split('\n');
  const lineStarts: number[] = [0];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\n') lineStarts.push(i + 1);
  }
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  let offset = 0;
  for (const tok of Lexer.lex(raw) as Token[]) {
    const rawTok = tok.raw ?? '';
    if (tok.type === 'heading' && rawTok) {
      const heading = tok as Tokens.Heading;
      const line = lineOf(offset);
      if (codeMaskedLines[line]?.trim()) {
        const content = rawTok.replace(/\n+$/, '');
        const endLine = lineOf(offset + Math.max(0, content.length - 1));
        const title = (
          Array.isArray(heading.tokens) && heading.tokens.length > 0
            ? heading.tokens.map(inlineTokenText).join('')
            : (heading.text ?? '')
        )
          .replace(/^`+|`+$/g, '')
          .trim();
        headings.set(line, { line, endLine, level: heading.depth, title });
      }
    }
    offset += rawTok.length;
  }
  return headings;
}

/**
 * Extracts a Markdown section body using marked headings for heading
 * detection and the fold tokenizer for enclosure, so headings inside folds or
 * code never terminate capture and sibling headings outside folds do.
 */
function extractMarkdownSection(
  markdown: string,
  headingPattern: RegExp,
  options?: {
    ignoreHeadingInFold?: (
      heading: MarkdownHeading,
      insideFold: boolean,
    ) => boolean;
  },
): string | undefined {
  const raw = normalizeNewlines(markdown);
  const masked = maskForStructure(raw);
  const rawLines = raw.split('\n');
  const lineStarts: number[] = [];
  let off = 0;
  for (const l of rawLines) {
    lineStarts.push(off);
    off += l.length + 1;
  }
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const folds = findFoldRanges(masked).map((f) => ({
    openLine: lineOf(f.openStart),
    closeLine: lineOf(f.closeStart),
  }));
  const allFoldSpans = findFoldSpans(masked).map((s) => ({
    openLine: lineOf(s.openStart),
    closeLine: s.closeStart === null ? null : lineOf(s.closeStart),
  }));
  const headings = collectMarkdownHeadings(raw);
  let capturingLevel: number | null = null;
  let capturingStartLine = -1;
  let enclosingEndLine: number | null = null;
  const captured: string[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    if (capturingLevel !== null && enclosingEndLine === i) break;
    const heading = headings.get(i);
    if (heading) {
      if (capturingLevel !== null) {
        const insideFold = folds.some(
          (f) =>
            f.openLine > capturingStartLine &&
            i > f.openLine &&
            i < f.closeLine,
        );
        if (!insideFold && heading.level <= capturingLevel) break;
        for (let j = i; j <= heading.endLine; j += 1) {
          captured.push(rawLines[j]!);
        }
        i = heading.endLine;
        continue;
      }
      if (headingPattern.test(heading.title)) {
        if (options?.ignoreHeadingInFold) {
          const insideAnyFold = allFoldSpans.some(
            (f) => i > f.openLine && (f.closeLine === null || i < f.closeLine),
          );
          if (options.ignoreHeadingInFold(heading, insideAnyFold)) {
            continue;
          }
        }
        capturingLevel = heading.level;
        capturingStartLine = i;
        let innerEnd: number | null = null;
        for (const f of folds) {
          if (f.openLine < i && f.closeLine > i) {
            if (innerEnd === null || f.closeLine < innerEnd)
              innerEnd = f.closeLine;
          }
        }
        enclosingEndLine = innerEnd;
        i = heading.endLine;
        continue;
      }
    }
    if (capturingLevel !== null) captured.push(rawLines[i]!);
  }

  const joined = captured.join('\n').trim();
  return joined || undefined;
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
  const withoutDetails = stripDetailsBlocks(
    stripChineseFoldRegions(bodyAfterHeader),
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
  const rawSummary = sanitizeMarkdown(
    preferredChinese !== undefined
      ? stripLeadingMetricLines(preferredChinese, capturedMetrics)
      : extractEnglishSummaryFallback(header.bodyAfterHeader),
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
  const rawFindingsCandidate = sanitizeMarkdown(findingsWithoutChineseFold);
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

function scanTrailingHtmlCommentMarkers(nonCodeText: string): string[] {
  const markers: string[] = [];
  let rest = nonCodeText.trimEnd();
  while (rest.endsWith('-->')) {
    const openIdx = rest.lastIndexOf('<!--');
    if (openIdx === -1) break;
    const innerClose = rest.indexOf('-->', openIdx + 4);
    if (innerClose !== rest.length - 3) break;
    markers.push(rest.slice(openIdx + 4, rest.length - 3).trim());
    rest = rest.slice(0, openIdx).trimEnd();
  }
  return markers;
}

export function parseThreadSeverity(
  body: string,
): GitHubPrThreadSeverity | undefined {
  const normalized = stripUnsafeControlChars(normalizeNewlines(body));
  const { markers, bodyAfterHeader } = scanLeadingHtmlCommentHeader(normalized);
  for (const marker of markers) {
    if (CRITICAL_HEADER_MARKER_RE.test(marker)) return 'critical';
    if (SUGGESTION_HEADER_MARKER_RE.test(marker)) return 'suggestion';
  }
  for (const marker of scanTrailingHtmlCommentMarkers(
    maskForStructure(bodyAfterHeader, true),
  )) {
    const trailingMatch = TRAILING_SEVERITY_MARKER_RE.exec(marker);
    if (trailingMatch) {
      return trailingMatch[1]!.toLowerCase() as GitHubPrThreadSeverity;
    }
  }
  const leadingNonCode = maskForStructure(bodyAfterHeader).slice(0, 500);
  if (CRITICAL_BODY_RE.test(leadingNonCode)) return 'critical';
  if (SUGGESTION_BODY_RE.test(leadingNonCode)) return 'suggestion';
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
