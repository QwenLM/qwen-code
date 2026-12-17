/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonGitHubPrUnresolvedThread,
  DaemonGitHubPullRequestDiscussion,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import type { getTranslator } from '../../i18n.js';

type Translator = ReturnType<typeof getTranslator>;

export type PrDiscussionTab = 'verification' | 'threads' | 'comments';

export interface InspectableGitHubPr {
  number: number;
  repo: string;
  url: string;
}

/**
 * Parses a bound PR entry into an inspectable GitHub PR descriptor.
 * Works for open, draft, merged, and closed PRs on github.com and Enterprise
 * hosts (including port-qualified GHES hosts via GH_HOST).
 */
export function parseInspectableGitHubPr(
  pr: Pick<DaemonSessionPrInfo, 'number' | 'url'>,
): InspectableGitHubPr | null {
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(pr.url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  const match =
    /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/|\.(?:diff|patch)$|$)/.exec(
      parsed.pathname,
    );
  if (!match) return null;
  const owner = match[1]!;
  const name = match[2]!;
  const segmentSafe = (s: string) =>
    /^[A-Za-z0-9_.-]+$/.test(s) && s !== '.' && s !== '..';
  if (!segmentSafe(owner) || !segmentSafe(name)) {
    return null;
  }
  const urlNumber = Number(match[3]);
  if (urlNumber !== pr.number) return null;
  const hostname = parsed.hostname.toLowerCase();
  const hostSpec = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  // Keep the host even for github.com: a hostless slug would resolve against
  // the workspace's GH_HOST and could surface a foreign same-numbered PR.
  const repo = `${hostSpec}/${owner}/${name}`;
  return {
    number: pr.number,
    repo,
    url: parsed.toString(),
  };
}

/**
 * Picks the tab most likely to need operator attention:
 * 1. Current-HEAD verification failed -> 'verification'
 * 2. Unresolved inline review threads -> 'threads'
 * 3. Current-HEAD verification non-passing (passed_with_findings / inconclusive / incomplete) -> 'verification'
 * 4. Otherwise -> 'comments'
 */
export function selectInitialPrDiscussionTab(
  discussion: DaemonGitHubPullRequestDiscussion,
): PrDiscussionTab {
  const report = discussion.verificationReport;
  if (report?.matchesHead && report.status === 'failed') {
    return 'verification';
  }
  if (discussion.unresolvedThreads.length > 0) {
    return 'threads';
  }
  if (
    report?.matchesHead &&
    (report.status === 'passed_with_findings' ||
      report.status === 'inconclusive' ||
      report.status === 'incomplete')
  ) {
    return 'verification';
  }
  return 'comments';
}

export function formatShortSha(sha: string | undefined): string {
  if (!sha) return '';
  return sha.trim().slice(0, 7);
}

export function extractPrDiscussionErrorMessage(error: unknown): string {
  const httpStatus =
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : undefined;
  const httpBody =
    typeof error === 'object' && error !== null && 'body' in error
      ? (error as { body?: unknown }).body
      : undefined;
  const bodyError =
    typeof httpBody === 'object' &&
    httpBody !== null &&
    'error' in httpBody &&
    typeof (httpBody as { error?: unknown }).error === 'string' &&
    (httpBody as { error: string }).error.trim()
      ? (httpBody as { error: string }).error.trim()
      : undefined;
  if (error instanceof Error && error.message.trim()) return error.message;
  if (bodyError) return bodyError;
  if (httpStatus !== undefined) return `HTTP ${httpStatus}`;
  return String(error);
}

export function isPrDiscussionInvalidCwdError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { status?: unknown }).status;
  const body = (error as { body?: unknown }).body;
  return (
    status === 400 &&
    typeof body === 'object' &&
    body !== null &&
    (body as { error?: unknown }).error === 'invalid_cwd'
  );
}

const PREFILL_EXCERPT_LIMIT = 800;

function indentColumns(line: string): number {
  let columns = 0;
  for (const ch of line) {
    if (ch === ' ') columns += 1;
    else if (ch === '\t') columns += 4 - (columns % 4);
    else break;
  }
  return columns;
}

function isTrailingCommentInCodeOrQuote(
  text: string,
  openIdx: number,
): boolean {
  const lineStart = text.lastIndexOf('\n', openIdx - 1) + 1;
  const before = text.slice(lineStart, openIdx);
  if (indentColumns(before) >= 4) return true;
  if (before.trimStart().startsWith('>')) return true;
  return false;
}

