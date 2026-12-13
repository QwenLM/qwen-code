/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH = 160;
export const SESSION_PR_VERIFICATION_ASSERTION_MAX = 100_000;

export const SESSION_PR_VERIFICATION_STATUSES = [
  'running',
  'passed',
  'passed_with_findings',
  'failed',
  'inconclusive',
  'incomplete',
] as const;

export type SessionPrVerificationStatus =
  (typeof SESSION_PR_VERIFICATION_STATUSES)[number];

export const SESSION_PR_VERIFICATION_REASONS = [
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

export type SessionPrVerificationReason =
  (typeof SESSION_PR_VERIFICATION_REASONS)[number];

export interface SessionPrVerification {
  status: SessionPrVerificationStatus;
  reason?: SessionPrVerificationReason;
  headSha?: string;
  assertionsPassed?: number;
  assertionsFailed?: number;
  assertionsTotal?: number;
  updatedAt: string;
  commentId?: string;
}

export interface PrCommentInsightInput {
  id?: unknown;
  body?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

const VERIFY_MARKER = 'qwen-triage:verify';
const VERIFY_RUNNING_MARKER = 'qwen-triage:verify-state=running';
const VERIFY_FLAKY_MARKER = 'qwen-triage:verify-flaky';
const VERIFY_HEAD_PATTERN = /^qwen-triage:verify-head=([0-9a-fA-F]{40})$/;
const VERIFY_VERDICT_PATTERN =
  /^qwen-triage:verify-verdict=([a-z_]+):([a-z_]+)$/;
const VERIFY_HEADLINE_PATTERN = /^\*\*Sandboxed verification:\s*([^*]+?)\*\*/;
const VERIFY_ASSERTIONS_PATTERN =
  /^Scripted assertions:\s*(\d+)\s+passed\s*·\s*(\d+)\s+failed\s*·\s*(\d+)\s+total$/;

const NON_RUNNING_STATUS_SET: ReadonlySet<string> = new Set(
  SESSION_PR_VERIFICATION_STATUSES.filter((status) => status !== 'running'),
);
const VERIFICATION_REASON_SET: ReadonlySet<string> = new Set(
  SESSION_PR_VERIFICATION_REASONS,
);

const HTML_TAG_RE =
  /<\/?(?:details|summary|p|div|span|a|b|strong|i|em|code|pre|sub|sup|img|hr|table|thead|tbody|tr|th|td|ul|ol|li|h[1-6]|blockquote)\b[^>]*>/gi;
const BR_TAG_RE = /<br\s*\/?>/gi;
const FENCE_LINE_RE = /^(?:`{3,}|~{3,})/;
const DIVIDER_LINE_RE = /^[-=*_~|:\s]+$/;
const LINK_DEF_RE = /^\[[^\]]+\]:\s*\S+/;
const LINE_PREFIX_RE =
  /^(?:>+\s*|#{1,6}\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/;
const DETAILS_TAG_RE = /<\/?details\b[^>]*>/gi;
const SUMMARY_TAG_RE = /<\/?summary\b[^>]*>/gi;
const ITALIC_UNDERSCORE_RE =
  /(^|[\s([{"'])_([^_\s](?:[^_]*[^_\s])?)_(?=$|[\s)\]}'".,;:!?])/g;
const ITALIC_ASTERISK_RE =
  /(^|[\s([{"'])\*([^*\s](?:[^*]*[^*\s])?)\*(?=$|[\s)\]}'".,;:!?])/g;
const BOLD_ASTERISK_RE = /\*{2,3}([^*]+?)\*{2,3}/g;
const BOLD_UNDERSCORE_RE =
  /(^|[\s([{"'])_{2,3}([^_\s](?:[^_]*[^_\s])?)_{2,3}(?=$|[\s)\]}'".,;:!?])/g;
const STRIKETHROUGH_RE = /~~([^~]+?)~~/g;
const INLINE_CODE_RE = /`+([^`\n]+?)`+/g;

function isControlOrBidiCodePoint(code: number): boolean {
  // C0/C1 control characters, bidi overrides/isolates, zero-width marks, BOM,
  // and lone surrogates that could reorder, hide, or corrupt rendered UI text.
  if (code <= 31 || (code >= 127 && code <= 159)) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  if (code === 0xfeff) return true;
  return code >= 0xd800 && code <= 0xdfff;
}

export function hasControlOrBidiCharacter(value: string): boolean {
  for (const ch of value) {
    if (isControlOrBidiCodePoint(ch.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

/**
 * Render-safe bounded text for persisted PR activity: strips the characters
 * that could reorder or hide what a UI renders, trims, and cuts at
 * `maxLength` UTF-16 units (what the sidecar validators measure) without
 * splitting a code point.
 */
export function sanitizeBoundedText(raw: string, maxLength: number): string {
  const joined = Array.from(raw)
    .filter((ch) => !isControlOrBidiCodePoint(ch.codePointAt(0) ?? 0))
    .join('')
    .trim();
  // Cutting at a unit offset can split an astral character and persist a
  // lone surrogate. Stop at the last whole code point that still fits.
  let units = 0;
  let end = 0;
  for (const ch of joined) {
    if (units + ch.length > maxLength) {
      break;
    }
    units += ch.length;
    end += ch.length;
  }
  return joined.slice(0, end);
}

function hasControlChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function isValidTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

function stripHtmlComments(raw: string): string {
  let out = '';
  let cursor = 0;
  while (cursor < raw.length) {
    const start = raw.indexOf('<!--', cursor);
    if (start === -1) {
      out += raw.slice(cursor);
      break;
    }
    out += raw.slice(cursor, start);
    const end = raw.indexOf('-->', start + 4);
    if (end === -1) {
      break;
    }
    cursor = end + 3;
  }
  return out;
}

function stripDetailsBlocks(raw: string): string {
  const tagRe = /<(\/?)details\b[^>]*>/gi;
  let out = '';
  let cursor = 0;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(raw)) !== null) {
    const isClose = match[1] === '/';
    if (!isClose) {
      if (depth === 0) {
        out += raw.slice(cursor, match.index);
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0) {
        cursor = tagRe.lastIndex;
      }
    }
  }
  if (depth === 0) {
    out += raw.slice(cursor);
  }
  return out;
}

function findMatchingBracket(line: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < line.length; i += 1) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (line[i] === '[') depth += 1;
    else if (line[i] === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function unwrapMarkdownLinksAndImages(line: string, depth = 0): string {
  if (depth > 4) return line;
  let out = '';
  let i = 0;
  while (i < line.length) {
    const isImage = line[i] === '!' && line[i + 1] === '[';
    const bracketStart = isImage ? i + 1 : line[i] === '[' ? i : -1;
    if (bracketStart === -1) {
      out += line[i];
      i += 1;
      continue;
    }
    const bracketEnd = findMatchingBracket(line, bracketStart);
    if (bracketEnd === -1) {
      out += line[i];
      i += 1;
      continue;
    }
    const nextChar = line[bracketEnd + 1];
    if (nextChar === '(') {
      let parenDepth = 1;
      let j = bracketEnd + 2;
      while (j < line.length && parenDepth > 0) {
        if (line[j] === '\\' && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (line[j] === '(') parenDepth += 1;
        else if (line[j] === ')') parenDepth -= 1;
        j += 1;
      }
      if (parenDepth === 0) {
        const label = line.slice(bracketStart + 1, bracketEnd);
        out += unwrapMarkdownLinksAndImages(label, depth + 1);
        i = j;
        continue;
      }
    } else if (nextChar === '[') {
      const refEnd = line.indexOf(']', bracketEnd + 2);
      if (refEnd !== -1) {
        const label = line.slice(bracketStart + 1, bracketEnd);
        out += unwrapMarkdownLinksAndImages(label, depth + 1);
        i = refEnd + 1;
        continue;
      }
    }
    out += line[i];
    i += 1;
  }
  return out;
}

function cleanExcerptLine(rawLine: string): string {
  let line = rawLine.replace(BR_TAG_RE, ' ').replace(HTML_TAG_RE, '');
  line = line.trim();
  if (
    line.length === 0 ||
    FENCE_LINE_RE.test(line) ||
    DIVIDER_LINE_RE.test(line) ||
    LINK_DEF_RE.test(line)
  ) {
    return '';
  }
  let prev = '';
  while (prev !== line) {
    prev = line;
    line = line.replace(LINE_PREFIX_RE, '').trim();
  }
  line = unwrapMarkdownLinksAndImages(line);
  line = line
    .replace(INLINE_CODE_RE, '$1')
    .replace(BOLD_ASTERISK_RE, '$1')
    .replace(BOLD_UNDERSCORE_RE, '$1$2')
    .replace(STRIKETHROUGH_RE, '$1')
    .replace(ITALIC_ASTERISK_RE, '$1$2')
    .replace(ITALIC_UNDERSCORE_RE, '$1$2')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (line.length === 0 || DIVIDER_LINE_RE.test(line)) {
    return '';
  }
  return sanitizeBoundedText(
    line,
    SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH,
  ).trim();
}

function pickFirstMeaningfulLine(text: string): string | undefined {
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = cleanExcerptLine(rawLine);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return undefined;
}

/**
 * Extracts a single-line, plain-text, bounded excerpt from a GitHub comment
 * body: strips HTML comments, collapsed `<details>` sections (falling back to
 * `<summary>` text when a comment has no body outside `<details>`), and
 * Markdown link/formatting noise, then sanitizes and truncates at 160 UTF-16
 * units without splitting astral code points.
 */
export function extractCommentExcerpt(rawBody: string): string | undefined {
  if (typeof rawBody !== 'string' || rawBody.trim().length === 0) {
    return undefined;
  }
  const withoutComments = stripHtmlComments(rawBody);
  const withoutDetails = stripDetailsBlocks(withoutComments);
  const primary = pickFirstMeaningfulLine(withoutDetails);
  if (primary !== undefined) {
    return primary;
  }
  const fallback = withoutComments
    .replace(DETAILS_TAG_RE, '\n')
    .replace(SUMMARY_TAG_RE, '\n');
  return pickFirstMeaningfulLine(fallback);
}

function extractLeadingHeader(body: string): {
  markers: string[];
  bodyAfterHeader: string;
} {
  const markers: string[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    const newlineIndex = body.indexOf('\n', cursor);
    const lineEnd = newlineIndex === -1 ? body.length : newlineIndex;
    const rawLine = body.slice(cursor, lineEnd);
    const trimmed = rawLine.replace(/\r$/, '').trim();
    if (
      trimmed.startsWith('<!--') &&
      trimmed.endsWith('-->') &&
      trimmed.indexOf('-->') === trimmed.length - 3
    ) {
      markers.push(trimmed.slice(4, -3).trim());
      cursor = newlineIndex === -1 ? body.length : newlineIndex + 1;
      continue;
    }
    break;
  }
  return {
    markers,
    bodyAfterHeader: body.slice(cursor),
  };
}

function parseHeadlineFallback(bodyAfterHeader: string):
  | {
      status: Exclude<SessionPrVerificationStatus, 'running'>;
      reason?: SessionPrVerificationReason;
    }
  | undefined {
  let firstLine = '';
  for (const rawLine of bodyAfterHeader.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      firstLine = trimmed;
      break;
    }
  }
  const match = VERIFY_HEADLINE_PATTERN.exec(firstLine);
  if (!match) return undefined;
  const content = match[1].trim();
  const lower = content.toLowerCase();

  if (content.startsWith('✅ passed with findings')) {
    return { status: 'passed_with_findings', reason: 'findings' };
  }
  if (content.startsWith('✅ passed')) {
    return {
      status: 'passed',
      ...(lower.includes('merge-ready') ? { reason: 'merge_ready' } : {}),
    };
  }
  if (content.startsWith('❌ not passed')) {
    if (
      lower.includes('flakiness gate') ||
      lower.includes('non-deterministic')
    ) {
      return { status: 'failed', reason: 'flaky' };
    }
    if (lower.includes('could not be built')) {
      return { status: 'failed', reason: 'build_failed' };
    }
    if (lower.includes('blocked')) {
      return { status: 'failed', reason: 'blocked' };
    }
    if (lower.includes('findings')) {
      return { status: 'failed', reason: 'findings' };
    }
    return { status: 'failed' };
  }
  if (content.startsWith('⚠️ inconclusive')) {
    return { status: 'inconclusive', reason: 'inconclusive' };
  }
  if (content.startsWith('⚠️ incomplete')) {
    if (lower.includes('cancelled')) {
      return { status: 'incomplete', reason: 'cancelled' };
    }
    if (lower.includes('timed out')) {
      return { status: 'incomplete', reason: 'timeout' };
    }
    if (
      lower.includes('infrastructure failure') ||
      lower.includes('infra-error')
    ) {
      return { status: 'incomplete', reason: 'infra_error' };
    }
    if (lower.includes('results unavailable')) {
      return { status: 'incomplete', reason: 'unavailable' };
    }
    return { status: 'incomplete' };
  }
  if (content.startsWith('⚠️ not run')) {
    return { status: 'incomplete', reason: 'skipped' };
  }
  return undefined;
}

function parseAssertionsFromTrustedHeader(bodyAfterHeader: string):
  | {
      assertionsPassed: number;
      assertionsFailed: number;
      assertionsTotal: number;
    }
  | undefined {
  const lines = bodyAfterHeader.split(/\r?\n/);
  const limit = Math.min(lines.length, 20);
  for (let i = 0; i < limit; i += 1) {
    const trimmed = lines[i]!.trim();
    if (
      trimmed === '---' ||
      trimmed.toLowerCase().startsWith('<details') ||
      FENCE_LINE_RE.test(trimmed)
    ) {
      break;
    }
    const match = VERIFY_ASSERTIONS_PATTERN.exec(trimmed);
    if (!match) continue;
    const passed = Number.parseInt(match[1], 10);
    const failed = Number.parseInt(match[2], 10);
    const total = Number.parseInt(match[3], 10);
    if (
      !Number.isSafeInteger(passed) ||
      !Number.isSafeInteger(failed) ||
      !Number.isSafeInteger(total) ||
      passed < 0 ||
      failed < 0 ||
      total < 0 ||
      passed > SESSION_PR_VERIFICATION_ASSERTION_MAX ||
      failed > SESSION_PR_VERIFICATION_ASSERTION_MAX ||
      total > SESSION_PR_VERIFICATION_ASSERTION_MAX ||
      passed + failed !== total
    ) {
      return undefined;
    }
    return {
      assertionsPassed: passed,
      assertionsFailed: failed,
      assertionsTotal: total,
    };
  }
  return undefined;
}

/**
 * Scans a chronological window of PR issue comments in reverse (newest first)
 * for a `<!-- qwen-triage:verify -->` header and returns a closed-enum
 * sandboxed verification summary. Markers are read exclusively from the
 * contiguous line-0 HTML comment header so quoted text, code fences, and
 * embedded report bodies cannot forge verdicts.
 */
export function parseSandboxedVerificationFromComments(
  comments: readonly PrCommentInsightInput[],
): SessionPrVerification | undefined {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const comment = comments[i];
    if (!comment || typeof comment.body !== 'string') continue;

    const { markers, bodyAfterHeader } = extractLeadingHeader(comment.body);
    if (!markers.includes(VERIFY_MARKER)) continue;

    const updatedAt = isValidTimestamp(comment.updatedAt)
      ? comment.updatedAt
      : isValidTimestamp(comment.createdAt)
        ? comment.createdAt
        : undefined;
    if (!updatedAt) continue;

    const commentId =
      typeof comment.id === 'string' &&
      comment.id.length > 0 &&
      comment.id.length <= 256 &&
      !hasControlChar(comment.id)
        ? comment.id
        : undefined;

    let headSha: string | undefined;
    let isRunning = false;
    let isFlaky = false;
    let markerVerdict:
      | {
          status: Exclude<SessionPrVerificationStatus, 'running'>;
          reason: SessionPrVerificationReason;
        }
      | undefined;

    for (const marker of markers) {
      if (marker === VERIFY_RUNNING_MARKER) {
        isRunning = true;
        continue;
      }
      if (marker === VERIFY_FLAKY_MARKER) {
        isFlaky = true;
        continue;
      }
      const headMatch = VERIFY_HEAD_PATTERN.exec(marker);
      if (headMatch) {
        headSha = headMatch[1].toLowerCase();
        continue;
      }
      const verdictMatch = VERIFY_VERDICT_PATTERN.exec(marker);
      if (
        verdictMatch &&
        NON_RUNNING_STATUS_SET.has(verdictMatch[1]) &&
        VERIFICATION_REASON_SET.has(verdictMatch[2])
      ) {
        markerVerdict = {
          status: verdictMatch[1] as Exclude<
            SessionPrVerificationStatus,
            'running'
          >,
          reason: verdictMatch[2] as SessionPrVerificationReason,
        };
      }
    }

    let status: SessionPrVerificationStatus | undefined;
    let reason: SessionPrVerificationReason | undefined;
    if (isRunning) {
      status = 'running';
    } else if (isFlaky) {
      // The flakiness gate has one-way demotion authority over any verdict.
      status = 'failed';
      reason = 'flaky';
    } else if (markerVerdict) {
      status = markerVerdict.status;
      reason = markerVerdict.reason;
    } else {
      const fallback = parseHeadlineFallback(bodyAfterHeader);
      if (fallback) {
        status = fallback.status;
        reason = fallback.reason;
      }
    }

    if (!status) continue;

    const assertions =
      status === 'running'
        ? undefined
        : parseAssertionsFromTrustedHeader(bodyAfterHeader);

    return {
      status,
      ...(reason ? { reason } : {}),
      ...(headSha ? { headSha } : {}),
      ...(assertions ?? {}),
      updatedAt,
      ...(commentId ? { commentId } : {}),
    };
  }
  return undefined;
}
