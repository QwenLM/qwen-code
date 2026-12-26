/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const PR_CHAT_EXCERPT_MAX_CHARS = 1200;

export type PrChatCommentKind =
  | 'pr_body'
  | 'issue_comment'
  | 'review'
  | 'review_thread';

export interface PrCommentChatInput {
  prNumber: number;
  prUrl?: string;
  author: string;
  kind?: PrChatCommentKind;
  state?: string;
  path?: string;
  line?: number | null;
  commentUrl?: string;
  body: string;
}

export interface PrAutomationReportChatInput {
  prNumber: number;
  prUrl?: string;
  name: string;
  status: string;
  verdict?: string | null;
  summary?: string | null;
  headSha?: string | null;
  isStale?: boolean;
  url?: string | null;
}

export interface PrFileChatInput {
  prNumber: number;
  path: string;
  additions?: number;
  deletions?: number;
  prUrl?: string;
}

const COMMENT_KIND_LABELS: Record<PrChatCommentKind, string> = {
  pr_body: 'Description',
  issue_comment: 'Comment',
  review: 'Review',
  review_thread: 'Review',
};

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      out += value[i];
    }
  }
  return out;
}

function sanitizeSingleLine(value: string | null | undefined): string {
  if (!value) return '';
  return stripControlChars(value.replace(/[\r\n\t]+/g, ' '))
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sanitizeSafeHttpUrl(
  value: string | null | undefined,
): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    if (parsed.username || parsed.password) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function formatInlineCode(value: string): string {
  const clean = sanitizeSingleLine(value);
  if (!clean.includes('`')) return `\`${clean}\``;
  const longestRun = Math.max(
    ...[...clean.matchAll(/`+/g)].map((match) => match[0].length),
  );
  const fence = '`'.repeat(longestRun + 1);
  const needsSpace = clean.startsWith('`') || clean.endsWith('`');
  return needsSpace ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

function truncateExcerpt(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized || normalized.length <= maxChars) return normalized;
  let cut = Math.max(0, maxChars - 1);
  if (cut > 0) {
    const lastCode = normalized.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${normalized.slice(0, cut).trimEnd()}…`;
}

function toBlockquote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

function formatAuthorHandle(author: string): string {
  const clean = sanitizeSingleLine(author).replace(/^@+/, '');
  return clean ? `@${clean}` : '';
}

export function formatPrCommentForChat(input: PrCommentChatInput): string {
  const author = formatAuthorHandle(input.author);
  const metaParts: string[] = [];

  if (input.kind) {
    metaParts.push(COMMENT_KIND_LABELS[input.kind]);
  }
  const cleanState = sanitizeSingleLine(input.state);
  if (cleanState) {
    metaParts.push(cleanState);
  }
  const cleanPath = sanitizeSingleLine(input.path);
  if (cleanPath) {
    const hasLine =
      typeof input.line === 'number' &&
      Number.isSafeInteger(input.line) &&
      input.line > 0;
    metaParts.push(hasLine ? `${cleanPath}:${input.line}` : cleanPath);
  }

  let header = `PR #${input.prNumber}`;
  if (author) {
    header += ` — ${author}`;
  }
  if (metaParts.length > 0) {
    header += ` (${metaParts.join(' · ')})`;
  }
  const link =
    sanitizeSafeHttpUrl(input.commentUrl) ?? sanitizeSafeHttpUrl(input.prUrl);
  if (link) {
    header += ` — ${link}`;
  }

  const excerpt = truncateExcerpt(input.body, PR_CHAT_EXCERPT_MAX_CHARS);
  if (!excerpt) {
    return `${header}\n\n`;
  }
  return `${header}\n${toBlockquote(excerpt)}\n\n`;
}

export function formatPrAutomationReportForChat(
  input: PrAutomationReportChatInput,
): string {
  const cleanName = sanitizeSingleLine(input.name) || 'Automation report';
  const cleanStatus = sanitizeSingleLine(input.status);
  const cleanVerdict = sanitizeSingleLine(input.verdict);
  const cleanSha = sanitizeSingleLine(input.headSha);

  const metaParts: string[] = [];
  if (cleanStatus) {
    metaParts.push(cleanStatus);
  }
  if (
    cleanVerdict &&
    cleanVerdict.toLowerCase() !== cleanStatus.toLowerCase()
  ) {
    metaParts.push(cleanVerdict);
  }
  if (cleanSha) {
    metaParts.push(cleanSha.slice(0, 7));
  }
  if (input.isStale) {
    metaParts.push('stale');
  }

  let header = `PR #${input.prNumber} — ${cleanName}`;
  if (metaParts.length > 0) {
    header += ` (${metaParts.join(' · ')})`;
  }
  const link =
    sanitizeSafeHttpUrl(input.url) ?? sanitizeSafeHttpUrl(input.prUrl);
  if (link) {
    header += ` — ${link}`;
  }

  const summary = input.summary
    ? truncateExcerpt(input.summary, PR_CHAT_EXCERPT_MAX_CHARS)
    : '';
  if (!summary) {
    return `${header}\n\n`;
  }
  return `${header}\n${toBlockquote(summary)}\n\n`;
}

export function formatPrFileForChat(input: PrFileChatInput): string {
  let header = `PR #${input.prNumber} — ${formatInlineCode(input.path)}`;

  const statParts: string[] = [];
  if (
    typeof input.additions === 'number' &&
    Number.isSafeInteger(input.additions) &&
    input.additions >= 0
  ) {
    statParts.push(`+${input.additions}`);
  }
  if (
    typeof input.deletions === 'number' &&
    Number.isSafeInteger(input.deletions) &&
    input.deletions >= 0
  ) {
    statParts.push(`-${input.deletions}`);
  }
  if (statParts.length > 0) {
    header += ` (${statParts.join(' ')})`;
  }

  const link = sanitizeSafeHttpUrl(input.prUrl);
  if (link) {
    header += ` — ${link}`;
  }

  return `${header}\n\n`;
}

export interface PrReviewGuideStopChatInput {
  prNumber: number;
  prUrl?: string;
  stopIndex: number;
  stopCount: number;
  title: string;
  summary?: string;
  files: ReadonlyArray<{ path: string }>;
  lookClosely?: { kind: string; note: string };
  question?: string;
}

const GUIDE_STOP_MAX_FILES_IN_PROMPT = 8;

export function formatPrReviewGuideStopForChat(
  input: PrReviewGuideStopChatInput,
): string {
  const stopTitle =
    sanitizeSingleLine(input.title) || `Stop ${input.stopIndex + 1}`;
  const total = Math.max(1, Math.floor(input.stopCount));
  const current = Math.max(1, Math.min(total, Math.floor(input.stopIndex) + 1));
  let header = `PR #${input.prNumber} — Review Guide (Stop ${current}/${total}: ${stopTitle})`;
  const link = sanitizeSafeHttpUrl(input.prUrl);
  if (link) {
    header += ` — ${link}`;
  }

  const bodyLines: string[] = [];
  const summary = input.summary ? truncateExcerpt(input.summary, 500) : '';
  if (summary) {
    bodyLines.push(summary);
  }
  const lookCloselyNote = sanitizeSingleLine(input.lookClosely?.note);
  if (lookCloselyNote) {
    const kind = sanitizeSingleLine(input.lookClosely?.kind) || 'risk';
    bodyLines.push(
      `Look closely (${kind}): ${truncateExcerpt(lookCloselyNote, 300)}`,
    );
  }
  if (input.files.length > 0) {
    const shown = input.files
      .slice(0, GUIDE_STOP_MAX_FILES_IN_PROMPT)
      .map((file) => formatInlineCode(file.path));
    const extra = input.files.length - shown.length;
    bodyLines.push(
      `Files: ${shown.join(', ')}${extra > 0 ? ` (+${extra} more)` : ''}`,
    );
  }

  const question = sanitizeSingleLine(input.question);
  const promptTail =
    question || 'Can you explain this stop and flag any edge cases to check?';

  if (bodyLines.length === 0) {
    return `${header}\n\n${promptTail}`;
  }
  return `${header}\n${toBlockquote(bodyLines.join('\n'))}\n\n${promptTail}`;
}
