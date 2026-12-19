/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { BoundPromptLanguage } from '@qwen-code/channel-base/bound-session-prompt';
import type {
  SessionPrCommentActivity,
  SessionPrReviewDecision,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { sanitizeBoundedText } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { isNoisePrWatchComment } from './pr-watch-signal-filter.js';
import type {
  PrTransitionType,
  PrWatchIdentity,
  PrWatchPendingEntry,
  PrWatchState,
} from './pr-watch-store.js';

const TRANSITION_KEY_MAX_LENGTH = 200;
const MAX_ROLE_GROUP_SUFFIX_LENGTH = ':untyped'.length;
const MAX_SENDER_LENGTH = 100;
const MAX_COMMENT_ID_LENGTH = 256;

export interface ReviewCommentTransitionInput {
  identity: PrWatchIdentity;
  previous: PrWatchState | undefined;
  state: 'open' | 'merged' | 'closed';
  headSha: string | undefined;
  reviewDecision: SessionPrReviewDecision | null | undefined;
  /** Normalized unresolved thread count when comments were observed this sample. */
  unresolvedReviewThreads: number | undefined;
  /** True when this sample's unresolved thread count is only a lower bound (window saturated). */
  unresolvedReviewThreadsTruncated?: boolean;
  /** True only when this sample completed a valid comment/thread observation. */
  hasCommentObservation: boolean;
  latestComment: SessionPrCommentActivity | null | undefined;
  /** Optional bounded recent comments (oldest→newest) used to recover a human comment hidden behind a newer noise/self comment. */
  recentComments?: readonly SessionPrCommentActivity[];
  detectedAt: string;
  language?: BoundPromptLanguage;
  /** Optional self-authored GitHub logins (e.g. daemon viewer) to suppress `new_comment`. */
  selfLogins?: readonly string[];
  /** Optional comment node IDs posted by local automation to suppress `new_comment`. */
  selfCommentIds?: ReadonlySet<string>;
}

function stableTransitionKey(
  identity: PrWatchIdentity,
  type: PrTransitionType,
  detail: string,
): string {
  const raw = `pr-state:${identity.repo}#${identity.number}:${type}:${detail}`;
  if (raw.length + MAX_ROLE_GROUP_SUFFIX_LENGTH <= TRANSITION_KEY_MAX_LENGTH) {
    return raw;
  }
  return `pr-state:h:${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`;
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function sanitizeOptionalMetadata(
  value: string | undefined,
  maxLength: number,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = sanitizeBoundedText(value, maxLength);
  return cleaned.length > 0 ? cleaned : undefined;
}

function formatChangesRequestedSummary(lang: BoundPromptLanguage): string {
  return lang === 'zh'
    ? 'Pull Request 收到修改请求'
    : 'Changes requested on pull request';
}

function formatUnresolvedThreadsSummary(
  lang: BoundPromptLanguage,
  count: number,
  delta: number,
): string {
  if (lang === 'zh') {
    return `新增 ${delta} 个未解决评审线程（当前共 ${count} 个）`;
  }
  const plural = count === 1 ? 'thread' : 'threads';
  return `${count} unresolved review ${plural} (+${delta})`;
}

function formatNewCommentSummary(
  lang: BoundPromptLanguage,
  sender: string | undefined,
): string {
  if (lang === 'zh') {
    return sender ? `收到来自 ${sender} 的新评论` : 'Pull Request 收到新评论';
  }
  return sender
    ? `New pull request comment from ${sender}`
    : 'New comment on pull request';
}

/**
 * Pure edge detector for review and comment PR watch transitions:
 * - `review_changes_requested`
 * - `unresolved_review_threads`
 * - `new_comment`
 *
 * Guarantees silent baseline initialization (never fires on a first observation
 * or before a valid `commentsObservedAt` baseline exists), stable deduplication
 * keys, noise-bot filtering, and sanitized metadata without ever copying raw
 * untrusted comment bodies into pending entries.
 */
export function detectReviewAndCommentTransitions(
  input: ReviewCommentTransitionInput,
): PrWatchPendingEntry[] {
  const {
    identity,
    previous,
    state,
    headSha,
    reviewDecision,
    unresolvedReviewThreads,
    unresolvedReviewThreadsTruncated,
    hasCommentObservation,
    latestComment,
    recentComments,
    detectedAt,
    language,
    selfLogins,
    selfCommentIds,
  } = input;

  if (state !== 'open' || !previous || previous.headSha === undefined) {
    return [];
  }
  const effectiveHead = headSha ?? previous.headSha;
  const lang: BoundPromptLanguage = language ?? 'en';
  const out: PrWatchPendingEntry[] = [];

  // 1. `review_changes_requested`: edge into `changes_requested` after baseline,
  // keyed by `headSha` so repeated polls of the same state stay quiet while a
  // subsequent re-entry on a newer head can fire again.
  const effectiveReviewDecision =
    reviewDecision === null
      ? undefined
      : reviewDecision !== undefined
        ? reviewDecision
        : previous.reviewDecision;
  if (
    effectiveReviewDecision === 'changes_requested' &&
    previous.reviewDecision !== 'changes_requested'
  ) {
    out.push({
      type: 'review_changes_requested',
      key: stableTransitionKey(
        identity,
        'review_changes_requested',
        effectiveHead,
      ),
      summary: formatChangesRequestedSummary(lang),
      detectedAt,
      headSha: effectiveHead,
    });
  }

  // Comment- and thread-backed transitions require both a valid prior
  // `commentsObservedAt` baseline and a successful observation on this tick.
  const prevCommentsAtMs = parseTimestampMs(previous.commentsObservedAt);
  const detectedAtMs = parseTimestampMs(detectedAt);
  const currentCommentsValid =
    hasCommentObservation &&
    detectedAtMs !== undefined &&
    (prevCommentsAtMs === undefined || detectedAtMs >= prevCommentsAtMs);
  if (prevCommentsAtMs === undefined || !currentCommentsValid) {
    return out;
  }

  // 2. `unresolved_review_threads`: strict net increase above previous count.
  // A saturated query window makes both counts lower bounds, so new threads
  // can push older ones out and the net count never rises. Skip the edge when
  // either sample is a lower bound rather than compare inexact totals.
  if (
    unresolvedReviewThreads !== undefined &&
    previous.unresolvedReviewThreadsTruncated !== true &&
    unresolvedReviewThreadsTruncated !== true
  ) {
    const prevCount = previous.unresolvedReviewThreads ?? 0;
    if (unresolvedReviewThreads > prevCount) {
      const delta = unresolvedReviewThreads - prevCount;
      const watermark = sanitizeOptionalMetadata(
        latestComment?.id,
        MAX_COMMENT_ID_LENGTH,
      );
      const detail = watermark
        ? `${effectiveHead}:${unresolvedReviewThreads}:${watermark}`
        : `${effectiveHead}:${unresolvedReviewThreads}`;
      out.push({
        type: 'unresolved_review_threads',
        key: stableTransitionKey(identity, 'unresolved_review_threads', detail),
        summary: formatUnresolvedThreadsSummary(
          lang,
          unresolvedReviewThreads,
          delta,
        ),
        detectedAt,
        headSha: effectiveHead,
      });
    }
  }

  // 3. `new_comment`: newest eligible human comment after the persisted
  // baseline. When the newest comment overall is noise/self, fall back to the
  // newest non-noise/non-self comment newer than the baseline from the bounded
  // recent page so a later bot comment cannot permanently advance past a human
  // comment observed in the same poll. Monotonic regressions (e.g. deletion
  // exposing an older comment) remain ignored.
  const candidates =
    recentComments !== undefined && recentComments.length > 0
      ? recentComments
      : latestComment !== null && latestComment !== undefined
        ? [latestComment]
        : [];
  if (candidates.length > 0) {
    const prevCommentId = previous.latestComment?.id;
    const prevCommentTs = parseTimestampMs(previous.latestComment?.createdAt);
    const selfLoginSet = new Set(
      (selfLogins ?? [])
        .map((login) => login.trim().toLowerCase())
        .filter((login) => login.length > 0),
    );
    let selected: SessionPrCommentActivity | undefined;
    let selectedTs: number | undefined;
    for (const candidate of candidates) {
      if (candidate.id === prevCommentId) continue;
      const candidateTs = parseTimestampMs(candidate.createdAt);
      if (
        prevCommentTs !== undefined &&
        candidateTs !== undefined &&
        candidateTs < prevCommentTs
      ) {
        continue;
      }
      if (isNoisePrWatchComment({ author: candidate.author })) continue;
      const normalizedAuthor =
        typeof candidate.author === 'string'
          ? candidate.author.trim().toLowerCase()
          : '';
      if (normalizedAuthor.length > 0 && selfLoginSet.has(normalizedAuthor)) {
        continue;
      }
      if (selfCommentIds?.has(candidate.id.trim())) continue;
      const candidateMs = candidateTs ?? Number.NEGATIVE_INFINITY;
      const selectedMs = selectedTs ?? Number.NEGATIVE_INFINITY;
      if (
        selected === undefined ||
        candidateMs > selectedMs ||
        (candidateMs === selectedMs &&
          candidate.id.localeCompare(selected.id) > 0)
      ) {
        selected = candidate;
        selectedTs = candidateTs;
      }
    }
    if (selected) {
      const commentId = sanitizeOptionalMetadata(
        selected.id,
        MAX_COMMENT_ID_LENGTH,
      );
      if (commentId) {
        const sender = sanitizeOptionalMetadata(
          selected.author,
          MAX_SENDER_LENGTH,
        );
        const commentCreatedAt =
          selectedTs !== undefined ? selected.createdAt : undefined;
        const key = stableTransitionKey(identity, 'new_comment', commentId);
        if (!previous.delivered?.includes(key)) {
          out.push({
            type: 'new_comment',
            key,
            summary: formatNewCommentSummary(lang, sender),
            detectedAt,
            headSha: effectiveHead,
            ...(sender ? { sender } : {}),
            commentId,
            ...(commentCreatedAt ? { commentCreatedAt } : {}),
          });
        }
      }
    }
  }

  return out;
}

/**
 * Appends newly detected transitions to `previousPending`, skipping entries
 * whose stable key is already pending or already recorded in `delivered`.
 */
export function appendDeduplicatedPendingEntries(
  previousPending: readonly PrWatchPendingEntry[] | undefined,
  delivered: readonly string[] | undefined,
  additions: readonly PrWatchPendingEntry[],
  cap: number,
): { pending: PrWatchPendingEntry[]; added: PrWatchPendingEntry[] } {
  const existingKeys = new Set<string>();
  for (const item of previousPending ?? []) existingKeys.add(item.key);
  for (const key of delivered ?? []) existingKeys.add(key);

  const added: PrWatchPendingEntry[] = [];
  for (const entry of additions) {
    if (existingKeys.has(entry.key)) continue;
    existingKeys.add(entry.key);
    added.push({
      type: entry.type,
      key: entry.key,
      summary: entry.summary,
      detectedAt: entry.detectedAt,
      ...(entry.headSha !== undefined ? { headSha: entry.headSha } : {}),
      ...(entry.ciFailure !== undefined ? { ciFailure: entry.ciFailure } : {}),
      ...(entry.sender !== undefined ? { sender: entry.sender } : {}),
      ...(entry.commentId !== undefined ? { commentId: entry.commentId } : {}),
      ...(entry.commentCreatedAt !== undefined
        ? { commentCreatedAt: entry.commentCreatedAt }
        : {}),
    });
  }
  const combined = [...(previousPending ?? []), ...added];
  return {
    pending: combined.slice(-cap),
    added,
  };
}

export function applyReviewAndCommentTransitions(
  input: ReviewCommentTransitionInput,
  events: ReadonlySet<PrTransitionType> | undefined,
  allTypes: ReadonlySet<PrTransitionType>,
  cap: number,
): {
  pending: PrWatchPendingEntry[];
  added: PrWatchPendingEntry[];
  overflowed: boolean;
} {
  const effectiveEvents = events ?? allTypes;
  const detected = detectReviewAndCommentTransitions(input).filter((entry) =>
    effectiveEvents.has(entry.type),
  );
  const { pending, added } = appendDeduplicatedPendingEntries(
    input.previous?.pending,
    input.previous?.delivered,
    detected,
    cap,
  );
  return {
    pending,
    added,
    overflowed: (input.previous?.pending?.length ?? 0) + added.length > cap,
  };
}