// Core already stripped leading HTML comment headers before shipping `body`
// (while deliberately keeping 4+ column indented code blocks verbatim). Only
// strip contiguous trailing machine markers here, matching core's guard.
function stripTrailingHtmlComments(text: string): string {
  let rest = text.replace(/\r\n?/g, '\n').trimEnd();
  while (rest.endsWith('-->')) {
    const openIdx = rest.lastIndexOf('<!--');
    if (openIdx === -1) break;
    const innerClose = rest.indexOf('-->', openIdx + 4);
    if (innerClose !== rest.length - 3) break;
    if (isTrailingCommentInCodeOrQuote(rest, openIdx)) break;
    rest = rest.slice(0, openIdx).trimEnd();
  }
  return rest;
}

function sliceSafeCodeUnits(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function trimPrefillBody(text: string): string {
  const stripped = stripTrailingHtmlComments(text).replace(
    /^(?:[ \t]*\n)+/,
    '',
  );
  if (!stripped) return '';
  const firstNewline = stripped.indexOf('\n');
  const firstLine =
    firstNewline === -1 ? stripped : stripped.slice(0, firstNewline);
  const normalized =
    indentColumns(firstLine) >= 4 ? stripped : stripped.trimStart();
  if (normalized.length <= PREFILL_EXCERPT_LIMIT) return normalized;
  return `${sliceSafeCodeUnits(normalized, PREFILL_EXCERPT_LIMIT).trimEnd()}…`;
}

export function formatVerificationPrefillPrompt(
  discussion: DaemonGitHubPullRequestDiscussion,
  t: Translator,
): string {
  const report = discussion.verificationReport;
  const lines: string[] = [
    t('prDiscussion.prefill.verificationIntro', {
      number: discussion.number,
      url: report?.url || discussion.url,
    }),
  ];
  if (report && !report.matchesHead && report.headSha && discussion.headSha) {
    lines.push(
      t('prDiscussion.prefill.staleHeadNote', {
        reportSha: formatShortSha(report.headSha),
        headSha: formatShortSha(discussion.headSha),
      }),
    );
  }
  if (report?.truncated) {
    lines.push(t('prDiscussion.prefill.truncatedNote'));
  }
  if (report?.assertionsSummary) {
    lines.push(`- ${report.assertionsSummary}`);
  }
  if (report?.targetedGatesSummary) {
    lines.push(`- ${report.targetedGatesSummary}`);
  }
  if (report?.flakinessGateSummary) {
    lines.push(`- ${report.flakinessGateSummary}`);
  }
  const detail = report?.findingsMarkdown || report?.summaryMarkdown || '';
  if (detail) {
    lines.push('', trimPrefillBody(detail));
  }
  return lines.join('\n');
}

export function formatThreadPrefillPrompt(
  discussion: DaemonGitHubPullRequestDiscussion,
  thread: DaemonGitHubPrUnresolvedThread,
  t: Translator,
): string {
  const location =
    thread.line !== null ? `${thread.path}:${thread.line}` : thread.path;
  const lines: string[] = [
    t('prDiscussion.prefill.threadIntro', {
      number: discussion.number,
      location: location || discussion.url,
    }),
  ];
  if (thread.severity) {
    lines.push(
      t('prDiscussion.prefill.severity', {
        value: t(`prDiscussion.threads.severity.${thread.severity}`),
      }),
    );
  }
  if (thread.isOutdated) {
    lines.push(t('prDiscussion.prefill.outdatedNote'));
  }
  if (thread.firstComment.truncated || thread.latestComment?.truncated) {
    lines.push(t('prDiscussion.prefill.truncatedNote'));
  }
  if (thread.url) {
    lines.push(t('prDiscussion.prefill.link', { url: thread.url }));
  }
  if (thread.commentCount > 2 && thread.latestComment) {
    lines.push(
      t('prDiscussion.prefill.omittedMiddleNote', {
        count: thread.commentCount,
      }),
    );
  } else if (thread.commentCount > 1 && !thread.latestComment) {
    lines.push(
      t('prDiscussion.prefill.omittedLaterNote', {
        count: thread.commentCount - (thread.latestComment ? 2 : 1),
      }),
    );
  }
  lines.push('', trimPrefillBody(thread.firstComment.body));
  if (thread.latestComment) {
    lines.push(
      '',
      t('prDiscussion.prefill.latestReply', {
        author:
          thread.latestComment.author ||
          t('prDiscussion.prefill.defaultAuthor'),
      }),
      trimPrefillBody(thread.latestComment.body),
    );
  }
  return lines.join('\n');
}
