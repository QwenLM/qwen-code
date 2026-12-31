/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonGitHubPullRequest,
  DaemonSessionPrActivity,
} from '@qwen-code/sdk/daemon';
import {
  findWatchForPr,
  isWatchActivePhase,
  type IndexedAutofixPrWatch,
} from '../../utils/autofixPrWatches';
import { canonicalSessionPrBindingUrl } from '../../utils/pr-command';
import { matchesHexShaPrefix } from '../../utils/prAttention';

export type GitHubPrStateFilter = 'open' | 'merged' | 'closed';

export type GitHubPrQuickFilter =
  | 'all'
  | 'mine'
  | 'attention'
  | 'ready_to_merge'
  | 'draft'
  | 'watching';

export type GitHubPrSortOrder = 'updated' | 'attentionFirst';

export type FilterableGitHubPullRequest = DaemonGitHubPullRequest & {
  isDraft?: boolean;
  headSha?: string;
  mergeable?: 'mergeable' | 'conflicting' | 'unknown';
  unresolvedReviewThreads?: number;
  unresolvedReviewThreadsTruncated?: boolean;
  verification?: { status?: string; headSha?: string } | null;
};

export const PR_LIST_DEFAULT_LIMIT = 30;
export const PR_LIST_LOAD_MORE_STEPS = [30, 60, 100] as const;
export const MAX_PR_SEARCH_LENGTH = 256;

const DEFAULT_BASE_BRANCHES = new Set(['main', 'master']);

export function nextPrListLimit(current: number): number | null {
  for (const step of PR_LIST_LOAD_MORE_STEPS) {
    if (step > current) return step;
  }
  return null;
}

function getEffectiveVerificationStatus(
  pr: Pick<FilterableGitHubPullRequest, 'headSha' | 'verification'>,
): string {
  const verification = pr.verification;
  if (!verification?.status) return '';
  if (pr.headSha && !matchesHexShaPrefix(verification.headSha, pr.headSha)) {
    return '';
  }
  return verification.status.trim().toLowerCase();
}

export function isPrVerificationFailed(
  pr: Pick<FilterableGitHubPullRequest, 'headSha' | 'verification'>,
): boolean {
  return getEffectiveVerificationStatus(pr) === 'failed';
}

function isPrVerificationBlockingReady(
  pr: Pick<FilterableGitHubPullRequest, 'headSha' | 'verification'>,
): boolean {
  const status = getEffectiveVerificationStatus(pr);
  return (
    status === 'failed' ||
    status === 'running' ||
    status === 'inconclusive' ||
    status === 'incomplete'
  );
}

/**
 * Enriches workspace PR list items with live session/watch PR activity
 * (verification status, unresolved review threads, fallback mergeability)
 * while guarding against stale-head carryover.
 */
