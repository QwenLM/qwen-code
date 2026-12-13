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

const DEFAULT_GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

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
  const match =
    /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/|\.(?:diff|patch)$|$)/.exec(
      parsed.pathname,
    );
  if (!match) return null;
  const owner = match[1]!;
  const name = match[2]!;
  const urlNumber = Number(match[3]);
  if (urlNumber !== pr.number) return null;
  const hostname = parsed.hostname.toLowerCase();
  const hostSpec = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  const repo =
    !parsed.port && DEFAULT_GITHUB_HOSTS.has(hostname)
      ? `${owner}/${name}`
      : `${hostSpec}/${owner}/${name}`;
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
  if (bodyError) return bodyError;
  if (httpStatus !== undefined) return `HTTP ${httpStatus}`;
  return error instanceof Error ? error.message : String(error);
}

const PREFILL_EXCERPT_LIMIT = 800;

function stripBoundaryHtmlComments(text: string): string {
  let rest = text;
  while (true) {
    const trimmed = rest.trimStart();
    if (!trimmed.startsWith('<!--')) {
      rest = trimmed;
      break;
    }
    const closeIdx = trimmed.indexOf('-->', 4);
    if (closeIdx === -1) {
      rest = trimmed;
      break;
    }
    rest = trimmed.slice(closeIdx + 3);
  }
  rest = rest.trimEnd();
  while (rest.endsWith('-->')) {
    const openIdx = rest.lastIndexOf('<!--');
    if (openIdx === -1) break;
    const innerClose = rest.indexOf('-->', openIdx + 4);
    if (innerClose !== rest.length - 3) break;
    rest = rest.slice(0, openIdx).trimEnd();
  }
  return rest;
}

function trimPrefillBody(text: string): string {
  const trimmed = stripBoundaryHtmlComments(text).trim();
  if (trimmed.length <= PREFILL_EXCERPT_LIMIT) return trimmed;
  return `${trimmed.slice(0, PREFILL_EXCERPT_LIMIT).trimEnd()}…`;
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
