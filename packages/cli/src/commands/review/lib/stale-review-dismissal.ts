/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { anchorFailsClosed } from '../compose-review.js';
import { gh, ghWithInput } from './gh.js';
import { severityOf } from './inline-counts.js';
import { parseLedger, type Ledger } from './ledger.js';
import {
  blockSkeleton,
  commentMarkerSeverity,
  stripReviewFooter,
} from './review-footer.js';
import type { ReviewThread } from './thread-lifecycle.js';

export interface PullRequestReviewSummary {
  id: number;
  author: string | null;
  state: string;
  body: string;
}

export interface StaleReviewDismissalEligibilityInput {
  event: string;
  baseEvent: string;
  cappedBy: string[];
  scopeUnproven: boolean;
  dimensionGapsAreDepthOnly: boolean;
  aoneWrite: boolean;
  commentOnly: boolean;
}

const LEDGER_OPEN = '<!-- qwen-review-ledger ';
const LEDGER_CLOSE = ' -->';

// eslint-disable-next-line no-control-regex -- strip forced ANSI SGR wrappers before JSON.parse
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

export function isEligibleForStaleReviewDismissal(
  input: StaleReviewDismissalEligibilityInput,
): boolean {
  if (input.aoneWrite || input.commentOnly) return false;
  if (input.event !== 'COMMENT') return false;
  if (input.baseEvent !== 'APPROVE' && input.baseEvent !== 'COMMENT') {
    return false;
  }
  return !anchorFailsClosed(
    input.cappedBy,
    input.scopeUnproven,
    input.dimensionGapsAreDepthOnly,
  );
}

export function trailingReviewLedger(
  body: string | null | undefined,
): Ledger | null {
  if (typeof body !== 'string') return null;
  const trimmed = body.trimEnd();
  const ledger = parseLedger(trimmed);
  if (ledger === null) return null;
  const start = trimmed.lastIndexOf(LEDGER_OPEN);
  if (start < 0) return null;
  const end = trimmed.indexOf(LEDGER_CLOSE, start);
  if (end < 0 || end + LEDGER_CLOSE.length !== trimmed.length) return null;
  const lastKind = blockSkeleton(trimmed).at(-1)?.kind;
  if (lastKind === 'fence' || lastKind === 'code_block') return null;
  return ledger;
}

export function isOwnReviewPipelineReview(
  body: string | null | undefined,
): boolean {
  if (typeof body !== 'string' || body.trim() === '') return false;
  return (
    trailingReviewLedger(body) !== null || stripReviewFooter(body) !== body
  );
}

export function selectStaleOwnReviewsToDismiss(
  reviews: readonly PullRequestReviewSummary[],
  login: string,
  opts: { excludeReviewId?: number; currentRound?: number } = {},
): PullRequestReviewSummary[] {
  const me = login.trim().toLowerCase();
  if (me === '') return [];
  const selected: PullRequestReviewSummary[] = [];
  const seen = new Set<number>();
  for (const review of reviews) {
    if (!Number.isSafeInteger(review.id) || review.id <= 0) continue;
    if (seen.has(review.id)) continue;
    if (review.state !== 'CHANGES_REQUESTED') continue;
    if (review.author === null || review.author.toLowerCase() !== me) continue;
    if (
      opts.excludeReviewId !== undefined &&
      review.id >= opts.excludeReviewId
    ) {
      continue;
    }
    if (!isOwnReviewPipelineReview(review.body)) continue;
    if (opts.currentRound !== undefined) {
      const candidateLedger = trailingReviewLedger(review.body);
      if (
        candidateLedger !== null &&
        candidateLedger.round >= opts.currentRound
      ) {
        continue;
      }
    }
    seen.add(review.id);
    selected.push(review);
  }
  return selected;
}

export function findOwnOpenCriticalThreads(
  threads: readonly ReviewThread[],
  login: string,
  resolvedThreadIds?: ReadonlySet<string>,
): ReviewThread[] {
  const me = login.trim().toLowerCase();
  if (me === '') return [];
  return threads.filter((thread) => {
    if (thread.isResolved) return false;
    if (resolvedThreadIds?.has(thread.threadId)) return false;
    if (thread.rootAuthor === null || thread.rootAuthor.toLowerCase() !== me) {
      return false;
    }
    return (
      severityOf({ body: thread.rootBody }) === 'critical' ||
      commentMarkerSeverity(thread.rootBody) === 'critical'
    );
  });
}

export function formatStaleDismissalMessage(
  commitId: string,
  round?: number,
): string {
  const shortSha = commitId.trim().slice(0, 12);
  const roundClause =
    typeof round === 'number' && Number.isInteger(round) && round > 0
      ? `round ${round} `
      : '';
  return `Superseded by ${roundClause}/review at ${shortSha}: 0 blocking Critical findings remain.`;
}

export function fetchPullRequestReviews(
  repo: string,
  pr: number,
): PullRequestReviewSummary[] {
  const raw = gh(
    'api',
    '--paginate',
    `repos/${repo}/pulls/${pr}/reviews?per_page=100`,
  )
    .replace(ANSI_SGR_RE, '')
    .trim();
  if (raw === '') return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof (parsed as { message?: unknown }).message === 'string'
    ) {
      throw new Error(
        `PR reviews read on ${repo}#${pr} returned an error payload: ${
          (parsed as { message: string }).message
        }`,
      );
    }
    return [];
  }
  const reviews: PullRequestReviewSummary[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const rawItem = item as {
      id?: unknown;
      state?: unknown;
      body?: unknown;
      user?: { login?: unknown } | null;
    };
    if (typeof rawItem.id !== 'number' || typeof rawItem.state !== 'string') {
      continue;
    }
    reviews.push({
      id: rawItem.id,
      state: rawItem.state,
      author:
        typeof rawItem.user?.login === 'string' ? rawItem.user.login : null,
      body: typeof rawItem.body === 'string' ? rawItem.body : '',
    });
  }
  return reviews;
}

export function dismissPullRequestReview(
  repo: string,
  pr: number,
  reviewId: number,
  message: string,
): void {
  ghWithInput(
    JSON.stringify({ message }),
    'api',
    '-X',
    'PUT',
    `repos/${repo}/pulls/${pr}/reviews/${reviewId}/dismissals`,
    '--input',
    '-',
  );
}