export function enrichGitHubPullRequestsWithActivity(
  prs: readonly DaemonGitHubPullRequest[],
  activityByPrUrl?: ReadonlyMap<string, DaemonSessionPrActivity>,
): FilterableGitHubPullRequest[] {
  if (!activityByPrUrl || activityByPrUrl.size === 0) {
    return prs.map((pr) => {
      if (
        pr.verification &&
        pr.headSha &&
        !matchesHexShaPrefix(pr.verification.headSha, pr.headSha)
      ) {
        const { verification: _verification, ...rest } = pr;
        return rest;
      }
      return pr;
    });
  }
  return prs.map((pr) => {
    const { verification: prVerification, ...prWithoutVerification } = pr;
    const key = canonicalSessionPrBindingUrl(pr.url);
    const activity = key ? activityByPrUrl.get(key) : undefined;
    if (!activity) {
      if (
        prVerification &&
        !(pr.headSha && matchesHexShaPrefix(prVerification.headSha, pr.headSha))
      ) {
        return { ...prWithoutVerification };
      }
      return pr;
    }

    const prHead = pr.headSha;
    const activityMatchesHead =
      !prHead ||
      !activity.headSha ||
      matchesHexShaPrefix(activity.headSha, prHead);
    const effectiveHead = prHead ?? activity.headSha;

    const mergeable: FilterableGitHubPullRequest['mergeable'] =
      pr.mergeable === 'mergeable' || pr.mergeable === 'conflicting'
        ? pr.mergeable
        : activityMatchesHead &&
            (activity.mergeable === 'mergeable' ||
              activity.mergeable === 'conflicting')
          ? activity.mergeable
          : pr.mergeable;

    const unresolvedReviewThreads =
      typeof pr.unresolvedReviewThreads === 'number'
        ? pr.unresolvedReviewThreads
        : activityMatchesHead &&
            typeof activity.unresolvedReviewThreads === 'number'
          ? activity.unresolvedReviewThreads
          : undefined;
    const unresolvedReviewThreadsTruncated =
      typeof pr.unresolvedReviewThreads === 'number' ||
      pr.unresolvedReviewThreadsTruncated === true
        ? pr.unresolvedReviewThreadsTruncated === true
        : activityMatchesHead &&
          activity.unresolvedReviewThreadsTruncated === true;

    const existingVerification =
      prVerification &&
      effectiveHead &&
      matchesHexShaPrefix(prVerification.headSha, effectiveHead)
        ? prVerification
        : undefined;
    const candidateVerification =
      activity.verification &&
      effectiveHead &&
      matchesHexShaPrefix(activity.verification.headSha, effectiveHead)
        ? activity.verification
        : undefined;
    const verification = (() => {
      if (!candidateVerification) return existingVerification;
      if (!existingVerification) return candidateVerification;
      const existingTs = Date.parse(existingVerification.updatedAt ?? '');
      const candidateTs = Date.parse(candidateVerification.updatedAt ?? '');
      if (
        !Number.isNaN(candidateTs) &&
        (Number.isNaN(existingTs) || candidateTs >= existingTs)
      ) {
        return candidateVerification;
      }
      return existingVerification;
    })();

    return {
      ...prWithoutVerification,
      ...(effectiveHead ? { headSha: effectiveHead } : {}),
      ...(mergeable ? { mergeable } : {}),
      ...(unresolvedReviewThreads !== undefined
        ? { unresolvedReviewThreads }
        : {}),
      ...(unresolvedReviewThreadsTruncated
        ? { unresolvedReviewThreadsTruncated: true }
        : {}),
      ...(verification ? { verification } : {}),
    };
  });
}

export function isPrNeedsAttention(
  pr: Pick<
    FilterableGitHubPullRequest,
    | 'checks'
    | 'reviewDecision'
    | 'headSha'
    | 'mergeable'
    | 'unresolvedReviewThreads'
    | 'unresolvedReviewThreadsTruncated'
    | 'verification'
  >,
): boolean {
  return (
    pr.checks === 'failing' ||
    pr.reviewDecision === 'changes_requested' ||
    pr.mergeable === 'conflicting' ||
    (pr.unresolvedReviewThreads ?? 0) > 0 ||
    pr.unresolvedReviewThreadsTruncated === true ||
    isPrVerificationFailed(pr)
  );
}

export function isPrReadyToMerge(
  pr: Pick<
    FilterableGitHubPullRequest,
    | 'state'
    | 'isDraft'
    | 'headSha'
    | 'reviewDecision'
    | 'checks'
    | 'mergeable'
    | 'unresolvedReviewThreads'
    | 'unresolvedReviewThreadsTruncated'
    | 'verification'
  >,
): boolean {
  return (
    pr.state === 'open' &&
    pr.isDraft !== true &&
    pr.reviewDecision === 'approved' &&
    pr.checks === 'passing' &&
    pr.mergeable !== 'conflicting' &&
    pr.unresolvedReviewThreadsTruncated !== true &&
    (pr.unresolvedReviewThreads ?? 0) === 0 &&
    !isPrVerificationBlockingReady(pr)
  );
}

export function isPrActivelyWatched(
  pr: Pick<DaemonGitHubPullRequest, 'url'>,
  watchIndex?: ReadonlyMap<string, IndexedAutofixPrWatch>,
): boolean {
  if (!watchIndex || watchIndex.size === 0) return false;
  const entry = findWatchForPr(watchIndex, pr.url);
  return entry !== undefined && isWatchActivePhase(entry.phase);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function sanitizeServerSearchQuery(raw: string): string | undefined {
  if (raw.length > MAX_PR_SEARCH_LENGTH || hasControlChars(raw)) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-')) return undefined;
  return trimmed;
}

export function isLocalOnlySearchQuery(raw: string): boolean {
  return raw.trim().startsWith('-');
}

export function matchesPrLocalSearch(
  pr: Pick<
    DaemonGitHubPullRequest,
    'number' | 'title' | 'headRefName' | 'baseRefName' | 'author'
  >,
  rawQuery: string,
): boolean {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) return true;
  const tokens = trimmed.split(/\s+/);
  const numberText = String(pr.number);
  const hashNumber = `#${numberText}`;
  const haystack = [
    hashNumber,
    numberText,
    pr.title.toLowerCase(),
    pr.headRefName.toLowerCase(),
    (pr.baseRefName ?? '').toLowerCase(),
    pr.author.toLowerCase(),
  ];
  return tokens.every((token) =>
    haystack.some((field) => field.includes(token)),
  );
}

function attentionRank(
  pr: Pick<
    FilterableGitHubPullRequest,
    | 'checks'
    | 'reviewDecision'
    | 'headSha'
    | 'mergeable'
    | 'unresolvedReviewThreads'
    | 'unresolvedReviewThreadsTruncated'
    | 'verification'
  >,
): number {
  const severe =
    pr.checks === 'failing' ||
    pr.mergeable === 'conflicting' ||
    isPrVerificationFailed(pr);
  const review =
    pr.reviewDecision === 'changes_requested' ||
    (pr.unresolvedReviewThreads ?? 0) > 0 ||
    pr.unresolvedReviewThreadsTruncated === true;
  if (severe && review) return 3;
  if (severe) return 2;
  if (review) return 1;
  return 0;
}

export interface FilterAndSortPullRequestsOptions {
  search: string;
  quickFilter: GitHubPrQuickFilter;
  sortOrder: GitHubPrSortOrder;
  watchIndex?: ReadonlyMap<string, IndexedAutofixPrWatch>;
}

export function filterAndSortPullRequests<
  T extends FilterableGitHubPullRequest,
>(prs: readonly T[], options: FilterAndSortPullRequestsOptions): T[] {
  const { search, quickFilter, sortOrder, watchIndex } = options;
  const filtered = prs.filter((pr) => {
    if (!matchesPrLocalSearch(pr, search)) return false;
    switch (quickFilter) {
      case 'attention':
        return isPrNeedsAttention(pr);
      case 'ready_to_merge':
        return isPrReadyToMerge(pr);
      case 'draft':
        return pr.state === 'draft';
      case 'watching':
        return isPrActivelyWatched(pr, watchIndex);
      case 'mine':
      case 'all':
      default:
        return true;
    }
  });

  return filtered.sort((a, b) => {
    if (sortOrder === 'attentionFirst') {
      const rankDiff = attentionRank(b) - attentionRank(a);
      if (rankDiff !== 0) return rankDiff;
      const updatedDiff = b.updatedAt - a.updatedAt;
      if (updatedDiff !== 0) return updatedDiff;
      return b.number - a.number;
    }
    return b.updatedAt - a.updatedAt;
  });
}

export interface PrQuickFilterCounts {
  all: number;
  attention: number;
  readyToMerge: number;
  draft: number;
  watching: number;
}

export function computePrQuickFilterCounts(
  prs: readonly FilterableGitHubPullRequest[],
  watchIndex?: ReadonlyMap<string, IndexedAutofixPrWatch>,
): PrQuickFilterCounts {
  let attention = 0;
  let readyToMerge = 0;
  let draft = 0;
  let watching = 0;
  for (const pr of prs) {
    if (isPrNeedsAttention(pr)) attention += 1;
    if (isPrReadyToMerge(pr)) readyToMerge += 1;
    if (pr.state === 'draft') draft += 1;
    if (isPrActivelyWatched(pr, watchIndex)) watching += 1;
  }
  return { all: prs.length, attention, readyToMerge, draft, watching };
}

export interface FormattedPrBranchDisplay {
  text: string;
  isStacked: boolean;
  baseRefName?: string;
}

export function formatPrBranchDisplay(
  pr: Pick<DaemonGitHubPullRequest, 'headRefName' | 'baseRefName'>,
): FormattedPrBranchDisplay {
  const head = pr.headRefName;
  const base = pr.baseRefName?.trim();
  const isStacked =
    Boolean(base) && base !== head && !DEFAULT_BASE_BRANCHES.has(base!);
  if (isStacked && base) {
    return {
      text: head ? `${head} → ${base}` : base,
      isStacked: true,
      baseRefName: base,
    };
  }
  return { text: head, isStacked: false };
}
